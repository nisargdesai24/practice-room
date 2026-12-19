// MusicXML importer: .musicxml / .xml (plain) and .mxl (zipped).
// Reads partwise and timewise scores: divisions, <chord/>, rests, ties, <backup>/<forward>, voices, tempo,
// time signature, tab <string>/<fret> (string 1 = highest, same as ours), repeats with 1st/2nd endings,
// rehearsal marks (-> sections) and words (-> hints).

import {
  STANDARD_TUNING, MAX_FRET, assignGuitarTab, foldToRange, playbackOrder, normalizeSong, validateSong,
  slugify, SongFormatError,
} from '../model.js';

// ---------- zip (.mxl) ----------

const u16 = (b, o) => b[o] | (b[o + 1] << 8);
const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;

/** Entries of a zip file from its central directory: [{ name, method, size, compSize, crc, offset, flags }]. */
export function listZip(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 65535); i--) {
    if (u32(b, i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new SongFormatError('This zip file is damaged (its table of contents is missing).');
  const count = u16(b, eocd + 10);
  let p = u32(b, eocd + 16);
  const entries = [];
  const dec = new TextDecoder('utf-8');
  for (let k = 0; k < count; k++) {
    if (p + 46 > b.length || u32(b, p) !== 0x02014b50) throw new SongFormatError('This zip file is damaged (bad directory entry).');
    const nameLen = u16(b, p + 28); const extraLen = u16(b, p + 30); const commentLen = u16(b, p + 32);
    const e = {
      flags: u16(b, p + 8), method: u16(b, p + 10), crc: u32(b, p + 16), compSize: u32(b, p + 20),
      size: u32(b, p + 24), offset: u32(b, p + 42), name: dec.decode(b.subarray(p + 46, p + 46 + nameLen)),
    };
    entries.push(e);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function pump(ds, data) {
  const stream = new Blob([data]).stream().pipeThrough(ds);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// Raw deflate. Browsers without 'deflate-raw' (Chrome < 103) still have 'gzip', so the raw stream is wrapped
// in a gzip header + the CRC and size the zip directory already gives us.
async function inflateRaw(data, crc, size) {
  if (typeof DecompressionStream === 'undefined') {
    throw new SongFormatError("This browser can't unpack .mxl files. Update it, or export uncompressed MusicXML (.musicxml) instead.");
  }
  let ds = null;
  try { ds = new DecompressionStream('deflate-raw'); } catch { ds = null; }
  if (ds) return pump(ds, data);
  const gz = new Uint8Array(10 + data.length + 8);
  gz.set([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 255]);
  gz.set(data, 10);
  const t = 10 + data.length;
  [crc, size].forEach((v, k) => { for (let j = 0; j < 4; j++) gz[t + k * 4 + j] = (v >>> (8 * j)) & 255; });
  return pump(new DecompressionStream('gzip'), gz);
}

export async function readZipEntry(bytes, entry) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (entry.flags & 1) throw new SongFormatError('This zip file is password-protected, so it cannot be read.');
  if (entry.compSize === 0xffffffff || entry.offset === 0xffffffff) throw new SongFormatError('This zip file is too large to read here.');
  if (entry.size > 200 * 1024 * 1024) throw new SongFormatError('The score inside this file is too large to read here.');
  const p = entry.offset;
  if (u32(b, p) !== 0x04034b50) throw new SongFormatError(`This zip file is damaged ("${entry.name}" is missing).`);
  const start = p + 30 + u16(b, p + 26) + u16(b, p + 28);
  const data = b.subarray(start, start + entry.compSize);
  if (entry.method === 0) return data.slice();
  if (entry.method !== 8) throw new SongFormatError(`"${entry.name}" uses a zip compression this app can't read.`);
  try {
    return await inflateRaw(data, entry.crc, entry.size);
  } catch (e) {
    if (e instanceof SongFormatError) throw e;
    throw new SongFormatError(`This .mxl file is damaged ("${entry.name}" could not be unpacked).`);
  }
}

/** Find and decode the score inside a .mxl. */
export async function mxlToXml(bytes) {
  const entries = listZip(bytes);
  const byName = new Map(entries.map((e) => [e.name, e]));
  let target = null;
  const container = byName.get('META-INF/container.xml');
  if (container) {
    const xml = decodeXmlBytes(await readZipEntry(bytes, container));
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    const root = [...doc.getElementsByTagName('rootfile')].map((r) => r.getAttribute('full-path'))
      .find((pth) => pth && byName.has(pth) && !/\.(pdf|png|jpe?g)$/i.test(pth));
    if (root) target = byName.get(root);
  }
  if (!target) target = entries.find((e) => !e.name.startsWith('META-INF/') && /\.(musicxml|xml)$/i.test(e.name));
  if (!target) throw new SongFormatError('No MusicXML score was found inside this .mxl file.');
  return decodeXmlBytes(await readZipEntry(bytes, target));
}

/** Bytes -> string, honouring a BOM or the encoding named in the XML declaration. */
export function decodeXmlBytes(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b.subarray(2));
  if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b.subarray(2));
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return new TextDecoder('utf-8').decode(b.subarray(3));
  const head = String.fromCharCode(...b.subarray(0, 200));
  const enc = /<\?xml[^>]*encoding\s*=\s*["']([A-Za-z0-9._-]+)["']/.exec(head)?.[1];
  if (enc && !/^utf-?8$/i.test(enc)) {
    try { return new TextDecoder(enc).decode(b); } catch { /* unknown label: fall through to UTF-8 */ }
  }
  return new TextDecoder('utf-8').decode(b);
}

// ---------- XML helpers ----------

const kids = (el, name) => (el ? [...el.children].filter((c) => c.localName === name) : []);
const kid = (el, name) => (el ? [...el.children].find((c) => c.localName === name) || null : null);
const txt = (el, name) => {
  const k = name ? kid(el, name) : el;
  return k ? k.textContent.trim() : '';
};
const num = (s) => {
  const v = parseFloat(String(s).replace(/[^0-9.+-]/g, ''));
  return Number.isFinite(v) ? v : NaN;
};
const STEP = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const UNIT_BEATS = { maxima: 32, long: 16, breve: 8, whole: 4, half: 2, quarter: 1, eighth: 0.5, '16th': 0.25, '32nd': 0.125, '64th': 0.0625 };

function readDoc(xmlText) {
  if (typeof DOMParser === 'undefined') throw new SongFormatError('MusicXML import needs a browser.');
  const doc = new DOMParser().parseFromString(String(xmlText), 'application/xml');
  const perr = doc.getElementsByTagName('parsererror')[0] || doc.getElementsByTagNameNS('*', 'parsererror')[0];
  if (perr) {
    const why = (perr.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 140);
    throw new SongFormatError(`This file isn't valid XML, so it can't be read${why ? ` (${why})` : ''}.`);
  }
  const root = doc.documentElement;
  if (!root || (root.localName !== 'score-partwise' && root.localName !== 'score-timewise')) {
    throw new SongFormatError(`This XML file isn't a MusicXML score (it starts with <${root?.localName || '?'}>).`);
  }
  return root;
}

// part id -> list of { el: element holding the measure's music, attrs: the <measure> element }
function partMeasures(root) {
  const map = new Map();
  if (root.localName === 'score-partwise') {
    for (const p of kids(root, 'part')) map.set(p.getAttribute('id') || `P${map.size + 1}`, kids(p, 'measure').map((m) => ({ el: m, attrs: m })));
  } else {
    for (const m of kids(root, 'measure')) {
      for (const p of kids(m, 'part')) {
        const id = p.getAttribute('id') || 'P1';
        if (!map.has(id)) map.set(id, []);
        map.get(id).push({ el: p, attrs: m });
      }
    }
  }
  return map;
}

function describeParts(root, measuresByPart) {
  const info = new Map();
  for (const sp of kids(kid(root, 'part-list'), 'score-part')) {
    const id = sp.getAttribute('id');
    info.set(id, {
      name: txt(sp, 'part-name') || txt(kid(sp, 'score-instrument'), 'instrument-name'),
      program: num(txt(kid(sp, 'midi-instrument'), 'midi-program')),
    });
  }
  const parts = [];
  for (const [id, measures] of measuresByPart) {
    let notes = 0; let tab = false;
    for (const m of measures) {
      for (const n of kids(m.el, 'note')) {
        if (kid(n, 'pitch') && !kid(n, 'grace') && !kid(n, 'cue')) notes++;
        if (!tab && kid(kid(kid(n, 'notations'), 'technical'), 'fret')) tab = true;
      }
      if (!tab && kids(m.el, 'attributes').some((a) => kids(a, 'staff-details').some((sd) => kid(sd, 'staff-tuning')))) tab = true;
    }
    const meta = info.get(id) || {};
    const name = meta.name || `Part ${parts.length + 1}`;
    const guitar = tab || /guit|gtr/i.test(name) || (meta.program >= 25 && meta.program <= 32);
    parts.push({ index: parts.length, id, name, notes, hasTab: tab, instrument: guitar ? 'guitar' : 'piano' });
  }
  return parts;
}

function scoreTitle(root) {
  const work = txt(kid(kid(root, 'work'), 'work-title'));
  if (work) return work;
  const mv = txt(kid(root, 'movement-title'));
  if (mv) return mv;
  for (const c of kids(root, 'credit')) {
    if (txt(c, 'credit-type') === 'title') { const w = kids(c, 'credit-words').map((x) => x.textContent.trim()).join(' ').trim(); if (w) return w; }
  }
  return '';
}

function scoreArtist(root) {
  const creators = kids(kid(root, 'identification'), 'creator');
  const pick = (type) => creators.find((c) => c.getAttribute('type') === type)?.textContent.trim();
  return pick('composer') || pick('artist') || pick('arranger') || '';
}

// ---------- measures ----------

function parseMeasures(measures, warnings) {
  const st = { divisions: 1, transpose: 0, tuning: null, capo: 0, tabStaves: new Set(), timeSig: null, timeChanges: 0 };
  let grace = 0; let unpitched = 0; let dead = 0; let jumps = false;
  const out = [];
  for (const m of measures) {
    const M = {
      notes: [], tempos: [], marks: [], words: [], len: 0, implicit: m.attrs.getAttribute('implicit') === 'yes',
      repeatStart: false, repeatEnd: 0, endingStart: null, endingStop: false,
    };
    let pos = 0; let maxPos = 0; let lastOnset = 0;
    const dur = (el) => { const d = num(txt(el, 'duration')); return Number.isFinite(d) && d > 0 ? d / st.divisions : 0; };
    for (const el of m.el.children) {
      switch (el.localName) {
        case 'attributes': {
          const d = num(txt(el, 'divisions'));
          if (d > 0) st.divisions = d;
          const time = kid(el, 'time');
          if (time && kid(time, 'beats')) {
            const beats = txt(time, 'beats').split('+').reduce((a, x) => a + (num(x) || 0), 0);
            const type = num(txt(time, 'beat-type'));
            if (beats > 0 && type > 0) {
              const ts = [Math.round(beats), Math.round(type)];
              if (!st.timeSig) st.timeSig = ts;
              else if (ts[0] !== st.timeSig[0] || ts[1] !== st.timeSig[1]) st.timeChanges++;
            }
          }
          for (const tr of kids(el, 'transpose')) {
            const staff = tr.getAttribute('number');
            if (staff && staff !== '1') continue;
            st.transpose = (num(txt(tr, 'chromatic')) || 0) + 12 * (num(txt(tr, 'octave-change')) || 0);
          }
          for (const clef of kids(el, 'clef')) if (txt(clef, 'sign').toUpperCase() === 'TAB') st.tabStaves.add(clef.getAttribute('number') || '1');
          for (const sd of kids(el, 'staff-details')) {
            const tunings = kids(sd, 'staff-tuning');
            if (tunings.length) {
              st.tabStaves.add(sd.getAttribute('number') || '1');
              const lines = num(txt(sd, 'staff-lines')) || tunings.length;
              const t = new Array(lines).fill(null);
              for (const tu of tunings) {
                const line = num(tu.getAttribute('line'));
                const step = STEP[txt(tu, 'tuning-step').toUpperCase()];
                const oct = num(txt(tu, 'tuning-octave'));
                if (line >= 1 && line <= lines && step != null && Number.isFinite(oct)) {
                  t[line - 1] = (oct + 1) * 12 + step + Math.round(num(txt(tu, 'tuning-alter')) || 0);
                }
              }
              if (t.every((x) => x != null)) st.tuning = t; // line 1 = lowest string, same order as ours
            }
            const capo = num(txt(sd, 'capo'));
            if (capo >= 0 && capo <= 12) st.capo = capo;
          }
          break;
        }
        case 'note': {
          if (kid(el, 'grace')) { grace++; break; }
          const isChord = !!kid(el, 'chord');
          const d = dur(el);
          const onset = isChord ? lastOnset : pos;
          if (!isChord) { lastOnset = pos; pos += d; maxPos = Math.max(maxPos, pos); }
          if (kid(el, 'rest') || kid(el, 'cue')) break;
          const p = kid(el, 'pitch');
          if (!p) { if (kid(el, 'unpitched')) unpitched++; break; }
          if (txt(el, 'notehead') === 'x') { dead++; break; } // dead/muted note: no pitch to listen for
          const step = STEP[txt(p, 'step').toUpperCase()];
          const oct = num(txt(p, 'octave'));
          if (step == null || !Number.isFinite(oct)) break;
          const midi = (oct + 1) * 12 + step + Math.round(num(txt(p, 'alter')) || 0) + st.transpose;
          const ties = [...kids(el, 'tie'), ...kids(kid(el, 'notations'), 'tied')].map((t) => t.getAttribute('type'));
          const tech = kid(kid(el, 'notations'), 'technical');
          const s = num(txt(tech, 'string')); const f = num(txt(tech, 'fret'));
          M.notes.push({
            onset, dur: d, midi, voice: txt(el, 'voice') || '1', staff: txt(el, 'staff') || '1',
            string: Number.isInteger(s) ? s : null, fret: Number.isInteger(f) ? f : null,
            tieStart: ties.includes('start') || ties.includes('continue'), tieStop: ties.includes('stop') || ties.includes('continue'),
          });
          break;
        }
        case 'backup': pos = Math.max(0, pos - dur(el)); break;
        case 'forward': pos += dur(el); maxPos = Math.max(maxPos, pos); break;
        case 'direction': {
          const at = pos + (num(txt(el, 'offset')) / st.divisions || 0);
          for (const dt of kids(el, 'direction-type')) {
            for (const r of kids(dt, 'rehearsal')) if (r.textContent.trim()) M.marks.push({ pos: at, name: r.textContent.trim() });
            for (const w of kids(dt, 'words')) if (w.textContent.trim()) M.words.push({ pos: at, text: w.textContent.trim() });
            const mt = kid(dt, 'metronome');
            if (mt && kid(mt, 'per-minute') && !kid(mt, 'beat-unit-change')) {
              const unit = UNIT_BEATS[txt(mt, 'beat-unit')] ?? 1;
              const dots = kids(mt, 'beat-unit-dot').length;
              const bpmQ = num(txt(mt, 'per-minute')) * unit * (2 - 1 / 2 ** dots);
              if (bpmQ > 0) M.tempos.push({ pos: at, bpm: bpmQ, prio: 1 });
            }
          }
          const snd = kid(el, 'sound');
          if (snd) {
            const tp = num(snd.getAttribute('tempo'));
            if (tp > 0) M.tempos.push({ pos: at, bpm: tp, prio: 0 });
            if (['dacapo', 'dalsegno', 'tocoda'].some((a) => snd.hasAttribute(a))) jumps = true;
          }
          break;
        }
        case 'sound': {
          const tp = num(el.getAttribute('tempo'));
          if (tp > 0) M.tempos.push({ pos, bpm: tp, prio: 0 });
          if (['dacapo', 'dalsegno', 'tocoda'].some((a) => el.hasAttribute(a))) jumps = true;
          break;
        }
        case 'barline': {
          const rep = kid(el, 'repeat');
          if (rep?.getAttribute('direction') === 'forward') M.repeatStart = true;
          if (rep?.getAttribute('direction') === 'backward') M.repeatEnd = Math.max(2, Math.round(num(rep.getAttribute('times')) || 2));
          const end = kid(el, 'ending');
          if (end) {
            const type = end.getAttribute('type');
            if (type === 'start') M.endingStart = (end.getAttribute('number') || '1').split(/[\s,]+/).map(Number).filter((x) => x > 0);
            if (type === 'stop' || type === 'discontinue') M.endingStop = true;
          }
          break;
        }
        default: break;
      }
    }
    const barLen = st.timeSig ? (st.timeSig[0] * 4) / st.timeSig[1] : 4;
    M.len = maxPos > 1e-9 ? maxPos : barLen;
    M.fullLen = barLen;
    out.push(M);
  }
  if (grace) warnings.push(`${grace} grace note(s) were skipped`);
  if (unpitched) warnings.push(`${unpitched} percussion note(s) were skipped`);
  if (dead) warnings.push(`${dead} dead (muted) note(s) were skipped`);
  if (jumps) warnings.push('D.C./D.S./coda jumps are not followed; repeats and 1st/2nd endings are');
  if (st.timeChanges) warnings.push(`The time signature changes ${st.timeChanges} time(s); bar lines follow the first one`);
  return { measures: out, st };
}

/**
 * Parse a MusicXML string. Options:
 *   part: index or id of the part (default: the first part with notes)
 *   voice: 'main' (default: voice 1 / the lowest voice of the top staff), 'all', or a voice number
 *   instrument: 'guitar' | 'piano' (default: guessed from tab, part name and MIDI program)
 *   expandRepeats: true
 * Returns { song, warnings, parts, voices }.
 */
export function parseMusicXML(xmlText, opts = {}) {
  const warnings = [];
  const root = readDoc(xmlText);
  const byPart = partMeasures(root);
  const parts = describeParts(root, byPart);
  if (!parts.length) throw new SongFormatError('This MusicXML file has no parts in it.');

  let part;
  if (opts.part != null) {
    part = typeof opts.part === 'number' ? parts[opts.part] : parts.find((p) => p.id === opts.part);
    if (!part) throw new SongFormatError(`There is no part ${typeof opts.part === 'number' ? opts.part + 1 : `"${opts.part}"`} in this file.`);
  } else part = parts.find((p) => p.notes > 0);
  if (!part || !part.notes) throw new SongFormatError(part ? `The part "${part.name}" has no notes.` : 'No notes were found in this MusicXML file.');

  const { measures, st } = parseMeasures(byPart.get(part.id), warnings);
  const timeSig = st.timeSig || [4, 4];
  const barLen = (timeSig[0] * 4) / timeSig[1];

  // Endings run from their start bar to their stop bar.
  let current = null;
  for (const M of measures) {
    if (M.endingStart) current = M.endingStart;
    M.endings = current;
    if (M.endingStop) current = null;
  }
  const order = opts.expandRepeats === false ? measures.map((_, i) => i)
    : playbackOrder(measures.map((M) => ({ repeatStart: M.repeatStart, repeatEnd: M.repeatEnd, endings: M.endings })));

  // A short first bar is a pickup: pad it so that bar 1 starts on a bar line of the highway.
  const first = measures[0];
  let offset = first && measures.length > 1 && (first.implicit || first.len < barLen - 1e-6) ? Math.max(0, barLen - first.len) : 0;
  let all = []; const tempos = []; const marks = []; const words = [];
  for (const idx of order) {
    const M = measures[idx];
    for (const n of M.notes) all.push({ ...n, onset: offset + n.onset });
    for (const t of M.tempos) tempos.push({ ...t, pos: offset + t.pos });
    for (const k of M.marks) marks.push({ ...k, pos: offset + k.pos });
    for (const w of M.words) words.push({ ...w, pos: offset + w.pos });
    offset += M.len;
  }
  const songEnd = offset;

  // Ties: extend the first note instead of adding a new one.
  all.sort((a, b) => a.onset - b.onset);
  const open = new Map();
  const merged = [];
  for (const n of all) {
    const key = `${n.staff}|${n.voice}|${n.midi}`;
    const o = open.get(key);
    if (n.tieStop && o && Math.abs(o.onset + o.dur - n.onset) < 1e-3) {
      o.dur += n.dur;
      if (o.string == null && n.string != null) { o.string = n.string; o.fret = n.fret; }
      if (!n.tieStart) open.delete(key);
      continue;
    }
    if (n.tieStart) open.set(key, n); else open.delete(key);
    merged.push(n);
  }
  all = merged;

  // Voices. Tab staves only lend their string/fret to the notation notes.
  const tabOnly = all.every((n) => st.tabStaves.has(n.staff));
  const music = tabOnly ? all : all.filter((n) => !st.tabStaves.has(n.staff));
  const voiceCounts = {};
  for (const n of music) voiceCounts[n.voice] = (voiceCounts[n.voice] || 0) + 1;
  const voices = Object.keys(voiceCounts).sort((a, b) => num(a) - num(b)).map((v) => ({ voice: v, notes: voiceCounts[v] }));
  let chosen;
  const want = opts.voice == null ? 'main' : String(opts.voice);
  if (want === 'all') chosen = music;
  else if (want === 'main') {
    const topStaff = music.map((n) => n.staff).sort((a, b) => num(a) - num(b))[0];
    const v = music.filter((n) => n.staff === topStaff).map((n) => n.voice).sort((a, b) => num(a) - num(b))[0];
    chosen = music.filter((n) => n.staff === topStaff && n.voice === v);
  } else {
    chosen = music.filter((n) => n.voice === want);
    if (!chosen.length) throw new SongFormatError(`Voice ${want} has no notes in this part.`);
  }
  const left = music.length - chosen.length;
  if (left > 0) warnings.push(`Only one voice was imported; ${left} note(s) in other voices or staves were left out (choose "all voices" to include them)`);

  const key = (x) => Math.round(x * 1e4);
  if (!tabOnly) {
    const tabbed = new Map();
    for (const n of all) {
      if (n.string == null) continue;
      const k = key(n.onset);
      if (!tabbed.has(k)) tabbed.set(k, []);
      tabbed.get(k).push(n);
    }
    for (const n of chosen) {
      if (n.string != null) continue;
      const pool = tabbed.get(key(n.onset)) || [];
      const match = pool.find((t) => !t.used && t.midi === n.midi) || pool.find((t) => !t.used && ((t.midi - n.midi) % 12 + 12) % 12 === 0);
      if (match) { match.used = true; n.string = match.string; n.fret = match.fret; }
    }
  }
  const seen = new Set();
  chosen = chosen.filter((n) => { const k = `${key(n.onset)}|${n.midi}`; if (seen.has(k)) return false; seen.add(k); return true; });

  const instrument = opts.instrument || part.instrument;
  let notes;
  let tuning;
  if (instrument === 'guitar') {
    tuning = STANDARD_TUNING.slice();
    let useTab = true;
    if (st.tuning) {
      if (st.tuning.length === 6) tuning = st.tuning.slice();
      else { useTab = false; warnings.push(`The tab is for a ${st.tuning.length}-string instrument; notes were placed on a 6-string guitar instead`); }
    }
    if (st.capo) {
      tuning = tuning.map((m) => m + st.capo);
      warnings.push(`Capo on fret ${st.capo}: fret numbers are counted from the capo`);
    }
    let disagree = 0;
    const raw = chosen.map((n) => {
      const o = { beat: n.onset, dur: n.dur, midi: n.midi, finger: null };
      if (useTab && n.string >= 1 && n.string <= 6 && n.fret >= 0 && n.fret <= MAX_FRET) {
        const tabMidi = tuning[6 - n.string] + n.fret;
        // Written guitar music is often an octave away from the sounding pitch; the tab is what sounds.
        if (tabMidi !== n.midi && (tabMidi - n.midi) % 12 !== 0) disagree++;
        o.midi = tabMidi; o.string = n.string; o.fret = n.fret;
      }
      return o;
    });
    if (disagree) warnings.push(`The tab and the written notes disagree on ${disagree} note(s); the tab was used`);
    const r = assignGuitarTab(raw, { tuning });
    notes = r.notes;
    if (r.shifted) warnings.push(`${r.shifted} note(s) were out of the guitar's range and moved by an octave`);
    if (r.dropped) warnings.push(`${r.dropped} note(s) could not fit on the guitar together and were left out`);
  } else {
    const r = foldToRange(chosen.map((n) => ({ beat: n.onset, dur: n.dur, midi: n.midi, finger: null })));
    notes = r.notes;
    if (r.shifted) warnings.push(`${r.shifted} note(s) were outside the piano's range and moved by an octave`);
  }
  if (!notes.length) throw new SongFormatError(`The part "${part.name}" has no notes that can be played.`);

  tempos.sort((a, b) => a.pos - b.pos || a.prio - b.prio);
  let bpm = tempos.length ? Math.round(tempos[0].bpm * 10) / 10 : 120;
  bpm = Math.min(400, Math.max(20, bpm));
  if (!tempos.length) warnings.push('The file has no tempo, so 120 bpm is used');
  else if (tempos.some((t) => Math.abs(t.bpm - tempos[0].bpm) > 0.5)) warnings.push(`The tempo changes during the piece; the first tempo (${bpm} bpm) is used throughout`);

  const end = Math.max(songEnd, ...notes.map((n) => n.beat + n.dur));
  const markList = [];
  for (const mk of marks.sort((a, b) => a.pos - b.pos)) if (!markList.length || mk.pos - markList[markList.length - 1].pos > 1e-6) markList.push(mk);
  const sections = markList.map((mk, i) => ({ name: mk.name.slice(0, 40), startBeat: mk.pos, endBeat: i + 1 < markList.length ? markList[i + 1].pos : end }))
    .filter((s) => s.endBeat > s.startBeat);
  const text = words.slice(0, 300).map((w) => ({ beat: w.pos, text: w.text.slice(0, 80) }));

  const fileBase = String(opts.fileName || '').replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').trim();
  const title = scoreTitle(root) || opts.title || fileBase || part.name || 'Imported score';
  const song = normalizeSong({
    id: slugify(title), title, artist: scoreArtist(root), instrument, bpm, timeSig, countInBars: 1, tuning,
    tags: [instrument, 'imported'], source: 'import', sections, notes, chords: [], text,
  });
  const v = validateSong(song);
  if (!v.ok) throw new SongFormatError(`The score was read but the result isn't valid: ${v.errors[0]}`);
  return { song, warnings, parts, voices, part: part.index };
}

/** Import from bytes: plain MusicXML or zipped .mxl (detected by the zip signature). */
export async function importMusicXML(bytes, opts = {}) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const xml = b[0] === 0x50 && b[1] === 0x4b && b[2] === 3 && b[3] === 4 ? await mxlToXml(b) : decodeXmlBytes(b);
  return parseMusicXML(xml, opts);
}
