import crypto from 'node:crypto';
import { query, tx } from '../db.js';
import { config } from '../config.js';
import { HttpError, bad } from './errors.js';

/** Серверный Guard (ТЗ 4.2.4) — единственный источник правды о правах. */
export async function hasEntitlement(userId, key) {
  const r = await query(
    `SELECT 1 FROM user_entitlements
      WHERE user_id = $1 AND entitlement_key = $2 AND is_revoked = false
        AND valid_from <= now() AND (valid_until IS NULL OR valid_until > now())
      LIMIT 1`, [userId, key]);
  return r.rows.length > 0;
}

/** При BILLING_ENABLED=false Pro-функции открыты (с бейджем на клиенте). */
export async function requireEntitlement(userId, key, message) {
  if (!config.billingEnabled) return { allowed: true, preview: true };
  if (await hasEntitlement(userId, key)) return { allowed: true, preview: false };
  throw new HttpError(402, 'pro_required', message || 'Эта возможность входит в Pro. Всё остальное по-прежнему с тобой.');
}

export async function listEntitlements(userId) {
  const r = await query(
    `SELECT DISTINCT entitlement_key FROM user_entitlements
      WHERE user_id = $1 AND is_revoked = false AND valid_from <= now() AND (valid_until IS NULL OR valid_until > now())`, [userId]);
  return r.rows.map((x) => x.entitlement_key);
}

