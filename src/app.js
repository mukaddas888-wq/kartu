import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { config } from './config.js';
import { query } from './db.js';
import { HttpError, bad } from './domain/errors.js';
import { cleanAmount, cleanText, oneOf, UUID_RE } from './domain/sanitize.js';
import { calcVisualProgress } from './domain/progress.js';
import { toUserDTO, toSeasonDTO, toOwnIslandDTO, toOwnMoveDTO } from './domain/dto.js';
import * as acc from './domain/accounts.js';
import * as social from './domain/social.js';
import { createMove, repeatMove, activeSeason, weeklyLimitState } from './domain/moves.js';
import { surpriseCardFor, PAUSE_IDEAS } from './domain/surprise.js';
import { hasEntitlement, listEntitlements, processBillingEvent, verifySignature } from './domain/billing.js';

const require = createRequire(import.meta.url);
const PUBLIC_DIR = new URL('../public/', import.meta.url).pathname;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.webp': 'image/webp', '.json': 'application/json' };
const COOKIE = 'kartu_sid';

// ---------- утилиты ----------
async function readBody(req, limit) {
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > limit) throw new HttpError(413, 'too_large', 'Файл или запрос слишком большой'); chunks.push(c); }
  return Buffer.concat(chunks);
}
async function readJson(req) {
  const raw = await readBody(req, 1_000_000);
  if (!raw.length) return {};
  try { const v = JSON.parse(raw.toString('utf8')); if (v && typeof v === 'object') return v; } catch { /* fallthrough */ }
  throw bad('validation', 'Некорректный JSON');
}
const cookieOf = (req, name) => (req.headers.cookie || '').split(';').map((s) => s.trim().split('=')).find(([k]) => k === name)?.[1];
const setCookie = (res, token, maxAge) =>
  res.setHeader('Set-Cookie', `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${config.secureCookies ? '; Secure' : ''}`);

const hits = new Map();
function rateLimit(key, max = 20, windowMs = 600_000) {
  const now = Date.now(); const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
  if (arr.length >= max) throw new HttpError(429, 'slow_down', 'Давай чуть помедленнее — попробуй через несколько минут.');
  arr.push(now); hits.set(key, arr);
}

// ---------- маршруты ----------
const routes = [];
const route = (method, pattern, handler, opts = {}) => routes.push({ method, re: new RegExp(`^${pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`), handler, ...opts });
const J = (data, status = 200) => ({ status, data });

// auth
route('POST', '/api/auth/register', async ({ req, res, body }) => {
  rateLimit(`reg:${req.socket.remoteAddress}`, config.authRateLimit);
  const u = await acc.register(body); setCookie(res, await acc.createSession(u.id), 2592000); return J({ user: toUserDTO(u) }, 201);
}, { public: true });
route('POST', '/api/auth/login', async ({ req, res, body }) => {
  rateLimit(`login:${req.socket.remoteAddress}`, config.authRateLimit);
  const u = await acc.login(body); setCookie(res, await acc.createSession(u.id), 2592000); return J({ user: toUserDTO(u) });
}, { public: true });
route('POST', '/api/auth/logout', async ({ req, res }) => { await acc.destroySession(cookieOf(req, COOKIE)); setCookie(res, '', 0); return J({ ok: true }); }, { public: true });

// профиль
route('GET', '/api/me', async ({ user }) => J({ user: toUserDTO(user), billing_enabled: config.billingEnabled, entitlements: await listEntitlements(user.id) }));
route('PATCH', '/api/me', async ({ user, body }) => J({ user: toUserDTO(await acc.updateProfile(user, body)) }));
route('DELETE', '/api/me', async ({ req, res, user, body }) => { await acc.deleteAccount(user, body.password); setCookie(res, '', 0); return J({ ok: true }); });

