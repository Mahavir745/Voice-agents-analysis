import { describe, expect, it } from 'vitest';
import type { HumanCell, MetricsCell, MetricsSummary, HumanSummary } from '@bakeoff/shared';
import { buildRecommendations, decide, type Candidate } from './recommend';

const label = (p: string) => p;
const cand = (
  provider: string,
  value: number | null,
  n: number,
  ci: [number, number] | null = null,
): Candidate => ({
  provider,
  value,
  n,
  ci,
  display: `${value}`,
});
const opts = { lowerIsBetter: true, minN: 10, relGap: 0.1 };

describe('decide: no winner on thin evidence', () => {
  it('needs two providers with data', () => {
    expect(decide([], opts, label).status).toBe('insufficient');
    expect(decide([cand('a', 1, 50), cand('b', null, 0)], opts, label).status).toBe('insufficient');
  });

  it('refuses to call a winner below the minimum n, whatever the gap', () => {
    const d = decide([cand('a', 100, 9), cand('b', 900, 50)], opts, label);
    expect(d.status).toBe('insufficient');
    expect(d.winner).toBeNull();
    expect(d.leader).toBeNull();
    expect(d.detail).toMatch(/n=9/);
  });

  it('declares a winner when 95% intervals do not overlap', () => {
    const d = decide(
      [cand('slow', 900, 30, [850, 950]), cand('fast', 600, 30, [570, 640])],
      opts,
      label,
    );
    expect(d).toMatchObject({ status: 'winner', winner: 'fast' });
    expect(d.detail).toMatch(/do not overlap/);
  });

  it('is inconclusive when intervals overlap, naming only a nominal leader', () => {
    const d = decide([cand('a', 700, 30, [600, 800]), cand('b', 720, 30, [640, 820])], opts, label);
    expect(d).toMatchObject({ status: 'inconclusive', winner: null, leader: 'a' });
  });

  it('without intervals, uses a relative gap threshold', () => {
    expect(decide([cand('a', 100, 30), cand('b', 150, 30)], opts, label).winner).toBe('a');
    expect(decide([cand('a', 100, 30), cand('b', 105, 30)], opts, label).status).toBe(
      'inconclusive',
    );
  });

  it('respects direction (higher is better) and the absolute-gap floor for near-zero rates', () => {
    const hi = decide(
      [cand('a', 4.6, 40, [4.4, 4.8]), cand('b', 3.9, 40, [3.7, 4.1])],
      { ...opts, lowerIsBetter: false },
      label,
    );
    expect(hi.winner).toBe('a');
    const tiny = decide(
      [cand('a', 0.001, 30), cand('b', 0.01, 30)],
      { lowerIsBetter: true, minN: 10, relGap: 0.5, minAbsGap: 0.03 },
      label,
    );
    expect(tiny.status).toBe('inconclusive');
  });
});

const metricsCell = (over: Partial<MetricsCell> = {}): MetricsCell => ({
  turns: 60,
  groups: 20,
  minRepeats: 3,
  runsTotal: 60,
  runsFailed: 0,
  runsUnsupported: 0,
  ttfbMedianMs: 700,
  ttfbP95Ms: 1200,
  totalMedianMs: 3000,
  werMedian: 0.1,
  cerMedian: 0.05,
  werTranslitMedian: 0.08,
  werN: 60,
  langCorrectRate: 0.95,
  langN: 60,
  toolCorrectRate: null,
  toolN: 0,
  errorRate: 0,
  emptyRate: 0,
  interruptMedianMs: null,
  interruptN: 0,
  costPerTurnUsd: 0.01,
  costN: 60,
  costPerAudioMinuteUsd: 0.1,
  enough: true,
  ...over,
});
const humanCell = (mean: number, ratings = 30): HumanCell => ({
  ratings,
  raters: 3,
  items: 10,
  mean: {
    naturalness: mean,
    pronunciation: mean,
    correctness: mean,
    instructionFollowing: mean,
    emotionalFit: mean,
  },
  overallMean: mean,
  overallCi: [mean - 0.2, mean + 0.2],
  bestPicks: 5,
  bestRate: 0.5,
  wrongLanguageRate: 0,
  enough: ratings >= 10,
});

