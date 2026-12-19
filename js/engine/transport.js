// Song clock, metronome, count-in, speed, loop and wait-mode hold for Practice Room.
//
// Every time here comes from AudioContext.currentTime ("ctx time"). The song position is kept as a
// timeline of segments {c, s, r}: from ctx time c onward the position (seconds at speed 1) is
// s + (ctx - c) * r, where r is the playback speed, or 0 while held/paused/ended. A speed change,
// hold, seek or loop wrap appends a segment instead of rewriting the clock, so:
//   - the position never jumps on a speed change (the new segment starts where the old one was),
//   - songTime(pastCtxTime) stays exact for detections that arrive late from the analyzer.
// Loop wraps and the song end are appended a little ahead of time by the scheduler, which is the
// usual lookahead pattern: a 25 ms timer schedules clicks that fall in the next 100 ms.

import { songLengthBeats } from '../model.js';

const TICK_MS = 25;
const HORIZON = 0.1;       // seconds of clicks scheduled ahead of currentTime
const START_LEAD = 0.05;   // start()/resume() begin this far ahead so the first click is not late
const LATE_CLICK = 0.02;   // a click more than this late (main thread stalled) is skipped, not played late
const HISTORY = 30;        // seconds of past segments/clicks kept for songTime(past) and clickTimes()
const SNAP_BACK = 0.25;    // hold(at) may move the frozen position back by at most this (song seconds)
const EPS = 1e-9;
const MIN_SPEED = 0.1;
const MAX_SPEED = 4;

const WORKER_SRC = 'let id=null;onmessage=e=>{clearInterval(id);id=null;if(e.data>0)id=setInterval(()=>postMessage(0),e.data)}';

const mod = (a, n) => ((a % n) + n) % n;

function makeClick(ctx, freq, amp) {
  const sr = ctx.sampleRate;
  const n = Math.max(1, Math.round(sr * 0.045));
  const buf = ctx.createBuffer(1, n, sr);
  const d = buf.getChannelData(0);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const env = Math.min(1, t / 0.0008) * Math.exp(-t / 0.011);
    d[i] = amp * env * (0.8 * Math.sin(2 * Math.PI * freq * t) + 0.2 * Math.sin(4 * Math.PI * freq * t));
  }
  return buf;
}

function validSig(ts) {
  return Array.isArray(ts) && ts.length === 2 && Number.isInteger(ts[0]) && ts[0] > 0 &&
    [1, 2, 4, 8, 16, 32].includes(ts[1]);
}

export class Transport {
  /**
   * @param {object} o
   *   ctx, song, speed = 1, countInBars = song.countInBars ?? 1, metronome = true, loop = null
   *   Optional extras: destination (AudioNode for clicks, default ctx.destination), clickVolume (0..1, .8),
   *   tailBeats (beats of silence after the last note before 'ended', default 1), endBeat (override length),
   *   autoTick (default true; tests pass false and call tick() themselves).
   */
  constructor(o = {}) {
    const { ctx, song } = o;
    if (!ctx || typeof ctx.currentTime !== 'number') throw new TypeError('Transport needs an AudioContext as ctx');
    if (!song || !(Number(song.bpm) > 0)) throw new TypeError('Transport needs a song with a positive bpm');
    this.ctx = ctx;
    this.song = song;
    this._spb = 60 / Number(song.bpm);
    const ts = validSig(song.timeSig) ? song.timeSig : [4, 4];
    this._timeSig = ts;
    this._barBeats = (ts[0] * 4) / ts[1];
    // Compound meters (6/8, 9/8, 12/8) click on the dotted quarter; everything else on the denominator.
    const compound = ts[1] === 8 && ts[0] % 3 === 0 && ts[0] >= 6;
    this._pulseBeats = compound ? 1.5 : 4 / ts[1];
    this._pulsesPerBar = Math.max(1, Math.round(this._barBeats / this._pulseBeats));
    this._pulse = this._pulseBeats * this._spb;

    const ci = 'countInBars' in o && o.countInBars != null ? o.countInBars : (song.countInBars ?? 1);
    this._countInBars = Math.max(0, Math.min(8, Math.round(Number(ci) || 0)));
    this._speed = this._checkSpeed(o.speed ?? 1);
    this._metronome = o.metronome !== false;

    let len = Number.isFinite(o.endBeat) ? o.endBeat : songLengthBeats(song);
    if (!(len > 0)) len = Infinity;   // nothing to play: an endless click track (metronome, calibration)
    this._lengthBeats = len;
    this._clickEnd = len * this._spb;
    this._endSec = (len + Math.max(0, o.tailBeats ?? 1)) * this._spb;

    this._autoTick = o.autoTick !== false;
    this._out = ctx.createGain();
    this._out.gain.value = Math.max(0, Math.min(1, o.clickVolume ?? 0.8));
    this._out.connect(o.destination || ctx.destination);
    this._bufAccent = makeClick(ctx, 1760, 1);
    this._bufBeat = makeClick(ctx, 1175, 0.6);

    this._segs = [];          // timeline, see the header
    this._events = [];        // {t, prio, type, data} waiting to be emitted at ctx time t
    this._nodes = [];         // scheduled click sources {t, src}
    this._hist = [];          // audible clicks {t, accent, countIn, beat}
    this._cursor = 0;         // clicks are scheduled up to this ctx time
    this._pendingHold = null; // song position of a hold(at) still in the future
    this._lastAudible = null; // {pos, t} of the latest audible click
    this._cue = 0;            // where start() begins (song seconds, before count-in)
    this._loop = null;
    this._loopCount = 0;
    this._listeners = new Map();
    this._lastState = 'idle';
    this._worker = null;
    this._workerUrl = null;
    this._timer = null;
    this._ticking = false;
    this._disposed = false;
    if (o.loop) this.setLoop(o.loop);
  }

