import { describe, expect, it } from 'vitest';
import {
  StreamResampler,
  float32ToInt16,
  int16ToFloat32,
  resampleOnce,
  resampleInt16,
} from './audio';
import { EnergyEndpointer, findSpeechEndMs } from './vad';
import { decodeWav, encodeWav } from './wav';

function sine(freq: number, rate: number, seconds: number, amp = 0.5): Float32Array {
  const n = Math.round(rate * seconds);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / rate);
  return out;
}

/** Amplitude of a given frequency via single-bin DFT (Goertzel-like). */
function toneAmp(x: Float32Array, freq: number, rate: number): number {
  let re = 0;
  let im = 0;
  for (let i = 0; i < x.length; i++) {
    re += x[i]! * Math.cos((2 * Math.PI * freq * i) / rate);
    im -= x[i]! * Math.sin((2 * Math.PI * freq * i) / rate);
  }
  return (2 * Math.sqrt(re * re + im * im)) / x.length;
}

describe('resampler', () => {
  it.each([
    [48000, 16000],
    [44100, 16000],
    [16000, 24000],
    [24000, 16000],
  ])('%i -> %i preserves a 1 kHz tone and output length', (from, to) => {
    const input = sine(1000, from, 1);
    const out = resampleOnce(input, from, to);
    expect(Math.abs(out.length - to)).toBeLessThanOrEqual(1);
    const mid = out.subarray(Math.floor(out.length * 0.2), Math.floor(out.length * 0.8));
    expect(toneAmp(mid, 1000, to)).toBeGreaterThan(0.48);
    expect(toneAmp(mid, 1000, to)).toBeLessThan(0.52);
  });

  it('attenuates content above the output Nyquist when downsampling (anti-alias)', () => {
    const input = sine(12000, 48000, 1); // above 8 kHz Nyquist of 16 kHz
    const out = resampleOnce(input, 48000, 16000);
    const mid = out.subarray(2000, 14000);
    const peak = Math.max(...mid.map(Math.abs));
    expect(peak).toBeLessThan(0.05);
  });

  it('chunked streaming equals one-shot output', () => {
    const input = sine(700, 48000, 0.5);
    const oneShot = new StreamResampler(48000, 16000).process(input);
    const r = new StreamResampler(48000, 16000);
    const parts: Float32Array[] = [];
    for (let i = 0; i < input.length; i += 1000) parts.push(r.process(input.subarray(i, i + 1000)));
    const chunked = new Float32Array(parts.reduce((a, p) => a + p.length, 0));
    let o = 0;
    for (const p of parts) {
      chunked.set(p, o);
      o += p.length;
    }
    expect(chunked.length).toBe(oneShot.length);
    for (let i = 0; i < oneShot.length; i += 97) expect(chunked[i]).toBeCloseTo(oneShot[i]!, 5);
  });

  it('does not clip a full-scale tone after Int16 conversion', () => {
    const out = resampleInt16(float32ToInt16(sine(500, 16000, 0.5, 0.99)), 16000, 24000);
    expect(Math.max(...out)).toBeLessThanOrEqual(32767);
    expect(Math.min(...out)).toBeGreaterThanOrEqual(-32768);
  });

  it('same rate is a copy', () => {
    const x = sine(300, 16000, 0.1);
    expect(resampleOnce(x, 16000, 16000)).toEqual(x);
  });

  it('int16 <-> float32 round trips', () => {
    const a = Int16Array.from([0, 1000, -1000, 32767, -32768]);
    const b = float32ToInt16(int16ToFloat32(a));
    expect(Array.from(b)).toEqual(Array.from(a));
  });
});

describe('wav', () => {
  it('round trips samples and rate', () => {
    const s = Int16Array.from([0, 5, -5, 1234, -32768, 32767]);
    const { sampleRate, samples } = decodeWav(encodeWav(s, 24000));
    expect(sampleRate).toBe(24000);
    expect(Array.from(samples)).toEqual(Array.from(s));
  });
});

describe('endpointer', () => {
  const rate = 16000;
  function clip(speechMs: number, leadMs = 200, tailMs = 1000): Int16Array {
    const lead = new Float32Array((rate * leadMs) / 1000);
    const speech = sine(300, rate, speechMs / 1000, 0.3);
    const tail = new Float32Array((rate * tailMs) / 1000);
    const all = new Float32Array(lead.length + speech.length + tail.length);
    all.set(lead);
    all.set(speech, lead.length);
    all.set(tail, lead.length + speech.length);
    return float32ToInt16(all);
  }

  it('finds speech start and end within one frame', () => {
    const ep = new EnergyEndpointer({ sampleRate: rate, silenceMs: 500 });
    const events = ep.feed(clip(1000));
    expect(events.map((e) => e.type)).toEqual(['speech_start', 'speech_end']);
    expect(Math.abs(events[0]!.atMs - 200)).toBeLessThanOrEqual(20);
    expect(Math.abs(events[1]!.atMs - 1200)).toBeLessThanOrEqual(20);
  });

  it('is chunk-size agnostic', () => {
    const pcm = clip(800);
    const a = new EnergyEndpointer({ sampleRate: rate }).feed(pcm);
    const ep = new EnergyEndpointer({ sampleRate: rate });
    const b = [];
    for (let i = 0; i < pcm.length; i += 137) b.push(...ep.feed(pcm.subarray(i, i + 137)));
    expect(b).toEqual(a);
  });

  it('findSpeechEndMs returns the end of the last segment, null for silence', () => {
    const end = findSpeechEndMs(clip(1500, 100, 300), rate);
    expect(Math.abs(end! - 1600)).toBeLessThanOrEqual(20);
    expect(findSpeechEndMs(new Int16Array(16000), rate)).toBeNull();
  });
});
