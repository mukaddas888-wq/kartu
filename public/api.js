// Клиент API + офлайн-очередь ходов (IndexedDB, запасной вариант — localStorage).
const H = { 'content-type': 'application/json', 'x-requested-with': 'kartu' };

export async function api(method, path, body) {
  const res = await fetch(path, { method, headers: H, credentials: 'same-origin', body: body === undefined ? undefined : JSON.stringify(body) });
  let data = null; try { data = await res.json(); } catch { /* пусто */ }
  if (!res.ok) { const e = new Error(data?.message || 'Не получилось — попробуй ещё раз.'); e.status = res.status; e.code = data?.error; throw e; }
  return data;
}

// ---- очередь ----
const DB = 'kartu-queue', STORE = 'moves';
let idb = null;
function openDb() {
  if (idb) return idb;
  idb = new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) return reject(new Error('no idb'));
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: 'idempotency_key' });
    r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error);
  });
  return idb;
}
const LS = 'kartu-queue-ls';
const lsAll = () => { try { return JSON.parse(localStorage.getItem(LS) || '[]'); } catch { return []; } };
const lsSave = (a) => { try { localStorage.setItem(LS, JSON.stringify(a)); } catch { /* приватный режим */ } };
async function tx(mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => { const t = db.transaction(STORE, mode); const out = fn(t.objectStore(STORE)); t.oncomplete = () => resolve(out.result); t.onerror = () => reject(t.error); });
}
export async function queueAll() { try { return (await tx('readonly', (s) => s.getAll())) || []; } catch { return lsAll(); } }
export async function queuePut(item) { try { await tx('readwrite', (s) => s.put(item)); } catch { const a = lsAll().filter((x) => x.idempotency_key !== item.idempotency_key); a.push(item); lsSave(a); } }
export async function queueDel(key) { try { await tx('readwrite', (s) => s.delete(key)); } catch { lsSave(lsAll().filter((x) => x.idempotency_key !== key)); } }

let flushing = false;
/** Отправляет накопленные ходы по одному. 4xx (кроме 401/429) — ход отклонён: убираем из очереди; сеть/5xx — оставляем на потом. */
export async function flushQueue({ onSynced, onRejected } = {}) {
  if (flushing) return; flushing = true;
  try {
    const items = (await queueAll()).sort((a, b) => a.queued_at - b.queued_at);
    for (const it of items) {
      const { queued_at, repeat_of, ...body } = it;
      try {
        const r = repeat_of ? await api('POST', `/api/moves/${repeat_of}/repeat`, body) : await api('POST', '/api/moves', body);
        await queueDel(it.idempotency_key); onSynced?.(it, r);
      } catch (e) {
        if (e.status && e.status >= 400 && e.status < 500 && ![401, 429].includes(e.status)) { await queueDel(it.idempotency_key); onRejected?.(it, e); }
        else break; // офлайн или сервер временно недоступен — повторим позже
      }
    }
  } finally { flushing = false; }
}
