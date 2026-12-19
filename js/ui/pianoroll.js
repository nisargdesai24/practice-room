// Piano roll: notes fall onto a keyboard sized to the song's range; keys light up on detection.

import {
  CanvasBox, Marks, THEME, JUDGE, noteName, clamp, easeOut, reducedMotion,
  meter, secPerBeat, rrect, lowerBound, withAlpha,
} from './render-util.js';

const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
const BLACK = new Set([1, 3, 6, 8, 10]);
const isBlack = (m) => BLACK.has(((m % 12) + 12) % 12);
const VISIBLE_BEATS = 6;
const NOTE_WHITE = '#ffb547';
const NOTE_BLACK = '#ff7a3d';

export function keyRange(midis, minSpan = 24) {
  const ms = midis.filter(Number.isFinite).map(Math.round);
  let lo = ms.length ? Math.min(...ms) : 60;
  let hi = ms.length ? Math.max(...ms) : 71;
  lo -= ((lo % 12) + 12) % 12;          // down to a C
  hi += 11 - (((hi % 12) + 12) % 12);   // up to a B
  let flip = false;
  while (hi - lo + 1 < minSpan) {
    if (flip && hi + 12 <= 108) hi += 12; else if (lo - 12 >= 21) lo -= 12; else hi += 12;
    flip = !flip;
  }
  return { lo: Math.max(21, lo), hi: Math.min(108, hi) };
}

export function prepareRollItems(song, targets) {
  const spb = secPerBeat(song);
  const items = [];
  for (const tg of targets || []) {
    const t = Number.isFinite(tg.t) ? tg.t : (tg.beat || 0) * spb;
    const durSec = Math.max(0, (tg.dur || 0) * spb);
    const midis = Array.isArray(tg.midis) ? tg.midis.map(Math.round) : (Number.isFinite(tg.midi) ? [Math.round(tg.midi)] : []);
    // notes merged on one beat keep their own lengths (tg.durs, aligned with midis), else the target's
    const durSecs = midis.map((_, i) => (Array.isArray(tg.durs) && Number.isFinite(tg.durs[i]) ? Math.max(0, tg.durs[i] * spb) : durSec));
    items.push({ id: tg.id, t, beat: tg.beat, durSec, durSecs, kind: tg.kind || (midis.length > 1 ? 'chord' : 'note'), midis, name: tg.name || '' });
  }
  items.sort((a, b) => a.t - b.t);
  return items;
}

