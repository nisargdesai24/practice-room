// Standard MIDI File importer (.mid / .midi / .kar, also RIFF-wrapped .rmi).
// Format 0 and 1 (format 2 is read like 1). Running status, velocity-0 note-offs, tempo and time signature
// meta events, markers (-> sections). Each track/channel pair with notes is a "part"; the part with the most
// notes is used unless opts.part says otherwise. Drums (channel 10) are never picked automatically.

import {
  STANDARD_TUNING, assignGuitarTab, foldToRange, normalizeSong, validateSong, slugify, SongFormatError,
} from '../model.js';

const GRID = 48;          // onsets of unquantized files snap to 1/48 beat
const CLUSTER = 2 / GRID; // notes this close together are one strum/chord

function str(b, o, n) { let s = ''; for (let i = 0; i < n && o + i < b.length; i++) s += String.fromCharCode(b[o + i]); return s; }
const be32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const be16 = (b, o) => (b[o] << 8) | b[o + 1];

function decodeText(bytes) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim(); } catch { return new TextDecoder('latin1').decode(bytes).trim(); }
}

function parseTrack(b, start, end, index, warnings) {
  const events = [];
  let p = start; let tick = 0; let running = 0;
  const vlq = () => {
    let v = 0;
    for (let k = 0; k < 4; k++) {
      if (p >= end) throw new RangeError('eof');
      const c = b[p++];
      v = (v << 7) | (c & 0x7f);
      if (!(c & 0x80)) return v;
    }
    throw new RangeError('vlq');
  };
  try {
    while (p < end) {
      tick += vlq();
      if (p >= end) break;
      let status = b[p];
      if (status === 0xff) {
        const type = b[p + 1]; p += 2;
        const len = vlq();
        events.push({ tick, meta: type, data: b.subarray(p, Math.min(end, p + len)) });
        p += len;
        if (type === 0x2f) break;
        continue;
      }
      if (status === 0xf0 || status === 0xf7) { p++; p += vlq(); continue; }
      if (status >= 0xf1) { warnings.push(`Track ${index + 1} has an unexpected system message; the rest of that track was skipped`); break; }
      if (status & 0x80) { running = status; p++; } else if (running) status = running;
      else { warnings.push(`Track ${index + 1} is damaged; the rest of that track was skipped`); break; }
      const type = status & 0xf0; const ch = status & 0x0f;
      if (type === 0xc0 || type === 0xd0) {
        const d1 = b[p++];
        if (type === 0xc0) events.push({ tick, program: d1, ch });
        continue;
      }
      const d1 = b[p++]; const d2 = b[p++];
      if (p > end) break;
      if (type === 0x90 && d2 > 0) events.push({ tick, on: true, key: d1, vel: d2, ch });
      else if (type === 0x80 || type === 0x90) events.push({ tick, off: true, key: d1, ch });
    }
  } catch {
    warnings.push(`Track ${index + 1} ends unexpectedly; it was read as far as possible`);
  }
  return { events, endTick: tick };
}

/** Low-level read: { format, division, tracks: [{ events, endTick }] }. */
export function readSMF(bytes, warnings = []) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let off = 0;
  if (str(b, 0, 4) === 'RIFF' && str(b, 8, 4) === 'RMID') {
    for (let p = 12; p + 8 <= b.length; p += 8 + (((b[p + 4] | (b[p + 5] << 8) | (b[p + 6] << 16) | (b[p + 7] << 24)) >>> 0) + 1 & ~1)) {
      if (str(b, p, 4) === 'data') { off = p + 8; break; }
    }
  }
  if (str(b, off, 4) !== 'MThd') throw new SongFormatError("This isn't a MIDI file (its MThd header is missing).");
  const hlen = be32(b, off + 4);
  const format = be16(b, off + 8);
  const ntrks = be16(b, off + 10);
  const division = be16(b, off + 12);
  if (format > 2) throw new SongFormatError(`This MIDI file uses format ${format}, which isn't a standard MIDI file format.`);
  if (format === 2) warnings.push('This is a format-2 MIDI file (separate patterns); its tracks were read as if played together');
  if (!(division & 0x8000) && division === 0) throw new SongFormatError('This MIDI file is damaged (its timing resolution is 0).');
  let p = off + 8 + hlen;
  const tracks = [];
  while (p + 8 <= b.length && tracks.length < Math.max(ntrks, 1) + 64) {
    const id = str(b, p, 4); const len = be32(b, p + 4);
    let end = p + 8 + len;
    if (end > b.length) { warnings.push('The file seems to be cut off; the last track was read as far as possible'); end = b.length; }
    if (id === 'MTrk') tracks.push(parseTrack(b, p + 8, end, tracks.length, warnings));
    p = end;
  }
  if (!tracks.length) throw new SongFormatError('This MIDI file has no tracks.');
  return { format, division, tracks };
}

