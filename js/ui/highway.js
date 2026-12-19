// Guitar highway: tab-style string lanes, notes scroll right-to-left onto a hit line.
// Pure renderer: it is told the song position every frame and which targets were judged.

import {
  CanvasBox, Marks, THEME, JUDGE, stringColor, noteName, clamp, easeOut, reducedMotion,
  meter, secPerBeat, rrect, lowerBound, withAlpha, shade,
} from './render-util.js';

const STD_TUNING = [40, 45, 50, 55, 59, 64];
const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
const HIT_FRAC = 0.22;
const VISIBLE_BEATS = 7;
const MISS_FILL = '#b8404f'; // darker than the low E string's red, and a missed gem also gets a ring and a cross

/** Spread chord notes over strings (low to high), keeping frets small. Used when a chord has no tab. */
export function voiceChord(midis, tuning = STD_TUNING, maxFret = 12) {
  const n = tuning.length;
  const notes = [...new Set(midis.map((m) => Math.round(m)))].sort((a, b) => a - b);
  const parts = [];
  let prev = -1;
  for (let k = 0; k < notes.length; k++) {
    const m = notes[k];
    const left = notes.length - k - 1;
    let best = null;
    for (let i = prev + 1; i < n - left; i++) {
      const f = m - tuning[i];
      if (f < 0 || f > maxFret) continue;
      if (!best || f < best.fret) best = { idx: i, fret: f };
    }
    if (!best) continue; // unplayable in this tuning: the bracket still shows the chord
    parts.push({ string: n - best.idx, fret: best.fret, midi: m });
    prev = best.idx;
  }
  return parts;
}

function placeNote(midi, tuning) {
  // lowest fret position, preferring frets <= 12
  let best = null;
  for (let i = 0; i < tuning.length; i++) {
    const f = Math.round(midi) - tuning[i];
    if (f < 0 || f > 24) continue;
    if (!best || f < best.fret) best = { string: tuning.length - i, fret: f };
  }
  return best || { string: tuning.length, fret: Math.max(0, Math.round(midi) - tuning[0]) };
}

export function prepareItems(song, targets) {
  const spb = secPerBeat(song);
  const tuning = Array.isArray(song?.tuning) && song.tuning.length ? song.tuning : STD_TUNING;
  const nStr = tuning.length;
  const byBeat = new Map();
  for (const n of song?.notes || []) {
    if (!(n.string >= 1) || !Number.isFinite(n.fret)) continue;
    const k = Math.round(n.beat * 1000);
    if (!byBeat.has(k)) byBeat.set(k, []);
    byBeat.get(k).push(n);
  }
  const items = [];
  for (const tg of targets || []) {
    const t = Number.isFinite(tg.t) ? tg.t : (tg.beat || 0) * spb;
    const durSec = Math.max(0, (tg.dur || 0) * spb);
    const midis = Array.isArray(tg.midis) ? tg.midis : (Number.isFinite(tg.midi) ? [tg.midi] : []);
    if (tg.kind !== 'chord' && midis.length <= 1) {
      let s = tg.string, f = tg.fret;
      if (!(s >= 1 && s <= nStr) || !Number.isFinite(f)) ({ string: s, fret: f } = placeNote(midis[0] ?? tuning[0], tuning));
      items.push({ id: tg.id, t, beat: tg.beat, durSec, kind: 'note', parts: [{ string: s, fret: f, midi: midis[0] }], name: '', midis });
      continue;
    }
    let parts = [];
    const tabbed = byBeat.get(Math.round((tg.beat ?? t / spb) * 1000));
    if (tabbed && tabbed.length) {
      const want = new Set(midis.map((m) => Math.round(m)));
      parts = tabbed.filter((n) => !want.size || want.has(Math.round(n.midi))).map((n) => ({ string: n.string, fret: n.fret, midi: n.midi }));
    }
    if (!parts.length) parts = voiceChord(midis, tuning);
    items.push({ id: tg.id, t, beat: tg.beat, durSec, kind: 'chord', parts, name: tg.name || '', midis, strum: tg.strum || null });
  }
  items.sort((a, b) => a.t - b.t);
  // strumming songs (any up-strum) show a down/up arrow on every chord; a run of the same chord names only its first
  const strums = items.some((it) => it.strum === 'up');
  let prev = null;
  for (const it of items) {
    if (it.kind !== 'chord') { prev = null; continue; }
    it.arrow = strums ? (it.strum === 'up' ? 'up' : 'down') : null;
    it.showName = !!it.name && !(prev && prev.name === it.name && it.t - prev.t <= 4 * spb + 1e-6);
    prev = it;
  }
  return items;
}