export function createPianoRoll(canvas, { song, targets = [], options = {} } = {}) {
  let opts = { noteNames: true, loop: null, ...options };
  let items = [];
  let range = { lo: 48, hi: 83 };
  let songMidis = [];
  let spb = 0.5;
  let met = meter(song);
  let L = null;
  let keys = null; // midi -> {x, w, black}
  const marks = new Marks();
  let lastDrawn = [];

  const box = new CanvasBox(canvas, () => { L = null; keys = null; });

  function setSong(s, tg) {
    spb = secPerBeat(s);
    met = meter(s);
    items = prepareRollItems(s, tg);
    songMidis = items.flatMap((i) => i.midis);
    range = keyRange(songMidis);
    marks.clear();
    L = null; keys = null;
  }
  setSong(song, targets);

  function layout() {
    if (L) return L;
    const w = box.w, h = box.h;
    const kbH = Math.round(clamp(h * 0.24, 56, 150));
    const hitY = h - kbH;
    const topPad = 8;
    const pxPerBeat = clamp((hitY - topPad) / VISIBLE_BEATS, 26, 240);
    L = { w, h, kbH, hitY, topPad, pxPerBeat, pxPerSec: pxPerBeat / spb };
    return L;
  }

  function keyMap() {
    if (keys) return keys;
    const l = layout();
    // phones: a one-octave song gets one octave of big keys, not two half-width octaves
    range = keyRange(songMidis, l.w < 900 ? 12 : 24);
    const whites = [];
    for (let m = range.lo; m <= range.hi; m++) if (!isBlack(m)) whites.push(m);
    const ww = l.w / Math.max(1, whites.length);
    const bw = ww * 0.62;
    keys = new Map();
    whites.forEach((m, i) => keys.set(m, { x: i * ww, w: ww, black: false }));
    for (let m = range.lo; m <= range.hi; m++) {
      if (!isBlack(m)) continue;
      const left = keys.get(m - 1);
      if (left) keys.set(m, { x: left.x + ww - bw / 2, w: bw, black: true });
    }
    keys.ww = ww;
    return keys;
  }

  /** x centre of a key in css px */
  const xForMidi = (m) => { const k = keyMap().get(Math.round(m)); return k ? k.x + k.w / 2 : NaN; };
  /** y of the bottom edge of a note starting at song time t, when the song is at songT */
  const yAt = (t, songT) => { const l = layout(); return l.hitY - (t - songT) * l.pxPerSec; };

  function judge(id, result) {
    const now = performance.now();
    marks.set(id, result, now);
    const it = items.find((x) => x.id === id);
    if (it && result !== 'miss') {
      const xs = it.midis.map(xForMidi).filter(Number.isFinite);
      if (xs.length) marks.addEffect({ at: now, result, x: (Math.min(...xs) + Math.max(...xs)) / 2, span: Math.max(...xs) - Math.min(...xs) });
    }
  }

  function render(songT, st = {}) {
    const now = st.now ?? performance.now();
    const ctx = box.begin();
    const l = layout();
    const km = keyMap();
    const rm = reducedMotion();
    const grd = ctx.createLinearGradient(0, 0, 0, l.hitY);
    grd.addColorStop(0, THEME.bgBottom); grd.addColorStop(1, THEME.bgTop);
    ctx.fillStyle = grd; ctx.fillRect(0, 0, l.w, l.h);

    // key columns behind the falling notes (black key columns darker), C lines brighter
    for (const [m, k] of km) {
      if (k.black) { ctx.fillStyle = 'rgba(0,0,0,0.22)'; ctx.fillRect(k.x, 0, k.w, l.hitY); }
      else if (m % 12 === 0) { ctx.fillStyle = 'rgba(255,236,214,0.10)'; ctx.fillRect(k.x, 0, 1, l.hitY); }
    }

    const topT = songT + l.hitY / l.pxPerSec + 0.2;
    const botT = songT - (l.kbH / l.pxPerSec) - 0.2;

    // loop region
    const loop = st.loop || opts.loop;
    if (loop && Number.isFinite(loop.startBeat)) {
      ctx.strokeStyle = 'rgba(255,181,71,0.55)'; ctx.lineWidth = 2; ctx.setLineDash([6, 6]);
      for (const b of [loop.startBeat, loop.endBeat]) {
        const y = yAt(b * spb, songT);
        if (y > 0 && y < l.hitY) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(l.w, y); ctx.stroke(); }
      }
      ctx.setLineDash([]);
    }

    // beat / bar lines
    const firstBeat = Math.ceil(Math.max(songT, -met.barBeats * spb * 4) / spb / met.step) * met.step;
    ctx.font = `600 11px ${FONT}`; ctx.textAlign = 'left'; ctx.textBaseline = 'bottom';
    for (let b = firstBeat; b * spb <= topT; b += met.step) {
      const y = yAt(b * spb, songT);
      if (y < 0 || y > l.hitY) continue;
      const barPos = b / met.barBeats;
      const isBar = Math.abs(barPos - Math.round(barPos)) < 1e-6;
      ctx.fillStyle = isBar ? THEME.bar : THEME.beat;
      ctx.fillRect(0, Math.round(y), l.w, isBar ? 2 : 1);
      if (isBar && b >= 0) { ctx.fillStyle = THEME.muted; ctx.fillText(String(Math.round(barPos) + 1), 4, y - 2); }
    }

    let nextId = st.pendingId;
    if (nextId === undefined) {
      const i0 = lowerBound(items, songT - 0.16);
      for (let i = i0; i < items.length; i++) if (!marks.get(items[i].id)) { nextId = items[i].id; break; }
    }

    // keys sounding right now (the ones the player should be holding)
    const activeKeys = new Map();
    const drawn = [];
    const start = lowerBound(items, botT - 8);
    const end = lowerBound(items, topT);
    ctx.save();
    ctx.beginPath(); ctx.rect(0, 0, l.w, l.hitY); ctx.clip();
    for (let i = start; i < end; i++) {
      const it = items[i];
      const yb = yAt(it.t, songT);
      const hgtOf = (j) => Math.max(12, (it.durSecs?.[j] ?? it.durSec) * l.pxPerSec - 3);
      const hgt = Math.max(...it.midis.map((_, j) => hgtOf(j)), 12);
      const yt = yb - hgt;
      const mk = marks.get(it.id);
      if (mk?.result !== 'miss') {
        it.midis.forEach((m, j) => {
          if (it.t <= songT + 0.04 && it.t + Math.max(it.durSecs?.[j] ?? it.durSec, 0.15) >= songT) activeKeys.set(m, mk ? 'hit' : 'target');
        });
      }
      if (yt > l.hitY + 4 || yb < -4) continue;
      const isNext = it.id === nextId && !mk;
      let alpha = 1, col = null, grow = 0;
      if (mk) {
        const age = (now - mk.at) / 1000;
        if (mk.result === 'miss') { col = JUDGE.miss.color; alpha = Math.max(0.3, 1 - age * 1.4); }
        else { col = '#5cf29a'; alpha = Math.max(0.15, 1 - age * 2.5); grow = rm ? 0 : Math.min(3, age * 12); }
      }
      let pulse = 0;
      if (isNext && st.held) pulse = rm ? 0.5 : 0.5 + 0.5 * Math.sin(now / 1000 * Math.PI * 2 * 1.4);
      const xs = [];
      for (const [j, m] of it.midis.entries()) {
        const k = km.get(m);
        if (!k) continue;
        const hgt = hgtOf(j), yt = yb - hgt;
        const pad = k.black ? 1 : Math.max(2, k.w * 0.1);
        const x = k.x + pad - grow, w = k.w - pad * 2 + grow * 2;
        xs.push(x, x + w);
        ctx.save();
        ctx.globalAlpha = alpha;
        if (isNext) { ctx.shadowColor = THEME.accent; ctx.shadowBlur = 14 + pulse * 16; }
        rrect(ctx, x, yt, w, hgt, Math.min(8, w / 3));
        ctx.fillStyle = col || (k.black ? NOTE_BLACK : NOTE_WHITE);
        ctx.fill();
        ctx.restore();
        ctx.globalAlpha = alpha;
        if (isNext) { ctx.lineWidth = 2.5; ctx.strokeStyle = '#fff7ec'; rrect(ctx, x, yt, w, hgt, Math.min(8, w / 3)); ctx.stroke(); }
        if (opts.noteNames && w >= 15) {
          ctx.font = `800 ${Math.round(clamp(w * 0.42, 9, 14))}px ${FONT}`;
          ctx.fillStyle = THEME.ink; ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
          const nm = noteName(m, { octave: w >= 24 });
          ctx.fillText(nm, x + w / 2, yb - 3);
        }
        ctx.globalAlpha = 1;
        drawn.push({ id: it.id, midi: m, x: x + w / 2, y: yb });
      }
      if (it.name && xs.length) {
        ctx.globalAlpha = alpha;
        ctx.font = `800 14px ${FONT}`; ctx.textBaseline = 'bottom';
        ctx.fillStyle = isNext ? THEME.accent : THEME.text;
        // left of the chord, or right of it when the chord starts at the keyboard's left edge
        const tw = ctx.measureText(it.name).width;
        if (Math.min(...xs) - 6 - tw >= 2) { ctx.textAlign = 'right'; ctx.fillText(it.name, Math.min(...xs) - 6, yb - 2); }
        else { ctx.textAlign = 'left'; ctx.fillText(it.name, Math.max(...xs) + 6, yb - 2); }
        ctx.globalAlpha = 1;
      }
    }
    ctx.restore();
    lastDrawn = drawn;

    // hit line
    ctx.save();
    ctx.shadowColor = THEME.accent; ctx.shadowBlur = rm ? 6 : 14;
    ctx.fillStyle = THEME.accent; ctx.fillRect(0, l.hitY - 2, l.w, 3);
    ctx.restore();

    // keyboard
    const det = st.detected && Number.isFinite(st.detected.midi) ? Math.round(st.detected.midi) : null;
    const keyFill = (m, black) => {
      if (det === m) return activeKeys.has(m) || st.detected.match ? '#5cf29a' : '#7cc4ff';
      const a = activeKeys.get(m);
      if (a === 'hit') return '#5cf29a';
      if (a === 'target') return black ? '#e0761f' : '#ffd08a';
      return black ? '#17120f' : '#f4ede4';
    };
    const ky = l.hitY + 1;
    for (const [m, k] of km) {
      if (k.black) continue;
      ctx.fillStyle = keyFill(m, false);
      rrect(ctx, k.x + 0.5, ky, k.w - 1, l.kbH - 2, 5); ctx.fill();
      if (m % 12 === 0) {
        ctx.font = `700 ${Math.round(clamp(k.w * 0.36, 9, 13))}px ${FONT}`;
        ctx.fillStyle = 'rgba(26,17,10,0.55)'; ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
        ctx.fillText(noteName(m), k.x + k.w / 2, ky + l.kbH - 6);
      }
    }
    for (const [m, k] of km) {
      if (!k.black) continue;
      ctx.fillStyle = keyFill(m, true);
      rrect(ctx, k.x, ky, k.w, l.kbH * 0.62, 4); ctx.fill();
      ctx.strokeStyle = 'rgba(0,0,0,0.5)'; ctx.lineWidth = 1; ctx.stroke();
    }

    // bursts
    for (const fx of marks.liveEffects(now, 800)) {
      const p = (now - fx.at) / 800, a = 1 - easeOut(p);
      if (!rm) {
        ctx.strokeStyle = withAlpha('#5cf29a', a); ctx.lineWidth = 3;
        const rx = (km.ww || 20) * 0.6 * (1 + easeOut(p) * 1.4) + fx.span / 2;
        ctx.beginPath(); ctx.ellipse(fx.x, l.hitY, rx, 10 + easeOut(p) * 18, 0, 0, Math.PI * 2); ctx.stroke();
      }
      // light ink with a dark outline, above the detected-note bubble: readable over green hit notes
      ctx.font = `800 18px ${FONT}`; ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
      const label = JUDGE[fx.result]?.label || '';
      const ly = l.hitY - 42 - (rm ? 0 : easeOut(p) * 22);
      const lx = clamp(fx.x, 40, l.w - 40);
      ctx.lineWidth = 4; ctx.lineJoin = 'round'; ctx.strokeStyle = `rgba(14,11,9,${(0.9 * a).toFixed(3)})`;
      ctx.strokeText(label, lx, ly);
      ctx.fillStyle = withAlpha('#f7fff9', a);
      ctx.fillText(label, lx, ly);
    }

    if (det != null && st.detected) {
      let nm = st.detected.name || noteName(det);
      let x = xForMidi(det);
      // a note off the keyboard points to the edge it is beyond
      if (!Number.isFinite(x)) { if (det < range.lo) { x = 0; nm = `‹ ${nm}`; } else { x = l.w; nm = `${nm} ›`; } }
      ctx.font = `800 15px ${FONT}`;
      x = clamp(x, ctx.measureText(nm).width / 2 + 10, l.w - ctx.measureText(nm).width / 2 - 10);
      ctx.font = `800 15px ${FONT}`;
      const tw = ctx.measureText(nm).width + 16;
      rrect(ctx, x - tw / 2, l.hitY - 34, tw, 24, 12);
      ctx.fillStyle = st.detected.match ? '#5cf29a' : 'rgba(255,240,225,0.92)'; ctx.fill();
      ctx.fillStyle = THEME.ink; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(nm, x, l.hitY - 21);
    }
  }

  return {
    setSong,
    setOptions(o) { opts = { ...opts, ...o }; },
    render,
    judge,
    reset() { marks.clear(); },
    resize() { box.measure(); L = null; keys = null; },
    layout: () => ({ ...layout() }),
    get range() { return { ...range }; },
    xForMidi,
    yAt,
    get items() { return items; },
    get lastDrawn() { return lastDrawn; },
    destroy() { box.destroy(); },
  };
}
