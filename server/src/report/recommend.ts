import type {
  HumanCell,
  HumanSummary,
  MetricsCell,
  MetricsSummary,
  RecStatus,
  Recommendation,
} from '@bakeoff/shared';
import { bootstrapMedianCi } from '../metrics/stats';

/**
 * Turns the numbers into "best for X" calls WITHOUT overclaiming. A provider is only named the
 * winner when (a) the top two both have enough data and (b) the gap is clearly bigger than noise:
 * non-overlapping 95% intervals when we have them, otherwise a minimum relative gap. Everything
 * else is reported as "inconclusive" (nominal leader shown, no winner) or "insufficient" (no call).
 */

export interface Candidate {
  provider: string;
  value: number | null;
  /** Sample size behind the value. */
  n: number;
  ci: [number, number] | null;
  display: string;
}

export interface DecideOptions {
  lowerIsBetter: boolean;
  /** Both of the top two need at least this many observations. */
  minN: number;
  /** Used when intervals are unavailable: gap as a share of the runner-up's value. */
  relGap: number;
  /** Used with relGap when both values are tiny (rates near zero): gap must also exceed this. */
  minAbsGap?: number;
}

export interface Decision {
  status: RecStatus;
  winner: string | null;
  leader: string | null;
  detail: string;
}

export function decide(
  cands: Candidate[],
  o: DecideOptions,
  label: (p: string) => string,
): Decision {
  const valid = cands.filter((c) => c.value != null);
  if (valid.length < 2) {
    return {
      status: 'insufficient',
      winner: null,
      leader: null,
      detail:
        valid.length === 0 ? 'No data yet.' : 'Only one provider has data; nothing to compare.',
    };
  }
  valid.sort((a, b) => (o.lowerIsBetter ? a.value! - b.value! : b.value! - a.value!));
  const [top, second] = [valid[0]!, valid[1]!];
  if (top.n < o.minN || second.n < o.minN) {
    return {
      status: 'insufficient',
      winner: null,
      leader: null,
      detail: `Too little data to call (${label(top.provider)} n=${top.n}, ${label(second.provider)} n=${second.n}; need at least ${o.minN} each).`,
    };
  }
  let clear: boolean;
  let why: string;
  if (top.ci && second.ci) {
    clear = o.lowerIsBetter ? top.ci[1] < second.ci[0] : top.ci[0] > second.ci[1];
    why = clear ? '95% intervals do not overlap' : '95% intervals overlap';
  } else {
    const gap = Math.abs(top.value! - second.value!);
    const rel = second.value !== 0 ? gap / Math.abs(second.value!) : gap > 0 ? Infinity : 0;
    clear = rel >= o.relGap && gap >= (o.minAbsGap ?? 0);
    why = clear
      ? `gap of ${(rel * 100).toFixed(0)}% clears the ${(o.relGap * 100).toFixed(0)}% threshold`
      : `gap of ${Number.isFinite(rel) ? (rel * 100).toFixed(0) : '100+'}% is below the ${(o.relGap * 100).toFixed(0)}% threshold`;
  }
  if (clear) {
    return {
      status: 'winner',
      winner: top.provider,
      leader: top.provider,
      detail: `${label(top.provider)} ${top.display} vs ${label(second.provider)} ${second.display}; ${why}.`,
    };
  }
  return {
    status: 'inconclusive',
    winner: null,
    leader: top.provider,
    detail: `${label(top.provider)} is nominally ahead (${top.display} vs ${label(second.provider)} ${second.display}) but ${why}: no winner.`,
  };
}

// ---- recommendation set -----------------------------------------------------------------------

export interface RecInput {
  metrics: MetricsSummary;
  human: HumanSummary;
  /** Per provider: per-(case, turn) median TTFB / WER values, for bootstrap intervals. */
  ttfbGroups: Record<string, number[]>;
  werGroups: Record<string, number[]>;
  label: (provider: string) => string;
}

const ms = (v: number) => `${Math.round(v)} ms`;
const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
const usd = (v: number) => `$${v < 0.01 ? v.toFixed(5) : v.toFixed(3)}`;

function toRec(
  id: string,
  title: string,
  basis: string,
  cands: Candidate[],
  o: DecideOptions,
  label: (p: string) => string,
): Recommendation {
  const d = decide(cands, o, label);
  return {
    id,
    title,
    basis,
    ...d,
    values: cands
      .filter((c) => c.value != null)
      .map((c) => ({ provider: c.provider, display: c.display, n: c.n })),
  };
}

function humanCands(cells: Record<string, HumanCell | undefined>): Candidate[] {
  return Object.entries(cells)
    .filter(([, c]) => c && c.ratings > 0 && c.overallMean != null)
    .map(([provider, c]) => ({
      provider,
      value: c!.overallMean,
      n: c!.ratings,
      ci: c!.overallCi,
      display: `${c!.overallMean!.toFixed(2)}/5 (n=${c!.ratings})`,
    }));
}

function werCands(cells: Record<string, MetricsCell | undefined>): Candidate[] {
  return Object.entries(cells)
    .filter(([, c]) => c && c.werMedian != null)
    .map(([provider, c]) => ({
      provider,
      value: c!.werMedian,
      n: c!.werN,
      ci: null,
      display: `WER ${pct(c!.werMedian!)} (n=${c!.werN})`,
    }));
}

