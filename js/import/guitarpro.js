// Guitar Pro importer (.gp, .gp3, .gp4, .gp5, .gpx) using alphaTab, loaded from jsdelivr only when needed.
// alphaTab's model differs from ours in two ways that matter:
//   - Note.string 1 is the LOWEST string (ours: 1 = highest).
//   - Staff.tuning lists strings from the highest down (ours: from the lowest up).
// Times are in MIDI ticks with 960 per quarter note.

import {
  STANDARD_TUNING, MAX_FRET, assignGuitarTab, foldToRange, playbackOrder, normalizeSong, validateSong,
  slugify, SongFormatError,
} from '../model.js';

export const ALPHATAB_VERSION = '1.8.4';
export const ALPHATAB_URL = `https://cdn.jsdelivr.net/npm/@coderline/alphatab@${ALPHATAB_VERSION}/dist/alphaTab.min.js`;
// Subresource integrity for exactly that file, so a tampered CDN copy is refused.
const ALPHATAB_SRI = 'sha384-gqEQct7a5Q9FIVJn5YA5grARLrkneus3C4hXWlDkgxq9Yrg+j59ohfs8hxVFYMkF';
const QUARTER = 960;

let loading = null;

function offlineError() {
  return new SongFormatError(
    'Guitar Pro files need the free alphaTab reader, which is downloaded the first time you import one, ' +
    "and it couldn't be loaded. Check your internet connection and try again, or export the song as " +
    'MusicXML (.musicxml) or MIDI from Guitar Pro / MuseScore and import that instead.',
    { code: 'alphatab-unavailable' },
  );
}

/** Load alphaTab once (classic script, global `alphaTab`). Rejects with a friendly SongFormatError. */
export function loadAlphaTab({ url = ALPHATAB_URL, integrity, timeoutMs = 45000 } = {}) {
  const ready = globalThis.alphaTab;
  if (ready?.importer?.ScoreLoader) return Promise.resolve(ready);
  if (loading) return loading;
  if (typeof document === 'undefined') return Promise.reject(new SongFormatError('Guitar Pro import needs a browser.'));
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return Promise.reject(offlineError());
  const sri = integrity ?? (url === ALPHATAB_URL ? ALPHATAB_SRI : null);
  loading = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = url;
    s.async = true;
    s.crossOrigin = 'anonymous';
    if (sri) s.integrity = sri;
    const done = (err, value) => {
      clearTimeout(timer);
      s.onload = s.onerror = null;
      if (err) { s.remove(); loading = null; reject(err); } else resolve(value);
    };
    const timer = setTimeout(() => done(offlineError()), timeoutMs);
    s.onload = () => {
      const at = globalThis.alphaTab;
      if (at?.importer?.ScoreLoader) done(null, at);
      else done(new SongFormatError('The Guitar Pro reader downloaded but did not start. Please try again later.', { code: 'alphatab-broken' }));
    };
    s.onerror = () => done(offlineError());
    document.head.appendChild(s);
  });
  return loading;
}

// ---------- alphaTab score -> Song ----------

function beatTicks(beat) {
  const d = beat.duration;
  let t = d < 0 ? QUARTER * 4 * -d : (QUARTER * 4) / (d || 4);
  let add = t;
  for (let i = 0; i < (beat.dots || 0); i++) { add /= 2; t += add; }
  if (beat.tupletNumerator > 0 && beat.tupletDenominator > 0) t = (t * beat.tupletDenominator) / beat.tupletNumerator;
  return t;
}

const isPercussion = (track) => !!(track.isPercussion || track.staves?.some((s) => s.isPercussion));
const isPianoProgram = (p) => p >= 0 && p <= 7;

function staffNoteCount(staff) {
  let n = 0;
  for (const bar of staff.bars || []) for (const v of bar.voices || []) for (const b of v.beats || []) if (!b.isRest) n += (b.notes || []).length;
  return n;
}

function describeTracks(score) {
  return (score.tracks || []).map((t, i) => {
    const staff = (t.staves || [])[0];
    const strings = staff?.tuning?.length || 0;
    const notes = (t.staves || []).reduce((a, s) => a + staffNoteCount(s), 0);
    const program = t.playbackInfo?.program;
    const guitar = strings > 0 && !isPianoProgram(program);
    return { index: i, name: t.name || `Track ${i + 1}`, notes, strings, percussion: isPercussion(t), instrument: guitar ? 'guitar' : 'piano', program: program ?? null };
  });
}

function endingsOf(bits) {
  const out = [];
  for (let i = 0; i < 8; i++) if (bits & (1 << i)) out.push(i + 1);
  return out.length ? out : null;
}

/**
 * Map an alphaTab Score to a Song. Options: part (track index), instrument, voice (index, default 0),
 * fileName, title. Returns { song, warnings, parts, part }.
 */