export function createHighway(canvas, { song, targets = [], options = {} } = {}) {
  let opts = { highStringTop: true, leftHanded: false, loop: null, ...options };
  let items = [];
  let nStr = 6;
  let spb = 0.5;
  let met = meter(song);
  let L = null; // layout
  let bg = null; // pre-rendered static layer
  const marks = new Marks();
  let lastDrawn = [];
  let curSong = song;

  const box = new CanvasBox(canvas, () => { L = null; bg = null; });

  function setSong(s, tg) {
    curSong = s;
    nStr = (Array.isArray(s?.tuning) && s.tuning.length) || 6;
    spb = secPerBeat(s);
    met = meter(s);
    items = prepareItems(s, tg);
    marks.clear();
    L = null; bg = null;
  }
  setSong(song, targets);

  function layout() {
    if (L) return L;
    const w = box.w, h = box.h;
    const topPad = clamp(h * 0.13, 26, 56);
    const botPad = clamp(h * 0.06, 18, 28); // room for the bar numbers under the lanes
    const laneGap = (h - topPad - botPad) / nStr;
    const r = clamp(laneGap * 0.36, 9, 21);
    const hitX = Math.round(w * (opts.leftHanded ? 1 - HIT_FRAC : HIT_FRAC));
    const avail = w * (1 - HIT_FRAC);
    const pxPerBeat = clamp(avail / VISIBLE_BEATS, r * 4.6, 280);
    L = { w, h, topPad, botPad, laneGap, r, hitX, pxPerBeat, pxPerSec: pxPerBeat / spb, dir: opts.leftHanded ? -1 : 1 };
    return L;
  }

  const laneIndex = (s) => (opts.highStringTop ? s - 1 : nStr - s);
  const laneY = (s) => { const l = layout(); return l.topPad + l.laneGap * (laneIndex(s) + 0.5); };
  /** css-px x of an event at song time t, when the song is at songT */
  const xAt = (t, songT) => { const l = layout(); return l.hitX + l.dir * (t - songT) * l.pxPerSec; };

  function drawBackground() {
    const l = layout();
    const c = document.createElement('canvas');
    c.width = Math.round(l.w * box.dpr); c.height = Math.round(l.h * box.dpr);
    const g = c.getContext('2d');
    g.setTransform(box.dpr, 0, 0, box.dpr, 0, 0);
    const grd = g.createLinearGradient(0, 0, 0, l.h);
    grd.addColorStop(0, THEME.bgTop); grd.addColorStop(1, THEME.bgBottom);
    g.fillStyle = grd; g.fillRect(0, 0, l.w, l.h);
    // lane bands
    for (let s = 1; s <= nStr; s++) {
      const y = laneY(s);
      if (laneIndex(s) % 2 === 0) { g.fillStyle = THEME.lane; g.fillRect(0, y - l.laneGap / 2, l.w, l.laneGap); }
    }
    // the played side of the hit line is dimmed a little so attention stays on what is coming
    g.fillStyle = 'rgba(0,0,0,0.22)';
    if (l.dir > 0) g.fillRect(0, l.topPad - 6, l.hitX, l.h - l.topPad - l.botPad + 12);
    else g.fillRect(l.hitX, l.topPad - 6, l.w - l.hitX, l.h - l.topPad - l.botPad + 12);
    // strings: thicker for the low ones, tinted by string colour
    for (let s = 1; s <= nStr; s++) {
      const y = laneY(s);
      g.strokeStyle = withAlpha(stringColor(s), 0.30);
      g.lineWidth = 1 + (s - 1) * 0.35;
      g.beginPath(); g.moveTo(0, y); g.lineTo(l.w, y); g.stroke();
    }
    // string names at the edge
    const tuning = Array.isArray(curSong?.tuning) && curSong.tuning.length ? curSong.tuning : STD_TUNING;
    g.font = `700 ${Math.round(clamp(l.laneGap * 0.32, 10, 14))}px ${FONT}`;
    g.textAlign = 'center'; g.textBaseline = 'middle';
    const lx = l.dir > 0 ? 14 : l.w - 14;
    for (let s = 1; s <= nStr; s++) {
      const midi = tuning[nStr - s];
      g.fillStyle = withAlpha(stringColor(s), 0.85);
      g.fillText(noteName(midi, { octave: false }).replace('#', '♯'), lx, laneY(s));
    }
    bg = c;
  }

  function judge(id, result, extra = {}) {
    const now = performance.now();
    marks.set(id, result, now, extra);
    const it = items.find((x) => x.id === id);
    if (!it) return;
    // every judgement, misses too, gets a word at the hit line right away
    const strings = it.parts.length ? it.parts.map((p) => p.string) : [1, nStr];
    const ys = strings.map(laneY);
    marks.addEffect({ at: now, result, y: (Math.min(...ys) + Math.max(...ys)) / 2, span: Math.max(...ys) - Math.min(...ys),
      color: JUDGE[result]?.color || '#5cf29a', chord: it.kind === 'chord' && !!it.name });
  }

  function render(songT, st = {}) {
    const now = st.now ?? performance.now();
    const ctx = box.begin();
    const l = layout();
    if (!bg) drawBackground();
    ctx.drawImage(bg, 0, 0, l.w, l.h);
    const rm = reducedMotion();
    const ppsec = l.pxPerSec;
    const leftT = songT - (l.dir > 0 ? l.hitX : l.w - l.hitX) / ppsec - 0.5;
    const rightT = songT + (l.dir > 0 ? l.w - l.hitX : l.hitX) / ppsec + 0.3;
    const laneTop = l.topPad - 4, laneBot = l.h - l.botPad + 4;

    // loop region
    const loop = st.loop || opts.loop;
    if (loop && Number.isFinite(loop.startBeat)) {
      const xa = xAt(loop.startBeat * spb, songT), xb = xAt(loop.endBeat * spb, songT);
      ctx.fillStyle = 'rgba(255,181,71,0.05)';
      ctx.fillRect(Math.min(xa, xb), laneTop, Math.abs(xb - xa), laneBot - laneTop);
      ctx.strokeStyle = 'rgba(255,181,71,0.55)'; ctx.lineWidth = 2; ctx.setLineDash([6, 6]);
      for (const x of [xa, xb]) { if (x > -10 && x < l.w + 10) { ctx.beginPath(); ctx.moveTo(x, laneTop); ctx.lineTo(x, laneBot); ctx.stroke(); } }
      ctx.setLineDash([]);
    }

    // beat + bar lines
    const firstBeat = Math.floor(Math.max(leftT, -met.barBeats * spb * 4) / spb / met.step) * met.step;
    // bar numbers go under the lanes: above them they would collide with chord names on short screens
    ctx.font = `600 11px ${FONT}`; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    for (let b = firstBeat; b * spb <= rightT; b += met.step) {
      const x = xAt(b * spb, songT);
      const barPos = b / met.barBeats;
      const isBar = Math.abs(barPos - Math.round(barPos)) < 1e-6;
      ctx.strokeStyle = isBar ? THEME.bar : THEME.beat;
      ctx.lineWidth = isBar ? 2 : 1;
      ctx.beginPath(); ctx.moveTo(x, laneTop); ctx.lineTo(x, laneBot); ctx.stroke();
      if (isBar && b >= 0) { ctx.fillStyle = THEME.muted; ctx.fillText(String(Math.round(barPos) + 1), x, laneBot + 3); }
    }
    // section names, under the lanes beside the bar number (at the top they hid under the hint caption)
    if (Array.isArray(curSong?.sections) && curSong.sections.length > 1) {
      ctx.font = `700 11px ${FONT}`; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
      for (const sec of curSong.sections) {
        const x = xAt(sec.startBeat * spb, songT);
        if (x < -80 || x > l.w) continue;
        ctx.fillStyle = THEME.accent; ctx.fillText(sec.name, x + 12, laneBot + 3);
      }
    }

    // hit line
    ctx.save();
    ctx.shadowColor = THEME.accent; ctx.shadowBlur = rm ? 6 : 14;
    ctx.strokeStyle = THEME.accent; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.moveTo(l.hitX, laneTop - 8); ctx.lineTo(l.hitX, laneBot + 4); ctx.stroke();
    ctx.restore();

    // which target glows next
    let nextId = st.pendingId;
    if (nextId === undefined) {
      const i0 = lowerBound(items, songT - 0.16);
      for (let i = i0; i < items.length; i++) if (!marks.get(items[i].id)) { nextId = items[i].id; break; }
    }

    // gems: iterate back-to-front so earlier notes are drawn on top
    const drawn = [];
    const start = lowerBound(items, leftT - 8); // long sustains may still be visible
    let end = lowerBound(items, rightT);
    for (let i = end - 1; i >= start; i--) {
      const it = items[i];
      const x = xAt(it.t, songT);
      const tailEnd = xAt(it.t + it.durSec, songT);
      if (Math.max(x, tailEnd) < -40 || Math.min(x, tailEnd) > l.w + 40) continue;
      const mk = marks.get(it.id);
      const isNext = it.id === nextId && !mk;
      drawItem(ctx, it, x, tailEnd, mk, isNext, now, st, rm);
      drawn.push({ id: it.id, x, kind: it.kind, y: it.parts.length ? laneY(it.parts[0].string) : l.h / 2 });
    }
    lastDrawn = drawn;

    // bursts + labels at the hit line
    for (const fx of marks.liveEffects(now, 800)) {
      const p = (now - fx.at) / 800;
      const a = 1 - easeOut(p);
      const col = fx.color.startsWith('#') ? fx.color : '#5cf29a';
      if (!rm && fx.result !== 'miss') {
        ctx.strokeStyle = withAlpha(col, a);
        ctx.lineWidth = 3;
        const rad = l.r * (1 + easeOut(p) * 1.6);
        ctx.beginPath(); ctx.ellipse(l.hitX, fx.y, rad, rad + fx.span / 2, 0, 0, Math.PI * 2); ctx.stroke();
      }
      const label = JUDGE[fx.result]?.label || '';
      ctx.font = `800 ${Math.round(clamp(l.r * 0.95, 13, 20))}px ${FONT}`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
      const rise = rm ? 0 : easeOut(p) * l.laneGap * 0.8;
      // above the chord name row for named chords; dark outline so it reads over any gem
      const ly = Math.max(14, fx.y - fx.span / 2 - l.r * (fx.chord ? 2.5 : 0.6) - rise);
      const lx = l.hitX + l.dir * (l.r * 2.2);
      ctx.lineWidth = 4; ctx.strokeStyle = `rgba(14,11,9,${(0.85 * a).toFixed(3)})`; ctx.lineJoin = 'round';
      ctx.strokeText(label, lx, ly);
      ctx.fillStyle = withAlpha(col, a);
      ctx.fillText(label, lx, ly);
    }

    // detected note bubble at the hit line
    const det = st.detected;
    if (det && Number.isFinite(det.midi)) {
      const match = !!det.match;
      // a wrong note says what was wanted: 'F4 · want E4'
      const nm = (det.name || noteName(det.midi)) + (!match && det.want ? ` · want ${det.want}` : '');
      ctx.font = `800 ${Math.round(clamp(l.topPad * 0.42, 12, 18))}px ${FONT}`;
      const tw = ctx.measureText(nm).width + 18;
      const bh = clamp(l.topPad * 0.62, 18, 30);
      const bx = l.hitX - tw / 2, by = Math.max(2, laneTop - 10 - bh);
      rrect(ctx, bx, by, tw, bh, bh / 2);
      ctx.fillStyle = match ? '#5cf29a' : 'rgba(255,240,225,0.92)'; ctx.fill();
      ctx.fillStyle = THEME.ink; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(nm, l.hitX, by + bh / 2 + 1);
    }
  }

  function drawItem(ctx, it, x, tailEnd, mk, isNext, now, st, rm) {
    const l = layout();
    let alpha = 1;
    let colorOverride = null;
    let scale = 1;
    if (mk) {
      const age = (now - mk.at) / 1000;
      // a miss turns into a dark red disc with a bright red ring and a cross, unlike the low E string gem
      if (mk.result === 'miss') { colorOverride = MISS_FILL; alpha = Math.max(0.4, 1 - age * 1.2); }
      else { alpha = Math.max(0, 1 - age * 4); scale = 1 + (rm ? 0 : age * 1.5); if (alpha <= 0) return; }
    } else if ((x - l.hitX) * l.dir < -l.r * 1.5) {
      alpha = 0.55; // passed and not judged yet (late window)
    }
    let pulse = 0;
    if (isNext && st.held) pulse = rm ? 0.5 : 0.5 + 0.5 * Math.sin(now / 1000 * Math.PI * 2 * 1.4);
    if (isNext && st.held) scale *= 1 + pulse * 0.14;
    ctx.save();
    ctx.globalAlpha = alpha;

    if (it.kind === 'chord') {
      const strings = it.parts.map((p) => p.string);
      const ys = strings.length ? strings.map(laneY) : [laneY(1), laneY(nStr)];
      const yTop = Math.min(...ys) - l.r * 1.05, yBot = Math.max(...ys) + l.r * 1.05;
      const bw = l.r * 2.3 * scale;
      // sustain band, only for chords held 1.5 beats or more (strummed quarter notes would smear into each other)
      if (it.durSec >= spb * 1.5 && Math.abs(tailEnd - x) > bw) {
        ctx.fillStyle = withAlpha(colorOverride || THEME.accent, 0.10);
        const xa = Math.min(x, tailEnd), xb = Math.max(x, tailEnd);
        ctx.fillRect(xa, yTop + 4, xb - xa, yBot - yTop - 8);
      }
      ctx.save();
      if (isNext) { ctx.shadowColor = THEME.accent; ctx.shadowBlur = 18 + pulse * 14; }
      rrect(ctx, x - bw / 2, yTop, bw, yBot - yTop, l.r * 0.9);
      ctx.fillStyle = colorOverride ? withAlpha(colorOverride, 0.25) : (isNext ? 'rgba(255,181,71,0.22)' : 'rgba(255,236,214,0.10)');
      ctx.fill();
      ctx.lineWidth = isNext ? 3 : 2;
      ctx.strokeStyle = mk?.result === 'miss' ? JUDGE.miss.color : (colorOverride || (isNext ? THEME.accent : 'rgba(255,236,214,0.55)'));
      ctx.stroke();
      ctx.restore();
      for (const p of it.parts) drawGem(ctx, x, laneY(p.string), l.r * 0.78 * scale, p, colorOverride, false, 0, mk?.result === 'miss');
      const nameCol = mk?.result === 'miss' ? JUDGE.miss.color : (colorOverride || (isNext ? THEME.accent : THEME.text));
      const fs = Math.round(clamp(l.r * 1.0, 13, 22));
      let nameW = 0;
      if (it.name && (it.showName ?? true)) {
        ctx.font = `800 ${fs}px ${FONT}`;
        ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
        ctx.fillStyle = nameCol;
        ctx.fillText(it.name, x, yTop - 4);
        nameW = ctx.measureText(it.name).width;
      }
      if (it.arrow) drawArrow(ctx, nameW ? x + nameW / 2 + fs * 0.45 : x, yTop - 4 - fs * 0.5, fs * 0.9, it.arrow,
        it.arrow === 'up' ? (mk?.result === 'miss' ? JUDGE.miss.color : THEME.accent2) : nameCol);
    } else {
      const p = it.parts[0];
      const y = laneY(p.string);
      const col = colorOverride || stringColor(p.string);
      if (it.durSec >= spb * 1.5 && Math.abs(tailEnd - x) > l.r * 1.6) {
        ctx.fillStyle = withAlpha(col.startsWith('#') ? col : '#ffffff', 0.38);
        const th = l.r * 0.62;
        const xa = Math.min(x, tailEnd), xb = Math.max(x, tailEnd);
        rrect(ctx, xa, y - th / 2, xb - xa, th, th / 2); ctx.fill();
      }
      drawGem(ctx, x, y, l.r * scale, p, colorOverride, isNext, pulse, mk?.result === 'miss');
    }
    ctx.restore();
  }

  // strum direction as the hand moves: down = towards the floor, up = back up (up-strums in the accent colour)
  function drawArrow(ctx, x, yMid, size, dir, col) {
    const half = size / 2, head = size * 0.38, s = dir === 'up' ? -1 : 1;
    ctx.save();
    ctx.strokeStyle = col; ctx.lineWidth = Math.max(2, size * 0.16); ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(x, yMid - s * half); ctx.lineTo(x, yMid + s * half);
    ctx.moveTo(x - head, yMid + s * (half - head)); ctx.lineTo(x, yMid + s * half); ctx.lineTo(x + head, yMid + s * (half - head));
    ctx.stroke();
    ctx.restore();
  }

  function drawGem(ctx, x, y, r, part, colorOverride, isNext, pulse, missed = false) {
    const col = colorOverride || stringColor(part.string);
    ctx.save();
    if (isNext) { ctx.shadowColor = col; ctx.shadowBlur = 16 + pulse * 18; }
    ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2);
    const g = ctx.createRadialGradient(x - r * 0.35, y - r * 0.4, r * 0.1, x, y, r);
    g.addColorStop(0, col.startsWith('#') ? shade(col, 0.35) : col);
    g.addColorStop(1, col);
    ctx.fillStyle = g; ctx.fill();
    ctx.restore();
    ctx.lineWidth = isNext || missed ? 3 : 1.5;
    ctx.strokeStyle = missed ? JUDGE.miss.color : isNext ? '#fff7ec' : 'rgba(0,0,0,0.35)';
    ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.stroke();
    if (missed) {
      const k = r * 0.5;
      ctx.lineWidth = 2.5; ctx.strokeStyle = 'rgba(255,247,236,0.9)';
      ctx.beginPath(); ctx.moveTo(x - k, y - k); ctx.lineTo(x + k, y + k); ctx.moveTo(x + k, y - k); ctx.lineTo(x - k, y + k); ctx.stroke();
    }
    if (Number.isFinite(part.fret)) {
      const txt = String(part.fret);
      ctx.font = `800 ${Math.round(r * (txt.length > 1 ? 0.95 : 1.15))}px ${FONT}`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillStyle = THEME.ink;
      ctx.fillText(txt, x, y + r * 0.06);
    }
  }

  return {
    setSong,
    setOptions(o) { opts = { ...opts, ...o }; L = null; bg = null; },
    render,
    judge,
    reset() { marks.clear(); },
    resize() { box.measure(); L = null; bg = null; },
    layout: () => ({ ...layout() }),
    xAt,
    laneY,
    get items() { return items; },
    get lastDrawn() { return lastDrawn; },
    destroy() { box.destroy(); },
  };
}
