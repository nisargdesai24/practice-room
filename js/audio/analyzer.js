// Practice Room audio analysis: pitch (McLeod Pitch Method), onsets (log spectral flux + energy rise),
// chroma and per-note salience (harmonic sum over spectral peaks).
//
// Pure computation with no Web Audio dependency, so mic frames, realtime file frames and offline file
// frames all go through exactly the same code. Feed frames in order with push(frame, time); everything
// is processed in hops of 512 samples (at 44.1/48 kHz) whatever the frame size.

const EPS = 1e-12;
const LOG10 = Math.log(10);

export function hzToMidi(hz, a4 = 440) { return 69 + 12 * Math.log2(hz / a4); }
export function midiToHz(midi, a4 = 440) { return a4 * Math.pow(2, (midi - 69) / 12); }

const nextPow2 = (n) => { let p = 1; while (p < n) p <<= 1; return p; };
const nearestPow2 = (n) => 1 << Math.round(Math.log2(n));
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const toDb = (power) => 10 * Math.log(power + EPS) / LOG10;

// ---------------------------------------------------------------------------------------------------
// FFT: iterative radix-2 complex FFT, and a real FFT of size n built on a complex FFT of size n/2.

class ComplexFFT {
  constructor(n) {
    this.n = n;
    const h = n >> 1;
    this.cos = new Float64Array(h);
    this.sin = new Float64Array(h);
    for (let i = 0; i < h; i++) { this.cos[i] = Math.cos(2 * Math.PI * i / n); this.sin[i] = Math.sin(2 * Math.PI * i / n); }
    this.rev = new Uint32Array(n);
    const bits = Math.round(Math.log2(n));
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      this.rev[i] = r;
    }
  }

  forward(re, im) {
    const n = this.n, rev = this.rev, cs = this.cos, sn = this.sin;
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1, step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let j = 0, k = 0; j < half; j++, k += step) {
          const a = i + j, b = a + half, c = cs[k], s = sn[k];
          const tr = re[b] * c + im[b] * s, ti = im[b] * c - re[b] * s;
          re[b] = re[a] - tr; im[b] = im[a] - ti;
          re[a] += tr; im[a] += ti;
        }
      }
    }
  }
}

export class RealFFT {
  constructor(n) {
    if (n < 4 || (n & (n - 1))) throw new RangeError('RealFFT size must be a power of two >= 4');
    this.n = n;
    this.h = n >> 1;
    this.fft = new ComplexFFT(this.h);
    this.zr = new Float64Array(this.h);
    this.zi = new Float64Array(this.h);
    this.cos = new Float64Array(this.h + 1);
    this.sin = new Float64Array(this.h + 1);
    for (let k = 0; k <= this.h; k++) { this.cos[k] = Math.cos(2 * Math.PI * k / n); this.sin[k] = Math.sin(2 * Math.PI * k / n); }
  }

  // X[k] = sum_j x[j] e^(-2 pi i j k / n) for k = 0..n/2, into re/im (length >= n/2 + 1).
  forward(x, re, im) {
    const h = this.h, zr = this.zr, zi = this.zi, cs = this.cos, sn = this.sin;
    for (let k = 0; k < h; k++) { zr[k] = x[2 * k]; zi[k] = x[2 * k + 1]; }
    this.fft.forward(zr, zi);
    for (let k = 0; k <= h; k++) {
      const k1 = k % h, k2 = (h - k) % h;
      const ar = zr[k1], ai = zi[k1], br = zr[k2], bi = -zi[k2];
      const er = 0.5 * (ar + br), ei = 0.5 * (ai + bi);
      const odr = 0.5 * (ai - bi), odi = -0.5 * (ar - br);
      const c = cs[k], s = sn[k];
      re[k] = er + c * odr + s * odi;
      im[k] = ei + c * odi - s * odr;
    }
  }
}

function hann(n) {
  const w = new Float64Array(n);
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n);
  return w;
}

function median(arr, n) {
  const a = Array.prototype.slice.call(arr, 0, n).sort((x, y) => x - y);
  return n ? (n & 1 ? a[n >> 1] : 0.5 * (a[(n >> 1) - 1] + a[n >> 1])) : 0;
}

// Tunable internals. Values were chosen against tests/audio_*.html (rendered piano and guitar recordings,
// clean and with room noise); change them only with those tests running.
export const NO_PEAK_DB = -120;

