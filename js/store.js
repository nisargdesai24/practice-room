// Settings and progress live in localStorage; imported songs live in IndexedDB.
// Every storage call is wrapped: private windows, blocked site data or a full
// quota must never break the app, they only make it forget things sooner.

let NS = 'practiceRoom';
let DB_NAME = 'practice-room';
const DB_STORE = 'songs';
let forcedBackend = null; // tests can force 'memory' | 'localstorage'

export const DEFAULT_SETTINGS = Object.freeze({
  deviceId: '',
  a4: 440,
  latencyMs: null,        // null = never calibrated
  latencyMethod: null,    // 'auto' | 'manual' | 'typed'
  gateDb: -55,
  octaveLenient: false,
  leftHanded: false,
  highStringTop: true,    // string 1 (high e) on the top lane, like tab
  noteNames: true,        // note names on the piano roll
  metronome: true,
  micIntroSeen: false,
  libraryTab: 'guitar',
});

const memory = new Map(); // last-resort storage when localStorage throws

function key(name) { return `${NS}.${name}.v1`; }

function readJSON(name, fallback) {
  const k = key(name);
  try {
    const raw = localStorage.getItem(k);
    if (raw != null) return JSON.parse(raw);
  } catch { /* fall through to memory */ }
  return memory.has(k) ? structuredCloneSafe(memory.get(k)) : fallback;
}

function writeJSON(name, value) {
  const k = key(name);
  memory.set(k, structuredCloneSafe(value));
  try { localStorage.setItem(k, JSON.stringify(value)); return true; } catch { return false; }
}

function removeKey(name) {
  const k = key(name);
  memory.delete(k);
  try { localStorage.removeItem(k); } catch { /* ignore */ }
}

function structuredCloneSafe(v) {
  return v == null ? v : JSON.parse(JSON.stringify(v));
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d);

function sanitizeSettings(s) {
  const d = DEFAULT_SETTINGS;
  const out = { ...d };
  if (!s || typeof s !== 'object') return out;
  out.deviceId = typeof s.deviceId === 'string' ? s.deviceId : d.deviceId;
  out.a4 = clamp(num(s.a4, d.a4), 415, 466);
  out.latencyMs = s.latencyMs == null ? null : clamp(num(s.latencyMs, 0), 0, 1000);
  out.latencyMethod = ['auto', 'manual', 'typed'].includes(s.latencyMethod) ? s.latencyMethod : null;
  if (out.latencyMs == null) out.latencyMethod = null;
  out.gateDb = clamp(num(s.gateDb, d.gateDb), -90, -20);
  for (const b of ['octaveLenient', 'leftHanded', 'highStringTop', 'noteNames', 'metronome', 'micIntroSeen']) {
    out[b] = typeof s[b] === 'boolean' ? s[b] : d[b];
  }
  out.libraryTab = ['guitar', 'piano', 'files'].includes(s.libraryTab) ? s.libraryTab : d.libraryTab;
  return out;
}

let settingsCache = null;
const settingsListeners = new Set();

export function getSettings() {
  if (!settingsCache) settingsCache = sanitizeSettings(readJSON('settings', {}));
  return { ...settingsCache };
}

export function setSettings(patch) {
  const next = sanitizeSettings({ ...getSettings(), ...patch });
  settingsCache = next;
  writeJSON('settings', next);
  for (const cb of settingsListeners) { try { cb({ ...next }); } catch (e) { console.error(e); } }
  return { ...next };
}

export function onSettingsChange(cb) {
  settingsListeners.add(cb);
  return () => settingsListeners.delete(cb);
}

// ---------- progress ----------
// progress[songId] = { best, practice, plays, lastAt, setup }
//   best:     best full-song run in Play mode at >= 100 % speed  { accuracy 0..1, stars, speed, at }
//   practice: best run that did not qualify (slower, wait mode, or a loop) { accuracy, speed, mode, at }
// Stars on the library only come from `best`, so slowing a song down is
// encouraged for practice but does not hand out full marks.

