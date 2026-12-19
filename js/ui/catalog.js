// Course catalogue: reads content/index.json (built-in lessons) and the imported songs from the store,
// and loads a full Song by id. The index format is owned by the content workstream, so the reader
// accepts the reasonable shapes (flat list, {songs}, {levels}, {courses:[{levels}]}, {guitar:{..}}).

import { getImport, listImports } from '../store.js';
import { validateSong } from '../model.js';

const CONTENT_BASE = new URL('../../content/', import.meta.url);
const INSTRUMENTS = ['guitar', 'piano'];

let indexPromise = null;
let injected = null; // tests: { index, songs: {id: Song} }
const songCache = new Map();

export function _injectForTests(data) { injected = data; indexPromise = null; songCache.clear(); }

function prettify(id) {
  return String(id).replace(/^[a-z]\d+[-_]/i, '').replace(/[-_]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
}

function asList(v) { return Array.isArray(v) ? v : v && typeof v === 'object' ? [v] : []; }

function levelNumber(v, fallback) {
  if (Number.isFinite(v)) return v;
  const m = /(\d+)/.exec(String(v ?? ''));
  return m ? Number(m[1]) : fallback;
}

/** Normalise any supported index shape into flat entries. */
export function normalizeIndex(raw) {
  const out = [];
  let order = 0;
  const push = (e, ctx) => {
    if (e == null) return;
    const o = typeof e === 'string' ? { id: e } : e;
    const id = o.id ?? o.song ?? o.songId ?? o.file?.replace(/\.json$/, '');
    if (!id) return;
    const tagged = Array.isArray(o.tags) ? o.tags.find((t) => INSTRUMENTS.includes(t)) : undefined;
    const instrument = String(o.instrument ?? ctx.instrument ?? tagged ?? 'guitar').toLowerCase();
    out.push({
      id: String(id),
      title: o.title || o.name || null,
      artist: o.artist || '',
      instrument,
      level: levelNumber(o.level ?? ctx.level, 1),
      levelTitle: o.levelTitle || ctx.levelTitle || '',
      levelGoal: o.levelGoal || ctx.levelGoal || '',
      courseTitle: ctx.courseTitle || '',
      bpm: Number.isFinite(o.bpm) ? o.bpm : null,
      desc: o.desc || o.description || o.goal || '',
      order: order++,
    });
  };
  const walkLevels = (levels, ctx) => {
    asList(levels).forEach((lv, i) => {
      const lctx = {
        ...ctx,
        level: levelNumber(lv.level ?? lv.number ?? lv.id, i + 1),
        levelTitle: lv.title || lv.name || '',
        levelGoal: lv.goal || '',
        instrument: lv.instrument || ctx.instrument,
      };
      for (const s of asList(lv.songs ?? lv.items ?? lv.lessons ?? lv.ids)) push(s, lctx);
    });
  };
  const walk = (node, ctx) => {
    if (Array.isArray(node)) {
      for (const n of node) {
        if (n && typeof n === 'object' && (n.levels || n.songs || n.lessons) && !n.notes) walk(n, ctx);
        else push(n, ctx);
      }
      return;
    }
    if (!node || typeof node !== 'object') return;
    const c = { ...ctx, instrument: node.instrument || ctx.instrument, courseTitle: node.title || ctx.courseTitle };
    if (node.courses) { walk(node.courses, c); return; }
    if (node.levels) { walkLevels(node.levels, c); return; }
    if (node.songs || node.items || node.lessons) {
      const lctx = node.level != null ? { ...c, level: levelNumber(node.level, 1), levelTitle: node.title || '' } : c;
      walk(node.songs || node.items || node.lessons, lctx);
      return;
    }
    let found = false;
    for (const inst of INSTRUMENTS) {
      if (node[inst]) { found = true; walk(node[inst], { ...c, instrument: inst }); }
    }
    if (!found && (node.id || node.song)) push(node, c);
  };
  walk(raw, {});
  // first entry wins if an id is listed twice
  const seen = new Set();
  return out.filter((e) => (seen.has(e.id) ? false : (seen.add(e.id), true)));
}

export function loadIndex() {
  if (indexPromise) return indexPromise;
  indexPromise = (async () => {
    let raw;
    if (injected?.index) raw = injected.index;
    else {
      let res;
      try { res = await fetch(new URL('index.json', CONTENT_BASE), { cache: 'no-cache' }); }
      catch { throw new Error('Could not reach the lesson list. Check that the app is being served (not opened as a file).'); }
      if (!res.ok) throw new Error(`The lesson list is missing (content/index.json, HTTP ${res.status}).`);
      try { raw = await res.json(); } catch { throw new Error('The lesson list (content/index.json) is not valid JSON.'); }
    }
    const entries = normalizeIndex(raw);
    return { entries, raw };
  })();
  indexPromise.catch(() => { indexPromise = null; }); // allow a retry later
  return indexPromise;
}

/** Group entries of one instrument into levels: [{ level, title, songs: [entry] }] */
export function levelsFor(entries, instrument) {
  const map = new Map();
  for (const e of entries) {
    if (e.instrument !== instrument) continue;
    if (!map.has(e.level)) map.set(e.level, { level: e.level, title: e.levelTitle || '', goal: e.levelGoal || '', songs: [] });
    const lv = map.get(e.level);
    if (!lv.title && e.levelTitle) lv.title = e.levelTitle;
    if (!lv.goal && e.levelGoal) lv.goal = e.levelGoal;
    lv.songs.push(e);
  }
  return [...map.values()].sort((a, b) => a.level - b.level);
}

export class SongLoadError extends Error {
  constructor(message, details = []) { super(message); this.name = 'SongLoadError'; this.details = details; }
}

export async function loadSong(id) {
  if (songCache.has(id)) return songCache.get(id);
  let song = null;
  if (injected?.songs?.[id]) song = structuredClone(injected.songs[id]);
  if (!song) {
    try { song = await getImport(id); } catch { song = null; }
  }
  if (!song) {
    let res;
    try { res = await fetch(new URL(`${encodeURIComponent(id)}.json`, CONTENT_BASE), { cache: 'no-cache' }); }
    catch { throw new SongLoadError('Could not reach the song file — is the app still being served?'); }
    if (res.status === 404) {
      // imported songs live only in this browser (ids start with 'my-'): say so, without the internal id
      if (String(id).startsWith('my-')) throw new SongLoadError('This imported song is no longer in this browser. It was deleted, or the browser’s data was cleared. Import the file again to play it.');
      throw new SongLoadError(`Song “${id}” was not found. It may have been removed or renamed.`);
    }
    if (!res.ok) throw new SongLoadError(`Song “${id}” could not be loaded (HTTP ${res.status}).`);
    try { song = await res.json(); } catch { throw new SongLoadError(`Song “${id}” is not valid JSON.`); }
    song.id = song.id || id;
    song.source = song.source || 'builtin';
  }
  let v;
  try { v = validateSong(song); } catch (e) { v = { ok: false, errors: [e.message] }; }
  if (!v?.ok) throw new SongLoadError(`“${song.title || id}” has problems and can't be played.`, v?.errors || []);
  song.notes = song.notes || [];
  song.chords = song.chords || [];
  songCache.set(id, song);
  return song;
}

export function forgetSong(id) { songCache.delete(id); }

/** Fill in missing titles/bpm in index entries by peeking at the song files (best effort). */
export async function hydrate(entries, onEach) {
  await Promise.all(entries.filter((e) => !e.title || e.bpm == null).map(async (e) => {
    try {
      const s = await loadSong(e.id);
      e.title = e.title || s.title || prettify(e.id);
      e.bpm = e.bpm ?? s.bpm ?? null;
      e.artist = e.artist || s.artist || '';
    } catch { e.title = e.title || prettify(e.id); e.broken = true; }
    onEach?.(e);
  }));
}

export function displayTitle(e) { return e.title || prettify(e.id); }

/** The song after `id` in its course order (or in the imports list for imported songs). */
export async function nextSongId(id) {
  try {
    const { entries } = await loadIndex();
    const i = entries.findIndex((e) => e.id === id);
    if (i >= 0) {
      const inst = entries[i].instrument;
      const same = entries.filter((e) => e.instrument === inst).sort((a, b) => a.level - b.level || a.order - b.order);
      const j = same.findIndex((e) => e.id === id);
      return same[j + 1]?.id || null;
    }
  } catch { /* fall through to imports */ }
  try {
    const list = await listImports();
    const me = list.find((s) => s.id === id);
    if (me?.pack?.id) {
      // A course pack lesson: the next lesson in the teacher's order (group by group), never a loose import.
      const pack = list.filter((s) => s.pack?.id === me.pack.id).sort(packOrder);
      const j = pack.findIndex((s) => s.id === id);
      return pack[j + 1]?.id || null;
    }
    const loose = list.filter((s) => !s.pack?.id);
    const j = loose.findIndex((s) => s.id === id);
    if (j >= 0) return loose[j + 1]?.id || null;
  } catch { /* ignore */ }
  return null;
}

/** Sort course pack lessons into the teacher's order: group by group, lesson by lesson. */
export function packOrder(a, b) {
  return (a.pack?.groupIndex ?? 0) - (b.pack?.groupIndex ?? 0) || (a.pack?.index ?? 0) - (b.pack?.index ?? 0) ||
    (a.importedAt || 0) - (b.importedAt || 0);
}

export async function builtinIds() {
  try { return (await loadIndex()).entries.map((e) => e.id); } catch { return []; }
}
