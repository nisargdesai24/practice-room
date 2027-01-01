// Song setup: what the song is, and how to practise it (speed, mode, loop, metronome) before Start.

import { h, icon, starsEl, pct, fmtTime, segmented, toggle, clear } from './dom.js';
import { getSettings, listImports, getProgress, getSetup, saveSetup } from '../store.js';
import { loadSong } from './catalog.js';
import { buildTargets, songLengthBeats, beatToSec } from '../model.js';
import { createHighway } from './highway.js';
import { createPianoRoll } from './pianoroll.js';
import { startListening } from './mic-help.js';

export function songErrorView(err, { title = 'This song can’t be opened' } = {}) {
  return h('div', { class: 'page narrow' },
    h('div', { class: 'empty card', role: 'alert' }, icon('warn', 'lg'),
      h('h2', null, title),
      h('p', null, err?.message || String(err)),
      err?.details?.length ? h('ul', { class: 'error-list' }, err.details.slice(0, 8).map((d) => h('li', null, String(d)))) : null,
      h('div', { class: 'row gap center' },
        h('a', { class: 'btn primary', href: '#/home' }, icon('home'), 'Back to the library'),
        h('a', { class: 'btn ghost', href: '#/import' }, icon('import'), 'Import screen'))));
}

export function speedLabel(s) { return `${Math.round(s * 100)} %`; }

/** 'Practised in Wait mode · 81 %', 'Practised at 75 % speed · 81 %': why a practice score earned no stars. */
export function practiceText(p) {
  if (!p) return '';
  const how = p.mode === 'wait' ? ' in Wait mode' : (p.speed != null && p.speed < 0.999 ? ` at ${speedLabel(p.speed)} speed` : (p.looped ? ' on a loop' : ''));
  return `Practised${how} · ${pct(p.accuracy)} %`;
}

