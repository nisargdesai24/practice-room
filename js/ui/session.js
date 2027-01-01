// A practice run: wires the listening hub to the engine's Transport + Scorer and keeps the running
// score. The Play screen owns the drawing; this owns the timing decisions.
//
// Time bases: the analyzer stamps events with the AudioContext time of the sound as it reached the
// input. Subtracting the measured round-trip latency gives the moment the player actually played,
// relative to what they saw and heard; transport.songTime() turns that into song seconds (it keeps
// its past timeline, so late-arriving detections still map exactly, even across speed changes).

import { Transport } from '../engine/transport.js';
import { Scorer, pianoVoicing, freshNote } from '../engine/scorer.js';
import { songLengthBeats, beatToSec } from '../model.js';

const WEIGHT = { perfect: 1, good: 0.8, ok: 0.5, miss: 0 };
const POINTS = { perfect: 100, good: 80, ok: 50, miss: 0 };
// The scorer is advanced this far behind "now": a detection reaches us one analysis window after
// the sound, and it must not find its note already written off as a miss.
const ANALYSIS_LAG = 0.12;
// an onset near a metronome click counts at once when at least this share of its new energy is below 1 kHz
const CLICK_LOW_SHARE = 0.2;

export class PracticeSession {
  constructor({ song, targets, hub, settings, setup, sim = {}, deps = {} }) {
    this.song = song;
    this.allTargets = [...targets].sort((a, b) => a.t - b.t);
    this.hub = hub;
    this.settings = settings;
    this.mode = setup.mode === 'wait' ? 'wait' : 'play';
    this.beginnerAssist = setup.beginnerAssist !== false &&
      this.allTargets.length > 0 && this.allTargets.every(t => t.kind !== 'chord' && t.midis?.length === 1);
    this.speed = setup.speed || 1;
    this.loop = setup.loop ? { startBeat: setup.loop.startBeat, endBeat: setup.loop.endBeat } : null;
    this.metronome = setup.metronome !== false;
    this.sim = sim;
    this.TransportCls = deps.Transport || Transport;
    this.ScorerCls = deps.Scorer || Scorer;
    this.isSim = !!hub.sim;
    this.latency = this.isSim
      ? (Number.isFinite(sim.latencyMs) ? sim.latencyMs / 1000 : 0)
      : Math.max(0, (settings.latencyMs ?? 0) / 1000);
    this.spb = 60 / (song.bpm || 120);
    let lenBeats;
    try { lenBeats = songLengthBeats(song); } catch { lenBeats = 0; }
    this.lengthBeats = Number.isFinite(lenBeats) && lenBeats > 0 ? lenBeats : Math.max(4, ...this.allTargets.map((t) => (t.beat || 0) + (t.dur || 0)));
    this.lengthSec = this._beatSec(this.lengthBeats);
    const ms = this.allTargets.flatMap((t) => t.midis || []);
    this.midiRange = ms.length ? [Math.min(...ms), Math.max(...ms)] : [40, 88];
    this.isPiano = song.instrument === 'piano';
    // written notes as [startBeat, endBeat, midi], to know which notes still ring under a later one
    this.spans = (Array.isArray(song.notes) ? song.notes : [])
      .filter((n) => Number.isFinite(n?.beat) && Number.isFinite(n?.midi))
      .map((n) => [n.beat, n.beat + (Number(n.dur) > 0 ? Number(n.dur) : 0), Math.round(n.midi)]);
    this.listeners = new Map();
    this.passes = [];
    this.transport = null;
    this.scorer = null;
    this.finishing = null; // the previous loop pass, still collecting late detections
    this.ended = false;
    this.destroyed = false;
    this.debug = { onsets: 0, pitches: 0, judged: [], droppedClicks: 0 };
    this.offs = [
      hub.on('onset', (e) => this._onOnset(e)),
      hub.on('pitch', (e) => this._onPitch(e)),
    ];
    this._resetRun();
  }

