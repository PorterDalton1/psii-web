/* PSII Web: the sound card's side of the sound queue (an AudioWorklet).
 * app.js posts each emulated frame's samples (interleaved stereo Float32, already at this
 * device's rate); this plays them, after building up a small cushion first (and again
 * after running dry), and reports how much is queued so app.js can keep it on target. */
class PsiiAudio extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = [];
    this.offset = 0;
    this.queued = 0;       // frames
    this.target = 3000;
    this.primed = false;
    this.underruns = 0;
    this.calls = 0;
    this.port.onmessage = e => {
      const d = e.data;
      if (d.reset) { this.queue = []; this.offset = 0; this.queued = 0; this.primed = false; }
      if (d.target) this.target = d.target;
      if (d.samples) { this.queue.push(d.samples); this.queued += d.samples.length / 2; }
    };
  }

  process(inputs, outputs) {
    const out = outputs[0];
    const L = out[0], R = out[1] || out[0], len = L.length;
    if (!this.primed && this.queued >= this.target) this.primed = true;
    let i = 0;
    if (this.primed) {
      while (i < len && this.queue.length) {
        const q = this.queue[0];
        while (i < len && this.offset < q.length) {
          L[i] = q[this.offset];
          R[i] = q[this.offset + 1];
          this.offset += 2;
          i++;
          this.queued--;
        }
        if (this.offset >= q.length) { this.queue.shift(); this.offset = 0; }
      }
      if (i < len) { this.primed = false; this.underruns++; }
    }
    for (; i < len; i++) { L[i] = 0; R[i] = 0; }
    if (++this.calls % 8 === 0) this.port.postMessage({ queued: this.queued, underruns: this.underruns });
    return true;
  }
}
registerProcessor('psii-audio', PsiiAudio);