const DEFAULTS = {
  mpmK: 0.9,             // MPM key-maximum threshold (fraction of the highest key maximum)
  mpmOctaveMargin: 0.04, // octave guard: how far the lobes at the doubled period must stand above the rest
  mpmDip: 0.3,           // a local NSDF minimum below this separates two lobes even without a zero crossing
  // onsets
  fluxWinSec: 0.0232,    // onset spectrum window (1024 at 44.1 kHz)
  fluxKappa: 4.5,        // log magnitude counts from this multiple (13 dB) of each bin's noise floor
  floorSec: 2.2,         // noise floor = lowest smoothed magnitude of each bin over this long
  floorSubwindows: 8,
  strumMergeSec: 0.08,   // a strum's strings (up to ~15 ms apart) arrive within this: one onset per strum
  reattackDipDb: 3,      // ...unless the level fell this much in between (a genuinely new attack), measured on
  dipSmoothSec: 0.025,   // the level smoothed over this long (a chord's intervals beat at tens of Hz)
  refineBackSec: 0.06,   // onset timing looks this far before the flux window for the first string
  levelMinDb: 3,         // a level step must be at least this (2 ms blocks of room noise wobble by ~3 dB)
  levelStayBlocks: 6,    // ...and stay up on average over this many blocks
  clickMinDb: 6,         // a pick/hammer click must stand this far out (at 44.1/48 kHz; less at lower rates,
                         // where most of the click's high-frequency energy is gone)
  fluxDelta: 0.015,      // absolute flux threshold (low: in a noisy room each bin's floor is high and flux small)
  fluxLambda: 2,         // multiple of the recent median flux
  fluxMedianHops: 10,
  decayBeta: 0.45,       // after an onset, the next one must beat beta * that onset's flux * exp(-dt / tau)
  decayTau: 0.07,
  riseDb: 1.0,           // energy must rise at least this much against the last few hops
  riseHops: 3,
  quietDb: -40,          // below this level the flux threshold grows (x2 at 10 dB under): a decaying note's
                         // small noises are not attacks
  riseWaiveFlux: 5,      // a flux this many times over threshold needs no energy rise (legato: the old note is
  riseWaiveMinDb: -1.5,  // damped as the new one starts), as long as the level does not clearly drop (a cut-off)
  // spectrum / salience / chroma
  peakRangeDb: 60,
  peakMinProminenceDb: 4,
  salHarmonics: 8,
  salTolCents: 40,
  salGain: 1.6,
  chromaLoHz: 55,
  chromaSigma: 0.25,     // semitones: how far off a semitone a peak may sit and still count for its class
  chromaPow: 2,          // peak weight exponent (strong peaks dominate)
  chromaHarmonic: true,  // credit each peak to the notes whose harmonic it could be (see spectrumStep)
  chromaHiHz: 4200,
  midiLo: 28,            // E1
  midiHi: 108,           // C8
};

export class Analyzer {
  constructor({ sampleRate, minHz = 60, maxHz = 2200, a4 = 440, gate = -55, minClarity = 0.5, hop = null,
                historySec = 3, minGap = 0.05, tuning = {} } = {}) {
    if (!(sampleRate > 0)) throw new TypeError('Analyzer needs a positive sampleRate');
    if (!(maxHz > minHz && minHz > 0)) throw new RangeError('Analyzer needs 0 < minHz < maxHz');
    const sr = this.sampleRate = sampleRate;
    this.minHz = minHz; this.maxHz = maxHz; this.a4 = a4; this.gate = gate;
    this.minClarity = minClarity; this.minGap = minGap;
    // 512 samples at 44.1/48 kHz; other rates keep the same ~11 ms (256 at 22.05 kHz)
    this.hop = hop || clamp(nearestPow2(sr * 512 / 44100), 128, 2048);
    this.hopSec = this.hop / sr;
    this.p = Object.assign({}, DEFAULTS, tuning);

    // Pitch window: at least ~2.4 periods of minHz (2048 at 44.1/48 kHz, 1024 at 22.05 kHz).
    this.pitchN = clamp(nextPow2(Math.ceil(sr * 2.4 / minHz)), 512, 8192);
    this.tauMin = Math.max(2, Math.floor(sr / maxHz));
    this.tauMax = Math.min(Math.ceil(sr / minHz) + 1, this.pitchN >> 1);
    this.acN = nextPow2(this.pitchN + this.tauMax + 2);
    // Spectrum for chroma/salience ~93 ms (4096 at 44.1/48 kHz), onset spectrum ~23 ms (1024).
    this.specN = clamp(nearestPow2(sr * 4096 / 44100), 1024, 16384);
    this.fluxN = clamp(nearestPow2(sr * this.p.fluxWinSec), 256, 8192);

    this.ringSize = nextPow2(Math.max(this.pitchN, this.specN, this.fluxN + 3 * this.hop + Math.ceil((this.p.refineBackSec + 0.02) * sr)) + 2 * this.hop);
    this.ring = new Float32Array(this.ringSize);
    this.mask = this.ringSize - 1;

    // pitch scratch
    this.acFFT = new RealFFT(this.acN);
    this.acX = new Float64Array(this.acN);
    this.acRe = new Float64Array(this.acN / 2 + 1);
    this.acIm = new Float64Array(this.acN / 2 + 1);
    this.acQ = new Float64Array(this.acN);
    this.nsdf = new Float64Array(this.tauMax + 2);
    this.keyMax = new Int32Array(this.tauMax + 2);

    // onset scratch
    this.fluxFFT = new RealFFT(this.fluxN);
    this.fluxWin = hann(this.fluxN);
    this.fluxX = new Float64Array(this.fluxN);
    this.fluxRe = new Float64Array(this.fluxN / 2 + 1);
    this.fluxIm = new Float64Array(this.fluxN / 2 + 1);
    const fBin = sr / this.fluxN;
    this.fluxKLo = Math.max(1, Math.round(30 / fBin));
    this.fluxKHi = Math.min(this.fluxN / 2 - 1, Math.round(8000 / fBin));
    const nb = this.fluxN / 2 + 1;
    this.fluxPrevL = new Float64Array(nb);
    this.fluxL = new Float64Array(nb);
    this.fluxSm = new Float64Array(nb);                     // smoothed magnitude, for the floor
    this.fluxPrevMag = new Float64Array(nb);                // last hop's magnitude, for the low-band share
    this.fluxKMid = Math.round(1000 / fBin);
    this.floorSubLen = Math.max(4, Math.round(this.p.floorSec / this.p.floorSubwindows / this.hopSec));
    this.floorSub = new Float64Array(nb * this.p.floorSubwindows);
    this.floorCur = new Float64Array(nb);
    this.floorMin = new Float64Array(nb);
    this.blk = Math.max(16, Math.round(sr * 0.002));
    this.blkBase = Math.ceil(0.017 * sr / this.blk);
    this.clickMinDb = this.p.clickMinDb * Math.min(1, sr / 44100);
    const nBlk = Math.ceil((this.fluxN + 3 * this.hop + this.p.refineBackSec * sr) / this.blk) + this.blkBase + 2;
    this.blkE = new Float64Array(nBlk);
    this.blkH = new Float64Array(nBlk);
    this.blkRE = new Float64Array(nBlk);
    this.blkRH = new Float64Array(nBlk);
    this.blkBE = new Float64Array(nBlk);
    this.histN = 64;
    this.dipHops = Math.max(1, Math.round(this.p.dipSmoothSec / this.hopSec));
    this.fluxHist = new Float64Array(this.histN);
    this.upHist = new Float64Array(this.histN);             // energy rise per hop, all bins / below 1 kHz
    this.upLowHist = new Float64Array(this.histN);
    this.energyHist = new Float64Array(this.histN);

    // spectrum scratch
    this.specFFT = new RealFFT(this.specN);
    this.specWin = hann(this.specN);
    this.specX = new Float64Array(this.specN);
    this.specRe = new Float64Array(this.specN / 2 + 1);
    this.specIm = new Float64Array(this.specN / 2 + 1);
    this.specDb = new Float64Array(this.specN / 2 + 1);
    this.specCum = new Float64Array(this.specN / 2 + 2);
    const sBin = sr / this.specN;
    this.specKLo = Math.max(2, Math.floor(this.p.chromaLoHz / sBin));
    this.specKHi = Math.min(this.specN / 2 - 2, Math.ceil(Math.min(5000, sr / 2 - 200) / sBin));
    this.floorHalf = Math.max(4, Math.round(120 / sBin));
    this.maxPeaks = 160;
    this.pkF = new Float64Array(this.maxPeaks);
    this.pkW = new Float64Array(this.maxPeaks);
    this.pkA = new Float64Array(this.maxPeaks);             // peak level, dBFS (for noteLevel)
    this.nPk = 0;
    this.midiLo = this.p.midiLo;
    this.midiHi = this.p.midiHi;
    this.nMidi = this.midiHi - this.midiLo + 1;
    this.salWeights = new Float64Array(this.p.salHarmonics + 1);
    let wsum = 0;
    for (let h = 1; h <= this.p.salHarmonics; h++) { this.salWeights[h] = 1 / Math.pow(h, 0.7); wsum += this.salWeights[h]; }
    this.salWsum = wsum;
    this.noteHz = new Float64Array(this.nMidi);
    for (let i = 0; i < this.nMidi; i++) this.noteHz[i] = midiToHz(this.midiLo + i, a4);

    // history for chroma()/salience()
    this.histCap = Math.max(8, Math.ceil(historySec / this.hopSec) + 2);
    this.hT = new Float64Array(this.histCap);
    this.hChroma = new Float32Array(this.histCap * 12);
    this.hSal = new Float32Array(this.histCap * this.nMidi);
    this.hFund = new Float32Array(this.histCap * this.nMidi); // dBFS of the spectral peak at each note's own pitch
    this.curSal = new Float64Array(this.nMidi);
    this.curChroma = new Float64Array(12);
    this.pcShare = new Float64Array(12);

    this.listeners = { onset: new Set(), pitch: new Set() };
    this.reset();
  }

