// Минимальный клиент PostgreSQL (extended query protocol, text-формат, trust/cleartext/md5 auth).
// Нужен, чтобы проект работал без внешних зависимостей. В проде можно поставить `pg` —
// src/db.js автоматически выберет его (интерфейс идентичен: query(sql, params) -> { rows }).
import net from 'node:net';
import crypto from 'node:crypto';

const OID = { BOOL: 16, INT8: 20, INT2: 21, INT4: 23, JSON: 114, JSONB: 3802, TS: 1114, TSTZ: 1184 };

function parseValue(oid, s) {
  if (s === null) return null;
  switch (oid) {
    case OID.BOOL: return s === 't';
    case OID.INT2: case OID.INT4: return Number(s);
    case OID.INT8: { const n = Number(s); return Number.isSafeInteger(n) ? n : s; }
    case OID.JSON: case OID.JSONB: return JSON.parse(s);
    case OID.TS: case OID.TSTZ: return new Date(s.replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00'));
    default: return s; // numeric остаётся строкой (без потери точности), date — строкой 'YYYY-MM-DD'
  }
}

function encodeParam(v) {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

const i32 = (n) => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
const i16 = (n) => { const b = Buffer.alloc(2); b.writeInt16BE(n); return b; };
const cstr = (s) => Buffer.concat([Buffer.from(s, 'utf8'), Buffer.from([0])]);
function msg(type, ...parts) {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from(type), i32(body.length + 4), body]);
}

class Connection {
  constructor(cfg) { this.cfg = cfg; this.buf = Buffer.alloc(0); this.waiters = []; this.busy = false; }

  async connect() {
    await new Promise((resolve, reject) => {
      this.sock = net.connect({ host: this.cfg.host, port: this.cfg.port }, resolve);
      this.sock.once('error', reject);
    });
    this.sock.on('data', (d) => { this.buf = Buffer.concat([this.buf, d]); this._drain(); });
    this.sock.on('error', (e) => this._fail(e));
    this.sock.on('close', () => this._fail(new Error('connection closed')));
    const params = Buffer.concat([cstr('user'), cstr(this.cfg.user), cstr('database'), cstr(this.cfg.database), Buffer.from([0])]);
    const len = params.length + 8;
    this.sock.write(Buffer.concat([i32(len), i32(196608), params]));
    for (;;) {
      const m = await this._next();
      if (m.type === 'R') {
        const code = m.body.readInt32BE(0);
        if (code === 0) continue;
        if (code === 3) this.sock.write(msg('p', cstr(this.cfg.password || '')));
        else if (code === 5) {
          const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
          const h = 'md5' + md5(Buffer.concat([Buffer.from(md5((this.cfg.password || '') + this.cfg.user)), m.body.subarray(4, 8)]));
          this.sock.write(msg('p', cstr(h)));
        } else throw new Error('Метод аутентификации PostgreSQL не поддерживается встроенным клиентом (SCRAM). Установите пакет `pg`.');
      } else if (m.type === 'E') throw this._err(m.body);
      else if (m.type === 'Z') return;
    }
  }

  _err(body) {
    const f = {}; let i = 0;
    while (i < body.length && body[i] !== 0) { const k = String.fromCharCode(body[i++]); const e = body.indexOf(0, i); f[k] = body.toString('utf8', i, e); i = e + 1; }
    const err = new Error(f.M || 'postgres error'); err.code = f.C; err.detail = f.D; err.constraint = f.n; return err;
  }

  _fail(e) { this.dead = true; const w = this.waiters.splice(0); w.forEach((x) => x.reject(e)); }

  _drain() {
    while (this.buf.length >= 5) {
      const len = this.buf.readInt32BE(1);
      if (this.buf.length < len + 1) return;
      const m = { type: String.fromCharCode(this.buf[0]), body: this.buf.subarray(5, len + 1) };
      this.buf = this.buf.subarray(len + 1);
      const w = this.waiters.shift();
      if (w) w.resolve(m); else (this.queue ||= []).push(m);
    }
  }

  _next() {
    if (this.queue?.length) return Promise.resolve(this.queue.shift());
    if (this.dead) return Promise.reject(new Error('connection closed'));
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }

  async _collect(toError) {
    let fields = [], rows = [], err = null, tag = '';
    for (;;) {
      const m = await this._next();
      if (m.type === 'T') {
        const n = m.body.readInt16BE(0); let o = 2; fields = [];
        for (let k = 0; k < n; k++) { const e = m.body.indexOf(0, o); const name = m.body.toString('utf8', o, e); o = e + 1; const oid = m.body.readInt32BE(o + 6); o += 18; fields.push({ name, oid }); }
      } else if (m.type === 'D') {
        const n = m.body.readInt16BE(0); let o = 2; const row = {};
        for (let k = 0; k < n; k++) { const l = m.body.readInt32BE(o); o += 4; let v = null; if (l >= 0) { v = m.body.toString('utf8', o, o + l); o += l; } row[fields[k].name] = parseValue(fields[k].oid, v); }
        rows.push(row);
      } else if (m.type === 'C') tag = m.body.toString('utf8', 0, m.body.length - 1);
      else if (m.type === 'E') err = this._err(m.body);
      else if (m.type === 'Z') { if (err) throw err; const rc = Number(tag.split(' ').pop()); return { rows, rowCount: Number.isFinite(rc) ? rc : rows.length }; }
    }
  }

  async query(sql, params = []) {
    const binds = params.map((p) => { const e = encodeParam(p); return e === null ? i32(-1) : Buffer.concat([i32(Buffer.byteLength(e)), Buffer.from(e)]); });
    this.sock.write(Buffer.concat([
      msg('P', cstr(''), cstr(sql), i16(0)),
      msg('B', cstr(''), cstr(''), i16(0), i16(params.length), ...binds, i16(0)),
      msg('D', Buffer.from('P'), cstr('')),
      msg('E', cstr(''), i32(0)),
      msg('S'),
    ]));
    return this._collect();
  }

  // simple protocol — несколько операторов за раз (миграции)
  async simple(sql) { this.sock.write(msg('Q', cstr(sql))); return this._collect(); }
  close() { try { this.sock.end(msg('X')); } catch { /* ignore */ } }
}

export class Pool {
  constructor(url, max = 8) {
    const u = new URL(url);
    this.cfg = { host: u.hostname, port: Number(u.port || 5432), user: decodeURIComponent(u.username), password: decodeURIComponent(u.password), database: u.pathname.slice(1) };
    this.max = max; this.idle = []; this.count = 0; this.wait = [];
  }
  async acquire() {
    while (this.idle.length) { const c = this.idle.pop(); if (!c.dead) return c; this.count--; }
    if (this.count < this.max) { this.count++; const c = new Connection(this.cfg); try { await c.connect(); } catch (e) { this.count--; throw e; } return c; }
    return new Promise((resolve) => this.wait.push(resolve));
  }
  release(c) {
    if (c.dead) { this.count--; return; }
    const w = this.wait.shift(); if (w) w(c); else this.idle.push(c);
  }
  async query(sql, params) { const c = await this.acquire(); try { return await c.query(sql, params); } finally { this.release(c); } }
  async simple(sql) { const c = await this.acquire(); try { return await c.simple(sql); } finally { this.release(c); } }
  async connect() { const c = await this.acquire(); return { query: (s, p) => c.query(s, p), release: () => this.release(c) }; }
  async end() { [...this.idle].forEach((c) => c.close()); this.idle = []; }
}
