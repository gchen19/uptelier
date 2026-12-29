// Hands the microphone's samples to public/speech.js, a few times a second.
class Take extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(4096); this.n = 0; }
  process(inputs) {
    const x = inputs[0] && inputs[0][0];
    if (x) {
      if (this.n + x.length > this.buf.length) { this.port.postMessage(this.buf.slice(0, this.n)); this.n = 0; }
      this.buf.set(x, this.n);
      this.n += x.length;
    }
    return true;
  }
}
registerProcessor('hearthbay-take', Take);
