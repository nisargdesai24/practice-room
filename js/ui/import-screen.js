// Import: drag & drop or pick files; each file gets its own inline status. Imported songs list with delete.

import { h, icon, clear } from './dom.js';
import { listImports, saveImport, deleteImport, importsBackend, savePack, deletePack, setSettings } from '../store.js';
import * as importer from '../import/index.js';
import { validateSong, buildTargets } from '../model.js';
import { builtinIds, forgetSong } from './catalog.js';

// the importer owns the list of formats and the size limit; these are only fallbacks
const ACCEPT = importer.ACCEPT || '.musicxml,.xml,.mxl,.mid,.midi,.gp,.gp3,.gp4,.gp5,.gpx,.txt,.json';
const MAX_BYTES = importer.MAX_BYTES || 30 * 1024 * 1024;

function fmtDate(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
}

// the same count the song screen shows (notes on one beat are one chord)
function countLabel(s) {
  let n;
  try { n = buildTargets(s).length; } catch { n = (s.notes?.length || 0) + (s.chords?.length || 0); }
  return s.instrument === 'piano' ? `${n} note${n === 1 ? '' : 's'}` : `${n} notes & chords`;
}
const isGuitarPro = (name) => /\.(gp|gp3|gp4|gp5|gpx)$/i.test(name || '');
const touchOnly = () => { try { return matchMedia('(hover: none) and (pointer: coarse)').matches; } catch { return false; } };