export function buildRecommendations(input: RecInput): Recommendation[] {
  const { metrics, human, label } = input;
  const providers = Object.keys(metrics.overall);
  const out: Recommendation[] = [];

  /** Quality for a slice: human scores when at least two providers have them, else WER. */
  const quality = (id: string, title: string, slice: 'byLanguage' | 'byCategory', key: string) => {
    const hc = humanCands(Object.fromEntries(providers.map((p) => [p, human[slice][p]?.[key]])));
    if (hc.length >= 2) {
      out.push(
        toRec(
          id,
          title,
          `human overall score (${key})`,
          hc,
          { lowerIsBetter: false, minN: 10, relGap: 0.05 },
          label,
        ),
      );
      return;
    }
    const wc = werCands(Object.fromEntries(providers.map((p) => [p, metrics[slice][p]?.[key]])));
    const rec = toRec(
      id,
      title,
      `WER (${key}); no human ratings yet`,
      wc,
      { lowerIsBetter: true, minN: 10, relGap: 0.15 },
      label,
    );
    out.push(rec);
  };
  quality('best_hindi', 'Best for Hindi', 'byLanguage', 'hi');
  quality('best_hinglish', 'Best for Hinglish', 'byLanguage', 'hi-en');
  quality('best_english', 'Best for English (Indian accent)', 'byLanguage', 'en');
  quality('best_regional', 'Best for Tamil / Marathi / Bengali', 'byCategory', 'regional');

  out.push(
    toRec(
      'best_latency',
      'Best latency',
      'median time to first audio (per case, then across cases)',
      providers
        .filter((p) => metrics.overall[p]!.ttfbMedianMs != null)
        .map((p) => ({
          provider: p,
          value: metrics.overall[p]!.ttfbMedianMs,
          n: metrics.overall[p]!.turns,
          ci: bootstrapMedianCi(input.ttfbGroups[p] ?? []),
          display: `${ms(metrics.overall[p]!.ttfbMedianMs!)} (n=${metrics.overall[p]!.turns})`,
        })),
      { lowerIsBetter: true, minN: 10, relGap: 0.1 },
      label,
    ),
  );

  out.push(
    toRec(
      'best_accuracy',
      'Best speech recognition (lowest WER)',
      'median strict WER on what each provider heard',
      werCands(metrics.overall).map((c) => ({
        ...c,
        ci: bootstrapMedianCi(input.werGroups[c.provider] ?? []),
      })),
      { lowerIsBetter: true, minN: 10, relGap: 0.15 },
      label,
    ),
  );

  // Value: cheapest per audio minute among providers whose human score is within 0.5 of the best.
  const humanAll = humanCands(Object.fromEntries(providers.map((p) => [p, human.overall[p]])));
  const bestHuman = humanAll.length ? Math.max(...humanAll.map((c) => c.value!)) : null;
  const eligible = (p: string) =>
    bestHuman == null || humanAll.length < providers.length
      ? true
      : (humanAll.find((c) => c.provider === p)?.value ?? 0) >= bestHuman - 0.5;
  const valueRec = toRec(
    'best_value',
    'Best value',
    bestHuman != null && humanAll.length === providers.length
      ? 'lowest cost per audio minute among providers within 0.5 of the best human score'
      : 'lowest cost per audio minute (no complete human ratings, so quality is not considered)',
    providers
      .filter((p) => metrics.overall[p]!.costPerAudioMinuteUsd != null && eligible(p))
      .map((p) => ({
        provider: p,
        value: metrics.overall[p]!.costPerAudioMinuteUsd,
        n: metrics.overall[p]!.costN,
        ci: null,
        display: `${usd(metrics.overall[p]!.costPerAudioMinuteUsd!)}/min (n=${metrics.overall[p]!.costN})`,
      })),
    { lowerIsBetter: true, minN: 10, relGap: 0.2 },
    label,
  );
  out.push(valueRec);

  out.push(
    toRec(
      'best_interruption',
      'Best interruption handling',
      'median stop time after a barge-in (barge-in cases)',
      providers
        .filter((p) => metrics.overall[p]!.interruptMedianMs != null)
        .map((p) => ({
          provider: p,
          value: metrics.overall[p]!.interruptMedianMs,
          n: metrics.overall[p]!.interruptN,
          ci: null,
          display: `${ms(metrics.overall[p]!.interruptMedianMs!)} (n=${metrics.overall[p]!.interruptN})`,
        })),
      { lowerIsBetter: true, minN: 5, relGap: 0.25 },
      label,
    ),
  );

  out.push(
    toRec(
      'best_reliability',
      'Most reliable',
      'failed runs plus turn errors, as a share of runs',
      providers
        .filter((p) => metrics.overall[p]!.runsTotal > 0)
        .map((p) => {
          const c = metrics.overall[p]!;
          const v = c.runsFailed / c.runsTotal + (c.errorRate ?? 0);
          return {
            provider: p,
            value: v,
            n: c.runsTotal,
            ci: null,
            display: `${pct(v)} (n=${c.runsTotal})`,
          };
        }),
      { lowerIsBetter: true, minN: 10, relGap: 0.5, minAbsGap: 0.03 },
      label,
    ),
  );
  return out;
}
