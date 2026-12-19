// Practice Room audio input: the microphone, or an audio file played as if it were the microphone.
//
//   startMic({ deviceId, ctx, frameSize })                    -> Source  (call from a tap/click handler)
//   startFile(urlOrBuffer, { realtime, ctx, audible, frameSize, startAt, sampleRate }) -> Source
//
// Source = { ctx, sampleRate, kind: 'mic'|'file', inputLatency, frameSize, onFrame(cb), onEnd(cb), on(type, cb),
//            stop(), resume() }
//   onFrame cb(frame: Float32Array(frameSize), time): time is the AudioContext time of the frame's first sample.
//   on('end', reason) when a file finishes ('ended') or the mic goes away ('device-lost'); also 'stopped'.
//   on('silence', isSilent) mic only: true after 2 s of exact digital zeros (an OS-level mute), false when sound returns.
//   on('state', ctxState) when the AudioContext is suspended/interrupted/resumed.
// File sources also carry: duration, startTime (time of the file's first sample), data (mono samples), done (Promise).
//
// Errors are AudioInputError { code, message } with a message written for the player:
//   unsupported | insecure | denied | no-device | busy | needs-gesture | file-load | file-decode | unknown

export class AudioInputError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = 'AudioInputError';
    this.code = code;
    if (cause) this.cause = cause;
  }
}

const MESSAGES = {
  unsupported: "This browser can't listen through a microphone. Please use a recent Chrome or Safari.",
  insecure: 'The microphone only works on a secure page. Open the app with an https:// address (or on localhost).',
  denied: "Microphone access is blocked. Allow the microphone for this site (the icon next to the address bar), " +
          "then try again. If it is already allowed there, check your device's privacy settings for the microphone.",
  'no-device': 'No microphone was found. Plug one in or switch it on, then try again.',
  busy: 'The microphone is being used by another app or could not start. Close apps that use it (calls, ' +
        'recorders) and try again.',
  'needs-gesture': 'The browser is waiting for a tap before it can use sound. Tap Start again.',
  'file-load': 'Could not load that audio file.',
  'file-decode': 'That audio file could not be read. Try a WAV, MP3 or AIFF file.',
  unknown: 'The microphone could not be started.',
};

function fail(code, detail, cause) {
  const msg = MESSAGES[code] + (detail ? ' (' + detail + ')' : '');
  return new AudioInputError(code, msg, cause);
}

const g = typeof window !== 'undefined' ? window : globalThis;
const AudioContextClass = () => g.AudioContext || g.webkitAudioContext || null;
const OfflineContextClass = () => g.OfflineAudioContext || g.webkitOfflineAudioContext || null;

export function audioSupport() {
  const md = g.navigator && g.navigator.mediaDevices;
  return {
    audio: !!AudioContextClass(),
    worklet: typeof g.AudioWorkletNode === 'function',
    mic: !!(md && md.getUserMedia),
    secure: g.isSecureContext !== false,
  };
}

export async function listInputs() {
  const md = g.navigator && g.navigator.mediaDevices;
  if (!md || !md.enumerateDevices) return [];
  const all = await md.enumerateDevices();
  return all.filter((d) => d.kind === 'audioinput')
    .map((d, i) => ({ deviceId: d.deviceId, groupId: d.groupId, label: d.label || 'Microphone ' + (i + 1) }));
}

function createContext(opts) {
  const C = AudioContextClass();
  if (!C) throw fail('unsupported');
  try { return new C(Object.assign({ latencyHint: 'interactive' }, opts || {})); } catch (e) {
    try { return new C(); } catch (e2) { throw fail('unsupported', e2.message, e2); }
  }
}

