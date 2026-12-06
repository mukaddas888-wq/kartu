import http from 'node:http';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const PSQL = '/usr/lib/postgresql/16/bin/psql';
const ADMIN = ['-h', '127.0.0.1', '-p', '5433', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-q'];
export const TEST_URL = 'postgres://postgres@127.0.0.1:5433/kartu_test';
process.env.DATABASE_URL = TEST_URL;
process.env.RATE_LIMIT_AUTH = '100000';
process.env.UPLOAD_DIR = '/tmp/kartu-test-uploads/';

export function resetDb() {
  execFileSync(PSQL, [...ADMIN, '-d', 'postgres', '-c', 'DROP DATABASE IF EXISTS kartu_test', '-c', 'CREATE DATABASE kartu_test']);
  execFileSync('node', ['scripts/migrate.js'], { env: { ...process.env }, stdio: 'ignore' });
}

export async function startServer() {
  const { handle } = await import('../src/app.js');
  const server = http.createServer(handle);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

export class Client {
  constructor(base) { this.base = base; this.cookie = ''; }
  async req(method, path, body, headers = {}) {
    const res = await fetch(this.base + path, {
      method, headers: { 'content-type': 'application/json', 'x-requested-with': 'kartu', ...(this.cookie ? { cookie: this.cookie } : {}), ...headers },
      body: body === undefined ? undefined : typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body),
    });
    const sc = res.headers.get('set-cookie'); if (sc) this.cookie = sc.split(';')[0];
    const text = await res.text(); let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, json, text, headers: res.headers };
  }
  get = (p) => this.req('GET', p);
  post = (p, b = {}) => this.req('POST', p, b);
  patch = (p, b) => this.req('PATCH', p, b);
  put = (p, b) => this.req('PUT', p, b);
  del = (p, b) => this.req('DELETE', p, b);
  async signup(handle) { const r = await this.post('/api/auth/register', { handle, display_name: handle.toUpperCase(), password: 'password-' + handle }); if (r.status !== 201) throw new Error(JSON.stringify(r.json)); this.user = r.json.user; return this; }
}

export const uuid = () => crypto.randomUUID();
export const rmUploads = () => fs.rmSync('/tmp/kartu-test-uploads', { recursive: true, force: true });