// сезоны и холст
route('POST', '/api/seasons', async ({ user, body }) => J({ season: toSeasonDTO(await acc.createSeason(user, body), user) }, 201));
route('GET', '/api/seasons', async ({ user }) => {
  const rows = (await query('SELECT * FROM seasons WHERE user_id = $1 ORDER BY created_at DESC', [user.id])).rows;
  const archive = !config.billingEnabled || await hasEntitlement(user.id, 'season_archive');
  return J({ seasons: rows.map((s) => ({ ...toSeasonDTO(s, user), locked: !s.is_active && !archive })), pro_preview: !config.billingEnabled });
});
route('PATCH', '/api/seasons/:id', async ({ user, params, body }) => J({ season: toSeasonDTO(await acc.updateSeason(user, params.id, body), user) }));

async function canvasFor(user, season) {
  const islands = (await query('SELECT * FROM islands WHERE season_id = $1 ORDER BY array_position(ARRAY[\'calm\',\'beauty\',\'bold_steps\',\'flow\'], code::text)', [season.id])).rows;
  const els = (await query(
    `SELECT m.id, m.move_type, m.visual_payload, m.created_at, i.code AS island_code FROM moves m JOIN islands i ON i.id = m.island_id
      WHERE m.season_id = $1 AND m.user_id = $2 ORDER BY m.created_at DESC LIMIT 600`, [season.id, user.id])).rows.reverse();
  return {
    season: toSeasonDTO(season, user),
    islands: islands.map((i) => toOwnIslandDTO(i, user)),
    elements: els.map((e) => ({ id: e.id, move_type: e.move_type, island_code: e.island_code, visual: e.visual_payload, created_at: e.created_at })),
    limit: await weeklyLimitState(user, season),
    surprise_today: await surpriseCardFor(user.id),
  };
}
route('GET', '/api/canvas', async ({ user }) => {
  const s = await activeSeason(user.id);
  return J(s ? await canvasFor(user, s) : { season: null });
});
route('GET', '/api/seasons/:id/canvas', async ({ user, params }) => {
  if (!UUID_RE.test(params.id)) throw new HttpError(404, 'not_found', 'Сезон не найден');
  const s = (await query('SELECT * FROM seasons WHERE id = $1 AND user_id = $2', [params.id, user.id])).rows[0];
  if (!s) throw new HttpError(404, 'not_found', 'Сезон не найден');
  if (!s.is_active && config.billingEnabled && !(await hasEntitlement(user.id, 'season_archive'))) throw new HttpError(402, 'pro_required', 'Архив сезонов входит в Pro.');
  return J(await canvasFor(user, s));
});
route('PATCH', '/api/islands/:id', async ({ user, params, body }) => {
  if (!UUID_RE.test(params.id)) throw new HttpError(404, 'not_found', 'Остров не найден');
  const i = (await query(`SELECT i.* FROM islands i JOIN seasons s ON s.id = i.season_id WHERE i.id = $1 AND s.user_id = $2`, [params.id, user.id])).rows[0];
  if (!i) throw new HttpError(404, 'not_found', 'Остров не найден');
  const title = 'title' in body ? cleanText(body.title, 64, 'название', { required: true }) : i.title;
  const target = 'target_amount' in body ? cleanAmount(body.target_amount) : (i.target_amount === null ? null : Number(i.target_amount));
  const current = body.restart === true ? 0 : Number(i.current_amount);
  const progress = calcVisualProgress({ targetAmount: target, currentAmount: current, strokesCount: i.strokes_count });
  const r = (await query('UPDATE islands SET title = $2, target_amount = $3, current_amount = $4, visual_progress = $5 WHERE id = $1 RETURNING *', [i.id, title, target, current, progress])).rows[0];
  return J({ island: toOwnIslandDTO(r, user) });
});

