// Latency calibration for Practice Room.
//
// Both functions measure the round trip "the app schedules a sound at ctx time T" -> "the microphone
// frame stamped T + latency contains it". Subtracting that latency from detection times makes timing fair:
// a player who plays exactly with what they hear lands on offset 0.
//
//   loopbackLatency  plays short chirps through the speakers and finds them in the mic stream by
//                    normalized cross-correlation with the chirp (sub-sample precise, robust to room noise
//                    and to speakers that flip polarity). Needs speakers, not headphones.
//   manualLatency    the player plays along with 8 clicks; the median of their offsets is the latency.
//
// Both return { latency, spread, ok, ... }. ok is false when the result cannot be trusted; `reason` says
// why ('not-heard', 'inconsistent', 'no-input', 'clock-mismatch', 'too-few') so the UI can explain it.

import { Transport } from './transport.js';

const CHIRP_SEC = 0.012;
const CHIRP_F0 = 1000;
const CHIRP_F1 = 6000;

function isOffline(ctx) {
  return typeof OfflineAudioContext !== 'undefined' && ctx instanceof OfflineAudioContext;
}

function isRealtime(ctx) {
  return typeof AudioContext !== 'undefined' && ctx instanceof AudioContext;
}

function median(a) {
  const s = a.filter(Number.isFinite).sort((x, y) => x - y);
  if (!s.length) return null;
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Robust spread: 1.4826 x median absolute deviation (equals the SD for normally spread values). */
function robustSpread(a, center) {
  if (a.length < 2) return 0;
  return 1.4826 * median(a.map((x) => Math.abs(x - center)));
}

function checkSource(ctx, source) {
  if (!ctx || typeof ctx.currentTime !== 'number') throw new TypeError('Calibration needs an AudioContext');
  if (!source || typeof source.onFrame !== 'function') throw new TypeError('Calibration needs an input source with onFrame()');
  if (source.ctx && source.ctx !== ctx) return 'clock-mismatch';
  return null;
}

async function wake(ctx) {
  // 'interrupted' is Safari's word for asleep after a phone call or Siri
  if ((ctx.state === 'suspended' || ctx.state === 'interrupted') && !isOffline(ctx) && typeof ctx.resume === 'function') {
    try { await ctx.resume(); } catch { /* the caller's timeout reports it */ }
  }
}

/** The probe sound: a Hann-windowed linear chirp (its autocorrelation has one sharp peak). */
export function makeChirp(sampleRate, amp = 1) {
  const n = Math.max(16, Math.round(sampleRate * CHIRP_SEC));
  const out = new Float32Array(n);
  const k = (CHIRP_F1 - CHIRP_F0) / CHIRP_SEC;
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
    out[i] = amp * w * Math.sin(2 * Math.PI * (CHIRP_F0 * t + 0.5 * k * t * t));
  }
  return out;
}

// Collects mic frames into one contiguous recording on the ctx clock, from t0 until t1.
class Recorder {
  constructor(sampleRate, t0, t1) {
    this.sr = sampleRate;
    this.t0 = t0;
    this.t1 = t1;
    this.base = Math.round(t0 * sampleRate);
    this.data = new Float32Array(Math.max(1, Math.ceil((t1 - t0) * sampleRate) + 1));
    this.got = 0;
    this.lastTime = -Infinity;
  }

  push(frame, time) {
    if (!frame || !Number.isFinite(time)) return;
    this.lastTime = Math.max(this.lastTime, time + frame.length / this.sr);
    const start = Math.round(time * this.sr) - this.base;
    for (let i = 0; i < frame.length; i++) {
      const j = start + i;
      if (j >= 0 && j < this.data.length) { this.data[j] = frame[i]; this.got++; }
    }
  }

  done() { return this.lastTime >= this.t1; }
}