function readProgress() {
  const p = readJSON('progress', {});
  return p && typeof p === 'object' && !Array.isArray(p) ? p : {};
}

export function allProgress() { return readProgress(); }

export function getProgress(songId) {
  const p = readProgress()[songId];
  return {
    best: p?.best ?? null,
    practice: p?.practice ?? null,
    plays: p?.plays ?? 0,
    lastAt: p?.lastAt ?? null,
    setup: p?.setup ?? null,
  };
}

export const DEFAULT_SETUP = Object.freeze({ speed: 1, mode: 'play', loop: null, metronome: null, beginnerAssist: true });

export function getSetup(songId) {
  const s = readProgress()[songId]?.setup || {};
  return {
    speed: clamp(num(s.speed, 1), 0.25, 1.5),
    mode: s.mode === 'wait' ? 'wait' : 'play',
    beginnerAssist: s.beginnerAssist !== false,
    loop: s.loop && Number.isFinite(s.loop.startBeat) && Number.isFinite(s.loop.endBeat) && s.loop.endBeat > s.loop.startBeat
      ? { startBeat: s.loop.startBeat, endBeat: s.loop.endBeat, name: String(s.loop.name ?? '') }
      : null,
    metronome: typeof s.metronome === 'boolean' ? s.metronome : getSettings().metronome,
  };
}

export function saveSetup(songId, setup) {
  const all = readProgress();
  const cur = all[songId] || {};
  all[songId] = { ...cur, setup: { ...(cur.setup || {}), ...setup } };
  writeJSON('progress', all);
  return getSetup(songId);
}

/**
 * Save one finished run. Only a whole-song Play-mode run at >= 100 % speed can set `best` (the
 * stars on the library); anything else can set `practice`.
 * Returns { counted, newBest, newPracticeBest, previous, entry }.
 */
export function recordRun(songId, { accuracy, stars, speed = 1, mode = 'play', looped = false }) {
  const acc = clamp(num(accuracy, 0), 0, 1);
  const st = clamp(Math.round(num(stars, 0)), 0, 3);
  const all = readProgress();
  const cur = all[songId] || {};
  const at = Date.now();
  const counted = !looped && mode === 'play' && speed >= 0.999;
  let newBest = false, newPracticeBest = false;
  const entry = { ...cur, plays: (cur.plays || 0) + 1, lastAt: at };
  if (counted) {
    if (!cur.best || acc > cur.best.accuracy) {
      newBest = true;
      entry.best = { accuracy: acc, stars: st, speed, at };
    }
  } else if (!cur.practice || acc > cur.practice.accuracy || (acc === cur.practice.accuracy && speed > cur.practice.speed)) {
    newPracticeBest = true;
    entry.practice = { accuracy: acc, speed, mode, looped: !!looped, at };
  }
  all[songId] = entry;
  writeJSON('progress', all);
  writeJSON('last', { songId, at });
  return { counted, newBest, newPracticeBest, previous: { best: cur.best ?? null, practice: cur.practice ?? null }, entry: getProgress(songId) };
}

export function lastPlayed() {
  const l = readJSON('last', null);
  return l && typeof l.songId === 'string' ? l.songId : null;
}

export function resetProgress() {
  // Keeps each song's setup (speed, mode) — only scores are forgotten.
  const all = readProgress();
  const kept = {};
  for (const [id, p] of Object.entries(all)) if (p?.setup) kept[id] = { setup: p.setup };
  writeJSON('progress', kept);
  removeKey('last');
}

// ---------- imported songs ----------

let dbPromise = null;
let backend = null; // resolved on first use

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    let req;
    try {
      if (typeof indexedDB === 'undefined' || !indexedDB) throw new Error('IndexedDB not available');
      req = indexedDB.open(DB_NAME, 1);
    } catch (e) { reject(e); return; }
    const timer = setTimeout(() => reject(new Error('IndexedDB did not open in time')), 4000);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(DB_STORE)) db.createObjectStore(DB_STORE, { keyPath: 'id' });
    };
    req.onsuccess = () => { clearTimeout(timer); resolve(req.result); };
    req.onerror = () => { clearTimeout(timer); reject(req.error || new Error('IndexedDB error')); };
    req.onblocked = () => { clearTimeout(timer); reject(new Error('IndexedDB blocked by another tab')); };
  });
  return dbPromise;
}