  reset() {
    this.ring.fill(0);
    this.written = 0;        // absolute number of samples pushed (since reset)
    this.fill = 0;           // samples in the current hop
    this.hopSumSq = 0;
    this.hopIndex = -1;
    this.lastT = null;       // time of the first sample of the last frame
    this.expectT = null;     // where the next frame should start
    this.frameAbs = 0;       // absolute index of the first sample of the last frame
    this.levelDb = -100;
    this.lastPitch = null;
    this.resetOnsets();
    this.hLen = 0;
    this.hPos = 0;
  }

  resetOnsets() {
    this.fluxPrevL.fill(0);
    this.fluxSm.fill(0);
    this.fluxPrevMag.fill(0);
    this.upHist.fill(0);
    this.upLowHist.fill(0);
    this.floorSub.fill(Infinity);
    this.floorCur.fill(Infinity);
    this.floorMin.fill(Infinity);
    this.floorCount = 0;
    this.floorSubPos = 0;
    this.streamStartAbs = this.written;   // the onset spectrum waits until its window holds real audio
    this.fluxHist.fill(0);
    this.energyHist.fill(-100);
    this.onsetHops = 0;          // hops since the onset state was (re)started
    this.lastOnsetHop = -1e9;
    this.lastOnsetFlux = 0;
    this.lastOnsetAbs = -1e12;
    this.evMaxDb = -200;             // loudest hop since the last onset, and the quietest one after it
    this.evDipDb = 200;
  }

  on(type, cb) {
    if (!this.listeners[type]) throw new Error('Unknown analyzer event: ' + type);
    this.listeners[type].add(cb);
    return () => this.listeners[type].delete(cb);
  }

  off(type, cb) { if (this.listeners[type]) this.listeners[type].delete(cb); }

  emit(type, ev) {
    for (const cb of this.listeners[type]) {
      try { cb(ev); } catch (e) { setTimeout(() => { throw e; }); }   // a listener bug must not stop analysis
    }
  }

  level() { return this.levelDb; }

