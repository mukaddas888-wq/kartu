// node scripts/seed-demo.js — демо-пользователи (пароль: demo-password), общий круг и несколько ходов.
import crypto from 'node:crypto';
import { register } from '../src/domain/accounts.js';
import { createSeason } from '../src/domain/accounts.js';
import { createMove } from '../src/domain/moves.js';
import { createCircle, joinCircle } from '../src/domain/social.js';
import { query, closeDb } from '../src/db.js';

const mk = async (handle, name) => {
  const ex = (await query('SELECT * FROM users WHERE handle = $1', [handle])).rows[0];
  if (ex) return ex; return register({ handle, display_name: name, password: 'demo-password' });
};
const anna = await mk('demo_anna', 'Анна'); const olga = await mk('demo_olga', 'Ольга');
if (!(await query('SELECT 1 FROM seasons WHERE user_id = $1', [anna.id])).rows.length) {
  for (const u of [anna, olga]) await createSeason(u, { title: 'Сезон смелых шагов', weekly_personal_limit: 80 });
  const circle = await createCircle(anna, { name: 'Подруги', rules_text: 'Без советов — только тепло.' });
  await joinCircle(olga, circle.invite_code);
  const mv = (u, over) => createMove(u, { idempotency_key: crypto.randomUUID(), visibility: 'circle', ...over });
  await mv(anna, { move_type: 'stroke', island_code: 'beauty', amount: 35, reflection_note: 'Букет за копейки — и на столе стало светлее.', visual_payload: { kind: 'petal', x: .4, y: .5 } });
  await mv(anna, { move_type: 'saved_impulse', island_code: 'bold_steps', amount: 120, reflection_note: 'Не купила третью сумку. Откладываю на курс.' });
  await mv(olga, { move_type: 'creative_pause', reflection_note: 'Час в парке без телефона.' });
  await mv(olga, { move_type: 'stroke', island_code: 'calm', visual_payload: { kind: 'brush_stroke', x: .6, y: .4 } });
  console.log('Демо создано. Вход: demo_anna / demo-password');
} else console.log('Демо уже есть. Вход: demo_anna / demo-password');
await closeDb(); process.exit(0);
