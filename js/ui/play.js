// Play screen: highway / piano roll, live score, count-in, pause, speed, restart, input meter.

import { h, icon, clear, fmtInt, pct, toast, reducedMotion } from './dom.js';
import { getSettings, getSetup, saveSetup, recordRun } from '../store.js';
import { loadSong } from './catalog.js';
import { buildTargets, midiToName } from '../model.js';
import { createHighway } from './highway.js';
import { createPianoRoll } from './pianoroll.js';
import { PracticeSession } from './session.js';
import { startListening, micErrorPanel, silentBanner } from './mic-help.js';
import { songErrorView, speedLabel } from './setup.js';
import { noteName } from './render-util.js';
import { inputMeter } from './meter.js';

function nameOf(midi) {
  try { const n = midiToName(Math.round(midi)); if (n) return n; } catch { /* fall back */ }
  return noteName(midi);
}

function targetLabel(t) {
  if (!t) return '';
  if (t.kind === 'chord' && t.name) return t.name;
  if ((t.midis || []).length > 1) return t.midis.map(nameOf).join(' ');
  const n = nameOf(t.midis?.[0]);
  return t.string ? `${n} · string ${t.string}, fret ${t.fret}` : n;
}

export async function mount(el, { app, route, alive }) {
  const id = route.id;
  el.append(h('div', { class: 'page loading' }, h('div', { class: 'spinner', 'aria-label': 'Loading' })));
  let song, targets;
  try {
    song = await loadSong(id);
    targets = buildTargets(song);
  } catch (e) { if (alive()) clear(el).append(songErrorView(e)); return; }
  if (!alive()) return;
  if (!targets.length) { clear(el).append(songErrorView(new Error('This song has no notes to play.'))); return; }

  const settings = getSettings();
  const setup = getSetup(id);
  const isPiano = song.instrument === 'piano';
  const hub = app.audio;
  hub.configure({ instrument: song.instrument });

  // ---------- DOM ----------
  const $ = {};
  const stat = (cls, label, val = '0', ico = null) => h('div', { class: `pt-stat ${cls}` },
    h('span', { class: 'v' }, ico ? icon(ico) : null, $[cls] = h('span', null, val)), h('span', { class: 'l' }, label));
  $.progress = h('span', { class: 'bar' });
  $.speedBtn = h('button', { class: 'tool-btn speed-btn', type: 'button', 'aria-label': 'Speed', 'aria-haspopup': 'true', onclick: () => toggleSpeedPop() }, icon('speed'), $.speedVal = h('span', null, speedLabel(setup.speed)));
  $.meter = inputMeter(hub, { gateDb: settings.gateDb, compact: true });
  $.note = h('span', { class: 'det-note', 'aria-live': 'off' }, '—');
  $.finish = h('button', { class: 'tool-btn finish-btn', type: 'button', hidden: !setup.loop, onclick: () => finish() }, icon('check'), h('span', null, 'Finish'));
  const top = h('div', { class: 'play-top' },
    h('button', { class: 'tool-btn', type: 'button', 'aria-label': 'Pause', onclick: () => pause(true) }, icon('pause')),
    h('div', { class: 'pt-title' },
      h('span', { class: 'pt-name' }, song.title || id, setup.loop ? h('span', { class: 'pt-loop' }, icon('loop'), setup.loop.name || 'Loop') : null,
        setup.mode === 'wait' ? h('span', { class: 'pt-loop' }, icon('wait'), 'Wait') : null),
      h('div', { class: 'pt-progress', role: 'progressbar', 'aria-label': 'Song progress' }, $.progress)),
    h('div', { class: 'pt-stats' },
      stat('score', 'Score'),
      stat('streak', 'Streak', '0', 'flame'),
      stat('accuracy', 'Accuracy', '–')),
    h('div', { class: 'pt-tools' },
      $.finish,
      $.speedBtn,
      h('button', { class: 'tool-btn', type: 'button', 'aria-label': 'Restart', onclick: () => restart() }, icon('restart')),
      h('div', { class: 'pt-input', title: 'Input level and the note we hear' }, $.meter.el, $.note)));

  const canvas = h('canvas', { class: 'stage-canvas', 'aria-label': isPiano ? 'Falling notes onto a piano keyboard' : 'Guitar tab highway' });
  $.countin = h('div', { class: 'countin', 'aria-live': 'assertive' });
  $.listen = h('div', { class: 'listen-pill', hidden: true }, h('span', { class: 'dots' }, h('i'), h('i'), h('i')), 'Listening…');
  $.wait = h('div', { class: 'wait-pill', hidden: true });
  $.caption = h('div', { class: 'caption', hidden: true });
  $.banners = h('div', { class: 'banners' });
  $.overlay = h('div', { class: 'overlay-host' });
  $.speedPop = h('div', { class: 'speed-pop', hidden: true, role: 'dialog', 'aria-label': 'Speed' });
  const stage = h('div', { class: `stage ${isPiano ? 'piano' : 'guitar'}${!isPiano && settings.leftHanded ? ' lefty' : ''}` }, canvas, $.caption, $.countin, $.listen, $.wait, $.banners, $.speedPop, $.overlay);
  const root = h('div', { class: 'play', 'data-instrument': song.instrument }, top, stage);
  clear(el).append(root);

  // ---------- renderer ----------
  const rend = isPiano
    ? createPianoRoll(canvas, { song, targets, options: { noteNames: settings.noteNames, loop: setup.loop } })
    : createHighway(canvas, { song, targets, options: { highStringTop: settings.highStringTop, leftHanded: settings.leftHanded, loop: setup.loop } });

  const params = app.params;
  const simOpts = {
    offset: params.has('simoffset') ? Number(params.get('simoffset')) : undefined,
    latencyMs: params.has('lat') ? Number(params.get('lat')) : undefined,
    countInBars: params.has('countin') ? Number(params.get('countin')) : undefined,
  };
  let session = new PracticeSession({ song, targets, hub, settings, setup, sim: simOpts });
  wireSession(session);
  app.debug.session = session;

  function wireSession(s) {
    s.on('judge', (j) => {
      rend.judge(j.targetId, j.result, { offsetMs: j.offsetMs });
      if (j.result !== 'miss' && s.stats.streak > 0 && s.stats.streak % 10 === 0) streakFlash(s.stats.streak);
    });
    s.on('pass', ({ passes }) => {
      const last = passes[passes.length - 1];
      toast(`Loop pass ${passes.length}: ${pct(last.accuracy)} %`, { ms: 2200 });
      rend.reset();
    });
    s.on('ended', (summary) => onEnded(summary));
  }

  function streakFlash(n) {
    const f = h('div', { class: 'streak-flash' }, icon('flame'), `${n} in a row!`);
    stage.append(f);
    setTimeout(() => f.remove(), 1400);
  }

  // ---------- overlays ----------
  function showOverlay(node) { clear($.overlay).append(node); $.overlay.hidden = false; }
  function hideOverlay() { clear($.overlay); $.overlay.hidden = true; }

  function startOverlay(message) {
    const btn = h('button', { class: 'btn primary xl', type: 'button', onclick: () => begin(true) }, icon('play'), 'Start');
    showOverlay(h('div', { class: 'overlay center' },
      h('div', { class: 'ov-card' },
        h('h2', null, song.title || id),
        h('p', null, message || 'Ready when you are. Tap Start and play along — the app listens through your microphone.'),
        btn,
        h('p', { class: 'hint keys' }, 'Space: start / pause · R: restart · Esc: pause'))));
    btn.focus();
  }

  function errorOverlay(err, retry) {
    showOverlay(h('div', { class: 'overlay center scroll' },
      h('div', { class: 'ov-card wide' },
        micErrorPanel(err, { onRetry: retry, onSettings: () => app.navigate('settings') }),
        h('div', { class: 'row gap center' }, h('a', { class: 'btn ghost', href: `#/song/${encodeURIComponent(id)}` }, icon('back'), 'Song setup')))));
  }

  let starting = false;
  async function begin(fromTap) {
    if (starting) return;
    starting = true;
    try {
      if (!hub.sim) {
        if (!hub.running) {
          if (!fromTap) { startOverlay(); return; }
          const ok = await startListening(app, { instrument: song.instrument });
          if (!alive()) return;
          if (!ok) { startOverlay(); return; }
        }
      }
      hideOverlay();
      ended = false;
      try {
        await session.start();
      } catch (e) {
        if (!alive()) return;
        console.error(e);
        if (e?.name === 'MicError') errorOverlay(e, () => begin(true));
        else errorOverlay(Object.assign(new Error(`Couldn’t start the song: ${e?.message || e}`), { kind: 'failed' }), () => begin(true));
        return;
      }
      if (!alive()) return;
      if (hub.ctx && hub.ctx.state !== 'running') {
        // audio exists but the browser kept it asleep (no tap yet): ask for one
        session.pause();
        showOverlay(h('div', { class: 'overlay center' }, h('div', { class: 'ov-card' },
          h('h2', null, 'Tap to start the sound'),
          h('p', null, 'Your browser needs a tap before it lets the app listen and click.'),
          h('button', { class: 'btn primary xl', type: 'button', onclick: async () => { await hub.resume(); hideOverlay(); await session.restart(); } }, icon('play'), 'Start'))));
      }
      requestWakeLock();
    } finally {
      starting = false;
    }
  }

  // ---------- pause / resume ----------
  let paused = false;
  let resumeTimer = null;
  function pause(showMenu = true) {
    const st = session.state;
    if (st === 'ended' || st === 'idle' || paused) return;
    session.pause();
    paused = true;
    $.countin.textContent = '';
    lastCount = null;
    if (showMenu) pauseOverlay();
  }

  function pauseOverlay() {
    const resumeBtn = h('button', { class: 'btn primary xl', type: 'button', onclick: () => resume() }, icon('play'), 'Resume');
    showOverlay(h('div', { class: 'overlay center' }, h('div', { class: 'ov-card' },
      h('h2', null, 'Paused'),
      h('div', { class: 'ov-actions' },
        resumeBtn,
        h('button', { class: 'btn ghost', type: 'button', onclick: () => restart() }, icon('restart'), 'Restart'),
        h('a', { class: 'btn ghost', href: `#/song/${encodeURIComponent(id)}` }, icon('settings'), 'Song setup'),
        h('a', { class: 'btn ghost', href: '#/home' }, icon('home'), 'Library')))));
    resumeBtn.focus();
  }

  function resume() {
    if (!paused) return;
    hideOverlay();
    // The transport rewinds and plays a count-in bar on resume (its numbers show via the beat
    // events). Only a song without a count-in gets a short visual 3-2-1 here instead.
    if ((session.transport?.countInSec ?? 0) > 0) { paused = false; lastCount = null; session.resume(); return; }
    const beat = Math.min(0.8, Math.max(0.35, 60 / (song.bpm * session.speed)));
    let n = reducedMotion() ? 1 : 3;
    const step = () => {
      if (!alive() || !paused) return;
      if (n === 0) { $.countin.textContent = ''; paused = false; session.resume(); return; }
      showCount(n); n--;
      resumeTimer = setTimeout(step, beat * 1000);
    };
    clearTimeout(resumeTimer);
    step();
  }

  async function restart() {
    clearTimeout(resumeTimer);
    paused = false;
    hideOverlay();
    rend.reset();
    lastShown = {};
    ended = false;
    if (!hub.sim && !hub.running) { begin(true); return; }
    try { await session.restart(); } catch (e) { console.error(e); errorOverlay(Object.assign(e, { kind: e?.kind || 'failed' }), () => begin(true)); }
  }

  function finish() {
    const s = session.finishNow();
    if (!s) return;
  }

  // ---------- speed popover ----------
  function toggleSpeedPop(force) {
    const open = force ?? $.speedPop.hidden;
    if (!open) { $.speedPop.hidden = true; return; }
    const val = h('output', { class: 'sp-val' }, speedLabel(session.speed));
    const apply = (s) => {
      const v = Math.max(0.25, Math.min(1.5, Math.round(s * 20) / 20));
      session.setSpeed(v);
      saveSetup(id, { speed: v });
      val.textContent = speedLabel(v);
      $.speedVal.textContent = speedLabel(v);
    };
    clear($.speedPop).append(
      h('div', { class: 'sp-row' },
        h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Slower', onclick: () => apply(session.speed - 0.05) }, icon('minus')),
        val,
        h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Faster', onclick: () => apply(session.speed + 0.05) }, icon('plus'))),
      h('div', { class: 'chips' }, [50, 75, 100, 125].map((v) => h('button', { class: 'chip-btn', type: 'button', onclick: () => apply(v / 100) }, `${v} %`))),
      h('p', { class: 'hint' }, 'Stars count at 100 % or faster.'));
    $.speedPop.hidden = false;
  }
  const onDocClick = (e) => { if (!$.speedPop.hidden && !$.speedPop.contains(e.target) && !$.speedBtn.contains(e.target)) $.speedPop.hidden = true; };
  document.addEventListener('pointerdown', onDocClick);

  // ---------- end of song ----------
  let ended = false;
  function onEnded(summary) {
    if (ended) return;
    ended = true;
    const looped = !!setup.loop;
    let record = null;
    if (summary.total > 0 && !summary.partial) {
      try { record = recordRun(id, { accuracy: summary.accuracy, stars: summary.stars, speed: session.speed, mode: session.mode, looped }); } catch (e) { console.error(e); }
    }
    const result = { songId: id, title: song.title || id, instrument: song.instrument, summary, record, setup: { speed: session.speed, mode: session.mode, loop: setup.loop }, at: Date.now() };
    app.setResult(result);
    setTimeout(() => { if (alive()) app.navigate('results'); }, reducedMotion() ? 200 : 900);
  }

  // ---------- frame loop ----------
  let raf = 0;
  let lastShown = {};
  let lastCount = null;
  let silentDismissed = false;
  let silentShown = false;
  let frameErr = false;
  const texts = Array.isArray(song.text) ? [...song.text].sort((a, b) => a.beat - b.beat) : [];
  const spb = 60 / song.bpm;
  const gate = settings.gateDb;

  function showCount(n) {
    $.countin.textContent = String(n);
    $.countin.classList.remove('pop'); void $.countin.offsetWidth; $.countin.classList.add('pop');
  }

  function setText(key, node, value) {
    if (lastShown[key] === value) return;
    lastShown[key] = value;
    node.textContent = value;
  }

  function frame() {
    raf = requestAnimationFrame(frame);
    try {
      const f = session.tick();
      const det = session.detected();
      const pend = f.pending;
      let detected = null;
      if (det && hub.level() > gate) {
        const m = Math.round(det.midi);
        const tm = pend?.midis || [];
        const match = tm.some((x) => (settings.octaveLenient ? (x - m) % 12 === 0 : x === m));
        detected = { midi: det.midi, name: nameOf(det.midi), match };
      }
      rend.render(f.displayT, { pendingId: f.pendingId, held: f.held, detected, loop: setup.loop });

      // top bar
      const s = session.stats;
      setText('score', $.score, fmtInt(s.score));
      setText('streak', $.streak, String(s.streak));
      const acc = session.liveAccuracy();
      setText('acc', $.accuracy, acc == null ? '–' : `${pct(acc)} %`);
      const pw = `${(f.progress * 100).toFixed(1)}%`;
      if (lastShown.pw !== pw) { lastShown.pw = pw; $.progress.style.width = pw; }
      setText('note', $.note, detected ? detected.name : '—');
      $.note.classList.toggle('match', !!detected?.match);
      $.meter.update();

      // count-in
      if (f.countIn !== lastCount && !paused) {
        lastCount = f.countIn;
        if (f.countIn == null) $.countin.textContent = '';
        else showCount(f.countIn);
      }

      const playing = f.state === 'playing' || f.state === 'held';
      // listening state: nothing above the gate while the song runs
      const quiet = playing && hub.level() <= gate;
      if ($.listen.hidden === quiet) $.listen.hidden = !quiet;

      // wait-mode prompt
      const waitTxt = f.held && pend ? `Play ${targetLabel(pend)}` : '';
      if (lastShown.wait !== waitTxt) { lastShown.wait = waitTxt; $.wait.textContent = waitTxt; $.wait.hidden = !waitTxt; }

      // text hints from the song
      if (texts.length) {
        const beat = f.displayT / spb;
        let cur = '';
        for (const t of texts) { if (t.beat <= beat + 0.5) cur = t.text; else break; }
        if (lastShown.cap !== cur) { lastShown.cap = cur; $.caption.textContent = cur; $.caption.hidden = !cur; }
      }

      // dead input
      if (playing && !hub.sim && hub.silentFor() > 5 && !silentDismissed) {
        if (!silentShown) {
          silentShown = true;
          $.banners.append(silentBanner({ onSettings: () => app.navigate('settings'), onDismiss: () => { silentDismissed = true; clear($.banners); silentShown = false; } }));
        }
      } else if (silentShown && hub.silentFor() < 1) { clear($.banners); silentShown = false; }
    } catch (e) {
      if (!frameErr) { frameErr = true; console.error(e); toast(`Display problem: ${e.message}`, { kind: 'warn' }); }
    }
  }
  raf = requestAnimationFrame(frame);

  // ---------- keyboard, visibility, orientation, wake lock ----------
  const onKey = (e) => {
    if (e.target.closest?.('input, select, textarea')) return;
    if (e.key === ' ' || e.code === 'Space') {
      e.preventDefault();
      const st = session.state;
      if (st === 'idle' && !$.overlay.hidden) begin(true);
      else if (paused) resume();
      else pause(true);
    } else if (e.key === 'Escape') {
      if (!$.speedPop.hidden) { $.speedPop.hidden = true; return; }
      if (paused) resume(); else pause(true);
    } else if (e.key === 'r' || e.key === 'R') restart();
    else if (e.key === '+' || e.key === '=' || e.key === 'ArrowUp') { if (!paused) { session.setSpeed(Math.min(1.5, session.speed + 0.05)); $.speedVal.textContent = speedLabel(session.speed); saveSetup(id, { speed: session.speed }); } }
    else if (e.key === '-' || e.key === 'ArrowDown') { if (!paused) { session.setSpeed(Math.max(0.25, session.speed - 0.05)); $.speedVal.textContent = speedLabel(session.speed); saveSetup(id, { speed: session.speed }); } }
  };
  document.addEventListener('keydown', onKey);

  const onVis = () => { if (document.hidden) pause(true); };
  document.addEventListener('visibilitychange', onVis);

  let wakeLock = null;
  async function requestWakeLock() {
    try { if (navigator.wakeLock && !wakeLock) { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener?.('release', () => { wakeLock = null; }); } } catch { /* not allowed: fine */ }
  }

  const portraitMq = matchMedia('(orientation: portrait) and (max-width: 700px)');
  let rotateDismissed = false;
  const rotateEl = h('div', { class: 'rotate-prompt' },
    icon('rotate', 'xl'),
    h('h2', null, 'Turn your phone sideways'),
    h('p', null, 'The highway needs the width. Rotate to landscape for the best view.'),
    h('button', { class: 'btn ghost', type: 'button', onclick: () => { rotateDismissed = true; rotateEl.remove(); rend.resize(); } }, 'Continue in portrait'));
  const checkOrientation = () => {
    if (portraitMq.matches && !rotateDismissed) { if (!rotateEl.isConnected) root.append(rotateEl); }
    else rotateEl.remove();
    rend.resize();
  };
  portraitMq.addEventListener?.('change', checkOrientation);
  checkOrientation();

  // ---------- go ----------
  const auto = hub.sim || (app.state.autostart === id && hub.running);
  app.state.autostart = null;
  if (auto) begin(false); else startOverlay();

  return () => {
    cancelAnimationFrame(raf);
    clearTimeout(resumeTimer);
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('visibilitychange', onVis);
    document.removeEventListener('pointerdown', onDocClick);
    portraitMq.removeEventListener?.('change', checkOrientation);
    try { wakeLock?.release(); } catch { /* ignore */ }
    session.destroy();
    rend.destroy();
    $.meter.destroy();
    if (app.debug.session === session) app.debug.session = null;
  };
}
