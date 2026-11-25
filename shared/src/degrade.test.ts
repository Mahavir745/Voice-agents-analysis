import { describe, expect, it } from 'vitest';
import { float32ToInt16, int16ToFloat32 } from './audio';
import { addNoise, lowQualityMic, toneAmplitude } from './degrade';

const RATE = 16000;
const sine = (freq: number, amp = 0.3, sec = 1) => {
  const f = new Float32Array(RATE * sec);
  for (let i = 0; i < f.length; i++) f[i] = amp * Math.sin((2 * Math.PI * freq * i) / RATE);
  return float32ToInt16(f);
};
const rms = (p: Int16Array) => {
  const f = int16ToFloat32(p);
  return Math.sqrt(f.reduce((a, v) => a + v * v, 0) / f.length);
};

describe('degradation helpers', () => {
  it('addNoise hits the requested SNR (within 1 dB) and is reproducible', () => {
    const clean = sine(500);
    const noisy = addNoise(clean, 10);
    const a = int16ToFloat32(clean);
    const b = int16ToFloat32(noisy);
    const resid = new Float32Array(a.length);
    for (let i = 0; i < a.length; i++) resid[i] = b[i]! - a[i]!;
    const snr =
      20 * Math.log10(rms(clean) / Math.sqrt(resid.reduce((s, v) => s + v * v, 0) / resid.length));
    expect(Math.abs(snr - 10)).toBeLessThan(1);
    expect(Array.from(addNoise(clean, 10))).toEqual(Array.from(noisy));
  });

  it('lowQualityMic keeps speech-band energy and removes out-of-band energy', () => {
    const inBand = int16ToFloat32(lowQualityMic(sine(1000), RATE));
    const low = int16ToFloat32(lowQualityMic(sine(60), RATE));
    const high = int16ToFloat32(lowQualityMic(sine(6500), RATE));
    const mid = (x: Float32Array) => x.subarray(4000, 12000);
    expect(toneAmplitude(mid(inBand), 1000, RATE)).toBeGreaterThan(0.2);
    expect(toneAmplitude(mid(low), 60, RATE)).toBeLessThan(0.05);
    expect(toneAmplitude(mid(high), 6500, RATE)).toBeLessThan(0.05);
  });

  it('silence stays silent', () => {
    expect(rms(addNoise(new Int16Array(1000), 10))).toBe(0);
  });
});
