// Results: stars, accuracy, judgement counts, timing tendency, best score, Retry / Slower / Next.

import { h, icon, starsEl, pct, fmtInt, clear, reducedMotion } from './dom.js';
import { getProgress, saveSetup } from '../store.js';
import { nextSongId } from './catalog.js';
import { startListening } from './mic-help.js';
import { speedLabel } from './setup.js';

function timingText(sum, mode) {
  const c = sum.counts || {};
  const m = sum.meanOffsetMs;
  const hits = (c.perfect || 0) + (c.good || 0) + (c.ok || 0);
  if (!hits && (c.extra || 0) > 0) {
    // notes were heard, just not the ones on screen
    return (c.octave || 0) * 2 >= c.extra
      ? { head: 'Right notes, wrong octave', text: 'We heard you, but higher or lower than the notes on screen. Check where you start: middle C is C4.' }
      : { head: 'We heard you', text: 'But not the notes on screen. Go slower and check each note before you play it.' };
  }
  // wait mode: the player sets the pace, so timing is not graded
  if (mode === 'wait') {
    const total = (c.perfect || 0) + (c.good || 0) + (c.ok || 0) + (c.miss || 0);
    return { head: 'Right first time', text: `${c.perfect || 0} of ${total} notes right on the first try.`, noCounts: true };
  }
  if (!hits || !Number.isFinite(m)) return { head: 'Timing', text: 'Not enough notes were heard to judge timing.' };
  const a = Math.abs(Math.round(m));
  if (a < 20) return { head: 'Right on time', text: `On average within ${Math.max(1, a)} ms of the beat.` };
  // the same offset on every note is the phone's sound delay, not the player
  if (a > 35 && hits >= 4 && Number.isFinite(sum.sdOffsetMs) && sum.sdOffsetMs < 15) {
    return { head: `Every note about ${a} ms ${m < 0 ? 'early' : 'late'}`, text: 'Always the same amount: that is probably your device’s sound delay, not you.', calibrate: true };
  }
  return m < 0
    ? { head: 'A little early', text: `You tend to play about ${a} ms ahead of the beat. Relax into it.` }
    : { head: 'A little late', text: `You tend to play about ${a} ms behind the beat. Look ahead to the next note.` };
}

