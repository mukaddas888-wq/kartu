// Интерактивный холст сезона: 4 острова в SVG. Все пользовательские данные идут только в атрибуты/textContent.
const NS = 'http://www.w3.org/2000/svg';
export function s(tag, attrs = {}, ...kids) {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== null && v !== undefined) n.setAttribute(k, v);
  for (const k of kids) if (k) n.append(k);
  return n;
}
const txt = (t, attrs) => { const n = s('text', attrs); n.textContent = t; return n; };

export const ISLAND_META = {
  calm:       { short: 'Спокойствие', pos: [14, 22],  blob: 'M18 80C10 38 50 6 92 12c42 6 70 34 64 74-5 36-38 58-76 54C42 136 24 114 18 80Z', emoji: '🌿', color: 'var(--calm)', soft: 'var(--calm-soft)' },
  beauty:     { short: 'Красота', pos: [212, 96], blob: 'M26 70C30 30 70 8 108 18c38 10 56 40 48 76-8 34-44 52-82 44C40 130 22 104 26 70Z', emoji: '🌸', color: 'var(--beauty)', soft: 'var(--beauty-soft)' },
  bold_steps: { short: 'Смелые шаги', pos: [14, 312], blob: 'M22 62C34 24 78 6 114 22c34 15 48 48 36 82-12 34-52 46-86 34C32 128 12 94 22 62Z', emoji: '🔥', color: 'var(--bold)', soft: 'var(--bold-soft)' },
  flow:       { short: 'Поток', pos: [212, 396], blob: 'M16 74C20 36 58 12 96 16c40 4 62 36 58 70-4 34-34 54-72 52C44 136 12 110 16 74Z', emoji: '🌊', color: 'var(--flow)', soft: 'var(--flow-soft)' },
};
const STICKERS = { sun: '☀️', leaf: '🍃', heart: '💛', moon: '🌙', wave: '🌊', seed: '🌱' };
export const ELEMENTS = [['brush_stroke', 'Мазок'], ['petal', 'Лепесток'], ['sticker', 'Стикер']];
const W = 170, H = 150;

export function elementNode(el, islandCode, pop = false) {
  const v = el.visual || {};
  const color = v.color || ISLAND_META[islandCode]?.color || '#c4623d';
  const x = 16 + (v.x ?? 0.5) * (W - 32), y = 18 + (v.y ?? 0.5) * (H - 40);
  const inner = s('g', { class: pop ? 'pop' : '' });
  switch (v.kind) {
    case 'petal':
      for (const a of [0, 60, 120]) inner.append(s('ellipse', { rx: 4.5, ry: 11, transform: `rotate(${a})`, fill: color, opacity: 0.85 }));
      break;
    case 'star_burst':
      for (let a = 0; a < 360; a += 45) inner.append(s('line', { x1: 0, y1: -5, x2: 0, y2: -13, transform: `rotate(${a})`, stroke: '#e8b04a', 'stroke-width': 2.4, 'stroke-linecap': 'round' }));
      inner.append(s('circle', { r: 4, fill: '#f4cf6b' }));
      break;
    case 'sticker': inner.append(txt(STICKERS[v.sticker] || '☀️', { 'font-size': 18, 'text-anchor': 'middle', 'dominant-baseline': 'central' })); break;
    case 'golden_contour': return s('g');
    default: inner.append(s('path', { d: 'M-15 5C-7-9 5 9 15-5', fill: 'none', stroke: color, 'stroke-width': 5, 'stroke-linecap': 'round', opacity: 0.9 }));
  }
  const g = s('g', { transform: `translate(${x} ${y}) rotate(${v.angle || 0}) scale(${v.scale || 1})`, 'data-el': el.id });
  g.append(inner); return g;
}

/**
 * state: { islands:[{code,title,visual_progress,strokes_count,current_amount?,target_amount?}], elements:[{id,island_code,visual}], showNumbers, currency, popId }
 * handlers: { onIsland(code, {x,y}) }
 */
