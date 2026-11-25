import type { MarkName, TurnMetrics } from '@bakeoff/shared';
import { OUTPUT_RATE } from '@bakeoff/shared';

export interface TurnTimeline {
  /** Reference speech end (same definition for every provider). null if unknown. */
  t0: number | null;
  t0Source: TurnMetrics['t0Source'];
  firstAudioAt: number | null;
  lastAudioAt: number | null;
  outSamples: number;
  marks: Partial<Record<MarkName, number>>;
  /** When the user/our client asked for a stop (barge-in or interrupt button). */
  interruptRequestedAt: number | null;
  /** When the provider reported `interrupted`. */
  interruptedEventAt: number | null;
}

type Core = Pick<
  TurnMetrics,
  'ttfbMs' | 'totalMs' | 'replyAudioMs' | 'interruptMs' | 'breakdown' | 'emptyResponse'
>;

const r1 = (n: number) => Math.round(n * 10) / 10;

/**
 * Definitions (documented in docs/ARCHITECTURE.md, section 5):
 *  - TTFB  = first audio byte received by the server - T0
 *  - total = last audio byte received by the server - T0
 *  - interruptMs = max(provider `interrupted` event, last audio chunk after request) - request time
 */
export function computeTurnMetrics(t: TurnTimeline): Core {
  const rel = (x: number | null) => (x == null || t.t0 == null ? null : r1(x - t.t0));
  const breakdown: Partial<Record<MarkName, number>> = {};
  for (const [k, v] of Object.entries(t.marks) as [MarkName, number][]) {
    const d = rel(v);
    if (d != null) breakdown[k] = d;
  }
  let interruptMs: number | null = null;
  if (t.interruptRequestedAt != null) {
    const stoppedAt = Math.max(t.interruptedEventAt ?? 0, t.lastAudioAt ?? 0);
    interruptMs = stoppedAt >= t.interruptRequestedAt ? r1(stoppedAt - t.interruptRequestedAt) : 0;
  }
  return {
    ttfbMs: rel(t.firstAudioAt),
    totalMs: rel(t.lastAudioAt),
    replyAudioMs: r1((t.outSamples / OUTPUT_RATE) * 1000),
    interruptMs,
    breakdown,
    emptyResponse: t.outSamples === 0,
  };
}
