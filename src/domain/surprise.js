import crypto from 'node:crypto';
import { query } from '../db.js';

// Карточка дня детерминирована: sha256(user_id + дата UTC) → индекс. Никаких пушей.
export async function surpriseCardFor(userId, date = new Date().toISOString().slice(0, 10)) {
  const cards = (await query('SELECT id, title, prompt, island FROM surprise_cards ORDER BY id')).rows;
  if (!cards.length) return null;
  const n = crypto.createHash('sha256').update(`${userId}${date}`).digest().readUInt32BE(0);
  return cards[n % cards.length];
}

export const PAUSE_IDEAS = [
  'Прогулка до ближайшего парка без наушников',
  'Чашка чая у окна и десять медленных вдохов',
  'Позвонить близкому человеку просто так',
  'Раскрасить страничку или набросать каракули',
  'Принять тёплый душ и включить любимую музыку',
  'Перебрать одну полку и найти забытую любимую вещь',
  'Посмотреть на небо пять минут',
  'Приготовить что-то простое из того, что уже есть дома',
];
