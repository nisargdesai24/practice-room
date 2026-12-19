// One shared listening pipeline for every screen (tuner, calibrate, play, settings): a Source
// (the mic, or a wav in ?sim mode) feeding one Analyzer. Screens subscribe here, so swapping the
// source or rebuilding the analyzer (new A4 / gate) never leaves a screen listening to a dead object.

// The audio modules load on first use, so the library still opens if they fail to load.
let audioMods = null;
function loadAudio() {
  if (!audioMods) {
    audioMods = Promise.all([import('../audio/input.js'), import('../audio/analyzer.js')])
      .then(([input, analyzer]) => ({ startMic: input.startMic, startFile: input.startFile, Analyzer: analyzer.Analyzer }));
    audioMods.catch(() => { audioMods = null; });
  }
  return audioMods;
}

export class MicError extends Error {
  constructor(kind, message, cause) { super(message); this.name = 'MicError'; this.kind = kind; this.cause = cause; }
}

// AudioInputError codes from js/audio/input.js -> our help screens
const CODE_KIND = {
  unsupported: 'unsupported', insecure: 'insecure', denied: 'denied', 'no-device': 'nodevice', busy: 'busy',
  'needs-gesture': 'needs-gesture', 'file-load': 'sim', 'file-decode': 'sim', unknown: 'failed',
};

/** Map whatever starting the mic threw to one of our user-facing cases. */
export function classifyMicError(err) {
  if (!err) return 'failed';
  if (err.kind) return err.kind;
  if (err.code && CODE_KIND[err.code]) return CODE_KIND[err.code];
  const name = err.name || '';
  const msg = String(err.message || err).toLowerCase();
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    return typeof window !== 'undefined' && window.isSecureContext === false ? 'insecure' : 'denied';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') return 'nodevice';
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') return 'busy';
  if (/secure|https/.test(msg)) return 'insecure';
  if (/getusermedia|mediadevices|not supported/.test(msg)) return 'unsupported';
  return 'failed';
}

export function preflight() {
  if (typeof window === 'undefined') return 'unsupported';
  if (window.isSecureContext === false) return 'insecure';
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') return 'unsupported';
  if (!(window.AudioContext || window.webkitAudioContext)) return 'unsupported';
  return null;
}

/** Analyzer options for an instrument and the saved settings (shared with the e2e tests). */
export function analyzerConfig(instrument, settings = {}) {
  const piano = instrument === 'piano';
  // guitar tops out around E6 (1319 Hz); a lower ceiling avoids reading pick noise as high notes
  return { a4: settings.a4 ?? 440, gate: settings.gateDb ?? -55, minHz: piano ? 60 : 70, maxHz: piano ? 2200 : 1450 };
}

const SILENT_DB = -75; // below this for 5 s = the input is dead (wrong device, muted, unplugged)

export class AudioHub {
  constructor({ getSettings, sim = null, simAudible = false }) {
    this.getSettings = getSettings;
    this.sim = sim;           // url of a wav played as if it were the mic
    this.simAudible = simAudible;
    this.source = null;
    this.analyzer = null;
    this.cfg = null;
    this.mods = null;
    this.listeners = { pitch: new Set(), onset: new Set(), state: new Set() };
    this.pending = null;
    this.lastLoudAt = 0;
    this.startedAt = 0;
    this.lastFrameAt = 0;
    this.lastLevel = -100;
    this.digitalSilence = false;
    this.lost = false;
    this.instrument = 'guitar';
    this.deviceFallback = false;
    this.deviceLabel = '';
    this.gen = 0;
  }

  get ctx() { return this.source?.ctx || null; }
  get kind() { return this.source?.kind || (this.sim ? 'file' : 'mic'); }
  get active() { return !!this.source; }
  get running() { return !!this.source && this.source.ctx?.state === 'running'; }

  on(type, cb) {
    const set = this.listeners[type];
    if (!set) throw new Error(`Unknown hub event ${type}`);
    set.add(cb);
    return () => set.delete(cb);
  }

  _emit(type, e) {
    for (const cb of this.listeners[type]) {
      try { cb(e); } catch (err) { console.error(err); }
    }
  }

  _analyzerConfig() { return analyzerConfig(this.instrument, this.getSettings()); }

  _buildAnalyzer() {
    if (!this.source || !this.mods) return;
    const cfg = this._analyzerConfig();
    this.cfg = cfg;
    const an = new this.mods.Analyzer({ sampleRate: this.source.sampleRate || this.source.ctx.sampleRate, ...cfg });
    an.on('pitch', (e) => { if (this.analyzer === an) this._emit('pitch', e); });
    an.on('onset', (e) => { if (this.analyzer === an) this._emit('onset', e); });
    this.analyzer = an;
  }

