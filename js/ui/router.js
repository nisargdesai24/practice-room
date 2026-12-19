// Hash router: #/home, #/song/<id>, #/play/<id>, #/results, #/tuner, #/calibrate, #/import, #/settings.
// A screen is `mount(el, ctx) -> cleanup | Promise<cleanup>`; the previous screen's cleanup always
// runs before the next one mounts, so audio and animation loops never leak between screens.

export const ROUTES = ['home', 'song', 'play', 'results', 'tuner', 'calibrate', 'import', 'settings'];
const NEEDS_ID = new Set(['song', 'play']);

export function parseHash(hash) {
  let raw = String(hash || '').replace(/^#/, '');
  let query = '';
  const q = raw.indexOf('?');
  if (q >= 0) { query = raw.slice(q + 1); raw = raw.slice(0, q); }
  const parts = raw.split('/').filter(Boolean).map((p) => {
    try { return decodeURIComponent(p); } catch { return p; }
  });
  let name = parts[0] || 'home';
  let id = parts[1] ?? null;
  if (!ROUTES.includes(name)) return { name: 'home', id: null, query: new URLSearchParams(query), unknown: raw };
  if (NEEDS_ID.has(name) && !id) return { name: 'home', id: null, query: new URLSearchParams(query), unknown: raw };
  if (!NEEDS_ID.has(name)) id = null;
  return { name, id, query: new URLSearchParams(query) };
}

export function buildHash(name, id = null) {
  return id != null ? `#/${name}/${encodeURIComponent(id)}` : `#/${name}`;
}

export class Router {
  constructor({ root, screens, ctx = {}, onRoute = null, win = window }) {
    this.root = root;
    this.screens = screens;
    this.ctx = ctx;
    this.onRoute = onRoute;
    this.win = win;
    this.current = null;
    this.cleanup = null;
    this.seq = 0;
    this._onHash = () => this.render();
  }

  start() {
    this.win.addEventListener('hashchange', this._onHash);
    if (!this.win.location.hash) this.win.history.replaceState(null, '', buildHash('home'));
    return this.render();
  }

  stop() {
    this.win.removeEventListener('hashchange', this._onHash);
    this._teardown();
  }

  go(name, id = null, { replace = false } = {}) {
    const hash = name.startsWith('#') ? name : buildHash(name, id);
    if (this.win.location.hash === hash) return this.render(); // re-render same route (e.g. Retry)
    if (replace) {
      this.win.history.replaceState(null, '', hash);
      return this.render();
    }
    this.win.location.hash = hash; // hashchange triggers render
    return Promise.resolve();
  }

  _teardown() {
    const c = this.cleanup;
    this.cleanup = null;
    if (typeof c === 'function') {
      try { c(); } catch (e) { console.error('Screen cleanup failed', e); }
    }
  }

  async render() {
    const seq = ++this.seq;
    const route = parseHash(this.win.location.hash);
    if (route.unknown != null && route.unknown !== '' && route.unknown !== '/') {
      this.win.history.replaceState(null, '', buildHash('home'));
    }
    this._teardown();
    this.current = route;
    // Each mount gets a fresh view element: a superseded async mount keeps writing into its own
    // detached view instead of the live page.
    const el = document.createElement('div');
    el.className = `view view-${route.name}`;
    this.root.replaceChildren(el);
    this.root.dataset.route = route.name;
    this.onRoute?.(route);
    const mount = this.screens[route.name] || this.screens.home;
    let cleanup = null;
    try {
      cleanup = await mount(el, { ...this.ctx, route, router: this, alive: () => seq === this.seq });
    } catch (e) {
      console.error(e);
      if (seq === this.seq) {
        el.textContent = '';
        const box = document.createElement('div');
        box.className = 'screen-error';
        box.innerHTML = '<h2>Something went wrong</h2><p></p><p><a class="btn primary" href="#/home">Back to the library</a></p>';
        box.querySelector('p').textContent = e?.message || String(e);
        el.append(box);
      }
    }
    // A newer navigation happened while this screen was mounting: undo it at once.
    if (seq !== this.seq) {
      if (typeof cleanup === 'function') { try { cleanup(); } catch { /* ignore */ } }
      return;
    }
    this.cleanup = cleanup;
  }
}