// Wait until the recorder has everything (frames reach rec.t1), or give up on a dead input.
function collect(ctx, source, rec, { signal, onFrame } = {}) {
  return new Promise((resolve) => {
    let finished = false;
    let unsub = null;
    let poll = null;
    let wall = null;
    const finish = (why) => {
      if (finished) return;
      finished = true;
      if (typeof unsub === 'function') { try { unsub(); } catch { /* source already stopped */ } }
      clearInterval(poll);
      clearTimeout(wall);
      signal?.removeEventListener?.('abort', onAbort);
      resolve(why);
    };
    const onAbort = () => finish('aborted');
    unsub = source.onFrame((frame, time) => {
      if (finished) return;
      rec.push(frame, time);
      if (onFrame) onFrame(frame, time);
      if (rec.done()) finish('done');
    });
    if (signal) {
      if (signal.aborted) { finish('aborted'); return; }
      signal.addEventListener('abort', onAbort);
    }
    // A live context whose mic stops delivering frames must not hang the calibration screen.
    if (isRealtime(ctx)) {
      poll = setInterval(() => {
        if (ctx.currentTime > rec.t1 + 1.5) finish(rec.got ? 'stalled' : 'no-input');
      }, 200);
      wall = setTimeout(() => finish(rec.got ? 'stalled' : 'no-input'), (rec.t1 - ctx.currentTime + 6) * 1000);
    }
  });
}

/**
 * Normalized cross-correlation of ref against x for lags lagMin..lagMax (samples, inclusive).
 * Returns the best |r| with its sign-consistent sub-sample lag, plus the median |r| as a noise level.
 */
function bestLag(x, ref, lagMin, lagMax) {
  const n = ref.length;
  let refE = 0;
  for (let i = 0; i < n; i++) refE += ref[i] * ref[i];
  const lo = Math.max(0, lagMin);
  const hi = Math.min(x.length - n, lagMax);
  if (hi < lo || refE <= 0) return null;
  const r = new Float32Array(hi - lo + 1);
  let e = 0;
  for (let i = 0; i < n; i++) e += x[lo + i] * x[lo + i];
  for (let lag = lo; lag <= hi; lag++) {
    if (lag > lo) {
      const a = x[lag - 1]; const b = x[lag + n - 1];
      e += b * b - a * a;
      if (e < 0) e = 0;
    }
    let dot = 0;
    for (let i = 0; i < n; i++) dot += x[lag + i] * ref[i];
    r[lag - lo] = e > 1e-12 ? dot / Math.sqrt(e * refE) : 0;
  }
  let bi = 0;
  for (let i = 1; i < r.length; i++) if (Math.abs(r[i]) > Math.abs(r[bi])) bi = i;
  const peak = r[bi];
  let frac = 0;
  if (bi > 0 && bi < r.length - 1) {
    const s = Math.sign(peak) || 1;
    const a = s * r[bi - 1]; const b = s * r[bi]; const c = s * r[bi + 1];
    const den = a - 2 * b + c;
    if (den < 0) frac = Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den));
  }
  const abs = Array.from(r, Math.abs).sort((p, q) => p - q);
  return { lag: lo + bi + frac, r: Math.abs(peak), noise: abs[abs.length >> 1] || 0 };
}

/**
 * Speaker -> mic latency from short chirps.
 * Options: clicks = 8, maxLatency = .5 s, interval (default maxLatency + .25 s), volume = .5,
 * output (AudioNode, default ctx.destination), tolerance = .003 s (max robust spread for ok; a wired or
 * built-in speaker repeats to well under .1 ms, so more than 3 ms means the path is unreliable),
 * minCorrelation = .3, onProgress({ index, total }), signal (AbortSignal).
 * Returns { latency, spread, ok, heard, total, latencies, reason }.
 */
