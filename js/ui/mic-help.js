// Microphone onboarding and the "never a dead end" screens: first-run explanation, blocked
// permission, no input, busy device, insecure page, unsupported browser, silent input.

import { h, icon, modal, browserFamily, isIOS } from './dom.js';
import { getSettings, setSettings } from '../store.js';
import { classifyMicError, preflight } from './audio-hub.js';

export function micIntroBody() {
  return h('div', { class: 'mic-intro' },
    h('div', { class: 'mic-intro-hero' }, icon('mic', 'xl')),
    h('p', { class: 'lead' }, 'This app listens to your instrument and checks every note as you play.'),
    h('ul', { class: 'ticks' },
      h('li', null, icon('check'), h('span', null, 'Your browser will ask to use the microphone — choose ', h('b', null, 'Allow'), '.')),
      h('li', null, icon('check'), h('span', null, 'Sound is analysed on this device only. Nothing is recorded or uploaded.')),
      h('li', null, icon('headphones'), h('span', null, h('b', null, 'Headphones help: '), 'the metronome then can’t leak into the mic. On speakers, keep the volume moderate.')),
      h('li', null, icon('guitar'), h('span', null, 'Put the phone or laptop near the instrument, about an arm’s length away.'))));
}

/** First-run panel. Resolves true when the player wants to continue to the permission prompt. */
export async function ensureMicIntro() {
  if (getSettings().micIntroSeen) return true;
  const ok = await modal({
    title: 'Let’s hear you play',
    body: micIntroBody(),
    cls: 'wide',
    actions: [
      { label: 'Not now', value: false, kind: 'ghost' },
      { label: 'Allow microphone', value: true, kind: 'primary', icon: 'mic' },
    ],
  });
  if (ok) setSettings({ micIntroSeen: true });
  return !!ok;
}

function steps(list) { return h('ol', { class: 'steps' }, list.map((s) => h('li', null, s))); }

function deniedHelp() {
  const fam = browserFamily();
  const ios = isIOS();
  const chrome = h('div', { class: 'help-card' }, h('h4', null, 'Chrome / Edge / Android'),
    steps([
      'Tap the icon at the left of the address bar (a lock or sliders).',
      h('span', null, 'Open ', h('b', null, 'Site settings'), ' (or Permissions) → ', h('b', null, 'Microphone'), ' → ', h('b', null, 'Allow'), '.'),
      'Reload this page.',
    ]));
  const safariMac = h('div', { class: 'help-card' }, h('h4', null, 'Safari on Mac'),
    steps([
      h('span', null, 'Menu ', h('b', null, 'Safari → Settings → Websites → Microphone'), '.'),
      h('span', null, 'Set this website to ', h('b', null, 'Allow'), ', then reload.'),
    ]));
  const safariIOS = h('div', { class: 'help-card' }, h('h4', null, 'iPhone / iPad'),
    steps([
      h('span', null, 'Tap ', h('b', null, 'aA'), ' in the address bar → ', h('b', null, 'Website Settings'), ' → ', h('b', null, 'Microphone → Allow'), '.'),
      h('span', null, 'Or in the Settings app: ', h('b', null, 'Safari → Microphone'), '.'),
      'Reload this page.',
    ]));
  const macOS = h('p', { class: 'hint' }, 'Still nothing on a Mac? System Settings → Privacy & Security → Microphone → turn your browser on.');
  const android = /Android/i.test(navigator.userAgent || '');
  const mac = !ios && /Macintosh|Mac OS X/i.test(navigator.userAgent || '');
  // this browser's steps first and in full; the others folded away (on a phone they pushed the steps out of view)
  const [mine, ...others] = ios ? [safariIOS, chrome, safariMac] : fam === 'safari' ? [safariMac, chrome, safariIOS] : [chrome, safariMac, safariIOS];
  return h('div', null,
    h('div', { class: 'help-grid' }, mine),
    mac ? macOS : null,
    h('details', { class: 'help-more' }, h('summary', null, 'Other browsers'), h('div', { class: 'help-grid' }, others), !mac && !android && !ios ? macOS : null));
}

const COPY = {
  denied: { title: 'The microphone is blocked', text: 'The browser said no to the microphone, so we can’t hear you yet. Here is how to turn it back on:', extra: deniedHelp },
  nodevice: { title: 'No microphone found', text: 'This device didn’t report any audio input. Plug in a microphone or audio interface (or check that the built-in one is enabled in your system’s sound settings), then try again.' },
  busy: { title: 'The microphone is busy', text: 'Another app may be using it — a video call, a recording app or a music program. Close it and try again.' },
  'device-gone': { title: 'Selected input not found', text: 'The input chosen in Settings isn’t connected. Pick another one in Settings, or plug it back in.' },
  'needs-gesture': { title: 'Tap to turn the sound on', text: 'The browser is waiting for a tap before it lets the app listen. Press Try again.' },
  insecure: { title: 'This page needs a secure address', text: 'Browsers only allow the microphone on secure pages. Open the app from an https:// address (or from localhost on this computer).' },
  unsupported: { title: 'This browser can’t listen', text: 'Use a recent version of Chrome, Edge or Safari. In-app browsers (inside chat or social apps) often block the microphone — open the page in the real browser.' },
  sim: { title: 'Simulated input failed', text: '' },
  failed: { title: 'The microphone didn’t start', text: 'Something went wrong while starting the microphone.' },
};