export function scoreToSong(score, opts = {}) {
  const warnings = [];
  const parts = describeTracks(score);
  if (!parts.length) throw new SongFormatError('This Guitar Pro file has no tracks.');
  let part;
  if (opts.part != null) {
    part = parts[opts.part];
    if (!part) throw new SongFormatError(`There is no track ${Number(opts.part) + 1} in this file.`);
    if (part.percussion) throw new SongFormatError(`"${part.name}" is a drum track; pick a track with notes to play.`);
  } else {
    part = parts.find((p) => !p.percussion && p.notes > 0);
    if (!part) throw new SongFormatError(parts.some((p) => p.notes) ? 'This file only has drum tracks.' : 'No notes were found in this Guitar Pro file.');
    if (parts.filter((p) => !p.percussion && p.notes > 0).length > 1) warnings.push(`This file has several tracks; "${part.name}" (the first one) was used`);
  }
  const track = score.tracks[part.index];
  const staff = (track.staves || []).find((s) => !s.isPercussion && staffNoteCount(s) > 0) || track.staves[0];
  const instrument = opts.instrument || part.instrument;
  const voiceIndex = Number.isInteger(opts.voice) ? opts.voice : 0;

  const atTuning = Array.isArray(staff.tuning) ? staff.tuning : [];
  const nStrings = atTuning.length;
  const capo = staff.capo > 0 && staff.capo <= 12 ? staff.capo : 0;
  let tuning = null; let keepTab = false;
  if (instrument === 'guitar') {
    if (nStrings === 6) { tuning = atTuning.slice().reverse().map((m) => m + capo); keepTab = true; }
    else {
      tuning = STANDARD_TUNING.slice();
      if (nStrings) warnings.push(`This track is for a ${nStrings}-string instrument; notes were placed on a 6-string guitar instead`);
    }
    if (capo && keepTab) warnings.push(`Capo on fret ${capo}: fret numbers are counted from the capo`);
  }
  if (staff.transpositionPitch) warnings.push('This track has a playback transposition, which was ignored');

  const mbs = score.masterBars || [];
  const order = playbackOrder(mbs.map((mb) => ({ repeatStart: !!mb.isRepeatStart, repeatEnd: mb.repeatCount > 1 ? mb.repeatCount : 0, endings: endingsOf(mb.alternateEndings | 0) })));
  const fullBar = (mb) => (QUARTER * 4 * (mb.timeSignatureNumerator || 4)) / (mb.timeSignatureDenominator || 4);

  const notes = []; const sections = []; const text = [];
  const fromNote = new Map(); // alphaTab note -> our note, for ties
  const lastOnString = new Map();
  let grace = 0; let dead = 0; let pos = 0; let usedVoice = false; let otherVoices = 0;
  const tempoValues = [];
  order.forEach((bi, k) => {
    const mb = mbs[bi];
    const bar = staff.bars?.[bi];
    const voices = bar?.voices || [];
    voices.forEach((v, vi) => { if (vi !== voiceIndex) for (const b of v.beats || []) if (!b.isRest) otherVoices += (b.notes || []).length; });
    const voice = voices[voiceIndex];
    let content = 0; let cursor = 0;
    const beats = [];
    for (const b of voice?.beats || []) {
      const len = Number.isFinite(b.playbackDuration) && b.playbackDuration > 0 ? b.playbackDuration : beatTicks(b);
      const start = Number.isFinite(b.playbackStart) ? b.playbackStart : cursor;
      if (!(b.graceType > 0)) { cursor = start + len; content = Math.max(content, start + len); }
      beats.push({ b, start, len });
    }
    const full = fullBar(mb);
    // A pickup bar (anacrusis) is played at the end of a full bar so later bar lines line up.
    const shift = k === 0 && mb.isAnacrusis && content > 0 && content < full ? full - content : 0;
    const barLen = mb.isAnacrusis && !shift && content > 0 ? content : full;
    if (mb.section && (mb.section.text || mb.section.marker)) sections.push({ name: String(mb.section.text || mb.section.marker).slice(0, 40), startBeat: pos / QUARTER });
    for (const a of mb.tempoAutomations || (mb.tempoAutomation ? [mb.tempoAutomation] : [])) if (a && a.value > 0) tempoValues.push(a.value);
    for (const { b, start, len } of beats) {
      if (b.graceType > 0) { grace += (b.notes || []).length; continue; }
      const at = pos + shift + start;
      if (b.text) text.push({ beat: at / QUARTER, text: String(b.text).slice(0, 80) });
      if (b.isRest || !b.notes?.length) continue;
      usedVoice = true;
      for (const n of b.notes) {
        if (n.isDead) { dead++; continue; }
        const stringed = keepTab && n.string >= 1 && n.string <= nStrings && n.fret >= 0 && n.fret <= MAX_FRET;
        const ourString = stringed ? nStrings - n.string + 1 : null;
        if (n.isTieDestination) {
          const origin = (n.tieOrigin && fromNote.get(n.tieOrigin)) || (ourString != null ? lastOnString.get(ourString) : null);
          if (origin) {
            origin.dur = Math.max(origin.dur, (at + len) / QUARTER - origin.beat);
            fromNote.set(n, origin);
            continue;
          }
        }
        let midi;
        if (stringed) midi = tuning[n.string - 1] + n.fret;
        else if (Number.isFinite(n.realValue)) midi = n.realValue;
        else if (Number.isFinite(n.octave) && Number.isFinite(n.tone)) midi = n.octave * 12 + n.tone;
        else if (nStrings && n.string >= 1 && n.string <= nStrings) midi = atTuning[nStrings - n.string] + (n.fret || 0) + capo;
        else continue;
        const o = { beat: at / QUARTER, dur: len / QUARTER, midi, finger: null };
        if (stringed) { o.string = ourString; o.fret = n.fret; lastOnString.set(ourString, o); }
        notes.push(o);
        fromNote.set(n, o);
      }
    }
    pos += barLen;
  });
  if (!usedVoice && otherVoices) throw new SongFormatError('The first voice of this track is empty; its notes are in another voice.');
  if (grace) warnings.push(`${grace} grace note(s) were skipped`);
  if (dead) warnings.push(`${dead} dead (muted) note(s) were skipped`);
  if (otherVoices) warnings.push(`Only voice ${voiceIndex + 1} was imported; ${otherVoices} note(s) in other voices were left out`);

  let finalNotes;
  if (instrument === 'guitar') {
    const r = assignGuitarTab(notes, { tuning, keepTab: true });
    finalNotes = r.notes;
    if (r.shifted) warnings.push(`${r.shifted} note(s) were out of the guitar's range and moved by an octave`);
    if (r.dropped) warnings.push(`${r.dropped} note(s) could not fit on the guitar together and were left out`);
  } else {
    const r = foldToRange(notes);
    finalNotes = r.notes;
    if (r.shifted) warnings.push(`${r.shifted} note(s) were outside the piano's range and moved by an octave`);
  }
  if (!finalNotes.length) throw new SongFormatError(`The track "${part.name}" has no notes that can be played.`);

  let bpm = Number(score.tempo) > 0 ? Number(score.tempo) : tempoValues[0] || 120;
  if (!(Number(score.tempo) > 0) && !tempoValues.length) warnings.push('The file has no tempo, so 120 bpm is used');
  bpm = Math.min(400, Math.max(20, Math.round(bpm * 10) / 10));
  if (tempoValues.some((t) => Math.abs(t - bpm) > 0.5)) warnings.push(`The tempo changes during the song; the first tempo (${bpm} bpm) is used throughout`);
  const mb0 = mbs[0] || {};
  const timeSig = [mb0.timeSignatureNumerator || 4, mb0.timeSignatureDenominator || 4];
  if (mbs.some((mb) => mb.timeSignatureNumerator !== timeSig[0] || mb.timeSignatureDenominator !== timeSig[1])) {
    warnings.push('The time signature changes; bar lines follow the first one');
  }
  const end = Math.max(pos / QUARTER, ...finalNotes.map((n) => n.beat + n.dur));
  const secs = sections.filter((s, i, a) => i === 0 || s.startBeat > a[i - 1].startBeat)
    .map((s, i, a) => ({ ...s, endBeat: i + 1 < a.length ? a[i + 1].startBeat : end })).filter((s) => s.endBeat > s.startBeat);

  const fileBase = String(opts.fileName || '').replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').trim();
  const title = String(score.title || '').trim() || opts.title || fileBase || 'Imported tab';
  const song = normalizeSong({
    id: slugify(title), title, artist: String(score.artist || '').trim(), instrument, bpm, timeSig, countInBars: 1,
    tuning: instrument === 'guitar' ? tuning : undefined, tags: [instrument, 'imported'], source: 'import',
    sections: secs, notes: finalNotes, chords: [], text: text.slice(0, 300),
  });
  const v = validateSong(song);
  if (!v.ok) throw new SongFormatError(`The Guitar Pro file was read but the result isn't valid: ${v.errors[0]}`);
  return { song, warnings, parts, part: part.index };
}

/** Read Guitar Pro bytes with alphaTab (loading it if needed) and map the result to a Song. */
export async function importGuitarPro(bytes, opts = {}) {
  const at = await loadAlphaTab(opts.loader || {});
  let score;
  try {
    score = at.importer.ScoreLoader.loadScoreFromBytes(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
  } catch (e) {
    const why = String(e?.message || e || '').slice(0, 120);
    throw new SongFormatError(
      `This Guitar Pro file couldn't be read${why ? ` (${why})` : ''}. If it opens in Guitar Pro, try saving it as .gp5, or export MusicXML.`,
    );
  }
  return scoreToSong(score, opts);
}
