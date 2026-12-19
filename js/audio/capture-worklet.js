// AudioWorklet that slices its (mono) input into fixed-size frames and posts each one to the main thread
// with the context frame index of its first sample, so frame times are exact on the AudioContext clock.
//
// processorOptions:
//   frameSize   samples per posted frame (512 or 1024)
//   startFrame  context frame where framing starts (-1: the first block it sees). File playback passes the
//               frame its buffer starts on, so frame k holds exactly samples k*frameSize.. of the file.
//   endFrame    context frame where it stops and posts {type:'end'} (-1: never; the mic runs until 'stop').

class CaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = (options && options.processorOptions) || {};
    this.frameSize = o.frameSize > 0 ? o.frameSize : 512;
    this.startFrame = Number.isFinite(o.startFrame) ? o.startFrame : -1;
    this.endFrame = Number.isFinite(o.endFrame) ? o.endFrame : -1;
    this.buf = new Float32Array(this.frameSize);
    this.fill = 0;
    this.bufStart = 0;
    this.started = false;
    this.done = false;
    this.reportedLate = false;
    this.port.onmessage = (e) => { if (e.data && e.data.type === 'stop') this.done = true; };
  }

  flush() {
    this.port.postMessage({ type: 'frame', frame: this.buf, startFrame: this.bufStart }, [this.buf.buffer]);
    this.buf = new Float32Array(this.frameSize);
    this.fill = 0;
  }

  process(inputs) {
    if (this.done) return false;
    const input = inputs[0];
    const ch0 = input && input.length ? input[0] : null;   // no channels = nothing connected/playing: silence
    const n = ch0 ? ch0.length : 128;
    const blockStart = currentFrame;

    if (!this.started) {
      if (this.startFrame < 0) this.startFrame = blockStart;
      if (blockStart + n <= this.startFrame) return true;
      if (blockStart > this.startFrame && !this.reportedLate) {
        // we were scheduled to start in the past: the caller's alignment is gone, tell it
        this.reportedLate = true;
        this.port.postMessage({ type: 'late', startFrame: this.startFrame, firstFrame: blockStart });
      }
      this.started = true;
      this.bufStart = Math.max(this.startFrame, blockStart);
      this.fill = 0;
    }

    for (let i = 0; i < n; i++) {
      const f = blockStart + i;
      if (f < this.bufStart) continue;                        // before the start inside the first block
      if (this.endFrame >= 0 && f >= this.endFrame) break;
      this.buf[this.fill++] = ch0 ? ch0[i] : 0;
      if (this.fill === this.frameSize) {
        const next = this.bufStart + this.frameSize;
        this.flush();
        this.bufStart = next;
      }
    }

    if (this.endFrame >= 0 && blockStart + n >= this.endFrame) {
      if (this.fill > 0) { for (let i = this.fill; i < this.frameSize; i++) this.buf[i] = 0; this.flush(); }
      this.port.postMessage({ type: 'end' });
      this.done = true;
      return false;
    }
    return true;
  }
}

registerProcessor('practice-capture', CaptureProcessor);