function countUp(node, to, ms = 900) {
  if (reducedMotion()) { node.textContent = `${to}`; return; }
  const t0 = performance.now();
  const step = (now) => {
    const p = Math.min(1, (now - t0) / ms);
    node.textContent = `${Math.round(to * (1 - Math.pow(1 - p, 3)))}`;
    if (p < 1 && node.isConnected) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
  // animation frames don't run in a hidden tab: make sure the final number always lands
  setTimeout(() => { if (node.isConnected) node.textContent = `${to}`; }, ms + 150);
}

export async function mount(el, { app, alive }) {
  const r = app.getResult();
  if (!r) {
    el.append(h('div', { class: 'page narrow' }, h('div', { class: 'empty card' }, icon('star', 'lg'),
      h('h2', null, 'No results yet'),
      h('p', null, 'Play a song and your score will show up here.'),
      h('a', { class: 'btn primary', href: '#/home' }, icon('home'), 'Go to the library'))));
    return;
  }
  const s = r.summary;
  const accPct = pct(s.accuracy);
  const prog = getProgress(r.songId);
  const tim = timingText(s, r.setup.mode);
  const counted = r.record?.counted;

  let bestLine;
  if (s.partial) bestLine = h('p', { class: 'best-line muted' }, 'Stopped early — this run was not saved.');
  else if (counted && r.record?.newBest && s.accuracy > 0) bestLine = h('p', { class: 'best-line new' }, icon('star'), 'New best score saved!');
  else if (counted && prog.best) bestLine = h('p', { class: 'best-line' }, `Your best: ${pct(prog.best.accuracy)} %`);
  else if (r.record?.newPracticeBest) bestLine = h('p', { class: 'best-line' }, `Practice best saved (${speedLabel(r.setup.speed)}${r.setup.mode === 'wait' ? ', wait mode' : ''}${r.setup.loop ? ', loop' : ''}). Stars come from Play mode at 100 %.`);
  else bestLine = h('p', { class: 'best-line muted' }, prog.best ? `Your best at full speed: ${pct(prog.best.accuracy)} %` : 'Practice run — stars come from Play mode at 100 %, whole song.');

  const accNum = h('span', { class: 'acc-num' }, '0');
  const tiles = [['perfect', 'Perfect'], ['good', 'Good'], ['ok', 'OK'], ['miss', 'Miss']].map(([k, label]) =>
    h('div', { class: `tile ${k}` }, h('span', { class: 'tile-v' }, String(s.counts?.[k] ?? 0)), h('span', { class: 'tile-l' }, label)));

  const retryBtn = h('button', { class: 'btn primary xl', type: 'button', onclick: () => go(r.setup.speed) }, icon('restart'), 'Retry');
  // the speed button points the useful way: slower after a hard run, back up towards full speed after a
  // clean one, and not at all after a clean run at full speed (then the next song is the way on)
  const clean = (s.accuracy ?? 0) >= 0.9;
  // no 'Slower' after a wait-mode run (it sets its own pace) or a run with no missed notes
  const noSlower = r.setup.mode === 'wait' || ((s.counts?.miss ?? 0) === 0 && (s.counts?.perfect || s.counts?.good || s.counts?.ok));
  const speedStep = clean
    ? (r.setup.speed < 1 ? Math.min(1, Math.round((r.setup.speed + 0.1) * 20) / 20) : null)
    : (noSlower ? null : Math.max(0.25, Math.round((r.setup.speed - 0.1) * 20) / 20));
  const slowerSpeed = speedStep ?? r.setup.speed;
  const slowerBtn = h('button', { class: 'btn ghost lg', type: 'button', hidden: speedStep == null, disabled: !clean && r.setup.speed <= 0.25, onclick: () => go(slowerSpeed) },
    icon('speed'), `${clean ? 'Faster' : 'Slower'} (${speedLabel(slowerSpeed)})`);
  const nextBtn = h('button', { class: 'btn ghost lg', type: 'button', disabled: true }, 'Next', icon('next'));

  async function go(speed) {
    saveSetup(r.songId, { speed });
    retryBtn.disabled = true; slowerBtn.disabled = true;
    try {
      const hub = app.audio.sim ? app.audio : await startListening(app, { instrument: r.instrument });
      if (!hub || !alive()) return;
      app.state.autostart = r.songId;
      app.navigate('play', r.songId, { replace: true });
    } finally { retryBtn.disabled = false; slowerBtn.disabled = !clean && r.setup.speed <= 0.25; }
  }

  // labelled: next to the big accuracy number a bare '100 %' read like a second score
  const headTags = [`Speed ${speedLabel(r.setup.speed)}`, r.setup.mode === 'wait' ? 'Wait for me' : '',
    r.setup.loop ? `Loop ${r.setup.loop.name || ''}`.trim() : ''].filter(Boolean).map((x) => ` · ${x}`).join('');

  const passes = Array.isArray(s.passes) && s.passes.length > 1
    ? h('div', { class: 'passes' }, h('span', { class: 'muted' }, 'Loop passes'), s.passes.map((a, i) => h('span', { class: 'chip' }, `${i + 1}: ${pct(a)} %`)))
    : null;

  el.append(h('div', { class: 'page results' },
    h('div', { class: 'results-card card' },
      h('div', { class: 'res-head' },
        h('p', { class: 'res-song' }, r.title, h('span', { class: 'muted' }, headTags)),
        // a practice run's stars are not kept: show them as outlines, marked Practice
        counted === false || s.partial
          ? h('div', { class: 'res-stars practice' }, starsEl(s.stars, { size: 'xl', animate: false }), h('span', { class: 'chip' }, 'Practice'))
          : starsEl(s.stars, { size: 'xl', animate: !reducedMotion() }),
        h('div', { class: 'acc' }, accNum, h('span', { class: 'acc-unit' }, '%'), h('span', { class: 'acc-label' }, 'accuracy')),
        bestLine),
      h('div', { class: 'res-body' },
      h('div', { class: 'tiles' }, tiles),
      h('div', { class: 'res-row' },
        h('div', { class: 'res-timing' }, h('b', null, tim.head), h('span', null, tim.text),
          !tim.noCounts && (s.early || s.late) ? h('span', { class: 'muted' }, `Early ${s.early || 0} · Late ${s.late || 0}`) : null,
          tim.calibrate ? h('a', { href: '#/calibrate' }, 'Calibrate timing (about 30 s)') : null),
        h('div', { class: 'res-extra' },
          h('span', null, h('b', null, fmtInt(s.score || 0)), ' points'),
          h('span', null, icon('flame'), h('b', null, String(s.bestStreak || 0)), ' best streak'))),
      passes,
      h('div', { class: 'res-actions' }, retryBtn, slowerBtn, nextBtn),
      h('a', { class: 'link-btn', href: '#/home' }, 'Back to the library')))));

  countUp(accNum, accPct);
  // keep the stars and score in view on short screens; focus only helps keyboard users
  retryBtn.focus({ preventScroll: true });

  const nextId = await nextSongId(r.songId);
  if (!alive()) return;
  if (nextId) {
    nextBtn.disabled = false;
    nextBtn.onclick = () => app.navigate('song', nextId);
  } else {
    nextBtn.replaceWith(h('a', { class: 'btn ghost lg', href: '#/home' }, icon('home'), 'Library'));
  }
}
