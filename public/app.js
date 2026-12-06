import { api, queuePut, queueAll, flushQueue } from './api.js';
import { renderCanvas, miniVisual, ELEMENTS, ISLAND_META } from './canvas.js';

// ---------- помощники ----------
// h(): строки всегда становятся текстовыми узлами → пользовательский текст не может стать разметкой (защита от XSS).
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (k.startsWith('aria-') && typeof v === 'boolean') { el.setAttribute(k, String(v)); continue; }
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'value') el.value = v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return el;
}
const $app = document.getElementById('app');
// fill(): replaceChildren, который пропускает false/null (результат условных `cond && node`)
const fill = (el, ...kids) => el.replaceChildren(...kids.flat().filter((k) => k !== false && k !== null && k !== undefined));
let toastT;
function toast(msg) { const t = document.getElementById('toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), 3800); }
const ISLAND_CODES = ['calm', 'beauty', 'bold_steps', 'flow'];
const TYPE_INFO = {
  stroke: ['🖌️ Штрих', 'Мазок на острове — каждый вклад оставляет след'],
  saved_impulse: ['✨ Спасённый импульс', 'Отказался(ась) от спонтанной покупки и направил(а) ресурс на цель'],
  creative_pause: ['🍵 Творческая пауза', 'Маленькое бесплатное восстановление'],
  surprise_card: ['💌 Сюрприз-конверт', 'Мягкое задание дня'],
  closed_loop: ['🏅 Золотой контур', 'Праздник: цель острова достигнута'],
};
const SPARKS = { bold_move: ['🔥', 'Смело'], inspiring: ['🌸', 'Вдохновляет'], calm_pause: ['🌙', 'Спокойно'], warm_support: ['💛', 'Тепло'] };
const PALETTES = [['terracotta', 'Терракота'], ['botanical', 'Ботаника'], ['ink_gold', 'Чернила и золото'], ['nordic_mist', 'Северный туман']];
const FREE_PALETTES = ['terracotta', 'botanical'];
const rnd = (a, b) => a + Math.random() * (b - a);
const calcProgress = (target, current, strokes) => (target > 0 ? Math.min(100, Math.round((current / target) * 100)) : Math.min(100, Math.round(100 * (1 - Math.exp(-0.08 * strokes)))));
function ago(iso) {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 90) return 'только что'; if (s < 3600) return `${Math.round(s / 60)} мин назад`; if (s < 86400) return `${Math.round(s / 3600)} ч назад`;
  return new Date(iso).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });
}

// ---------- состояние ----------
const S = { me: null, billing: false, ents: [], tab: 'canvas', canvas: null, pending: 0, offline: !navigator.onLine,
  feed: { tab: 'circle', type: '', circleId: '', challengeId: '', items: [], cursor: null, loading: false },
  circles: null, circleOpen: null, challenges: null, products: null, popId: null, authMode: 'login' };
const showNumbers = () => !!S.me?.show_exact_amounts_to_self;

async function boot() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  window.addEventListener('online', () => { S.offline = false; sync(); renderChrome(); });
  window.addEventListener('offline', () => { S.offline = true; renderChrome(); });
  setInterval(() => { if (S.pending && !S.offline) sync(); }, 15000);
  try {
    const r = await api('GET', '/api/me'); S.me = r.user; S.billing = r.billing_enabled; S.ents = r.entitlements;
    await loadCanvas(); sync();
  } catch { S.me = null; }
  render();
}

async function loadCanvas() {
  try { S.canvas = await api('GET', '/api/canvas'); } catch (e) { if (!S.canvas) S.canvas = { season: null }; }
  if (S.canvas?.season) document.body.dataset.theme = S.canvas.season.theme_palette;
  S.pending = (await queueAll()).length;
}

// ---------- офлайн-очередь и фоновая синхронизация ----------
async function sync() {
  await flushQueue({
    onSynced: (item, r) => {
      S.pending = Math.max(0, S.pending - 1);
      if (r.island && S.canvas?.islands) { const i = S.canvas.islands.find((x) => x.code === (r.island.code)); if (i) Object.assign(i, r.island); }
      const sg = r.suggestions;
      if (sg?.limit) S.canvas.limit = sg.limit;
      if (sg?.loop_ready) toast('Контур острова почти замкнулся — можно отпраздновать 🏅');
      else if (sg?.limit?.reached && item.move_type === 'stroke' && item.island_code === 'beauty') toast('Ты дошёл(а) до своего лимита недели. Может, творческая пауза?');
      if (item.move_type === 'closed_loop' && r.island) goldenCelebration(r.island);
      if (S.tab === 'canvas') renderCanvasArea();
      renderChrome();
    },
    onRejected: (item, e) => { S.pending = Math.max(0, S.pending - 1); toast(e.message); loadCanvas().then(() => { renderCanvasArea(); renderChrome(); }); },
  });
  renderChrome();
}

