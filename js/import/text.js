// Plain-text exercise format (SPEC.md "Plain-text exercise format").
//
//   title: Open strings        settings, one per line, before the first bar:
//   instrument: guitar           title, artist, instrument (guitar|piano), bpm, time (4/4), countin (bars),
//   bpm: 70                      tuning (standard | drop d | half step down | open g | open d | dadgad |
//   time: 4/4                    six note names low to high, e.g. D2 A2 D3 G3 B3 E4), level, tags (a, b), id
//   | 6/0 6/0 6/0 6/0 |        bars separated by |, events by spaces, default length 1 beat
//   section: Chorus            between bar lines: starts a loopable section at that point
//   text: Strum down           between bar lines: an on-screen hint at that point
//   | [Em]_4 | [G]_2 [C]_2^ |  chord names (built-in shapes); a trailing ^ means an up-strum, v down
//   | (C4 E4 G4)_2 r_2 |       explicit notes sounding together; r = rest
//
// '#' at the start of a word starts a comment (no note or chord starts with '#').
// Durations: _2, _0.5, _1.5, or fractions like _1/3.

import {
  STANDARD_TUNING, MAX_FRET, nameToMidi, parsePitchClass, assignGuitarTab,
  normalizeSong, validateSong, slugify, beatsPerBar, songLengthBeats, SongFormatError,
} from '../model.js';

// ---------- chords ----------

const QUALITY = {
  '': [0, 4, 7], m: [0, 3, 7], 7: [0, 4, 7, 10], m7: [0, 3, 7, 10], maj7: [0, 4, 7, 11],
  sus2: [0, 2, 7], sus4: [0, 5, 7], '7sus4': [0, 5, 7, 10], dim: [0, 3, 6], dim7: [0, 3, 6, 9],
  m7b5: [0, 3, 6, 10], aug: [0, 4, 8], 6: [0, 4, 7, 9], m6: [0, 3, 7, 9], 9: [0, 4, 7, 10, 14],
  m9: [0, 3, 7, 10, 14], maj9: [0, 4, 7, 11, 14], add9: [0, 4, 7, 14], madd9: [0, 3, 7, 14], 5: [0, 7],
};
const QUALITY_ALIAS = {
  M: '', maj: '', major: '', min: 'm', minor: 'm', mi: 'm', '-': 'm', min7: 'm7', mi7: 'm7', '-7': 'm7',
  M7: 'maj7', ma7: 'maj7', Maj7: 'maj7', 'Δ': 'maj7', 'Δ7': 'maj7', sus: 'sus4', '7sus': '7sus4',
  '°': 'dim', o: 'dim', '°7': 'dim7', o7: 'dim7', '+': 'aug', 'ø': 'm7b5', 'ø7': 'm7b5', 'm7-5': 'm7b5',
  dom7: '7', min6: 'm6', min9: 'm9', M9: 'maj9', 'add2': 'add9',
};