  push(frame, time) {
    const n = frame ? frame.length : 0;
    if (!n) return;
    const sr = this.sampleRate;
    if (!Number.isFinite(time)) time = this.expectT == null ? 0 : this.expectT;
    if (this.expectT != null) {
      const gap = time - this.expectT;
      // Backwards = a new stream: start clean. A long forward gap = lost audio: keep pitch/chroma history
      // (time stays monotonic) but restart onset tracking so the join does not read as an attack.
      if (gap < -0.02) this.reset();
      else if (gap > 0.1) { this.resetOnsets(); this.ring.fill(0); }
    }
    this.lastT = time;
    this.frameAbs = this.written;
    this.expectT = time + n / sr;

    const ring = this.ring, mask = this.mask, hop = this.hop;
    let sumsq = 0;
    for (let i = 0; i < n; i++) {
      let x = frame[i];
      if (!(x === x)) x = 0;   // NaN guard
      ring[this.written & mask] = x;
      this.written++;
      const xx = x * x;
      sumsq += xx;
      this.hopSumSq += xx;
      if (++this.fill === hop) {
        this.fill = 0;
        const tEnd = time + (i + 1) / sr;
        this.processHop(tEnd, this.hopSumSq / hop);
        this.hopSumSq = 0;
      }
    }
    this.levelDb = Math.max(-100, toDb(sumsq / n));
  }

  // newest n samples (ending at absolute index endAbs, exclusive) into dst
  copyNewest(dst, n, endAbs = this.written) {
    const ring = this.ring, mask = this.mask;
    let p = endAbs - n;
    for (let i = 0; i < n; i++, p++) dst[i] = p >= 0 ? ring[p & mask] : 0;
  }

  processHop(tEnd, hopPower) {
    this.hopIndex++;
    const hopDb = toDb(hopPower);
    this.onsetStep(tEnd, hopDb);

    // window level decides whether pitch/chroma are worth computing at all
    const W = this.pitchN, x = this.acX;
    this.copyNewest(x, W);
    let mean = 0;
    for (let i = 0; i < W; i++) mean += x[i];
    mean /= W;
    let ss = 0;
    for (let i = 0; i < W; i++) { const v = x[i] - mean; x[i] = v; ss += v * v; }
    for (let i = W; i < this.acN; i++) x[i] = 0;
    const rms = Math.sqrt(ss / W);
    const active = toDb(ss / W) >= this.gate;

    if (active) {
      const est = this.mpm(ss);
      if (est && est.clarity >= this.minClarity && est.hz >= this.minHz * 0.97 && est.hz <= this.maxHz * 1.03) {
        const ev = { t: tEnd - W / (2 * this.sampleRate), hz: est.hz, midi: hzToMidi(est.hz, this.a4), clarity: est.clarity, rms };
        this.lastPitch = ev;
        this.emit('pitch', ev);
      }
    }
    this.spectrumStep(tEnd, active);
  }

  // ------------------------------------------------------------------------------------------------
  // Pitch: McLeod Pitch Method. NSDF n(tau) = 2 r(tau) / m(tau), with r from an FFT autocorrelation.
  mpm(sumSq) {
    const W = this.pitchN, N = this.acN, x = this.acX, re = this.acRe, im = this.acIm, q = this.acQ;
    const tauMax = this.tauMax, nsdf = this.nsdf;
    this.acFFT.forward(x, re, im);
    const h = N >> 1;
    for (let k = 0; k <= h; k++) q[k] = re[k] * re[k] + im[k] * im[k];
    for (let k = 1; k < h; k++) q[N - k] = q[k];
    this.acFFT.forward(q, re, im);         // power spectrum is real and even: its FFT is N * autocorrelation
    let m = 2 * sumSq;
    nsdf[0] = 1;
    for (let tau = 1; tau <= tauMax + 1; tau++) {
      const a = x[tau - 1], b = x[W - tau];
      m -= a * a + b * b;
      nsdf[tau] = m > EPS ? (2 * re[tau] / N) / m : 0;
    }

    // Key maxima: the highest point of each positive lobe after the zero-lag lobe. Lobes normally end where
    // the curve crosses zero; a deep local minimum also ends one, because low-frequency content (soundboard
    // and body resonance, hum) can lift the whole curve so that it never crosses zero, which would merge
    // the zero-lag lobe with the first period (a two-octave error on high notes).
    const keys = this.keyMax, dip = this.p.mpmDip, tauMin = this.tauMin;
    const isEdge = (i) => nsdf[i] <= 0 || (nsdf[i] < dip && nsdf[i] <= nsdf[i - 1] && nsdf[i] < nsdf[i + 1]);
    let nk = 0, tau = 1;
    while (tau <= tauMax && !isEdge(tau)) tau++;
    let mt = -1, mv = -Infinity;
    for (; tau <= tauMax; tau++) {
      const v = nsdf[tau];
      if (v > 0 && v > mv) { mv = v; mt = tau; }
      if (mt >= 0 && tau > mt && isEdge(tau)) {
        if (mt >= tauMin) keys[nk++] = mt;
        mt = -1; mv = -Infinity;
      }
    }
    if (mt >= tauMin && nsdf[mt + 1] <= nsdf[mt]) keys[nk++] = mt;   // last lobe, unless cut off at tauMax
    if (!nk) return null;
    let best = 0;
    for (let i = 0; i < nk; i++) if (nsdf[keys[i]] > best) best = nsdf[keys[i]];
    if (best <= 0) return null;
    const thr = this.p.mpmK * best;
    let t = keys[0];
    for (let i = 0; i < nk; i++) if (nsdf[keys[i]] >= thr) { t = keys[i]; break; }
    t = this.octaveGuard(t);
    const a = nsdf[t - 1], b = nsdf[t], c = nsdf[t + 1];
    const den = a - 2 * b + c;
    let d = 0, val = b;
    if (den < 0) { d = clamp(0.5 * (a - c) / den, -0.5, 0.5); val = b - 0.25 * (a - c) * d; }
    return { hz: this.sampleRate / (t + d), clarity: Math.min(1, val) };
  }