export async function loopbackLatency(ctx, source, opts = {}) {
  const clicks = Math.max(3, Math.min(32, Math.round(opts.clicks ?? 8)));
  const maxLatency = Math.max(0.05, opts.maxLatency ?? 0.5);
  const interval = Math.max(maxLatency + 0.1, opts.interval ?? maxLatency + 0.25);
  const tolerance = opts.tolerance ?? 0.003;
  const minCorr = opts.minCorrelation ?? 0.3;
  const fail = (reason, extra = {}) => ({ latency: null, spread: null, ok: false, heard: 0, total: clicks, latencies: [], reason, ...extra });

  const mismatch = checkSource(ctx, source);
  if (mismatch) return fail(mismatch);
  await wake(ctx);

  const sr = ctx.sampleRate;
  const chirp = makeChirp(sr, 1);
  const buf = ctx.createBuffer(1, chirp.length, sr);
  buf.getChannelData(0).set(chirp);
  const gain = ctx.createGain();
  gain.gain.value = Math.max(0, Math.min(1, opts.volume ?? 0.5));
  gain.connect(opts.output || ctx.destination);

  // Start on whole samples so the schedule and the recording index line up exactly.
  const first = Math.round((ctx.currentTime + 0.35) * sr) / sr;
  const times = [];
  const nodes = [];
  for (let k = 0; k < clicks; k++) {
    const t = Math.round((first + k * interval) * sr) / sr;
    times.push(t);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(gain);
    src.start(t);
    nodes.push(src);
  }

  const rec = new Recorder(sr, first - 0.25, times[clicks - 1] + maxLatency + CHIRP_SEC + 0.05);
  let reported = 0;
  const why = await collect(ctx, source, rec, {
    signal: opts.signal,
    onFrame: (frame, time) => {
      while (reported < clicks && time > times[reported] + maxLatency + CHIRP_SEC) {
        reported++;
        opts.onProgress?.({ index: reported, total: clicks });
      }
    },
  });
  for (const n of nodes) { try { n.stop(); } catch { /* already finished */ } }
  try { gain.disconnect(); } catch { /* already disconnected */ }
  if (why === 'aborted') return fail('aborted');
  if (!rec.got) return fail('no-input');

  // Noise floor from the quiet stretch before the first chirp.
  const pre = Math.round(0.2 * sr);
  let noiseE = 0;
  for (let i = 0; i < pre && i < rec.data.length; i++) noiseE += rec.data[i] * rec.data[i];
  const noiseRms = Math.sqrt(noiseE / Math.max(1, pre));

  const lats = [];
  const lagMin = Math.round(-0.005 * sr);
  const lagMax = Math.round(maxLatency * sr);
  for (const t of times) {
    const at = Math.round(t * sr) - rec.base;
    const m = bestLag(rec.data, chirp, at + lagMin, at + lagMax);
    if (!m) continue;
    let segE = 0;
    const j0 = Math.round(m.lag);
    for (let i = 0; i < chirp.length; i++) { const v = rec.data[j0 + i] || 0; segE += v * v; }
    const segRms = Math.sqrt(segE / chirp.length);
    const heard = m.r >= minCorr && m.r >= 4 * m.noise && segRms >= 3 * noiseRms;
    if (heard) lats.push((m.lag - at) / sr);
  }

  const need = Math.max(3, Math.ceil(clicks * 0.6));
  if (lats.length < need) {
    return { ...fail('not-heard'), heard: lats.length, latencies: lats, latency: median(lats) };
  }
  const med = median(lats);
  const inliers = lats.filter((x) => Math.abs(x - med) <= Math.max(tolerance, 0.002));
  const latency = median(inliers.length ? inliers : lats);
  const spread = robustSpread(lats, latency);
  const ok = inliers.length >= need && spread <= tolerance;
  return { latency, spread, ok, heard: lats.length, total: clicks, latencies: lats, reason: ok ? null : 'inconsistent' };
}

// Attack detector for manual calibration: energy of the first difference (which favours the bright
// start of a pluck or hammer over a sustained tone) jumping well above its recent minimum.
// minGap is short (40 ms) so a player's attack just after the speaker bleed of a click is not swallowed.
class AttackDetector {
  constructor(sampleRate, { hop = 128, riseDb = 12, gateDb = -60, minGap = 0.04 } = {}) {
    this.sr = sampleRate;
    this.hop = hop;
    this.riseDb = riseDb;
    this.gateDb = gateDb;
    this.minGap = minGap;
    this.prev = 0;
    this.prevD = new Float32Array(hop);   // previous hop's first difference, to find attacks that began there
    this.buf = new Float32Array(hop);
    this.fill = 0;
    this.bufTime = null;
    this.hist = [];
    this.lastOnset = -Infinity;
    this.onsets = [];
  }

  push(frame, time) {
    for (let i = 0; i < frame.length; i++) {
      if (this.fill === 0) this.bufTime = time + i / this.sr;
      this.buf[this.fill++] = frame[i];
      if (this.fill === this.hop) { this._hop(); this.fill = 0; }
    }
  }