/** 'F#m7' -> { root: 6, quality: 'm7', bass: null, name: 'F#m7', pcs: [6, 9, 1, 4] }, or null. */
export function parseChordName(text) {
  const t = String(text ?? '').trim().replace(/♯/g, '#').replace(/♭/g, 'b');
  const m = /^([A-Ga-g])(#|b)?([^/]*?)(?:\/([A-Ga-g][#b]?))?$/.exec(t);
  if (!m) return null;
  const rootName = m[1].toUpperCase() + (m[2] || '');
  const root = parsePitchClass(rootName);
  let q = m[3];
  if (!(q in QUALITY)) q = QUALITY_ALIAS[q];
  if (q === undefined || root == null) return null;
  const bassName = m[4] ? m[4][0].toUpperCase() + m[4].slice(1) : null;
  const bass = bassName ? parsePitchClass(bassName) : null;
  const pcs = [...new Set(QUALITY[q].map((iv) => (root + iv) % 12))];
  return { root, quality: q, bass, name: rootName + q + (bassName ? '/' + bassName : ''), pcs, intervals: QUALITY[q] };
}

// Standard-tuning shapes, low E to high e, -1 = not played. Common first-position and first barre shapes.
const X = -1;
const SHAPES = {
  C: [X, 3, 2, 0, 1, 0], C7: [X, 3, 2, 3, 1, 0], Cmaj7: [X, 3, 2, 0, 0, 0], Cadd9: [X, 3, 2, 0, 3, 0], Cm: [X, 3, 5, 5, 4, 3],
  'C#': [X, 4, 6, 6, 6, 4], 'C#m': [X, 4, 6, 6, 5, 4],
  D: [X, X, 0, 2, 3, 2], Dm: [X, X, 0, 2, 3, 1], D7: [X, X, 0, 2, 1, 2], Dm7: [X, X, 0, 2, 1, 1], Dmaj7: [X, X, 0, 2, 2, 2],
  Dsus2: [X, X, 0, 2, 3, 0], Dsus4: [X, X, 0, 2, 3, 3], D5: [X, X, 0, 2, 3, X],
  Eb: [X, 6, 8, 8, 8, 6], Ebm: [X, 6, 8, 8, 7, 6],
  E: [0, 2, 2, 1, 0, 0], Em: [0, 2, 2, 0, 0, 0], E7: [0, 2, 0, 1, 0, 0], Em7: [0, 2, 0, 0, 0, 0], Emaj7: [0, 2, 1, 1, 0, 0],
  Esus4: [0, 2, 2, 2, 0, 0], E5: [0, 2, 2, X, X, X],
  F: [1, 3, 3, 2, 1, 1], Fm: [1, 3, 3, 1, 1, 1], Fmaj7: [X, X, 3, 2, 1, 0],
  'F#': [2, 4, 4, 3, 2, 2], 'F#m': [2, 4, 4, 2, 2, 2],
  G: [3, 2, 0, 0, 0, 3], G7: [3, 2, 0, 0, 0, 1], Gsus4: [3, 3, 0, 0, 1, 3], G5: [3, 5, 5, X, X, X], Gm: [3, 5, 5, 3, 3, 3],
  Ab: [4, 6, 6, 5, 4, 4], 'G#m': [4, 6, 6, 4, 4, 4],
  A: [X, 0, 2, 2, 2, 0], Am: [X, 0, 2, 2, 1, 0], A7: [X, 0, 2, 0, 2, 0], Am7: [X, 0, 2, 0, 1, 0], Amaj7: [X, 0, 2, 1, 2, 0],
  Asus2: [X, 0, 2, 2, 0, 0], Asus4: [X, 0, 2, 2, 3, 0], A5: [X, 0, 2, 2, X, X],
  Bb: [X, 1, 3, 3, 3, 1], Bbm: [X, 1, 3, 3, 2, 1], B: [X, 2, 4, 4, 4, 2], Bm: [X, 2, 4, 4, 3, 2], B7: [X, 2, 1, 2, 0, 2], Bm7: [X, 2, 0, 2, 0, 2],
};
const SHAPE_BY_PC = new Map(); // `${rootPc}|${quality}` -> frets
for (const [name, frets] of Object.entries(SHAPES)) {
  const c = parseChordName(name);
  SHAPE_BY_PC.set(`${c.root}|${c.quality}`, frets);
}

/** Names of the built-in standard-tuning shapes, for UI pickers. */
export const BUILTIN_CHORDS = Object.freeze(Object.keys(SHAPES));

const sameTuning = (a, b) => a.length === b.length && a.every((m, i) => m === b[i]);

function fretsToVoicing(frets, tuning) {
  const n = tuning.length;
  const positions = [];
  frets.forEach((f, i) => { if (f >= 0) positions.push({ string: n - i, fret: f, midi: tuning[i] + f }); });
  return { midis: positions.map((p) => p.midi), positions: positions.map(({ string, fret }) => ({ string, fret })), frets: frets.slice() };
}

// Search for a playable voicing in any tuning: one 4-fret window plus open strings, sounding strings
// contiguous, bass note = root (or the slash bass), every chord tone present (the 5th may be left out).
const voicingCache = new Map();
function findVoicing(chord, tuning) {
  const key = `${chord.name}|${tuning.join(',')}`;
  if (voicingCache.has(key)) return voicingCache.get(key);
  const n = tuning.length;
  const pcs = new Set(chord.pcs);
  const bassPc = chord.bass ?? chord.root;
  const fifth = (chord.root + 7) % 12;
  let best = null;
  for (let w = 0; w <= 12; w++) {
    const lo = Math.max(1, w); const hi = w + 3;
    const opts = tuning.map((open) => {
      const o = [X];
      if (pcs.has(open % 12)) o.push(0);
      for (let f = lo; f <= hi; f++) if (pcs.has((open + f) % 12)) o.push(f);
      return o;
    });
    const frets = new Array(n);
    // phase 0 = leading muted strings, 1 = sounding strings, 2 = trailing muted strings
    const rec = (i, phase) => {
      if (i === n) {
        const sounding = frets.map((f, k) => (f >= 0 ? k : -1)).filter((k) => k >= 0);
        if (sounding.length < Math.min(3, pcs.size + 1)) return;
        const have = new Set(sounding.map((k) => (tuning[k] + frets[k]) % 12));
        const missing = [...pcs].filter((pc) => !have.has(pc));
        if (missing.length > 1 || (missing.length === 1 && (missing[0] !== fifth || pcs.size < 4))) return;
        const fretted = sounding.filter((k) => frets[k] > 0).map((k) => frets[k]);
        const minF = fretted.length ? Math.min(...fretted) : 0;
        const atMin = fretted.filter((f) => f === minF).length;
        const fingers = fretted.length - (atMin > 1 ? atMin - 1 : 0);
        if (fingers > 4) return;
        const cost = minF * 1.0 + (n - sounding.length) * 0.7 + fingers * 0.3 + missing.length * 1.5;
        if (!best || cost < best.cost) best = { cost, frets: frets.slice() };
        return;
      }
      for (const f of opts[i]) {
        if (f < 0) { frets[i] = X; rec(i + 1, phase === 1 ? 2 : phase); continue; }
        if (phase === 2) continue;
        if (phase === 0 && (tuning[i] + f) % 12 !== bassPc) continue; // the lowest sounding note is the bass
        frets[i] = f; rec(i + 1, 1);
      }
    };
    rec(0, 0);
  }
  const v = best ? fretsToVoicing(best.frets, tuning) : null;
  voicingCache.set(key, v);
  return v;
}

/**
 * Guitar voicing for a chord name: { name, midis, positions: [{string, fret}], frets } or null.
 * Built-in shapes in standard tuning, otherwise a searched voicing.
 */
export function chordShape(name, tuning = STANDARD_TUNING) {
  const chord = parseChordName(name);
  if (!chord) return null;
  if (sameTuning(tuning, STANDARD_TUNING) && chord.bass == null) {
    const frets = SHAPE_BY_PC.get(`${chord.root}|${chord.quality}`);
    if (frets) return { name: chord.name, ...fretsToVoicing(frets, tuning) };
  }
  const v = findVoicing(chord, tuning);
  return v ? { name: chord.name, ...v } : null;
}

/** Piano voicing for a chord name: close position, root between F#3 and F4, slash bass an octave below. */
export function pianoChord(name) {
  const chord = parseChordName(name);
  if (!chord) return null;
  const rootMidi = chord.root <= 5 ? 60 + chord.root : 48 + chord.root;
  const midis = chord.intervals.map((iv) => rootMidi + iv);
  if (chord.bass != null && chord.bass !== chord.root) {
    let b = 36 + chord.bass;
    while (b + 12 < rootMidi) b += 12;
    if (b >= rootMidi) b -= 12;
    midis.unshift(b);
  }
  return { name: chord.name, midis };
}

// ---------- tunings ----------

const TUNINGS = {
  standard: [40, 45, 50, 55, 59, 64],
  dropd: [38, 45, 50, 55, 59, 64],
  halfstepdown: [39, 44, 49, 54, 58, 63],
  ebstandard: [39, 44, 49, 54, 58, 63],
  openg: [38, 43, 50, 55, 59, 62],
  opend: [38, 45, 50, 54, 57, 62],
  dadgad: [38, 45, 50, 55, 57, 62],
};

function parseTuning(value) {
  const key = value.toLowerCase().replace(/[\s_-]+/g, '');
  if (TUNINGS[key]) return TUNINGS[key].slice();
  const parts = value.trim().split(/[\s,]+/);
  const midis = parts.map(nameToMidi);
  if (midis.length === 6 && midis.every((m) => m != null)) return midis;
  return null;
}

// ---------- parser ----------

const DIRECTIVE = /^\s*([A-Za-z][A-Za-z -]*?)\s*:\s*(.*?)\s*$/;
const HEADER_KEYS = {
  title: 'title', name: 'title', artist: 'artist', composer: 'artist', instrument: 'instrument',
  bpm: 'bpm', tempo: 'bpm', time: 'time', timesig: 'time', meter: 'time', countin: 'countin',
  tuning: 'tuning', level: 'level', tags: 'tags', id: 'id',
};
const BODY_KEYS = { section: 'section', part: 'section', text: 'text', hint: 'text', say: 'text' };

function parseDur(s) {
  if (s == null) return 1;
  let v;
  const frac = /^(\d+)\/(\d+)$/.exec(s);
  if (frac) v = Number(frac[1]) / Number(frac[2]);
  else if (/^(\d+(\.\d+)?|\.\d+)$/.test(s)) v = Number(s);
  else return NaN;
  return v > 0 && v <= 64 ? v : NaN;
}

// Split one line into bar separators and tokens, remembering 1-based columns.
function tokenize(line) {
  const out = [];
  let i = 0;
  const n = line.length;
  while (i < n) {
    const ch = line[i];
    if (ch === ' ' || ch === '\t') { i++; continue; }
    if (ch === '#') break; // comment to end of line
    if (ch === '|') { out.push({ bar: true, col: i + 1 }); i++; continue; }
    const start = i;
    if (ch === '(' || ch === '[') {
      const close = ch === '(' ? ')' : ']';
      const j = line.indexOf(close, i + 1);
      const bar = line.indexOf('|', i + 1);
      if (j < 0 || (bar >= 0 && bar < j)) { out.push({ text: line.slice(i, bar >= 0 ? bar : n).trimEnd(), col: start + 1, unclosed: close }); i = bar >= 0 ? bar : n; continue; }
      i = j + 1;
    }
    while (i < n && !/[\s|]/.test(line[i])) i++;
    out.push({ text: line.slice(start, i), col: start + 1 });
  }
  return out;
}

const MAX_ERRORS = 25;
const NOTE_RE = /^([A-Ga-g](?:##|#|x|bb|b|♯|♭)?-?\d{1,2})$/u;
const TAB_RE = /^(\d{1,2})\/(\d{1,2})$/;

/**
 * Parse an exercise. Returns { song, warnings }.
 * Throws SongFormatError with .errors = [{ line, col, message }] (each message already says where) and
 * .details = those messages as plain strings when there is more than one.
 */
export function parseText(src, { fileName = '', id: forcedId } = {}) {
  const text = String(src ?? '').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  const errors = [];
  const warnings = [];
  const where = (line, col) => (col ? `Line ${line}, column ${col}` : `Line ${line}`);
  const fail = (line, col, message) => {
    if (errors.length >= MAX_ERRORS) return;
    const e = { line, col, message: `${where(line, col)}: ${message}` };
    Object.defineProperty(e, 'toString', { value() { return this.message; } }); // String(e) is readable anywhere
    errors.push(e);
  };
  const warn = (line, col, message) => warnings.push(line ? `${where(line, col)}: ${message}` : message);

  const head = {};
  const isBlank = (l) => !l.trim() || /^\s*#/.test(l);
  const isDirective = (l) => DIRECTIVE.test(l) && !/^\s*[|[(]/.test(l);

  // Settings come before the first bar line, because the tuning and instrument change how bars read.
  let firstBody = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (isBlank(l)) continue;
    if (!isDirective(l)) { firstBody = i; break; }
    const [, rawKey, value] = DIRECTIVE.exec(l);
    const k = rawKey.toLowerCase().replace(/[\s-]+/g, '');
    if (HEADER_KEYS[k]) {
      const key = HEADER_KEYS[k];
      if (key in head) warn(i + 1, 0, `"${rawKey}" is set twice; the later value is used`);
      head[key] = { value, line: i + 1 };
    } else if (!BODY_KEYS[k]) warn(i + 1, 0, `unknown setting "${rawKey}" was ignored`);
    else { firstBody = i; break; }
  }

  // ---- settings ----
  let instrument = null;
  if (head.instrument) {
    const v = head.instrument.value.toLowerCase();
    if (v === 'guitar' || v === 'piano') instrument = v;
    else fail(head.instrument.line, 0, `instrument must be guitar or piano, not "${head.instrument.value}"`);
  }
  if (!instrument) {
    const body = lines.slice(firstBody).join('\n');
    const hasTab = /(^|[\s|(])\d{1,2}\/\d{1,2}(?=$|[\s|)_])/m.test(body);
    const hasNames = /(^|[\s|(])[A-Ga-g](##|#|x|bb|b)?-?\d(?=$|[\s|)_])/m.test(body);
    instrument = hasTab || !hasNames ? 'guitar' : 'piano';
    if (!head.instrument) warn(0, 0, `No "instrument:" line, so this was read as ${instrument}`);
  }

  let bpm = 80;
  if (head.bpm) {
    const v = Number(head.bpm.value);
    if (Number.isFinite(v) && v >= 20 && v <= 400) bpm = v;
    else fail(head.bpm.line, 0, `bpm must be a number from 20 to 400, not "${head.bpm.value}"`);
  } else warn(0, 0, 'No "bpm:" line, so 80 bpm is used');

  let timeSig = [4, 4];
  if (head.time) {
    const m = /^(\d{1,2})\s*\/\s*(\d{1,2})$/.exec(head.time.value);
    if (m && Number(m[1]) >= 1 && Number(m[1]) <= 32 && [1, 2, 4, 8, 16, 32].includes(Number(m[2]))) timeSig = [Number(m[1]), Number(m[2])];
    else fail(head.time.line, 0, `time must look like 4/4 or 6/8, not "${head.time.value}"`);
  }

  let tuning = STANDARD_TUNING.slice();
  if (head.tuning) {
    const t = parseTuning(head.tuning.value);
    if (instrument !== 'guitar') warn(head.tuning.line, 0, 'tuning only matters for guitar; ignored');
    else if (t) tuning = t;
    else fail(head.tuning.line, 0, `tuning must be "standard", "drop d", or six notes low to high like "D2 A2 D3 G3 B3 E4"`);
  }

  let countInBars = 1;
  if (head.countin) {
    const v = Number(head.countin.value);
    if (Number.isInteger(v) && v >= 0 && v <= 8) countInBars = v;
    else fail(head.countin.line, 0, `countin must be a whole number of bars 0-8, not "${head.countin.value}"`);
  }

  let level;
  if (head.level) {
    const v = Number(head.level.value);
    if (Number.isFinite(v) && v >= 0) level = v;
    else fail(head.level.line, 0, `level must be a number, not "${head.level.value}"`);
  }

  const baseName = String(fileName).replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').trim();
  const title = head.title?.value || baseName || 'Untitled exercise';
  if (!head.title) warn(0, 0, `No "title:" line, so it is called "${title}"`);
  const tags = head.tags ? head.tags.value.split(',').map((s) => s.trim()).filter(Boolean) : [instrument];
  let id = forcedId || head.id?.value || slugify(title);
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)) {
    if (head.id) warn(head.id.line, 0, `id "${id}" has characters that can't go in a link; using "${slugify(id)}"`);
    id = slugify(id);
  }

  // ---- body ----
  const nStrings = tuning.length;
  const bar = beatsPerBar({ timeSig });
  const notes = [];
  const chords = [];
  const hints = [];
  const sections = [];
  let beat = 0;
  let barsSeen = 0;

  const readNote = (tok, lineNo, col, inChord) => {
    const tab = TAB_RE.exec(tok);
    if (tab) {
      if (instrument !== 'guitar') { fail(lineNo, col, `"${tok}" is a guitar string/fret, but this exercise is for piano; write a note name like E2`); return null; }
      const s = Number(tab[1]); const f = Number(tab[2]);
      if (s < 1 || s > nStrings) { fail(lineNo, col, `"${tok}": there is no string ${s} (strings are 1-${nStrings}, 1 = high e)`); return null; }
      if (f > MAX_FRET) { fail(lineNo, col, `"${tok}": fret ${f} is past fret ${MAX_FRET}`); return null; }
      return { midi: tuning[nStrings - s] + f, string: s, fret: f };
    }
    if (NOTE_RE.test(tok)) {
      const midi = nameToMidi(tok);
      if (midi == null) { fail(lineNo, col, `"${tok}" is outside the MIDI note range`); return null; }
      return { midi };
    }
    if (inChord && /^\[/.test(tok)) { fail(lineNo, col, `chord names can't go inside ( ); write [${tok.slice(1, -1)}] on its own`); return null; }
    const hint = /^r(_|$)/i.test(tok) ? '' : /^[A-Ga-g]/.test(tok) ? ' - a note needs an octave, like E2 or C#4' : '';
    fail(lineNo, col, `"${tok}" isn't a note${inChord ? '' : ', chord or rest'}${hint}`);
    return null;
  };

  for (let li = firstBody; li < lines.length; li++) {
    const lineNo = li + 1;
    const line = lines[li];
    if (isBlank(line)) continue;
    if (isDirective(line)) {
      const [, rawKey, value] = DIRECTIVE.exec(line);
      const k = rawKey.toLowerCase().replace(/[\s-]+/g, '');
      if (BODY_KEYS[k] === 'section') {
        if (!value) { fail(lineNo, 0, 'section needs a name, like "section: Verse"'); continue; }
        const prev = sections[sections.length - 1];
        if (prev && prev.endBeat == null) prev.endBeat = beat;
        sections.push({ name: value.slice(0, 40), startBeat: beat, endBeat: null, line: lineNo });
      } else if (BODY_KEYS[k] === 'text') {
        if (value) hints.push({ beat, text: value.slice(0, 120) });
      } else if (HEADER_KEYS[k]) {
        fail(lineNo, 0, `"${rawKey}" must come before the first bar${HEADER_KEYS[k] === 'bpm' ? ' (tempo changes are not supported)' : ''}`);
      } else warn(lineNo, 0, `unknown setting "${rawKey}" was ignored`);
      continue;
    }

    const tokens = tokenize(line);
    let barStart = beat; let barHasEvents = false; let barCol = 1;
    const closeBar = (col) => {
      if (!barHasEvents) return;
      barsSeen++;
      const len = beat - barStart;
      if (Math.abs(len - bar) > 1e-6) {
        warn(lineNo, barCol, `this bar adds up to ${+len.toFixed(3)} beats, but ${timeSig[0]}/${timeSig[1]} needs ${bar}`);
      }
      barStart = beat; barHasEvents = false; barCol = col;
    };
    for (const tk of tokens) {
      if (tk.bar) { closeBar(tk.col + 1); barCol = tk.col + 1; continue; }
      if (!barHasEvents) barCol = tk.col;
      barHasEvents = true;
      if (tk.unclosed) { fail(lineNo, tk.col, `"${tk.text}" is missing its closing "${tk.unclosed}"`); continue; }
      const t = tk.text;

      let m = /^r(?:_(.+))?$/i.exec(t);
      if (m) {
        const d = parseDur(m[1]);
        if (Number.isNaN(d)) { fail(lineNo, tk.col, `"${t}": length must be a number of beats like _2 or _0.5`); continue; }
        beat += d; continue;
      }

      m = /^\[([^\]]*)\](.*)$/.exec(t);
      if (m) {
        const sfx = /^([v^])?(?:_([^v^]+))?([v^])?$/.exec(m[2]);
        if (!sfx || (sfx[1] && sfx[3])) { fail(lineNo, tk.col, `"${t}": after the chord write a length like _2 (and optionally ^ for an up-strum)`); continue; }
        const strumChar = sfx[1] || sfx[3];
        const d = parseDur(sfx[2]);
        if (Number.isNaN(d)) { fail(lineNo, tk.col, `"${t}": length must be a number of beats like _2 or _0.5`); continue; }
        const name = m[1].trim();
        if (!name) { fail(lineNo, tk.col, '"[]" has no chord name in it'); continue; }
        const parsed = parseChordName(name);
        if (!parsed) { fail(lineNo, tk.col, `"${name}" isn't a chord name this app knows; write the notes instead, like (C4 E4 G4)`); continue; }
        const shape = instrument === 'guitar' ? chordShape(name, tuning) : pianoChord(name);
        if (!shape) { fail(lineNo, tk.col, `no playable ${instrument} shape found for "${name}"; write the notes instead`); continue; }
        const c = { beat, dur: d, name: shape.name, midis: shape.midis, strum: strumChar === '^' ? 'up' : 'down' };
        if (instrument === 'guitar') c.positions = shape.positions;
        chords.push(c);
        beat += d; continue;
      }

      m = /^\(([^)]*)\)(.*)$/.exec(t);
      if (m) {
        const sfx = /^(?:_(.+))?$/.exec(m[2]);
        const d = sfx ? parseDur(sfx[1]) : NaN;
        if (!sfx || Number.isNaN(d)) { fail(lineNo, tk.col, `"${t}": after ( ) write a length like _2`); continue; }
        const inner = m[1].trim().split(/\s+/).filter(Boolean);
        if (!inner.length) { fail(lineNo, tk.col, '"( )" has no notes in it'); continue; }
        const got = [];
        let offset = 1;
        for (const part of inner) {
          const col = tk.col + t.indexOf(part, offset);
          offset = t.indexOf(part, offset) + part.length;
          const nt = readNote(part, lineNo, col, true);
          if (!nt) continue;
          if (nt.string != null && got.some((g) => g.string === nt.string)) { fail(lineNo, col, `"${part}": string ${nt.string} is already used in this chord`); continue; }
          if (got.some((g) => g.midi === nt.midi)) { warn(lineNo, col, `"${part}" is already in this chord; played once`); continue; }
          got.push(nt);
        }
        for (const nt of got) notes.push({ beat, dur: d, ...nt, finger: null });
        beat += d; continue;
      }

      m = /^([^_]+)(?:_(.*))?$/.exec(t);
      if (!m) { fail(lineNo, tk.col, `"${t}" isn't a note, chord or rest`); continue; }
      const d = parseDur(m[2]);
      if (m && m[2] !== undefined && Number.isNaN(d)) {
        if (TAB_RE.test(m[1]) || NOTE_RE.test(m[1])) { fail(lineNo, tk.col, `"${t}": length must be a number of beats like _2 or _0.5`); continue; }
      }
      const nt = readNote(m[1], lineNo, tk.col, false);
      if (!nt) { if (!Number.isNaN(d)) beat += d; continue; }
      notes.push({ beat, dur: d, ...nt, finger: null });
      beat += d;
    }
    closeBar(1);
  }

  if (errors.length) {
    // One problem: the message is that problem. Several: a short headline, and details holds one line each
    // (the import screen prints the message, then details as a list).
    const lines = errors.length > 1 ? errors.map((e) => e.message) : [];
    if (!Object.keys(head).length && !notes.length && !chords.length) {
      throw new SongFormatError(`This doesn't look like a practice exercise (${errors[0].message}). ` +
        'An exercise has lines like "title: Open strings" and bars like | 6/0 6/0 6/0 6/0 |.', { errors, details: lines });
    }
    if (errors.length === 1) throw new SongFormatError(errors[0].message, { errors, details: [] });
    const first = errors[0];
    const at = `line ${first.line}${first.col ? `, column ${first.col}` : ''}`;
    const headline = errors.length >= MAX_ERRORS
      ? `This exercise has more than ${MAX_ERRORS} problems to fix, starting at ${at}; the first ${MAX_ERRORS} are listed.`
      : `This exercise has ${errors.length} problems to fix, starting at ${at}.`;
    throw new SongFormatError(headline, { errors, details: lines });
  }
  if (!notes.length && !chords.length) {
    throw new SongFormatError('There is nothing to play yet: add a bar like  | 6/0 6/0 6/0 6/0 |', { errors: [] });
  }
  if (!barsSeen) warn(0, 0, 'No bars found');

  let finalNotes = notes;
  if (instrument === 'guitar' && notes.some((n) => n.string == null)) {
    const r = assignGuitarTab(notes, { tuning });
    finalNotes = r.notes;
    if (r.shifted) warn(0, 0, `${r.shifted} note(s) were out of the guitar's range and moved by an octave`);
    if (r.dropped) warn(0, 0, `${r.dropped} note(s) could not fit on the guitar together and were left out`);
  }

  const end = Math.max(beat, songLengthBeats({ notes: finalNotes, chords }));
  const secs = sections.map((s, i) => ({ name: s.name, startBeat: s.startBeat, endBeat: s.endBeat ?? (i === sections.length - 1 ? end : sections[i + 1].startBeat) }))
    .filter((s, i) => {
      if (s.endBeat > s.startBeat) return true;
      warn(sections[i].line, 0, `section "${s.name}" has no bars in it and was left out`);
      return false;
    });

  const song = normalizeSong({
    id, title, artist: head.artist?.value || '', instrument, bpm, timeSig, countInBars,
    tuning: instrument === 'guitar' ? tuning : undefined,
    level, tags, source: 'import', sections: secs, notes: finalNotes, chords, text: hints,
  });
  if (level === undefined) delete song.level;
  const v = validateSong(song);
  if (!v.ok) throw new SongFormatError(`The exercise was read but isn't valid: ${v.errors[0]}`, { errors: [] });
  return { song, warnings };
}

