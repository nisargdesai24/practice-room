// importFile(File) -> { song, warnings, kind, parts, part }
// Picks the importer by looking at the file's first bytes, with the extension as a tie-breaker, so a
// mis-named file still opens and a wrong kind of file gets a message that says what it actually is.
// Options passed through to the importers: part (index of the part/track to use), instrument
// ('guitar' | 'piano'), voice (MusicXML: 'main' | 'all' | number).

import { validateSong, SongFormatError } from '../model.js';
import { parseText } from './text.js';
import { importMusicXML, listZip, decodeXmlBytes } from './musicxml.js';
import { importMidi } from './midi.js';
import { looksLikePack, parsePack } from './pack.js';

export const ACCEPT = '.musicxml,.xml,.mxl,.mid,.midi,.kar,.rmi,.gp,.gp3,.gp4,.gp5,.gpx,.txt,.json';
export const MAX_BYTES = 30 * 1024 * 1024;

const SUPPORTED = 'MusicXML (.musicxml, .xml, .mxl), MIDI (.mid), Guitar Pro (.gp, .gp3-.gp5, .gpx), a practice text file (.txt) or a course pack from your teacher (.json)';

const ascii = (b, o, n) => { let s = ''; for (let i = 0; i < n && o + i < b.length; i++) s += String.fromCharCode(b[o + i]); return s; };

function extOf(name) {
  const m = /\.([A-Za-z0-9]+)$/.exec(String(name || ''));
  return m ? m[1].toLowerCase() : '';
}

function textHead(b) {
  if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b.subarray(2, 4002));
  if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b.subarray(2, 4002));
  return new TextDecoder('utf-8').decode(b.subarray(0, 4000)).replace(/^﻿/, '');
}

/**
 * What kind of file this is: 'musicxml' | 'mxl' | 'midi' | 'guitarpro' | 'text' | 'pack'.
 * Throws SongFormatError naming the problem for anything else.
 */
export function detectKind(bytes, fileName = '') {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const ext = extOf(fileName);
  if (!b.length) throw new SongFormatError('The file is empty.');
  const sig4 = ascii(b, 0, 4);

  if (sig4 === 'MThd' || (sig4 === 'RIFF' && ascii(b, 8, 4) === 'RMID')) return 'midi';
  if (sig4 === 'BCFZ' || sig4 === 'BCFS') return 'guitarpro';
  if (/^FICHIER GUITAR(E)? PRO/.test(ascii(b, 1, 20))) return 'guitarpro';
  if (b[0] === 0x50 && b[1] === 0x4b && b[2] === 3 && b[3] === 4) {
    let names = [];
    try { names = listZip(b).map((e) => e.name); } catch (e) { throw new SongFormatError(`This looks like a zip file, but it is damaged (${e.message})`); }
    if (names.some((n) => /(^|\/)score\.gpif$/i.test(n))) return 'guitarpro';
    if (names.includes('META-INF/container.xml') || names.some((n) => !n.startsWith('META-INF/') && /\.(musicxml|xml)$/i.test(n))) return 'mxl';
    throw new SongFormatError(`This is a zip file without a score in it. Supported files: ${SUPPORTED}.`);
  }
  if (sig4 === '%PDF') throw new SongFormatError('PDF sheet music can\'t be read note by note. Export MusicXML or MIDI from the app that made it, and import that.');
  // FF FE is the UTF-16LE byte-order mark, which would otherwise look like an MP3 frame header.
  const utf16 = (b[0] === 0xff && b[1] === 0xfe) || (b[0] === 0xfe && b[1] === 0xff);
  if (!utf16 && ((sig4 === 'RIFF' && ascii(b, 8, 4) === 'WAVE') || ascii(b, 0, 3) === 'ID3' || sig4 === 'fLaC' || sig4 === 'OggS' ||
      ascii(b, 4, 4) === 'ftyp' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0))) {
    throw new SongFormatError('This is an audio recording. Import sheet music or tab instead: ' + SUPPORTED + '.');
  }
  if ((b[0] === 0x89 && ascii(b, 1, 3) === 'PNG') || (b[0] === 0xff && b[1] === 0xd8)) {
    throw new SongFormatError('This is a picture. Import sheet music or tab instead: ' + SUPPORTED + '.');
  }

  const head = textHead(b);
  // Binary data decodes with lots of replacement or control characters.
  const bad = (head.match(/[�\u0000-\u0008\u000E-\u001F]/g) || []).length;
  if (bad > Math.max(4, head.length * 0.02)) {
    if (/^gp[345x]?$/.test(ext)) return 'guitarpro'; // older/unknown GP variants: let alphaTab decide
    throw new SongFormatError(`This file type isn't supported. Use ${SUPPORTED}.`);
  }
  const trimmed = head.trimStart();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    if (looksLikePack(head)) return 'pack';
    // A hand-made pack may put "format" after a long title or list; the pack reader then decides.
    if (b.length > 4000 && trimmed.startsWith('{') && !/"format"\s*:/.test(head)) return 'pack';
    throw new SongFormatError(`This JSON file isn't a Practice Room course pack. Use ${SUPPORTED}.`);
  }
  if (trimmed.startsWith('<')) {
    if (/<score-(partwise|timewise)[\s>]|<!DOCTYPE\s+score-(partwise|timewise)\s/.test(head)) return 'musicxml';
    if (/<(!DOCTYPE\s+)?html/i.test(trimmed.slice(0, 300))) throw new SongFormatError('This is a web page, not a score. Save the MusicXML file itself and import that.');
    if (/<opus[\s>]/.test(head)) throw new SongFormatError('This is a MusicXML opus (a list of scores). Import one of the scores it lists.');
    // Long credits or comments can push the root element past the sniffed head; the parser then says what it is.
    if (ext === 'musicxml' || ext === 'xml') return 'musicxml';
    throw new SongFormatError("This XML file isn't a MusicXML score.");
  }
  if (ext === 'txt' || /^\s*(title|instrument|bpm|time)\s*:/im.test(head) || /^\s*\|/m.test(head)) return 'text';
  throw new SongFormatError(`This file type isn't supported. Use ${SUPPORTED}.`);
}