  _hop() {
    const n = this.hop;
    const d = new Float32Array(n);
    let e = 0; let peak = 0; let peakI = 0;
    for (let i = 0; i < n; i++) {
      d[i] = this.buf[i] - (i ? this.buf[i - 1] : this.prev);
      e += d[i] * d[i];
      if (Math.abs(d[i]) > peak) { peak = Math.abs(d[i]); peakI = i; }
    }
    this.prev = this.buf[n - 1];
    const prevD = this.prevD;
    this.prevD = d;
    const db = 10 * Math.log10(e / n + 1e-20);
    const floor = this.hist.length ? Math.min(...this.hist) : db;
    this.hist.push(db);
    if (this.hist.length > 12) this.hist.shift();
    const t = this.bufTime;
    if (db > this.gateDb && db - floor >= this.riseDb && t - this.lastOnset >= this.minGap) {
      // Date the attack by where its energy first rises out of the noise floor, in 16-sample blocks over
      // this hop and the previous one (an attack ramps up over a few ms). Walking back on single samples
      // would stop at the first zero crossing of the waveform and date every attack a hop late.
      const B = 16;
      const all = new Float32Array(2 * n);
      all.set(prevD, 0);
      all.set(d, n);
      const blockE = (k) => { let s = 0; for (let j = k * B; j < k * B + B; j++) s += all[j] * all[j]; return s / B; };
      const floorE = Math.pow(10, floor / 10);
      let k = Math.floor((n + peakI) / B);
      const earliestK = Math.max(0, Math.ceil(((this.lastOnset - t) * this.sr + n) / B));
      while (k > earliestK && blockE(k - 1) > 4 * floorE) k--;
      let j = k * B;
      const lim = 2 * Math.sqrt(floorE);
      while (j < k * B + B - 1 && Math.abs(all[j]) <= lim) j++;
      const at = t + (j - n) / this.sr;
      this.lastOnset = at;
      this.onsets.push({ t: at, strength: db - floor });
    }
  }
}

/**
 * The player plays one note on each of `clicks` metronome clicks (after a one-bar count-in).
 * transport: a Transport to click with (it is started and stopped here; its metronome is forced on).
 * Pass null to use an internal one at opts.bpm (default 80).
 * Options: clicks = 8, bpm = 80, onProgress({ index, total, heard, offsetMs }), signal, maxSpread = .04.
 * Returns { latency, spread, ok, heard, total, offsets, reason, bleed }.
 *
 * On speakers the mic also hears the clicks. The count-in, when the player is silent, shows that bleed:
 * attacks at the same offset after every count-in click (within 1.5 ms, which no human manages) are the
 * speaker, and attacks at that offset are ignored afterwards. `bleed` (seconds or null) is that
 * speaker-to-mic round trip; it is itself a usable latency when the player could not be heard apart from it.
 */