  // ---------- read-only info ----------

  get state() {
    const segs = this._segs;
    if (!segs.length) return 'idle';
    const now = this.ctx.currentTime;
    const seg = segs[this._segIndexAt(now)];
    if (seg.kind === 'pause') return 'paused';
    if (seg.kind === 'hold') return 'held';
    if (seg.kind === 'end') return 'ended';
    if (seg.ci && this.songTime(now) < seg.ci.end - EPS) return 'countin';
    return 'playing';
  }
  get speed() { return this._speed; }
  get metronome() { return this._metronome; }
  get loop() { return this._loop ? { ...this._loop } : null; }
  get bpm() { return Number(this.song.bpm); }
  get secPerBeat() { return this._spb; }
  get beatsPerBar() { return this._barBeats; }
  get lengthBeats() { return this._lengthBeats; }
  get countInBars() { return this._countInBars; }
  get countInSec() { return this._countInBars * this._barBeats * this._spb; }

  /** Song position (seconds at speed 1) at a ctx time; negative during the count-in from the top. */
  songTime(ctxTime = this.ctx.currentTime) {
    const segs = this._segs;
    if (!segs.length) return this._startCue() - this.countInSec;
    const i = this._segIndexAt(ctxTime);
    const seg = segs[i];
    let p = seg.s + (ctxTime - seg.c) * seg.r;
    // Only the newest segment can run past a wrap or the end that the scheduler has not appended yet.
    if (i === segs.length - 1 && seg.r > 0 && ctxTime > seg.c) {
      const L = this._loopSec();
      if (L && seg.s < L.end - EPS) {
        if (p >= L.end) p = L.start + mod(p - L.end, L.end - L.start);
      } else if (p > this._endSec) p = this._endSec;
    }
    return p;
  }

  /** songTime of what the listener hears right now (corrects for the output device's latency). */
  heardSongTime() {
    const lat = Number(this.ctx.outputLatency) || Number(this.ctx.baseLatency) || 0;
    return this.songTime(this.ctx.currentTime - lat);
  }

  /** Current position in beats. */
  beat(ctxTime = this.ctx.currentTime) { return this.songTime(ctxTime) / this._spb; }

  /**
   * ctx time at which a song position plays on the current pass, or null when the clock is not
   * running (idle, paused, held, ended). Linear on the current segment: it ignores future loop wraps.
   */
  ctxTimeOf(songPos) {
    const segs = this._segs;
    if (!segs.length || !Number.isFinite(songPos)) return null;
    const seg = segs[this._segIndexAt(this.ctx.currentTime)];
    if (!(seg.r > 0)) return null;
    return seg.c + (songPos - seg.s) / seg.r;
  }