  // highest NSDF lag within +-2 % (at least 2 lags) of x: partials of real strings drift a little
  nsdfPeakNear(x) {
    const nsdf = this.nsdf, w = Math.max(2, Math.round(0.02 * x));
    let bi = -1, bv = -Infinity;
    for (let i = Math.max(1, Math.round(x) - w), e = Math.min(this.tauMax, Math.round(x) + w); i <= e; i++) {
      if (nsdf[i] > bv) { bv = nsdf[i]; bi = i; }
    }
    return bi;
  }

  // Octave-up guard. A strong 2nd (or 3rd) harmonic, common on piano below C4, can lift the lobe at half
  // (a third of) the true period over the k threshold. Then the lobes at every 2nd (3rd) multiple of the
  // chosen period stand clearly above the ones in between, which a truly periodic signal never shows
  // (its lobes only fade slowly with lag). In that case the real period is the multiple.
  octaveGuard(t) {
    const nsdf = this.nsdf, tauMax = this.tauMax, margin = this.p.mpmOctaveMargin;
    for (let iter = 0; iter < 2; iter++) {
      let moved = false;
      for (const f of [2, 3]) {
        if (f * t > tauMax - 2) continue;
        let on = 0, nOn = 0, off = 0, nOff = 0;
        for (let m = 1; m * t <= tauMax - 2; m++) {
          const v = nsdf[this.nsdfPeakNear(m * t)];
          if (m % f === 0) { on += v; nOn++; } else { off += v; nOff++; }
        }
        const cand = this.nsdfPeakNear(f * t);
        if (nOn && nOff && on / nOn - off / nOff > margin && nsdf[cand] > nsdf[t] + margin &&
            nsdf[cand] >= nsdf[cand - 1] && nsdf[cand] >= nsdf[cand + 1]) {
          t = cand; moved = true; break;
        }
      }
      if (!moved) break;
    }
    return t;
  }

  // ------------------------------------------------------------------------------------------------
  // Onsets: spectral flux of log magnitude, each bin compressed relative to its own noise floor (so a noisy
  // room or a hot mic does not change the scale), compared against the previous hop max-filtered across
  // neighbouring bins (vibrato and noise flicker do not count as new energy), half-wave rectified, then
  // peak-picked against an adaptive threshold, with an energy-rise check, a 50 ms minimum gap and strum
  // merging. Each bin's floor is the lowest smoothed magnitude it showed over the last ~2 s (minimum
  // statistics), so it settles on the room noise within a couple of seconds and is never fooled by a note.
  onsetStep(tEnd, hopDb) {
    const N = this.fluxN, p = this.p, H = this.histN, hi = this.hopIndex;
    if (this.written - this.streamStartAbs < N) {           // window still partly before the stream began
      this.fluxHist[hi % H] = 0;
      this.upHist[hi % H] = 0;
      this.upLowHist[hi % H] = 0;
      this.energyHist[hi % H] = hopDb;
      return;
    }
    const x = this.fluxX, w = this.fluxWin, re = this.fluxRe, im = this.fluxIm;
    this.copyNewest(x, N);
    for (let i = 0; i < N; i++) x[i] *= w[i];
    this.fluxFFT.forward(x, re, im);
    const norm = 4 / N, kappa = p.fluxKappa, kLo = this.fluxKLo, kHi = this.fluxKHi;
    const prevL = this.fluxPrevL, L = this.fluxL, sm = this.fluxSm, cur = this.floorCur, fmin = this.floorMin;
    const first = this.onsetHops === 0;
    const pm = this.fluxPrevMag, kMid = this.fluxKMid;
    let up = 0, upLow = 0;
    for (let k = kLo - 1; k <= kHi + 1; k++) {
      const mag = Math.max(1e-5, Math.sqrt(re[k] * re[k] + im[k] * im[k]) * norm);
      const d2 = mag * mag - pm[k] * pm[k];
      if (d2 > 0 && k >= kLo && k <= kHi) { up += d2; if (k < kMid) upLow += d2; }
      pm[k] = mag;
      const v = first ? mag : sm[k] + 0.3 * (mag - sm[k]);
      sm[k] = v;
      if (v < cur[k]) cur[k] = v;
      const fl = Math.max(1e-5, Math.min(fmin[k], cur[k]));
      const r = mag / (kappa * fl);
      L[k] = r > 1 ? Math.log(r) : 0;     // hard knee: noise flicker below kappa x floor adds nothing
    }
    let flux = 0;
    if (!first) {
      for (let k = kLo; k <= kHi; k++) {
        let ref = prevL[k];
        if (prevL[k - 1] > ref) ref = prevL[k - 1];
        if (prevL[k + 1] > ref) ref = prevL[k + 1];
        const d = L[k] - ref;
        if (d > 0) flux += d;
      }
      flux /= (kHi - kLo + 1);
    }
    for (let k = kLo - 1; k <= kHi + 1; k++) prevL[k] = L[k];
    if (++this.floorCount >= this.floorSubLen) this.rollFloor();

    this.fluxHist[hi % H] = flux;
    // share of this hop's new energy below 1 kHz: a strum or a low/mid note is mostly there, a metronome
    // click bleeding in from a speaker (1-2 kHz tone burst) almost not at all
    this.upHist[hi % H] = first ? 0 : up;
    this.upLowHist[hi % H] = first ? 0 : upLow;
    this.energyHist[hi % H] = hopDb;
    if (this.debug) this.debug('flux', { t: tEnd, flux, db: hopDb });
    this.onsetHops++;
    let pw = 0;
    for (let i = 0; i < this.dipHops; i++) pw += Math.pow(10, 0.1 * this.energyHist[(hi - i + H) % H]);
    const smDb = toDb(pw / this.dipHops);
    if (smDb > this.evMaxDb) { this.evMaxDb = smDb; this.evDipDb = smDb; }
    else if (smDb < this.evDipDb) this.evDipDb = smDb;
    // the first ~0.1 s of a stream only settle the noise floor and the level history (a mic often starts
    // with a pop, and a stream's first hop always looks like a rise out of nothing)
    if (this.onsetHops * this.hopSec < 0.1) return;

    // candidate is the previous hop: it must be a local maximum of the flux
    const c = hi - 1;
    const Fc = this.fluxHist[c % H], Fp = this.fluxHist[(c - 1 + H) % H];
    if (!(Fc > Fp && Fc >= flux)) return;
    const dtLast = (c - this.lastOnsetHop) * this.hopSec;
    if (dtLast < this.minGap) return;
    // inside a strum: the later strings are part of the same attack unless the sound died away in between
    if (dtLast < p.strumMergeSec && this.evMaxDb - this.evDipDb < p.reattackDipDb) return;
    const M = Math.min(p.fluxMedianHops, this.onsetHops - 2);
    const tmp = this._medTmp || (this._medTmp = new Float64Array(64));
    for (let i = 0; i < M; i++) tmp[i] = this.fluxHist[(c - 1 - i + H * 4) % H];
    let thr = p.fluxDelta + p.fluxLambda * median(tmp, M);
    thr = Math.max(thr, p.decayBeta * this.lastOnsetFlux * Math.exp(-dtLast / p.decayTau));
    const eNow = Math.max(this.energyHist[c % H], hopDb);
    if (eNow < this.gate) return;
    if (eNow < p.quietDb) thr *= 1 + Math.min(2, (p.quietDb - eNow) / 10);
    if (Fc <= thr) return;
    let ePrev = Infinity;
    for (let i = 1; i <= p.riseHops; i++) ePrev = Math.min(ePrev, this.energyHist[(c - i + H * 4) % H]);
    const rise = eNow - ePrev;
    if (rise < p.riseDb && (Fc < p.riseWaiveFlux * thr || rise < p.riseWaiveMinDb)) return;

    const candEndAbs = this.written - this.hop;      // end of the candidate hop
    const tAbs = this.refineOnset(candEndAbs);
    const t = tEnd - (this.written - tAbs) / this.sampleRate;
    this.lastOnsetHop = c;
    this.lastOnsetFlux = Fc;
    this.lastOnsetAbs = tAbs;
    this.evMaxDb = smDb;
    this.evDipDb = smDb;
    if (this.debug) this.debug('onset', { t, flux: Fc, thr, rise });
    let upSum = 0, lowSum = 0;
    for (let i = c - 1; i <= hi; i++) { upSum += this.upHist[(i + H) % H]; lowSum += this.upLowHist[(i + H) % H]; }
    const low = upSum > 0 ? lowSum / upSum : 0;
    this.emit('onset', { t, strength: Fc / thr, flux: Fc, rise, low });
  }