// ходы
route('POST', '/api/moves', async ({ user, body }) => { const r = await createMove(user, body); return J(r, r.duplicate ? 200 : 201); });
route('GET', '/api/moves/mine', async ({ user, url }) => {
  const s = url.searchParams.get('season_id');
  const rows = (await query(
    `SELECT m.*, u.handle, u.display_name, u.avatar_url, i.code AS island_code, i.title AS island_title, i.visual_progress AS island_progress
       FROM moves m JOIN users u ON u.id = m.user_id LEFT JOIN islands i ON i.id = m.island_id
      WHERE m.user_id = $1 AND ($2::uuid IS NULL OR m.season_id = $2) ORDER BY m.created_at DESC LIMIT 100`,
    [user.id, s && UUID_RE.test(s) ? s : null])).rows;
  return J({ items: rows.map((r) => toOwnMoveDTO(r, user)) });
});
route('POST', '/api/moves/:id/repeat', async ({ user, params, body }) => {
  const src = await social.viewableMove(user, params.id);
  if (!src) throw new HttpError(404, 'not_found', 'Ход не найден');
  const r = await repeatMove(user, src, body); return J(r, r.duplicate ? 200 : 201);
});
route('PUT', '/api/moves/:id/spark', async ({ user, params, body }) => J(await social.sendSpark(user, params.id, body.spark_type)));
route('DELETE', '/api/moves/:id/spark', async ({ user, params }) => J(await social.removeSpark(user, params.id)));
route('GET', '/api/feed', async ({ user, url }) => J(await social.getFeed(user, Object.fromEntries(url.searchParams))));
route('GET', '/api/pause-ideas', async () => J({ ideas: PAUSE_IDEAS }));
route('GET', '/api/surprise/today', async ({ user }) => J({ card: await surpriseCardFor(user.id) }));

// круги и игры
route('GET', '/api/circles', async ({ user }) => J({ circles: await social.listCircles(user) }));
route('POST', '/api/circles', async ({ user, body }) => { const c = await social.createCircle(user, body); return J({ circle: await social.getCircle(user, c.id) }, 201); });
route('POST', '/api/circles/join', async ({ req, user, body }) => { rateLimit(`join:${user.id}`, 30); const c = await social.joinCircle(user, body.invite_code); return J({ circle: await social.getCircle(user, c.id) }); });
route('GET', '/api/circles/:id', async ({ user, params }) => J({ circle: await social.getCircle(user, params.id) }));
route('POST', '/api/circles/:id/leave', async ({ user, params }) => { await social.leaveCircle(user, params.id); return J({ ok: true }); });
route('DELETE', '/api/circles/:id', async ({ user, params }) => { await social.deleteCircle(user, params.id); return J({ ok: true }); });
route('GET', '/api/challenges', async ({ user }) => J({ challenges: await social.listChallenges(user), pro_preview: !config.billingEnabled }));
route('POST', '/api/challenges/:id/join', async ({ user, params }) => J(await social.joinChallenge(user, params.id)));
route('POST', '/api/challenges/:id/leave', async ({ user, params }) => { await social.leaveChallenge(user, params.id); return J({ ok: true }); });

// биллинг
route('GET', '/api/products', async () => {
  const rows = (await query('SELECT code, title, product_type, billing_period, price_amount, currency, entitlements_granted FROM products WHERE is_active ORDER BY price_amount')).rows;
  return J({ billing_enabled: config.billingEnabled, products: rows.map((p) => ({ ...p, price_amount: Number(p.price_amount) })) });
}, { public: true });
route('POST', '/api/billing/waitlist', async ({ user, body }) => {
  const code = cleanText(body.product_code, 64, 'продукт');
  await query('INSERT INTO waitlist (user_id, product_code) VALUES ($1,$2) ON CONFLICT (user_id) DO UPDATE SET product_code = EXCLUDED.product_code', [user.id, code]);
  return J({ ok: true, message: 'Записали тебя в лист ожидания. Мы напишем один раз, когда Pro откроется.' });
});
route('POST', '/api/billing/checkout', async () => {
  if (!config.billingEnabled) throw new HttpError(409, 'billing_disabled', 'Платежи пока не подключены — Pro-функции открыты для знакомства.');
  throw new HttpError(501, 'not_implemented', 'Адаптер платёжного шлюза не настроен.');
});
route('POST', '/api/webhooks/payments', async ({ rawBody, req }) => {
  if (!verifySignature(rawBody.toString('utf8'), req.headers['x-signature'])) throw new HttpError(401, 'bad_signature', 'Неверная подпись');
  let ev; try { ev = JSON.parse(rawBody.toString('utf8')); } catch { throw bad('validation', 'Некорректный JSON'); }
  const r = await processBillingEvent(ev);
  return J({ received: true, result: r.status }); // дубль тоже 200 OK
}, { public: true, raw: true });

