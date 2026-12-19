// App shell: router, shared audio hub, result hand-off between Play and Results, nav bar state.

import { Router, buildHash } from './ui/router.js';
import { AudioHub } from './ui/audio-hub.js';
import { getSettings } from './store.js';
import { toast } from './ui/dom.js';
export const APP_NAME = 'Practice Room'; // working title — one place to rename it

// Screens that keep the microphone open. Leaving to any other screen releases it, so the
// browser's recording indicator is only on while the app is actually listening.
const AUDIO_SCREENS = new Set(['song', 'play', 'results', 'tuner', 'calibrate', 'settings']);

// Screens load on demand: if one module fails (say the Guitar Pro importer), only that screen shows
// an error and the rest of the app keeps working.
const lazy = (load) => async (el, ctx) => {
  let mod;
  try { mod = await load(); }
  catch (e) { throw new Error(`This screen could not be loaded (${e?.message || e}). Try reloading the page.`); }
  return mod.mount(el, ctx);
};
export const SCREENS = {
  home: lazy(() => import('./ui/home.js')),
  song: lazy(() => import('./ui/setup.js')),
  play: lazy(() => import('./ui/play.js')),
  results: lazy(() => import('./ui/results.js')),
  tuner: lazy(() => import('./ui/tuner.js')),
  calibrate: lazy(() => import('./ui/calibrate.js')),
  import: lazy(() => import('./ui/import-screen.js')),
  settings: lazy(() => import('./ui/settings.js')),
};

function readParams() {
  // ?sim=… may sit before the hash (index.html?sim=x#/play/id) or inside it (#/play/id?sim=x)
  const p = new URLSearchParams(location.search);
  const hq = location.hash.indexOf('?');
  if (hq >= 0) for (const [k, v] of new URLSearchParams(location.hash.slice(hq + 1))) if (!p.has(k)) p.set(k, v);
  return p;
}

export function boot(root = document.getElementById('app')) {
  const params = readParams();
  const sim = params.get('sim');
  let lastResult = null;
  const app = {
    name: APP_NAME,
    params,
    audio: new AudioHub({ getSettings, sim: sim || null }),
    state: { autostart: null },
    debug: { session: null },
    toast,
    router: null,
    navigate(name, id = null, opts = {}) { return app.router.go(name, id, opts); },
    setResult(r) {
      lastResult = r;
      try { sessionStorage.setItem('practiceRoom.lastResult', JSON.stringify(r)); } catch { /* ignore */ }
    },
    getResult() {
      if (lastResult) return lastResult;
      try { const raw = sessionStorage.getItem('practiceRoom.lastResult'); if (raw) lastResult = JSON.parse(raw); } catch { /* ignore */ }
      return lastResult;
    },
  };

  const nav = document.querySelector('.topbar');
  app.router = new Router({
    root,
    screens: SCREENS,
    ctx: { app },
    onRoute(route) {
      document.body.dataset.route = route.name;
      for (const a of nav?.querySelectorAll('[data-nav]') || []) {
        const on = a.dataset.nav === route.name || (a.dataset.nav === 'home' && route.name === 'song');
        if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
      }
      if (!AUDIO_SCREENS.has(route.name) && app.audio.active) app.audio.stop();
      window.scrollTo(0, 0);
      if (route.name !== 'play') root.focus({ preventScroll: true });
    },
  });

  const brand = nav?.querySelector('.brand-name');
  if (brand) brand.textContent = APP_NAME;
  document.title = APP_NAME;

  window.addEventListener('unhandledrejection', (e) => {
    console.error(e.reason);
    toast(`Something went wrong: ${e.reason?.message || e.reason}`, { kind: 'warn', ms: 5000 });
  });

  // a read-only window for automated tests (e2e pages read results from here)
  window.practiceRoom = {
    app,
    get route() { return app.router.current; },
    get session() { return app.debug.session; },
    get lastResult() { return app.getResult(); },
    go: (name, id) => app.navigate(name, id),
  };
  window.__prBooted = true;
  app.router.start();
  return app;
}

if (typeof document !== 'undefined' && document.getElementById('app') && !window.__PR_NO_BOOT) {
  boot();
}

export { buildHash };