  // close the current floor sub-window and recompute each bin's floor as the minimum over the last few
  rollFloor() {
    const nb = this.floorCur.length, U = this.p.floorSubwindows, sub = this.floorSub, cur = this.floorCur, fmin = this.floorMin;
    sub.set(cur, this.floorSubPos * nb);
    this.floorSubPos = (this.floorSubPos + 1) % U;
    for (let k = 0; k < nb; k++) {
      let m = Infinity;
      for (let u = 0, o = k; u < U; u++, o += nb) if (sub[o] < m) m = sub[o];
      fmin[k] = m;
    }
    cur.fill(Infinity);
    this.floorCount = 0;
  }

  // The flux says "an attack happened around this hop"; the raw samples say exactly where. Two cues, in
  // 2 ms blocks, each compared with the loudest block of the ~17 ms before it (a full period of the lowest
  // note, so a low string's own waveform ripple never looks like a jump):
  //   level  - the block energy jumps and stays up (a note out of silence or noise);
  //   click  - the energy of the second difference (a +12 dB/octave tilt) spikes: the pick or hammer
  //            transient, which is the only trace a re-strummed, still-ringing chord leaves.
  // The earliest block showing either cue wins. The search reaches back a strum's length, so a strum is
  // timed by its first string even when that string is buried in room noise and the flux fired later.
  refineOnset(candEndAbs) {
    const B = this.blk, K = this.blkBase, endAbs = this.written;
    let a = candEndAbs - this.fluxN - this.hop - Math.round(this.p.refineBackSec * this.sampleRate) - K * B;
    a = Math.max(a, endAbs - this.ringSize + B + 2, this.lastOnsetAbs + Math.round(0.02 * this.sampleRate) - K * B, 2);
    const nb = Math.min(this.blkE.length, Math.floor((endAbs - a) / B));
    const fallback = candEndAbs - (this.fluxN >> 1);
    if (nb < K + 4) return fallback;
    const ring = this.ring, mask = this.mask, e = this.blkE, hf = this.blkH;
    let emax = 0, hmax = 0;
    for (let j = 0; j < nb; j++) {
      let s = 0, sh = 0;
      for (let i = 0, p = a + j * B; i < B; i++, p++) {
        const v = ring[p & mask], d = v - 2 * ring[(p - 1) & mask] + ring[(p - 2) & mask];
        s += v * v; sh += d * d;
      }
      e[j] = s; hf[j] = sh;
      if (s > emax) emax = s;
      if (sh > hmax) hmax = sh;
    }
    const eps = emax * 1e-4 + B * 1e-12, epsH = hmax * 1e-4 + B * 1e-14;
    const rE = this.blkRE, rH = this.blkRH, bE = this.blkBE;
    let mxE = 0, mxH = 0;
    for (let j = K; j < nb; j++) {
      let b = 0, bh = 0;
      for (let i = j - K; i < j; i++) { if (e[i] > b) b = e[i]; if (hf[i] > bh) bh = hf[i]; }
      bE[j] = b + eps;
      rE[j] = 10 * Math.log((e[j] + eps) / bE[j]) / LOG10;
      rH[j] = 10 * Math.log((hf[j] + epsH) / (bh + epsH)) / LOG10;
      if (rE[j] > mxE) mxE = rE[j];
      if (rH[j] > mxH) mxH = rH[j];
    }
    // A cue far weaker than the other is not trusted: a re-strummed ringing chord shows a sharp click but only
    // a few dB of level, and the beating of the old chord can fake a level step of that size well before it.
    const cMin = this.clickMinDb;
    const lMin = this.p.levelMinDb;
    const useE = mxE >= lMin && mxE >= 0.3 * mxH, useH = mxH >= cMin && mxH >= 0.3 * mxE;
    if (!useE && !useH) return fallback;
    const tE = Math.max(lMin, 0.5 * mxE), tH = Math.max(cMin, 0.5 * mxH), stay = Math.pow(10, 0.05 * tE);
    for (let j = K; j < nb; j++) {
      if (useH && rH[j] >= tH) { if (this.debug) this.debug('refine', { cue: 'click', j, nb, r: rH[j], mx: mxH, mxE }); return a + j * B; }
      if (useE && rE[j] >= tE) {
        let after = 0, cnt = 0;
        for (let i = j; i < Math.min(nb, j + this.p.levelStayBlocks); i++) { after += e[i]; cnt++; }
        if (after / cnt >= stay * bE[j]) { if (this.debug) this.debug('refine', { cue: 'level', j, nb, r: rE[j], mx: mxE, mxH }); return a + j * B; }
      }
    }
    return fallback;
  }

