/* XMAS 2026 for the web: the "sound card".  The program mixes 22050 Hz stereo into a ring in its
   shared memory, as it filled the Sound Blaster's DMA ring; this plays it out at whatever rate the
   device runs, and moves the play position on whether or not there was anything to play -- the
   card's clock never stops, and the program sees a gap and mixes further ahead, as under DOS. */
class XmasCard extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ready = false;
    this.port.onmessage = (e) => {
      const m = e.data;
      this.i32 = new Int32Array(m.memory.buffer);
      this.ring = new Int16Array(m.memory.buffer, m.ring, m.frames * 2);
      this.frames = m.frames;
      this.wIdx = m.wIdx; this.rIdx = m.rIdx;
      this.step = m.rate / sampleRate;
      this.frac = 0;
      this.ready = true;
    };
  }
  process(inputs, outputs) {
    const out = outputs[0], L = out[0], R = out[1] || out[0];
    if (!this.ready) return true;
    const w = Atomics.load(this.i32, this.wIdx) >>> 0;
    let r = Atomics.load(this.i32, this.rIdx) >>> 0;
    const ring = this.ring, F = this.frames;
    let frac = this.frac;
    for (let i = 0; i < L.length; i++) {
      const avail = (w - r) | 0;
      if (avail >= 2) {
        const a = (r % F) * 2, b = ((r + 1) % F) * 2;
        L[i] = (ring[a] + (ring[b] - ring[a]) * frac) / 32768;
        R[i] = (ring[a + 1] + (ring[b + 1] - ring[a + 1]) * frac) / 32768;
      } else { L[i] = 0; R[i] = 0; }
      frac += this.step;
      while (frac >= 1) { frac -= 1; r = (r + 1) >>> 0; }
    }
    this.frac = frac;
    Atomics.store(this.i32, this.rIdx, r | 0);
    return true;
  }
}
registerProcessor("xmas-card", XmasCard);
