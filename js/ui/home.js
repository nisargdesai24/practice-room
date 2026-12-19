// Library: Guitar / Piano / My files, course levels with stars and best scores, and a Continue card.

import { h, icon, starsEl, pct, segmented, clear } from './dom.js';
import { getSettings, setSettings, getProgress, lastPlayed, listImports } from '../store.js';
import { loadIndex, levelsFor, hydrate, displayTitle, nextSongId, packOrder } from './catalog.js';
import { practiceText } from './setup.js';

function bestLine(id) {
  const p = getProgress(id);
  if (p.best) return { stars: p.best.stars, text: `Best ${pct(p.best.accuracy)} %` };
  if (p.practice) return { stars: 0, text: practiceText(p.practice) };
  return { stars: 0, text: 'Not played yet' };
}

function songCard(e, { instrument } = {}) {
  const b = bestLine(e.id);
  const card = h('a', { class: `song-card ${e.broken ? 'broken' : ''}`, href: `#/song/${encodeURIComponent(e.id)}`, 'data-id': e.id },
    h('span', { class: 'sc-top' },
      h('span', { class: 'sc-icon' }, icon((e.instrument || instrument) === 'piano' ? 'piano' : 'guitar')),
      e.bpm ? h('span', { class: 'sc-bpm' }, `${e.bpm} bpm`) : null),
    h('span', { class: 'sc-title' }, displayTitle(e)),
    e.artist ? h('span', { class: 'sc-artist' }, e.artist) : null,
    e.desc ? h('span', { class: 'sc-desc' }, e.desc) : null,
    h('span', { class: 'sc-foot' }, starsEl(b.stars, { size: 'sm' }), h('span', { class: 'sc-best' }, b.text)));
  return card;
}