  // ------------------------------------------------------------------------------------------------
  // Spectrum: Hann 4096 (at 44.1/48 kHz) -> spectral peaks -> per-note salience (harmonic sum) and chroma.
  spectrumStep(tEnd, active) {
    const pos = this.hPos, nM = this.nMidi;
    this.hT[pos] = tEnd - this.specN / (2 * this.sampleRate);
    const chromaOut = this.hChroma.subarray(pos * 12, pos * 12 + 12);
    const salOut = this.hSal.subarray(pos * nM, pos * nM + nM);
    const fundOut = this.hFund.subarray(pos * nM, pos * nM + nM);
    this.hPos = (pos + 1) % this.histCap;
    if (this.hLen < this.histCap) this.hLen++;
    if (!active) { chromaOut.fill(0); salOut.fill(0); fundOut.fill(NO_PEAK_DB); return; }

    const N = this.specN, x = this.specX, w = this.specWin, re = this.specRe, im = this.specIm, db = this.specDb;
    this.copyNewest(x, N);
    for (let i = 0; i < N; i++) x[i] *= w[i];
    this.specFFT.forward(x, re, im);
    const norm = 4 / N, half = N >> 1, kLo = this.specKLo, kHi = this.specKHi;
    let maxDb = -200;
    for (let k = 0; k <= half; k++) {
      const m = Math.sqrt(re[k] * re[k] + im[k] * im[k]) * norm;
      const d = 20 * Math.log(m + 1e-9) / LOG10;
      db[k] = d;
      if (k >= kLo && k <= kHi && d > maxDb) maxDb = d;
    }
    const cum = this.specCum;
    cum[0] = 0;
    for (let k = 0; k <= half; k++) cum[k + 1] = cum[k] + db[k];

    // spectral peaks with log-parabolic interpolation; weight = loudness (60 dB range) x tonality (prominence)
    const p = this.p, binHz = this.sampleRate / N, F = this.floorHalf, range = p.peakRangeDb;
    let np = 0;
    for (let k = kLo; k <= kHi && np < this.maxPeaks; k++) {
      const b = db[k];
      if (!(b > db[k - 1] && b >= db[k + 1]) || b < maxDb - range) continue;
      const a = db[k - 1], c = db[k + 1];
      const den = a - 2 * b + c;
      const d = den < 0 ? clamp(0.5 * (a - c) / den, -0.5, 0.5) : 0;
      const amp = b - 0.25 * (a - c) * d;
      const lo = Math.max(0, k - F), hi = Math.min(half, k + F);
      const localFloor = (cum[hi + 1] - cum[lo]) / (hi + 1 - lo);
      const prom = amp - localFloor;
      if (prom < p.peakMinProminenceDb) continue;
      const wt = clamp((amp - (maxDb - range)) / range, 0, 1) * clamp((prom - p.peakMinProminenceDb) / 16, 0, 1);
      if (wt <= 0) continue;
      this.pkF[np] = (k + d) * binHz;
      this.pkW[np] = wt;
      this.pkA[np] = amp;
      np++;
    }
    this.nPk = np;

    // salience: for each note, weighted sum over harmonics of the best-matching peak near h * f0
    const sal = this.curSal, H = p.salHarmonics, tolC = p.salTolCents, sig = tolC / 2;
    const pkF = this.pkF, pkW = this.pkW, sw = this.salWeights;
    for (let i = 0; i < nM; i++) {
      const f0 = this.noteHz[i];
      let s = 0;
      for (let hh = 1; hh <= H; hh++) {
        const f = f0 * hh;
        if (f > 5000) break;
        // binary search for the first peak >= f * 2^(-tol)
        const fLo = f * Math.pow(2, -tolC / 1200), fHi = f * Math.pow(2, tolC / 1200);
        let lo = 0, hi = np;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (pkF[mid] < fLo) lo = mid + 1; else hi = mid; }
        let bestv = 0;
        for (let j = lo; j < np && pkF[j] <= fHi; j++) {
          const cents = 1200 * Math.log2(pkF[j] / f);
          const g = Math.exp(-0.5 * (cents / sig) * (cents / sig));
          const v = pkW[j] * g;
          if (v > bestv) bestv = v;
        }
        s += sw[hh] * bestv;
      }
      sal[i] = s / this.salWsum;
    }
    for (let i = 0; i < nM; i++) salOut[i] = Math.min(1, sal[i] * p.salGain);

