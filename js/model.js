// Song schema helpers shared by every part of Practice Room (see SPEC.md "Song schema").
//
// Optional fields beyond the SPEC block, all safe to ignore:
//   chord.positions   [{ string, fret }] - the fingering of a guitar chord (text import, built-in shapes)
//   target.noteIdx    indexes into song.notes that a target was built from
//   target.chordIdx   index into song.chords for a chord-entry target
//   target.positions  [{ string, fret }] for guitar chord targets
//   target.strum      'down' | 'up' for chord-entry targets

export const STANDARD_TUNING = Object.freeze([40, 45, 50, 55, 59, 64]);
export const MAX_FRET = 24;          // what validateSong accepts
export const IMPORT_MAX_FRET = 20;   // what imports place notes on (fits most acoustic guitars)
export const PIANO_RANGE = Object.freeze([21, 108]);

const BEAT_EPS = 1e-4;               // two beats closer than this are "the same beat"

const SHARP_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const FLAT_NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
const STEP_PC = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

/**
 * Error for anything a user-supplied file gets wrong; `message` can be shown to the user as is.
 * Optional extras: `errors` [{ line, col, message }] (text format), `details` [string] lines to list
 * under the message, `code` (e.g. 'alphatab-unavailable').
 */
export class SongFormatError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'SongFormatError';
    Object.assign(this, details);
  }
}

// ---------- note names ----------

export function midiToName(midi, { flats = false } = {}) {
  if (!Number.isFinite(midi)) return '';
  const m = Math.round(midi);
  return (flats ? FLAT_NAMES : SHARP_NAMES)[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1);
}

function accidentalValue(acc) {
  switch (acc || '') {
    case '': return 0;
    case '#': case '♯': return 1;
    case '##': case 'x': case '𝄪': return 2;
    case 'b': case '♭': return -1;
    case 'bb': case '𝄫': return -2;
    default: return null;
  }
}