// ---------- отрисовка ----------
function render() {
  if (!S.me) return renderAuth();
  if (S.canvas && !S.canvas.season) return renderSeasonForm(true);
  fill($app, h('div', { id: 'chrome' }), h('main', { id: 'view' }), tabsNav(), fab());
  renderChrome(); renderView();
}
function renderChrome() {
  const el = document.getElementById('chrome'); if (!el) return;
  fill(el, h('div', { class: 'topbar' }, h('span', { class: 'brand' }, 'Анти-бюджет'),
    h('span', { class: 'sync' }, S.offline ? (S.pending ? `Нет сети · ${S.pending} на устройстве` : 'Нет сети · ходы сохранятся') : S.pending ? `Синхронизируем: ${S.pending}…` : '')));
  const f = document.querySelector('.fab'); if (f) f.hidden = !['canvas', 'feed'].includes(S.tab);
}
function tabsNav() {
  const items = [['canvas', '🏝️', 'Холст'], ['feed', '🪷', 'Лента'], ['games', '🎲', 'Игры'], ['circles', '🫂', 'Круги'], ['me', '🙂', 'Я']];
  return h('nav', { class: 'tabs', 'aria-label': 'Разделы' }, h('div', { class: 'in' }, items.map(([k, ic, t]) =>
    h('button', { 'aria-current': S.tab === k ? 'page' : null, onclick: () => go(k) }, h('span', { class: 'ic' }, ic), t))));
}
const fab = () => h('button', { class: 'fab', onclick: () => openMoveSheet() }, '+ Сделать ход');
function go(tab) { S.tab = tab; S.circleOpen = null; render(); window.scrollTo(0, 0); }
function renderView() {
  const v = document.getElementById('view'); if (!v) return;
  const fn = { canvas: viewCanvas, feed: viewFeed, games: viewGames, circles: viewCircles, me: viewMe }[S.tab];
  fill(v); fn(v);
}

// ---------- вход ----------
function renderAuth() {
  const reg = S.authMode === 'register';
  const f = { handle: '', display_name: '', password: '' };
  const err = h('p', { class: 'small', style: 'color:#9a4a3a;min-height:1.2em' });
  const submit = async (e) => {
    e.preventDefault(); err.textContent = '';
    try {
      const r = await api('POST', reg ? '/api/auth/register' : '/api/auth/login', f); S.me = r.user;
      const m = await api('GET', '/api/me'); S.billing = m.billing_enabled; S.ents = m.entitlements; await loadCanvas(); sync(); render();
    } catch (ex) { err.textContent = ex.message; }
  };
  fill($app, h('div', { class: 'hero' },
    h('h1', {}, 'Творческий анти-бюджет'),
    h('p', { class: 'muted' }, 'Не таблица, а маленький мир: четыре острова, штрихи и тёплая лента без сравнений и цифр напоказ.')),
    h('form', { class: 'card stack', onsubmit: submit },
      h('label', { class: 'field' }, h('span', {}, 'Ник (латиница, цифры, «_»)'), h('input', { autocomplete: 'username', required: true, oninput: (e) => (f.handle = e.target.value) })),
      reg && h('label', { class: 'field' }, h('span', {}, 'Как тебя называть'), h('input', { required: true, maxlength: 64, oninput: (e) => (f.display_name = e.target.value) })),
      h('label', { class: 'field' }, h('span', {}, reg ? 'Пароль (от 8 символов)' : 'Пароль'), h('input', { type: 'password', required: true, autocomplete: reg ? 'new-password' : 'current-password', oninput: (e) => (f.password = e.target.value) })),
      err, h('button', { class: 'btn primary', type: 'submit' }, reg ? 'Начать' : 'Войти'),
      h('button', { class: 'btn ghost', type: 'button', onclick: () => { S.authMode = reg ? 'login' : 'register'; renderAuth(); } }, reg ? 'Уже есть аккаунт' : 'Создать аккаунт')));
}

function renderSeasonForm(first) {
  const f = { title: 'Сезон смелых шагов', theme_palette: 'terracotta', days: 30, weekly_personal_limit: '' };
  const palBtns = h('div', { class: 'chips' });
  const drawPal = () => fill(palBtns, ...PALETTES.map(([k, t]) => h('button', { type: 'button', class: 'chip', 'aria-pressed': f.theme_palette === k, onclick: () => { f.theme_palette = k; document.body.dataset.theme = k; drawPal(); } }, t, !FREE_PALETTES.includes(k) && S.billing === false ? ' ✦' : '')));
  drawPal();
  const submit = async (e) => {
    e.preventDefault();
    try { const body = { ...f, weekly_personal_limit: f.weekly_personal_limit === '' ? null : Number(f.weekly_personal_limit) }; await api('POST', '/api/seasons', body); await loadCanvas(); S.tab = 'canvas'; render(); toast('Сезон открыт. Четыре острова ждут первых штрихов.'); }
    catch (ex) { toast(ex.message); }
  };
  fill($app, h('div', { class: 'hero' }, h('h1', {}, first ? 'Заведём первый сезон' : 'Новый сезон'), h('p', { class: 'muted' }, 'Сезон — это 30 или 90 дней на одной карте. Старый сезон сохранится в архиве.')),
    h('form', { class: 'card stack', onsubmit: submit },
      h('label', { class: 'field' }, h('span', {}, 'Название'), h('input', { value: f.title, maxlength: 100, required: true, oninput: (e) => (f.title = e.target.value) })),
      h('div', { class: 'field' }, h('span', {}, 'Палитра'), palBtns),
      h('div', { class: 'field' }, h('span', {}, 'Длительность'), h('div', { class: 'chips' }, [30, 90].map((d) => h('button', { type: 'button', class: 'chip', 'aria-pressed': f.days === d, onclick: (e) => { f.days = d; e.target.parentNode.querySelectorAll('.chip').forEach((c) => c.setAttribute('aria-pressed', String(c === e.target))); } }, `${d} дней`)))),
      h('label', { class: 'field' }, h('span', {}, '«Красивый лимит» на неделю (по желанию, видишь только ты)'), h('input', { type: 'number', inputmode: 'decimal', min: 1, step: '0.01', placeholder: 'Например, 50', oninput: (e) => (f.weekly_personal_limit = e.target.value) })),
      h('button', { class: 'btn primary', type: 'submit' }, 'Открыть сезон'),
      !first && h('button', { class: 'btn ghost', type: 'button', onclick: () => render() }, 'Назад'))); }

