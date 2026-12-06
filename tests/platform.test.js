import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { resetDb, startServer, Client, uuid } from './helpers.js';

let S; let base; let db; let config; let billing; let calcVisualProgress;
const FORBIDDEN = ['amount', 'target_amount', 'current_amount', 'weekly_personal_limit'];

function deepKeys(o, acc = []) {
  if (Array.isArray(o)) o.forEach((x) => deepKeys(x, acc));
  else if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) { acc.push(k); deepKeys(v, acc); }
  return acc;
}

before(async () => {
  resetDb();
  ({ config } = await import('../src/config.js'));
  billing = await import('../src/domain/billing.js');
  ({ calcVisualProgress } = await import('../src/domain/progress.js'));
  db = await import('../src/db.js');
  S = await startServer(); base = S.base;
});
after(async () => { S.server.close(); await db.closeDb(); });

async function withSeason(c, body = {}) {
  const r = await c.post('/api/seasons', { title: 'Сезон смелых шагов', ...body });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.season;
}
const stroke = (c, over = {}) => c.post('/api/moves', { idempotency_key: uuid(), move_type: 'stroke', island_code: 'beauty', ...over });

// ---------- расчёт прогресса ----------
test('visual_progress: с целью — процент, без цели — плавная кривая', () => {
  assert.equal(calcVisualProgress({ targetAmount: 200, currentAmount: 50, strokesCount: 1 }), 25);
  assert.equal(calcVisualProgress({ targetAmount: 100, currentAmount: 250, strokesCount: 9 }), 100);
  assert.equal(calcVisualProgress({ targetAmount: null, currentAmount: 0, strokesCount: 0 }), 0);
  assert.equal(calcVisualProgress({ targetAmount: null, currentAmount: 0, strokesCount: 10 }), Math.round(100 * (1 - Math.exp(-0.8))));
  assert.equal(calcVisualProgress({ targetAmount: null, currentAmount: 0, strokesCount: 500 }), 100);
});

test('сезон автоматически получает 4 острова', async () => {
  const c = await new Client(base).signup('islands1'); await withSeason(c);
  const r = await c.get('/api/canvas');
  assert.deepEqual(r.json.islands.map((i) => i.code), ['calm', 'beauty', 'bold_steps', 'flow']);
});

test('штрих: суммы и прогресс пересчитываются на сервере', async () => {
  const c = await new Client(base).signup('calc1'); await withSeason(c);
  let r = await c.get('/api/canvas'); const beauty = r.json.islands.find((i) => i.code === 'beauty');
  assert.equal((await c.patch(`/api/islands/${beauty.id}`, { target_amount: 200 })).status, 200);
  r = await stroke(c, { amount: 50 }); assert.equal(r.json.island.visual_progress, 25); assert.equal(r.json.island.current_amount, 50);
  r = await stroke(c, { amount: 150.5 }); assert.equal(r.json.island.visual_progress, 100); assert.equal(r.json.suggestions.loop_ready, true);
  // без цели — по количеству штрихов
  for (let n = 1; n <= 10; n++) r = await stroke(c, { island_code: 'calm' });
  assert.equal(r.json.island.strokes_count, 10); assert.equal(r.json.island.visual_progress, 55);
});

// ---------- идемпотентность ----------
test('идемпотентность: повтор ключа не создаёт дубль и не меняет остров', async () => {
  const c = await new Client(base).signup('idem1'); await withSeason(c);
  const key = uuid();
  const a = await c.post('/api/moves', { idempotency_key: key, move_type: 'stroke', island_code: 'flow', amount: 10 });
  const b = await c.post('/api/moves', { idempotency_key: key, move_type: 'stroke', island_code: 'flow', amount: 10 });
  assert.equal(a.status, 201); assert.equal(b.status, 200); assert.equal(b.json.duplicate, true); assert.equal(a.json.move.id, b.json.move.id);
  const flow = (await c.get('/api/canvas')).json.islands.find((i) => i.code === 'flow');
  assert.equal(flow.strokes_count, 1); assert.equal(flow.current_amount, 10);
});

