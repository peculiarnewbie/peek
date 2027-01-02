class PeekAudioProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.N = 24000;
    this.l = new Float32Array(this.N);
    this.r = new Float32Array(this.N);
    this.h = 0;
    this.t = 0;
    this.play = false;
    this.port.onmessage = ({ data }) => {
      const L = data.l, R = data.r, n = L.length;
      for (let i = 0; i < n; i++) {
        this.l[this.t % this.N] = L[i];
        this.r[this.t % this.N] = R[i];
        this.t++;
      }
      if (this.t - this.h > 7680) this.h = this.t - 2880;
      if (!this.play && this.t - this.h >= 1920) this.play = true;
    };
  }
  process(_, out) {
    const L = out[0][0], R = out[0][1], n = L.length;
    if (!this.play || this.t - this.h < n) {
      L.fill(0);
      R.fill(0);
      if (this.t - this.h < n) this.play = false;
      return true;
    }
    for (let i = 0; i < n; i++) {
      const idx = this.h % this.N;
      L[i] = this.l[idx];
      R[i] = this.r[idx];
      this.h++;
    }
    return true;
  }
}
registerProcessor('peek-audio', PeekAudioProcessor);
