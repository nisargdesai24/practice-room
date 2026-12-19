// Small DOM toolkit shared by every screen: element builder, icons, formatting,
// toasts and modals. No framework on purpose: screens rebuild their own subtree.

export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  let value, checked;
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k === 'html') el.innerHTML = v;
      else if (k === 'value') value = v;
      else if (k === 'checked') checked = v;
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  append(el, kids);
  // set after children so a <select> already has its options
  if (value !== undefined) el.value = value;
  if (checked !== undefined) el.checked = !!checked;
  return el;
}

export function append(el, kids) {
  for (const k of kids.flat(Infinity)) {
    if (k == null || k === false || k === true) continue;
    el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  }
  return el;
}

export function clear(el) { while (el.firstChild) el.firstChild.remove(); return el; }

export const reducedMotion = () => {
  try { return matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; }
};

// ---------- icons (24x24, stroke = currentColor) ----------
const P = {
  play: '<path d="M7.5 4.8v14.4L19.5 12z" fill="currentColor" stroke="none"/>',
  pause: '<rect x="6" y="4.5" width="4.2" height="15" rx="1.2" fill="currentColor" stroke="none"/><rect x="13.8" y="4.5" width="4.2" height="15" rx="1.2" fill="currentColor" stroke="none"/>',
  restart: '<path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1"/><path d="M3.5 3.8v5h5"/>',
  back: '<path d="M15 18.5L8.5 12 15 5.5"/>',
  next: '<path d="M9 5.5l6.5 6.5L9 18.5"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  settings: '<path d="M4 6.5h9M17 6.5h3M4 12h3M11 12h9M4 17.5h11M19 17.5h1"/><circle cx="15" cy="6.5" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="17.5" r="2"/>',
  tuner: '<path d="M8.5 3v6.5a3.5 3.5 0 0 0 7 0V3"/><path d="M12 13v8"/>',
  import: '<path d="M12 15V4M7.5 8.5L12 4l4.5 4.5"/><path d="M4 14.5v4.2A1.3 1.3 0 0 0 5.3 20h13.4a1.3 1.3 0 0 0 1.3-1.3v-4.2"/>',
  home: '<path d="M3.5 11L12 4l8.5 7"/><path d="M6 9.5V20h12V9.5"/>',
  metronome: '<path d="M9.2 3.5h5.6l4 17H5.2z"/><path d="M12 15.5l5.5-8"/>',
  mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/>',
  headphones: '<path d="M4 18v-5.5a8 8 0 0 1 16 0V18"/><rect x="3" y="13.5" width="4.5" height="7" rx="1.6"/><rect x="16.5" y="13.5" width="4.5" height="7" rx="1.6"/>',
  star: '<path d="M12 2.6l2.9 6 6.5.8-4.8 4.5 1.2 6.5L12 17.3l-5.8 3.1 1.2-6.5-4.8-4.5 6.5-.8z" fill="currentColor" stroke="none"/>',
  flame: '<path d="M12 2.8c.8 3.6 5.3 5.6 5.3 10.4a5.3 5.3 0 0 1-10.6 0c0-2.6 1.4-4.2 2.6-5.3.3 1.7 1.2 2.8 2.3 3.2.3-3.1-1.1-5.6.4-8.3z" fill="currentColor" stroke="none"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7"/>',
  warn: '<path d="M12 3.5l9.5 17h-19z"/><path d="M12 10v4.5M12 17.6v.01"/>',
  speed: '<path d="M4.5 17.5a8 8 0 1 1 15 0"/><path d="M12 14.5l3.8-4.3"/>',
  loop: '<path d="M17 2.5l3 3-3 3"/><path d="M4 11.5v-2a4 4 0 0 1 4-4h12"/><path d="M7 21.5l-3-3 3-3"/><path d="M20 12.5v2a4 4 0 0 1-4 4H4"/>',
  rotate: '<rect x="3" y="7.5" width="18" height="10" rx="2"/><path d="M7 3.5h4.5M9.5 1.5l2 2-2 2"/>',
  fullscreen: '<path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/>',
  guitar: '<path d="M19.5 3l1.5 1.5-5.2 5.2"/><path d="M14.2 8.3a4 4 0 0 0-5.7.7l-.4.5a2.6 2.6 0 0 1-1.6 1A4 4 0 0 0 4 13.9a5 5 0 0 0 6.1 6.1 4 4 0 0 0 3.4-2.5 2.6 2.6 0 0 1 1-1.6l.5-.4a4 4 0 0 0 .7-5.7z"/><circle cx="10.8" cy="13.2" r="1.4"/>',
  piano: '<rect x="3" y="4.5" width="18" height="15" rx="2"/><path d="M8.3 19.5v-5M12 19.5v-5M15.7 19.5v-5"/><path d="M7 4.5v10h2.6v-10M14.4 4.5v10H17v-10" fill="currentColor"/>',
  files: '<path d="M3.5 7.2A2 2 0 0 1 5.5 5.2h4l2 2h7a2 2 0 0 1 2 2v8.6a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>',
  wait: '<path d="M6.5 3.5h11M6.5 20.5h11M8 3.5c0 4.5 8 4.5 8 8.5s-8 4-8 8.5M16 3.5c0 4.5-8 4.5-8 8.5s8 4 8 8.5"/>',
  music: '<path d="M9 18V5.5l11-2V16"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="17.5" cy="16" r="2.5"/>',
  lock: '<rect x="4.5" y="10.5" width="15" height="10" rx="2"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5.5M12 7.8v.01"/>',
};