// ---------- Вебхуки ----------
// Подпись: заголовок `X-Signature: t=<unix>,v1=<hex hmac_sha256(secret, `${t}.${rawBody}`)>`.
// Адаптер конкретного шлюза (Stripe и т.д.) приводит своё событие к нормализованному виду (см. README).
export function signPayload(rawBody, secret = config.webhookSecret, t = Math.floor(Date.now() / 1000)) {
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

export function verifySignature(rawBody, header, secret = config.webhookSecret, toleranceSec = 300) {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header || '');
  if (!m) return false;
  if (Math.abs(Date.now() / 1000 - Number(m[1])) > toleranceSec) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${m[1]}.${rawBody}`).digest();
  return crypto.timingSafeEqual(expected, Buffer.from(m[2], 'hex'));
}

const ZERO_UUID = '00000000-0000-0000-0000-000000000000';

async function grant(q, userId, product, sourceType, sourceId, validUntil) {
  for (const key of product.entitlements_granted) {
    await q(
      `INSERT INTO user_entitlements (user_id, entitlement_key, source_type, source_id, valid_from, valid_until, is_revoked)
       VALUES ($1,$2,$3,$4, now(), $5, false)
       ON CONFLICT (user_id, entitlement_key, COALESCE(source_id, '${ZERO_UUID}'::uuid))
       DO UPDATE SET valid_until = EXCLUDED.valid_until, is_revoked = false`,
      [userId, key, sourceType, sourceId, validUntil]);
  }
}

const revoke = (q, ids) =>
  q('UPDATE user_entitlements SET is_revoked = true WHERE source_id = ANY($1::uuid[])', [`{${ids.join(',')}}`]);

/**
 * Обработка нормализованного события. Всё — в одной SQL-транзакции:
 * payment_transactions → subscriptions → user_entitlements.
 * event: { type, provider, provider_payment_id, provider_subscription_id?, user_id, product_code,
 *          gross_amount, provider_fee?, currency, period_start?, period_end?, raw? }
 * Возвращает { status: 'processed' | 'duplicate' | 'ignored' }.
 */
export async function processBillingEvent(ev) {
  const types = ['payment.succeeded', 'payment.failed', 'payment.refunded', 'payment.partially_refunded', 'subscription.canceled'];
  if (!types.includes(ev.type)) return { status: 'ignored' };
  if (!ev.user_id || !ev.product_code) throw bad('validation', 'user_id и product_code обязательны');

  return tx(async (q) => {
    const prod = (await q('SELECT * FROM products WHERE code = $1', [ev.product_code])).rows[0];
    if (!prod) throw bad('validation', 'Неизвестный продукт');
    const user = (await q('SELECT id FROM users WHERE id = $1', [ev.user_id])).rows[0];
    if (!user) return { status: 'ignored' };

    // --- отмена подписки: права живут до конца оплаченного периода ---
    if (ev.type === 'subscription.canceled') {
      const r = await q(
        `UPDATE subscriptions SET status = 'canceled', cancel_at_period_end = true, canceled_at = COALESCE(canceled_at, now()), updated_at = now()
          WHERE provider_subscription_id = $1 AND user_id = $2 RETURNING id`, [ev.provider_subscription_id, ev.user_id]);
      return { status: r.rows.length ? 'processed' : 'ignored' };
    }

    if (!ev.provider_payment_id) throw bad('validation', 'provider_payment_id обязателен');
    const wanted = { 'payment.succeeded': 'succeeded', 'payment.failed': 'failed', 'payment.refunded': 'refunded', 'payment.partially_refunded': 'partially_refunded' }[ev.type];

    // Идемпотентность: блокируем существующую запись о платеже
    const existing = (await q('SELECT * FROM payment_transactions WHERE provider_payment_id = $1 FOR UPDATE', [ev.provider_payment_id])).rows[0];
    if (existing && (existing.status === wanted || existing.status === 'refunded' || (existing.status === 'succeeded' && wanted === 'failed') || (existing.status === 'partially_refunded' && wanted === 'succeeded'))) {
      return { status: 'duplicate' };
    }

    const gross = Number(ev.gross_amount ?? prod.price_amount);
    const fee = Number(ev.provider_fee ?? 0);

    let txRow;
    if (existing) {
      txRow = (await q(
        `UPDATE payment_transactions SET status = $2, raw_webhook_payload = $3 WHERE id = $1 RETURNING *`,
        [existing.id, wanted, ev.raw ?? ev])).rows[0];
    } else {
      txRow = (await q(
        `INSERT INTO payment_transactions (user_id, product_id, provider, provider_payment_id, gross_amount, provider_fee, net_amount, currency, status, raw_webhook_payload, paid_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::payment_status,$10, CASE WHEN $9::payment_status = 'succeeded' THEN now() ELSE NULL END)
         ON CONFLICT (provider_payment_id) DO NOTHING RETURNING *`,
        [ev.user_id, prod.id, ev.provider || 'stripe', ev.provider_payment_id, gross, fee, +(gross - fee).toFixed(2), ev.currency || prod.currency, wanted, ev.raw ?? ev])).rows[0];
      if (!txRow) return { status: 'duplicate' }; // гонка двух одинаковых вебхуков
    }

    // --- подписка ---
    let sub = null;
    if (prod.product_type === 'subscription') {
      const start = ev.period_start ? new Date(ev.period_start) : new Date();
      const end = ev.period_end ? new Date(ev.period_end) : new Date(start.getTime() + (prod.billing_period === 'year' ? 366 : 31) * 864e5);
      if (ev.provider_subscription_id) {
        sub = (await q(
          `INSERT INTO subscriptions (user_id, product_id, provider, provider_subscription_id, status, current_period_start, current_period_end)
           VALUES ($1,$2,$3,$4,$5::subscription_status,$6::timestamptz,$7::timestamptz)
           ON CONFLICT (provider_subscription_id) DO UPDATE SET
             status = CASE WHEN $5::subscription_status = 'active' THEN 'active'::subscription_status ELSE subscriptions.status END,
             current_period_start = CASE WHEN $5::subscription_status = 'active' THEN $6::timestamptz ELSE subscriptions.current_period_start END,
             current_period_end = CASE WHEN $5::subscription_status = 'active' THEN $7::timestamptz ELSE subscriptions.current_period_end END,
             updated_at = now()
           RETURNING *`,
          [ev.user_id, prod.id, ev.provider || 'stripe', ev.provider_subscription_id, wanted === 'succeeded' ? 'active' : 'past_due', start, end])).rows[0];
        await q('UPDATE payment_transactions SET subscription_id = $2 WHERE id = $1', [txRow.id, sub.id]);
      }
    }

    // --- права ---
    if (wanted === 'succeeded') {
      if (prod.product_type === 'subscription' && sub) await grant(q, ev.user_id, prod, 'subscription', sub.id, sub.current_period_end);
      else if (prod.product_type === 'subscription') await grant(q, ev.user_id, prod, 'subscription', txRow.id, new Date(Date.now() + 31 * 864e5));
      else await grant(q, ev.user_id, prod, 'one_time_purchase', txRow.id, null);
    } else if (wanted === 'refunded') {
      // Возврат за старый период не отзывает права, оплаченные более поздним платежом той же подписки
      const sid = sub?.id ?? existing?.subscription_id ?? null;
      const later = sid ? (await q(
        `SELECT 1 FROM payment_transactions WHERE subscription_id = $1 AND status = 'succeeded' AND id <> $2 AND paid_at > $3 LIMIT 1`,
        [sid, txRow.id, existing?.paid_at ?? txRow.paid_at ?? new Date(0)])).rows.length : 0;
      if (!later) {
        await revoke(q, sid ? [txRow.id, sid] : [txRow.id]);
        if (sid) await q(`UPDATE subscriptions SET status = 'canceled', canceled_at = now(), updated_at = now() WHERE id = $1`, [sid]);
      }
    }
    return { status: 'processed' };
  });
}