function isOfflineContext(ctx) {
  const O = OfflineContextClass();
  return !!(O && ctx instanceof O);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Yield to the event loop without the 4 ms timer clamp.
const yieldNow = (() => {
  if (typeof MessageChannel === 'undefined') return () => new Promise((r) => setTimeout(r, 0));
  const ch = new MessageChannel(), queue = [];
  ch.port1.onmessage = () => { const r = queue.shift(); if (r) r(); };
  return () => new Promise((r) => { queue.push(r); ch.port2.postMessage(0); });
})();

function makeEmitter() {
  const map = new Map();
  return {
    on(type, cb) {
      if (!map.has(type)) map.set(type, new Set());
      map.get(type).add(cb);
      return () => map.get(type).delete(cb);
    },
    emit(type, a, b) {
      const set = map.get(type);
      if (!set) return;
      for (const cb of Array.from(set)) {
        try { cb(a, b); } catch (e) { setTimeout(() => { throw e; }); }   // a listener bug must not stop audio
      }
    },
    count(type) { return map.has(type) ? map.get(type).size : 0; },
  };
}

// ---------------------------------------------------------------------------------------------------
// Worklet loading (once per context). Returns false when AudioWorklet is missing or cannot load,
// in which case callers fall back to ScriptProcessor (mic) or clock-driven delivery (files).
const workletReady = new WeakMap();
function ensureWorklet(ctx) {
  if (!ctx.audioWorklet || typeof g.AudioWorkletNode !== 'function') return Promise.resolve(false);
  if (!workletReady.has(ctx)) {
    const url = new URL('./capture-worklet.js', import.meta.url);
    workletReady.set(ctx, ctx.audioWorklet.addModule(url.href).then(() => true, (e) => {
      console.warn('Practice Room: audio worklet unavailable, using fallback capture.', e);
      return false;
    }));
  }
  return workletReady.get(ctx);
}

function captureNode(ctx, frameSize, startFrame, endFrame) {
  return new g.AudioWorkletNode(ctx, 'practice-capture', {
    numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
    channelCount: 1, channelCountMode: 'explicit', channelInterpretation: 'speakers',
    processorOptions: { frameSize, startFrame, endFrame },
  });
}

function mutedSink(ctx) {
  const gain = ctx.createGain();
  gain.gain.value = 0;
  gain.connect(ctx.destination);
  return gain;
}

// ---------------------------------------------------------------------------------------------------
// Microphone

function mapMediaError(e) {
  const name = e && e.name;
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') return fail('denied', null, e);
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError' ||
      name === 'ConstraintNotSatisfiedError') return fail('no-device', null, e);
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') return fail('busy', null, e);
  if (name === 'TypeError') return fail('unsupported', e.message, e);
  return fail('unknown', e && (e.message || name), e);
}

async function openStream(deviceId) {
  const md = g.navigator.mediaDevices;
  const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
  if (deviceId) {
    try {
      return { stream: await md.getUserMedia({ audio: Object.assign({ deviceId: { exact: deviceId } }, audio) }), fellBack: false };
    } catch (e) {
      // the chosen device was unplugged or renamed: use the default one rather than failing
      if (!(e && (e.name === 'OverconstrainedError' || e.name === 'NotFoundError'))) throw e;
    }
  }
  return { stream: await md.getUserMedia({ audio }), fellBack: !!deviceId };
}

