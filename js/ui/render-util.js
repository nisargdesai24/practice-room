// Shared bits for the canvas renderers (guitar highway, piano roll).

export const STRING_COLORS = {
  // string 1 = high e ... string 6 = low E. A common colour convention guitarists already know.
  1: '#c58cff', 2: '#3fd98a', 3: '#ff9f43', 4: '#4fa3ff', 5: '#ffd23f', 6: '#ff5d6c',
};
const EXTRA = ['#62e0d9', '#ff7ad9', '#a3e635'];
export function stringColor(s) {
  return STRING_COLORS[s] || EXTRA[(Math.abs(s) - 7) % EXTRA.length] || '#ddd';
}

export const JUDGE = {
  perfect: { color: '#5cf29a', label: 'Perfect' },
  good: { color: '#5cf29a', label: 'Good' },
  ok: { color: '#9be86a', label: 'OK' },
  miss: { color: '#ff5468', label: 'Miss' },
};

export const THEME = {
  bgTop: '#1b1512',
  bgBottom: '#0e0b09',
  lane: 'rgba(255, 236, 214, 0.05)',
  string: 'rgba(255, 236, 214, 0.28)',
  beat: 'rgba(255, 236, 214, 0.07)',
  bar: 'rgba(255, 236, 214, 0.22)',
  text: '#f7efe6',
  muted: 'rgba(247, 239, 230, 0.55)',
  accent: '#ffb547',
  accent2: '#ff7a3d',
  ink: '#1a110a',
};

const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
export function noteName(midi, { octave = true } = {}) {
  const m = Math.round(midi);
  return NAMES[((m % 12) + 12) % 12] + (octave ? String(Math.floor(m / 12) - 1) : '');
}

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
export const easeOut = (x) => 1 - Math.pow(1 - clamp(x, 0, 1), 3);

export function reducedMotion() {
  try { return matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; }
}

/** Beats per bar in quarter-note beats, and the spacing of beat lines. */
export function meter(song) {
  const [num, den] = Array.isArray(song?.timeSig) && song.timeSig.length === 2 ? song.timeSig : [4, 4];
  const step = 4 / (den || 4);
  return { barBeats: (num || 4) * step, step, num: num || 4 };
}

export function secPerBeat(song) {
  const bpm = Number(song?.bpm) > 0 ? Number(song.bpm) : 120;
  return 60 / bpm;
}

/** Canvas sized to its CSS box at device pixel ratio (capped at 2 to keep phones at 60 fps). */
export class CanvasBox {
  constructor(canvas, onResize) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false });
    this.w = 0; this.h = 0; this.dpr = 1;
    this.onResize = onResize;
    this.ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => this.measure()) : null;
    this.ro?.observe(canvas);
    this._onWin = () => this.measure();
    window.addEventListener('resize', this._onWin);
    this.measure();
  }

  measure() {
    const r = this.canvas.getBoundingClientRect();
    const w = Math.max(1, Math.round(r.width || this.canvas.clientWidth || 300));
    const h = Math.max(1, Math.round(r.height || this.canvas.clientHeight || 150));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (w === this.w && h === this.h && dpr === this.dpr) return false;
    this.w = w; this.h = h; this.dpr = dpr;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.onResize?.(this);
    return true;
  }

  begin() {
    // ResizeObserver keeps the size current; measuring every frame would force a layout per frame
    if (!this.ro || !this.w || this.w <= 1) this.measure();
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    return this.ctx;
  }

  destroy() {
    this.ro?.disconnect();
    window.removeEventListener('resize', this._onWin);
  }
}

export function rrect(ctx, x, y, w, h, r) {
  r = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  if (ctx.roundRect) { ctx.roundRect(x, y, w, h, r); return; }
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/** Judgement marks + short-lived effects, keyed by target id. */
export class Marks {
  constructor() { this.map = new Map(); this.effects = []; }
  clear() { this.map.clear(); this.effects.length = 0; }
  set(id, result, now, extra = {}) { this.map.set(id, { result, at: now, ...extra }); }
  get(id) { return this.map.get(id); }
  addEffect(fx) { this.effects.push(fx); if (this.effects.length > 40) this.effects.shift(); }
  liveEffects(now, ttl = 750) {
    this.effects = this.effects.filter((f) => now - f.at < ttl);
    return this.effects;
  }
}

/** First index with items[i].t >= t (items sorted by t). */
export function lowerBound(items, t, key = (x) => x.t) {
  let lo = 0, hi = items.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (key(items[mid]) < t) lo = mid + 1; else hi = mid; }
  return lo;
}

export function shade(hex, amt) {
  // amt -1..1: darken / lighten
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  let r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  const t = amt < 0 ? 0 : 255, p = Math.abs(amt);
  r = Math.round((t - r) * p + r); g = Math.round((t - g) * p + g); b = Math.round((t - b) * p + b);
  return `rgb(${r},${g},${b})`;
}

export function withAlpha(hex, a) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}