  // ---------- control ----------

  start(atCtxTime) {
    if (this._disposed) throw new Error('Transport was disposed');
    this._clearTimeline();
    const now = this.ctx.currentTime;
    const c = Number.isFinite(atCtxTime) ? atCtxTime : now + START_LEAD;
    const cue = this._startCue();
    const ciLen = this.countInSec;
    const ci = ciLen > 0 ? { start: cue - ciLen, end: cue } : null;
    this._segs = [{ c, s: cue - ciLen, r: this._speed, kind: 'run', jump: true, ci }];
    this._cursor = Math.min(now, c);
    this._loopCount = 0;
    this._wake();
    this._startTicker();
    this.tick();
    this._checkState();
  }

  // An asleep context ('suspended', or Safari's 'interrupted' after a call or Siri) never advances: ask it
  // to run again. Browsers only allow this inside a tap, so the app also wakes it from its Resume button.
  _wake() {
    const st = this.ctx.state;
    if ((st === 'suspended' || st === 'interrupted') && typeof this.ctx.resume === 'function' && !this._isOffline()) {
      try { this.ctx.resume()?.catch?.(() => {}); } catch { /* not allowed yet */ }
    }
  }

  pause() {
    const st = this.state;
    if (st !== 'countin' && st !== 'playing' && st !== 'held') return false;
    const now = this.ctx.currentTime;
    const seg = this._segs[this._segIndexAt(now)];
    this._pendingHold = null;
    this._rebase({ s: this.songTime(now), r: 0, kind: 'pause', jump: true, ci: seg.ci }, now);
    this._checkState();
    return true;
  }

  /** Continue after pause(). With a count-in (default) the clock rewinds so the count-in leads back in. */
  resume({ countIn = true } = {}) {
    if (this.state !== 'paused') return false;
    const now = this.ctx.currentTime;
    if (this._segs[this._segs.length - 1].c > now + EPS) return false; // already resuming
    const seg = this._segs[this._segIndexAt(now)];
    // Paused during the count-in: start the count-in again rather than coming in mid-count.
    const target = seg.ci && seg.s < seg.ci.end - EPS ? seg.ci.end : seg.s;
    const ciLen = countIn ? this.countInSec : 0;
    this._wake();
    this._fireDue(now);
    if (ciLen > 0) {
      this._segs.push({ c: now + START_LEAD, s: target - ciLen, r: this._speed, kind: 'run', jump: true,
        ci: { start: target - ciLen, end: target } });
    } else {
      this._segs.push({ c: now, s: target, r: this._speed, kind: 'run', jump: true, ci: null });
    }
    this._cursor = now;
    this._startTicker();
    this.tick();
    this._checkState();
    return true;
  }

  stop() {
    this._clearTimeline();
    this._stopTicker();
    this._checkState();
  }

  seek(beat) {
    if (!Number.isFinite(beat)) throw new TypeError('seek(beat) needs a number of beats');
    let pos = Math.max(0, beat * this._spb);
    if (Number.isFinite(this._clickEnd)) pos = Math.min(pos, this._clickEnd);
    this._cue = pos;
    const st = this.state;
    const now = this.ctx.currentTime;
    this._pendingHold = null;
    if (st === 'idle') return;
    if (st === 'ended') { this._clearTimeline(); this._checkState(); return; }
    if (st === 'paused') this._rebase({ s: pos, r: 0, kind: 'pause', jump: true, ci: null }, now);
    else if (st === 'held') this._rebase({ s: pos, r: 0, kind: 'hold', jump: true, ci: null }, now);
    else this._rebase({ s: pos, r: this._speed, kind: 'run', jump: true, ci: null }, now);
    this._checkState();
  }

  setSpeed(s) {
    const sp = this._checkSpeed(s);
    if (sp === this._speed) return;
    this._speed = sp;
    const now = this.ctx.currentTime;
    if (!this._segs.length) return;
    const seg = this._segs[this._segIndexAt(now)];
    if (seg.r > 0) this._rebase({ s: this.songTime(now), r: sp, kind: 'run', jump: false, ci: seg.ci }, now);
    // A held or paused clock uses the new speed when it is released.
  }

