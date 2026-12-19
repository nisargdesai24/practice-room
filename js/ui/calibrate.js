// Latency calibration: automatic loopback first (speaker -> mic), manual tap-along as the fallback,
// and a typed value as the last resort.

import { h, icon, clear } from './dom.js';
import { getSettings, setSettings } from '../store.js';
import { loopbackLatency, manualLatency } from '../engine/calibrate.js';
import { Transport } from '../engine/transport.js';
import { startListening } from './mic-help.js';
import { liveMeter } from './meter.js';

/** Engine results may be in seconds or ms; settings keep ms. */
export function toMs(v) {
  if (!Number.isFinite(v)) return null;
  return Math.abs(v) < 5 ? v * 1000 : v;
}

function clickSong() {
  return {
    id: 'calibration', title: 'Calibration', instrument: 'guitar', bpm: 90, timeSig: [4, 4], countInBars: 1,
    tuning: [40, 45, 50, 55, 59, 64], level: 0, tags: [], source: 'builtin', sections: [],
    notes: Array.from({ length: 12 }, (_, i) => ({ beat: i, dur: 1, midi: 52, string: 4, fret: 2, finger: null })),
    chords: [], text: [],
  };
}

/** Failure heading and advice for a calibration result, chosen by the engine's `reason`. */
export function failCopy(res, auto) {
  const total = res?.total || 8;
  const heard = Number.isFinite(res?.heard) ? res.heard : null;
  switch (res?.reason) {
    case 'no-input':
      return {
        title: 'The microphone isn’t sending any sound',
        text: 'The app got nothing at all from the mic. Open Input settings, pick the right input, press “Test input” and check the bar moves when you clap. Then try again.',
      };
    case 'not-heard':
      return {
        title: 'We couldn’t hear the clicks clearly',
        text: `${heard ? `We heard ${heard} of the ${total} clicks. ` : ''}Usually the volume is too low, headphones are plugged in, or the room is noisy. Turn it up and try again, or do it by hand.`,
      };
    case 'too-few':
      return {
        title: 'We missed most of your claps',
        text: `${heard != null ? `We heard ${heard} of the ${total}. ` : ''}Clap or strum a little louder, close to the mic, once on every click.`,
      };
    case 'inconsistent':
      return auto
        ? {
          title: 'The clicks didn’t come back at a steady delay',
          text: 'This can happen with Bluetooth speakers or a noisy room. Keep the room quiet and try again, or do it by hand.',
        }
        : {
          title: 'That didn’t give a steady reading',
          text: 'Try to hit each click as evenly as you can — a sharp clap or a muted strum works best.',
        };
    default:
      return {
        title: 'The test didn’t finish',
        text: 'Something stopped the measurement. Try again — if it keeps happening, reload the page.',
      };
  }
}