export async function startMic({ deviceId = null, ctx = null, frameSize = 512 } = {}) {
  const sup = audioSupport();
  if (!sup.audio) throw fail('unsupported');
  if (!sup.mic) throw fail(sup.secure ? 'unsupported' : 'insecure');
  const own = !ctx;
  // Create and resume the context before the first await so it still counts as part of the user's tap (iOS).
  if (own) ctx = createContext();
  const resuming = ctx.state !== 'running' && ctx.resume ? ctx.resume().catch(() => {}) : null;

  let stream, fellBack;
  try {
    ({ stream, fellBack } = await openStream(deviceId));
  } catch (e) {
    if (own) ctx.close().catch(() => {});
    throw mapMediaError(e);
  }
  const stopTracks = () => stream.getTracks().forEach((t) => { try { t.stop(); } catch (e) { /* already stopped */ } });
  const track = stream.getAudioTracks()[0];
  if (!track) { stopTracks(); if (own) ctx.close().catch(() => {}); throw fail('no-device'); }

  if (ctx.state !== 'running') {
    await Promise.race([resuming || ctx.resume(), sleep(1500)]);
    if (ctx.state !== 'running') { stopTracks(); if (own) ctx.close().catch(() => {}); throw fail('needs-gesture'); }
  }

  let srcNode;
  try {
    srcNode = ctx.createMediaStreamSource(stream);
  } catch (e) {
    // Some browsers refuse a mic whose rate differs from the context: rebuild our own context at the mic's rate.
    const rate = track.getSettings && track.getSettings().sampleRate;
    if (!own || !rate) { stopTracks(); throw fail('unknown', e.message, e); }
    await ctx.close().catch(() => {});
    ctx = createContext({ sampleRate: rate });
    await Promise.race([ctx.resume(), sleep(1500)]);
    srcNode = ctx.createMediaStreamSource(stream);
  }

  const em = makeEmitter();
  const sr = ctx.sampleRate;
  const settings = track.getSettings ? track.getSettings() : {};
  let stopped = false, node = null, sink = null, silentSamples = 0, silent = false;

  const deliver = (frame, time) => {
    let peak = 0;
    for (let i = 0; i < frame.length; i++) { const a = frame[i] < 0 ? -frame[i] : frame[i]; if (a > peak) peak = a; }
    if (peak < 1e-7) {
      silentSamples += frame.length;
      if (!silent && silentSamples >= 2 * sr) { silent = true; em.emit('silence', true); }
    } else {
      silentSamples = 0;
      if (silent) { silent = false; em.emit('silence', false); }
    }
    em.emit('frame', frame, time);
  };

  if (await ensureWorklet(ctx)) {
    node = captureNode(ctx, frameSize, -1, -1);
    node.port.onmessage = (e) => { if (!stopped && e.data.type === 'frame') deliver(e.data.frame, e.data.startFrame / sr); };
  } else {
    // ScriptProcessor (old Safari). Its playbackTime is for the output; the input it hands us was captured one
    // buffer earlier. Times run off a sample counter and re-anchor only if the browser drops audio.
    const size = 1024;
    node = ctx.createScriptProcessor(size, 1, 1);
    let anchorT = null, count = 0;
    node.onaudioprocess = (e) => {
      const out = e.outputBuffer.getChannelData(0);
      out.fill(0);
      if (stopped) return;
      const inp = e.inputBuffer.getChannelData(0);
      const t = (e.playbackTime || ctx.currentTime) - size / sr;
      if (anchorT === null || Math.abs(anchorT + count / sr - t) > size / sr) { anchorT = t; count = 0; }
      for (let i = 0; i + frameSize <= inp.length; i += frameSize) {
        deliver(inp.slice(i, i + frameSize), anchorT + (count + i) / sr);
      }
      count += inp.length;
    };
  }
  sink = mutedSink(ctx);
  srcNode.connect(node);
  node.connect(sink);

  const onTrackEnded = () => { if (!stopped) { em.emit('end', 'device-lost'); source.stop({ reason: 'device-lost' }); } };
  track.addEventListener('ended', onTrackEnded);
  const onState = () => em.emit('state', ctx.state);
  if (ctx.addEventListener) ctx.addEventListener('statechange', onState);

  const source = {
    kind: 'mic',
    ctx,
    sampleRate: sr,
    frameSize,
    stream,
    deviceLabel: track.label || '',
    deviceId: settings.deviceId || deviceId || null,
    fellBackToDefault: fellBack,
    inputLatency: typeof settings.latency === 'number' && settings.latency > 0 ? settings.latency : null,
    onFrame: (cb) => em.on('frame', cb),
    onEnd: (cb) => em.on('end', cb),
    on: (type, cb) => em.on(type, cb),
    resume: () => ctx.resume(),
    get state() { return ctx.state; },
    stop({ keepContext = false, reason = 'stopped' } = {}) {
      if (stopped) return;
      stopped = true;
      track.removeEventListener('ended', onTrackEnded);
      if (ctx.removeEventListener) ctx.removeEventListener('statechange', onState);
      try { srcNode.disconnect(); } catch (e) { /* already disconnected */ }
      try { node.disconnect(); } catch (e) { /* already disconnected */ }
      try { sink.disconnect(); } catch (e) { /* already disconnected */ }
      if (node.port) node.port.postMessage({ type: 'stop' });
      stopTracks();
      if (reason !== 'device-lost') em.emit('end', reason);
      if (own && !keepContext && ctx.state !== 'closed') ctx.close().catch(() => {});
    },
  };
  return source;
}