  /** l = { startBeat, endBeat } or null. Setting a loop behind the playhead jumps to its start. */
  setLoop(l) {
    let next = null;
    if (l != null) {
      const a = Number(l.startBeat); let b = Number(l.endBeat);
      if (!Number.isFinite(a) || !Number.isFinite(b)) throw new TypeError('setLoop needs { startBeat, endBeat } numbers');
      if (Number.isFinite(this._lengthBeats)) b = Math.min(b, this._lengthBeats);
      if (!(b - Math.max(0, a) > 1e-6)) throw new RangeError('Loop end must be after loop start (and inside the song)');
      next = { startBeat: Math.max(0, a), endBeat: b };
    }
    const st = this.state;
    const now = this.ctx.currentTime;
    const running = st === 'countin' || st === 'playing';
    const cur = running ? this.songTime(now) : null;
    const seg = running ? this._segs[this._segIndexAt(now)] : null;
    this._loop = next;
    if (!running) return; // a paused/held clock picks the loop up when it moves again
    const L = this._loopSec();
    if (L && cur >= L.end - EPS) this._rebase({ s: L.start, r: this._speed, kind: 'run', jump: true, ci: null }, now);
    else this._rebase({ s: cur, r: this._speed, kind: 'run', jump: false, ci: seg.ci }, now);
    this._checkState();
  }

  setMetronome(on) {
    const v = !!on;
    if (v === this._metronome) return;
    this._metronome = v;
    if (!this._segs.length) return;
    const now = this.ctx.currentTime;
    const seg = this._segs[this._segIndexAt(now)];
    if (seg.r > 0) this._rebase({ s: this.songTime(now), r: seg.r, kind: 'run', jump: false, ci: seg.ci }, now);
  }

  setClickVolume(v) {
    this._out.gain.value = Math.max(0, Math.min(1, Number(v) || 0));
  }

  /**
   * Freeze the song clock (wait mode). Without an argument it freezes now. hold(songPos) freezes
   * exactly at songPos: later positions are scheduled, positions up to SNAP_BACK behind are snapped to.
   */
  hold(at) {
    const st = this.state;
    if (st !== 'countin' && st !== 'playing') return false;
    const now = this.ctx.currentTime;
    const cur = this.songTime(now);
    const seg = this._segs[this._segIndexAt(now)];
    if (Number.isFinite(at) && at > cur + EPS) {
      this._pendingHold = at;
      this._rebase({ s: cur, r: seg.r, kind: 'run', jump: false, ci: seg.ci }, now);
      return true;
    }
    const pos = Number.isFinite(at) && cur - at <= SNAP_BACK ? at : cur;
    this._pendingHold = null;
    this._rebase({ s: pos, r: 0, kind: 'hold', jump: true, ci: seg.ci }, now);
    this._checkState();
    return true;
  }

  /** Unfreeze: the clock continues from exactly the held position. Also cancels a pending hold(at). */
  release() {
    const now = this.ctx.currentTime;
    if (this.state !== 'held') {
      if (this._pendingHold == null) return false;
      this._pendingHold = null;
      const seg = this._segs[this._segIndexAt(now)];
      if (seg && seg.r > 0) this._rebase({ s: this.songTime(now), r: seg.r, kind: 'run', jump: false, ci: seg.ci }, now);
      return true;
    }
    const seg = this._segs[this._segIndexAt(now)];
    const s = seg.s;
    // The click on the held beat already sounded if the hold snapped back onto it: do not repeat it.
    const la = this._lastAudible;
    const excludeStart = !!(la && Math.abs(la.pos - s) < 1e-6 && la.t <= now);
    this._rebase({ s, r: this._speed, kind: 'run', jump: true, excludeStart, ci: seg.ci }, now);
    this._startTicker();
    this._checkState();
    return true;
  }

  dispose() {
    this.stop();
    this._disposed = true;
    if (this._worker) { this._worker.terminate(); this._worker = null; }
    if (this._workerUrl) { URL.revokeObjectURL(this._workerUrl); this._workerUrl = null; }
    try { this._out.disconnect(); } catch { /* already disconnected */ }
    this._listeners.clear();
  }

  // ---------- events ----------

