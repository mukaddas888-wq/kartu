import crypto from 'node:crypto';
import { query, tx } from '../db.js';
import { config } from '../config.js';
import { HttpError, bad, unprocessable } from './errors.js';
import { cleanText, oneOf, SPARK_TYPES, MOVE_TYPES, UUID_RE } from './sanitize.js';
import { toPublicMoveDTO } from './dto.js';
import { requireEntitlement, hasEntitlement } from './billing.js';

// Колонки ленты. ВАЖНО: m.amount сюда намеренно НЕ входит — сумма физически не покидает БД в публичных запросах.
const FEED_SELECT = `
  m.id, m.user_id, m.move_type, m.reflection_note, m.visual_payload, m.media_url, m.visibility, m.created_at,
  u.handle, u.display_name, u.avatar_url,
  i.code AS island_code, i.title AS island_title, i.visual_progress AS island_progress,
  (SELECT COALESCE(jsonb_object_agg(t, c), '{}'::jsonb) FROM (SELECT spark_type::text AS t, count(*)::int AS c FROM sparks WHERE move_id = m.id GROUP BY 1) s) AS spark_counts,
  (SELECT spark_type::text FROM sparks WHERE move_id = m.id AND sender_id = $1) AS my_spark,
  (m.user_id = $1) AS is_mine`;

const SHARED_CIRCLE = `EXISTS (SELECT 1 FROM circle_members a JOIN circle_members b ON a.circle_id = b.circle_id WHERE a.user_id = $1 AND b.user_id = m.user_id)`;

export async function getFeed(user, { tab = 'circle', circle_id, challenge_id, move_type, before, limit = 20 }) {
  oneOf(tab, ['circle', 'challenges', 'inspiration'], 'tab');
  if (move_type) oneOf(move_type, MOVE_TYPES, 'move_type');
  const lim = Math.min(50, Math.max(1, Number(limit) || 20));
  const p = [user.id]; const where = [];
  const add = (v) => { p.push(v); return `$${p.length}`; };

  if (tab === 'circle') {
    where.push(`m.visibility IN ('circle','public')`);
    if (circle_id) {
      if (!UUID_RE.test(circle_id)) throw bad('validation', 'Неверный circle_id');
      const ok = (await query('SELECT 1 FROM circle_members WHERE circle_id = $1 AND user_id = $2', [circle_id, user.id])).rows.length;
      if (!ok) throw new HttpError(403, 'forbidden', 'Этот круг тебе не доступен');
      where.push(`EXISTS (SELECT 1 FROM circle_members cm WHERE cm.circle_id = ${add(circle_id)} AND cm.user_id = m.user_id)`);
    } else where.push(`(m.user_id = $1 OR ${SHARED_CIRCLE})`);
  } else if (tab === 'challenges') {
    where.push(`m.visibility = 'public'`);
    let ch = '';
    if (challenge_id) { if (!UUID_RE.test(challenge_id)) throw bad('validation', 'Неверный challenge_id'); ch = `AND me.challenge_id = ${add(challenge_id)}`; }
    where.push(`EXISTS (SELECT 1 FROM challenge_participants me JOIN challenge_participants au ON au.challenge_id = me.challenge_id
                         JOIN challenges c ON c.id = me.challenge_id
                        WHERE me.user_id = $1 AND au.user_id = m.user_id ${ch} AND m.created_at BETWEEN c.starts_at AND c.ends_at)`);
  } else where.push(`m.visibility = 'public'`);

  if (move_type) where.push(`m.move_type = ${add(move_type)}`);
  if (before) {
    const [ts, id] = Buffer.from(String(before), 'base64url').toString().split('|');
    if (!ts || !UUID_RE.test(id || '') || Number.isNaN(Date.parse(ts))) throw bad('validation', 'Неверный курсор');
    where.push(`(m.created_at, m.id) < (${add(ts)}::timestamptz, ${add(id)}::uuid)`);
  }
  const rows = (await query(
    `SELECT ${FEED_SELECT} FROM moves m JOIN users u ON u.id = m.user_id LEFT JOIN islands i ON i.id = m.island_id
      WHERE ${where.join(' AND ')} ORDER BY m.created_at DESC, m.id DESC LIMIT ${lim + 1}`, p)).rows;
  const page = rows.slice(0, lim);
  const last = page[page.length - 1];
  return {
    items: page.map(toPublicMoveDTO), // публичный DTO всегда, даже для собственных ходов автора
    next_cursor: rows.length > lim && last ? Buffer.from(`${last.created_at.toISOString()}|${last.id}`).toString('base64url') : null,
  };
}