// медиа (EXIF удаляется перекодированием через sharp; без sharp загрузка отключена, чтобы метаданные не утекли)
route('POST', '/api/media', async ({ user, rawBody, req }) => {
  if (!/^image\/(jpeg|png|webp|heic)$/.test(req.headers['content-type'] || '')) throw bad('validation', 'Поддерживаются JPEG, PNG и WebP');
  let sharp; try { sharp = require('sharp'); } catch { throw new HttpError(501, 'media_disabled', 'Загрузка фото на этом сервере пока не включена.'); }
  let out; try { out = await sharp(rawBody).rotate().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true }).webp({ quality: 80 }).toBuffer(); }
  catch { throw bad('validation', 'Не удалось прочитать изображение'); }
  const id = crypto.randomUUID(); const dir = path.join(config.uploadDir, user.id);
  await fs.mkdir(dir, { recursive: true }); await fs.writeFile(path.join(dir, `${id}.webp`), out);
  return J({ url: `/uploads/${user.id}/${id}.webp` }, 201);
}, { raw: true, rawLimit: 8_000_000 });

// ---------- диспетчер ----------
const SECURITY = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY',
};

function send(res, status, data, headers = {}) {
  const body = typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data);
  res.writeHead(status, { ...SECURITY, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}

async function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  let base = PUBLIC_DIR;
  if (rel.startsWith('/uploads/')) { base = config.uploadDir; rel = rel.slice('/uploads'.length); }
  const file = path.normalize(path.join(base, rel));
  if (!file.startsWith(path.normalize(base))) return send(res, 403, { error: 'forbidden' });
  try {
    const data = await fs.readFile(file);
    const ext = path.extname(file);
    send(res, 200, data, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': file.endsWith('sw.js') || ext === '.html' ? 'no-cache' : 'public, max-age=3600' });
  } catch { send(res, 404, { error: 'not_found' }); }
}

export async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  try {
    if (!url.pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'method_not_allowed' });
      return await serveStatic(req, res, decodeURIComponent(url.pathname));
    }
    const r = routes.map((x) => ({ x, m: x.method === req.method ? x.re.exec(url.pathname) : null })).find((y) => y.m);
    if (!r) return send(res, 404, { error: 'not_found', message: 'Такого пути нет.' });
    const { x } = r;
    // CSRF: все изменяющие запросы (кроме вебхука с подписью) обязаны нести кастомный заголовок
    if (req.method !== 'GET' && !x.public && req.headers['x-requested-with'] !== 'kartu') throw new HttpError(403, 'csrf', 'Запрос отклонён');
    if (req.method !== 'GET' && x.public && !x.raw && req.headers['x-requested-with'] !== 'kartu') throw new HttpError(403, 'csrf', 'Запрос отклонён');
    let user = null;
    if (!x.public || req.headers.cookie) user = await acc.userByToken(cookieOf(req, COOKIE));
    if (!x.public && !user) throw new HttpError(401, 'unauthorized', 'Войди, чтобы продолжить.');
    const ctx = { req, res, url, params: r.m.groups || {}, user };
    if (x.raw) ctx.rawBody = await readBody(req, x.rawLimit || 1_000_000);
    else if (req.method !== 'GET') ctx.body = await readJson(req);
    const out = await x.handler(ctx);
    send(res, out.status, out.data);
  } catch (e) {
    if (e instanceof HttpError) return send(res, e.status, { error: e.code, message: e.message });
    if (e && ['22P02', '22003', '23514', '22001'].includes(e.code)) return send(res, 400, { error: 'validation', message: 'Некоторые значения не подошли — проверь поля.' });
    console.error(e);
    send(res, 500, { error: 'internal', message: 'Что-то пошло не так на нашей стороне. Попробуй ещё раз.' });
  }
}