// ---------- Холст ----------
function viewCanvas(v) {
  const c = S.canvas; if (!c?.season) return;
  v.append(h('div', { class: 'stack' },
    h('div', { class: 'row' }, h('h2', { class: 'grow' }, c.season.title),
      h('label', { class: 'switch' }, h('input', { type: 'checkbox', checked: !showNumbers(), 'aria-label': 'Скрыть цифры', onchange: async (e) => {
        try { const r = await api('PATCH', '/api/me', { show_exact_amounts_to_self: !e.target.checked }); S.me = r.user; await loadCanvas(); renderCanvasArea(); } catch (ex) { toast(ex.message); e.target.checked = !e.target.checked; }
      } }), 'Скрыть цифры')),
    h('div', { id: 'canvas-area', class: 'stack' })));
  renderCanvasArea();
}
function renderCanvasArea() {
  const area = document.getElementById('canvas-area'); const c = S.canvas; if (!area || !c?.season) return;
  const host = h('div', { class: 'canvas-wrap' });
  renderCanvas(host, { islands: c.islands, elements: c.elements, showNumbers: showNumbers(), currency: c.season.currency, popId: S.popId },
    { onIsland: (code, pos) => openMoveSheet({ island: code, x: pos.x, y: pos.y }) });
  const kids = [host];
  if (c.limit?.configured) {
    const l = c.limit;
    kids.push(h('div', { class: 'card flat limit' }, h('div', { class: 'row' }, h('b', { class: 'grow' }, 'Красивый лимит недели'), h('span', { class: 'muted' }, `${l.percent}%`)),
      h('div', { class: 'meter', role: 'progressbar', 'aria-valuenow': l.percent, 'aria-valuemin': 0, 'aria-valuemax': 100 }, h('i', { style: `width:${l.percent}%` })),
      showNumbers() && l.used !== undefined && h('span', { class: 'small muted' }, `${fmt(l.used)} из ${fmt(l.limit)}`),
      l.reached ? h('div', { class: 'row' }, h('span', { class: 'small' }, 'Ты дошёл(а) до своего лимита — это нормально. Может, маленькая пауза?'), h('button', { class: 'btn small', onclick: () => openMoveSheet({ type: 'creative_pause' }) }, 'Творческая пауза')) : h('span', { class: 'small muted' }, 'Мягкий ориентир, а не запрет.')));
  }
  if (c.surprise_today) kids.push(h('button', { class: 'card flat', style: 'text-align:left;cursor:pointer', onclick: () => openMoveSheet({ type: 'surprise_card' }) }, h('b', {}, '💌 Сюрприз-конверт дня'), h('p', { class: 'small muted' }, 'Открой, когда захочется. Никаких напоминаний.')));
  fill(area, ...kids);
}
const fmt = (n) => { try { return new Intl.NumberFormat('ru-RU', { style: 'currency', currency: S.canvas?.season?.currency || 'USD', maximumFractionDigits: 2 }).format(n); } catch { return String(n); } };