/** Может ли пользователь видеть ход (для искр и «повторить ход себе»). */
export async function viewableMove(user, moveId) {
  if (!UUID_RE.test(moveId)) return null;
  const m = (await query(
    `SELECT m.*, i.code AS island_code FROM moves m LEFT JOIN islands i ON i.id = m.island_id WHERE m.id = $1`, [moveId])).rows[0];
  if (!m) return null;
  if (m.user_id === user.id) return m;
  if (m.visibility === 'private') return null;
  if (m.visibility === 'public') return m;
  const shared = (await query(
    `SELECT 1 FROM circle_members a JOIN circle_members b ON a.circle_id = b.circle_id WHERE a.user_id = $1 AND b.user_id = $2 LIMIT 1`, [user.id, m.user_id])).rows.length;
  return shared ? m : null;
}

export async function sendSpark(user, moveId, sparkType) {
  oneOf(sparkType, SPARK_TYPES, 'spark_type');
  const m = await viewableMove(user, moveId);
  if (!m) throw new HttpError(404, 'not_found', 'Ход не найден');
  if (m.user_id === user.id) throw unprocessable('own_move', 'Искры дарят другим — свой ход ты и так видишь.');
  await query(
    `INSERT INTO sparks (move_id, sender_id, spark_type) VALUES ($1,$2,$3)
     ON CONFLICT (move_id, sender_id) DO UPDATE SET spark_type = EXCLUDED.spark_type`, [moveId, user.id, sparkType]);
  return sparkSummary(moveId, user.id);
}

export async function removeSpark(user, moveId) {
  if (!UUID_RE.test(moveId)) throw new HttpError(404, 'not_found', 'Ход не найден');
  await query('DELETE FROM sparks WHERE move_id = $1 AND sender_id = $2', [moveId, user.id]);
  return sparkSummary(moveId, user.id);
}

async function sparkSummary(moveId, userId) {
  const rows = (await query('SELECT spark_type::text AS t, count(*)::int AS c FROM sparks WHERE move_id = $1 GROUP BY 1', [moveId])).rows;
  const counts = Object.fromEntries(SPARK_TYPES.map((t) => [t, 0])); let total = 0;
  for (const r of rows) { counts[r.t] = r.c; total += r.c; }
  const mine = (await query('SELECT spark_type::text AS t FROM sparks WHERE move_id = $1 AND sender_id = $2', [moveId, userId])).rows[0];
  return { sparks: { counts, total }, my_spark: mine?.t ?? null };
}