async function resolveBackend() {
  if (backend) return backend;
  if (forcedBackend) { backend = forcedBackend; return backend; }
  try { await openDB(); backend = 'indexeddb'; }
  catch {
    dbPromise = null;
    let lsOk = false;
    try { const t = key('probe'); localStorage.setItem(t, '1'); localStorage.removeItem(t); lsOk = true; } catch { /* no */ }
    backend = lsOk ? 'localstorage' : 'memory';
  }
  return backend;
}

/** Where imported songs are kept: 'indexeddb' | 'localstorage' | 'memory' (lost when the tab closes). */
export async function importsBackend() { return resolveBackend(); }

function idbTx(mode, fn) {
  return openDB().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, mode);
    const st = tx.objectStore(DB_STORE);
    let result;
    const r = fn(st);
    if (r) r.onsuccess = () => { result = r.result; };
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted (storage full?)'));
  }));
}

function lsImports() {
  const v = readJSON('imports', []);
  return Array.isArray(v) ? v : [];
}

// Songs saved while IndexedDB was unavailable (the open timed out, a private window) sit in
// localStorage. They are always read alongside the database so they never vanish later.
async function rawList() {
  const b = await resolveBackend();
  if (b !== 'indexeddb') return lsImports();
  const list = (await idbTx('readonly', (st) => st.getAll())) || [];
  const have = new Set(list.map((s) => s.id));
  return [...list, ...lsImports().filter((s) => !have.has(s.id))];
}

export async function listImports() {
  const list = await rawList();
  return list.slice().sort((a, b) => (b.importedAt || 0) - (a.importedAt || 0));
}

export async function getImport(id) {
  const b = await resolveBackend();
  if (b === 'indexeddb') {
    const rec = await idbTx('readonly', (st) => st.get(id));
    if (rec) return rec;
  }
  return lsImports().find((s) => s.id === id) || null;
}

function slug(s) {
  return String(s || 'song').toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '')
    .trim().replace(/[\s_]+/g, '-').replace(/-+/g, '-').slice(0, 40) || 'song';
}

/**
 * Save an imported song. Ids are made unique among imports and against `reservedIds`
 * (the built-in course ids), and always start with "my-" so they never clash later.
 * Pass { replace: true } to overwrite a song with the same id (used for edits).
 */
export async function saveImport(song, { reservedIds = [], replace = false } = {}) {
  if (!song || typeof song !== 'object') throw new Error('Nothing to save');
  const existing = await rawList();
  const taken = new Set([...existing.map((s) => s.id), ...reservedIds]);
  let id = song.id;
  if (!replace || !id) {
    const base = 'my-' + slug(String(song.id || song.title).replace(/^my-/, ''));
    id = base; let n = 2;
    while (taken.has(id)) id = `${base}-${n++}`;
  }
  const rec = { ...song, id, source: 'import', importedAt: song.importedAt || Date.now() };
  const b = await resolveBackend();
  if (b === 'indexeddb') {
    await idbTx('readwrite', (st) => st.put(rec));
    const ls = lsImports();
    if (ls.some((s) => s.id === id)) writeJSON('imports', ls.filter((s) => s.id !== id)); // moved into the db
  } else {
    const list = lsImports().filter((s) => s.id !== id);
    list.push(rec);
    if (!writeJSON('imports', list) && b === 'localstorage') {
      throw new Error('Browser storage is full — delete an imported song and try again.');
    }
  }
  return rec;
}

