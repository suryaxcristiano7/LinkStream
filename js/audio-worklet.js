// LinkStream PCM ring-buffer AudioWorklet. Clean-room, no third-party code.
//
// Purpose: a low-latency sink for WASM-decoded PCM (AC3/EAC3/DTS/TrueHD via
// Mediabunny custom decoders) if AudioSampleSink -> AudioBufferSourceNode
// scheduling ever proves insufficient (e.g. tiny/irregular decoded frames
// causing gaps). The current player schedules AudioBuffers directly and does
// NOT load this worklet; it is provided ready to wire:
//   await ctx.audioWorklet.addModule(new URL('./audio-worklet.js', import.meta.url));
//   const node = new AudioWorkletNode(ctx, 'linkstream-pcm', {
//     numberOfOutputs: 1, outputChannelCount: [channels],
//   });
//   node.channelCount = channels; node.channelCountMode = 'explicit';
//   node.port.postMessage({ type: 'push', channels: [Float32Array, ...] });
// Downmix: the destination / channelInterpretation ('speakers' default)
// handles 5.1 -> stereo downmix; set node.channelCountMode='explicit' so the
// worklet output keeps its channel count until the destination mixes it.
//
// Messages in : {type:'push', channels:Float32Array[]}  (planar, transferable)
//               {type:'flush'}                          (drop buffered PCM)
//               {type:'setRate', rate}                  (resample step)
// Messages out: {type:'underrun', bufferedFrames}       (throttled)
//               {type:'level', bufferedFrames}          (on 'query' / periodically)
//
// Guarded so importing this file outside a worklet scope (Node syntax
// checks) does not throw.

if (typeof AudioWorkletProcessor !== 'undefined' && typeof registerProcessor === 'function') {
  const CAPACITY = 48000 * 4; // 4 s at 48 kHz per channel, fixed ring

  class LinkStreamPcmProcessor extends AudioWorkletProcessor {
    constructor(options) {
      super();
      this.channels = Math.max(1, options?.outputChannelCount?.[0] ?? 2);
      this.ring = Array.from({ length: this.channels }, () => new Float32Array(CAPACITY));
      this.readPos = 0;   // fractional, for rate resampling
      this.writePos = 0;  // integer frame index
      this.buffered = 0;  // frames available
      this.rate = 1;
      this.underrunNotifiedAt = 0;
      this.port.onmessage = (e) => this._onMessage(e.data);
    }

    _onMessage(msg) {
      if (!msg) return;
      if (msg.type === 'flush') {
        this.readPos = 0; this.writePos = 0; this.buffered = 0;
      } else if (msg.type === 'setRate') {
        this.rate = Math.min(4, Math.max(0.25, Number(msg.rate) || 1));
      } else if (msg.type === 'query') {
        this.port.postMessage({ type: 'level', bufferedFrames: this.buffered });
      } else if (msg.type === 'push' && Array.isArray(msg.channels)) {
        const frames = Math.min(...msg.channels.map((c) => c?.length ?? 0));
        if (!frames) return;
        // Grow channel set if the stream turns out wider than configured.
        while (this.ring.length < msg.channels.length) this.ring.push(new Float32Array(CAPACITY));
        for (let i = 0; i < frames; i++) {
          const idx = (this.writePos + i) % CAPACITY;
          for (let ch = 0; ch < msg.channels.length; ch++) this.ring[ch][idx] = msg.channels[ch][i];
        }
        this.writePos = (this.writePos + frames) % CAPACITY;
        this.buffered = Math.min(CAPACITY, this.buffered + frames);
        if (this.buffered >= CAPACITY) this.readPos = this.writePos; // drop oldest
      }
    }

    process(_inputs, outputs) {
      const out = outputs[0];
      if (!out?.length) return true;
      const frames = out[0].length;
      if (this.buffered <= 0) {
        for (const ch of out) ch.fill(0);
        const now = currentTime; // worklet global, seconds
        if (now - this.underrunNotifiedAt > 0.5) {
          this.underrunNotifiedAt = now;
          this.port.postMessage({ type: 'underrun', bufferedFrames: 0 });
        }
        return true;
      }
      for (let i = 0; i < frames; i++) {
        const idx = Math.floor(this.readPos) % CAPACITY;
        const frac = this.readPos - Math.floor(this.readPos);
        const next = (idx + 1) % CAPACITY;
        for (let ch = 0; ch < out.length; ch++) {
          const src = this.ring[Math.min(ch, this.ring.length - 1)];
          out[ch][i] = src[idx] * (1 - frac) + src[next] * frac; // linear interp
        }
        this.readPos += this.rate;
        if (this.readPos >= CAPACITY) this.readPos -= CAPACITY;
        this.buffered -= this.rate;
        if (this.buffered <= 0) { this.buffered = 0; break; }
      }
      return true;
    }
  }

  registerProcessor('linkstream-pcm', LinkStreamPcmProcessor);
}