// ---------- «Сделать ход» ----------
function sheet(content) {
  const close = () => back.remove();
  const back = h('div', { class: 'backdrop', onclick: (e) => { if (e.target === back) close(); } }, h('div', { class: 'sheet', role: 'dialog', 'aria-modal': 'true' }, content(close)));
  document.body.append(back); return close;
}
function openMoveSheet(preset = {}) {
  const f = { type: preset.type || 'stroke', island: preset.island || 'beauty', kind: 'brush_stroke', sticker: 'sun', amount: '', note: '', manual: false, visibility: S.me.privacy_default, x: preset.x ?? rnd(.2, .8), y: preset.y ?? rnd(.25, .75), media: null, uploading: false };
  let ideas = null;
  sheet((close) => {
    const root = h('div', { class: 'stack' });
    const draw = async () => {
      const needsIsland = ['stroke', 'saved_impulse', 'closed_loop'].includes(f.type);
      const card = S.canvas?.surprise_today;
      fill(root, 
        h('div', { class: 'row' }, h('h2', { class: 'grow' }, 'Сделать ход'), h('button', { class: 'btn ghost small', onclick: close, 'aria-label': 'Закрыть' }, '✕')),
        h('div', { class: 'types' }, Object.entries(TYPE_INFO).map(([k, [t, d]]) => h('button', { class: 'type', 'aria-pressed': f.type === k, onclick: () => { f.type = k; draw(); } }, h('b', {}, t), h('span', {}, d)))),
        needsIsland && h('div', { class: 'field' }, h('span', {}, 'Остров'), h('div', { class: 'chips' }, ISLAND_CODES.map((code) => {
          const isl = S.canvas.islands.find((i) => i.code === code);
          return h('button', { class: 'chip', 'aria-pressed': f.island === code, onclick: () => { f.island = code; draw(); } }, `${ISLAND_META[code].emoji} ${ISLAND_META[code].short}`, f.type === 'closed_loop' && isl.visual_progress >= 100 ? ' 🏅' : '');
        }))),
        f.type === 'stroke' && h('div', { class: 'field' }, h('span', {}, 'Узор'), h('div', { class: 'chips' }, [...ELEMENTS].map(([k, t]) => h('button', { class: 'chip', 'aria-pressed': f.kind === k, onclick: () => { f.kind = k; draw(); } }, t)))),
        ['stroke', 'saved_impulse'].includes(f.type) && h('label', { class: 'field' }, h('span', {}, 'Сумма — по желанию, её видишь только ты'), h('input', { type: 'number', inputmode: 'decimal', min: '0.01', step: '0.01', value: f.amount, placeholder: 'можно оставить пустой', oninput: (e) => (f.amount = e.target.value) })),
        f.type === 'closed_loop' && (() => { const isl = S.canvas.islands.find((i) => i.code === f.island); return isl.visual_progress >= 100 ? h('p', { class: 'small muted' }, 'Контур этого острова замкнулся — самое время отпраздновать.') : h('label', { class: 'switch' }, h('input', { type: 'checkbox', checked: f.manual, onchange: (e) => (f.manual = e.target.checked) }), 'Цель достигнута, завершить вручную'); })(),
        f.type === 'creative_pause' && h('div', { class: 'field' }, h('span', {}, 'Идеи — выбери или напиши своё'), h('div', { class: 'chips' }, (ideas || []).map((t) => h('button', { class: 'chip', 'aria-pressed': f.note === t, onclick: () => { f.note = t; draw(); } }, t)))),
        f.type === 'surprise_card' && card && h('div', { class: 'card flat' }, h('h3', {}, card.title), h('p', { class: 'muted' }, card.prompt)),
        f.type !== 'closed_loop' && h('label', { class: 'field' }, h('span', {}, f.type === 'creative_pause' ? 'Что выбрал(а)' : 'Заметка (необязательно)'), h('textarea', { maxlength: 500, placeholder: 'Пара тёплых слов о ходе', oninput: (e) => (f.note = e.target.value) }, f.note)),
        ['stroke', 'creative_pause'].includes(f.type) && h('label', { class: 'field' }, h('span', {}, f.uploading ? 'Загружаем фото…' : f.media ? 'Фото прикреплено ✓' : 'Фото (необязательно)'), h('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp', onchange: uploadPhoto })),
        h('div', { class: 'field' }, h('span', {}, 'Кто увидит ход'), h('div', { class: 'chips' }, [['private', '🔒 Только я'], ['circle', '🫂 Мой круг'], ['public', '🌍 Все']].map(([k, t]) => h('button', { class: 'chip', 'aria-pressed': f.visibility === k, onclick: () => { f.visibility = k; draw(); } }, t)))),
        h('button', { class: 'btn primary', disabled: f.uploading, onclick: () => submit() }, f.type === 'closed_loop' ? 'Замкнуть контур' : 'Положить на холст'));
    };
    async function uploadPhoto(e) {
      const file = e.target.files[0]; if (!file) return;
      f.uploading = true; draw();
      try { const res = await fetch('/api/media', { method: 'POST', headers: { 'content-type': file.type, 'x-requested-with': 'kartu' }, body: file }); const d = await res.json(); if (!res.ok) throw new Error(d.message); f.media = d.url; }
      catch (ex) { toast(ex.message || 'Фото не загрузилось'); }
      f.uploading = false; draw();
    }
    function submit() {
      const needsIsland = ['stroke', 'saved_impulse', 'closed_loop'].includes(f.type);
      if (f.type === 'creative_pause' && !f.note.trim()) return toast('Выбери идею или напиши, что поможет восстановиться.');
      const amount = f.amount !== '' && ['stroke', 'saved_impulse'].includes(f.type) ? Number(String(f.amount).replace(',', '.')) : undefined;
      if (amount !== undefined && !(amount > 0)) return toast('Сумма должна быть больше нуля — или оставь поле пустым.');
      const visual = { kind: f.type === 'stroke' ? f.kind : undefined, x: f.x, y: f.y, scale: +rnd(.9, 1.3).toFixed(2), angle: Math.round(rnd(-30, 30)), sticker: f.kind === 'sticker' ? f.sticker : undefined };
      if (f.kind === 'sticker' && f.type === 'stroke') visual.sticker = ['sun', 'leaf', 'heart', 'moon', 'wave', 'seed'][Math.floor(Math.random() * 6)];
      const body = { idempotency_key: crypto.randomUUID(), move_type: f.type, visibility: f.visibility, visual_payload: visual,
        ...(needsIsland ? { island_code: f.island } : {}), ...(amount ? { amount } : {}), ...(f.note.trim() ? { reflection_note: f.note.trim() } : {}), ...(f.media ? { media_url: f.media } : {}), ...(f.type === 'closed_loop' && f.manual ? { manual: true } : {}) };
      close(); makeMove(body);
    }
    api('GET', '/api/pause-ideas').then((r) => { ideas = r.ideas; if (f.type === 'creative_pause') draw(); }).catch(() => {});
    draw(); return root;
  });
}