export async function mount(el, { app, route, alive }) {
  let id = route.id;
  el.append(h('div', { class: 'page loading' }, h('div', { class: 'spinner', 'aria-label': 'Loading' })));
  let song;
  try {
    if (id === 'shared' && route.query.has('lesson')) {
      const { openTeacherLink } = await import('./teacher.js');
      id = await openTeacherLink(route, alive);
      if (!alive()) return;
    } else if (id.startsWith('lesson.')) {      const { openExercise } = await import('./lesson-link.js');      id = await openExercise(route, alive);      if (!alive()) return;    } else if (id.startsWith('link.')) {
      const { openLesson } = await import('./lesson-link.js');
      id = await openLesson(route, alive);
      if (!alive()) return;
    }
    song = await loadSong(id);
  } catch (e) { if (alive()) clear(el).append(songErrorView(e)); return; }
  if (!alive()) return;

  let targets = [];
  try { targets = buildTargets(song); } catch (e) { clear(el).append(songErrorView(e)); return; }
  let lenBeats = 0;
  try { lenBeats = songLengthBeats(song); } catch { lenBeats = 0; }
  const lenSec = (() => { try { return beatToSec(song, lenBeats, 1); } catch { return lenBeats * 60 / song.bpm; } })();

  let picker = null;
  if (song.pack && song.source === 'import') {
    const siblings = (await listImports()).filter(s => s.pack?.id === song.pack.id).reverse();
    if (!alive()) return;
    if (siblings.length > 1) {
      const groups = new Map();
      for (const s of siblings) {
        const group = s.pack.group || song.pack.title;
        if (!groups.has(group)) groups.set(group, h('optgroup', { label: group }));
        groups.get(group).append(h('option', { value: s.id }, s.title));
      }
      picker = h('select', { class: 'select', 'aria-label': 'Choose lesson', value: id,
        onchange: e => app.navigate('song', e.target.value) }, [...groups.values()]);
    }
  }
  const setup = getSetup(id);
  const settings = getSettings();
  const prog = getProgress(id);
  const isPiano = song.instrument === 'piano';

  // ---------- info column ----------
  const tempoVal = h('span', { class: 'stat-val' });
  const lenVal = h('span', { class: 'stat-val' });
  const updateStats = () => {
    const bpm = Math.round(song.bpm * setup.speed);
    tempoVal.textContent = setup.speed === 1 ? `${song.bpm}` : `${bpm}`;
    tempoVal.title = setup.speed === 1 ? '' : `${song.bpm} bpm at full speed`;
    let span = lenSec;
    if (setup.loop) { try { span = beatToSec(song, setup.loop.endBeat, 1) - beatToSec(song, setup.loop.startBeat, 1); } catch { /* keep */ } }
    lenVal.textContent = fmtTime(span / setup.speed);
  };

  const bestBox = h('div', { class: 'best-box' });
  if (prog.best) {
    bestBox.append(starsEl(prog.best.stars), h('span', null, `Best ${pct(prog.best.accuracy)} %`));
  } else if (prog.practice) {
    bestBox.append(starsEl(0), h('span', null, practiceText(prog.practice)));
  } else {
    bestBox.append(starsEl(0), h('span', { class: 'muted' }, 'No score yet — stars come from a full run at 100 %'));
  }

  const previewCanvas = h('canvas', { class: 'preview-canvas', 'aria-label': 'Preview of the first bars' });
  const info = h('div', { class: 'setup-info card' },
    h('div', { class: 'chips' },
      h('span', { class: 'chip' }, icon(isPiano ? 'piano' : 'guitar'), isPiano ? 'Piano' : 'Guitar'),
      song.level ? h('span', { class: 'chip' }, `Level ${song.level}`) : null,
      song.source === 'import' ? h('span', { class: 'chip' }, icon('files'), 'My file') : null),
    h('h1', { class: 'song-title' }, song.title || id),
    song.artist ? h('p', { class: 'song-artist' }, song.artist) : null,
    h('div', { class: 'stats' },
      h('div', { class: 'stat' }, h('span', { class: 'stat-label' }, 'Tempo'), h('span', null, tempoVal, h('span', { class: 'unit' }, ' bpm'))),
      h('div', { class: 'stat' }, h('span', { class: 'stat-label' }, 'Length'), lenVal),
      h('div', { class: 'stat' }, h('span', { class: 'stat-label' }, isPiano ? 'Notes' : 'Notes & chords'), h('span', { class: 'stat-val' }, String(targets.length)))),
    h('div', { class: 'preview' }, previewCanvas),
    bestBox);

  // ---------- options column ----------
  const speedOut = h('output', { class: 'speed-out' }, speedLabel(setup.speed));
  const speedInput = h('input', {
    type: 'range', min: 25, max: 150, step: 5, value: String(Math.round(setup.speed * 100)), 'aria-label': 'Speed',
    oninput: (e) => setSpeed(Number(e.target.value) / 100),
  });
  const quick = [50, 75, 100].map((v) => h('button', { type: 'button', class: 'chip-btn', 'data-v': v, onclick: () => setSpeed(v / 100) }, `${v} %`));
  function setSpeed(s) {
    setup.speed = Math.max(0.25, Math.min(1.5, Math.round(s * 20) / 20));
    speedInput.value = String(Math.round(setup.speed * 100));
    speedOut.textContent = speedLabel(setup.speed);
    for (const q of quick) q.setAttribute('aria-pressed', String(Number(q.dataset.v) === Math.round(setup.speed * 100)));
    saveSetup(id, { speed: setup.speed });
    updateStats();
    scoreNote();
  }

  const modeHint = h('p', { class: 'hint' });
  const singleNote = targets.length > 0 && targets.every(t => t.kind !== 'chord' && t.midis?.length === 1);
  const assist = toggle(setup.beginnerAssist, (v) => {
    setup.beginnerAssist = v;
    saveSetup(id, { beginnerAssist: v });
  }, { label: 'Beginner Assist', hint: 'Single-note exercises react sooner and show early or late without marking a correct note wrong.' });
  const setModeHint = () => {
    assist.hidden = !singleNote;
    modeHint.textContent = setup.mode === 'wait'
      ? 'The song stops at each note and waits until you play it. The right note advances the exercise; timing feedback doesn’t block you.'
      : 'The song keeps going like a real performance. Timing counts.';
  };
  setModeHint();
  const mode = segmented([
    { value: 'play', label: 'Play', icon: 'play' },
    { value: 'wait', label: 'Wait for me', icon: 'wait' },
  ], setup.mode, (v) => { setup.mode = v; saveSetup(id, { mode: v }); setModeHint(); scoreNote(); }, { label: 'Mode' });

  const sections = Array.isArray(song.sections) ? song.sections.filter((s) => s.endBeat > s.startBeat) : [];
  const loopChips = h('div', { class: 'chips wrap', role: 'radiogroup', 'aria-label': 'Loop a section' });
  const loopOptions = [{ name: 'Whole song', loop: null }, ...sections.map((s) => ({ name: s.name || 'Section', loop: { startBeat: s.startBeat, endBeat: s.endBeat, name: s.name || '' } }))];
  const same = (a, b) => (!a && !b) || (a && b && a.startBeat === b.startBeat && a.endBeat === b.endBeat);
  for (const o of loopOptions) {
    const b = h('button', {
      type: 'button', role: 'radio', class: 'chip-btn', 'aria-checked': String(same(o.loop, setup.loop)),
      onclick: () => {
        setup.loop = o.loop;
        saveSetup(id, { loop: o.loop });
        for (const x of loopChips.children) x.setAttribute('aria-checked', String(x === b));
        updateStats(); scoreNote();
      },
    }, o.loop ? icon('loop') : null, o.name);
    loopChips.append(b);
  }
  if (setup.loop && !loopOptions.some((o) => same(o.loop, setup.loop))) { setup.loop = null; saveSetup(id, { loop: null }); loopChips.firstChild?.setAttribute('aria-checked', 'true'); }

  const metro = toggle(setup.metronome, (v) => { setup.metronome = v; saveSetup(id, { metronome: v }); }, { label: 'Metronome', hint: 'Clicks on every beat. Use headphones if you can.' });

  const scoreNoteEl = h('p', { class: 'hint score-note' });
  function scoreNote() {
    const counts = setup.mode === 'play' && setup.speed >= 1 && !setup.loop;
    scoreNoteEl.textContent = counts ? 'This run counts towards your stars.' : 'Practice run — your best practice score is kept, stars need Play mode at 100 % or faster, whole song.';
  }
  scoreNote();

  const lat = settings.latencyMs;
  const calib = lat == null
    ? h('div', { class: 'notice warn' }, icon('warn'), h('span', null, 'Timing isn’t calibrated on this device yet, so “early/late” may be off. '), h('a', { href: '#/calibrate' }, 'Calibrate (about 30 s)'))
    : h('div', { class: 'notice' }, icon('check'), h('span', null, `Latency ${Math.round(lat)} ms is subtracted. `), h('a', { href: '#/calibrate' }, 'Recalibrate'));

  const startBtn = h('button', { class: 'btn primary xl start-btn', type: 'button', onclick: start }, icon('play'), 'Start');
  const opts = h('div', { class: 'setup-opts card' },
    h('div', { class: 'field' }, h('div', { class: 'field-head' }, h('label', null, 'Speed'), speedOut),
      speedInput, h('div', { class: 'chips' }, quick)),
    h('div', { class: 'field' }, h('div', { class: 'field-head' }, h('label', null, 'Mode')), mode, modeHint, assist),
    // Start right after the two choices most runs need, so it is on the first screen of a tablet too
    h('div', { class: 'start-row' }, startBtn, h('a', { class: 'btn ghost', href: '#/tuner' }, icon('tuner'), 'Tune first')),
    scoreNoteEl,
    h('p', { class: 'hint landscape-hint' }, icon('rotate'), 'The play screen works best with your phone sideways.'),
    sections.length ? h('div', { class: 'field' }, h('div', { class: 'field-head' }, h('label', null, 'Loop a section')), loopChips) : null,
    h('div', { class: 'field' }, metro),
    calib);

  clear(el).append(h('div', { class: 'page setup' },
    h('a', { class: 'back-link', href: song.source === 'import' ? '#/home' : '#/home' }, icon('back'), 'Library'),
    picker && h('div', { class: 'chips', style: {marginBottom:'14px'} }, picker),
    h('div', { class: 'setup-grid' }, info, opts)));
  setSpeed(setup.speed);
  updateStats();

  // static preview of the opening bars
  let preview = null;
  try {
    preview = isPiano
      ? createPianoRoll(previewCanvas, { song, targets, options: { noteNames: settings.noteNames } })
      : createHighway(previewCanvas, { song, targets, options: { highStringTop: settings.highStringTop, leftHanded: settings.leftHanded } });
  } catch (e) { console.error(e); }
  let raf = 0;
  const drawPreview = () => { raf = 0; try { preview?.render(-0.2, { pendingId: null }); } catch (e) { console.error(e); } };
  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => { if (!raf) raf = requestAnimationFrame(drawPreview); }) : null;
  ro?.observe(previewCanvas);
  raf = requestAnimationFrame(drawPreview);

  let starting = false;
  async function start() {
    if (starting) return;
    starting = true;
    startBtn.disabled = true;
    try {
      // the metronome is saved only from this song's own switch, so the Settings default still reaches it
      saveSetup(id, { speed: setup.speed, mode: setup.mode, loop: setup.loop });
      // Start the mic inside this click: browsers (Safari especially) only open audio from a tap.
      const hub = app.audio.sim ? app.audio : await startListening(app, { instrument: song.instrument });
      if (!hub || !alive()) return;
      app.state.autostart = id;
      app.navigate('play', id);
    } finally {
      starting = false;
      startBtn.disabled = false;
    }
  }

  const onKey = (e) => { if (e.key === 'Enter' && e.target === document.body) start(); };
  document.addEventListener('keydown', onKey);
  return () => {
    document.removeEventListener('keydown', onKey);
    ro?.disconnect();
    if (raf) cancelAnimationFrame(raf);
    preview?.destroy();
  };
}
