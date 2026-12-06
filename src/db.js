import { config } from './config.js';
import { Pool as LitePool } from './pg-lite.js';

let pool;
export async function getDb() {
  if (pool) return pool;
  try {
    const pg = (await import('pg')).default; // если пакет `pg` установлен — используем его
    pool = new pg.Pool({ connectionString: config.databaseUrl });
  } catch { pool = new LitePool(config.databaseUrl); }
  return pool;
}

// Транзакция: tx(async (q) => { await q('...', []) })
export async function tx(fn) {
  const db = await getDb();
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    const out = await fn((sql, p) => c.query(sql, p));
    await c.query('COMMIT');
    return out;
  } catch (e) { try { await c.query('ROLLBACK'); } catch { /* ignore */ } throw e; }
  finally { c.release(); }
}
export async function query(sql, params) { return (await getDb()).query(sql, params); }
export async function closeDb() { if (pool) { await pool.end(); pool = null; } }