export async function deleteImport(id) {
  const b = await resolveBackend();
  if (b === 'indexeddb') await idbTx('readwrite', (st) => st.delete(id));
  const ls = lsImports();
  if (ls.some((s) => s.id === id)) writeJSON('imports', ls.filter((s) => s.id !== id));
  const all = readProgress();
  if (all[id]) { delete all[id]; writeJSON('progress', all); }
  if (lastPlayed() === id) removeKey('last');
}

// ---------- course packs ----------
// A pack's lessons are ordinary imported songs that carry pack: { id, title, group, groupIndex, index }
// (js/import/pack.js). Their ids are stable ("my-<pack>-<lesson>"), so a newer copy of the same pack
// updates the lessons in place and every student's stars stay.

const inPack = (s, packId) => !!s && !!s.pack && s.pack.id === packId;

function dropProgress(ids) {
  if (!ids.size) return;
  const all = readProgress();
  let changed = false;
  for (const id of ids) if (all[id]) { delete all[id]; changed = true; }
  if (changed) writeJSON('progress', all);
  const last = lastPlayed();
  if (last && ids.has(last)) removeKey('last');
}

/**
 * Save every lesson of a course pack. Importing the same pack again replaces it: lessons with the same id
 * are updated (their progress kept), lessons the new copy no longer has are removed with their progress.
 * An imported song from elsewhere that happens to use a lesson's id is kept; the lesson gets "-2".
 * Resolves { saved, removed, songs } (songs = the records as saved, in pack order).
 */
export async function savePack(packId, songs) {
  if (!packId || !Array.isArray(songs) || !songs.length) throw new Error('Nothing to save');
  const existing = await rawList();
  const old = existing.filter((s) => inPack(s, packId));
  const foreign = new Set(existing.filter((s) => !inPack(s, packId)).map((s) => s.id));
  const now = Date.now();
  const used = new Set();
  const recs = songs.map((song, i) => {
    let id = song.id;
    for (let n = 2; foreign.has(id) || used.has(id); n++) id = `${String(song.id).slice(0, 95)}-${n}`;
    used.add(id);
    // importedAt counts up through the pack, so lessons sort in the teacher's order.
    return { ...song, id, source: 'import', pack: { ...song.pack, id: packId }, importedAt: now + i };
  });
  const stale = new Set(old.map((s) => s.id).filter((id) => !used.has(id)));
  const b = await resolveBackend();
  if (b === 'indexeddb') {
    await idbTx('readwrite', (st) => {
      for (const rec of recs) st.put(rec);
      for (const id of stale) st.delete(id);
    });
    const ls = lsImports();
    if (ls.some((s) => used.has(s.id) || stale.has(s.id))) writeJSON('imports', ls.filter((s) => !used.has(s.id) && !stale.has(s.id)));
  } else {
    const list = lsImports().filter((s) => !used.has(s.id) && !stale.has(s.id) && !inPack(s, packId));
    list.push(...recs);
    if (!writeJSON('imports', list) && b === 'localstorage') {
      throw new Error('Browser storage is full: delete some imported songs and try again.');
    }
  }
  dropProgress(stale);
  return { saved: recs.length, removed: stale.size, songs: recs };
}

/** Remove every lesson of a course pack, and their progress. Resolves how many lessons were removed. */
export async function deletePack(packId) {
  const ids = new Set((await rawList()).filter((s) => inPack(s, packId)).map((s) => s.id));
  if (!ids.size) return 0;
  const b = await resolveBackend();
  if (b === 'indexeddb') await idbTx('readwrite', (st) => { for (const id of ids) st.delete(id); });
  const ls = lsImports();
  if (ls.some((s) => ids.has(s.id))) writeJSON('imports', ls.filter((s) => !ids.has(s.id)));
  dropProgress(ids);
  return ids.size;
}

/** Test hook: isolate storage under another namespace / force a backend. */
export function _configureForTests({ namespace, dbName, backend: b } = {}) {
  if (namespace) NS = namespace;
  if (dbName) DB_NAME = dbName;
  forcedBackend = b || null;
  backend = null; dbPromise = null; settingsCache = null; memory.clear();
}
