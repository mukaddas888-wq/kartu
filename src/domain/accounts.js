import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { query, tx } from '../db.js';
import { config } from '../config.js';
import { HttpError, bad } from './errors.js';
import { cleanText, oneOf, mediaUrl, VISIBILITY, PALETTES, UUID_RE } from './sanitize.js';
import { requireEntitlement } from './billing.js';
import { config as cfg } from '../config.js';

// ---------- пароли и сессии ----------
export function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return `${salt.toString('hex')}:${crypto.scryptSync(pw, salt, 64).toString('hex')}`;
}
export function checkPassword(pw, stored) {
  if (!stored) return false;
  const [s, h] = stored.split(':');
  const hash = crypto.scryptSync(pw, Buffer.from(s, 'hex'), 64);
  return crypto.timingSafeEqual(hash, Buffer.from(h, 'hex'));
}
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');

export async function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  await query(`INSERT INTO sessions (token, user_id, expires_at) VALUES ($1,$2, now() + interval '30 days')`, [sha(token), userId]);
  return token;
}
export async function userByToken(token) {
  if (!token || !/^[0-9a-f]{64}$/.test(token)) return null;
  const r = await query(`SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = $1 AND s.expires_at > now()`, [sha(token)]);
  return r.rows[0] || null;
}
export const destroySession = (token) => query('DELETE FROM sessions WHERE token = $1', [sha(token || '')]);

export async function register(body) {
  const handle = String(body.handle || '').trim().toLowerCase();
  if (!/^[a-z0-9_]{3,32}$/.test(handle)) throw bad('validation', 'Ник: 3–32 символа, латиница, цифры и «_»');
  const display = cleanText(body.display_name, 64, 'имя', { required: true });
  const pw = String(body.password || '');
  if (pw.length < 8 || pw.length > 200) throw bad('validation', 'Пароль — от 8 символов');
  const r = await query(
    `INSERT INTO users (handle, display_name, password_hash) VALUES ($1,$2,$3) ON CONFLICT (handle) DO NOTHING RETURNING *`, [handle, display, hashPassword(pw)]);
  if (!r.rows[0]) throw new HttpError(409, 'handle_taken', 'Этот ник уже занят — попробуй другой.');
  return r.rows[0];
}

export async function login(body) {
  const handle = String(body.handle || '').trim().toLowerCase();
  const u = (await query('SELECT * FROM users WHERE handle = $1', [handle])).rows[0];
  const ok = u ? checkPassword(String(body.password || ''), u.password_hash) : (checkPassword('x', hashPassword('y')), false);
  if (!ok) throw new HttpError(401, 'bad_credentials', 'Ник или пароль не подошли.');
  return u;
}

export async function updateProfile(user, body) {
  const sets = []; const p = [user.id];
  const add = (col, v) => { p.push(v); sets.push(`${col} = $${p.length}`); };
  if ('display_name' in body) add('display_name', cleanText(body.display_name, 64, 'имя', { required: true }));
  if ('bio' in body) add('bio', cleanText(body.bio, 240, 'о себе'));
  if ('privacy_default' in body) add('privacy_default', oneOf(body.privacy_default, VISIBILITY, 'privacy_default'));
  if ('show_exact_amounts_to_self' in body) { if (typeof body.show_exact_amounts_to_self !== 'boolean') throw bad('validation', 'Нужно true/false'); add('show_exact_amounts_to_self', body.show_exact_amounts_to_self); }
  if ('avatar_url' in body) {
    const a = mediaUrl(body.avatar_url);
    if (a && !a.startsWith(`/uploads/${user.id}/`)) throw bad('validation', 'Можно использовать только свою загрузку');
    add('avatar_url', a);
  }
  if (!sets.length) return user;
  return (await query(`UPDATE users SET ${sets.join(', ')} WHERE id = $1 RETURNING *`, p)).rows[0];
}

/** Полное удаление: медиа из хранилища, затем каскад по БД. payment_transactions остаются обезличенными (user_id → NULL) как финансовый журнал. */
export async function deleteAccount(user, password) {
  if (!checkPassword(String(password || ''), user.password_hash)) throw new HttpError(403, 'forbidden', 'Для удаления подтверди пароль.');
  await fs.rm(path.join(config.uploadDir, user.id), { recursive: true, force: true });
  await query('DELETE FROM users WHERE id = $1', [user.id]);
}

// ---------- сезоны ----------
export async function createSeason(user, body) {
  const title = cleanText(body.title, 100, 'название', { required: true });
  const palette = oneOf(body.theme_palette || 'terracotta', PALETTES, 'theme_palette');
  if (!cfg.freePalettes.includes(palette)) await requireEntitlement(user.id, 'custom_palettes', 'Эта палитра входит в Pro.');
  const days = Number(body.days || 30);
  if (![30, 90].includes(days)) throw bad('validation', 'Сезон длится 30 или 90 дней');
  const limit = body.weekly_personal_limit === undefined || body.weekly_personal_limit === null || body.weekly_personal_limit === '' ? null : Number(body.weekly_personal_limit);
  if (limit !== null && (!Number.isFinite(limit) || limit <= 0 || limit > 9_999_999_999)) throw bad('validation', 'Красивый лимит должен быть положительным числом');
  const currency = String(body.currency || 'USD').toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw bad('validation', 'Валюта — три буквы, например USD');
  return tx(async (q) => {
    await q('UPDATE seasons SET is_active = false WHERE user_id = $1 AND is_active', [user.id]);
    // 4 острова создаёт триггер БД seasons_create_islands
    return (await q(
      `INSERT INTO seasons (user_id, title, theme_palette, start_date, end_date, weekly_personal_limit, currency)
       VALUES ($1,$2,$3, CURRENT_DATE, CURRENT_DATE + ($4::int - 1), $5, $6) RETURNING *`,
      [user.id, title, palette, days, limit, currency])).rows[0];
  });
}

export async function updateSeason(user, id, body) {
  if (!UUID_RE.test(id)) throw new HttpError(404, 'not_found', 'Сезон не найден');
  const s = (await query('SELECT * FROM seasons WHERE id = $1 AND user_id = $2', [id, user.id])).rows[0];
  if (!s) throw new HttpError(404, 'not_found', 'Сезон не найден');
  const sets = []; const p = [id];
  const add = (col, v) => { p.push(v); sets.push(`${col} = $${p.length}`); };
  if ('title' in body) add('title', cleanText(body.title, 100, 'название', { required: true }));
  if ('theme_palette' in body) {
    const pal = oneOf(body.theme_palette, PALETTES, 'theme_palette');
    if (!cfg.freePalettes.includes(pal)) await requireEntitlement(user.id, 'custom_palettes', 'Эта палитра входит в Pro.');
    add('theme_palette', pal);
  }
  if ('weekly_personal_limit' in body) {
    const v = body.weekly_personal_limit === null || body.weekly_personal_limit === '' ? null : Number(body.weekly_personal_limit);
    if (v !== null && (!Number.isFinite(v) || v <= 0 || v > 9_999_999_999)) throw bad('validation', 'Красивый лимит должен быть положительным числом');
    add('weekly_personal_limit', v);
  }
  if (!sets.length) return s;
  return (await query(`UPDATE seasons SET ${sets.join(', ')} WHERE id = $1 RETURNING *`, p)).rows[0];
}