test('идемпотентность: параллельные запросы с одним ключом дают один ход', async () => {
  const c = await new Client(base).signup('idem2'); await withSeason(c);
  const key = uuid();
  const rs = await Promise.all(Array.from({ length: 6 }, () => c.post('/api/moves', { idempotency_key: key, move_type: 'stroke', island_code: 'calm', amount: 7 })));
  assert.ok(rs.every((r) => r.status === 200 || r.status === 201), JSON.stringify(rs.map((r) => r.status)));
  assert.equal(new Set(rs.map((r) => r.json.move.id)).size, 1);
  const calm = (await c.get('/api/canvas')).json.islands.find((i) => i.code === 'calm');
  assert.equal(calm.strokes_count, 1); assert.equal(calm.current_amount, 7);
});

test('чужой idempotency_key → 409 без утечки', async () => {
  const a = await new Client(base).signup('idem3a'); await withSeason(a);
  const b = await new Client(base).signup('idem3b'); await withSeason(b);
  const key = uuid(); await a.post('/api/moves', { idempotency_key: key, move_type: 'stroke', island_code: 'calm' });
  assert.equal((await b.post('/api/moves', { idempotency_key: key, move_type: 'stroke', island_code: 'calm' })).status, 409);
});

// ---------- приватность сумм ----------
test('Zero-Flex: ни в одной ленте нет сумм и целей; визуальная нагрузка не протаскивает суммы', async () => {
  const owner = await new Client(base).signup('zf_owner'); await withSeason(owner, { weekly_personal_limit: 777.77 });
  const friend = await new Client(base).signup('zf_friend'); await withSeason(friend);
  const stranger = await new Client(base).signup('zf_stranger');
  const circle = (await owner.post('/api/circles', { name: 'Мы' })).json.circle;
  assert.equal((await friend.post('/api/circles/join', { invite_code: circle.invite_code })).status, 200);

  const island = (await owner.get('/api/canvas')).json.islands.find((i) => i.code === 'beauty');
  await owner.patch(`/api/islands/${island.id}`, { target_amount: 9191.91 });
  const mk = (vis, extra = {}) => stroke(owner, { amount: 1234.56, visibility: vis, reflection_note: 'тихая заметка', visual_payload: { kind: 'petal', x: 0.3, y: 0.4, amount: 5555, current_amount: 4444, target_amount: 3333, nested: { amount: 1 } }, ...extra });
  assert.equal((await mk('circle')).status, 201); assert.equal((await mk('public')).status, 201);
  const priv = await mk('private'); assert.equal(priv.status, 201);
  await owner.post('/api/moves', { idempotency_key: uuid(), move_type: 'saved_impulse', island_code: 'beauty', amount: 4321.98, visibility: 'public' });

  for (const [who, client] of [['friend', friend], ['owner-feed', owner], ['stranger', stranger]]) {
    for (const tab of ['circle', 'inspiration', 'challenges']) {
      const r = await client.get(`/api/feed?tab=${tab}`); assert.equal(r.status, 200);
      const keys = deepKeys(r.json);
      for (const f of FORBIDDEN) assert.ok(!keys.includes(f), `${who}/${tab}: утечка ключа ${f}`);
      for (const n of ['1234.56', '9191.91', '4321.98', '777.77', '5555', '4444', '3333']) assert.ok(!r.text.includes(n), `${who}/${tab}: утечка значения ${n}`);
    }
  }
  // видимость
  const circleFeed = (await friend.get('/api/feed?tab=circle')).json.items;
  assert.equal(circleFeed.length, 3, 'друг видит circle+public ходы, но не private');
  assert.ok(circleFeed.every((m) => m.visibility !== 'private'));
  assert.equal((await stranger.get('/api/feed?tab=circle')).json.items.length, 0, 'посторонний не видит круг');
  assert.equal((await stranger.get('/api/feed?tab=inspiration')).json.items.length, 2, 'в «Вдохновении» только public');
  const imp = (await friend.get('/api/feed?tab=inspiration&move_type=saved_impulse')).json.items[0];
  assert.match(imp.feed_text, /Перенаправил\(а\) импульс на «Остров Красоты»/);
  // владелец видит свои суммы на своём холсте/в своих ходах
  const mine = (await owner.get('/api/moves/mine')).json.items.find((m) => m.amount === 1234.56);
  assert.ok(mine);
  assert.equal((await owner.get('/api/canvas')).json.islands.find((i) => i.code === 'beauty').target_amount, 9191.91);
});