    // level of the peak at each note's own pitch (its fundamental), for voicing checks: salience alone
    // cannot tell a played C4 from the 2nd harmonic of a C3, nor a missing G4 from G5 leaking down.
    const pkA = this.pkA, fTol = Math.pow(2, tolC / 1200);
    for (let i = 0; i < nM; i++) {
      const f0 = this.noteHz[i], fLo = f0 / fTol, fHi = f0 * fTol;
      let lo = 0, hi = np;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (pkF[mid] < fLo) lo = mid + 1; else hi = mid; }
      let best = NO_PEAK_DB;
      for (let j = lo; j < np && pkF[j] <= fHi; j++) if (pkA[j] > best) best = pkA[j];
      fundOut[i] = best;
    }

    // chroma: each peak's weight goes to the pitch classes of the notes that could have produced it, in
    // proportion to how salient each note is. A peak at B4 in an E chord is mostly E3's 3rd harmonic and
    // counts for E, not B; plain peak-to-class mapping would make every E chord look half like Em/B and every
    // C up-strum (E doubled, C once) look like Em.
    const ch = this.curChroma, share = this.pcShare, sig2 = p.chromaSigma, eps = 0.02;
    ch.fill(0);
    for (let j = 0; j < np; j++) {
      const f = pkF[j];
      if (f < p.chromaLoHz || f > p.chromaHiHz) continue;
      const wt = Math.pow(pkW[j], p.chromaPow);
      const hMax = p.chromaHarmonic ? H : 1;
      share.fill(0);
      let tot = 0;
      for (let hh = 1; hh <= hMax; hh++) {
        const mu = hzToMidi(f / hh, this.a4), r = Math.round(mu), dev = mu - r;
        const i = r - this.midiLo;
        if (i < 0) break;
        if (i >= nM || Math.abs(dev) > 0.5) continue;
        const g = Math.exp(-0.5 * (dev / sig2) * (dev / sig2));
        const lik = (hh === 1 ? sal[i] + eps : sal[i]) * sw[hh] * g;   // h=1 keeps a floor: an unexplained peak is its own note
        if (lik <= 0) continue;
        share[((r % 12) + 12) % 12] += lik;
        tot += lik;
      }
      if (tot > 0) for (let c = 0; c < 12; c++) if (share[c]) ch[c] += wt * share[c] / tot;
    }
    for (let i = 0; i < 12; i++) chromaOut[i] = ch[i];
  }

  // indices of history entries whose time lies in [t0, t1]; falls back to the nearest entry within a hop
  forRange(t0, t1, fn) {
    if (!this.hLen) return 0;
    const cap = this.histCap, newest = (this.hPos - 1 + cap) % cap;
    if (t1 == null) t1 = this.hT[newest];
    if (t0 == null) t0 = t1 - 0.1;
    if (t1 < t0) { const t = t0; t0 = t1; t1 = t; }
    let n = 0, nearest = -1, nd = Infinity;
    for (let i = 0; i < this.hLen; i++) {
      const idx = (newest - i + cap) % cap, t = this.hT[idx];
      if (t >= t0 && t <= t1) { fn(idx); n++; }
      else {
        const d = t < t0 ? t0 - t : t - t1;
        if (d < nd) { nd = d; nearest = idx; }
      }
      if (t < t0 - 1) break;
    }
    if (!n && nearest >= 0 && nd <= this.hopSec) { fn(nearest); n = 1; }
    return n;
  }

  // Averaged pitch-class energy over [t0, t1] (C = 0), scaled so the strongest class is 1 (all zero if silent).
  chroma(t0, t1) {
    const out = new Float32Array(12);
    this.forRange(t0, t1, (idx) => { for (let i = 0; i < 12; i++) out[i] += this.hChroma[idx * 12 + i]; });
    let mx = 0;
    for (let i = 0; i < 12; i++) if (out[i] > mx) mx = out[i];
    if (mx > 0) for (let i = 0; i < 12; i++) out[i] /= mx;
    return out;
  }

  // How present a specific note is over [t0, t1], 0..1 (harmonic sum; silent hops count as 0).
  salience(midi, t0, t1) {
    const i = Math.round(midi) - this.midiLo;
    if (!(i >= 0 && i < this.nMidi)) return 0;
    let s = 0;
    const n = this.forRange(t0, t1, (idx) => { s += this.hSal[idx * this.nMidi + i]; });
    return n ? s / n : 0;
  }

  saliences(midis, t0, t1) { return midis.map((m) => this.salience(m, t0, t1)); }

  // Level (dBFS, averaged) of the spectral peak sitting at the note's own pitch over [t0, t1];
  // NO_PEAK_DB (-120) when there is none. Unlike salience() it gets nothing from other notes' harmonics
  // above it, though a lower note's harmonic at exactly this pitch still shows (C3's 2nd at C4).
  noteLevel(midi, t0, t1) {
    const i = Math.round(midi) - this.midiLo;
    if (!(i >= 0 && i < this.nMidi)) return NO_PEAK_DB;
    let s = 0;
    const n = this.forRange(t0, t1, (idx) => { s += this.hFund[idx * this.nMidi + i]; });
    return n ? s / n : NO_PEAK_DB;
  }
}