/** Оптимистичный ход: холст реагирует мгновенно (<100 мс), сервер догоняет через очередь. */
async function makeMove(body) {
  const c = S.canvas;
  if (body.island_code) {
    const isl = c.islands.find((i) => i.code === body.island_code);
    if (['stroke', 'saved_impulse'].includes(body.move_type)) {
      const kind = body.move_type === 'saved_impulse' ? 'star_burst' : body.visual_payload.kind || 'brush_stroke';
      c.elements.push({ id: body.idempotency_key, island_code: isl.code, move_type: body.move_type, visual: { ...body.visual_payload, kind } });
      isl.strokes_count += 1; if (body.amount && isl.current_amount !== undefined) isl.current_amount = +(isl.current_amount + body.amount).toFixed(2);
      // Прогресс считаем локально, если суммы видны; в режиме «Без цифр» при цели — уточнит сервер.
      if (isl.current_amount !== undefined) isl.visual_progress = calcProgress(isl.target_amount ?? 0, isl.current_amount, isl.strokes_count);
      else if (!isl.has_target) isl.visual_progress = calcProgress(0, 0, isl.strokes_count);
      S.popId = body.idempotency_key;
    } else if (body.move_type === 'closed_loop') isl.visual_progress = 100;
  }
  if (S.tab === 'canvas') renderCanvasArea();
  if (['creative_pause', 'surprise_card'].includes(body.move_type)) toast(body.move_type === 'creative_pause' ? 'Пауза записана. Береги себя 🍵' : 'Конверт открыт. Удачного задания 💌');
  else if (body.move_type !== 'closed_loop') toast(body.move_type === 'saved_impulse' ? 'Импульс перенаправлен ✨' : 'Штрих лёг на холст 🖌️');
  await queuePut({ ...body, queued_at: Date.now() }); S.pending += 1; renderChrome();
  if (!S.offline) sync();
}

function goldenCelebration(island) {
  sheet((close) => h('div', { class: 'stack' }, h('div', { class: 'golden-card' }, '🏅 Золотой контур замкнулся', h('p', { class: 'small' }, island.title)),
    h('p', { class: 'muted' }, 'Это правда большой шаг. Хочешь открыть новую цель на этом острове?'),
    (() => { let v = ''; const inp = h('input', { type: 'number', inputmode: 'decimal', min: '0.01', step: '0.01', placeholder: 'Новая цель (по желанию)', oninput: (e) => (v = e.target.value) });
      return h('div', { class: 'stack' }, inp, h('button', { class: 'btn primary', onclick: async () => {
        try { await api('PATCH', `/api/islands/${island.id}`, { restart: true, ...(v ? { target_amount: Number(v) } : { target_amount: null }) }); await loadCanvas(); renderCanvasArea(); close(); toast('Новая страница на острове открыта 🌱'); } catch (ex) { toast(ex.message); }
      } }, 'Открыть новую цель'), h('button', { class: 'btn ghost', onclick: close }, 'Пока оставлю золотой контур')); })()));
}