  /** 'beat' | 'bar' | 'loop' | 'ended' | 'state'. Returns a function that unsubscribes. */
  on(type, cb) {
    if (typeof cb !== 'function') throw new TypeError('on(type, cb) needs a function');
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(cb);
    return () => this.off(type, cb);
  }

  off(type, cb) { this._listeners.get(type)?.delete(cb); }

  _emit(type, data) {
    const set = this._listeners.get(type);
    if (!set) return;
    for (const cb of [...set]) {
      try { cb(data); } catch (e) { console.error(`Transport: a '${type}' listener failed`, e); }
    }
  }

  // ---------- clicks ----------

  /** ctx times of audible clicks in [t0, t1]: already scheduled ones plus the ones the timeline predicts. */
  clickTimes(t0, t1) { return this.clicks(t0, t1).map((c) => c.t); }

  /** Like clickTimes but with details: [{ t, accent, countIn, beat }]. */
  clicks(t0 = -Infinity, t1 = Infinity) {
    const out = this._hist.filter((c) => c.t >= t0 - EPS && c.t <= t1 + EPS).map((c) => ({ ...c }));
    if (this._segs.length && t1 > this._cursor) {
      // Predict beyond the scheduled horizon on a scratch copy of the timeline (no side effects).
      const segs = this._segs.map((s) => ({ ...s }));
      const limit = Math.min(t1, this._cursor + 600);
      const st = { pendingHold: this._pendingHold };
      this._extend(segs, limit + 2 * EPS, st, null);
      // _pulses() is half-open [a, b): 2 * EPS makes a click at exactly t1 count, as documented.
      this._pulses(segs, this._cursor, limit + 2 * EPS, (p) => {
        if (p.audible && p.t >= t0 - EPS && p.t <= t1 + EPS) out.push({ t: p.t, accent: p.accent, countIn: p.countIn, beat: p.beat });
      });
    }
    return out.sort((a, b) => a.t - b.t);
  }

  // ---------- scheduler ----------

  /** One scheduler step. Runs every 25 ms while playing; call it yourself when autoTick is false. */
  tick() {
    if (!this._segs.length) return;
    const now = this.ctx.currentTime;
    this._fireDue(now);
    const h = now + HORIZON;
    const st = { pendingHold: this._pendingHold };
    this._extend(this._segs, h, st, (ev) => this._queue(ev.t, ev.prio, ev.type, ev.data));
    this._pendingHold = st.pendingHold;
    if (h > this._cursor) {
      this._pulses(this._segs, this._cursor, h, (p) => this._onPulse(p, now));
      this._cursor = h;
    }
    this._fireDue(now);
    this._prune(now);
    this._checkState();
  }

  // Append loop wraps, the end and a pending hold to the timeline up to ctx time h.
  _extend(segs, h, st, onEvent) {
    for (let guard = 0; guard < 10000; guard++) {
      const last = segs[segs.length - 1];
      if (!(last.r > 0)) return;
      const L = this._loopSec();
      const bounded = L && last.s < L.end - EPS;
      let nextC = Infinity; let kind = null; let s = 0;
      if (bounded) { nextC = last.c + (L.end - last.s) / last.r; kind = 'wrap'; s = L.start; }
      else if (Number.isFinite(this._endSec)) { nextC = last.c + (this._endSec - last.s) / last.r; kind = 'end'; s = this._endSec; }
      const ph = st.pendingHold;
      if (ph != null && ph >= last.s - EPS && (!bounded || ph < L.end)) {
        const c = last.c + (ph - last.s) / last.r;
        if (c <= nextC) { nextC = c; kind = 'hold'; s = ph; }
      }
      if (!(nextC < h)) return;
      if (kind === 'wrap') {
        segs.push({ c: nextC, s, r: last.r, kind: 'run', jump: true, ci: null });
        if (onEvent) onEvent({ t: nextC, prio: 0, type: 'loop', data: { startBeat: this._loop.startBeat, endBeat: this._loop.endBeat, ctxTime: nextC } });
      } else if (kind === 'end') {
        segs.push({ c: nextC, s, r: 0, kind: 'end', jump: true, ci: null });
        if (onEvent) onEvent({ t: nextC, prio: 3, type: 'ended', data: { ctxTime: nextC } });
        return;
      } else {
        segs.push({ c: nextC, s, r: 0, kind: 'hold', jump: true, ci: last.ci });
        st.pendingHold = null;
        return;
      }
    }
  }

