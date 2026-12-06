// node scripts/migrate.js [--seed]  — применяет db/migrations/*.sql по порядку (с журналом) и seed при первом запуске
import fs from 'node:fs';
import path from 'node:path';
import { getDb } from '../src/db.js';

const root = new URL('../db/', import.meta.url).pathname;
const pool = await getDb(); // `pg`, если установлен (нужен для SCRAM/SSL на хостинге), иначе встроенный клиент
const exec = (sql) => (pool.simple ? pool.simple(sql) : pool.query(sql));
await exec('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ DEFAULT now())');
const done = new Set((await pool.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
for (const f of fs.readdirSync(path.join(root, 'migrations')).sort()) {
  if (done.has(f)) continue;
  await exec(fs.readFileSync(path.join(root, 'migrations', f), 'utf8'));
  await pool.query('INSERT INTO schema_migrations(name) VALUES ($1)', [f]);
  console.log('applied', f);
}
const seeded = (await pool.query('SELECT count(*)::int AS n FROM surprise_cards')).rows[0].n;
if (process.argv.includes('--seed') || seeded === 0) {
  if (seeded === 0) { await exec(fs.readFileSync(path.join(root, 'seed.sql'), 'utf8')); console.log('seeded'); }
}
await pool.end(); process.exit(0);
