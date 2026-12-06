import { bad } from './errors.js';

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MOVE_TYPES = ['stroke', 'saved_impulse', 'creative_pause', 'surprise_card', 'closed_loop'];
export const ISLAND_CODES = ['calm', 'beauty', 'bold_steps', 'flow'];
export const VISIBILITY = ['private', 'circle', 'public'];
export const SPARK_TYPES = ['bold_move', 'inspiring', 'calm_pause', 'warm_support'];
export const PALETTES = ['terracotta', 'botanical', 'ink_gold', 'nordic_mist'];
export const ELEMENT_KINDS = ['brush_stroke', 'petal', 'star_burst', 'sticker', 'golden_contour'];
export const STICKERS = ['sun', 'leaf', 'heart', 'moon', 'wave', 'seed'];

// Текст: убираем управляющие символы, обрезаем пробелы. HTML не хранится «как разметка» —
// на выводе используется textContent (клиент) + CSP; здесь только нормализация и лимит длины.
export function cleanText(v, max, field = 'text', { required = false } = {}) {
  if (v === undefined || v === null || v === '') {
    if (required) throw bad('validation', `Поле «${field}» не заполнено`);
    return null;
  }
  if (typeof v !== 'string') throw bad('validation', `Поле «${field}» должно быть текстом`);
  const s = v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
  if (!s && required) throw bad('validation', `Поле «${field}» не заполнено`);
  if (s.length > max) throw bad('validation', `Поле «${field}» длиннее ${max} символов`);
  return s || null;
}

export function cleanAmount(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = typeof v === 'string' ? Number(v.replace(',', '.')) : v;
  if (!Number.isFinite(n) || n <= 0 || n > 9_999_999_999) throw bad('validation', 'Сумма должна быть положительным числом');
  return Math.round(n * 100) / 100;
}

const clamp = (n, a, b, d) => (Number.isFinite(Number(n)) ? Math.min(b, Math.max(a, Number(n))) : d);

// Белый список визуальных атрибутов. Любые чужие ключи (в т.ч. попытка протащить amount) отбрасываются.
export function cleanVisualPayload(p, forcedKind) {
  const src = p && typeof p === 'object' && !Array.isArray(p) ? p : {};
  const kind = forcedKind || (ELEMENT_KINDS.includes(src.kind) ? src.kind : 'brush_stroke');
  const out = {
    kind,
    x: clamp(src.x, 0, 1, 0.5),
    y: clamp(src.y, 0, 1, 0.5),
    scale: clamp(src.scale, 0.3, 3, 1),
    angle: clamp(src.angle, -360, 360, 0),
    color: typeof src.color === 'string' && /^#[0-9a-f]{6}$/i.test(src.color) ? src.color.toLowerCase() : null,
  };
  if (kind === 'sticker') out.sticker = STICKERS.includes(src.sticker) ? src.sticker : 'sun';
  return out;
}

export function oneOf(v, list, field) {
  if (!list.includes(v)) throw bad('validation', `Недопустимое значение поля «${field}»`);
  return v;
}

export function mediaUrl(v) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || !/^\/uploads\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.webp$/i.test(v)) throw bad('validation', 'Недопустимая ссылка на медиа');
  return v;
}
