/** Canonical rates: everything the browser sends is 16 kHz, everything a provider emits is 24 kHz. */
export const INPUT_RATE = 16000;
export const OUTPUT_RATE = 24000;

export function int16ToFloat32(input: Int16Array): Float32Array {
  const out = new Float32Array(input.length);
  for (let i = 0; i < input.length; i++) out[i] = input[i]! / 32768;
  return out;
}

export function float32ToInt16(input: Float32Array): Int16Array {
  const out = new Int16Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const s = Math.max(-1, Math.min(1, input[i]!));
    out[i] = Math.min(32767, Math.round(s * 32768)); // inverse of int16ToFloat32, clamped
  }
  return out;
}

/**
 * Streaming windowed-sinc (Hann) resampler. Keeps state between process() calls so chunked
 * audio is resampled seamlessly. Gain is normalised per output sample (DC gain = 1).
 * When downsampling the cutoff is lowered to the output Nyquist to avoid aliasing.
 */
export class StreamResampler {
  private readonly step: number; // input samples advanced per output sample
  private readonly cutoff: number; // fraction of input Nyquist kept (<= 1)
  private readonly half: number; // kernel half-width in input samples
  private buf: Float32Array;
  private pos: number; // fractional position of next output sample inside buf

  constructor(
    readonly fromRate: number,
    readonly toRate: number,
    zeroCrossings = 12,
  ) {
    this.step = fromRate / toRate;
    this.cutoff = Math.min(1, toRate / fromRate);
    this.half = Math.ceil(zeroCrossings / this.cutoff);
    this.buf = new Float32Array(this.half); // zero history so the stream start is clean
    this.pos = this.half;
  }

  reset(): void {
    this.buf = new Float32Array(this.half);
    this.pos = this.half;
  }

  process(input: Float32Array): Float32Array {
    if (this.fromRate === this.toRate) return input.slice();
    const merged = new Float32Array(this.buf.length + input.length);
    merged.set(this.buf);
    merged.set(input, this.buf.length);
    this.buf = merged;

    const out: number[] = [];
    const { half, cutoff } = this;
    while (Math.floor(this.pos) + half < this.buf.length) {
      const center = this.pos;
      const lo = Math.floor(center) - half + 1;
      const hi = Math.floor(center) + half;
      let acc = 0;
      let norm = 0;
      for (let i = lo; i <= hi; i++) {
        const x = i - center;
        const w = 0.5 * (1 + Math.cos((Math.PI * x) / half));
        const a = Math.PI * cutoff * x;
        const k = (x === 0 ? 1 : Math.sin(a) / a) * cutoff * w;
        norm += k;
        acc += k * this.buf[i]!;
      }
      out.push(acc / norm);
      this.pos += this.step;
    }
    const drop = Math.max(0, Math.floor(this.pos) - half);
    if (drop > 0) {
      this.buf = this.buf.slice(drop);
      this.pos -= drop;
    }
    return Float32Array.from(out);
  }
}

/** One-shot resample of a whole buffer (flushes the filter tail with zeros). */
export function resampleOnce(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate) return input.slice();
  const r = new StreamResampler(fromRate, toRate);
  const tail = new Float32Array(Math.ceil(24 / Math.min(1, toRate / fromRate)));
  const merged = new Float32Array(input.length + tail.length);
  merged.set(input);
  const out = r.process(merged);
  return out.slice(0, Math.round((input.length * toRate) / fromRate));
}

export function resampleInt16(input: Int16Array, fromRate: number, toRate: number): Int16Array {
  return float32ToInt16(resampleOnce(int16ToFloat32(input), fromRate, toRate));
}

export function rms(frame: Int16Array): number {
  if (frame.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < frame.length; i++) {
    const v = frame[i]! / 32768;
    sum += v * v;
  }
  return Math.sqrt(sum / frame.length);
}

export function durationMs(samples: number, rate: number): number {
  return (samples / rate) * 1000;
}
