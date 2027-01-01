// Matching what the analyzer heard to what the song asks for, for Practice Room.
//
// Time fields on every detection and on update():
//   songT  song position, seconds at speed 1, already latency-corrected (transport.songTime(t - latency)).
//   ctxT   optional: the same moment on a clock that keeps running while the transport is held, i.e. the
//          latency-corrected AudioContext time (t - latency). The pitch evidence window (onset +20..150 ms)
//          and wait-mode lateness are real-time quantities: they use ctxT when given, else songT / speed.
//          While the transport is held songT stands still, so wait mode needs ctxT for true late offsets.
//
// Chords need chroma evidence. Either pass `chordProbe(target, win)` to the constructor (called once an
// onset's evidence window is complete; return { chroma, saliences } from the analyzer, where
// win = { songT, ctxT, t0, t1 } and t0/t1 are on the ctxT clock you used — add the latency back before
// asking the analyzer), or call evaluateChord(target, chroma, saliences, songT, ctxT) yourself.
//
// Everything is deterministic: the same detection stream gives the same judgements.

export const DEFAULT_WINDOWS = Object.freeze({ perfect: 0.05, good: 0.1, ok: 0.16 });
const WEIGHT = { perfect: 1, good: 0.8, ok: 0.5, miss: 0 };
const RANK = ['perfect', 'good', 'ok'];
const EPS = 1e-9;
const ARRIVAL_SLACK = 0.05;   // detections up to this much older than the newest one may still arrive
const SYNTH_MERGE = 0.06;     // a real onset this close to a pitch-change onset is the same attack

const mod = (a, n) => ((a % n) + n) % n;
const num = (v, d) => (v == null || !Number.isFinite(Number(v)) ? d : Number(v));
const round1 = (x) => Math.round(x * 10) / 10;