export async function mount(el, { app, alive }) {
  const input = h('input', { type: 'file', accept: ACCEPT, multiple: true, class: 'visually-hidden', id: 'import-file', onchange: (e) => { handle([...e.target.files]); e.target.value = ''; } });
  const drop = h('label', { class: 'dropzone', for: 'import-file', tabindex: '0' },
    icon('import', 'xl'),
    // phones have no dragging: lead with choosing
    touchOnly() ? h('span', { class: 'dz-title' }, 'Choose song files') : h('span', { class: 'dz-title' }, 'Drop song files here'),
    touchOnly() ? h('span', { class: 'dz-sub' }, 'from this phone or tablet') : h('span', { class: 'dz-sub' }, 'or ', h('span', { class: 'link' }, 'choose files'), ' from this device'),
    h('span', { class: 'dz-formats' }, 'MusicXML (.musicxml .xml .mxl) · MIDI (.mid) · Guitar Pro (.gp .gp3–5 .gpx) · Text exercises (.txt) · Course packs from your teacher (.json)'));
  drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } });
  const statusList = h('ul', { class: 'import-status', 'aria-live': 'polite' });
  const listHost = h('div', { class: 'imports' });
  const storageNote = h('div');

  el.append(h('div', { class: 'page narrow import' },
    h('h1', null, 'Import songs'),
    h('p', { class: 'muted' }, 'Your files are read on this device and kept in this browser only.'),
    storageNote, drop, input, statusList,
    h('details', { class: 'format-help card' },
      h('summary', null, 'Writing your own exercise as text'),
      h('pre', { class: 'mono' }, [
        'title: Open strings', 'instrument: guitar', 'bpm: 70', 'time: 4/4',
        '| 6/0 6/0 6/0 6/0 | 5/0 5/0 5/0 5/0 |', '| [Em]_4 | [G]_4 |',
      ].join('\n')),
      h('p', { class: 'hint' }, 'Guitar notes are string/fret (6/0 = low E open). Piano notes use names (C4 E4 G4_2). Chords in [ ] or (C4 E4 G4). r = rest, _2 = two beats.')),
    h('h2', { class: 'section-title' }, 'Your imported songs'),
    listHost));

  // dropping a file anywhere on the page should not navigate the tab away
  const stop = (e) => { if ([...(e.dataTransfer?.types || [])].includes('Files')) e.preventDefault(); };
  const onDrop = (e) => {
    if (![...(e.dataTransfer?.types || [])].includes('Files')) return;
    e.preventDefault();
    drop.classList.remove('over');
    handle([...e.dataTransfer.files]);
  };
  const onEnter = (e) => { stop(e); drop.classList.add('over'); };
  const onLeave = (e) => { if (e.target === drop || !drop.contains(e.relatedTarget)) drop.classList.remove('over'); };
  window.addEventListener('dragover', onEnter);
  window.addEventListener('drop', onDrop);
  drop.addEventListener('dragleave', onLeave);

  try {
    const b = await importsBackend();
    if (b === 'memory') storageNote.append(h('div', { class: 'notice warn' }, icon('warn'), 'This browser is blocking site storage (private window?). Imported songs will disappear when this tab closes.'));
    else if (b === 'localstorage') storageNote.append(h('div', { class: 'notice' }, icon('info'), 'Using basic browser storage — large files may not fit.'));
  } catch { /* ignore */ }

  async function renderList() {
    let list;
    try { list = await listImports(); } catch (e) {
      clear(listHost).append(h('div', { class: 'notice warn' }, icon('warn'), `Couldn't read your saved songs: ${e.message}`));
      return;
    }
    if (!alive()) return;
    clear(listHost);
    if (!list.length) { listHost.append(h('p', { class: 'muted empty-line' }, 'Nothing imported yet.')); return; }
    const ul = h('ul', { class: 'import-list' });
    // a course pack is one row (its lessons are listed in the Library), with one delete for all of it
    const packs = new Map();
    for (const s of list) {
      if (!s.pack?.id) continue;
      const p = packs.get(s.pack.id) || { id: s.pack.id, title: s.pack.title || 'Course pack', lessons: [], groups: new Set(), at: 0, instrument: s.instrument };
      p.lessons.push(s); p.groups.add(s.pack.group); p.at = Math.max(p.at, s.importedAt || 0);
      packs.set(s.pack.id, p);
    }
    for (const p of packs.values()) ul.append(packRow(p));
    const songs = list.filter((s) => !s.pack?.id);
    // the same file imported twice: number the copies so the rows can be told apart
    const seen = new Map(), total = new Map();
    for (const s of songs) total.set(s.title || s.id, (total.get(s.title || s.id) || 0) + 1);
    for (const s of songs) {
      const t = s.title || s.id;
      seen.set(t, (seen.get(t) || 0) + 1);
      const shown = total.get(t) > 1 && seen.get(t) > 1 ? `${t} (${seen.get(t)})` : t;
      const actions = h('div', { class: 'il-actions' });
      const normal = () => clear(actions).append(
        h('a', { class: 'btn primary small', href: `#/song/${encodeURIComponent(s.id)}` }, icon('play'), 'Play'),
        h('button', { class: 'icon-btn danger', type: 'button', 'aria-label': `Delete ${s.title || s.id}`, onclick: confirmDel }, icon('trash')));
      const confirmDel = () => clear(actions).append(
        h('span', { class: 'il-confirm' }, 'Delete?'),
        h('button', { class: 'btn danger small', type: 'button', onclick: async () => {
          try { await deleteImport(s.id); forgetSong(s.id); renderList(); }
          catch (e) { clear(actions).append(h('span', { class: 'err' }, `Couldn't delete: ${e.message}`)); }
        } }, 'Delete'),
        h('button', { class: 'btn ghost small', type: 'button', onclick: normal }, 'Keep'));
      normal();
      ul.append(h('li', { class: 'il-row' },
        h('span', { class: 'il-icon' }, icon(s.instrument === 'piano' ? 'piano' : 'guitar')),
        h('span', { class: 'il-text' },
          h('span', { class: 'il-title' }, shown),
          h('span', { class: 'il-meta' }, [s.artist, s.instrument === 'piano' ? 'Piano' : 'Guitar', s.bpm ? `${s.bpm} bpm` : null, countLabel(s), s.importedAt ? `added ${fmtDate(s.importedAt)}` : null].filter(Boolean).join(' · '))),
        actions));
    }
    listHost.append(ul);
  }

  const openLessons = () => setSettings({ libraryTab: 'files' });

  function packRow(p) {
    const n = p.lessons.length;
    const actions = h('div', { class: 'il-actions' });
    const normal = () => clear(actions).append(
      h('a', { class: 'btn primary small', href: '#/home', onclick: openLessons }, icon('files'), 'Lessons'),
      h('button', { class: 'icon-btn danger', type: 'button', 'aria-label': `Delete the course pack ${p.title}`, onclick: confirmDel }, icon('trash')));
    const confirmDel = () => clear(actions).append(
      h('span', { class: 'il-confirm' }, `Delete all ${n} lessons and their stars?`),
      h('button', { class: 'btn danger small', type: 'button', onclick: async () => {
        try { await deletePack(p.id); for (const s of p.lessons) forgetSong(s.id); renderList(); }
        catch (e) { clear(actions).append(h('span', { class: 'err' }, `Couldn't delete: ${e.message}`)); }
      } }, 'Delete'),
      h('button', { class: 'btn ghost small', type: 'button', onclick: normal }, 'Keep'));
    normal();
    return h('li', { class: 'il-row il-pack' },
      h('span', { class: 'il-icon' }, icon('files')),
      h('span', { class: 'il-text' },
        h('span', { class: 'il-title' }, p.title),
        h('span', { class: 'il-meta' }, ['Course pack', `${n} lesson${n === 1 ? '' : 's'}`, `${p.groups.size} part${p.groups.size === 1 ? '' : 's'}`,
          p.at ? `added ${fmtDate(p.at)}` : null].filter(Boolean).join(' · '))),
      actions);
  }

  // A course pack: many lessons from one file, saved together and listed by part in the Library.
  function showPackOk(row, f, r, saved) {
    row.className = 'is-row ok';
    const parts = r.pack.groups.length;
    const first = saved.songs[0];
    const warnings = Array.isArray(r.warnings) ? r.warnings.filter(Boolean) : [];
    clear(row).append(icon('check'), h('div', { class: 'is-main' },
      h('b', null, r.pack.title),
      h('span', null, `: ${saved.saved} lesson${saved.saved === 1 ? '' : 's'} in ${parts} part${parts === 1 ? '' : 's'}` +
        (saved.removed ? ` (${saved.removed} old lesson${saved.removed === 1 ? '' : 's'} it no longer has ${saved.removed === 1 ? 'was' : 'were'} removed)` : '')),
      h('span', { class: 'hint' }, ' They are listed under My files in the Library. Importing a newer copy later keeps your stars.'),
      warnings.length ? h('details', { class: 'is-warn' }, h('summary', null, `${warnings.length} lesson${warnings.length === 1 ? '' : 's'} could not be read`),
        h('ul', { class: 'error-list' }, warnings.slice(0, 12).map((w) => h('li', null, String(w))))) : null),
    h('div', { class: 'is-controls' },
      h('a', { class: 'btn primary small', href: '#/home', onclick: openLessons }, icon('files'), 'Open lessons'),
      first ? h('a', { class: 'btn ghost small', href: `#/song/${encodeURIComponent(first.id)}` }, icon('play'), 'Lesson 1') : null));
  }

  /** importFile resolves { song, warnings, parts, part } (older importers: a bare Song). */
  async function readFile(f, opts) {
    const res = await importer.importFile(f, opts);
    if (res?.kind === 'pack') {
      if (!Array.isArray(res.songs) || !res.songs.length) throw new Error('this course pack has no lessons in it.');
      return res;
    }
    const r = res && typeof res === 'object' && res.song ? res : { song: res, warnings: [] };
    if (!r.song) throw new Error('no playable notes were found in it.');
    let v;
    try { v = validateSong(r.song); } catch (e) { v = { ok: false, errors: [e.message] }; }
    if (!v?.ok) throw Object.assign(new Error('the song inside has problems and can’t be played.'), { details: v?.errors || [] });
    return r;
  }

  async function handle(files) {
    if (!files.length) return;
    const reserved = await builtinIds();
    let firstRow = null;
    for (const f of files) {
      // the first Guitar Pro file downloads its reader (about 1 MB): say so, or it looks stuck
      const fetching = isGuitarPro(f.name) && !globalThis.alphaTab?.importer?.ScoreLoader;
      const row = h('li', { class: 'is-row working' }, h('span', { class: 'spinner small' }),
        h('span', null, fetching ? `Getting the Guitar Pro reader (about 1 MB, first time only), then reading ${f.name}…` : `Reading ${f.name}…`));
      statusList.prepend(row);
      firstRow = firstRow || row;
      // on a phone in landscape the result row is below the screen: bring it into view
      try { row.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch { /* old browser */ }
      const fail = (msg, details = []) => {
        row.className = 'is-row error';
        clear(row).append(icon('warn'), h('div', null,
          h('b', null, f.name), h('span', null, ` — ${msg}`),
          details.length ? h('ul', { class: 'error-list' }, details.slice(0, 6).map((d) => h('li', null, String(d)))) : null));
      };
      if (f.size > MAX_BYTES) { fail(`This file is larger than ${Math.round(MAX_BYTES / 1048576)} MB, which is too big for a song file.`); continue; }
      if (f.size === 0) { fail('The file is empty.'); continue; }
      let r, saved;
      try { r = await readFile(f); }
      catch (e) { fail(e?.message || 'this file could not be read.', e?.details || e?.errors || []); continue; }
      if (r.kind === 'pack') {
        try { saved = await savePack(r.pack.id, r.songs); }
        catch (e) { fail(`The course pack couldn't be saved: ${e.message}`); continue; }
        for (const s of saved.songs) forgetSong(s.id);
        showPackOk(row, f, r, saved);
        continue;
      }
      try { saved = await saveImport(r.song, { reservedIds: reserved }); }
      catch (e) { fail(`It couldn't be saved: ${e.message}`); continue; }
      showOk(row, f, r, saved);
    }
    await renderList();
    try { firstRow?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } catch { /* old browser */ }
  }

  // A file with several parts/tracks (or meant for the other instrument) can be re-read in place.
  function showOk(row, f, r, saved) {
    row.className = 'is-row ok';
    const controls = h('div', { class: 'is-controls' });
    const reread = async (opts) => {
      for (const c of controls.querySelectorAll('select')) c.disabled = true;
      try {
        const next = await readFile(f, opts);
        const again = await saveImport({ ...next.song, id: saved.id, importedAt: saved.importedAt }, { replace: true });
        forgetSong(saved.id);
        showOk(row, f, next, again);
        await renderList();
      } catch (e) {
        for (const c of controls.querySelectorAll('select')) c.disabled = false;
        controls.append(h('span', { class: 'err' }, ` ${e?.message || e}`));
      }
    };
    const parts = Array.isArray(r.parts) ? r.parts : [];
    if (parts.length > 1) {
      const sel = h('select', { class: 'select small', 'aria-label': 'Part to play', onchange: (e) => reread({ part: Number(e.target.value), instrument: saved.instrument }) },
        parts.map((p, i) => h('option', { value: String(p.index ?? i) },
          [p.name || `Part ${i + 1}`, Number.isFinite(p.notes) ? `${p.notes} notes` : null, p.drums || p.percussion ? 'drums' : null].filter(Boolean).join(' · '))));
      sel.value = String(r.part ?? parts[0].index ?? 0);
      controls.append(h('label', { class: 'is-ctl' }, h('span', null, 'Part'), sel));
    }
    if (r.kind === 'text') {
      // a text exercise names its own instrument; the menu could not change it and silently snapped back
      controls.append(h('span', { class: 'hint' }, `For ${saved.instrument === 'piano' ? 'piano' : 'guitar'}: change the “instrument:” line in the file to switch.`));
    } else {
      const inst = h('select', { class: 'select small', 'aria-label': 'Play it on', onchange: (e) => reread({ part: r.part ?? undefined, instrument: e.target.value }) },
        h('option', { value: 'guitar' }, 'Guitar'), h('option', { value: 'piano' }, 'Piano'));
      inst.value = saved.instrument === 'piano' ? 'piano' : 'guitar';
      controls.append(h('label', { class: 'is-ctl' }, h('span', null, 'Play on'), inst));
    }
    const warnings = Array.isArray(r.warnings) ? r.warnings.filter(Boolean) : [];
    clear(row).append(icon('check'), h('div', { class: 'is-main' },
      h('b', null, saved.title || saved.id),
      h('span', null, ` added from ${f.name} · ${countLabel(saved)}`),
      controls,
      warnings.length ? h('details', { class: 'is-warn' }, h('summary', null, `${warnings.length} thing${warnings.length === 1 ? '' : 's'} to know about this file`),
        h('ul', { class: 'error-list' }, warnings.slice(0, 12).map((w) => h('li', null, String(w))))) : null),
    h('a', { class: 'btn ghost small', href: `#/song/${encodeURIComponent(saved.id)}` }, icon('play'), 'Play'));
  }

  await renderList();
  return () => {
    window.removeEventListener('dragover', onEnter);
    window.removeEventListener('drop', onDrop);
  };
}