/**
 * Import from raw bytes. opts.fileName is used for the title fallback and for type detection.
 * A course pack resolves { kind: 'pack', pack, songs, warnings } instead of { song, ... }: many lessons at once.
 */
export async function importBytes(bytes, opts = {}) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const fileName = opts.fileName || '';
  const kind = detectKind(b, fileName);
  if (kind === 'pack') return parsePack(decodeXmlBytes(b), { fileName });
  let result;
  if (kind === 'text') {
    result = parseText(decodeXmlBytes(b), { fileName });
  } else if (kind === 'musicxml' || kind === 'mxl') {
    result = await importMusicXML(b, opts);
  } else if (kind === 'midi') {
    result = await importMidi(b, opts);
  } else {
    const { importGuitarPro } = await import('./guitarpro.js');
    result = await importGuitarPro(b, opts);
  }
  const song = { ...result.song, source: 'import' };
  const v = validateSong(song);
  if (!v.ok) throw new SongFormatError(`The file was read, but the song it made isn't valid: ${v.errors.slice(0, 3).join('; ')}`);
  return {
    song,
    warnings: [...(result.warnings || []), ...v.warnings],
    kind,
    parts: result.parts || null,
    part: result.part ?? null,
    voices: result.voices || null,
  };
}

/**
 * Import a File (or Blob with a name) chosen by the user.
 * Resolves { song, warnings, kind, parts, part } (a course pack: { kind: 'pack', pack, songs, warnings });
 * rejects with a SongFormatError whose message can be shown as is.
 */
export async function importFile(file, opts = {}) {
  if (!file || typeof file.arrayBuffer !== 'function') throw new SongFormatError('No file was chosen.');
  const fileName = file.name || opts.fileName || '';
  if (file.size === 0) throw new SongFormatError('The file is empty.');
  if (file.size > MAX_BYTES) {
    throw new SongFormatError(`The file is too big (${(file.size / 1048576).toFixed(1)} MB). Scores and tabs are usually well under 5 MB.`);
  }
  let buf;
  try {
    buf = new Uint8Array(await file.arrayBuffer());
  } catch {
    throw new SongFormatError("The file couldn't be read. If it is on a cloud drive, download it to this device first.");
  }
  try {
    return await importBytes(buf, { ...opts, fileName });
  } catch (e) {
    if (e instanceof SongFormatError) throw e;
    // Anything unexpected still reaches the user as a plain message rather than a stack trace.
    const err = new SongFormatError(`Something went wrong while reading "${fileName || 'the file'}": ${e?.message || e}`);
    err.cause = e;
    throw err;
  }
}

export { SongFormatError };