/** 'C', 'F#', 'Bb', 'e♭' -> pitch class 0..11, or null. */
export function parsePitchClass(name) {
  const m = /^\s*([A-Ga-g])(##|#|x|bb|b|♯|♭|𝄪|𝄫)?\s*$/u.exec(String(name ?? ''));
  if (!m) return null;
  const pc = STEP_PC[m[1].toUpperCase()] + accidentalValue(m[2]);
  return ((pc % 12) + 12) % 12;
}

/** 'E2' -> 40, 'C#4' -> 61, 'Bb3' -> 58, 'Cb4' -> 59. Returns null for anything that is not a note 0..127. */
export function nameToMidi(name) {
  const m = /^\s*([A-Ga-g])(##|#|x|bb|b|♯|♭|𝄪|𝄫)?(-?\d{1,2})\s*$/u.exec(String(name ?? ''));
  if (!m) return null;
  const midi = (Number(m[3]) + 1) * 12 + STEP_PC[m[1].toUpperCase()] + accidentalValue(m[2]);
  return midi >= 0 && midi <= 127 ? midi : null;
}

// ---------- time ----------

export function beatsPerBar(song) {
  const ts = Array.isArray(song?.timeSig) ? song.timeSig : [4, 4];
  return (ts[0] * 4) / ts[1];
}

export function beatToSec(song, beat, speed = 1) {
  return (beat * 60) / (song.bpm * (speed > 0 ? speed : 1));
}

export function secToBeat(song, sec, speed = 1) {
  return (sec * song.bpm * (speed > 0 ? speed : 1)) / 60;
}

/** End of the last thing in the song, in beats (notes, chords, hints and sections all count). */
export function songLengthBeats(song) {
  let end = 0;
  for (const n of song?.notes || []) end = Math.max(end, (n.beat || 0) + (n.dur || 0));
  for (const c of song?.chords || []) end = Math.max(end, (c.beat || 0) + (c.dur || 0));
  for (const t of song?.text || []) end = Math.max(end, t.beat || 0);
  for (const s of song?.sections || []) end = Math.max(end, s.endBeat || 0);
  return end;
}

// ---------- validation ----------

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isInt = (v) => Number.isInteger(v);
const show = (v) => {
  try { return v === undefined ? 'nothing' : JSON.stringify(v).slice(0, 40); } catch { return String(v); }
};

export function validateSong(song) {
  const errors = [];
  const warnings = [];
  const err = (m) => { if (errors.length < 60) errors.push(m); };
  if (!song || typeof song !== 'object' || Array.isArray(song)) {
    return { ok: false, errors: ['The song must be an object'], warnings };
  }

  if (typeof song.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(song.id)) {
    err(`id must be url-safe (letters, digits, "-" and "_"), got ${show(song.id)}`);
  }
  if (typeof song.title !== 'string' || !song.title.trim()) err('title must be a non-empty string');
  if (song.artist != null && typeof song.artist !== 'string') err('artist must be a string');
  const instrument = song.instrument;
  if (instrument !== 'guitar' && instrument !== 'piano') err(`instrument must be "guitar" or "piano", got ${show(instrument)}`);
  if (!(isNum(song.bpm) && song.bpm >= 20 && song.bpm <= 400)) err(`bpm must be a number from 20 to 400, got ${show(song.bpm)}`);
  const ts = song.timeSig;
  if (!(Array.isArray(ts) && ts.length === 2 && isInt(ts[0]) && ts[0] >= 1 && ts[0] <= 32 && [1, 2, 4, 8, 16, 32].includes(ts[1]))) {
    err(`timeSig must look like [4, 4], got ${show(ts)}`);
  }
  if (song.countInBars != null && !(isInt(song.countInBars) && song.countInBars >= 0 && song.countInBars <= 8)) {
    err(`countInBars must be a whole number 0-8, got ${show(song.countInBars)}`);
  }

  let tuning = STANDARD_TUNING;
  if (instrument === 'guitar') {
    if (song.tuning == null) warnings.push('No tuning given; standard tuning (E A D G B E) is assumed');
    else if (!(Array.isArray(song.tuning) && song.tuning.length >= 4 && song.tuning.length <= 8 &&
               song.tuning.every((m) => isInt(m) && m >= 0 && m <= 127))) {
      err(`tuning must be 4-8 MIDI numbers from the lowest string up, got ${show(song.tuning)}`);
    } else tuning = song.tuning;
  }
  const nStrings = tuning.length;

  if (song.level != null && !(isNum(song.level) && song.level >= 0)) err(`level must be a number, got ${show(song.level)}`);
  if (song.tags != null && !(Array.isArray(song.tags) && song.tags.every((t) => typeof t === 'string'))) err('tags must be a list of strings');
  if (song.source != null && song.source !== 'builtin' && song.source !== 'import') err(`source must be "builtin" or "import", got ${show(song.source)}`);

  if (song.sections != null) {
    if (!Array.isArray(song.sections)) err('sections must be a list');
    else song.sections.forEach((s, i) => {
      if (!s || typeof s.name !== 'string') err(`sections[${i}].name must be a string`);
      if (!(isNum(s?.startBeat) && s.startBeat >= 0)) err(`sections[${i}].startBeat must be a number >= 0`);
      if (!(isNum(s?.endBeat) && s.endBeat > (s?.startBeat ?? 0))) err(`sections[${i}].endBeat must be after startBeat`);
    });
  }

  const checkPos = (where, string, fret, midi) => {
    if (!(isInt(string) && string >= 1 && string <= nStrings)) { err(`${where}: string must be 1-${nStrings} (1 = highest), got ${show(string)}`); return; }
    if (!(isInt(fret) && fret >= 0 && fret <= MAX_FRET)) { err(`${where}: fret must be 0-${MAX_FRET}, got ${show(fret)}`); return; }
    const sounding = tuning[nStrings - string] + fret;
    if (isInt(midi) && sounding !== midi) err(`${where}: string ${string} fret ${fret} sounds ${midiToName(sounding)} (${sounding}) but midi is ${midi}`);
  };

  if (!Array.isArray(song.notes)) err('notes must be a list (it may be empty)');
  else song.notes.forEach((n, i) => {
    const w = `notes[${i}]`;
    if (!n || typeof n !== 'object') { err(`${w} must be an object`); return; }
    if (!(isNum(n.beat) && n.beat >= 0)) err(`${w}.beat must be a number >= 0, got ${show(n.beat)}`);
    if (!(isNum(n.dur) && n.dur > 0)) err(`${w}.dur must be a number > 0, got ${show(n.dur)}`);
    if (!(isInt(n.midi) && n.midi >= 0 && n.midi <= 127)) err(`${w}.midi must be a whole number 0-127, got ${show(n.midi)}`);
    if (instrument === 'guitar') {
      if (n.string == null || n.fret == null) err(`${w}: a guitar note needs string and fret`);
      else checkPos(w, n.string, n.fret, n.midi);
    }
    if (n.finger != null && !(isInt(n.finger) && n.finger >= 0 && n.finger <= 5)) err(`${w}.finger must be null or 0-5`);
  });

  if (song.chords != null && !Array.isArray(song.chords)) err('chords must be a list');
  else (song.chords || []).forEach((c, i) => {
    const w = `chords[${i}]`;
    if (!c || typeof c !== 'object') { err(`${w} must be an object`); return; }
    if (!(isNum(c.beat) && c.beat >= 0)) err(`${w}.beat must be a number >= 0, got ${show(c.beat)}`);
    if (!(isNum(c.dur) && c.dur > 0)) err(`${w}.dur must be a number > 0, got ${show(c.dur)}`);
    if (!(Array.isArray(c.midis) && c.midis.length > 0 && c.midis.every((m) => isInt(m) && m >= 0 && m <= 127))) {
      err(`${w}.midis must be a non-empty list of MIDI numbers`);
    }
    if (c.name != null && typeof c.name !== 'string') err(`${w}.name must be a string`);
    if (c.strum != null && c.strum !== 'down' && c.strum !== 'up') err(`${w}.strum must be "down" or "up"`);
    if (c.positions != null) {
      if (!Array.isArray(c.positions)) err(`${w}.positions must be a list`);
      else if (instrument === 'guitar') {
        const seen = new Set();
        c.positions.forEach((p, j) => {
          checkPos(`${w}.positions[${j}]`, p?.string, p?.fret, null);
          if (seen.has(p?.string)) err(`${w}.positions uses string ${p?.string} twice`);
          seen.add(p?.string);
        });
      }
    }
  });

  if (song.text != null && !Array.isArray(song.text)) err('text must be a list');
  else (song.text || []).forEach((t, i) => {
    if (!(isNum(t?.beat) && t.beat >= 0)) err(`text[${i}].beat must be a number >= 0`);
    if (typeof t?.text !== 'string') err(`text[${i}].text must be a string`);
  });

  const playable = (Array.isArray(song.notes) ? song.notes.length : 0) + (Array.isArray(song.chords) ? song.chords.length : 0);
  if (playable === 0) err('The song has no notes or chords to play');

  return { ok: errors.length === 0, errors, warnings };
}

/**
 * Fill defaults, round beats (float noise from divisions such as 1/3) and sort everything by time.
 * Extra fields are kept. Returns a new plain object; the input is not changed.
 */
export function normalizeSong(song) {
  const r = (x) => Math.round(x * 1e6) / 1e6;
  const s = { ...song };
  s.artist = s.artist || '';
  s.timeSig = Array.isArray(s.timeSig) ? s.timeSig.slice() : [4, 4];
  if (s.countInBars == null) s.countInBars = 1;
  if (s.instrument === 'guitar') s.tuning = (Array.isArray(s.tuning) ? s.tuning : STANDARD_TUNING).slice();
  else delete s.tuning;
  s.tags = Array.isArray(s.tags) ? s.tags.slice() : [];
  const byBeat = (a, b) => a.beat - b.beat || (a.midi ?? 0) - (b.midi ?? 0);
  s.notes = (s.notes || []).map((n) => {
    const o = { ...n, beat: r(n.beat), dur: r(n.dur), finger: n.finger ?? null };
    if (s.instrument !== 'guitar') { delete o.string; delete o.fret; }
    return o;
  }).sort(byBeat);
  s.chords = (s.chords || []).map((c) => {
    const o = { ...c, beat: r(c.beat), dur: r(c.dur), name: c.name || '', midis: uniqSorted(c.midis || []), strum: c.strum || 'down' };
    if (s.instrument !== 'guitar' || !Array.isArray(c.positions)) delete o.positions;
    else o.positions = c.positions.map((p) => ({ string: p.string, fret: p.fret }));
    return o;
  }).sort(byBeat);
  s.text = (s.text || []).map((t) => ({ ...t, beat: r(t.beat) })).sort(byBeat);
  if (Array.isArray(s.sections) && s.sections.length) {
    s.sections = s.sections.map((x) => ({ name: x.name, startBeat: r(x.startBeat), endBeat: r(x.endBeat) }))
      .sort((a, b) => a.startBeat - b.startBeat);
  } else delete s.sections;
  return s;
}

export function slugify(text, fallback = 'song') {
  const s = String(text ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');
  return s || fallback;
}

// ---------- targets ----------

export function buildTargets(song) {
  const notes = Array.isArray(song?.notes) ? song.notes : [];
  const chords = Array.isArray(song?.chords) ? song.chords : [];
  const tAt = (beat) => beatToSec(song, beat, 1);
  const byKey = new Map(); // rounded beat -> chord target
  const key = (b) => Math.round(b / BEAT_EPS);
  const targets = [];

  chords.forEach((c, i) => {
    if (!isNum(c?.beat) || !Array.isArray(c.midis) || !c.midis.length) return;
    const k = key(c.beat);
    const existing = byKey.get(k);
    if (existing) { // two chord entries on one beat: one strum, so one target
      existing.midis = uniqSorted([...existing.midis, ...c.midis]);
      existing.dur = Math.max(existing.dur, c.dur || 0);
      return;
    }
    const t = { id: `c${i}`, t: tAt(c.beat), beat: c.beat, dur: c.dur || 0, kind: 'chord', midis: uniqSorted(c.midis),
      name: c.name || '', strum: c.strum || 'down', chordIdx: i, noteIdx: [] };
    if (Array.isArray(c.positions)) t.positions = c.positions.map((p) => ({ string: p.string, fret: p.fret }));
    byKey.set(k, t);
    targets.push(t);
  });

  const groups = new Map();
  notes.forEach((n, i) => {
    if (!isNum(n?.beat) || !isNum(n.midi)) return;
    const k = key(n.beat);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(i);
  });

  for (const [k, idxs] of groups) {
    const chord = byKey.get(k);
    if (chord) { // a chord entry on this beat absorbs the notes: still one strum
      chord.midis = uniqSorted([...chord.midis, ...idxs.map((i) => notes[i].midi)]);
      chord.dur = Math.max(chord.dur, ...idxs.map((i) => notes[i].dur || 0));
      chord.noteIdx.push(...idxs);
      continue;
    }
    const first = notes[idxs[0]];
    if (idxs.length === 1) {
      const t = { id: `n${idxs[0]}`, t: tAt(first.beat), beat: first.beat, dur: first.dur || 0, kind: 'note', midis: [first.midi], noteIdx: [idxs[0]] };
      if (first.string != null) { t.string = first.string; t.fret = first.fret; }
      targets.push(t);
      continue;
    }
    const t = { id: `n${idxs[0]}`, t: tAt(first.beat), beat: first.beat, dur: Math.max(...idxs.map((i) => notes[i].dur || 0)),
      kind: 'chord', midis: uniqSorted(idxs.map((i) => notes[i].midi)), name: '', noteIdx: idxs.slice() };
    // each note keeps its own length (hands together: a 1-beat right-hand note over a 4-beat bass), aligned with midis
    t.durs = t.midis.map((m) => Math.max(0, ...idxs.filter((i) => notes[i].midi === m).map((i) => notes[i].dur || 0)));
    if (idxs.every((i) => notes[i].string != null)) t.positions = idxs.map((i) => ({ string: notes[i].string, fret: notes[i].fret }));
    targets.push(t);
  }

  return targets.sort((a, b) => a.t - b.t || a.id.localeCompare(b.id));
}

function uniqSorted(list) { return [...new Set(list)].sort((a, b) => a - b); }

// ---------- guitar fingering ----------
// A hand position is a 4-fret window starting at fret w (frets w..w+3). Open strings never need the hand.
// Costs: higher frets cost a little (beginners live in first position), moving the window costs more,
// and a chord must fit in one window (max 4-fret span) on distinct strings.

const W = { fret: 0.12, high: 0.3, move: 1, shift: 1, crossing: 0.6, fingers: 4, wideSpan: 2 };

function candidatesFor(midi, tuning, maxFret) {
  const out = [];
  const n = tuning.length;
  for (let i = 0; i < n; i++) {
    const fret = midi - tuning[i];
    if (fret >= 0 && fret <= maxFret) out.push({ string: n - i, fret, midi });
  }
  return out;
}

function shapeCost(positions, tuning) {
  const n = tuning.length;
  let c = 0;
  const fretted = positions.filter((p) => p.fret > 0);
  for (const p of fretted) c += W.fret * p.fret + (p.fret > 12 ? W.high * (p.fret - 12) : 0);
  if (fretted.length) {
    const minF = Math.min(...fretted.map((p) => p.fret));
    const atMin = fretted.filter((p) => p.fret === minF).length;
    const fingers = fretted.length - (atMin > 1 ? atMin - 1 : 0); // a barre on the lowest fret is one finger
    if (fingers > 4) c += W.fingers;
    const span = Math.max(...fretted.map((p) => p.fret)) - minF;
    if (span > 3) c += W.wideSpan * (span - 3);
  }
  for (let a = 0; a < positions.length; a++) {
    for (let b = a + 1; b < positions.length; b++) {
      const pa = positions[a]; const pb = positions[b];
      const oa = tuning[n - pa.string]; const ob = tuning[n - pb.string];
      if ((pa.midi - pb.midi) * (oa - ob) < 0) c += W.crossing; // higher note on a lower string
    }
  }
  return c;
}

function moveFrom(w0, positions) {
  const frets = positions.filter((p) => p.fret > 0).map((p) => p.fret);
  if (!frets.length) return { w: w0, cost: 0 };
  const lo = Math.max(1, Math.max(...frets) - 3);
  const hi = Math.max(1, Math.min(...frets));
  const w = lo <= hi ? Math.min(Math.max(w0, lo), hi) : hi;
  const d = Math.abs(w - w0);
  return { w, cost: d ? W.shift + W.move * d : 0 };
}

/**
 * Where to play one note: { string, fret } (string 1 = highest), or null when the guitar cannot play it.
 * Prefers open strings, then frets close to prevFret, then low frets.
 */
export function guitarPosition(midi, tuning = STANDARD_TUNING, prevFret = null, { maxFret = IMPORT_MAX_FRET } = {}) {
  const tun = Array.isArray(tuning) && tuning.length ? tuning : STANDARD_TUNING;
  const w0 = isNum(prevFret) && prevFret > 0 ? Math.max(1, prevFret - 1) : 1;
  let best = null;
  for (const p of candidatesFor(Math.round(midi), tun, maxFret)) {
    const cost = shapeCost([p], tun) + moveFrom(w0, [p]).cost;
    if (!best || cost < best.cost - 1e-9) best = { cost, p };
  }
  return best ? { string: best.p.string, fret: best.p.fret } : null;
}

// All ways to put one group of simultaneous notes on distinct strings within maxSpan frets.
function groupShapes(items, tuning, maxFret, maxSpan, limit = 400) {
  const fixed = items.filter((it) => it.fixed);
  const free = items.filter((it) => !it.fixed);
  const used = new Set(fixed.map((it) => it.fixed.string));
  const fixedFrets = fixed.map((it) => it.fixed.fret).filter((f) => f > 0);
  const options = free.map((it) => candidatesFor(it.midi, tuning, maxFret).filter((p) => !used.has(p.string)));
  const order = options.map((_, i) => i).sort((a, b) => options[a].length - options[b].length);
  const results = [];
  const chosen = new Array(free.length);
  const lo0 = fixedFrets.length ? Math.min(...fixedFrets) : Infinity;
  const hi0 = fixedFrets.length ? Math.max(...fixedFrets) : -Infinity;
  // Tab from the file is never second-guessed: a wide fixed stretch only widens the limit for the rest.
  const limit2 = Math.max(maxSpan, fixedFrets.length ? hi0 - lo0 : 0);
  const rec = (k, lo, hi) => {
    if (results.length >= limit) return;
    if (k === order.length) {
      results.push([...fixed.map((it) => ({ ...it.fixed, midi: it.midi })), ...chosen.map((p) => ({ ...p }))]);
      return;
    }
    for (const p of options[order[k]]) {
      if (used.has(p.string)) continue;
      let nlo = lo; let nhi = hi;
      if (p.fret > 0) { nlo = Math.min(lo, p.fret); nhi = Math.max(hi, p.fret); if (nhi - nlo > limit2) continue; }
      used.add(p.string);
      chosen[order[k]] = p;
      rec(k + 1, nlo, nhi);
      used.delete(p.string);
    }
  };
  rec(0, lo0, hi0);
  return results;
}

/**
 * Give every note a string and fret, choosing a fingering for the whole piece at once (beam search),
 * so simultaneous notes land on distinct strings within a 4-fret span and the hand moves as little as
 * possible. Notes that already carry a valid string/fret keep it (keepTab).
 * Notes outside the guitar's range are moved by octaves; notes that cannot fit a chord shape are dropped.
 * Returns { notes, shifted, dropped } - notes are new objects in time order.
 */
export function assignGuitarTab(notes, { tuning = STANDARD_TUNING, maxFret = IMPORT_MAX_FRET, keepTab = true, startFret = 1 } = {}) {
  const tun = Array.isArray(tuning) && tuning.length ? tuning : STANDARD_TUNING;
  const n = tun.length;
  const lowest = Math.min(...tun);
  const highest = Math.max(...tun) + maxFret;
  let shifted = 0; let dropped = 0;

  const sorted = notes.map((x, i) => ({ src: x, i })).sort((a, b) => a.src.beat - b.src.beat || a.i - b.i);
  const groups = [];
  for (const it of sorted) {
    const last = groups[groups.length - 1];
    if (last && Math.abs(last.beat - it.src.beat) < BEAT_EPS) last.items.push(it);
    else groups.push({ beat: it.src.beat, items: [it] });
  }

  const shapesPerGroup = groups.map((g) => {
    const items = [];
    const usedStrings = new Set();
    const hasTab = (src) => keepTab && isInt(src.string) && isInt(src.fret) && src.string >= 1 && src.string <= n &&
      src.fret >= 0 && src.fret <= MAX_FRET && tun[n - src.string] + src.fret === Math.round(src.midi);
    // Notes with tab first, so they win when the same pitch appears twice in one strum.
    const ordered = [...g.items.filter((it) => hasTab(it.src)), ...g.items.filter((it) => !hasTab(it.src))];
    for (const it of ordered) {
      const src = it.src;
      let midi = Math.round(src.midi);
      let fixed = null;
      if (hasTab(src) && !usedStrings.has(src.string)) {
        fixed = { string: src.string, fret: src.fret };
        usedStrings.add(src.string);
      } else {
        const before = midi;
        while (midi < lowest) midi += 12;
        while (midi > highest) midi -= 12;
        if (midi !== before) shifted++;
      }
      if (items.some((o) => o.midi === midi)) { dropped++; continue; } // same pitch twice in one strum
      items.push({ src, midi, fixed });
    }
    let shapes = groupShapes(items, tun, maxFret, 3);
    if (!shapes.length) shapes = groupShapes(items, tun, maxFret, 5);
    const live = items.slice();
    while (!shapes.length && live.some((x) => !x.fixed)) {
      // Drop one note at a time: doubled pitch classes first, then inner voices, keeping bass and melody.
      const frees = live.filter((x) => !x.fixed);
      const pcCount = (pc) => live.filter((x) => x.midi % 12 === pc).length;
      const sortedByPitch = live.slice().sort((a, b) => a.midi - b.midi);
      const edge = new Set([sortedByPitch[0], sortedByPitch[sortedByPitch.length - 1]]);
      frees.sort((a, b) => (pcCount(b.midi % 12) > 1) - (pcCount(a.midi % 12) > 1) || edge.has(a) - edge.has(b));
      let removed = false;
      for (const victim of frees) {
        const trial = live.filter((x) => x !== victim);
        const s = groupShapes(trial, tun, maxFret, 3);
        if (s.length) { live.splice(live.indexOf(victim), 1); shapes = s; removed = true; dropped++; break; }
      }
      if (!removed) { live.splice(live.indexOf(frees[0]), 1); dropped++; shapes = groupShapes(live, tun, maxFret, 5); }
    }
    if (!shapes.length) { dropped += live.length; return { items: [], shapes: [{ positions: [], cost: 0 }] }; }
    const scored = shapes.map((positions) => ({ positions, cost: shapeCost(positions, tun) }))
      .sort((a, b) => a.cost - b.cost).slice(0, 24);
    return { items: live, shapes: scored };
  });

  // Beam search over the whole piece.
  const BEAM = 16;
  let beam = [{ cost: 0, w: Math.max(1, startFret | 0), back: null, shape: null }];
  for (const g of shapesPerGroup) {
    const next = [];
    for (const st of beam) {
      g.shapes.forEach((shape, si) => {
        const mv = moveFrom(st.w, shape.positions);
        next.push({ cost: st.cost + shape.cost + mv.cost, w: mv.w, back: st, shape, si });
      });
    }
    next.sort((a, b) => a.cost - b.cost);
    const seen = new Set();
    beam = [];
    for (const s of next) {
      const k = `${s.si}|${s.w}`;
      if (seen.has(k)) continue;
      seen.add(k);
      beam.push(s);
      if (beam.length >= BEAM) break;
    }
  }

  const picks = [];
  for (let s = beam[0]; s && s.shape; s = s.back) picks.push(s.shape);
  picks.reverse();
  const out = [];
  shapesPerGroup.forEach((g, gi) => {
    const shape = picks[gi];
    for (const it of g.items) {
      const pos = shape.positions.find((p) => p.midi === it.midi);
      if (!pos) { dropped++; continue; }
      out.push({ ...it.src, midi: it.midi, string: pos.string, fret: pos.fret });
    }
  });
  return { notes: out, shifted, dropped };
}

/** Move notes into the piano's range by octaves. Returns { notes, shifted }. */
export function foldToRange(notes, [lo, hi] = PIANO_RANGE) {
  let shifted = 0;
  const out = notes.map((nt) => {
    let m = Math.round(nt.midi);
    const before = m;
    while (m < lo) m += 12;
    while (m > hi) m -= 12;
    if (m !== before) shifted++;
    const o = { ...nt, midi: m };
    delete o.string; delete o.fret;
    return o;
  });
  return { notes: out, shifted };
}

// ---------- repeats ----------

/**
 * Bar playback order with repeats and first/second endings expanded.
 * bars[i] = { repeatStart: bool, repeatEnd: times played in total (0 = no repeat sign), endings: [1, 2] | null }
 * D.C./D.S./coda jumps are not followed.
 */
export function playbackOrder(bars) {
  const order = [];
  const n = bars.length;
  let i = 0; let start = 0; let pass = 1; let inEnding = false;
  const cap = Math.max(64, n * 16);
  while (i < n && order.length < cap) {
    const b = bars[i] || {};
    if (b.repeatStart && i !== start) { start = i; pass = 1; }
    const endings = Array.isArray(b.endings) && b.endings.length ? b.endings : null;
    if (endings) {
      inEnding = true;
      if (!endings.includes(pass)) { i++; continue; }
    } else if (inEnding) { // the volta block is over
      inEnding = false; pass = 1; start = i;
    }
    order.push(i);
    const times = b.repeatEnd | 0;
    if (times > 1 && pass < times) { pass++; i = start; inEnding = false; continue; }
    if (times > 1 && !endings) { pass = 1; start = i + 1; }
    i++;
  }
  return order;
}