// ---------- Лента ----------
async function loadFeed(reset) {
  const F = S.feed; if (F.loading) return; F.loading = true;
  if (reset) { F.items = []; F.cursor = null; }
  const q = new URLSearchParams({ tab: F.tab }); if (F.type) q.set('move_type', F.type); if (F.cursor) q.set('before', F.cursor);
  if (F.tab === 'circle' && F.circleId) q.set('circle_id', F.circleId); if (F.tab === 'challenges' && F.challengeId) q.set('challenge_id', F.challengeId);
  try { const r = await api('GET', `/api/feed?${q}`); F.items.push(...r.items); F.cursor = r.next_cursor; } catch (e) { toast(e.message); }
  F.loading = false; drawFeed();
}
function viewFeed(v) {
  const F = S.feed;
  if (!S.circles) api('GET', '/api/circles').then((r) => { S.circles = r.circles; if (S.tab === 'feed') viewFeedHead(); }).catch(() => {});
  v.append(h('div', { class: 'stack' }, h('div', { id: 'feed-head', class: 'stack' }), h('div', { id: 'feed-list', class: 'stack' })));
  viewFeedHead(); if (!F.items.length) loadFeed(true); else drawFeed();
}
function viewFeedHead() {
  const el = document.getElementById('feed-head'); if (!el) return; const F = S.feed;
  const tabs = [['circle', 'Мой круг'], ['challenges', 'Сезонные игры'], ['inspiration', 'Вдохновение']];
  fill(el, h('h2', {}, 'Лента узоров'),
    h('div', { class: 'seg' }, tabs.map(([k, t]) => h('button', { 'aria-pressed': F.tab === k, onclick: () => { F.tab = k; F.type = ''; viewFeedHead(); loadFeed(true); } }, t))),
    F.tab === 'circle' && S.circles?.length > 1 && h('select', { 'aria-label': 'Круг', onchange: (e) => { F.circleId = e.target.value; loadFeed(true); } }, h('option', { value: '' }, 'Все мои круги'), S.circles.map((c) => h('option', { value: c.id, selected: F.circleId === c.id }, c.name))),
    h('div', { class: 'chips' }, [['', 'Все ходы'], ...Object.entries(TYPE_INFO).map(([k, [t]]) => [k, t])].map(([k, t]) => h('button', { class: 'chip', 'aria-pressed': F.type === k, onclick: () => { F.type = k; viewFeedHead(); loadFeed(true); } }, t))));
}
function drawFeed() {
  const el = document.getElementById('feed-list'); if (!el) return; const F = S.feed;
  const empty = { circle: 'В твоём круге пока тихо. Создай круг или вступи по коду — и здесь появятся узоры близких.', challenges: 'Здесь появятся публичные ходы участников игр, в которых ты участвуешь.', inspiration: 'Пока нет публичных ходов.' }[F.tab];
  fill(el, ...(F.items.length ? F.items.map(moveCard) : [h('div', { class: 'empty' }, F.loading ? 'Загружаем…' : empty)]),
    F.cursor && h('button', { class: 'btn', onclick: () => loadFeed(false) }, 'Показать ещё'));
}
function moveCard(m) {
  const sparkBtn = (type) => {
    const [ic, label] = SPARKS[type]; const n = m.sparks.counts[type];
    return h('button', { class: 'spark', 'aria-pressed': m.my_spark === type, title: label, disabled: m.is_mine, onclick: async () => {
      try { const r = m.my_spark === type ? await api('DELETE', `/api/moves/${m.id}/spark`) : await api('PUT', `/api/moves/${m.id}/spark`, { spark_type: type }); m.sparks = r.sparks; m.my_spark = r.my_spark; drawFeed(); } catch (e) { toast(e.message); }
    } }, ic, label, n ? h('b', {}, n) : null);
  };
  return h('article', { class: 'card move' },
    h('div', { class: 'head' }, h('div', { class: 'avatar' }, m.author.avatar_url ? h('img', { src: m.author.avatar_url, alt: '' }) : (m.author.display_name[0] || '?').toUpperCase()),
      h('div', { class: 'grow' }, h('b', {}, m.author.display_name), h('div', { class: 'small muted' }, `@${m.author.handle} · ${ago(m.created_at)}`)),
      m.visibility !== 'circle' && h('span', { class: 'badge' }, m.visibility === 'public' ? 'для всех' : 'только я')),
    h('div', { class: 'body' }, m.island || m.visual?.kind ? miniVisual(m.visual, m.island?.code) : null,
      h('div', { class: 'stack', style: 'gap:6px' }, h('span', {}, m.feed_text), m.island && h('span', { class: 'small muted' }, `Остров заполнен на ${m.island.visual_progress}%`))),
    m.reflection_note && h('p', { class: 'note' }, m.reflection_note),
    m.media_url && h('img', { class: 'media', src: m.media_url, alt: 'Фото к ходу', loading: 'lazy' }),
    h('div', { class: 'sparks' }, Object.keys(SPARKS).map(sparkBtn)),
    !m.is_mine && m.move_type !== 'closed_loop' && h('button', { class: 'btn small ghost', style: 'justify-self:start', onclick: async () => {
      try { await api('POST', `/api/moves/${m.id}/repeat`, { idempotency_key: crypto.randomUUID() }); await loadCanvas(); toast('Ход повторён у тебя на холсте 🌿'); } catch (e) { toast(e.message); }
    } }, '↻ Повторить ход себе'));
}

// ---------- Сезонные игры ----------
async function viewGames(v) {
  v.append(h('div', { class: 'stack', id: 'games' }, h('h2', {}, 'Сезонные игры'), h('p', { class: 'muted' }, 'Короткие мягкие марафоны. Можно пропустить день — игра никуда не денется.'), h('div', { class: 'empty' }, 'Загружаем…')));
  try { const r = await api('GET', '/api/challenges'); S.challenges = r.challenges; S.proPreview = r.pro_preview; } catch (e) { toast(e.message); }
  const box = document.getElementById('games'); if (!box) return;
  fill(box, h('h2', {}, 'Сезонные игры'), h('p', { class: 'muted' }, 'Короткие мягкие марафоны. Можно пропустить день — игра никуда не денется.'),
    ...(S.challenges || []).map((c) => h('article', { class: 'card stack' },
      h('div', { class: 'row' }, h('h3', { class: 'grow' }, c.title), c.is_premium && h('span', { class: 'badge' }, 'Pro')),
      h('p', { class: 'muted' }, c.description),
      h('div', { class: 'small muted' }, `${c.duration_days} дней · участников: ${c.participants}`),
      c.joined && h('div', { class: 'stack', style: 'gap:6px' }, h('div', { class: 'progress', role: 'progressbar', 'aria-valuenow': c.completed_days, 'aria-valuemax': c.duration_days }, h('i', { style: `width:${Math.round((c.completed_days / c.duration_days) * 100)}%` })), h('span', { class: 'small' }, `${c.completed_days} из ${c.duration_days} дней с тобой`)),
      c.is_premium && S.proPreview && !c.joined && h('p', { class: 'small muted' }, 'Pro-игра пока открыта для знакомства.'),
      h('div', { class: 'row' },
        c.joined ? h('button', { class: 'btn small ghost', onclick: async () => { await api('POST', `/api/challenges/${c.id}/leave`); viewGames2(); } }, 'Выйти') : h('button', { class: 'btn primary small', onclick: async () => { try { await api('POST', `/api/challenges/${c.id}/join`); toast('Ты в игре 🎲'); viewGames2(); } catch (e) { toast(e.message); } } }, 'Присоединиться'),
        c.joined && h('button', { class: 'btn small', onclick: () => { S.feed.tab = 'challenges'; S.feed.challengeId = c.id; S.feed.items = []; go('feed'); } }, 'Лента участников')))));
}
function viewGames2() { const v = document.getElementById('view'); fill(v); viewGames(v); }