export async function mount(el, { app, alive }) {
  let tab = getSettings().libraryTab;
  const tabsHost = h('div', { class: 'lib-tabs' });
  const body = h('div', { class: 'lib-body', id: 'lib-body' });
  const cont = h('div', { class: 'continue-host' });
  el.append(h('div', { class: 'page home' },
    h('div', { class: 'home-head' },
      h('div', null, h('h1', null, 'Library'), h('p', { class: 'muted' }, 'Pick a lesson, play it on your instrument, and the app listens and scores every note.')),
      cont),
    tabsHost, body));

  const tabs = segmented([
    { value: 'guitar', label: 'Guitar', icon: 'guitar' },
    { value: 'piano', label: 'Piano', icon: 'piano' },
    { value: 'files', label: 'My files', icon: 'files' },
  ], tab, (v) => { tab = v; setSettings({ libraryTab: v }); renderBody(); }, { label: 'Library section' });
  tabs.classList.add('big');
  tabsHost.append(tabs);

  let index = null, indexError = null;
  try { index = await loadIndex(); } catch (e) { indexError = e; }
  if (!alive()) return;

  async function renderContinue() {
    clear(cont);
    const id = lastPlayed();
    let entry = id && index?.entries.find((e) => e.id === id);
    if (!entry && id) {
      try { const imp = (await listImports()).find((s) => s.id === id); if (imp) entry = { id, title: imp.title, instrument: imp.instrument, bpm: imp.bpm }; } catch { /* ignore */ }
    }
    let label = 'Continue';
    // the last song is mastered (3 stars): point at the next one instead
    if (entry && getProgress(entry.id).best?.stars === 3) {
      const nid = await nextSongId(entry.id);
      const next = nid && (index?.entries.find((e) => e.id === nid) || (await listImports().catch(() => [])).find((s) => s.id === nid));
      if (next) { entry = { id: nid, title: next.title, instrument: next.instrument, bpm: next.bpm }; label = 'Continue · next lesson'; }
    }
    if (!entry && index?.entries.length) {
      const inst = tab === 'piano' ? 'piano' : 'guitar';
      entry = levelsFor(index.entries, inst)[0]?.songs[0] || index.entries[0];
      label = 'Start here';
    }
    if (!entry || !alive()) return;
    const b = bestLine(entry.id);
    const inst = entry.instrument === 'piano' ? 'piano' : 'guitar';
    clear(cont);
    cont.append(h('a', { class: 'continue-card', href: `#/song/${encodeURIComponent(entry.id)}` },
      h('span', { class: 'cc-play' }, icon('play')),
      h('span', { class: 'cc-text' },
        // say which instrument the lesson is for: a piano student's first tap must not open a guitar lesson
        h('span', { class: 'cc-label' }, icon(inst, 'sm'), label === 'Start here' ? `${label} · ${inst === 'piano' ? 'Piano' : 'Guitar'}` : label),
        h('span', { class: 'cc-title' }, displayTitle(entry)),
        h('span', { class: 'cc-meta' }, b.text))));
  }

  function renderCourse(instrument) {
    if (indexError) {
      return h('div', { class: 'empty card' }, icon('warn', 'lg'),
        h('h3', null, 'Lessons could not be loaded'),
        h('p', null, indexError.message),
        h('button', { class: 'btn primary', type: 'button', onclick: () => app.router.render() }, icon('restart'), 'Try again'));
    }
    const levels = levelsFor(index.entries, instrument);
    if (!levels.length) {
      return h('div', { class: 'empty card' }, icon(instrument === 'piano' ? 'piano' : 'guitar', 'lg'),
        h('h3', null, `No ${instrument} lessons yet`),
        h('p', null, 'You can still import your own songs.'),
        h('a', { class: 'btn primary', href: '#/import' }, icon('import'), 'Import a song'));
    }
    const frag = h('div', { class: 'levels' });
    for (const lv of levels) {
      const earned = lv.songs.reduce((a, s) => a + (getProgress(s.id).best?.stars || 0), 0);
      const max = lv.songs.length * 3;
      const grid = h('div', { class: 'cards' }, lv.songs.map((s) => songCard(s, { instrument })));
      frag.append(h('section', { class: 'level' },
        h('div', { class: 'level-head' },
          h('span', { class: 'level-num' }, `Level ${lv.level}`),
          lv.title ? h('h2', null, lv.title) : null,
          h('span', { class: 'level-stars', title: `${earned} of ${max} stars` }, icon('star'), `${earned} / ${max}`)),
        lv.goal ? h('p', { class: 'level-goal' }, lv.goal) : null,
        h('div', { class: 'level-bar', role: 'presentation' }, h('span', { style: { width: `${max ? (earned / max) * 100 : 0}%` } })),
        grid));
    }
    // titles/bpm missing from the index are filled from the song files, card by card
    const missing = levels.flatMap((l) => l.songs).filter((e) => !e.title || e.bpm == null);
    if (missing.length) {
      hydrate(missing, (e) => {
        if (!alive()) return;
        const old = frag.querySelector(`.song-card[data-id="${CSS.escape(e.id)}"]`);
        old?.replaceWith(songCard(e, { instrument }));
      });
    }
    return frag;
  }

  async function renderFiles() {
    let list = [];
    let err = null;
    try { list = await listImports(); } catch (e) { err = e; }
    const wrap = h('div', { class: 'files' });
    if (err) wrap.append(h('div', { class: 'empty card' }, icon('warn', 'lg'), h('h3', null, 'Your files could not be read'), h('p', null, err.message)));
    else if (!list.length) {
      wrap.append(h('div', { class: 'empty card' }, icon('files', 'lg'),
        h('h3', null, 'No imported songs yet'),
        h('p', null, 'Bring your own MusicXML, MIDI, Guitar Pro or text exercises. They stay in this browser.'),
        h('a', { class: 'btn primary', href: '#/import' }, icon('import'), 'Import songs')));
    } else {
      // course packs first, part by part in the teacher's order (like the course levels), then loose songs
      const packs = new Map();
      for (const s of list.filter((x) => x.pack?.id).sort(packOrder)) {
        const p = packs.get(s.pack.id) || { title: s.pack.title || 'Course pack', groups: new Map() };
        const key = s.pack.groupIndex ?? 0;
        const g = p.groups.get(key) || { title: s.pack.group || `Part ${key + 1}`, songs: [] };
        g.songs.push(s);
        p.groups.set(key, g);
        packs.set(s.pack.id, p);
      }
      const loose = list.filter((x) => !x.pack?.id);
      const lessons = list.length - loose.length;
      const count = [
        lessons ? `${lessons} lesson${lessons === 1 ? '' : 's'} from ${packs.size === 1 ? 'a course pack' : `${packs.size} course packs`}` : null,
        loose.length ? `${loose.length} song${loose.length === 1 ? '' : 's'}` : null,
      ].filter(Boolean).join(' · ');
      wrap.append(h('div', { class: 'files-head' },
        h('p', { class: 'muted' }, `${count} in this browser`),
        h('a', { class: 'btn ghost', href: '#/import' }, icon('import'), 'Import more')));
      const card = (s, group) => songCard({ id: s.id, title: s.title, artist: s.artist && s.artist !== group ? s.artist : '', instrument: s.instrument, bpm: s.bpm });
      for (const p of packs.values()) {
        const levels = h('div', { class: 'levels pack' });
        if (packs.size > 1 || loose.length) levels.append(h('h2', { class: 'pack-title' }, p.title));
        let n = 0;
        for (const g of p.groups.values()) {
          n++;
          const earned = g.songs.reduce((a, s) => a + (getProgress(s.id).best?.stars || 0), 0);
          const max = g.songs.length * 3;
          levels.append(h('section', { class: 'level' },
            h('div', { class: 'level-head' },
              h('span', { class: 'level-num' }, `Part ${n}`),
              h('h2', null, g.title),
              h('span', { class: 'level-stars', title: `${earned} of ${max} stars` }, icon('star'), `${earned} / ${max}`)),
            h('div', { class: 'level-bar', role: 'presentation' }, h('span', { style: { width: `${max ? (earned / max) * 100 : 0}%` } })),
            h('div', { class: 'cards' }, g.songs.map((s) => card(s, g.title)))));
        }
        wrap.append(levels);
      }
      if (loose.length) {
        if (packs.size) wrap.append(h('h2', { class: 'pack-title' }, 'Your songs'));
        wrap.append(h('div', { class: 'cards' }, loose.map((s) => card(s, ''))));
      }
    }
    return wrap;
  }

  let renderSeq = 0;
  async function renderBody() {
    const seq = ++renderSeq;
    const content = tab === 'files' ? await renderFiles() : renderCourse(tab);
    if (seq !== renderSeq || !alive()) return;
    clear(body).append(content);
    renderContinue();
  }
  await renderBody();
  return () => { renderSeq++; };
}