export function median(values) {
  const a = Array.from(values).filter(Number.isFinite).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

/** 0 below 50 %, 1 star from 50 %, 2 from 75 %, 3 from 90 % (accuracy as 0..1). */
export function starsFor(accuracy) {
  return accuracy >= 0.9 ? 3 : accuracy >= 0.75 ? 2 : accuracy >= 0.5 ? 1 : 0;
}

/**
 * How well a chroma vector (12 pitch classes, C = 0) and per-note saliences match a chord.
 * score = mean of (cosine to the chord template) and (share of chord tones whose salience reaches
 * salienceThreshold); with no saliences the score is the cosine alone. The template weights each pitch
 * class by how many chord tones share it (Em on guitar has three E's), which is what a strum sounds like.
 * saliences: array aligned with midis, or an object/Map keyed by midi.
 * A semitone clash then lowers the score: when a chord tone is missing and the pitch class a semitone
 * next to it (not in the chord) carries its energy instead, the player most likely held the neighbouring
 * chord (Em for E: G instead of G#; Em up-strum for C: B instead of C). Cosine and coverage barely see this,
 * since all the other strings agree. clash = the share of the missing tone's expected weight found next door.
 */
export function chordScore(midis, chroma, saliences, { salienceThreshold = 0.3 } = {}) {
  const list = Array.isArray(midis) ? midis.filter(Number.isFinite) : [];
  const tpl = new Array(12).fill(0);
  for (const m of list) tpl[mod(Math.round(m), 12)] += 1;
  let dot = 0; let nc = 0; let nt = 0;
  for (let i = 0; i < 12; i++) {
    const c = Math.max(0, Number(chroma?.[i]) || 0);
    dot += c * tpl[i]; nc += c * c; nt += tpl[i] * tpl[i];
  }
  const cosine = nc > 0 && nt > 0 ? dot / Math.sqrt(nc * nt) : 0;
  let clash = 0;
  let cmax = 0; let tmax = 0;
  for (let i = 0; i < 12; i++) { cmax = Math.max(cmax, Number(chroma?.[i]) || 0); tmax = Math.max(tmax, tpl[i]); }
  if (cmax > 0 && tmax > 0) {
    const c = (i) => Math.max(0, Number(chroma?.[mod(i, 12)]) || 0) / cmax;
    for (let i = 0; i < 12; i++) {
      if (!tpl[i]) continue;
      const exp = tpl[i] / tmax;
      const deficit = Math.max(0, exp - c(i));
      let next = 0;
      for (const q of [i - 1, i + 1]) if (!tpl[mod(q, 12)]) next = Math.max(next, c(q));
      clash = Math.max(clash, Math.min(deficit, next) / exp);
    }
  }
  let coverage = null;
  if (saliences != null && list.length) {
    const get = (m, i) => {
      if (Array.isArray(saliences) || ArrayBuffer.isView(saliences)) return saliences[i];
      if (saliences instanceof Map) return saliences.get(m);
      return saliences[m];
    };
    let n = 0;
    list.forEach((m, i) => { if (Number(get(m, i)) >= salienceThreshold) n++; });
    coverage = n / list.length;
  }
  const base = coverage == null ? cosine : (cosine + coverage) / 2;
  const score = Math.max(0, base - 0.6 * Math.max(0, clash - 0.25));
  return { score, cosine, coverage, clash };
}

// Intervals (semitones) at which an upper note is a harmonic of a lower one: 2nd..8th harmonics.
const HARMONIC_STEPS = new Set([12, 19, 24, 28, 31, 34, 36]);
export const NO_LEVEL_DB = -120;

/**
 * Piano voicing check from fundamental levels (dBFS of the spectral peak at each note's own pitch, see
 * Analyzer.noteLevel). after(midi) = level over the strum's evidence window, before(midi) = just before
 * the attack. Chroma and salience cannot tell an inversion from root position (same pitch classes, and an
 * octave note leaks through harmonics), nor a missing top note or one hand of a two-hand chord. Here:
 *   - every written note must have its own peak, within spreadDb of the loudest written note;
 *   - a written note that is only a harmonic of a lower written note (C4 over C3) must be nearly as loud as
 *     that note, or it is just the lower note's overtone (left hand alone);
 *   - no fresh, loud note may sound below the written bass (root position played for an inversion).
 * Returns { ok, reason?, midi? }.
 */
export function pianoVoicing(midis, after, before, { spreadDb = 30, harmonicDb = 8, bassDb = 12, freshDb = 6 } = {}) {
  const ms = [...new Set((midis || []).filter(Number.isFinite).map(Math.round))].sort((a, b) => a - b);
  if (!ms.length) return { ok: true };
  const A = ms.map((m) => num(after(m), NO_LEVEL_DB));
  const top = Math.max(...A);
  if (top <= NO_LEVEL_DB + 1) return { ok: false, reason: 'silent' };
  for (let i = 0; i < ms.length; i++) if (A[i] < top - spreadDb) return { ok: false, reason: 'missing', midi: ms[i] };
  for (let u = 1; u < ms.length; u++) {
    for (let l = 0; l < u; l++) {
      if (HARMONIC_STEPS.has(ms[u] - ms[l]) && A[u] < A[l] - harmonicDb) return { ok: false, reason: 'missing', midi: ms[u] };
    }
  }
  for (let m = ms[0] - 24; m < ms[0]; m++) {
    const a = num(after(m), NO_LEVEL_DB);
    if (a >= top - bassDb && a - num(before(m), NO_LEVEL_DB) >= freshDb) return { ok: false, reason: 'bass', midi: m };
  }
  return { ok: true };
}

/**
 * Was this note freshly played, judged from fundamental levels over [lo, hi] (see pianoVoicing)? For a
 * melody note played while other notes still ring (hands together: the left hand holds C3 while the right
 * plays C4), the pitch tracker follows the ringing bass, so the median pitch says nothing. Here the note
 * must be loud (within nearDb of the loudest peak) and have risen more than any other note that is not one
 * of its own harmonics. rise = after - max(before, loudest - floorDb), so a faint peak appearing from
 * nothing cannot outweigh a real re-attack.
 */
export function freshNote(midi, after, before, { lo = 36, hi = 96, nearDb = 15, floorDb = 30, minRiseDb = 1.5, marginDb = 1 } = {}) {
  const t = Math.round(midi);
  const lv = [];
  let amax = NO_LEVEL_DB;
  for (let m = lo; m <= hi; m++) { const a = num(after(m), NO_LEVEL_DB); lv.push([m, a]); if (a > amax) amax = a; }
  if (amax <= NO_LEVEL_DB + 1) return { accepted: false };
  const rise = (m, a) => a - Math.max(num(before(m), NO_LEVEL_DB), amax - floorDb);
  const at = num(after(t), NO_LEVEL_DB);
  const mine = rise(t, at);
  if (at < amax - nearDb || mine < minRiseDb) return { accepted: false, rise: mine };
  let other = -Infinity; let otherMidi = null;
  for (const [m, a] of lv) {
    if (m === t || HARMONIC_STEPS.has(m - t)) continue;
    const r = rise(m, a);
    if (r > other) { other = r; otherMidi = m; }
  }
  return { accepted: mine >= other + marginDb, rise: mine, other, otherMidi };
}

function freshTargetState(target, index) {
  return { target, index, status: null, result: null, offsetMs: null, detectedMidi: null, cents: null,
    evidence: null, score: null, wrong: 0, dueCtx: null };
}

export class Scorer {
  /**
   * @param {object} o
   *   targets (from buildTargets), mode 'play' | 'wait', windows { perfect, good, ok } (seconds, real time),
   *   pitchTolCents = 50, octaveLenient = false, chordThreshold = .7
   *   Optional: speed (playback speed, so windows stay in real time), salienceThreshold = .3,
   *   minClarity = .5, minPitchFrames = 2, evidenceStart = .02, evidenceEnd = .15, detectionLag = .12
   *   (how long after a sound its detections can still arrive), chordWait = .25, earlyAccept = 3
   *   (decide a note as soon as this many matching pitch frames are in), pitchChangeOnsets = true
   *   (a clear new pitch without an onset, e.g. a hammer-on, can still hit a note), waitWrongPenalty = true
   *   (wait mode: one wrong attempt caps the grade at good, two or more at ok), waitGrading = 'timing' | 'pitch',
   *   chordProbe, noteProbe.
   */
  constructor(o = {}) {
    if (!Array.isArray(o.targets)) throw new TypeError('Scorer needs targets (an array, see buildTargets)');
    this.mode = o.mode === 'wait' ? 'wait' : 'play';
    const w = { ...DEFAULT_WINDOWS, ...(o.windows || {}) };
    if (!(w.perfect > 0 && w.good >= w.perfect && w.ok >= w.good)) {
      throw new RangeError('Scorer windows must satisfy 0 < perfect <= good <= ok (seconds)');
    }
    this.windows = Object.freeze({ perfect: +w.perfect, good: +w.good, ok: +w.ok });
    this.pitchTolCents = num(o.pitchTolCents, 50);
    this.octaveLenient = !!o.octaveLenient;
    this.chordThreshold = num(o.chordThreshold, 0.7);
    this.salienceThreshold = num(o.salienceThreshold, 0.3);
    this.minClarity = num(o.minClarity, 0.5);
    this.minPitchFrames = Math.max(1, Math.round(num(o.minPitchFrames, 2)));
    this.evidenceStart = num(o.evidenceStart, 0.02);
    this.evidenceEnd = Math.max(this.evidenceStart + 0.01, num(o.evidenceEnd, 0.15));
    this.detectionLag = Math.max(0, num(o.detectionLag, 0.12));
    this.chordWait = Math.max(0, num(o.chordWait, 0.25));
    this.earlyAccept = Math.max(0, Math.round(num(o.earlyAccept, 3)));
    this.requireStableEarlyPitch = o.requireStableEarlyPitch === true;
    this.pitchChangeOnsets = o.pitchChangeOnsets !== false;
    this.waitWrongPenalty = o.waitWrongPenalty !== false;
    // wait mode grading: 'timing' (default: grade on how long after the note fell due it came) or 'pitch'
    // (the player sets the pace, so only right/wrong counts: right first time = perfect, after one wrong
    // attempt = good, after two or more = ok)
    this.waitGrading = o.waitGrading === 'pitch' ? 'pitch' : 'timing';
    this.chordProbe = typeof o.chordProbe === 'function' ? o.chordProbe : null;
    // noteProbe(target, win) -> { accepted } | null: a second opinion for a note target the median pitch did
    // not match (the app uses it for piano notes played while earlier notes still ring)
    this.noteProbe = typeof o.noteProbe === 'function' ? o.noteProbe : null;
    this.speed = 1;
    this.setSpeed(o.speed ?? 1);

    const seen = new Set();
    this._targets = o.targets.map((t, i) => {
      if (!t || !Number.isFinite(t.t) || !Array.isArray(t.midis) || !t.midis.length || !t.midis.every(Number.isFinite)) {
        throw new TypeError(`Scorer: target ${t?.id ?? i} needs a time t and a list of midis`);
      }
      const id = t.id != null ? String(t.id) : `t${i}`;
      if (seen.has(id)) throw new TypeError(`Scorer: two targets share the id ${id}`);
      seen.add(id);
      const kind = t.kind === 'chord' || t.kind === 'note' ? t.kind : (t.midis.length > 1 ? 'chord' : 'note');
      return { ...t, id, kind };
    }).sort((a, b) => a.t - b.t || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    this._listeners = new Map();
    this._resetAll();
  }

  get targets() { return this._targets; }

  setSpeed(s) {
    const v = Number(s);
    if (!Number.isFinite(v) || v <= 0) throw new RangeError('Scorer speed must be a positive number');
    this.speed = v;
  }

  on(type, cb) {
    if (typeof cb !== 'function') throw new TypeError('on(type, cb) needs a function');
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(cb);
    return () => this.off(type, cb);
  }

  off(type, cb) { this._listeners.get(type)?.delete(cb); }

  // ---------- input ----------

  /** {type:'onset', songT, ctxT?} | {type:'pitch', songT, midi, clarity, ctxT?} | {type:'chord', target, chroma, saliences, songT} */
  observe(det) {
    if (!det || typeof det !== 'object') return;
    const songT = Number(det.songT);
    if (!Number.isFinite(songT)) return;
    const ctxClock = Number.isFinite(det.ctxT);
    const rt = ctxClock ? det.ctxT : songT / this.speed;
    if (det.type === 'onset') this._onOnset(songT, rt, ctxClock, false);
    else if (det.type === 'pitch') {
      const clarity = det.clarity == null ? 1 : Number(det.clarity);
      this._onPitch({ songT, rt, ctxClock, midi: Number(det.midi), clarity });
    } else if (det.type === 'chord') {
      this.evaluateChord(det.target ?? det.targetId, det.chroma, det.saliences, songT, det.ctxT);
      return;
    } else return;
    this._advance(null);
    this._advanceNext();
  }

  /**
   * Chord evidence for one target. Returns { score, cosine, coverage, accepted, applied }.
   * songT (latency-corrected strum time) ties the evidence to that attack; without it the evidence goes
   * to the latest onset that could belong to the target.
   */
  evaluateChord(target, chroma, saliences, songT, ctxT) {
    const id = target && typeof target === 'object' ? target.id : target;
    const s = id != null ? this._byId.get(String(id)) : null;
    const midis = s ? s.target.midis : (Array.isArray(target?.midis) ? target.midis : []);
    const res = this._chordEval(midis, chroma, saliences);
    this._chordApiUsed = true;
    const out = { ...res, applied: false };
    if (!s || s.status) return out;

    let o = null;
    if (Number.isFinite(songT)) {
      const tol = SYNTH_MERGE * this.speed;
      for (const q of this._onsets) {
        if (q.used || q.synthetic || q.state === 'dropped' || Math.abs(q.songT - songT) > tol) continue;
        if (!o || Math.abs(q.songT - songT) < Math.abs(o.songT - songT)) o = q;
      }
      if (!o) {
        const ctxClock = Number.isFinite(ctxT);
        o = this._onOnset(songT, ctxClock ? ctxT : songT / this.speed, ctxClock, false);
      }
    } else {
      for (let i = this._onsets.length - 1; i >= 0 && !o; i--) {
        const q = this._onsets[i];
        if (!q.used && (q.state === 'open' || q.state === 'await') && this._isCandidate(s, q.songT)) o = q;
      }
    }
    if (!o || o.used || o.state === 'dropped') return out;
    out.applied = true;

    if (o.state === 'open') {
      o.chordEv.set(s.target.id, res);
      if (res.accepted && !this._candidates(o.songT).some((c) => c.target.kind === 'note')) this._finalize(o);
    } else if (o.state === 'await') {
      if (res.accepted && o.awaiting.includes(s) && this._isCandidate(s, o.songT)) {
        this._hit(s, o, o.med, 'chroma', res.score);
      } else {
        o.awaiting = o.awaiting.filter((x) => x !== s);
        o.rejected = o.rejected || !res.accepted;
        if (!o.awaiting.length) { o.state = 'done'; this._unmatched(o, o.med, o.rejected); }
      }
    } else if (res.accepted && this._isCandidate(s, o.songT)) {
      // Evidence that came after the onset was already written off: take the write-off back.
      if (o.countedAs === 'extra') this._extra = Math.max(0, this._extra - 1);
      else if (o.countedAs && o.countedAs.wrongOf) o.countedAs.wrongOf.wrong = Math.max(0, o.countedAs.wrongOf.wrong - 1);
      this._hit(s, o, o.med, 'chroma', res.score);
    } else {
      out.applied = false;
    }
    this._advanceNext();
    return out;
  }

  /**
   * Advance to the current song position (call every frame). In play mode, targets whose late window
   * (plus detection lag) has passed with no attack that could still match them become 'miss'.
   */
  update(songT, ctxT) {
    const sT = Number(songT);
    if (Number.isNaN(sT)) return;
    const now = { songT: sT, ctx: Number.isFinite(ctxT) || ctxT === Infinity ? ctxT : null };
    if (this.mode === 'wait') this._trackDue(now);
    this._advance(now);
    if (this.mode === 'play') this._sweepMisses(sT);
    this._advanceNext();
    if (this.mode === 'wait') this._trackDue(now);
  }

  /** End of the song: decide everything still open (play mode: unplayed targets become misses). */
  finish() { this.update(Infinity, Infinity); }

  /** The next unresolved target (wait mode holds the transport on it), or null. */
  pending() {
    const s = this._pendingState();
    return s ? s.target : null;
  }

  /** Unresolved targets an attack at songT could hit (for asking the analyzer about chords). */
  candidates(songT) { return this._candidates(Number(songT)).map((s) => s.target); }

  /** The judgement for one target id, or null while it is unresolved. */
  resultOf(id) {
    const s = this._byId.get(String(id));
    return s && s.status ? this._payload(s) : null;
  }

  /** Every judgement so far, in the order they were made. */
  results() { return this._log.map((j) => ({ ...j })); }

  /** Forget results (all of them, or targets with fromSongT <= t < toSongT, e.g. a looped section). */
  reset(fromSongT, toSongT) {
    if (fromSongT == null && toSongT == null) { this._resetAll(); return; }
    const a = fromSongT ?? -Infinity; const b = toSongT ?? Infinity;
    const inRange = (t) => t >= a - EPS && t < b - EPS;
    this._st.forEach((s, i) => { if (inRange(s.target.t)) this._st[i] = freshTargetState(s.target, i); });
    this._byId = new Map(this._st.map((s) => [s.target.id, s]));
    this._log = this._log.filter((j) => !inRange(j.t));
    this._clearStream();
    this._next = 0;
    this._advanceNext();
  }

  summary() {
    const counts = { perfect: 0, good: 0, ok: 0, miss: 0, extra: this._extra, wrong: 0, octave: this._octave };
    let judged = 0; let sum = 0;
    const offs = [];
    for (const s of this._st) {
      counts.wrong += s.wrong;
      if (!s.status) continue;
      judged++;
      counts[s.result]++;
      sum += WEIGHT[s.result];
      if (s.status === 'hit' && s.offsetMs != null) offs.push(s.offsetMs);
    }
    // Rounded so that e.g. 9 of 10 perfect is exactly 0.9 (3 stars), not 0.8999999.
    const accuracy = judged ? Math.round((sum / judged) * 1e6) / 1e6 : 0;
    let meanOffsetMs = null; let sdOffsetMs = null;
    if (offs.length) {
      const mean = offs.reduce((x, y) => x + y, 0) / offs.length;
      const v = offs.reduce((x, y) => x + (y - mean) * (y - mean), 0) / offs.length;
      meanOffsetMs = round1(mean);
      sdOffsetMs = round1(Math.sqrt(v));
    }
    const dz = this.windows.perfect * 500; // half the perfect window, in ms
    const early = offs.filter((x) => x < -dz).length;
    const late = offs.filter((x) => x > dz).length;
    let tendency = null;
    if (offs.length >= 4) tendency = meanOffsetMs < -dz ? 'early' : meanOffsetMs > dz ? 'late' : 'on-time';
    return { accuracy, percent: Math.round(accuracy * 100), counts, stars: starsFor(accuracy), meanOffsetMs,
      sdOffsetMs, early, late, total: this._st.length, judged, tendency };
  }

  // ---------- internals ----------

  _resetAll() {
    this._st = this._targets.map((t, i) => freshTargetState(t, i));
    this._byId = new Map(this._st.map((s) => [s.target.id, s]));
    this._log = [];
    this._extra = 0;
    this._octave = 0;
    this._next = 0;
    this._chordApiUsed = !!this.chordProbe;
    this._clearStream();
  }

  _clearStream() {
    this._onsets = [];
    this._pitches = [];
    this._seq = 0;
    this._streamCtx = -Infinity;
    this._streamSong = -Infinity;
    this._run = null;
    this._stable = null;
    this._lastGood = null;
    this._lastUpdate = null;
  }

  _emit(type, data) {
    const set = this._listeners.get(type);
    if (!set) return;
    for (const cb of [...set]) {
      try { cb(data); } catch (e) { console.error(`Scorer: a '${type}' listener failed`, e); }
    }
  }

  _noteStream(rt, ctxClock) {
    if (ctxClock) { if (rt > this._streamCtx) this._streamCtx = rt; } else if (rt > this._streamSong) this._streamSong = rt;
  }

  _onOnset(songT, rt, ctxClock, synthetic) {
    this._noteStream(rt, ctxClock);
    const o = { seq: ++this._seq, songT, rt, ctxClock, synthetic, pitches: [], frozen: [], state: 'open',
      windowEnd: rt + this.evidenceEnd, used: false, counted: false, countedAs: null, med: null,
      chordEv: new Map(), awaiting: null, rejected: false, targetId: null };
    for (const q of this._onsets) {
      if (q.state === 'dropped' || q.ctxClock !== ctxClock) continue;
      const d = Math.abs(q.rt - rt);
      if (!synthetic && !q.synthetic && d < 0.03) return q;            // the same attack reported twice
      if (!synthetic && q.synthetic && d <= SYNTH_MERGE) {
        if (q.used) { o.used = true; o.counted = true; o.state = 'done'; o.targetId = q.targetId; }
        else q.state = 'dropped';
      }
    }
    if (o.state === 'open') {
      for (const q of this._onsets) {
        if (q.state === 'open' && q.ctxClock === ctxClock && q.rt < rt - EPS && q.windowEnd > rt) {
          q.windowEnd = Math.max(rt, q.rt + this.evidenceStart + 0.005);
        }
      }
      for (const p of this._pitches) if (this._inWindow(o, p)) o.pitches.push(p);
    }
    this._onsets.push(o);
    if (o.state === 'open') this._tryEarly(o);
    return o;
  }

  _onPitch(p) {
    p.seq = ++this._seq;
    this._noteStream(p.rt, p.ctxClock);
    if (!Number.isFinite(p.midi) || !(p.clarity >= this.minClarity)) return;
    this._pitches.push(p);
    for (const o of this._onsets) {
      if (o.state !== 'open' || o.ctxClock !== p.ctxClock) continue;
      if (this._inWindow(o, p)) { o.pitches.push(p); this._tryEarly(o); } else if (Math.abs(p.rt - o.rt) < 1e-6 && p.seq > o.seq) o.frozen.push(p);
    }
    if (this.pitchChangeOnsets) this._trackRun(p);
  }

  _inWindow(o, p) {
    const start = o.synthetic ? 0 : this.evidenceStart;
    return p.rt >= o.rt + start - EPS && p.rt < o.windowEnd - EPS;
  }

  _tryEarly(o) {
    if (!this.earlyAccept || o.state !== 'open' || o.used) return;
    const ps = o.pitches.filter((p) => p.rt < o.windowEnd - EPS);
    if (ps.length < this.earlyAccept) return;
    const med = median(ps.map((p) => p.midi));
    if (this._candidates(o.songT).some((s) => {
      if (s.target.kind !== 'note') return false;
      const midi = s.target.midis[0];
      return this._pitchOk(med, midi) && (!this.requireStableEarlyPitch || ps.every(p => this._pitchOk(p.midi, midi)));
    })) this._finalize(o);
  }

  // A run of steady pitch frames. A new steady pitch with no attack near it (legato, hammer-on, a soft
  // piano note the onset detector missed) becomes a pitch-change onset. It can only ever earn a hit:
  // if it matches nothing it is dropped silently, so a wobbly tracker never counts against the player.
  _trackRun(p) {
    if (!this._lastGood || p.ctxClock !== this._lastGood.ctxClock || p.rt - this._lastGood.rt > 0.1) {
      this._run = null;
      this._stable = null;
    }
    this._lastGood = p;
    if (this._run && Math.abs(p.midi - this._run.ref) <= 0.5) this._run.items.push(p);
    else this._run = { ref: p.midi, items: [p], stable: false };
    const r = this._run;
    if (r.stable || r.items.length < 3) return;
    r.stable = true;
    r.ref = median(r.items.map((x) => x.midi));
    const prev = this._stable;
    this._stable = r.ref;
    if (prev != null) {
      const d = Math.abs(r.ref - prev);
      if (d < 0.8 || Math.abs(d - 12) <= 0.6 || Math.abs(d - 24) <= 0.6) return; // same note or an octave slip
    }
    const first = r.items[0];
    const explained = this._onsets.some((o) => !o.synthetic && o.ctxClock === first.ctxClock &&
      o.rt >= first.rt - 0.2 && o.rt <= first.rt + SYNTH_MERGE);
    if (!explained) this._onOnset(first.songT, first.rt, first.ctxClock, true);
  }

  _advance(now) {
    for (const o of this._onsets) {
      if (o.state === 'open') {
        const stream = o.ctxClock ? this._streamCtx : this._streamSong;
        if (stream >= o.windowEnd + ARRIVAL_SLACK - EPS || o.frozen.length >= 6 ||
            (now && this._deadlinePassed(o, this.detectionLag, now))) this._finalize(o);
      }
      if (o.state === 'await' && now && this._deadlinePassed(o, this.detectionLag + this.chordWait, now)) this._chordTimeout(o);
    }
    if (this._onsets.length > 64) {
      const live = this._onsets.filter((o) => o.state === 'open' || o.state === 'await');
      const done = this._onsets.filter((o) => o.state !== 'open' && o.state !== 'await').slice(-32);
      this._onsets = [...done, ...live].sort((a, b) => a.seq - b.seq);
    }
    if (this._pitches.length > 600) this._pitches.splice(0, this._pitches.length - 400);
  }

  // Has `extra` seconds of real time passed since the onset's evidence window closed?
  _deadlinePassed(o, extra, now) {
    if (o.ctxClock && now.ctx != null) return now.ctx >= o.windowEnd + extra - EPS;
    if (now.songT === Infinity) return true;
    return now.songT >= o.songT + (o.windowEnd - o.rt + extra) * this.speed - EPS;
  }

  _finalize(o) {
    if (o.state !== 'open') return;
    // Decide older attacks whose evidence is complete first, so judgements follow playing order: a wrong
    // attempt just before the right note counts against that target, not against the next one.
    for (const q of this._onsets.slice()) {
      if (q !== o && q.state === 'open' && q.ctxClock === o.ctxClock && q.rt < o.rt - EPS && q.windowEnd <= o.rt + EPS) this._finalize(q);
    }
    if (o.state !== 'open') return;
    o.state = 'done';
    let ps = o.pitches.filter((p) => p.rt < o.windowEnd - EPS);
    if (!ps.length && o.frozen.length) ps = o.frozen.length > 2 ? o.frozen.slice(1) : o.frozen;
    const med = ps.length >= this.minPitchFrames ? median(ps.map((p) => p.midi)) : null;
    o.med = med;
    if (o.used) return;
    const cands = this._candidates(o.songT);
    const notes = cands.filter((s) => s.target.kind === 'note' && this._pitchOk(med, s.target.midis[0]));
    if (notes.length) { this._hit(this._byDistance(notes, o.songT)[0], o, med, 'pitch', null); return; }
    if (this.noteProbe && !o.synthetic) {
      for (const s of this._byDistance(cands.filter((x) => x.target.kind === 'note'), o.songT)) {
        let ev = null;
        try { ev = this.noteProbe(s.target, this._win(o)); } catch (e) { console.error('Scorer: noteProbe failed', e); }
        if (ev && ev.accepted) { this._hit(s, o, s.target.midis[0], 'spectrum', null); return; }
      }
    }
    // A chord needs a strum: a pitch-change onset inside a ringing chord is just the tracker moving between
    // strings, and the chroma of the chord still sounding would credit the next strum before it is played.
    const chords = o.synthetic ? [] : cands.filter((s) => s.target.kind === 'chord');
    if (!chords.length) { this._unmatched(o, med, false); return; }
    const waiting = [];
    let rejected = false;
    for (const s of this._byDistance(chords, o.songT)) {
      const ev = o.chordEv.get(s.target.id) || this._probe(s.target, o);
      if (!ev) { waiting.push(s); continue; }
      if (ev.accepted) { this._hit(s, o, med, 'chroma', ev.score); return; }
      rejected = true;
    }
    if (waiting.length) { o.state = 'await'; o.awaiting = waiting; o.rejected = rejected; return; }
    this._unmatched(o, med, rejected);
  }

  _win(o) { return { songT: o.songT, ctxT: o.ctxClock ? o.rt : null, t0: o.rt + this.evidenceStart, t1: o.windowEnd }; }

  _probe(target, o) {
    if (!this.chordProbe) return null;
    try {
      const r = this.chordProbe(target, this._win(o));
      if (!r || !r.chroma) return null;
      return this._chordEval(target.midis, r.chroma, r.saliences, r.voicing);
    } catch (e) {
      console.error('Scorer: chordProbe failed', e);
      return null;
    }
  }

  // voicing (optional, from the probe): { ok } from pianoVoicing; a wrong voicing is never a hit
  _chordEval(midis, chroma, saliences, voicing) {
    const r = chordScore(midis, chroma, saliences, { salienceThreshold: this.salienceThreshold });
    r.accepted = r.score >= this.chordThreshold - EPS && !(voicing && voicing.ok === false);
    if (voicing) r.voicing = voicing;
    return r;
  }

  // No evidence came for a chord attack. If the app never supplies chord evidence, a clear pitch that
  // belongs to the chord is accepted as a weak sign the chord was played; otherwise it is unmatched.
  _chordTimeout(o) {
    o.state = 'done';
    const med = o.med;
    if (!this._chordApiUsed && med != null) {
      const pc = mod(Math.round(med), 12);
      const open = (o.awaiting || []).filter((s) => !s.status && this._isCandidate(s, o.songT));
      for (const s of this._byDistance(open, o.songT)) {
        if (s.target.midis.some((m) => mod(m, 12) === pc)) { this._hit(s, o, med, 'pitch-class', null); return; }
      }
    }
    this._unmatched(o, med, o.rejected);
  }

  _unmatched(o, med, chordRejected) {
    if (o.counted || o.used) return;
    o.counted = true;
    if (o.synthetic) return;
    if (med == null && !chordRejected) return; // an unpitched knock or fret noise: not a note at all
    const detectedMidi = med != null ? Math.round(med) : null;
    if (this.mode === 'wait') {
      const p = this._pendingState();
      if (p && o.songT >= p.target.t - this.windows.ok * this.speed - EPS) {
        p.wrong++;
        o.countedAs = { wrongOf: p };
        this._emit('wrong', { targetId: p.target.id, detectedMidi, songT: o.songT, count: p.wrong });
        return;
      }
    }
    this._extra++;
    o.countedAs = 'extra';
    // the right note in the wrong octave (a whole song an octave up, say): Results can say so
    if (detectedMidi != null && this._candidates(o.songT).some((s) => s.target.midis.some((m) => m !== detectedMidi && Math.abs(m - detectedMidi) % 12 === 0))) this._octave++;
    this._emit('extra', { songT: o.songT, detectedMidi });
  }

  _hit(s, o, med, evidence, score) {
    const offSong = o.songT - s.target.t;
    let off = offSong / this.speed;
    // Wait mode: an attack after the target fell due is late by the real time since it fell due.
    if (this.mode === 'wait' && offSong >= -EPS && o.ctxClock && s.dueCtx != null) off = Math.max(off, o.rt - s.dueCtx);
    const a = Math.abs(off);
    const W = this.windows;
    // Play mode only offers targets inside the ok window; wait mode never misses, so later is still 'ok'.
    let result = a <= W.perfect + EPS ? 'perfect' : a <= W.good + EPS ? 'good' : 'ok';
    if (this.mode === 'wait' && this.waitGrading === 'pitch') result = RANK[Math.min(2, s.wrong)];
    else if (this.mode === 'wait' && this.waitWrongPenalty && s.wrong > 0) {
      result = RANK[Math.max(RANK.indexOf(result), Math.min(2, s.wrong))];
    }
    s.status = 'hit';
    s.result = result;
    s.offsetMs = round1(off * 1000);
    s.detectedMidi = med != null ? Math.round(med) : null;
    s.cents = med != null ? this._cents(med, s.target) : null;
    s.evidence = evidence;
    s.score = score;
    o.used = true;
    o.counted = true;
    o.state = 'done';
    o.awaiting = null;
    o.targetId = s.target.id;
    this._judge(s);
  }

  _miss(s) {
    s.status = 'miss';
    s.result = 'miss';
    this._judge(s);
  }

  _judge(s) {
    const j = this._payload(s);
    this._log.push(j);
    this._advanceNext();
    this._emit('judge', { ...j });
  }

  _payload(s) {
    return { targetId: s.target.id, result: s.result, offsetMs: s.offsetMs, detectedMidi: s.detectedMidi,
      cents: s.cents, kind: s.target.kind, t: s.target.t, evidence: s.evidence, score: s.score, wrong: s.wrong };
  }

  _cents(med, target) {
    let best = null;
    const shifts = this.octaveLenient ? [0, 12, -12] : [0];
    for (const m of target.midis) {
      for (const k of shifts) {
        const c = (med - (m + k)) * 100;
        if (best == null || Math.abs(c) < Math.abs(best)) best = c;
      }
    }
    return best == null ? null : Math.round(best);
  }

  // Wait mode: remember the real (ctx) time at which the pending target fell due. Once the transport holds
  // on the target, songT stands still at target.t, so "now" alone would date it up to a frame late; the
  // previous update (clock still running) pins the moment exactly.
  _trackDue(now) {
    const valid = now.ctx != null && Number.isFinite(now.ctx) && Number.isFinite(now.songT);
    const p = this._pendingState();
    if (p && p.dueCtx == null && valid && now.songT >= p.target.t - EPS) {
      let due = now.ctx - (now.songT - p.target.t) / this.speed;
      const prev = this._lastUpdate;
      if (prev && prev.songT < p.target.t - EPS && prev.ctx < now.ctx) {
        due = Math.min(now.ctx, Math.max(prev.ctx, prev.ctx + (p.target.t - prev.songT) / this.speed));
      }
      p.dueCtx = due;
    }
    if (valid) this._lastUpdate = { songT: now.songT, ctx: now.ctx };
  }

  _sweepMisses(sT) {
    const lim = sT - (this.windows.ok + this.detectionLag) * this.speed;
    for (let i = this._next; i < this._st.length && this._st[i].target.t < lim - EPS; i++) {
      const s = this._st[i];
      if (s.status || this._attackPending(s)) continue;
      this._miss(s);
    }
  }

  // An attack still being decided that could land on this target keeps it from being missed.
  _attackPending(s) {
    const okS = this.windows.ok * this.speed;
    return this._onsets.some((o) => !o.used && (o.state === 'open' || (o.state === 'await' && o.awaiting.includes(s))) &&
      Math.abs(o.songT - s.target.t) <= okS + EPS);
  }

  _candidates(songT) {
    if (!Number.isFinite(songT)) return [];
    const okS = this.windows.ok * this.speed;
    if (this.mode === 'wait') {
      const p = this._pendingState();
      return p && songT >= p.target.t - okS - EPS ? [p] : [];
    }
    const st = this._st;
    let lo = 0; let hi = st.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (st[m].target.t < songT - okS - EPS) lo = m + 1; else hi = m; }
    const out = [];
    for (let i = lo; i < st.length && st[i].target.t <= songT + okS + EPS; i++) if (!st[i].status) out.push(st[i]);
    return out;
  }

  _isCandidate(s, songT) {
    if (s.status) return false;
    const okS = this.windows.ok * this.speed;
    if (this.mode === 'wait') return s === this._pendingState() && songT >= s.target.t - okS - EPS;
    return Math.abs(songT - s.target.t) <= okS + EPS;
  }

  _byDistance(list, songT) {
    return list.slice().sort((a, b) => Math.abs(a.target.t - songT) - Math.abs(b.target.t - songT) || a.index - b.index);
  }

  _pitchOk(med, midi) {
    if (med == null || !Number.isFinite(midi)) return false;
    const tol = this.pitchTolCents / 100 + EPS;
    const d = med - midi;
    if (Math.abs(d) <= tol) return true;
    return this.octaveLenient && (Math.abs(d - 12) <= tol || Math.abs(d + 12) <= tol);
  }

  _pendingState() {
    this._advanceNext();
    return this._st[this._next] || null;
  }

  _advanceNext() {
    while (this._next < this._st.length && this._st[this._next].status) this._next++;
  }
}
