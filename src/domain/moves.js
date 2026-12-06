import { query, tx } from '../db.js';
import { config } from '../config.js';
import { bad, unprocessable, HttpError } from './errors.js';
import { calcVisualProgress } from './progress.js';
import { cleanAmount, cleanText, cleanVisualPayload, mediaUrl, oneOf, MOVE_TYPES, ISLAND_CODES, VISIBILITY, UUID_RE } from './sanitize.js';
import { requireEntitlement } from './billing.js';
import { surpriseCardFor } from './surprise.js';
import { toOwnMoveDTO, toOwnIslandDTO } from './dto.js';

export const ISLAND_MOVE_TYPES = ['stroke', 'saved_impulse', 'closed_loop'];

function weekStartUTC(d = new Date()) {
  const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7)); // понедельник
  return x;
}

/**
 * Мягкий «Красивый лимит»: сумма штрихов на Острове Красоты за текущую неделю против weekly_personal_limit.
 * Наружу — только процент (никаких «красных» состояний; суммы только владельцу и без режима «Без цифр»).
 */
export async function weeklyLimitState(user, season, runQuery = query) {
  if (season.weekly_personal_limit === null || season.weekly_personal_limit === undefined) return { configured: false };
  const used = Number((await runQuery(
    `SELECT COALESCE(SUM(m.amount),0) AS used FROM moves m JOIN islands i ON i.id = m.island_id
      WHERE m.user_id = $1 AND m.season_id = $2 AND m.move_type = 'stroke' AND i.code = 'beauty' AND m.created_at >= $3`,
    [user.id, season.id, weekStartUTC()])).rows[0].used);
  const limit = Number(season.weekly_personal_limit);
  const ratio = limit > 0 ? used / limit : 0;
  const out = { configured: true, percent: Math.min(100, Math.round(ratio * 100)), reached: ratio >= 1 };
  if (user.show_exact_amounts_to_self) { out.used = used; out.limit = limit; }
  return out;
}

export async function activeSeason(userId, runQuery = query) {
  return (await runQuery('SELECT * FROM seasons WHERE user_id = $1 AND is_active ORDER BY created_at DESC LIMIT 1', [userId])).rows[0] || null;
}

async function refreshChallenges(q, userId) {
  await q(
    `UPDATE challenge_participants cp SET completed_days = LEAST(c.duration_days, (
        SELECT count(DISTINCT (m.created_at AT TIME ZONE 'UTC')::date) FROM moves m
         WHERE m.user_id = cp.user_id AND m.created_at >= GREATEST(cp.joined_at, c.starts_at) AND m.created_at <= c.ends_at))
      FROM challenges c WHERE c.id = cp.challenge_id AND cp.user_id = $1 AND now() BETWEEN c.starts_at AND c.ends_at`, [userId]);
}

/**
 * Создание хода. Идемпотентно по idempotency_key: повтор того же ключа возвращает исходный ход
 * и НЕ меняет остров второй раз.
 */