// ---------------------------------------------------------------------------------------------------
// Audio files: WAV and AIFF are parsed here (exact samples at their own rate; Chrome cannot decode AIFF),
// anything else (MP3, M4A, OGG, FLAC) goes through decodeAudioData.

function readAscii(dv, off, n) { let s = ''; for (let i = 0; i < n; i++) s += String.fromCharCode(dv.getUint8(off + i)); return s; }

function pcmToMono(dv, off, frames, channels, bytes, kind, little) {
  const out = new Float32Array(frames);
  const step = bytes * channels, inv = 1 / channels;
  for (let f = 0; f < frames; f++) {
    let s = 0, p = off + f * step;
    for (let c = 0; c < channels; c++, p += bytes) {
      let v;
      if (kind === 'float') v = bytes === 4 ? dv.getFloat32(p, little) : dv.getFloat64(p, little);
      else if (bytes === 1) v = little ? (dv.getUint8(p) - 128) / 128 : dv.getInt8(p) / 128;   // WAV 8-bit is unsigned
      else if (bytes === 2) v = dv.getInt16(p, little) / 32768;
      else if (bytes === 3) {
        const b0 = dv.getUint8(p), b1 = dv.getUint8(p + 1), b2 = dv.getUint8(p + 2);
        let x = little ? (b0 | (b1 << 8) | (b2 << 16)) : (b2 | (b1 << 8) | (b0 << 16));
        if (x & 0x800000) x -= 0x1000000;
        v = x / 8388608;
      } else v = dv.getInt32(p, little) / 2147483648;
      s += v;
    }
    out[f] = s * inv;
  }
  return out;
}

function parseWav(ab) {
  const dv = new DataView(ab);
  if (dv.byteLength < 12 || readAscii(dv, 0, 4) !== 'RIFF' || readAscii(dv, 8, 4) !== 'WAVE') return null;
  let off = 12, fmt = null;
  while (off + 8 <= dv.byteLength) {
    const id = readAscii(dv, off, 4), size = dv.getUint32(off + 4, true), body = off + 8;
    if (id === 'fmt ') {
      let tag = dv.getUint16(body, true);
      const channels = dv.getUint16(body + 2, true), rate = dv.getUint32(body + 4, true), bits = dv.getUint16(body + 14, true);
      if (tag === 0xFFFE && size >= 26) tag = dv.getUint16(body + 24, true);
      fmt = { tag, channels, rate, bits };
    } else if (id === 'data') {
      if (!fmt) throw fail('file-decode', 'WAV data before format');
      const bytes = fmt.bits >> 3;
      if (!(fmt.tag === 1 || fmt.tag === 3) || ![1, 2, 3, 4, 8].includes(bytes) || !fmt.channels) {
        return null;   // compressed WAV (ADPCM etc.): let the browser try
      }
      const avail = Math.min(size, dv.byteLength - body);
      const frames = Math.floor(avail / (bytes * fmt.channels));
      return { data: pcmToMono(dv, body, frames, fmt.channels, bytes, fmt.tag === 3 ? 'float' : 'int', true), sampleRate: fmt.rate };
    }
    off = body + size + (size & 1);
  }
  throw fail('file-decode', 'WAV without audio data');
}

function readExtended(dv, off) {   // 80-bit IEEE extended (AIFF sample rate)
  const se = dv.getUint16(off), hi = dv.getUint32(off + 2), lo = dv.getUint32(off + 6);
  const sign = se & 0x8000 ? -1 : 1, exp = se & 0x7fff;
  if (!exp && !hi && !lo) return 0;
  return sign * (hi * Math.pow(2, exp - 16383 - 31) + lo * Math.pow(2, exp - 16383 - 63));
}

