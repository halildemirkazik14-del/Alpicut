// Transfer PCM in batches and order boundary acknowledgements after the last samples.
class AlpicutMic extends AudioWorkletProcessor {
  constructor() {
    super();
    this.batch = new Float32Array(4096);
    this.used = 0;
    this.active = false;
    this.port.onmessage = ({ data }) => {
      if (data === 'begin') this.active = true;
      if (data === 'mark' || data === 'stop') {
        this.flush();
        if (data === 'stop') this.active = false;
        this.port.postMessage({ type: data });
      }
    };
  }

  flush() {
    if (!this.used) return;
    const samples = this.used === this.batch.length ? this.batch : this.batch.slice(0, this.used);
    this.port.postMessage({ type: 'pcm', samples }, [samples.buffer]);
    this.batch = new Float32Array(4096);
    this.used = 0;
  }

  process(inputs) {
    const input = inputs[0]?.[0];
    if (!this.active || !input) return true;
    for (let i = 0; i < input.length;) {
      const n = Math.min(input.length - i, this.batch.length - this.used);
      this.batch.set(input.subarray(i, i + n), this.used);
      i += n;
      this.used += n;
      if (this.used === this.batch.length) this.flush();
    }
    return true;
  }
}

registerProcessor('alpicut-cap', AlpicutMic);