/**
 * Parse a MIDI file. Options: part (index into the returned parts), instrument ('guitar' | 'piano'),
 * fileName, title. Returns { song, warnings, parts, part }.
 */
export function parseMidi(bytes, opts = {}) {
  const warnings = [];
  const smf = readSMF(bytes, warnings);
  const smpte = (smf.division & 0x8000) !== 0;
  const tpq = smpte ? 0 : smf.division;

  const tempos = []; const times = []; const markers = [];
  let seqName = '';
  const parts = [];
  smf.tracks.forEach((tr, ti) => {
    let name = '';
    const programs = new Map();
    const open = new Map();
    const byCh = new Map();
    for (const ev of tr.events) {
      if (ev.meta != null) {
        if (ev.meta === 0x51 && ev.data.length >= 3) tempos.push({ tick: ev.tick, us: (ev.data[0] << 16) | (ev.data[1] << 8) | ev.data[2] });
        else if (ev.meta === 0x58 && ev.data.length >= 2) times.push({ tick: ev.tick, ts: [ev.data[0], 2 ** ev.data[1]] });
        else if (ev.meta === 0x03 && !name) name = decodeText(ev.data);
        else if (ev.meta === 0x06) { const t = decodeText(ev.data); if (t) markers.push({ tick: ev.tick, name: t }); }
        continue;
      }
      if (ev.program != null) { if (!programs.has(ev.ch)) programs.set(ev.ch, ev.program); continue; }
      const k = `${ev.ch}:${ev.key}`;
      if (ev.on) {
        if (!open.has(k)) open.set(k, []);
        open.get(k).push(ev);
      } else {
        const q = open.get(k);
        if (q && q.length) {
          const on = q.shift(); // first on, first off: overlapping repeats of one key end in order
          if (!byCh.has(ev.ch)) byCh.set(ev.ch, []);
          byCh.get(ev.ch).push({ start: on.tick, end: ev.tick, key: ev.key, vel: on.vel });
        }
      }
    }
    let hanging = 0;
    for (const [k, q] of open) {
      const ch = Number(k.split(':')[0]);
      for (const on of q) {
        hanging++;
        if (!byCh.has(ch)) byCh.set(ch, []);
        byCh.get(ch).push({ start: on.tick, end: Math.max(on.tick + 1, tr.endTick), key: on.key, vel: on.vel });
      }
    }
    if (hanging) warnings.push(`${hanging} note(s) in track ${ti + 1} never ended; they were stopped at the end of the track`);
    // Track 0's name is the song title in format 0 and in a format-1 tempo track; otherwise it names an instrument.
    if (ti === 0 && name && (smf.format === 0 || byCh.size === 0)) seqName = name;
    const chans = [...byCh.keys()].sort((a, b) => a - b);
    for (const ch of chans) {
      const notes = byCh.get(ch);
      const program = programs.get(ch) ?? null;
      const label = (name || `Track ${ti + 1}`) + (chans.length > 1 || !name ? ` (channel ${ch + 1})` : '');
      const drums = ch === 9;
      const guitar = !drums && ((program != null && program >= 24 && program <= 31) || /guit|gtr/i.test(name));
      parts.push({
        index: parts.length, name: label, track: ti, channel: ch + 1, program, notes: notes.length, drums,
        instrument: guitar ? 'guitar' : 'piano', lowest: Math.min(...notes.map((n) => n.key)), highest: Math.max(...notes.map((n) => n.key)),
        _notes: notes,
      });
    }
  });

  const publicParts = parts.map(({ _notes, ...rest }) => rest);
  if (!parts.length) throw new SongFormatError('This MIDI file has no notes in it.');
  let part;
  if (opts.part != null) {
    part = parts[opts.part];
    if (!part) throw new SongFormatError(`There is no part ${Number(opts.part) + 1} in this file.`);
    if (part.drums) throw new SongFormatError(`"${part.name}" is a drum part; pick a part with notes to play.`);
  } else {
    const melodic = parts.filter((x) => !x.drums);
    if (!melodic.length) throw new SongFormatError('This MIDI file only has drums in it.');
    part = melodic.reduce((a, x) => (x.notes > a.notes ? x : a));
    if (melodic.length > 1) warnings.push(`This file has ${melodic.length} parts; "${part.name}" (the one with the most notes) was used`);
  }

  tempos.sort((a, b) => a.tick - b.tick);
  times.sort((a, b) => a.tick - b.tick);
  let bpm = tempos.length ? Math.round((60e6 / tempos[0].us) * 10) / 10 : 120;
  if (!(bpm >= 20 && bpm <= 400)) { warnings.push(`The file's tempo (${bpm} bpm) is out of range; 120 bpm is used`); bpm = 120; }
  if (!tempos.length && !smpte) warnings.push('The file has no tempo, so 120 bpm is used');
  const distinct = new Set(tempos.map((t) => t.us));
  if (distinct.size > 1) warnings.push(`The tempo changes ${distinct.size - 1} time(s) in this file; the first tempo (${bpm} bpm) is used throughout`);
  const timeSig = times.length && times[0].ts[0] >= 1 && times[0].ts[0] <= 32 && [1, 2, 4, 8, 16, 32].includes(times[0].ts[1]) ? times[0].ts : [4, 4];
  if (new Set(times.map((t) => t.ts.join('/'))).size > 1) warnings.push('The time signature changes; bar lines follow the first one');

  let toBeat;
  if (smpte) {
    const fps = 256 - (smf.division >> 8); const tpf = smf.division & 0xff;
    bpm = 120;
    warnings.push('This MIDI file is timed in SMPTE frames; it was converted at 120 bpm');
    toBeat = (tick) => (tick / (fps * tpf)) * 2; // seconds * (120 / 60)
  } else toBeat = (tick) => tick / tpq;

  let raw = part._notes.map((n) => ({ beat: toBeat(n.start), end: toBeat(n.end), midi: n.key }));
  const onGrid = raw.every((n) => Math.abs(n.beat * GRID - Math.round(n.beat * GRID)) < 1e-6);
  if (!onGrid) {
    // Played-in files: snap to a fine grid and treat near-simultaneous notes as one chord.
    const snap = (x) => Math.round(x * GRID) / GRID;
    raw = raw.map((n) => ({ ...n, beat: snap(n.beat), end: snap(n.end) })).sort((a, b) => a.beat - b.beat);
    let groupStart = -Infinity;
    for (const n of raw) {
      if (n.beat - groupStart <= CLUSTER + 1e-9) n.beat = groupStart; else groupStart = n.beat;
    }
    warnings.push('The timing was tidied to the nearest 1/48 beat (the file looks played-in rather than written)');
  }
  const seen = new Set();
  let notes = [];
  for (const n of raw.sort((a, b) => a.beat - b.beat || a.midi - b.midi)) {
    const k = `${Math.round(n.beat * 1e4)}|${n.midi}`;
    if (seen.has(k)) continue;
    seen.add(k);
    notes.push({ beat: n.beat, dur: Math.max(n.end - n.beat, 1 / GRID), midi: n.midi, finger: null });
  }

  const instrument = opts.instrument || part.instrument;
  let tuning;
  if (instrument === 'guitar') {
    tuning = STANDARD_TUNING.slice();
    const r = assignGuitarTab(notes, { tuning });
    notes = r.notes;
    if (r.shifted) warnings.push(`${r.shifted} note(s) were out of the guitar's range and moved by an octave`);
    if (r.dropped) warnings.push(`${r.dropped} note(s) could not fit on the guitar together and were left out`);
  } else {
    const r = foldToRange(notes);
    notes = r.notes;
    if (r.shifted) warnings.push(`${r.shifted} note(s) were outside the piano's range and moved by an octave`);
  }
  if (!notes.length) throw new SongFormatError(`"${part.name}" has no notes that can be played.`);

  const end = Math.max(...notes.map((n) => n.beat + n.dur));
  const marks = markers.map((m) => ({ name: m.name.slice(0, 40), beat: toBeat(m.tick) })).sort((a, b) => a.beat - b.beat)
    .filter((m, i, a) => m.beat < end && (i === 0 || m.beat - a[i - 1].beat > 1e-6));
  const sections = marks.map((m, i) => ({ name: m.name, startBeat: m.beat, endBeat: i + 1 < marks.length ? marks[i + 1].beat : end }));

  const fileBase = String(opts.fileName || '').replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').trim();
  const title = opts.title || (seqName && !/^(untitled|track ?\d*|sequence ?\d*)$/i.test(seqName) ? seqName : '') || fileBase || 'Imported MIDI';
  const song = normalizeSong({
    id: slugify(title), title, artist: '', instrument, bpm, timeSig, countInBars: 1, tuning,
    tags: [instrument, 'imported'], source: 'import', sections, notes, chords: [], text: [],
  });
  const v = validateSong(song);
  if (!v.ok) throw new SongFormatError(`The MIDI file was read but the result isn't valid: ${v.errors[0]}`);
  return { song, warnings, parts: publicParts, part: part.index };
}

export async function importMidi(bytes, opts = {}) {
  return parseMidi(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), opts);
}