  /** Rebuild the analyzer when A4 / gate / instrument range changed. Cheap; keeps the mic open. */
  configure({ instrument } = {}) {
    if (instrument) this.instrument = instrument;
    if (!this.source) return;
    const next = this._analyzerConfig();
    if (!this.cfg || JSON.stringify(next) !== JSON.stringify(this.cfg)) this._buildAnalyzer();
  }

  /**
   * Make sure we are listening. Throws MicError with a .kind the UI can explain.
   * `fresh: true` restarts the source (sim mode: replays the file from the start).
   */
  async ensure({ fresh = false, instrument } = {}) {
    if (instrument) this.instrument = instrument;
    const wantDevice = this.getSettings().deviceId || '';
    if (this.source && !fresh && (this.source.kind !== 'mic' || this.deviceId === wantDevice)) {
      this.configure();
      return this;
    }
    if (this.pending) return this.pending;
    this.pending = this._start(wantDevice).finally(() => { this.pending = null; });
    return this.pending;
  }

  async _start(deviceId) {
    this.stop();
    const gen = ++this.gen;
    try { this.mods = await loadAudio(); }
    catch (e) { throw new MicError('failed', `The listening engine could not be loaded: ${e?.message || e}`, e); }
    let src;
    if (this.sim) {
      try { src = await this.mods.startFile(this.sim, { realtime: true, audible: this.simAudible }); }
      catch (e) { throw new MicError('sim', `Simulated input “${this.sim}” could not be played: ${e?.message || e}`, e); }
    } else {
      const pf = preflight();
      if (pf) throw new MicError(pf, pf === 'insecure' ? 'The microphone needs a secure (https) page.' : 'This browser cannot listen to the microphone.');
      try { src = await this.mods.startMic(deviceId ? { deviceId } : {}); }
      catch (e) { throw new MicError(classifyMicError(e), e?.message || String(e), e); }
    }
    if (gen !== this.gen) { try { src.stop(); } catch { /* ignore */ } throw new MicError('cancelled', 'Cancelled'); }
    this.source = src;
    this.deviceId = this.sim ? '' : deviceId;
    this.deviceFallback = !!src.fellBackToDefault;
    this.deviceLabel = src.deviceLabel || '';
    this.startedAt = performance.now();
    this.lastLoudAt = 0;
    this.lastFrameAt = 0;
    this.lastLevel = -100;
    this.digitalSilence = false;
    this.lost = false;
    this._buildAnalyzer();
    src.onFrame((frame, t) => {
      if (this.source !== src) return;
      const an = this.analyzer;
      if (an) {
        try { an.push(frame, t); } catch (err) { console.error(err); }
        const lv = an.level();
        this.lastLevel = lv;
        if (lv > SILENT_DB) this.lastLoudAt = performance.now();
      }
      this.lastFrameAt = performance.now();
    });
    src.on?.('silence', (on) => { if (this.source === src) { this.digitalSilence = !!on; this._emit('state', { silence: !!on }); } });
    src.on?.('end', (reason) => {
      if (this.source !== src || reason !== 'device-lost') return;
      this.lost = true;
      this.source = null; this.analyzer = null; this.cfg = null;
      this._emit('state', { active: false, lost: true });
    });
    this._emit('state', { active: true });
    return this;
  }

  /** ctx time of the first sample of the simulated file (null for the mic). */
  get fileStartTime() {
    const t = this.source?.kind === 'file' ? this.source.startTime : null;
    return Number.isFinite(t) ? t : null;
  }

  async resume() {
    const c = this.ctx;
    if (c && c.state !== 'running') { try { await c.resume(); } catch { /* the caller shows the tap overlay again */ } }
    return this.running;
  }

  level() { return this.analyzer ? this.lastLevel : -100; }

  /** seconds the input has been effectively dead (0 if sound arrived recently) */
  silentFor() {
    if (!this.source) return 0;
    if (this.digitalSilence) return Math.max(5.1, (performance.now() - (this.lastLoudAt || this.startedAt)) / 1000);
    return (performance.now() - (this.lastLoudAt || this.startedAt)) / 1000;
  }

  stop() {
    this.gen++;
    const s = this.source;
    this.source = null;
    this.analyzer = null;
    this.cfg = null;
    this.lastFrameAt = 0;
    if (s) {
      try { s.stop(); } catch (e) { console.error(e); }
      this._emit('state', { active: false });
    }
  }
}
