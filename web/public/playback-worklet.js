// Playback with a jitter buffer: waits until `prebuffer` samples are queued before starting,
// so uneven network arrival does not cause crackle. 'flush' starts playback of a short tail;
// 'clear' drops everything (barge-in / interrupt).
class PlaybackProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.queue = [];
    this.queued = 0;
    this.offset = 0;
    this.playing = false;
    this.prebuffer = (options.processorOptions && options.processorOptions.prebuffer) || 2880;
    this.port.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'push') {
        this.queue.push(m.samples);
        this.queued += m.samples.length;
        if (!this.playing && this.queued >= this.prebuffer) this.playing = true;
      } else if (m.type === 'flush') {
        if (this.queued > 0) this.playing = true;
      } else if (m.type === 'clear') {
        this.queue = [];
        this.queued = 0;
        this.offset = 0;
        this.playing = false;
      }
    };
  }
  process(_inputs, outputs) {
    const out = outputs[0][0];
    let i = 0;
    if (this.playing) {
      while (i < out.length && this.queue.length) {
        const head = this.queue[0];
        const n = Math.min(out.length - i, head.length - this.offset);
        out.set(head.subarray(this.offset, this.offset + n), i);
        i += n;
        this.offset += n;
        this.queued -= n;
        if (this.offset >= head.length) {
          this.queue.shift();
          this.offset = 0;
        }
      }
      if (!this.queue.length) this.playing = false; // underrun/end: re-buffer next time
    }
    for (; i < out.length; i++) out[i] = 0;
    return true;
  }
}
registerProcessor('playback-processor', PlaybackProcessor);