function parseAiff(ab) {
  const dv = new DataView(ab);
  if (dv.byteLength < 12 || readAscii(dv, 0, 4) !== 'FORM') return null;
  const form = readAscii(dv, 8, 4);
  if (form !== 'AIFF' && form !== 'AIFC') return null;
  let off = 12, comm = null;
  while (off + 8 <= dv.byteLength) {
    const id = readAscii(dv, off, 4), size = dv.getUint32(off + 4), body = off + 8;
    if (id === 'COMM') {
      comm = { channels: dv.getUint16(body), frames: dv.getUint32(body + 2), bits: dv.getUint16(body + 6),
               rate: readExtended(dv, body + 8), comp: form === 'AIFC' && size >= 22 ? readAscii(dv, body + 18, 4) : 'NONE' };
    } else if (id === 'SSND') {
      if (!comm) throw fail('file-decode', 'AIFF data before format');
      const dataOff = body + 8 + dv.getUint32(body);
      const comp = comm.comp;
      let kind = 'int', little = false, bytes = Math.ceil(comm.bits / 8);
      if (comp === 'sowt') little = true;
      else if (comp === 'fl32' || comp === 'FL32') { kind = 'float'; bytes = 4; }
      else if (comp === 'fl64' || comp === 'FL64') { kind = 'float'; bytes = 8; }
      else if (comp !== 'NONE' && comp !== 'twos') return null;
      const frames = Math.min(comm.frames, Math.floor((dv.byteLength - dataOff) / (bytes * comm.channels)));
      return { data: pcmToMono(dv, dataOff, frames, comm.channels, bytes, kind, little), sampleRate: Math.round(comm.rate) };
    }
    off = body + size + (size & 1);
  }
  throw fail('file-decode', 'AIFF without audio data');
}

function decodeWith(ctx, ab) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const ok = (b) => { if (!settled) { settled = true; resolve(b); } };
    const bad = (e) => { if (!settled) { settled = true; reject(e || new Error('decode failed')); } };
    try {
      const p = ctx.decodeAudioData(ab, ok, bad);   // callback form for old Safari, promise form elsewhere
      if (p && p.then) p.then(ok, bad);
    } catch (e) { bad(e); }
  });
}

function bufferToMono(buf) {
  const n = buf.length, ch = buf.numberOfChannels, out = new Float32Array(n);
  for (let c = 0; c < ch; c++) { const d = buf.getChannelData(c); for (let i = 0; i < n; i++) out[i] += d[i]; }
  if (ch > 1) for (let i = 0; i < n; i++) out[i] /= ch;
  return out;
}

function renderOffline(oc) {
  return new Promise((resolve, reject) => {
    oc.oncomplete = (e) => resolve(e.renderedBuffer);
    try { const p = oc.startRendering(); if (p && p.then) p.then(resolve, reject); } catch (e) { reject(e); }
  });
}

async function resample(data, fromRate, toRate) {
  if (fromRate === toRate) return data;
  const O = OfflineContextClass();
  if (O) {
    try {
      const len = Math.max(1, Math.round(data.length * toRate / fromRate));
      const oc = new O(1, len, toRate);
      const b = oc.createBuffer(1, data.length, fromRate);
      b.getChannelData(0).set(data);
      const s = oc.createBufferSource();
      s.buffer = b;
      s.connect(oc.destination);
      s.start(0);
      return (await renderOffline(oc)).getChannelData(0).slice();
    } catch (e) { /* rate outside what this browser's OfflineAudioContext accepts: fall through */ }
  }
  // Last resort: linear interpolation (no anti-aliasing; only reached on very old browsers).
  const len = Math.round(data.length * toRate / fromRate), out = new Float32Array(len), r = fromRate / toRate;
  for (let i = 0; i < len; i++) {
    const x = i * r, j = Math.floor(x), f = x - j;
    out[i] = (data[j] || 0) * (1 - f) + (data[j + 1] || 0) * f;
  }
  return out;
}

