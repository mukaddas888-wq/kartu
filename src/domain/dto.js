// ЕДИНЫЙ маппер ответов. Zero-Flex Rule: для чужих запросов суммы не попадают в ответ физически —
// DTO собирается по белому списку (никаких spread строки БД), а SQL ленты вообще не выбирает amount.
import { cleanVisualPayload, SPARK_TYPES } from './sanitize.js';

const iso = (d) => (d instanceof Date ? d.toISOString() : d);

export function feedText(type, islandTitle) {
  const where = islandTitle ? ` на «${islandTitle}»` : '';
  switch (type) {
    case 'stroke': return `Добавил(а) штрих${where}`;
    case 'saved_impulse': return `Перенаправил(а) импульс${islandTitle ? ` на «${islandTitle}»` : ''}`;
    case 'creative_pause': return 'Сделал(а) творческую паузу';
    case 'surprise_card': return 'Открыл(а) сюрприз-конверт';
    case 'closed_loop': return `Замкнул(а) золотой контур${where}`;
    default: return 'Сделал(а) ход';
  }
}

function sparksBlock(row) {
  const counts = {}; let total = 0;
  for (const t of SPARK_TYPES) { const n = Number(row.spark_counts?.[t] || 0); counts[t] = n; total += n; }
  return { counts, total };
}

/** Публичный DTO хода: НИКОГДА не содержит amount / target_amount / current_amount. */
export function toPublicMoveDTO(row) {
  const kind = row.move_type === 'saved_impulse' ? 'star_burst' : row.move_type === 'closed_loop' ? 'golden_contour' : undefined;
  return {
    id: row.id,
    move_type: row.move_type,
    feed_text: feedText(row.move_type, row.island_title),
    reflection_note: row.reflection_note ?? null,
    media_url: row.media_url ?? null,
    visibility: row.visibility,
    created_at: iso(row.created_at),
    visual: cleanVisualPayload(row.visual_payload, kind),
    island: row.island_code ? { code: row.island_code, title: row.island_title, visual_progress: row.island_progress ?? 0 } : null,
    author: { id: row.user_id, handle: row.handle, display_name: row.display_name, avatar_url: row.avatar_url ?? null },
    sparks: sparksBlock(row),
    my_spark: row.my_spark ?? null,
    is_mine: !!row.is_mine,
  };
}

/** Владелец видит свою сумму — только если не включён режим «Без цифр». */
export function toOwnMoveDTO(row, requester) {
  const dto = { ...toPublicMoveDTO({ ...row, is_mine: true }) };
  if (requester.show_exact_amounts_to_self && row.amount !== null && row.amount !== undefined) dto.amount = Number(row.amount);
  return dto;
}

/** Диспетчер по ТЗ: requester_id != owner_id → публичный DTO. */
export function toMoveDTO(row, requester) {
  return requester && requester.id === row.user_id ? toOwnMoveDTO(row, requester) : toPublicMoveDTO(row);
}

export function toPublicIslandDTO(i) {
  return { code: i.code, title: i.title, visual_progress: i.visual_progress, strokes_count: i.strokes_count };
}

export function toOwnIslandDTO(i, requester) {
  const dto = { id: i.id, ...toPublicIslandDTO(i), has_target: i.target_amount !== null && i.target_amount !== undefined };
  if (requester.show_exact_amounts_to_self) {
    dto.target_amount = i.target_amount === null ? null : Number(i.target_amount);
    dto.current_amount = Number(i.current_amount);
  }
  return dto;
}

export function toSeasonDTO(s, requester) {
  const dto = {
    id: s.id, title: s.title, theme_palette: s.theme_palette, start_date: s.start_date, end_date: s.end_date,
    is_active: s.is_active, currency: s.currency, has_weekly_limit: s.weekly_personal_limit !== null,
  };
  if (requester.show_exact_amounts_to_self) dto.weekly_personal_limit = s.weekly_personal_limit === null ? null : Number(s.weekly_personal_limit);
  return dto;
}

export function toUserDTO(u) {
  return {
    id: u.id, handle: u.handle, display_name: u.display_name, avatar_url: u.avatar_url ?? null, bio: u.bio ?? null,
    privacy_default: u.privacy_default, show_exact_amounts_to_self: u.show_exact_amounts_to_self, created_at: iso(u.created_at),
  };
}

export const toPublicUserDTO = (u) => ({ id: u.id, handle: u.handle, display_name: u.display_name, avatar_url: u.avatar_url ?? null, bio: u.bio ?? null });
