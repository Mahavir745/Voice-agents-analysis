import { describe, expect, it } from 'vitest';
import { computeTurnMetrics } from './latency';
import { median, percentile } from './stats';

describe('computeTurnMetrics', () => {
  const base = {
    t0Source: 'endpointer' as const,
    marks: {},
    interruptRequestedAt: null,
    interruptedEventAt: null,
  };

  it('computes TTFB, total and reply duration relative to T0', () => {
    const m = computeTurnMetrics({
      ...base,
      t0: 1000,
      firstAudioAt: 1450,
      lastAudioAt: 4450,
      outSamples: 24000 * 3,
      marks: { stt_final: 1100, llm_first_token: 1300, tts_first_byte: 1440 },
    });
    expect(m.ttfbMs).toBe(450);
    expect(m.totalMs).toBe(3450);
    expect(m.replyAudioMs).toBe(3000);
    expect(m.breakdown).toEqual({ stt_final: 100, llm_first_token: 300, tts_first_byte: 440 });
    expect(m.emptyResponse).toBe(false);
  });

  it('flags empty responses and handles unknown T0', () => {
    const m = computeTurnMetrics({
      ...base,
      t0: null,
      t0Source: 'none',
      firstAudioAt: null,
      lastAudioAt: null,
      outSamples: 0,
    });
    expect(m.ttfbMs).toBeNull();
    expect(m.emptyResponse).toBe(true);
  });

  it('interrupt time uses the later of the interrupted event and last audio', () => {
    const m = computeTurnMetrics({
      ...base,
      t0: 0,
      firstAudioAt: 300,
      lastAudioAt: 2080,
      outSamples: 48000,
      interruptRequestedAt: 2000,
      interruptedEventAt: 2050,
    });
    expect(m.interruptMs).toBe(80);
  });
});

describe('stats', () => {
  it('median and percentile interpolate', () => {
    expect(median([1, 2, 3])).toBe(2);
    expect(median([1, 2, 3, 4])).toBe(2.5);
    expect(percentile([10, 20, 30, 40, 50], 95)).toBeCloseTo(48);
    expect(median([])).toBeNull();
  });
});