function inputs(a: Partial<MetricsCell>, b: Partial<MetricsCell>, ha?: HumanCell, hb?: HumanCell) {
  const metrics: MetricsSummary = {
    batchId: null,
    generatedAt: '',
    overall: { a: metricsCell(a), b: metricsCell(b) },
    byCategory: { a: { regional: metricsCell(a) }, b: { regional: metricsCell(b) } },
    byLanguage: { a: { hi: metricsCell(a) }, b: { hi: metricsCell(b) } },
    notes: [],
  };
  const human: HumanSummary = {
    batchId: null,
    overall: ha && hb ? { a: ha, b: hb } : {},
    byCategory: {},
    byLanguage: ha && hb ? { a: { hi: ha }, b: { hi: hb } } : {},
  };
  const spread = (c: number) => Array.from({ length: 20 }, (_, i) => c + i);
  return {
    metrics,
    human,
    label,
    ttfbGroups: { a: spread(a.ttfbMedianMs ?? 700), b: spread(b.ttfbMedianMs ?? 700) },
    werGroups: { a: [], b: [] },
  };
}

describe('buildRecommendations', () => {
  const find = (recs: ReturnType<typeof buildRecommendations>, id: string) =>
    recs.find((r) => r.id === id)!;

  it('names clear winners with enough data (latency interval, human Hindi score, cheapest value)', () => {
    const recs = buildRecommendations(
      inputs(
        { ttfbMedianMs: 600, costPerAudioMinuteUsd: 0.2 },
        { ttfbMedianMs: 1000, costPerAudioMinuteUsd: 0.05 },
        humanCell(4.5),
        humanCell(4.4),
      ),
    );
    expect(find(recs, 'best_latency')).toMatchObject({ status: 'winner', winner: 'a' });
    expect(find(recs, 'best_value')).toMatchObject({ status: 'winner', winner: 'b' }); // both within 0.5 human points
    // Human scores 4.5 vs 4.4 with overlapping intervals: no Hindi winner.
    expect(find(recs, 'best_hindi')).toMatchObject({
      status: 'inconclusive',
      winner: null,
      leader: 'a',
    });
    expect(find(recs, 'best_hindi').basis).toMatch(/human/);
  });

  it('excludes providers far below the best human score from "best value"', () => {
    const recs = buildRecommendations(
      inputs(
        { costPerAudioMinuteUsd: 0.2 },
        { costPerAudioMinuteUsd: 0.01 },
        humanCell(4.6),
        humanCell(3.2),
      ),
    );
    const v = find(recs, 'best_value');
    expect(v.status).toBe('insufficient'); // only one provider is eligible: nothing to compare
    expect(v.winner).toBeNull();
  });

  it('falls back to WER when there are no human ratings, and says so', () => {
    const recs = buildRecommendations(inputs({ werMedian: 0.05 }, { werMedian: 0.2 }));
    const h = find(recs, 'best_hindi');
    expect(h.basis).toMatch(/no human ratings yet/);
    expect(h.winner).toBe('a');
  });

  it('declares nothing when samples are small', () => {
    const recs = buildRecommendations(
      inputs(
        { turns: 4, ttfbMedianMs: 500, costN: 4, werN: 4 },
        { turns: 4, ttfbMedianMs: 1500, costN: 4, werN: 4 },
      ),
    );
    for (const id of ['best_latency', 'best_accuracy', 'best_value', 'best_hindi']) {
      expect(find(recs, id).status, id).toBe('insufficient');
      expect(find(recs, id).winner).toBeNull();
    }
  });

  it('interruption needs only 5 observations, but still two providers', () => {
    const recs = buildRecommendations(
      inputs({ interruptMedianMs: 100, interruptN: 6 }, { interruptMedianMs: 500, interruptN: 6 }),
    );
    expect(find(recs, 'best_interruption')).toMatchObject({ status: 'winner', winner: 'a' });
  });
});
