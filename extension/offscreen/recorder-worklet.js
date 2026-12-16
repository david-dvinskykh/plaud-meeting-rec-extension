// Collects mono PCM frames and hands them to the main thread in ~85 ms batches.
class PcmCollector extends AudioWorkletProcessor {
  constructor() {
    super();
    this.size = 4096;
    this.buf = new Float32Array(this.size);
    this.pos = 0;
    this.peak = 0;
  }

  process(inputs) {
    const input = inputs[0];
    const ch = input && input[0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        const v = ch[i];
        this.buf[this.pos++] = v;
        const a = v < 0 ? -v : v;
        if (a > this.peak) this.peak = a;
        if (this.pos === this.size) {
          this.port.postMessage({ pcm: this.buf, peak: this.peak }, [this.buf.buffer]);
          this.buf = new Float32Array(this.size);
          this.pos = 0;
          this.peak = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor('pcm-collector', PcmCollector);