export function renderCanvas(host, state, handlers) {
  const svg = s('svg', { viewBox: '0 0 400 580', class: 'canvas-svg', role: 'img', 'aria-label': 'Холст сезона с четырьмя островами' });
  const defs = s('defs');
  svg.append(defs);
  svg.append(s('rect', { width: 400, height: 580, rx: 28, class: 'sea' }));
  for (const y of [60, 200, 290, 470, 545]) svg.append(s('path', { d: `M-10 ${y}q40-14 80 0t80 0 80 0 80 0 80 0`, class: 'wave' }));

  const money = (n) => { try { return new Intl.NumberFormat('ru-RU', { style: 'currency', currency: state.currency || 'USD', maximumFractionDigits: 0 }).format(n); } catch { return String(n); } };

  for (const isl of state.islands) {
    const meta = ISLAND_META[isl.code]; const [tx, ty] = meta.pos;
    const g = s('g', { transform: `translate(${tx} ${ty})`, class: 'island', 'data-code': isl.code, tabindex: 0, role: 'button', 'aria-label': `${isl.title}: ${isl.visual_progress}%` });
    const clipId = `clip-${isl.code}`;
    const level = H * (1 - isl.visual_progress / 100);
    defs.append(s('clipPath', { id: clipId }, s('path', { d: meta.blob })));
    g.append(s('path', { d: meta.blob, fill: meta.soft, class: 'island-base' }));
    g.append(s('g', { 'clip-path': `url(#${clipId})` },
      s('rect', { class: 'fill-level', x: 0, y: level, width: W, height: H - level + 2, fill: meta.color, opacity: 0.32 }),
      s('path', { class: 'fill-wave', d: `M0 ${level}q21-8 42 0t42 0 42 0 42 0`, fill: 'none', stroke: meta.color, 'stroke-width': 2, opacity: 0.55 })));
    g.append(s('path', { d: meta.blob, fill: 'none', stroke: meta.color, 'stroke-width': 1.6, opacity: 0.7 }));
    if (state.elements.some((e) => e.island_code === isl.code && e.visual?.kind === 'golden_contour') || isl.visual_progress >= 100) {
      g.append(s('path', { d: meta.blob, fill: 'none', stroke: '#e0a62a', 'stroke-width': 4, 'stroke-linejoin': 'round', class: 'golden', filter: 'url(#glow)' }));
    }
    for (const el of state.elements.filter((e) => e.island_code === isl.code)) g.append(elementNode(el, isl.code, el.id === state.popId));
    g.append(txt(`${meta.emoji} ${isl.title}`, { x: 86, y: 160, 'text-anchor': 'middle', class: 'island-label' }));
    let sub = `${isl.visual_progress}%`;
    if (state.showNumbers && isl.current_amount !== undefined && isl.current_amount > 0) sub += isl.target_amount ? ` · ${money(isl.current_amount)} из ${money(isl.target_amount)}` : ` · ${money(isl.current_amount)}`;
    g.append(txt(sub, { x: 86, y: 177, 'text-anchor': 'middle', class: 'island-sub' }));
    const hit = (ev) => {
      const ctm = g.getScreenCTM(); const pt = svg.createSVGPoint();
      if (ev.clientX === undefined || (ev.clientX === 0 && ev.clientY === 0)) return handlers.onIsland(isl.code, { x: 0.5, y: 0.5 });
      pt.x = ev.clientX; pt.y = ev.clientY; const p = pt.matrixTransform(ctm.inverse());
      handlers.onIsland(isl.code, { x: Math.min(1, Math.max(0, (p.x - 16) / (W - 32))), y: Math.min(1, Math.max(0, (p.y - 18) / (H - 40))) });
    };
    g.addEventListener('click', hit);
    g.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handlers.onIsland(isl.code, { x: 0.5, y: 0.5 }); } });
    svg.append(g);
  }
  defs.append(s('filter', { id: 'glow', x: '-20%', y: '-20%', width: '140%', height: '140%' }, s('feGaussianBlur', { stdDeviation: 2.2, result: 'b' }), s('feMerge', {}, s('feMergeNode', { in: 'b' }), s('feMergeNode', { in: 'SourceGraphic' }))));
  host.replaceChildren(svg);
}

/** Миниатюра узора для карточки ленты — без каких-либо сумм. */
export function miniVisual(visual, islandCode) {
  const meta = ISLAND_META[islandCode] || { soft: 'var(--calm-soft)', color: 'var(--calm)', blob: ISLAND_META.calm.blob };
  const svg = s('svg', { viewBox: '0 0 170 150', class: 'mini-svg', 'aria-hidden': 'true' });
  svg.append(s('path', { d: meta.blob, fill: meta.soft }), s('path', { d: meta.blob, fill: 'none', stroke: meta.color, 'stroke-width': 2, opacity: 0.6 }));
  svg.append(elementNode({ id: 'm', visual: { ...visual, x: 0.5, y: 0.5, scale: Math.max(1.4, visual?.scale || 1) } }, islandCode));
  if (visual?.kind === 'golden_contour') svg.append(s('path', { d: meta.blob, fill: 'none', stroke: '#e0a62a', 'stroke-width': 5 }));
  return svg;
}
