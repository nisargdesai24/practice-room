// Input level meter: a bar from -80 dBFS to 0 with a peak-hold tick and the noise-gate mark.

import { h } from './dom.js';

const FLOOR = -80;
const toFrac = (db) => (Number.isFinite(db) ? Math.max(0, Math.min(1, (db - FLOOR) / -FLOOR)) : 0);

export function inputMeter(hub, { gateDb = -55, compact = false, label = 'Input level' } = {}) {
  const fill = h('span', { class: 'meter-fill' });
  const peak = h('span', { class: 'meter-peak' });
  const gateMark = h('span', { class: 'meter-gate', title: 'Noise gate' });
  const el = h('span', { class: `meter ${compact ? 'compact' : ''}`, role: 'meter', 'aria-label': label, 'aria-valuemin': FLOOR, 'aria-valuemax': 0 }, fill, peak, gateMark);
  let peakVal = 0, peakAt = 0, shown = -1, gate = gateDb;
  const placeGate = () => { gateMark.style.left = `${toFrac(gate) * 100}%`; };
  placeGate();
  let ariaAt = 0;

  function update(db = hub.level()) {
    const f = toFrac(db);
    const now = performance.now();
    if (f >= peakVal || now - peakAt > 1200) { peakVal = f; peakAt = now; }
    const q = Math.round(f * 200) / 200;
    if (q !== shown) {
      shown = q;
      fill.style.transform = `scaleX(${q})`;
      el.classList.toggle('hot', db > -6);
      el.classList.toggle('open', db > gate);
    }
    peak.style.left = `${peakVal * 100}%`;
    if (now - ariaAt > 500) { ariaAt = now; el.setAttribute('aria-valuenow', Number.isFinite(db) ? Math.round(db) : FLOOR); }
  }

  return {
    el,
    update,
    setGate(db) { gate = db; placeGate(); },
    destroy() {},
  };
}

/** Self-driving meter for screens without their own frame loop. */
export function liveMeter(hub, opts) {
  const m = inputMeter(hub, opts);
  let raf = 0;
  const loop = () => { raf = requestAnimationFrame(loop); m.update(); };
  raf = requestAnimationFrame(loop);
  return { ...m, destroy() { cancelAnimationFrame(raf); } };
}