async function loadAudio(input, targetRate, ctx) {
  let ab = null;
  if (typeof input === 'string' || (typeof URL !== 'undefined' && input instanceof URL)) {
    let res;
    try { res = await fetch(String(input)); } catch (e) { throw fail('file-load', e.message, e); }
    if (!res.ok) throw fail('file-load', 'HTTP ' + res.status);
    ab = await res.arrayBuffer();
  } else if (input instanceof ArrayBuffer) ab = input;
  else if (ArrayBuffer.isView(input)) ab = input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength);
  else if (input && typeof input.arrayBuffer === 'function') ab = await input.arrayBuffer();   // File / Blob
  else if (input && typeof input.getChannelData === 'function') {                              // AudioBuffer
    const data = bufferToMono(input);
    return { data: targetRate ? await resample(data, input.sampleRate, targetRate) : data, sampleRate: targetRate || input.sampleRate };
  } else throw fail('file-load', 'expected a URL, File, ArrayBuffer or AudioBuffer');

  let parsed = parseWav(ab) || parseAiff(ab);
  if (!parsed) {
    let dctx = ctx;
    if (!dctx) {
      const O = OfflineContextClass();
      if (!O) throw fail('unsupported');
      dctx = new O(1, 1, targetRate || 48000);
    }
    let buf;
    try { buf = await decodeWith(dctx, ab.slice(0)); } catch (e) { throw fail('file-decode', e && e.message, e); }
    parsed = { data: bufferToMono(buf), sampleRate: buf.sampleRate };
  }
  if (!parsed.data.length) throw fail('file-decode', 'no audio in file');
  if (targetRate && parsed.sampleRate !== targetRate) {
    parsed = { data: await resample(parsed.data, parsed.sampleRate, targetRate), sampleRate: targetRate };
  }
  return parsed;
}

