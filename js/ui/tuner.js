// Needle tuner on the shared analyzer: guitar string buttons or chromatic (nearest note).

import { h, icon, clear, segmented } from './dom.js';
import { getSettings } from '../store.js';
import { startListening, silentBanner, lostBanner } from './mic-help.js';
import { liveMeter } from './meter.js';
import { noteName } from './render-util.js';

const STRINGS = [
  { n: 6, midi: 40 }, { n: 5, midi: 45 }, { n: 4, midi: 50 }, { n: 3, midi: 55 }, { n: 2, midi: 59 }, { n: 1, midi: 64 },
];

function gaugeSvg() {
  const ticks = [];
  for (let c = -50; c <= 50; c += 10) {
    const a = (c * 1.2 - 90) * Math.PI / 180;
    const r1 = c === 0 ? 70 : 76, r2 = 86;
    ticks.push(`<line x1="${100 + r1 * Math.cos(a)}" y1="${100 + r1 * Math.sin(a)}" x2="${100 + r2 * Math.cos(a)}" y2="${100 + r2 * Math.sin(a)}" class="${c === 0 ? 'tick zero' : 'tick'}"/>`);
  }
  const arc = (from, to, cls) => {
    const a0 = (from * 1.2 - 90) * Math.PI / 180, a1 = (to * 1.2 - 90) * Math.PI / 180;
    return `<path class="${cls}" d="M ${100 + 92 * Math.cos(a0)} ${100 + 92 * Math.sin(a0)} A 92 92 0 0 1 ${100 + 92 * Math.cos(a1)} ${100 + 92 * Math.sin(a1)}"/>`;
  };
  return `<svg viewBox="0 0 200 118" class="gauge-svg" aria-hidden="true">
    ${arc(-50, -5, 'band')}${arc(-5, 5, 'band ok')}${arc(5, 50, 'band')}
    ${ticks.join('')}
    <text x="22" y="114" class="glabel">♭</text><text x="172" y="114" class="glabel">♯</text>
    <g class="needle"><line x1="100" y1="100" x2="100" y2="22"/><circle cx="100" cy="100" r="7"/></g>
  </svg>`;
}