// ---------- Круги доверия ----------
async function viewCircles(v) {
  if (S.circleOpen) return viewCircleDetail(v);
  const box = h('div', { class: 'stack' }, h('h2', {}, 'Круги доверия'), h('p', { class: 'muted' }, 'Небольшие приватные комнаты до 10 человек. Внутри видны только узоры и слова — никаких сумм.'));
  v.append(box);
  try { S.circles = (await api('GET', '/api/circles')).circles; } catch (e) { toast(e.message); }
  let name = '', rules = '', code = '';
  box.append(...(S.circles || []).map((c) => h('button', { class: 'card', style: 'text-align:left;cursor:pointer', onclick: async () => { S.circleOpen = c.id; renderView(); } }, h('h3', {}, c.name), h('span', { class: 'small muted' }, `${c.member_count} из ${c.max_members} · ${c.role === 'owner' ? 'ты владелец' : 'участник'}`))),
    h('form', { class: 'card stack', onsubmit: async (e) => { e.preventDefault(); try { const r = await api('POST', '/api/circles', { name, rules_text: rules }); S.circleOpen = r.circle.id; S.feed.items = []; renderView(); toast('Круг создан. Код приглашения — внутри.'); } catch (ex) { toast(ex.message); } } },
      h('h3', {}, 'Создать круг'), h('input', { placeholder: 'Название', required: true, maxlength: 80, oninput: (e) => (name = e.target.value) }), h('textarea', { placeholder: 'Правила круга (по желанию): например, «без советов, только тепло»', maxlength: 500, oninput: (e) => (rules = e.target.value) }), h('button', { class: 'btn primary', type: 'submit' }, 'Создать')),
    h('form', { class: 'card stack', onsubmit: async (e) => { e.preventDefault(); try { const r = await api('POST', '/api/circles/join', { invite_code: code }); S.circleOpen = r.circle.id; S.feed.items = []; renderView(); toast('Добро пожаловать в круг 🫂'); } catch (ex) { toast(ex.message); } } },
      h('h3', {}, 'Вступить по коду'), h('input', { placeholder: 'Код приглашения', required: true, maxlength: 16, autocapitalize: 'characters', oninput: (e) => (code = e.target.value) }), h('button', { class: 'btn', type: 'submit' }, 'Вступить')));
}
async function viewCircleDetail(v) {
  let c; try { c = (await api('GET', `/api/circles/${S.circleOpen}`)).circle; } catch (e) { S.circleOpen = null; toast(e.message); return renderView(); }
  fill(v, h('div', { class: 'stack' }, h('button', { class: 'btn ghost small', style: 'justify-self:start', onclick: () => { S.circleOpen = null; renderView(); } }, '← Все круги'), h('h2', {}, c.name),
    c.rules_text && h('div', { class: 'card flat' }, h('b', {}, 'Правила круга'), h('p', { class: 'note' }, c.rules_text)),
    c.role === 'owner' && h('div', { class: 'card flat row' }, h('div', { class: 'grow' }, h('div', { class: 'small muted' }, 'Код приглашения'), h('b', { style: 'letter-spacing:.12em;font-size:20px' }, c.invite_code)), h('button', { class: 'btn small', onclick: () => { navigator.clipboard?.writeText(c.invite_code); toast('Код скопирован'); } }, 'Копировать')),
    h('div', { class: 'card flat stack' }, h('b', {}, `Участники · ${c.members.length} из ${c.max_members}`), h('div', { class: 'chips' }, c.members.map((m) => h('span', { class: 'chip' }, m.display_name, m.role === 'owner' ? ' ★' : '')))),
    h('button', { class: 'btn primary', onclick: () => { S.feed.tab = 'circle'; S.feed.circleId = c.id; S.feed.items = []; go('feed'); } }, 'Лента круга'),
    c.role === 'owner' ? h('button', { class: 'btn danger', onclick: async () => { if (confirm('Удалить круг для всех участников?')) { await api('DELETE', `/api/circles/${c.id}`); S.circleOpen = null; renderView(); } } }, 'Удалить круг')
      : h('button', { class: 'btn ghost', onclick: async () => { await api('POST', `/api/circles/${c.id}/leave`); S.circleOpen = null; renderView(); } }, 'Выйти из круга')));
}