// realtime: false -> frames are pushed as fast as the page can take them (yielding to keep it responsive),
//                    times are synthetic: startAt (default 0) + k * frameSize / sampleRate.
// realtime: true  -> the file plays through the AudioContext (silently unless audible) and is captured by
//                    the same worklet as the mic; times are on the context clock. With an OfflineAudioContext
//                    as ctx, call ctx.startRendering() yourself after registering onFrame.
// Offline delivery starts when the first onFrame callback is registered (or start() is called), so no
// frames are missed between the await and the registration. Frame k always holds file samples
// [k * frameSize, (k + 1) * frameSize), the last frame zero-padded; time - startTime = k * frameSize / sampleRate.
export async function startFile(input, { realtime = true, ctx = null, audible = false, frameSize = 512, startAt = null,
                                         sampleRate = null } = {}) {
  if (!(frameSize > 0 && frameSize === Math.floor(frameSize))) throw new RangeError('frameSize must be a positive integer');
  const own = realtime && !ctx;
  if (own) ctx = createContext();
  const targetRate = ctx ? ctx.sampleRate : sampleRate;
  let audio;
  try { audio = await loadAudio(input, targetRate, ctx); } catch (e) {
    if (own) ctx.close().catch(() => {});
    throw e instanceof AudioInputError ? e : fail('file-decode', e && e.message, e);
  }
  const { data } = audio, sr = audio.sampleRate;
  const nFrames = Math.ceil(data.length / frameSize);
  const em = makeEmitter();
  let stopped = false, finished = false, resolveDone;
  const done = new Promise((r) => { resolveDone = r; });
  const frameAt = (k) => {
    const a = k * frameSize;
    if (a + frameSize <= data.length) return data.slice(a, a + frameSize);
    const f = new Float32Array(frameSize);
    f.set(data.subarray(a));
    return f;
  };
  const finish = (reason) => {
    if (finished) return;
    finished = true;
    em.emit('end', reason);
    resolveDone(reason);
  };

  const source = {
    kind: 'file',
    ctx,
    sampleRate: sr,
    frameSize,
    inputLatency: 0,
    realtime,
    data,
    duration: data.length / sr,
    startTime: 0,
    done,
    onFrame: null,
    onEnd: (cb) => em.on('end', cb),
    on: (type, cb) => (type === 'frame' ? source.onFrame(cb) : em.on(type, cb)),
    resume: () => (ctx && ctx.resume ? ctx.resume() : Promise.resolve()),
    start: () => {},
    stop: () => {},
  };

  if (!realtime) {
    source.startTime = startAt != null ? startAt : 0;
    let k = 0, scheduled = false;
    const pump = async () => {
      await yieldNow();
      while (!stopped && k < nFrames) {
        const t0 = Date.now();
        while (!stopped && k < nFrames && Date.now() - t0 < 15) {
          em.emit('frame', frameAt(k), source.startTime + k * frameSize / sr);
          k++;
        }
        if (k < nFrames) await yieldNow();
      }
      if (!stopped) finish('ended');
    };
    source.start = () => { if (!scheduled) { scheduled = true; pump(); } };
    source.onFrame = (cb) => { const off = em.on('frame', cb); source.start(); return off; };
    source.stop = () => { if (!stopped) { stopped = true; finish('stopped'); } };
    return source;
  }

  // realtime through the context
  const offlineCtx = isOfflineContext(ctx);
  if (!offlineCtx && ctx.state !== 'running') {
    await Promise.race([ctx.resume(), sleep(1500)]);
    if (ctx.state !== 'running') { if (own) ctx.close().catch(() => {}); throw fail('needs-gesture'); }
  }
  const buffer = ctx.createBuffer(1, data.length, sr);
  buffer.getChannelData(0).set(data);
  const hasWorklet = await ensureWorklet(ctx);
  let nodes = [];
  const disconnectAll = () => { for (const n of nodes) { try { n.disconnect(); } catch (e) { /* not connected */ } } nodes = []; };
  let timer = null;

  const schedule = (lead) => {
    const startFrame = startAt != null ? Math.round(startAt * sr)
      : offlineCtx ? Math.ceil(ctx.currentTime * sr / 128) * 128
      : Math.ceil((ctx.currentTime + lead) * sr / 128) * 128;
    source.startTime = startFrame / sr;
    const bs = ctx.createBufferSource();
    bs.buffer = buffer;
    if (audible) bs.connect(ctx.destination);
    if (hasWorklet) {
      const node = captureNode(ctx, frameSize, startFrame, startFrame + nFrames * frameSize);
      const sink = mutedSink(ctx);
      bs.connect(node);
      node.connect(sink);
      nodes = [bs, node, sink];
      let late = false;
      node.port.onmessage = (e) => {
        const m = e.data;
        if (stopped || late) return;
        if (m.type === 'late') {
          // the page was too busy and playback began after the planned frame: start over with more lead
          late = true;
          node.port.postMessage({ type: 'stop' });
          try { bs.stop(); } catch (err) { /* not started */ }
          disconnectAll();
          if (startAt == null && lead < 1) schedule(lead * 2.5);
          else finish('error');
        } else if (m.type === 'frame') em.emit('frame', m.frame, m.startFrame / sr);
        else if (m.type === 'end') { disconnectAll(); finish('ended'); }
      };
    } else {
      // No AudioWorklet: deliver the decoded samples as the context clock passes each frame's end.
      nodes = [bs];
      let k = 0;
      const tick = () => {
        if (stopped) return;
        const now = ctx.currentTime;
        while (k < nFrames && now >= source.startTime + (k + 1) * frameSize / sr) {
          em.emit('frame', frameAt(k), source.startTime + k * frameSize / sr);
          k++;
        }
        if (k >= nFrames) { disconnectAll(); finish('ended'); return; }
        timer = setTimeout(tick, 10);
      };
      timer = setTimeout(tick, 10);
    }
    bs.start(source.startTime);
  };

  source.onFrame = (cb) => em.on('frame', cb);
  source.stop = ({ keepContext = false } = {}) => {
    if (stopped) return;
    stopped = true;
    if (timer) clearTimeout(timer);
    for (const n of nodes) {
      if (n.port) n.port.postMessage({ type: 'stop' });
      if (n.stop) { try { n.stop(); } catch (e) { /* not started */ } }
    }
    disconnectAll();
    finish('stopped');
    if (own && !keepContext && ctx.state !== 'closed') ctx.close().catch(() => {});
  };
  schedule(0.12);
  return source;
}