test('режим «Без цифр» скрывает суммы даже от владельца (на сервере)', async () => {
  const c = await new Client(base).signup('nonum'); await withSeason(c, { weekly_personal_limit: 100 });
  await stroke(c, { amount: 42 });
  assert.equal((await c.patch('/api/me', { show_exact_amounts_to_self: false })).status, 200);
  const canvas = await c.get('/api/canvas'); const mine = await c.get('/api/moves/mine');
  for (const r of [canvas, mine]) { const k = deepKeys(r.json); for (const f of FORBIDDEN) assert.ok(!k.includes(f), f); }
  assert.ok(canvas.json.islands.every((i) => typeof i.visual_progress === 'number'));
  assert.equal((await c.post('/api/moves', { idempotency_key: uuid(), move_type: 'stroke', island_code: 'beauty', amount: 1 })).json.move.amount, undefined);
});

// ---------- права на ходы, искры, круги ----------
test('искры: только на видимые чужие ходы, одна на ход, можно сменить и убрать', async () => {
  const a = await new Client(base).signup('sp_a'); await withSeason(a);
  const b = await new Client(base).signup('sp_b'); await withSeason(b);
  const pub = (await stroke(a, { visibility: 'public' })).json.move; const priv = (await stroke(a, { visibility: 'private' })).json.move;
  assert.equal((await b.put(`/api/moves/${priv.id}/spark`, { spark_type: 'inspiring' })).status, 404);
  let r = await b.put(`/api/moves/${pub.id}/spark`, { spark_type: 'inspiring' }); assert.equal(r.json.sparks.total, 1);
  r = await b.put(`/api/moves/${pub.id}/spark`, { spark_type: 'warm_support' }); assert.equal(r.json.sparks.total, 1); assert.equal(r.json.my_spark, 'warm_support');
  assert.equal((await a.put(`/api/moves/${pub.id}/spark`, { spark_type: 'inspiring' })).status, 422);
  assert.equal((await b.put(`/api/moves/${pub.id}/spark`, { spark_type: 'like' })).status, 400);
  assert.equal((await b.del(`/api/moves/${pub.id}/spark`)).json.sparks.total, 0);
});

test('круг: лимит 10 участников, чужой круг недоступен, лента круга только для участников', async () => {
  const owner = await new Client(base).signup('c_owner');
  const circle = (await owner.post('/api/circles', { name: 'Тесная десятка' })).json.circle;
  for (let n = 2; n <= 10; n++) { const m = await new Client(base).signup(`c_m${n}`); assert.equal((await m.post('/api/circles/join', { invite_code: circle.invite_code })).status, 200); }
  const late = await new Client(base).signup('c_late');
  assert.equal((await late.post('/api/circles/join', { invite_code: circle.invite_code })).json.error, 'circle_full');
  assert.equal((await late.get(`/api/circles/${circle.id}`)).status, 404);
  assert.equal((await late.get(`/api/feed?tab=circle&circle_id=${circle.id}`)).status, 403);
  const list = await owner.get('/api/circles'); assert.equal(list.json.circles[0].member_count, 10);
  const member = new Client(base); await member.post('/api/auth/login', { handle: 'c_m2', password: 'password-c_m2' });
  assert.ok(!(await member.get('/api/circles')).json.circles[0].invite_code, 'код видит только владелец');
});

test('ходы разных типов: пауза, сюрприз (детерминирован), контур', async () => {
  const c = await new Client(base).signup('types1'); await withSeason(c);
  assert.equal((await c.post('/api/moves', { idempotency_key: uuid(), move_type: 'creative_pause' })).status, 400, 'пауза требует выбранное действие');
  assert.equal((await c.post('/api/moves', { idempotency_key: uuid(), move_type: 'creative_pause', reflection_note: 'Чай у окна' })).status, 201);
  const t1 = (await c.get('/api/surprise/today')).json.card; const t2 = (await c.get('/api/surprise/today')).json.card; assert.deepEqual(t1, t2);
  const sc = await c.post('/api/moves', { idempotency_key: uuid(), move_type: 'surprise_card' }); assert.equal(sc.json.move.reflection_note, t1.title);
  assert.equal((await c.post('/api/moves', { idempotency_key: uuid(), move_type: 'closed_loop', island_code: 'calm' })).json.error, 'loop_not_ready');
  const ok = await c.post('/api/moves', { idempotency_key: uuid(), move_type: 'closed_loop', island_code: 'calm', manual: true });
  assert.equal(ok.status, 201); assert.equal(ok.json.island.visual_progress, 100); assert.equal(ok.json.suggestions.suggest_new_goal, true);
});

