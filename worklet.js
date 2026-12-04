// Forwards microphone samples (mono) to the main thread in blocks, stamped with their
// position on the AudioContext clock, so the page can detect the pop and keep the
// spoken comments for transcription.
class TapProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.size = 2048;
    this.buf = new Float32Array(this.size);
    this.n = 0;
    this.startFrame = 0;
  }
  process(inputs) {
    const input = inputs[0];
    if (input && input[0]) {
      const ch0 = input[0];
      const ch1 = input[1];
      for (let i = 0; i < ch0.length; i++) {
        if (this.n === 0) this.startFrame = currentFrame + i;
        this.buf[this.n++] = ch1 ? (ch0[i] + ch1[i]) * 0.5 : ch0[i];
        if (this.n === this.size) {
          this.port.postMessage({ frame: this.startFrame, samples: this.buf }, [this.buf.buffer]);
          this.buf = new Float32Array(this.size);
          this.n = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor('tap', TapProcessor);