export function micErrorPanel(err, { onRetry, onSettings, compact = false } = {}) {
  const kind = classifyMicError(err);
  const c = COPY[kind] || COPY.failed;
  const detail = kind === 'sim' || kind === 'failed' ? (err?.message || '') : '';
  return h('div', { class: `mic-error ${compact ? 'compact' : ''}`, role: 'alert', 'data-kind': kind },
    h('div', { class: 'mic-error-head' }, icon(kind === 'denied' ? 'lock' : 'warn', 'lg'), h('h3', null, c.title)),
    c.text ? h('p', null, c.text) : null,
    detail ? h('p', { class: 'hint mono' }, detail) : null,
    c.extra ? c.extra() : null,
    h('div', { class: 'row gap' },
      // after changing the permission the page must reload; 'Try again' alone just gets the same refusal
      kind === 'denied' ? h('button', { class: 'btn primary', type: 'button', onclick: () => location.reload() }, icon('restart'), 'Reload page') : null,
      onRetry ? h('button', { class: `btn ${kind === 'denied' ? 'ghost' : 'primary'}`, type: 'button', onclick: onRetry }, icon('restart'), 'Try again') : null,
      onSettings && (kind === 'nodevice' || kind === 'device-gone' || kind === 'busy')
        ? h('button', { class: 'btn ghost', type: 'button', onclick: onSettings }, icon('settings'), 'Input settings') : null));
}

/**
 * The one way screens start listening: first-run intro, then the hub; errors become a modal
 * with the right advice and a retry. Resolves the hub, or null if the player backed out.
 */
export async function startListening(app, { instrument, fresh = false, quietErrors = false } = {}) {
  const hub = app.audio;
  if (!hub.sim) {
    const pf = preflight();
    if (pf) {
      if (!quietErrors) await showMicError(app, Object.assign(new Error(pf), { name: pf }), { kind: pf });
      return null;
    }
    if (!(await ensureMicIntro())) return null;
  }
  for (;;) {
    try {
      await hub.ensure({ instrument, fresh });
      await hub.resume();
      if (hub.deviceFallback) {
        hub.deviceFallback = false;
        app.toast?.('The input chosen in Settings isn’t connected — using the default microphone.', { kind: 'warn', ms: 5000 });
      }
      return hub;
    } catch (e) {
      if (e?.kind === 'cancelled') return null;
      if (quietErrors) throw e;
      const again = await showMicError(app, e);
      if (!again) return null;
    }
  }
}

async function showMicError(app, err, { kind } = {}) {
  const e = kind ? Object.assign(err, { kind }) : err;
  let choice = null;
  const body = micErrorPanel(e, {});
  const k = classifyMicError(e);
  const actions = [{ label: 'Close', value: false, kind: 'ghost' }];
  if (k === 'nodevice' || k === 'device-gone' || k === 'busy') actions.push({ label: 'Input settings', value: 'settings', kind: 'ghost' });
  if (k !== 'insecure' && k !== 'unsupported') actions.push({ label: 'Try again', value: true, kind: k === 'denied' ? 'ghost' : 'primary', icon: 'restart' });
  if (k === 'denied') actions.push({ label: 'Reload page', value: 'reload', kind: 'primary', icon: 'restart' });
  choice = await modal({ title: '', body, actions, cls: 'wide' });
  if (choice === 'reload') { location.reload(); return false; }
  if (choice === 'settings') { app.navigate('settings'); return false; }
  return choice === true;
}

/** Banner when the microphone was unplugged or switched off mid-session. */
export function lostBanner({ onRetry }) {
  return h('div', { class: 'banner warn', role: 'alert' },
    icon('mic'),
    h('div', { class: 'banner-text' }, h('b', null, 'The microphone went away.'), h('span', null, ' It was unplugged or switched off.')),
    onRetry ? h('button', { class: 'btn small primary', type: 'button', onclick: onRetry }, 'Reconnect') : null);
}

/** Banner for a dead input (shown by play/tuner after ~5 s of silence). */
export function silentBanner({ onSettings, onDismiss }) {
  return h('div', { class: 'banner warn', role: 'alert' },
    icon('mic'),
    h('div', { class: 'banner-text' },
      h('b', null, 'We can’t hear you — check the input meter.'),
      h('span', null, ' Is the right input selected and the mic unmuted?')),
    onSettings ? h('button', { class: 'btn small ghost', type: 'button', onclick: onSettings }, 'Input settings') : null,
    onDismiss ? h('button', { class: 'icon-btn small', type: 'button', 'aria-label': 'Dismiss', onclick: onDismiss }, icon('close')) : null);
}