test('«повторить ход себе» копирует узор, но не сумму и не заметку', async () => {
  const a = await new Client(base).signup('rep_a'); await withSeason(a);
  const b = await new Client(base).signup('rep_b'); await withSeason(b);
  const m = (await stroke(a, { amount: 99, visibility: 'public', reflection_note: 'секрет', visual_payload: { kind: 'petal', x: 0.1, y: 0.2 } })).json.move;
  const r = await b.post(`/api/moves/${m.id}/repeat`, { idempotency_key: uuid() });
  assert.equal(r.status, 201); assert.equal(r.json.move.amount, undefined); assert.equal(r.json.move.reflection_note, null); assert.equal(r.json.move.visual.kind, 'petal');
  assert.equal(r.json.island.strokes_count, 1);
});

test('сезонные игры: прогресс по дням считается по ходам; Pro-игра открыта при BILLING_ENABLED=false', async () => {
  const c = await new Client(base).signup('chal1'); await withSeason(c);
  const list = (await c.get('/api/challenges')).json.challenges; assert.equal(list.length, 2);
  for (const ch of list) assert.equal((await c.post(`/api/challenges/${ch.id}/join`)).status, 200);
  await stroke(c); await stroke(c);
  const after = (await c.get('/api/challenges')).json.challenges;
  assert.ok(after.every((x) => x.joined && x.completed_days === 1), 'два хода за один день — это один день');
});

// ---------- биллинг и права ----------
function webhook(c, payload, { secret = config.webhookSecret, sig } = {}) {
  const raw = JSON.stringify(payload);
  return c.req('POST', '/api/webhooks/payments', raw, { 'x-signature': sig ?? billing.signPayload(raw, secret) });
}

test('вебхук: подпись, идемпотентность, атомарная выдача и отзыв прав, guard', async () => {
  const c = await new Client(base).signup('pay1'); await withSeason(c);
  const ev = { type: 'payment.succeeded', provider: 'stripe', provider_payment_id: 'pi_1', provider_subscription_id: 'sub_1', user_id: c.user.id, product_code: 'pro_monthly', gross_amount: 4.99, provider_fee: 0.45, currency: 'USD' };

  assert.equal((await webhook(c, ev, { sig: 't=1,v1=' + 'a'.repeat(64) })).status, 401, 'чужая подпись');
  assert.equal((await webhook(c, ev, { secret: 'wrong' })).status, 401);
  assert.equal(await billing.hasEntitlement(c.user.id, 'pro_access'), false);

  const first = await webhook(c, ev); assert.equal(first.status, 200); assert.equal(first.json.result, 'processed');
  assert.equal(await billing.hasEntitlement(c.user.id, 'pro_access'), true);
  const again = await webhook(c, ev); assert.equal(again.status, 200); assert.equal(again.json.result, 'duplicate');
  const n = async (t) => (await db.query(`SELECT count(*)::int AS n FROM ${t} WHERE user_id = $1`, [c.user.id])).rows[0].n;
  assert.equal(await n('payment_transactions'), 1); assert.equal(await n('subscriptions'), 1); assert.equal(await n('user_entitlements'), 6);
  const tr = (await db.query('SELECT net_amount FROM payment_transactions WHERE provider_payment_id = $1', ['pi_1'])).rows[0]; assert.equal(tr.net_amount, '4.54');

  // параллельные одинаковые вебхуки — одна транзакция
  const ev2 = { ...ev, provider_payment_id: 'pi_race' };
  await Promise.all(Array.from({ length: 5 }, () => webhook(c, ev2)));
  assert.equal(await n('payment_transactions'), 2);

  // возврат → права отозваны
  const ref = await webhook(c, { ...ev, type: 'payment.refunded' }); assert.equal(ref.json.result, 'processed');
  assert.equal(await billing.hasEntitlement(c.user.id, 'pro_access'), true, 'второй платёж (pi_race) всё ещё действует');
  await webhook(c, { ...ev2, type: 'payment.refunded' });
  assert.equal(await billing.hasEntitlement(c.user.id, 'pro_access'), false);
  assert.equal((await webhook(c, { ...ev, type: 'payment.refunded' })).json.result, 'duplicate');
  assert.equal((await webhook(c, ev)).json.result, 'duplicate', 'повтор старого succeeded после возврата не воскрешает права');
});

