// Settings: input device, A4, latency, noise gate, scoring and highway options, reset progress.

import { h, icon, clear, toggle, toast } from './dom.js';
import { getSettings, setSettings, resetProgress, importsBackend } from '../store.js';
import { startListening } from './mic-help.js';
import { liveMeter } from './meter.js';
import { noteName } from './render-util.js';

export async function mount(el, { app, alive }) {
  const hub = app.audio;
  let s = getSettings();
  const cleanups = [];

  // ---------- input ----------
  const deviceSel = h('select', { class: 'select', 'aria-label': 'Input device', onchange: async (e) => {
    setSettings({ deviceId: e.target.value });
    if (hub.active && !hub.sim) {
      const ok = await startListening(app, { fresh: true });
      if (ok) toast('Input switched.');
    }
  } });
  const deviceHint = h('p', { class: 'hint' });
  const testHost = h('div', { class: 'test-host' });
  const detNote = h('span', { class: 'det-note big' }, '—');

  async function fillDevices() {
    let inputs = [];
    try {
      const list = navigator.mediaDevices?.enumerateDevices?.();
      // some browsers never answer while the page is in the background: don't wait forever
      const all = list ? await Promise.race([list, new Promise((res) => setTimeout(() => res([]), 2000))]) : [];
      inputs = (all || []).filter((d) => d.kind === 'audioinput');
    } catch { inputs = []; }
    if (!alive()) return;
    clear(deviceSel).append(h('option', { value: '' }, 'System default'));
    const named = inputs.filter((d) => d.deviceId && d.deviceId !== 'default');
    named.forEach((d, i) => deviceSel.append(h('option', { value: d.deviceId }, d.label || `Microphone ${i + 1}`)));
    const want = getSettings().deviceId;
    if (want && !named.some((d) => d.deviceId === want)) deviceSel.append(h('option', { value: want }, 'Saved input (not connected)'));
    deviceSel.value = want || '';
    // before the microphone is allowed, browsers list devices without names (or only a blank placeholder)
    const unlabeled = !named.length || named.every((d) => !d.label);
    deviceHint.textContent = !inputs.length
      ? 'No inputs listed yet. Press “Test input” and allow the microphone to see them.'
      : unlabeled ? 'Names appear after you allow the microphone (press “Test input”).' : 'Audio interfaces and USB mics show up here when connected.';
  }
  deviceSel.append(h('option', { value: '' }, 'System default'));
  fillDevices();
  const onDevChange = () => fillDevices();
  navigator.mediaDevices?.addEventListener?.('devicechange', onDevChange);
  cleanups.push(() => navigator.mediaDevices?.removeEventListener?.('devicechange', onDevChange));

  let meter = null, offPitch = null, lastDetAt = 0;
  async function startTest() {
    const ok = await startListening(app, {});
    if (!ok || !alive()) return;
    await fillDevices();
    if (!meter) {
      meter = liveMeter(hub, { gateDb: getSettings().gateDb });
      cleanups.push(() => meter.destroy());
      gateMeterHost.append(meter.el);
    }
    offPitch?.();
    offPitch = hub.on('pitch', (p) => {
      if (p.clarity < 0.85 || hub.level() <= getSettings().gateDb) return;
      detNote.textContent = noteName(p.midi);
      lastDetAt = performance.now();
    });
    const tick = setInterval(() => { if (performance.now() - lastDetAt > 800) detNote.textContent = '—'; }, 300);
    cleanups.push(() => clearInterval(tick), () => offPitch?.());
    clear(testHost).append(h('span', { class: 'hint' }, 'Play a note — we hear: '), detNote);
  }
  clear(testHost).append(h('button', { class: 'btn ghost', type: 'button', onclick: startTest }, icon('mic'), 'Test input'));

  // ---------- tuning reference ----------
  const a4Input = h('input', { type: 'number', class: 'num', min: 415, max: 466, step: 1, value: s.a4, inputmode: 'numeric', 'aria-label': 'A4 reference in hertz',
    onchange: (e) => setA4(e.target.value) });
  function setA4(raw) {
    // empty means the standard 440; anything outside 415..466 is refused (it was silently clamped, so a typo
    // like 4400 set 466 Hz and every note read a semitone off)
    const v = String(raw).trim() === '' ? 440 : Number(raw);
    if (!Number.isFinite(v) || v < 415 || v > 466) {
      toast('A4 must be between 415 and 466 Hz (440 is standard).', { kind: 'warn' });
      a4Input.value = getSettings().a4;
      return;
    }
    const next = setSettings({ a4: Math.round(v) });
    a4Input.value = next.a4;
    hub.configure();
  }

  // ---------- latency ----------
  const latInput = h('input', { type: 'number', class: 'num', min: 0, max: 1000, step: 1, value: s.latencyMs ?? '', placeholder: '—', inputmode: 'numeric', 'aria-label': 'Latency in milliseconds',
    onchange: (e) => {
      const raw = e.target.value;
      if (raw === '') { setSettings({ latencyMs: null }); latStatus(); return; }
      const v = Number(raw);
      if (!Number.isFinite(v) || v < 0 || v > 1000) { toast('Latency must be between 0 and 1000 ms.', { kind: 'warn' }); latInput.value = getSettings().latencyMs ?? ''; return; }
      setSettings({ latencyMs: Math.round(v), latencyMethod: 'typed' });
      latInput.value = getSettings().latencyMs; // show what is kept (12.6 is saved as 13)
      latStatus();
    } });
  const latNote = h('span', { class: 'hint' });
  const latStatus = () => {
    const cur = getSettings();
    latNote.textContent = cur.latencyMs == null ? 'Not calibrated — nothing is subtracted.'
      : { auto: 'Measured automatically.', manual: 'Measured by tapping along.', typed: 'Typed in.' }[cur.latencyMethod] || '';
  };
  latStatus();

  // ---------- noise gate ----------
  const gateOut = h('output', null, `${s.gateDb} dBFS`);
  const gateMeterHost = h('div', { class: 'gate-meter' });
  const gateInput = h('input', { type: 'range', min: -90, max: -20, step: 1, value: s.gateDb, 'aria-label': 'Noise gate',
    oninput: (e) => { const v = Number(e.target.value); gateOut.textContent = `${v} dBFS`; meter?.setGate(v); },
    onchange: (e) => { setSettings({ gateDb: Number(e.target.value) }); hub.configure(); } });

  const row = (label, control, hint) => h('div', { class: 'set-row' },
    h('div', { class: 'set-label' }, h('span', null, label), hint ? h('span', { class: 'hint' }, hint) : null),
    h('div', { class: 'set-control' }, control));

  const resetHost = h('div');
  const resetNormal = () => clear(resetHost).append(h('button', { class: 'btn danger-ghost', type: 'button', onclick: resetConfirm }, icon('trash'), 'Reset progress'));
  const resetConfirm = () => clear(resetHost).append(
    h('span', { class: 'il-confirm' }, 'Forget all stars and best scores?'),
    h('button', { class: 'btn danger small', type: 'button', onclick: () => { resetProgress(); toast('Progress reset.'); resetNormal(); } }, 'Yes, reset'),
    h('button', { class: 'btn ghost small', type: 'button', onclick: resetNormal }, 'Cancel'));
  resetNormal();

  let backend = 'indexeddb';
  try { backend = await importsBackend(); } catch { /* ignore */ }
  const storageText = { indexeddb: 'Imported songs are kept in this browser’s database.', localstorage: 'Imported songs are kept in basic browser storage (limited space).', memory: 'Site storage is blocked — settings, scores and imported songs are lost when the tab closes.' }[backend];

  const opt = (key, label, hint) => toggle(s[key], (v) => { s = setSettings({ [key]: v }); }, { label, hint });

  el.append(h('div', { class: 'page narrow settings' },
    h('h1', null, 'Settings'),
    h('section', { class: 'card set-card' },
      h('h2', null, icon('mic'), 'Input'),
      row('Input device', h('div', { class: 'stack' }, deviceSel, deviceHint)),
      row('Check it works', testHost),
      row('Noise gate', h('div', { class: 'stack' }, h('div', { class: 'row gap' }, gateInput, gateOut), gateMeterHost),
        'Sounds quieter than this are ignored. Raise it in a noisy room; lower it for a quiet instrument.')),
    h('section', { class: 'card set-card' },
      h('h2', null, icon('speed'), 'Timing & tuning'),
      row('Latency', h('div', { class: 'stack' }, h('div', { class: 'row gap' }, latInput, h('span', null, 'ms'), h('a', { class: 'btn ghost small', href: '#/calibrate' }, icon('restart'), 'Recalibrate')), latNote),
        'The delay between playing and the app hearing it. Subtracted from every note.'),
      row('A4 reference', h('div', { class: 'row gap' },
        h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Lower A4', onclick: () => setA4(getSettings().a4 - 1) }, icon('minus')),
        a4Input, h('span', null, 'Hz'),
        h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Raise A4', onclick: () => setA4(getSettings().a4 + 1) }, icon('plus'))),
        'Standard is 440 Hz. Change it only if your piano or band tunes differently.')),
    h('section', { class: 'card set-card' },
      h('h2', null, icon('check'), 'Scoring'),
      opt('octaveLenient', 'Accept any octave', 'Count the right note even if it is an octave higher or lower.'),
      opt('metronome', 'Metronome on by default', 'Each song can still switch it on or off.')),
    h('section', { class: 'card set-card' },
      h('h2', null, icon('guitar'), 'Display'),
      opt('highStringTop', 'High e string on top', 'Like printed tab. Turn off to put the low E on top.'),
      opt('leftHanded', 'Left-handed highway', 'Mirror the highway so notes travel left to right.'),
      opt('noteNames', 'Note names on piano notes')),
    h('section', { class: 'card set-card' },
      h('h2', null, icon('files'), 'Your data'),
      h('p', { class: 'hint' }, 'Settings, scores and imported songs stay in this browser on this device. Nothing is uploaded. ', storageText),
      resetHost)));

  return () => { for (const c of cleanups) { try { c(); } catch { /* ignore */ } } };
}