export async function createMove(user, body) {
  const key = body.idempotency_key;
  if (typeof key !== 'string' || !UUID_RE.test(key)) throw bad('validation', 'Нужен idempotency_key (UUID)');
  const moveType = oneOf(body.move_type, MOVE_TYPES, 'move_type');
  const amount = cleanAmount(body.amount);
  const note = cleanText(body.reflection_note, 500, 'заметка');
  const media = mediaUrl(body.media_url);
  if (media && !media.startsWith(`/uploads/${user.id}/`)) throw bad('validation', 'Можно прикреплять только свои загрузки');
  const visibility = body.visibility ? oneOf(body.visibility, VISIBILITY, 'visibility') : user.privacy_default;
  if (amount !== null && !['stroke', 'saved_impulse'].includes(moveType)) throw bad('validation', 'Сумма доступна только для штриха и спасённого импульса');

  return tx(async (q) => {
    const dup = (await q('SELECT * FROM moves WHERE idempotency_key = $1', [key])).rows[0];
    if (dup) {
      if (dup.user_id !== user.id) throw new HttpError(409, 'conflict', 'Ключ уже использован');
      return buildResult(q, user, dup, true);
    }

    const season = body.season_id
      ? (await q('SELECT * FROM seasons WHERE id = $1 AND user_id = $2', [body.season_id, user.id])).rows[0]
      : await activeSeason(user.id, q);
    if (!season) throw unprocessable('no_season', 'Сначала создай сезон — это займёт полминуты');

    let island = null;
    if (ISLAND_MOVE_TYPES.includes(moveType) || body.island_code || body.island_id) {
      const sql = body.island_id
        ? ['SELECT * FROM islands WHERE id = $1 AND season_id = $2 FOR UPDATE', [body.island_id, season.id]]
        : ['SELECT * FROM islands WHERE code = $1 AND season_id = $2 FOR UPDATE', [oneOf(body.island_code, ISLAND_CODES, 'island_code'), season.id]];
      island = (await q(...sql)).rows[0];
      if (!island) throw bad('validation', 'Остров не найден в этом сезоне');
    }

    // Лимит бесплатных штрихов (только при включённом биллинге)
    if (moveType === 'stroke' && config.billingEnabled) {
      const used = (await q(
        `SELECT count(*)::int AS n FROM moves WHERE user_id = $1 AND move_type = 'stroke' AND created_at >= $2`, [user.id, weekStartUTC()])).rows[0].n;
      if (used >= config.freeStrokesPerWeek) {
        await requireEntitlement(user.id, 'unlimited_strokes', 'Холст на этой неделе уже красиво заполнен. С Pro штрихов можно делать сколько хочется.');
      }
    }

    let payload; let finalNote = note;
    const prevProgress = island ? island.visual_progress : null;

    if (moveType === 'saved_impulse') payload = cleanVisualPayload(body.visual_payload, 'star_burst');
    else if (moveType === 'closed_loop') {
      if (!island) throw bad('validation', 'Выбери остров, который хочешь замкнуть');
      if (island.visual_progress < 100 && body.manual !== true) {
        throw unprocessable('loop_not_ready', 'Контур пока не замкнулся сам — если цель достигнута, можно завершить её вручную.');
      }
      payload = { ...cleanVisualPayload(body.visual_payload, 'golden_contour') };
    } else if (moveType === 'creative_pause') {
      if (!note) throw bad('validation', 'Расскажи, какое маленькое восстановление ты выбрал(а)');
      payload = cleanVisualPayload(body.visual_payload, 'petal');
    } else if (moveType === 'surprise_card') {
      const card = await surpriseCardFor(user.id);
      payload = { ...cleanVisualPayload(body.visual_payload, 'sticker'), card_id: card?.id ?? null };
      finalNote = note || (card ? card.title : null);
    } else payload = cleanVisualPayload(body.visual_payload);

    const ins = (await q(
      `INSERT INTO moves (idempotency_key, user_id, season_id, island_id, move_type, amount, reflection_note, visual_payload, media_url, visibility)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (idempotency_key) DO NOTHING RETURNING *`,
      [key, user.id, season.id, island?.id ?? null, moveType, amount, finalNote, payload, media, visibility])).rows[0];
    if (!ins) { // гонка: параллельный запрос с тем же ключом победил
      const again = (await q('SELECT * FROM moves WHERE idempotency_key = $1', [key])).rows[0];
      return buildResult(q, user, again, true);
    }

    if (island && (moveType === 'stroke' || moveType === 'saved_impulse')) {
      const strokes = island.strokes_count + 1;
      const current = Number(island.current_amount) + (amount || 0);
      const progress = calcVisualProgress({ targetAmount: island.target_amount, currentAmount: current, strokesCount: strokes });
      await q('UPDATE islands SET strokes_count = $2, current_amount = $3, visual_progress = $4 WHERE id = $1', [island.id, strokes, current, progress]);
    } else if (island && moveType === 'closed_loop' && island.visual_progress < 100) {
      await q('UPDATE islands SET visual_progress = 100 WHERE id = $1', [island.id]);
    }
    await refreshChallenges(q, user.id);

    const res = await buildResult(q, user, ins, false);
    res.suggestions = {
      loop_ready: !!island && moveType !== 'closed_loop' && prevProgress < 100 && res.island.visual_progress === 100,
      suggest_new_goal: moveType === 'closed_loop',
      limit: season.weekly_personal_limit !== null ? await weeklyLimitState(user, season, q) : null,
    };
    return res;
  });
}

async function buildResult(q, user, move, duplicate) {
  const row = (await q(
    `SELECT m.*, u.handle, u.display_name, u.avatar_url, i.code AS island_code, i.title AS island_title, i.visual_progress AS island_progress
       FROM moves m JOIN users u ON u.id = m.user_id LEFT JOIN islands i ON i.id = m.island_id WHERE m.id = $1`, [move.id])).rows[0];
  const island = row.island_id ? (await q('SELECT * FROM islands WHERE id = $1', [row.island_id])).rows[0] : null;
  return { duplicate, move: toOwnMoveDTO(row, user), island: island ? toOwnIslandDTO(island, user) : null };
}

/** Повторить чужой (видимый) ход себе: копируется только «тип» и узор, без суммы/заметки/медиа. */
export async function repeatMove(user, source, body) {
  if (source.move_type === 'closed_loop') throw unprocessable('not_repeatable', 'Золотой контур у каждого свой — начни с нового штриха.');
  const key = body.idempotency_key;
  return createMove(user, {
    idempotency_key: key,
    move_type: source.move_type,
    island_code: source.island_code || (ISLAND_MOVE_TYPES.includes(source.move_type) ? 'calm' : undefined),
    visual_payload: source.visual_payload,
    reflection_note: source.move_type === 'creative_pause' ? (source.reflection_note || 'Тоже беру эту паузу') : undefined,
    visibility: body.visibility,
  });
}
