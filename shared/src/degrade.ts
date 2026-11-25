import { float32ToInt16, int16ToFloat32, resampleOnce } from './audio';

/** Deterministic PRNG so generated test audio is reproducible. */
function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function rmsOf(x: Float32Array, from = 0, to = x.length): number {
  let sum = 0;
  for (let i = from; i < to; i++) sum += x[i]! * x[i]!;
  return Math.sqrt(sum / Math.max(1, to - from));
}

/** Pink-ish noise (white noise through a one-pole low-pass), unit-ish RMS before scaling. */
function noise(n: number, seed: number): Float32Array {
  const r = rng(seed);
  const out = new Float32Array(n);
  let lp = 0;
  for (let i = 0; i < n; i++) {
    lp = 0.85 * lp + 0.15 * (r() * 2 - 1);
    out[i] = lp + 0.3 * (r() * 2 - 1);
  }
  return out;
}

/** Mix noise into speech at the requested signal-to-noise ratio (dB), measured over the whole clip. */
export function addNoise(pcm: Int16Array, snrDb: number, seed = 7): Int16Array {
  const x = int16ToFloat32(pcm);
  const nz = noise(x.length, seed);
  const sigRms = rmsOf(x);
  const nzRms = rmsOf(nz);
  if (sigRms === 0 || nzRms === 0) return pcm.slice();
  const gain = sigRms / 10 ** (snrDb / 20) / nzRms;
  for (let i = 0; i < x.length; i++) x[i] = x[i]! + nz[i]! * gain;
  return float32ToInt16(x);
}

/** Second-order Butterworth-style biquad (RBJ cookbook). */
function biquad(x: Float32Array, type: 'lp' | 'hp', fc: number, rate: number): Float32Array {
  const w0 = (2 * Math.PI * fc) / rate;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * Math.SQRT1_2);
  const [b0, b1, b2] =
    type === 'lp'
      ? [(1 - cos) / 2, 1 - cos, (1 - cos) / 2]
      : [(1 + cos) / 2, -(1 + cos), (1 + cos) / 2];
  const a0 = 1 + alpha;
  const a1 = -2 * cos;
  const a2 = 1 - alpha;
  const out = new Float32Array(x.length);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const y = (b0 * x[i]! + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
    x2 = x1;
    x1 = x[i]!;
    y2 = y1;
    y1 = y;
    out[i] = y;
  }
  return out;
}

/**
 * Cheap-microphone / phone-line effect: 300-3400 Hz band limit (two cascaded 2nd-order sections
 * per edge), 8 kHz round trip, and light clipping. Keeps the sample rate unchanged.
 */
export function lowQualityMic(pcm: Int16Array, rate: number): Int16Array {
  let x = int16ToFloat32(pcm);
  x = biquad(biquad(x, 'hp', 300, rate), 'hp', 300, rate);
  x = biquad(biquad(x, 'lp', 3400, rate), 'lp', 3400, rate);
  const narrow = resampleOnce(resampleOnce(x, rate, 8000), 8000, rate);
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < out.length; i++) {
    const v = (narrow[i] ?? 0) * 1.6; // push into soft clipping like a hot cheap mic
    out[i] = Math.tanh(v);
  }
  return float32ToInt16(out);
}

/** Energy of a band via single-bin DFT sweep (used by tests and sanity checks). */
export function toneAmplitude(x: Float32Array, freq: number, rate: number): number {
  let re = 0;
  let im = 0;
  for (let i = 0; i < x.length; i++) {
    re += x[i]! * Math.cos((2 * Math.PI * freq * i) / rate);
    im -= x[i]! * Math.sin((2 * Math.PI * freq * i) / rate);
  }
  return (2 * Math.sqrt(re * re + im * im)) / x.length;
}