  // Every click-grid pulse with ctx time in [a, b) on the given timeline, in time order.
  _pulses(segs, a, b, cb) {
    const P = this._pulse;
    const L = this._loopSec();
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      if (!(seg.r > 0)) continue;
      const boundC = i + 1 < segs.length ? segs[i + 1].c : Infinity;
      const lo = Math.max(a, seg.c);
      const hi = Math.min(b, boundC);
      if (hi < lo) continue;
      const bounded = L && seg.s < L.end - EPS;
      const pLo = seg.s + (lo - seg.c) * seg.r;
      let k = Math.ceil(pLo / P - 1e-7) - 1;
      for (let n = 0; n < 100000; n++, k++) {
        const pos = k * P;
        const t = seg.c + (pos - seg.s) / seg.r;
        if (t < lo - EPS) continue;
        if (t >= hi - EPS) break;
        if (pos >= this._clickEnd - EPS) break;
        if (bounded && pos >= L.end - EPS) break;
        if (t <= seg.c + EPS && (!seg.jump || seg.excludeStart)) continue;
        const countIn = !!(seg.ci && pos >= seg.ci.start - EPS && pos < seg.ci.end - EPS);
        const inBar = mod(k, this._pulsesPerBar);
        const beat = pos / this._spb;
        cb({ t, pos, beat, countIn, accent: inBar === 0, beatInBar: inBar,
          bar: Math.floor(beat / this._barBeats + 1e-7), audible: countIn || this._metronome });
      }
    }
  }

  _onPulse(p, now) {
    if (p.audible) this._playClick(p, now);
    const data = { beat: p.beat, bar: p.bar, beatInBar: p.beatInBar, accent: p.accent, countIn: p.countIn,
      audible: p.audible, ctxTime: p.t };
    if (p.accent) this._queue(p.t, 1, 'bar', { bar: p.bar, beat: p.beat, countIn: p.countIn, ctxTime: p.t });
    this._queue(p.t, 2, 'beat', data);
  }

  _playClick(p, now) {
    if (p.t < now - LATE_CLICK) return;
    const at = Math.max(p.t, now);
    try {
      const src = this.ctx.createBufferSource();
      src.buffer = p.accent ? this._bufAccent : this._bufBeat;
      src.connect(this._out);
      src.start(at);
      this._nodes.push({ t: at, src });
    } catch (e) {
      console.error('Transport: could not schedule a click', e);
      return;
    }
    this._hist.push({ t: at, accent: p.accent, countIn: p.countIn, beat: p.beat });
    this._lastAudible = { pos: p.pos, t: at };
  }

  // Cancel clicks that have not sounded: after T, or from T on when the position jumps at T.
  _cancelClicks(T, inclusive) {
    const keep = [];
    for (const n of this._nodes) {
      const drop = inclusive ? n.t >= T - EPS : n.t > T + EPS;
      if (!drop) { keep.push(n); continue; }
      try { n.src.stop(); } catch { /* never started */ }
      try { n.src.disconnect(); } catch { /* already disconnected */ }
    }
    this._nodes = keep;
    this._hist = this._hist.filter((c) => (inclusive ? c.t < T - EPS : c.t <= T + EPS));
    if (this._lastAudible && (inclusive ? this._lastAudible.t >= T - EPS : this._lastAudible.t > T + EPS)) {
      const h = this._hist[this._hist.length - 1];
      this._lastAudible = h ? { pos: h.beat * this._spb, t: h.t } : null;
    }
  }

  // Start a new segment at ctx time T. jump: the position changes at T (seek, hold, release, wrap).
  _rebase(seg, T) {
    this._fireDue(T);
    const segs = this._segs;
    while (segs.length && segs[segs.length - 1].c >= T - EPS) segs.pop();
    this._cancelClicks(T, !!seg.jump);
    this._events = [];
    segs.push({ c: T, s: seg.s, r: seg.r, kind: seg.kind, jump: !!seg.jump, excludeStart: !!seg.excludeStart, ci: seg.ci || null });
    this._cursor = T;
    this.tick();
  }

  _clearTimeline() {
    const now = this.ctx.currentTime;
    for (const n of this._nodes) {
      if (n.t < now) continue;
      try { n.src.stop(); } catch { /* never started */ }
      try { n.src.disconnect(); } catch { /* already disconnected */ }
    }
    this._nodes = [];
    this._hist = this._hist.filter((c) => c.t < now);
    this._segs = [];
    this._events = [];
    this._pendingHold = null;
    this._lastAudible = null;
  }

  _queue(t, prio, type, data) {
    const ev = { t, prio, type, data };
    const q = this._events;
    let i = q.length;
    while (i > 0 && (q[i - 1].t > t + EPS || (Math.abs(q[i - 1].t - t) <= EPS && q[i - 1].prio > prio))) i--;
    q.splice(i, 0, ev);
  }

  _fireDue(now) {
    const q = this._events;
    while (q.length && q[0].t <= now + EPS) {
      const ev = q.shift();
      if (ev.type === 'loop') ev.data.count = ++this._loopCount;
      this._emit(ev.type, ev.data);
      if (ev.type === 'ended') this._stopTicker();
    }
  }

  _prune(now) {
    const segs = this._segs;
    let cut = 0;
    while (cut + 1 < segs.length && segs[cut + 1].c < now - HISTORY) cut++;
    if (cut > 0) segs.splice(0, cut);
    if (this._hist.length && this._hist[0].t < now - HISTORY) this._hist = this._hist.filter((c) => c.t >= now - HISTORY);
    if (this._nodes.length && this._nodes[0].t < now - 1) this._nodes = this._nodes.filter((n) => n.t >= now - 1);
  }

  _checkState() {
    const s = this.state;
    if (s === this._lastState) return;
    const prev = this._lastState;
    this._lastState = s;
    this._emit('state', { state: s, prev });
    if (s === 'ended' || s === 'idle') this._stopTicker();
  }

  _segIndexAt(x) {
    const segs = this._segs;
    for (let i = segs.length - 1; i > 0; i--) if (segs[i].c <= x + EPS) return i;
    return 0;
  }

  _loopSec() {
    return this._loop ? { start: this._loop.startBeat * this._spb, end: this._loop.endBeat * this._spb } : null;
  }

  _startCue() {
    const L = this._loopSec();
    if (L && (this._cue < L.start - EPS || this._cue >= L.end - EPS)) return L.start;
    return this._cue;
  }

  _checkSpeed(s) {
    const v = Number(s);
    if (!Number.isFinite(v) || v <= 0) throw new RangeError('Speed must be a positive number (1 = 100 %)');
    return Math.max(MIN_SPEED, Math.min(MAX_SPEED, v));
  }

  _isOffline() {
    return typeof OfflineAudioContext !== 'undefined' && this.ctx instanceof OfflineAudioContext;
  }

  _startTicker() {
    if (!this._autoTick || this._ticking || this._disposed) return;
    this._ticking = true;
    // A worker timer keeps clicks going when the main thread's timers are throttled (hidden tab).
    if (!this._worker && typeof Worker !== 'undefined' && typeof Blob !== 'undefined') {
      try {
        this._workerUrl = URL.createObjectURL(new Blob([WORKER_SRC], { type: 'text/javascript' }));
        this._worker = new Worker(this._workerUrl);
        this._worker.onmessage = () => this._safeTick();
        this._worker.onerror = (e) => {
          e.preventDefault?.();
          this._worker.terminate();
          this._worker = null;
          if (this._ticking) this._timeoutLoop();
        };
      } catch {
        this._worker = null;
      }
    }
    if (this._worker) this._worker.postMessage(TICK_MS);
    else this._timeoutLoop();
  }

  _timeoutLoop() {
    clearTimeout(this._timer);
    const loop = () => {
      if (!this._ticking) return;
      this._safeTick();
      this._timer = setTimeout(loop, TICK_MS);
    };
    this._timer = setTimeout(loop, TICK_MS);
  }

  _stopTicker() {
    this._ticking = false;
    clearTimeout(this._timer);
    this._timer = null;
    if (this._worker) this._worker.postMessage(0);
  }

  _safeTick() {
    try { this.tick(); } catch (e) { console.error('Transport: scheduler step failed', e); }
  }
}
