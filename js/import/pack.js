// Course packs: one file holding many lessons, made from a teacher's own files (tools/gp2pack.py).
//   {"format": "practice-room-pack", "version": 1, "title": "...", "groups": [{"title": "...", "songs": [Song, ...]}]}
// Each lesson is an ordinary Song. It is given a final id ("my-<pack>-<lesson>", stable, so importing a newer
// copy of the same pack keeps every student's stars) and a note saying where it sits in the pack:
//   pack: { id, title, group, groupIndex, index }
// Packs hold a teacher's own material for their students: they are imported, never published with the app.

import { validateSong, slugify, SongFormatError } from '../model.js';

export const PACK_FORMAT = 'practice-room-pack';
export const PACK_VERSION = 1;
export const MAX_PACK_SONGS = 1000;

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;

/** True if the start of a text file (the first few KB) looks like a course pack. */
export function looksLikePack(head) {
  return /^\s*\{/.test(String(head || '').replace(/^\uFEFF/, '')) && /"format"\s*:\s*"practice-room-pack"/.test(head);
}

function fileTitle(fileName) {
  return String(fileName || '').replace(/^.*[\\/]/, '').replace(/\.[A-Za-z0-9]+$/, '').replace(/[_-]+/g, ' ').trim();
}

/** The pack's id: a short slug of its title (or its own "id"), used as the prefix of every lesson id. */
export function packIdOf(data, fileName = '') {
  const src = (typeof data?.id === 'string' && data.id.trim()) || (typeof data?.title === 'string' && data.title.trim()) || fileTitle(fileName);
  return slugify(src, 'pack').slice(0, 24).replace(/-+$/, '') || 'pack';
}

/**
 * Read a course pack. Resolves { kind: 'pack', pack: { id, title, groups: [{ title, count }] }, songs, warnings }.
 * Lessons that are broken are skipped (and listed in warnings); a pack with no usable lesson throws a SongFormatError.
 */
export function parsePack(text, { fileName = '' } = {}) {
  let data;
  try { data = JSON.parse(String(text).replace(/^\uFEFF/, '')); } catch (e) {
    throw new SongFormatError(`This course pack file is damaged and can't be read (${e.message}). Download it again and retry.`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data) || data.format !== PACK_FORMAT) {
    throw new SongFormatError("This file isn't a Practice Room course pack.");
  }
  if (!(Number.isInteger(data.version) && data.version >= 1)) throw new SongFormatError("This course pack has no version number, so it can't be read.");
  if (data.version > PACK_VERSION) {
    throw new SongFormatError('This course pack was made for a newer version of the app. Reload the page to get the latest app, then import it again.');
  }
  if (!Array.isArray(data.groups) || !data.groups.length) throw new SongFormatError('This course pack has no lessons in it.');

  const title = (typeof data.title === 'string' && data.title.trim()) || fileTitle(fileName) || 'Course pack';
  const id = packIdOf(data, fileName);
  const songs = [], warnings = [], groups = [], used = new Set();
  let tooMany = 0;

  data.groups.forEach((g, gi) => {
    const group = (g && typeof g.title === 'string' && g.title.trim()) || `Part ${gi + 1}`;
    const list = Array.isArray(g?.songs) ? g.songs : [];
    let count = 0;
    list.forEach((raw, si) => {
      if (songs.length >= MAX_PACK_SONGS) { tooMany++; return; }
      const name = (raw && typeof raw.title === 'string' && raw.title.trim()) || `Lesson ${si + 1}`;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { warnings.push(`${group}: lesson ${si + 1} is empty and was skipped.`); return; }
      // a stable, url-safe id: my-<pack>-<lesson>
      const local = slugify(typeof raw.id === 'string' ? raw.id : '', '') || `l${gi + 1}-${si + 1}`;
      let sid = `my-${id}-${local}`.slice(0, 100).replace(/-+$/, '');
      if (!ID_RE.test(sid)) sid = `my-${id}-l${gi + 1}-${si + 1}`;
      for (let n = 2; used.has(sid); n++) sid = `${`my-${id}-${local}`.slice(0, 95)}-${n}`;
      const song = {
        ...raw,
        id: sid,
        title: name,
        artist: (typeof raw.artist === 'string' && raw.artist.trim()) || group,
        source: 'import',
        tags: [...new Set([...(Array.isArray(raw.tags) ? raw.tags.filter((t) => typeof t === 'string') : []), 'course-pack'])],
        pack: { id, title, group, groupIndex: gi, index: si },
      };
      delete song.importedAt;
      const v = validateSong(song);
      if (!v.ok) { warnings.push(`${group}: "${name}" was skipped (${v.errors[0]}).`); return; }
      used.add(sid);
      songs.push(song);
      count++;
    });
    if (count) groups.push({ title: group, count });
  });

  if (tooMany) warnings.push(`This pack has more than ${MAX_PACK_SONGS} lessons; the last ${tooMany} were not imported.`);
  if (!songs.length) throw Object.assign(new SongFormatError('None of the lessons in this course pack could be read.'), { details: warnings.slice(0, 6) });
  return { kind: 'pack', pack: { id, title, groups }, songs, warnings };
}