export async function manualLatency(ctx, source, transport = null, opts = {}) {
  const clicks = Math.max(3, Math.min(32, Math.round(opts.clicks ?? 8)));
  const maxSpread = opts.maxSpread ?? 0.04;
  const fail = (reason, extra = {}) => ({ latency: null, spread: null, ok: false, heard: 0, total: clicks, offsets: [], reason, ...extra });
  const mismatch = checkSource(ctx, source);
  if (mismatch) return fail(mismatch);
  await wake(ctx);

  const own = !transport;
  const tr = transport || new Transport({
    ctx, song: { bpm: opts.bpm ?? 80, timeSig: [4, 4], notes: [], chords: [] }, countInBars: 1, metronome: true,
  });
  const hadMetronome = tr.metronome;
  tr.setMetronome(true);
  tr.stop();
  tr.start();

  const spb = tr.secPerBeat / tr.speed;
  // Search each click from 200 ms before it to 75 % of the way to the next one.
  const before = Math.min(0.2, spb * 0.3);
  const after = spb * 0.75;
  const det = new AttackDetector(ctx.sampleRate);
  const clickList = [];
  const countInList = [];
  let bleed;          // undefined until the count-in has been heard out, then seconds or null
  const isBleed = (o, c) => bleed != null && Math.abs(o.t - c.t - bleed) <= 0.008;
  const inWindow = (c) => det.onsets.filter((o) => o.t >= c.t - before && o.t < c.t + after && !isBleed(o, c));
  let lastQuery = -Infinity;
  let reported = 0;
  const t0 = ctx.currentTime;
  const expectedEnd = t0 + tr.countInSec / tr.speed + clicks * spb + after + 0.2;
  const rec = { t1: expectedEnd, got: 0, lastTime: -Infinity, push(frame, time) { this.got++; this.lastTime = time + frame.length / ctx.sampleRate; }, done() { return false; } };

  const offsetsSoFar = () => clickList.slice(0, reported).map((c) => c.offset).filter(Number.isFinite);
  // An inner signal ends the recording as soon as every click is in (or when the caller aborts).
  const inner = new AbortController();
  const onOuterAbort = () => inner.abort();
  if (opts.signal?.aborted) inner.abort();
  else opts.signal?.addEventListener?.('abort', onOuterAbort);
  let complete = false;
  const why = await collect(ctx, source, rec, {
    signal: inner.signal,
    onFrame: (frame, time) => {
      det.push(frame, time);
      const upTo = time + frame.length / ctx.sampleRate;
      if (clickList.length < clicks) {
        for (const c of tr.clicks(lastQuery, upTo)) {
          if (c.t <= lastQuery || clickList.length >= clicks) continue;
          if (c.countIn) countInList.push({ t: c.t });
          else clickList.push({ t: c.t, offset: null });
        }
        lastQuery = upTo;
      }
      // Report each click once its search window has fully arrived.
      while (reported < clickList.length && upTo > clickList[reported].t + after) {
        if (bleed === undefined) bleed = findBleed(countInList, det.onsets);
        const c = clickList[reported];
        const cand = inWindow(c);
        if (cand.length) c.offset = cand.reduce((a, b) => (b.strength > a.strength ? b : a)).t - c.t;
        reported++;
        opts.onProgress?.({ index: reported, total: clicks, heard: offsetsSoFar().length,
          offsetMs: c.offset != null ? Math.round(c.offset * 1000) : null });
      }
      if (reported >= clicks && !complete) { complete = true; inner.abort(); }
    },
  }).then((w) => (complete ? 'done' : w));
  opts.signal?.removeEventListener?.('abort', onOuterAbort);

  tr.stop();
  tr.setMetronome(hadMetronome);
  if (own) tr.dispose();
  if (why === 'aborted') return fail('aborted');
  if (!rec.got) return fail('no-input');

  // Second pass: with a first estimate in hand, take the attack nearest to it for every click.
  const first = offsetsSoFar();
  if (first.length < 3) return fail('too-few', { heard: first.length, offsets: first, bleed: bleed ?? null });
  const m1 = median(first);
  const offsets = [];
  for (const c of clickList.slice(0, reported)) {
    const cand = inWindow(c);
    if (!cand.length) continue;
    const best = cand.reduce((a, b) => (Math.abs(b.t - c.t - m1) < Math.abs(a.t - c.t - m1) ? b : a));
    offsets.push(best.t - c.t);
  }
  const med = median(offsets);
  const spread = robustSpread(offsets, med);
  const need = Math.ceil(clicks * 0.75);
  const plausible = med > -0.05 && med < 0.6;
  const ok = offsets.length >= need && spread <= maxSpread && plausible;
  let reason = null;
  if (!ok) reason = offsets.length < need ? 'too-few' : 'inconsistent';
  return { latency: Math.max(0, med), spread, ok, heard: offsets.length, total: clicks, offsets, reason, bleed: bleed ?? null };
}

// The speaker's own click in the mic: the first attack after each count-in click, at an offset that is
// the same every time. Needs at least 3 count-in clicks heard that way.
function findBleed(countIn, onsets) {
  const offs = [];
  for (const c of countIn) {
    const o = onsets.find((x) => x.t >= c.t - 0.002 && x.t < c.t + 0.3);
    if (o) offs.push(o.t - c.t);
  }
  if (offs.length < 3) return null;
  const m = median(offs);
  const close = offs.filter((x) => Math.abs(x - m) <= 0.0015);
  return close.length >= 3 && close.length >= offs.length - 1 ? median(close) : null;
}