export async function mount(el, { app, alive }) {
  const hub = app.audio;
  const body = h('div', { class: 'calib-body' });
  const current = h('p', { class: 'calib-current' });
  const showCurrent = () => {
    const s = getSettings();
    clear(current).append(s.latencyMs == null
      ? h('span', { class: 'muted' }, 'Not calibrated yet on this device.')
      : h('span', null, 'Current setting: ', h('b', null, `${Math.round(s.latencyMs)} ms`), ` (${{ auto: 'measured automatically', manual: 'measured by tapping along', typed: 'typed in' }[s.latencyMethod] || 'saved'})`));
  };
  showCurrent();
  el.append(h('div', { class: 'page narrow' },
    h('a', { class: 'back-link', href: '#/settings' }, icon('back'), 'Settings'),
    h('div', { class: 'card calib' },
      h('h1', null, 'Calibrate timing'),
      h('p', { class: 'lead' }, 'Every device has a small delay between a sound and the moment the app hears it. Measuring it once makes the early/late judgement fair.'),
      current,
      body)));

  let meter = null;
  let cancelled = false;
  const cleanups = [];

  function save(ms, method) {
    const v = Math.max(0, Math.min(1000, Math.round(ms)));
    setSettings({ latencyMs: v, latencyMethod: method });
    showCurrent();
    return v;
  }

  async function ensureMic() {
    if (hub.sim) {
      clear(body).append(h('div', { class: 'notice warn' }, icon('warn'), 'Calibration needs a real microphone. Remove ?sim= from the address to calibrate.'));
      return false;
    }
    const ok = await startListening(app, { instrument: 'guitar' });
    if (!ok || !alive()) return false;
    if (!meter) { meter = liveMeter(hub, { gateDb: getSettings().gateDb }); cleanups.push(() => meter.destroy()); }
    return true;
  }

  function step1() {
    clear(body).append(
      h('ol', { class: 'big-steps' },
        h('li', null, icon('speed'), h('span', null, h('b', null, 'Turn the volume up'), ' — about three quarters.')),
        h('li', null, icon('mic'), h('span', null, h('b', null, 'Keep the mic open'), ' and unplug headphones for this step, so the mic can hear the speaker.')),
        h('li', null, icon('info'), h('span', null, h('b', null, 'Stay quiet'), ' for about 5 seconds while it plays 8 clicks.'))),
      h('div', { class: 'row gap' },
        h('button', { class: 'btn primary lg', type: 'button', onclick: runAuto }, icon('play'), 'Start automatic test'),
        h('button', { class: 'btn ghost', type: 'button', onclick: manualStep }, 'Do it by hand instead')),
      typedRow());
  }

  function typedRow() {
    const inp = h('input', { type: 'number', min: 0, max: 1000, step: 1, inputmode: 'numeric', value: getSettings().latencyMs ?? '', 'aria-label': 'Latency in milliseconds', class: 'num' });
    const msg = h('span', { class: 'hint', 'aria-live': 'polite' });
    return h('details', { class: 'typed' },
      h('summary', null, 'I know my latency — type it in'),
      h('div', { class: 'row gap' }, inp, h('span', null, 'ms'),
        h('button', { class: 'btn ghost', type: 'button', onclick: () => {
          const v = Number(inp.value);
          if (!Number.isFinite(v) || v < 0 || v > 1000 || inp.value === '') { msg.textContent = 'Enter a number from 0 to 1000.'; return; }
          save(v, 'typed'); msg.textContent = 'Saved.';
        } }, 'Save'), msg));
  }

  function running(text) {
    clear(body).append(h('div', { class: 'calib-running' },
      h('div', { class: 'spinner' }),
      h('p', { class: 'lead' }, text),
      meter ? h('div', { class: 'calib-meter' }, meter.el) : null));
  }

  function result(res, method) {
    const ms = toMs(res?.latency);
    const spread = toMs(res?.spread);
    if (res?.ok && ms != null && ms >= 0 && ms <= 1000) {
      const v = save(ms, method);
      clear(body).append(h('div', { class: 'calib-result ok' },
        icon('check', 'xl'),
        h('p', { class: 'calib-big' }, `${v} ms`),
        h('p', null, 'Saved. This delay is now subtracted from every note you play.', spread != null ? h('span', { class: 'muted' }, ` (variation ±${Math.round(spread)} ms)`) : null),
        h('div', { class: 'row gap center' },
          h('a', { class: 'btn primary', href: '#/home' }, 'Done'),
          h('button', { class: 'btn ghost', type: 'button', onclick: method === 'auto' ? runAuto : manualStep }, icon('restart'), 'Measure again'))));
      return;
    }
    const auto = method === 'auto';
    const { title, text } = failCopy(res, auto);
    const noInput = res?.reason === 'no-input';
    clear(body).append(h('div', { class: 'calib-result fail' },
      icon('warn', 'xl'),
      h('h3', null, title),
      h('p', null, text),
      noInput && meter ? h('div', { class: 'calib-meter' }, meter.el, h('p', { class: 'hint' }, 'This bar should move when you clap or play.')) : null,
      noInput ? h('a', { class: 'btn ghost', href: '#/settings' }, icon('mic'), 'Open Input settings') : null,
      h('div', { class: 'row gap center' },
        h('button', { class: 'btn primary', type: 'button', onclick: auto ? runAuto : runManual }, icon('restart'), 'Try again'),
        auto ? h('button', { class: 'btn ghost', type: 'button', onclick: manualStep }, 'Do it by hand') : h('button', { class: 'btn ghost', type: 'button', onclick: step1 }, 'Back')),
      typedRow()));
  }

  async function runAuto() {
    if (!(await ensureMic())) return;
    running('Listening for the clicks… stay quiet.');
    let res;
    try { res = await loopbackLatency(hub.ctx, hub.source, { clicks: 8 }); }
    catch (e) { console.error(e); res = { ok: false, error: e }; }
    if (!alive() || cancelled) return;
    result(res, 'auto');
  }

  function manualStep() {
    clear(body).append(
      h('p', { class: 'lead' }, 'You’ll hear a count-in and then steady clicks. Clap — or play a short muted strum — exactly on each click, about 8 times.'),
      h('p', { class: 'hint' }, 'Headphones are fine for this one. Play from the sound you hear, not from the screen.'),
      h('div', { class: 'row gap' },
        h('button', { class: 'btn primary lg', type: 'button', onclick: runManual }, icon('play'), 'Start tapping test'),
        h('button', { class: 'btn ghost', type: 'button', onclick: step1 }, 'Back')));
  }

  let manualTransport = null;
  async function runManual() {
    if (!(await ensureMic())) return;
    running('Clap or strum on every click…');
    let res;
    try {
      manualTransport = new Transport({ ctx: hub.ctx, song: clickSong(), speed: 1, countInBars: 1, metronome: true });
      res = await manualLatency(hub.ctx, hub.source, manualTransport);
    } catch (e) { console.error(e); res = { ok: false, error: e }; }
    try { manualTransport?.stop(); } catch { /* ignore */ }
    manualTransport = null;
    if (!alive() || cancelled) return;
    result(res, 'manual');
  }

  step1();
  return () => {
    cancelled = true;
    try { manualTransport?.stop(); } catch { /* ignore */ }
    for (const c of cleanups) c();
  };
}