// ---------- Круги доверия ----------
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const newCode = () => Array.from(crypto.randomBytes(8), (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');

async function countMemberships(userId) {
  return (await query('SELECT count(*)::int AS n FROM circle_members WHERE user_id = $1', [userId])).rows[0].n;
}

async function guardCircleLimit(userId) {
  if (!config.billingEnabled) return;
  if ((await countMemberships(userId)) >= config.freeCircles) {
    await requireEntitlement(userId, 'unlimited_circles', 'Больше кругов — в Pro. Текущие круги остаются с тобой.');
  }
}

export async function createCircle(user, body) {
  const name = cleanText(body.name, 80, 'название', { required: true });
  const rules = cleanText(body.rules_text, 500, 'правила');
  await guardCircleLimit(user.id);
  return tx(async (q) => {
    let circle;
    for (let n = 0; n < 5 && !circle; n++) {
      circle = (await q(
        `INSERT INTO circles (owner_id, name, invite_code, rules_text) VALUES ($1,$2,$3,$4) ON CONFLICT (invite_code) DO NOTHING RETURNING *`,
        [user.id, name, newCode(), rules])).rows[0];
    }
    if (!circle) throw new HttpError(500, 'internal', 'Не удалось создать круг, попробуй ещё раз');
    await q(`INSERT INTO circle_members (circle_id, user_id, role) VALUES ($1,$2,'owner')`, [circle.id, user.id]);
    return circle;
  });
}

export async function joinCircle(user, code) {
  const invite = typeof code === 'string' ? code.trim().toUpperCase() : '';
  if (!/^[A-Z0-9]{6,16}$/.test(invite)) throw bad('validation', 'Неверный код приглашения');
  const circle = (await query('SELECT * FROM circles WHERE invite_code = $1', [invite])).rows[0];
  if (!circle) throw new HttpError(404, 'not_found', 'Круг с таким кодом не найден');
  const already = (await query('SELECT 1 FROM circle_members WHERE circle_id = $1 AND user_id = $2', [circle.id, user.id])).rows.length;
  if (already) return circle;
  await guardCircleLimit(user.id);
  return tx(async (q) => {
    await q('SELECT id FROM circles WHERE id = $1 FOR UPDATE', [circle.id]); // сериализуем вступления
    const n = (await q('SELECT count(*)::int AS n FROM circle_members WHERE circle_id = $1', [circle.id])).rows[0].n;
    if (n >= circle.max_members) throw unprocessable('circle_full', 'В этом круге пока нет свободных мест.');
    await q(`INSERT INTO circle_members (circle_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [circle.id, user.id]);
    return circle;
  });
}

export async function listCircles(user) {
  const rows = (await query(
    `SELECT c.id, c.name, c.rules_text, c.max_members, c.created_at, cm.role,
            CASE WHEN cm.role = 'owner' THEN c.invite_code END AS invite_code,
            (SELECT count(*)::int FROM circle_members x WHERE x.circle_id = c.id) AS member_count
       FROM circles c JOIN circle_members cm ON cm.circle_id = c.id AND cm.user_id = $1 ORDER BY c.created_at DESC`, [user.id])).rows;
  return rows;
}

export async function getCircle(user, id) {
  if (!UUID_RE.test(id)) throw new HttpError(404, 'not_found', 'Круг не найден');
  const me = (await query('SELECT role FROM circle_members WHERE circle_id = $1 AND user_id = $2', [id, user.id])).rows[0];
  if (!me) throw new HttpError(404, 'not_found', 'Круг не найден');
  const c = (await query('SELECT id, name, rules_text, max_members, invite_code, owner_id FROM circles WHERE id = $1', [id])).rows[0];
  const members = (await query(
    `SELECT u.id, u.handle, u.display_name, u.avatar_url, cm.role FROM circle_members cm JOIN users u ON u.id = cm.user_id WHERE cm.circle_id = $1 ORDER BY cm.joined_at`, [id])).rows;
  return { id: c.id, name: c.name, rules_text: c.rules_text, max_members: c.max_members, invite_code: c.invite_code, role: me.role, members };
}

export async function leaveCircle(user, id) {
  const m = (await query('SELECT role FROM circle_members WHERE circle_id = $1 AND user_id = $2', [id, user.id])).rows[0];
  if (!m) throw new HttpError(404, 'not_found', 'Круг не найден');
  if (m.role === 'owner') throw unprocessable('owner_cannot_leave', 'Владелец может удалить круг целиком.');
  await query('DELETE FROM circle_members WHERE circle_id = $1 AND user_id = $2', [id, user.id]);
}

export async function deleteCircle(user, id) {
  if (!UUID_RE.test(id)) throw new HttpError(404, 'not_found', 'Круг не найден');
  const r = await query('DELETE FROM circles WHERE id = $1 AND owner_id = $2', [id, user.id]);
  if (!r.rowCount) throw new HttpError(403, 'forbidden', 'Удалить круг может только владелец');
}

// ---------- Сезонные игры ----------
export async function listChallenges(user) {
  const rows = (await query(
    `SELECT c.*, cp.completed_days, cp.joined_at IS NOT NULL AS joined,
            (SELECT count(*)::int FROM challenge_participants x WHERE x.challenge_id = c.id) AS participants
       FROM challenges c LEFT JOIN challenge_participants cp ON cp.challenge_id = c.id AND cp.user_id = $1
      WHERE c.ends_at > now() ORDER BY c.starts_at, c.duration_days`, [user.id])).rows;
  return rows.map((c) => ({
    id: c.id, title: c.title, description: c.description, duration_days: c.duration_days,
    starts_at: c.starts_at, ends_at: c.ends_at, is_premium: c.is_premium,
    joined: c.joined, completed_days: c.joined ? c.completed_days : 0, participants: c.participants,
  }));
}

export async function joinChallenge(user, id) {
  if (!UUID_RE.test(id)) throw new HttpError(404, 'not_found', 'Игра не найдена');
  const c = (await query('SELECT * FROM challenges WHERE id = $1 AND ends_at > now()', [id])).rows[0];
  if (!c) throw new HttpError(404, 'not_found', 'Игра не найдена');
  if (c.is_premium) await requireEntitlement(user.id, 'all_challenges', 'Эта игра входит в Pro.');
  await query('INSERT INTO challenge_participants (challenge_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [id, user.id]);
  return { joined: true, premium_preview: c.is_premium && !config.billingEnabled };
}

export async function leaveChallenge(user, id) {
  if (!UUID_RE.test(id)) throw new HttpError(404, 'not_found', 'Игра не найдена');
  await query('DELETE FROM challenge_participants WHERE challenge_id = $1 AND user_id = $2', [id, user.id]);
}

export { hasEntitlement };