export async function mount(el, { app, alive }) {
  const settings = getSettings();
  const hub = app.audio;
  let mode = 'guitar';
  let target = null; // string midi or null = auto
  const noteEl = h('span', { class: 'tn-note idle' }, '—');
  const octEl = h('span', { class: 'tn-oct' }, '');
  const hzEl = h('span', { class: 'tn-hz' }, '');
  const centsEl = h('span', { class: 'tn-cents' }, '');
  const adviceEl = h('p', { class: 'tn-advice' }, 'Play one string at a time and let it ring.');
  const gauge = h('div', { class: 'gauge', html: gaugeSvg() });
  const needle = gauge.querySelector('.needle');
  const banners = h('div', { class: 'banners static' });
  const meterHost = h('div', { class: 'tn-meter' });
  const stringRow = h('div', { class: 'string-row', role: 'radiogroup', 'aria-label': 'String to tune' });
  const startHost = h('div', { class: 'tn-start' });

  const autoBtn = h('button', { type: 'button', role: 'radio', class: 'string-btn auto', 'aria-checked': 'true', onclick: () => pick(null, autoBtn) }, 'Auto');
  stringRow.append(autoBtn, ...STRINGS.map((s) => {
    const b = h('button', { type: 'button', role: 'radio', class: 'string-btn', 'aria-checked': 'false', 'data-s': s.n, onclick: () => pick(s.midi, b) },
      h('span', { class: 'sb-note' }, noteName(s.midi, { octave: false })), h('span', { class: 'sb-n' }, String(s.n)));
    return b;
  }));
  function pick(midi, btn) {
    target = midi;
    for (const b of stringRow.children) b.setAttribute('aria-checked', String(b === btn));
  }

  const modeSeg = segmented([{ value: 'guitar', label: 'Guitar', icon: 'guitar' }, { value: 'chromatic', label: 'Chromatic', icon: 'music' }], mode, (v) => {
    mode = v; stringRow.hidden = v !== 'guitar'; if (v !== 'guitar') target = null;
  }, { label: 'Tuner mode' });

  const card = h('div', { class: 'tuner card' },
    h('div', { class: 'tuner-head' }, h('h1', null, 'Tuner'), modeSeg),
    gauge,
    h('div', { class: 'tn-readout' }, h('div', { class: 'tn-name' }, noteEl, octEl), h('div', { class: 'tn-sub' }, centsEl, hzEl)),
    adviceEl,
    stringRow,
    h('div', { class: 'tn-foot' }, meterHost, h('span', { class: 'hint' }, `A4 = ${settings.a4} Hz · `, h('a', { href: '#/settings' }, 'change'))),
    startHost);
  el.append(h('div', { class: 'page narrow' }, banners, card));

  let meter = null;
  let offPitch = null;
  let raf = 0;
  const recent = [];
  let shownCents = 0;
  let inTuneSince = 0;
  let lastSeen = 0;

  function onPitch(p) {
    if (!(p.clarity >= 0.85) || !Number.isFinite(p.hz) || p.hz <= 0) return;
    recent.push({ hz: p.hz, at: performance.now() });
    while (recent.length > 7) recent.shift();
  }

  function loop() {
    raf = requestAnimationFrame(loop);
    const now = performance.now();
    while (recent.length && now - recent[0].at > 350) recent.shift();
    const a4 = getSettings().a4;
    if (recent.length >= 2) {
      const hz = recent.map((r) => r.hz).sort((a, b) => a - b)[recent.length >> 1];
      const midiF = 69 + 12 * Math.log2(hz / a4);
      let ref = target;
      if (ref == null) {
        ref = Math.round(midiF);
        if (mode === 'guitar') ref = STRINGS.reduce((b, s) => (Math.abs(s.midi - midiF) < Math.abs(b - midiF) ? s.midi : b), STRINGS[0].midi);
      }
      const cents = 1200 * Math.log2(hz / (a4 * Math.pow(2, (ref - 69) / 12)));
      lastSeen = now;
      const nm = noteName(ref);
      noteEl.textContent = nm.replace(/-?\d+$/, '');
      noteEl.classList.remove('idle');
      octEl.textContent = nm.match(/-?\d+$/)?.[0] || '';
      hzEl.textContent = `${hz.toFixed(1)} Hz`;
      const c = Math.round(cents);
      centsEl.textContent = Math.abs(cents) > 99 ? (cents > 0 ? 'way sharp' : 'way flat') : `${c > 0 ? '+' : ''}${c} cents`;
      const ok = Math.abs(cents) <= 5;
      if (ok && !inTuneSince) inTuneSince = now;
      if (!ok) inTuneSince = 0;
      card.classList.toggle('in-tune', ok && now - inTuneSince > 400);
      card.classList.toggle('near', !ok && Math.abs(cents) <= 15);
      adviceEl.textContent = ok ? (now - inTuneSince > 400 ? 'In tune!' : 'Almost…')
        : Math.abs(cents) > 99 ? `That sounds closer to ${noteName(Math.round(midiF))}. ${target != null ? 'Check you are on the right string.' : ''}`
          : cents < 0 ? 'Too low — tune up (tighten).' : 'Too high — tune down (loosen).';
      const goal = Math.max(-50, Math.min(50, cents));
      shownCents += (goal - shownCents) * 0.25;
    } else if (now - lastSeen > 1200) {
      card.classList.remove('in-tune', 'near');
      shownCents += (0 - shownCents) * 0.1;
      if (lastSeen) { noteEl.textContent = '—'; noteEl.classList.add('idle'); octEl.textContent = ''; centsEl.textContent = ''; hzEl.textContent = ''; adviceEl.textContent = 'Play one string at a time and let it ring.'; lastSeen = 0; }
    }
    needle.setAttribute('transform', `rotate(${(shownCents * 1.2).toFixed(2)} 100 100)`);
    // one banner at a time: the mic went away > the audio is asleep (needs a tap) > nothing heard
    if (hub.active && !hub.sim) {
      const asleep = hub.ctx && hub.ctx.state !== 'running' && hub.ctx.state !== 'closed';
      if (asleep) showBanner('asleep');
      else if (hub.silentFor() > 5) showBanner('silent');
      else if (bannerKind && bannerKind !== 'lost' && hub.silentFor() < 1) showBanner(null);
    }
  }

  let bannerKind = null;
  function showBanner(kind) {
    if (kind === bannerKind) return;
    bannerKind = kind;
    clear(banners);
    let b = null;
    if (kind === 'lost') b = lostBanner({ onRetry: () => { showBanner(null); go(true); } });
    else if (kind === 'silent') b = silentBanner({ onSettings: () => app.navigate('settings') });
    else if (kind === 'asleep') {
      b = h('div', { class: 'banner warn', role: 'alert' }, icon('mic'),
        h('div', { class: 'banner-text' }, h('b', null, 'Listening paused.'), h('span', null, ' Your browser stopped the sound while you were away.')),
        h('button', { class: 'btn small primary', type: 'button', onclick: async () => { await hub.resume(); if (hub.running) showBanner(null); } }, 'Tap to continue listening'));
    }
    if (!b) return;
    banners.append(b);
    // keep it in view: inserting it above the tuner made the page scroll it away under the header
    try { b.scrollIntoView({ block: 'nearest' }); } catch { /* old browser */ }
  }

  // the microphone was unplugged or switched off: say so, and offer to listen again
  const offState = hub.on('state', (e) => {
    if (!e?.lost || !alive()) return;
    showBanner('lost');
    clear(startHost).append(h('button', { class: 'btn primary lg', type: 'button', onclick: () => { showBanner(null); go(true); } }, icon('mic'), 'Start listening'));
  });

  async function go(fromTap) {
    if (!hub.running) {
      if (!fromTap && !hub.sim) {
        clear(startHost).append(h('button', { class: 'btn primary lg', type: 'button', onclick: () => go(true) }, icon('mic'), 'Start listening'));
        return;
      }
      const ok = await startListening(app, { instrument: 'guitar' });
      if (!ok || !alive()) return;
    }
    clear(startHost);
    hub.configure({ instrument: 'guitar' });
    offPitch?.();
    offPitch = hub.on('pitch', onPitch);
    if (!meter) { meter = liveMeter(hub, { gateDb: settings.gateDb }); meterHost.append(meter.el); }
  }

  raf = requestAnimationFrame(loop);
  await go(false);

  return () => {
    cancelAnimationFrame(raf);
    offState();
    offPitch?.();
    meter?.destroy();
  };
}