// ---------- Профиль ----------
async function viewMe(v) {
  const me = S.me; const box = h('div', { class: 'stack' }, h('h2', {}, 'Я'));
  v.append(box);
  if (!S.products) { try { S.products = await api('GET', '/api/products'); } catch { S.products = { products: [] }; } }
  let name = me.display_name, bio = me.bio || '';
  const season = S.canvas.season;
  box.append(
    h('form', { class: 'card stack', onsubmit: async (e) => { e.preventDefault(); try { S.me = (await api('PATCH', '/api/me', { display_name: name, bio })).user; toast('Сохранено'); } catch (ex) { toast(ex.message); } } },
      h('label', { class: 'field' }, h('span', {}, 'Имя'), h('input', { value: name, maxlength: 64, required: true, oninput: (e) => (name = e.target.value) })),
      h('label', { class: 'field' }, h('span', {}, 'О себе'), h('textarea', { maxlength: 240, oninput: (e) => (bio = e.target.value) }, bio)),
      h('button', { class: 'btn primary', type: 'submit' }, 'Сохранить')),
    h('div', { class: 'card stack' }, h('h3', {}, 'Приватность'),
      h('div', { class: 'field' }, h('span', {}, 'Новые ходы по умолчанию видят'), h('div', { class: 'chips' }, [['private', '🔒 Только я'], ['circle', '🫂 Мой круг'], ['public', '🌍 Все']].map(([k, t]) => h('button', { class: 'chip', 'aria-pressed': S.me.privacy_default === k, onclick: async (e) => { try { S.me = (await api('PATCH', '/api/me', { privacy_default: k })).user; e.target.parentNode.querySelectorAll('.chip').forEach((c) => c.setAttribute('aria-pressed', String(c === e.target))); } catch (ex) { toast(ex.message); } } }, t)))),
      h('p', { class: 'small muted' }, 'Суммы никогда не показываются другим людям — ни в круге, ни в ленте. Другие видят только узор, процент и слова.')),
    h('div', { class: 'card stack' }, h('h3', {}, 'Сезон'), h('p', { class: 'muted' }, season.title),
      h('div', { class: 'chips' }, PALETTES.map(([k, t]) => h('button', { class: 'chip', 'aria-pressed': season.theme_palette === k, onclick: async (e) => {
        try { await api('PATCH', `/api/seasons/${season.id}`, { theme_palette: k }); await loadCanvas(); renderView(); } catch (ex) { toast(ex.message); } } }, t, !FREE_PALETTES.includes(k) ? h('span', { class: 'badge', style: 'margin-left:6px' }, 'Pro') : null))),
      (() => { let lim = ''; return h('form', { class: 'row', onsubmit: async (e) => { e.preventDefault(); try { await api('PATCH', `/api/seasons/${season.id}`, { weekly_personal_limit: lim === '' ? null : Number(lim) }); await loadCanvas(); toast('Красивый лимит обновлён'); } catch (ex) { toast(ex.message); } } },
        h('input', { class: 'grow', style: 'width:auto', type: 'number', min: '1', step: '0.01', placeholder: 'Красивый лимит на неделю', oninput: (e) => (lim = e.target.value) }), h('button', { class: 'btn small', type: 'submit' }, 'Задать')); })(),
      h('button', { class: 'btn', onclick: () => renderSeasonForm(false) }, 'Начать новый сезон')),
    h('div', { class: 'card stack' }, h('h3', {}, 'Pro ', h('span', { class: 'badge' }, S.ents.includes('pro_access') ? 'активен' : S.billing ? '' : 'знакомство')),
      h('p', { class: 'muted' }, S.billing ? 'Больше штрихов, кругов, палитр и игр. Всё базовое остаётся бесплатным.' : 'Платежи пока не подключены: Pro-функции открыты для знакомства, а потом их можно будет подключить.'),
      ...(S.products.products || []).filter((p) => p.product_type === 'subscription').map((p) => h('div', { class: 'row' }, h('span', { class: 'grow' }, p.title), h('b', {}, `${p.price_amount} ${p.currency}`),
        h('button', { class: 'btn small', onclick: async () => { try { if (S.billing) await api('POST', '/api/billing/checkout', { product_code: p.code }); else { const r = await api('POST', '/api/billing/waitlist', { product_code: p.code }); toast(r.message); } } catch (ex) { toast(ex.message); } } }, S.billing ? 'Оформить' : 'В лист ожидания')))),
    h('div', { class: 'card stack' }, h('h3', {}, 'Аккаунт'),
      h('button', { class: 'btn', onclick: async () => { await api('POST', '/api/auth/logout'); S.me = null; S.canvas = null; S.feed.items = []; S.circles = null; document.body.dataset.theme = 'terracotta'; render(); } }, 'Выйти'),
      h('button', { class: 'btn danger', onclick: () => deleteAccountSheet() }, 'Удалить аккаунт и все данные')));
}
function deleteAccountSheet() {
  let pw = '';
  sheet((close) => h('div', { class: 'stack' }, h('h2', {}, 'Удалить аккаунт?'), h('p', { class: 'muted' }, 'Сезоны, ходы, круги и загруженные фото будут удалены безвозвратно. Подтверди паролем.'),
    h('input', { type: 'password', placeholder: 'Пароль', oninput: (e) => (pw = e.target.value) }),
    h('button', { class: 'btn danger', onclick: async () => { try { await api('DELETE', '/api/me', { password: pw }); close(); S.me = null; S.canvas = null; document.body.dataset.theme = 'terracotta'; render(); toast('Аккаунт удалён. Спасибо, что была(был) здесь.'); } catch (e) { toast(e.message); } } }, 'Удалить навсегда'),
    h('button', { class: 'btn ghost', onclick: close }, 'Оставить')));
}

boot();