  on(type, cb) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(cb);
    return () => this.listeners.get(type)?.delete(cb);
  }
  _emit(type, e) {
    for (const cb of this.listeners.get(type) || []) { try { cb(e); } catch (err) { console.error(err); } }
  }

  _beatSec(beat) {
    try { const v = beatToSec(this.song, beat, 1); if (Number.isFinite(v)) return v; } catch { /* fall back */ }
    return beat * this.spb;
  }

  get targets() {
    if (!this.loop) return this.allTargets;
    const { startBeat, endBeat } = this.loop;
    return this.allTargets.filter((t) => t.beat >= startBeat - 1e-6 && t.beat < endBeat - 1e-6);
  }

  _blankStats(keep = {}) {
    return { score: keep.score || 0, streak: keep.streak || 0, bestStreak: keep.bestStreak || 0, judged: 0, weight: 0, counts: { perfect: 0, good: 0, ok: 0, miss: 0 } };
  }

  _resetRun() {
    this.stats = this._blankStats();
    this.total = { judged: 0, weight: 0 }; // across loop passes, for the live accuracy
    this.held = false;
    this.heldId = null;
    this.deferred = [];
    this.lastPitch = null;
    this.ended = false;
    this.finalSummary = null;
    this.finishing = null;
    this.countIn = null;
    this.passes = [];
    // the slowest speed used during this run: a run that was mostly slowed down must not count as full speed
    this.runSpeed = this.speed;
    this.lastFrame = null;
  }

  _buildEngine() {
    const ctx = this.hub.ctx;
    if (!ctx) throw new Error('Audio is not running');
    this._disposeTransport();
    const countInBars = Number.isFinite(this.sim.countInBars) ? this.sim.countInBars : (this.song.countInBars ?? 1);
    const tr = new this.TransportCls({ ctx, song: this.song, speed: this.speed, countInBars, metronome: this.metronome, loop: this.loop });
    this.transport = tr;
    tr.on('ended', () => { if (tr === this.transport) this._finish(); });
    tr.on('loop', (e) => { if (tr === this.transport) this._onWrap(e); });
    tr.on('beat', (e) => {
      if (tr !== this.transport) return;
      this.countIn = e.countIn ? { n: (e.beatInBar ?? 0) + 1, at: e.ctxTime } : null;
      this._emit('beat', e);
    });
    this.scorer = this._makeScorer();
  }

  _disposeTransport() {
    const tr = this.transport;
    this.transport = null;
    if (!tr) return;
    try { (tr.dispose || tr.stop).call(tr); } catch (err) { console.error(err); }
  }

  _makeScorer() {
    const sc = new this.ScorerCls({
      targets: this.targets,
      mode: this.mode,
      octaveLenient: !!this.settings.octaveLenient,
      pitchTolCents: 50,
      ...(this.beginnerAssist ? { earlyAccept: 2, requireStableEarlyPitch: true,
        windows: { perfect: 0.06, good: 0.12, ok: 0.24 } } : {}),
      speed: this.speed,
      // wait mode: the player sets the pace, so only right or wrong counts
      waitGrading: 'pitch',
      // chords are judged from the analyzer's chroma + note salience over the strum's evidence window
      chordProbe: (target, win) => this._probe(target, win),
      // piano: a melody note over a still-ringing note is checked on the spectrum (the pitch tracker
      // follows the ringing bass)
      noteProbe: this.isPiano ? (target, win) => this._noteProbe(target, win) : null,
    });
    sc.on('judge', (j) => {
      if (sc === this.scorer) this._onJudge(j);
      else if (this.finishing?.scorer === sc) this.finishing.late.push(j);
    });
    return sc;
  }

  _probe(target, win) {
    const an = this.hub.analyzer;
    if (!an || !win) return null;
    // the scorer works on the latency-corrected clock; the analyzer's history is on the raw one
    const back = win.ctxT != null ? this.latency : 0;
    const t0 = win.t0 + back, t1 = win.t1 + back;
    const out = { chroma: an.chroma(t0, t1), saliences: an.saliences ? an.saliences(target.midis, t0, t1) : target.midis.map((m) => an.salience(m, t0, t1)) };
    // piano chords: check the voicing too (inversions, a missing note, one hand of a two-hand chord)
    if (this.isPiano && typeof an.noteLevel === 'function') {
      const [b0, b1] = this._beforeWin(win, back);
      out.voicing = pianoVoicing(target.midis, (m) => an.noteLevel(m, t0, t1), (m) => an.noteLevel(m, b0, b1));
    }
    return out;
  }

  // just before the attack, on the analyzer's clock
  _beforeWin(win, back) {
    const at = (win.ctxT ?? win.t0 - 0.02) + back;
    return [at - 0.12, at - 0.03];
  }

  _ringingUnder(target) {
    const b = target.beat;
    if (!Number.isFinite(b)) return false;
    const own = new Set((target.midis || []).map(Math.round));
    return this.spans.some(([s, e, m]) => s < b - 1e-6 && e > b + 0.05 && !own.has(m));
  }

  _noteProbe(target, win) {
    const an = this.hub.analyzer;
    if (!an || !win || typeof an.noteLevel !== 'function' || !this._ringingUnder(target)) return null;
    const back = win.ctxT != null ? this.latency : 0;
    const t0 = win.t0 + back, t1 = win.t1 + back;
    const [b0, b1] = this._beforeWin(win, back);
    return freshNote(target.midis[0], (m) => an.noteLevel(m, t0, t1), (m) => an.noteLevel(m, b0, b1),
      { lo: Math.max(21, this.midiRange[0] - 12), hi: Math.min(108, this.midiRange[1] + 12) });
  }

  /** Begin (or restart) the run. In sim mode the file is replayed so it lines up with the count-in. */
  async start() {
    this._resetRun();
    let at;
    if (this.isSim) {
      await this.hub.ensure({ fresh: true, instrument: this.song.instrument });
      if (this.destroyed) return;
      this._buildEngine();
      // ?simoffset=<song seconds at the file's t=0>; default: the file starts with the count-in
      const countInSec = this.transport.countInSec ?? this._countInSec();
      const off = Number.isFinite(this.sim.offset) ? this.sim.offset : -countInSec;
      const t0 = this.hub.fileStartTime ?? this.hub.ctx.currentTime;
      at = t0 + (-countInSec - off) / this.speed;
    } else {
      this._buildEngine();
    }
    this.transport.start(at);
    this._emit('state', { state: this.transport.state });
  }

  _countInSec() {
    const ts = Array.isArray(this.song.timeSig) ? this.song.timeSig : [4, 4];
    return (this.song.countInBars ?? 1) * ((ts[0] || 4) * 4 / (ts[1] || 4)) * this.spb;
  }

  get state() { return this.ended ? 'ended' : (this.transport?.state || 'idle'); }

  _listening() {
    const st = this.transport?.state;
    if (st === 'playing' || st === 'held') return true;
    // last beat of the count-in: a first note played a hair early still counts
    if (st === 'countin' && this.countIn && this.hub.ctx) return this.hub.ctx.currentTime - this.countIn.at > this.spb / this.speed * 0.4 && this._lastCountBeat();
    return false;
  }

  _lastCountBeat() {
    const ts = Array.isArray(this.song.timeSig) ? this.song.timeSig : [4, 4];
    const compound = ts[1] === 8 && ts[0] % 3 === 0 && ts[0] >= 6;
    const perBar = compound ? ts[0] / 3 : ts[0];
    return this.countIn.n >= perBar && this.transport.songTime() > this.transport.songTime(this.countIn.at) + 1e-6;
  }

  _nearClick(ct) {
    if (!this.metronome || this.isSim) return false;
    try { return (this.transport.clickTimes(ct - 0.035, ct + 0.035) || []).length > 0; } catch { return false; }
  }

  _scorerFor(ct) {
    // detections of sounds made before a loop wrap belong to the pass that just ended
    if (this.finishing && ct < this.finishing.wrapCtx) return this.finishing.scorer;
    return this.scorer;
  }

  _onOnset(e) {
    if (this.destroyed || !this.transport || this.ended || !this._listening()) return;
    const ct = e.t - this.latency;
    const songT = this.transport.songTime(ct);
    if (!Number.isFinite(songT)) return;
    // Without headphones the metronome click reaches the mic and looks like a strum. The click is a
    // 1-2 kHz tone burst, so an attack on a click whose new energy is mostly below 1 kHz (any strum, any
    // low or middle note) is the player. Otherwise it only counts once a clearly pitched sound follows
    // it within 100 ms (a high note).
    if (this._nearClick(ct) && !(e.low >= CLICK_LOW_SHARE)) { this.deferred.push({ e, ct, songT, until: e.t + 0.1 }); return; }
    this._observeOnset(e, ct, songT);
  }

  _observeOnset(e, ct, songT) {
    this.debug.onsets++;
    try { this._scorerFor(ct).observe({ type: 'onset', songT, ctxT: ct, strength: e.strength }); } catch (err) { console.error(err); }
  }

  _onPitch(p) {
    if (this.destroyed) return;
    this.lastPitch = p;
    if (!this.transport || this.ended || !this._listening()) return;
    const ct = p.t - this.latency;
    const songT = this.transport.songTime(ct);
    if (!Number.isFinite(songT)) return;
    if (this.deferred.length && p.clarity >= 0.8) {
      const keep = [];
      for (const d of this.deferred) {
        if (p.t >= d.e.t - 0.005 && p.t <= d.until) this._observeOnset(d.e, d.ct, d.songT);
        else keep.push(d);
      }
      this.deferred = keep;
    }
    // a pitched metronome click far outside the song's range is not the player
    if (this._nearClick(ct) && (p.midi > this.midiRange[1] + 7 || p.midi < this.midiRange[0] - 13)) { this.debug.droppedClicks++; return; }
    this.debug.pitches++;
    try { this._scorerFor(ct).observe({ type: 'pitch', songT, ctxT: ct, midi: p.midi, clarity: p.clarity }); } catch (err) { console.error(err); }
  }

  _onJudge(j) {
    if (!j) return;
    const r = WEIGHT[j.result] != null ? j.result : 'miss';
    const s = this.stats;
    s.counts[r]++;
    s.judged++;
    s.weight += WEIGHT[r];
    s.score += POINTS[r];
    this.total.judged++;
    this.total.weight += WEIGHT[r];
    if (r === 'miss') s.streak = 0;
    else { s.streak++; s.bestStreak = Math.max(s.bestStreak, s.streak); }
    this.debug.judged.push({ id: j.targetId, result: r, offsetMs: j.offsetMs, detectedMidi: j.detectedMidi });
    if (this.held && j.targetId === this.heldId && r !== 'miss') {
      this.held = false; this.heldId = null;
      try { this.transport.release(); } catch (err) { console.error(err); }
    }
    this._emit('judge', { ...j, result: r });
  }

  _pending() {
    try { return this.scorer?.pending?.() || null; } catch { return null; }
  }

  /** Call once per animation frame. Returns everything the screen needs to draw. */
  tick() {
    const ctx = this.hub.ctx;
    const tr = this.transport;
    // the audio went away mid-run (mic unplugged: the context is gone): keep the last picture, frozen
    if (!ctx && tr && this.lastFrame) return { ...this.lastFrame, state: this.ended ? 'ended' : 'paused', countIn: null };
    if (!ctx || !tr) return { state: 'idle', displayT: -this._countInSec(), progress: 0, countIn: null, held: false, pendingId: null, pending: null };
    const now = ctx.currentTime;
    const st = tr.state;
    // what the player sees should line up with what they hear: the metronome leaves the speakers
    // `outputLatency` after it is scheduled
    const vd = this.isSim ? 0 : Math.min(0.25, Math.max(0, Number(ctx.outputLatency) || Number(ctx.baseLatency) || 0));
    const displayT = tr.songTime(now - vd);
    if (!this.ended && (st === 'playing' || st === 'held' || st === 'countin')) {
      const ctxT = now - this.latency - ANALYSIS_LAG;
      // Just after a loop wrap, ctxT is still before the wrap: that song time (the end of the loop)
      // belongs to the pass that just ended. Handing it to the new pass would write off all its notes.
      const sc = this.finishing && ctxT < this.finishing.wrapCtx ? this.finishing.scorer : this.scorer;
      try { sc.update(tr.songTime(ctxT), ctxT); } catch (err) { console.error(err); }
      if (this.deferred.length) this.deferred = this.deferred.filter((d) => now < d.until + 0.05 || (this.debug.droppedClicks++, false));
      this._settlePass(ctxT);
    }
    const pending = this._pending();
    if (this.mode === 'wait' && st === 'playing' && pending && !this.held && tr.songTime(now) >= pending.t - 1e-4) {
      try { if (tr.hold(pending.t) !== false) { this.held = true; this.heldId = pending.id; } } catch (err) { console.error(err); }
    }
    if (this.held && tr.state !== 'held' && tr.state !== 'paused') { this.held = false; this.heldId = null; }
    // safety net in case the transport never reports 'ended'
    if (!this.ended && !this.loop && st === 'playing' && displayT > this.lengthSec + 4) this._finish();
    const span = this.loop ? [this._beatSec(this.loop.startBeat), this._beatSec(this.loop.endBeat)] : [0, this.lengthSec];
    const progress = Math.max(0, Math.min(1, (displayT - span[0]) / Math.max(0.001, span[1] - span[0])));
    const countIn = tr.state === 'countin' && this.countIn ? this.countIn.n : null;
    this.lastFrame = { state: this.ended ? 'ended' : tr.state, displayT, progress, countIn, held: this.held, pendingId: pending?.id ?? null, pending };
    return this.lastFrame;
  }

  liveAccuracy() { return this.total.judged ? this.total.weight / this.total.judged : null; }

  /** The most recent clear pitch, for the readout (null when silent). */
  detected(maxAge = 0.25) {
    const p = this.lastPitch;
    const ctx = this.hub.ctx;
    if (!p || !ctx || ctx.currentTime - p.t > maxAge + 0.1 || !(p.clarity >= 0.75)) return null;
    return p;
  }

  _onWrap(e) {
    // The loop wrapped. Keep the finished pass's scorer a moment for detections of sounds made just
    // before the wrap, and start a fresh scorer for the new pass right away.
    if (this.finishing) this._closePass();
    const wrapCtx = Number.isFinite(e?.ctxTime) ? e.ctxTime - this.latency : this.hub.ctx.currentTime - this.latency;
    this.finishing = { scorer: this.scorer, wrapCtx, late: [], stats: this.stats };
    this.stats = this._blankStats(this.stats);
    this.held = false; this.heldId = null;
    this.deferred = [];
    this.scorer = this._makeScorer();
    this._emit('wrap', {});
  }

  _settlePass(ctxT) {
    if (this.finishing && ctxT > this.finishing.wrapCtx + 0.05) this._closePass();
  }

  _closePass() {
    const f = this.finishing;
    this.finishing = null;
    try { f.scorer.finish(); } catch (err) { console.error(err); }
    const sum = this._summaryOf(f.scorer, f.stats);
    if (sum.total) this.passes.push(sum);
    this._emit('pass', { passes: this.passes.slice(), summary: sum });
  }

  _finish() {
    if (this.ended) return;
    if (this.finishing) this._closePass();
    try { this.scorer.finish(); } catch (err) { console.error(err); }
    this.ended = true;
    const summary = this._summaryOf(this.scorer, this.stats);
    summary.passes = this.passes.map((p) => p.accuracy);
    this.finalSummary = summary;
    this._emit('ended', summary);
  }

  /**
   * Stop now and produce results. A looping run reports its last complete pass; a run stopped
   * part-way through the song is marked partial (shown, but not saved as a score).
   */
  finishNow() {
    if (this.ended) return this.finalSummary;
    if (this.finishing) this._closePass();
    let summary;
    if (this.loop && this.passes.length) {
      summary = { ...this.passes[this.passes.length - 1], partial: false };
    } else {
      summary = { ...this._summaryOf(this.scorer, this.stats), partial: true };
    }
    summary.passes = this.passes.map((p) => p.accuracy);
    this.ended = true;
    this._disposeTransport();
    this.finalSummary = summary;
    this._emit('ended', summary);
    return summary;
  }

  _summaryOf(scorer, stats) {
    let s = null;
    try { s = scorer.summary(); } catch (err) { console.error(err); }
    if (!s || typeof s !== 'object') s = {};
    const counts = { perfect: 0, good: 0, ok: 0, miss: 0, ...(s.counts || stats.counts) };
    let acc = Number(s.accuracy);
    if (!Number.isFinite(acc)) acc = stats.judged ? stats.weight / stats.judged : 0;
    if (acc > 1.0001) acc /= 100;
    const stars = Number.isFinite(s.stars) ? s.stars : (acc >= 0.9 ? 3 : acc >= 0.75 ? 2 : acc >= 0.5 ? 1 : 0);
    return {
      accuracy: acc, stars, counts,
      total: Number.isFinite(s.total) ? s.total : counts.perfect + counts.good + counts.ok + counts.miss,
      judged: Number.isFinite(s.judged) ? s.judged : stats.judged,
      meanOffsetMs: Number.isFinite(s.meanOffsetMs) ? s.meanOffsetMs : null,
      sdOffsetMs: Number.isFinite(s.sdOffsetMs) ? s.sdOffsetMs : null,
      early: s.early ?? 0, late: s.late ?? 0, tendency: s.tendency ?? null,
      score: stats.score, bestStreak: stats.bestStreak,
      speed: this.runSpeed, mode: this.mode, loop: this.loop,
    };
  }

  pause() { try { this.transport?.pause(); } catch (err) { console.error(err); } this._emit('state', { state: this.state }); }
  /** Resumes with the transport's own count-in, so the player gets back in time. */
  resume() { try { this.transport?.resume(); } catch (err) { console.error(err); } this._emit('state', { state: this.state }); }
  setSpeed(s) {
    this.speed = s;
    if (this.transport && this.state !== 'idle' && this.state !== 'ended') this.runSpeed = Math.min(this.runSpeed ?? s, s);
    else this.runSpeed = s;
    try { this.transport?.setSpeed(s); } catch (err) { console.error(err); }
    try { this.scorer?.setSpeed?.(s); } catch (err) { console.error(err); }
  }
  setMetronome(b) { this.metronome = b; try { this.transport?.setMetronome(b); } catch (err) { console.error(err); } }

  async restart() {
    this._disposeTransport();
    await this.start();
  }

  destroy() {
    this.destroyed = true;
    for (const off of this.offs) off();
    this.offs = [];
    this._disposeTransport();
    this.listeners.clear();
  }
}