test('guard: срок действия и BILLING_ENABLED', async () => {
  const c = await new Client(base).signup('guard1'); await withSeason(c);
  const pal = () => c.post('/api/seasons', { title: 'Тема', theme_palette: 'ink_gold' });
  assert.equal((await pal()).status, 201, 'BILLING_ENABLED=false → Pro открыт для знакомства');
  config.billingEnabled = true;
  try {
    const denied = await pal(); assert.equal(denied.status, 402); assert.equal(denied.json.error, 'pro_required');
    assert.equal((await c.post('/api/seasons', { title: 'Бесплатная', theme_palette: 'botanical' })).status, 201);
    // просроченное право не работает; бессрочное — работает
    await db.query(`INSERT INTO user_entitlements (user_id, entitlement_key, source_type, valid_until) VALUES ($1,'custom_palettes','promo_grant', now() - interval '1 hour')`, [c.user.id]);
    assert.equal((await pal()).status, 402);
    await db.query(`UPDATE user_entitlements SET valid_until = NULL WHERE user_id = $1`, [c.user.id]);
    assert.equal((await pal()).status, 201);
    // премиум-игра закрыта без права
    const prem = (await c.get('/api/challenges')).json.challenges.find((x) => x.is_premium);
    assert.equal((await c.post(`/api/challenges/${prem.id}/join`)).status, 402);
    // платёжный шлюз ещё не подключён
    assert.equal((await c.post('/api/billing/checkout', {})).status, 501);
  } finally { config.billingEnabled = false; }
  assert.equal((await c.post('/api/billing/checkout', {})).status, 409);
});

// ---------- безопасность ----------
test('безопасность: CSRF-заголовок, нет сессии, CSP, XSS-текст не исполняется, чужой остров', async () => {
  const c = await new Client(base).signup('sec1'); await withSeason(c);
  assert.equal((await c.req('POST', '/api/moves', {}, { 'x-requested-with': '' })).status, 403);
  assert.equal((await new Client(base).get('/api/me')).status, 401);
  const page = await fetch(base + '/'); assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
  const x = await stroke(c, { reflection_note: '<img src=x onerror=alert(1)>', visibility: 'public' });
  assert.equal(x.status, 201); assert.equal(x.json.move.reflection_note, '<img src=x onerror=alert(1)>', 'хранится как текст; клиент выводит через textContent');
  const other = await new Client(base).signup('sec2'); await withSeason(other);
  const myIsland = (await c.get('/api/canvas')).json.islands[0].id;
  assert.equal((await other.post('/api/moves', { idempotency_key: uuid(), move_type: 'stroke', island_id: myIsland })).status, 400);
  assert.equal((await other.patch(`/api/islands/${myIsland}`, { title: 'взлом' })).status, 404);
  assert.equal((await stroke(c, { amount: -5 })).status, 400);
  assert.equal((await stroke(c, { reflection_note: 'я'.repeat(501) })).status, 400);
});

test('удаление аккаунта: каскад по БД и очистка медиа; платёжный журнал обезличивается', async () => {
  const c = await new Client(base).signup('del1'); await withSeason(c);
  await stroke(c, { amount: 5 });
  await webhook(c, { type: 'payment.succeeded', provider_payment_id: 'pi_del', user_id: c.user.id, product_code: 'pack_botanical_brushes', gross_amount: 2.99, currency: 'USD' });
  const dir = `${process.env.UPLOAD_DIR}${c.user.id}`; fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(`${dir}/x.webp`, 'x');
  assert.equal((await c.del('/api/me', { password: 'wrong-password' })).status, 403);
  assert.equal((await c.del('/api/me', { password: 'password-del1' })).status, 200);
  assert.equal(fs.existsSync(dir), false);
  for (const t of ['moves', 'seasons', 'sessions', 'user_entitlements']) assert.equal((await db.query(`SELECT count(*)::int AS n FROM ${t} WHERE user_id = $1`, [c.user.id])).rows[0].n, 0, t);
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM islands i WHERE NOT EXISTS (SELECT 1 FROM seasons s WHERE s.id = i.season_id)`)).rows[0].n, 0);
  const tr = (await db.query(`SELECT user_id FROM payment_transactions WHERE provider_payment_id = 'pi_del'`)).rows[0]; assert.equal(tr.user_id, null);
  assert.equal((await c.get('/api/me')).status, 401);
});