export function icon(name, cls = '') {
  const s = document.createElement('span');
  s.className = `ico ${cls}`.trim();
  s.setAttribute('aria-hidden', 'true');
  s.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${P[name] || ''}</svg>`;
  return s;
}

// ---------- formatting ----------
export function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const s = Math.round(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
export function fmtInt(n) {
  try { return Math.round(n).toLocaleString('en-IN'); } catch { return String(Math.round(n)); }
}
/** accuracy may come as 0..1 or 0..100 depending on the producer; show a whole percent.
 *  Rounded down, so the number shown always agrees with the stars (89.7 % shows 89, not 90 = 3 stars). */
export function pct(acc) {
  if (!Number.isFinite(acc)) return 0;
  const v = acc > 1.0001 ? acc : acc * 100;
  return Math.max(0, Math.min(100, Math.floor(v + 1e-6)));
}
export function frac(acc) {
  if (!Number.isFinite(acc)) return 0;
  return Math.max(0, Math.min(1, acc > 1.0001 ? acc / 100 : acc));
}

export function starsEl(n, { max = 3, size = '', animate = false, label = true } = {}) {
  const wrap = h('span', { class: `stars ${size} ${animate ? 'animate' : ''}`.trim(), role: label ? 'img' : null, 'aria-label': label ? `${n} of ${max} stars` : null });
  for (let i = 0; i < max; i++) {
    const s = icon('star', i < n ? 'on' : 'off');
    s.style.setProperty('--i', i);
    wrap.append(s);
  }
  return wrap;
}

// ---------- toast ----------
let toastHost = null;
export function toast(msg, { kind = 'info', ms = 3200 } = {}) {
  if (!toastHost || !toastHost.isConnected) {
    toastHost = h('div', { class: 'toasts', role: 'status', 'aria-live': 'polite' });
    document.body.append(toastHost);
  }
  const t = h('div', { class: `toast ${kind}` }, msg);
  toastHost.append(t);
  setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 300); }, ms);
  return t;
}

// ---------- modal ----------
/**
 * Open a modal dialog. `actions` = [{ label, value, kind: 'primary'|'ghost'|'danger' }].
 * Resolves with the chosen action's value, or null when dismissed (Esc / backdrop / close).
 * Actions with `onClick` that return false keep the dialog open.
 */
export function modal({ title, body, actions = [{ label: 'OK', value: true, kind: 'primary' }], dismissible = true, cls = '' }) {
  return new Promise((resolve) => {
    const prevFocus = document.activeElement;
    const close = (v) => {
      document.removeEventListener('keydown', onKey, true);
      back.classList.add('out');
      setTimeout(() => back.remove(), 180);
      try { prevFocus?.focus?.(); } catch { /* ignore */ }
      resolve(v);
    };
    const onKey = (e) => {
      if (e.key === 'Escape' && dismissible) { e.stopPropagation(); close(null); }
    };
    const btns = actions.map((a) => h('button', {
      class: `btn ${a.kind || 'ghost'}`,
      type: 'button',
      onclick: async () => {
        if (a.onClick) { const keep = await a.onClick(); if (keep === false) return; }
        close(a.value);
      },
    }, a.icon ? icon(a.icon) : null, a.label));
    const dlg = h('div', { class: `dialog ${cls}`.trim(), role: 'dialog', 'aria-modal': 'true', 'aria-label': title || 'Dialog' },
      dismissible ? h('button', { class: 'icon-btn dialog-x', type: 'button', 'aria-label': 'Close', onclick: () => close(null) }, icon('close')) : null,
      title ? h('h2', { class: 'dialog-title' }, title) : null,
      h('div', { class: 'dialog-body' }, body),
      btns.length ? h('div', { class: 'dialog-actions' }, btns) : null);
    const back = h('div', { class: 'backdrop', onclick: (e) => { if (e.target === back && dismissible) close(null); } }, dlg);
    document.body.append(back);
    document.addEventListener('keydown', onKey, true);
    // preventScroll: focusing the bottom button must not scroll a tall dialog past its title
    (btns.find((b) => b.classList.contains('primary')) || btns[0] || dlg).focus?.({ preventScroll: true });
  });
}

/** Segmented control: options = [{value, label, icon?}] */
export function segmented(options, value, onChange, { name = 'seg', label = '' } = {}) {
  const wrap = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': label || name });
  const btns = options.map((o) => {
    const b = h('button', {
      type: 'button', role: 'radio', class: 'seg-btn',
      'aria-checked': String(o.value === value),
      onclick: () => {
        for (const x of btns) x.setAttribute('aria-checked', String(x === b));
        onChange(o.value);
      },
    }, o.icon ? icon(o.icon) : null, h('span', null, o.label));
    return b;
  });
  wrap.append(...btns);
  return wrap;
}

/** Toggle switch bound to a boolean */
export function toggle(checked, onChange, { label, hint, id } = {}) {
  const inputId = id || `t${Math.random().toString(36).slice(2, 8)}`;
  const input = h('input', { type: 'checkbox', id: inputId, role: 'switch', checked, onchange: (e) => onChange(e.target.checked) });
  return h('label', { class: 'switch-row', for: inputId },
    h('span', { class: 'switch-text' }, h('span', { class: 'switch-label' }, label), hint ? h('span', { class: 'hint' }, hint) : null),
    h('span', { class: 'switch' }, input, h('span', { class: 'switch-ui', 'aria-hidden': 'true' })));
}

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function isIOS() {
  const ua = navigator.userAgent || '';
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}
export function browserFamily() {
  const ua = navigator.userAgent || '';
  if (/Edg\//.test(ua)) return 'edge';
  if (/Firefox\//.test(ua)) return 'firefox';
  if (/Chrome\/|CriOS\/|Chromium\//.test(ua)) return 'chrome';
  if (/Safari\//.test(ua)) return 'safari';
  return 'other';
}
