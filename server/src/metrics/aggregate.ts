import type { MetricsCell, MetricsSummary, TestCaseSpec } from '@bakeoff/shared';
import { checkReplyLanguage } from './language';
import { median, percentile } from './stats';
import { charErrorRate, wordErrorRate } from './wer';

/** One provider reply with everything needed to score it. */
export interface ScoredTurn {
  runId: string;
  caseId: string;
  category: string;
  language: string;
  provider: string;
  model: string;
  repeat: number;
  turnIdx: number;
  ttfbMs: number | null;
  totalMs: number | null;
  replyAudioMs: number;
  interruptMs: number | null;
  interrupted: boolean;
  emptyResponse: boolean;
  error: string | null;
  costUsd: number | null;
  inputSeconds: number;
  wer: number | null;
  cer: number | null;
  werTranslit: number | null;
  langCorrect: boolean | null;
  toolCorrect: boolean | null;
  /** Kept for exports. */
  batchId?: string | null;
  transcriptIn?: string;
  transcriptOut?: string;
}

export interface RunRow {
  provider: string;
  status: string;
  category: string;
  language: string;
}

/** What the user was supposed to say in this turn (the WER reference). */
export function referenceFor(spec: TestCaseSpec, turnIdx: number): string | null {
  if (spec.interrupt && turnIdx === spec.turns.length + 1) return spec.interrupt.text;
  const t = spec.turns[turnIdx - 1];
  return t ? (t.reference ?? t.text) : null;
}

export function toolWasCalledCorrectly(
  spec: TestCaseSpec,
  calls: { name: string; args: unknown }[],
): boolean | null {
  const want = spec.expectTool;
  if (!want) return null;
  return calls.some((c) => {
    if (c.name !== want.name) return false;
    const args = (c.args ?? {}) as Record<string, unknown>;
    return Object.entries(want.args ?? {}).every(
      ([k, v]) =>
        String(args[k] ?? '')
          .trim()
          .toLowerCase() === v.toLowerCase(),
    );
  });
}

/** Computes WER/CER, language correctness and tool correctness for a stored turn. */
export function scoreText(
  spec: TestCaseSpec,
  turnIdx: number,
  transcriptIn: string,
  transcriptOut: string,
  toolCalls: { name: string; args: unknown }[],
): Pick<ScoredTurn, 'wer' | 'cer' | 'werTranslit' | 'langCorrect' | 'toolCorrect'> {
  const ref = referenceFor(spec, turnIdx);
  const wer = ref == null ? null : wordErrorRate(ref, transcriptIn, 'strict');
  const cer = ref == null ? null : charErrorRate(ref, transcriptIn, 'strict');
  const werT = ref == null ? null : wordErrorRate(ref, transcriptIn, 'translit');
  return {
    wer: wer?.rate ?? null,
    cer: cer?.rate ?? null,
    werTranslit: werT?.rate ?? null,
    langCorrect: checkReplyLanguage(spec.expectedReplyLanguage ?? spec.language, transcriptOut)
      .correct,
    toolCorrect: toolWasCalledCorrectly(spec, toolCalls),
  };
}

/**
 * Median over repeats first (each case-turn weighs the same however often it ran), then the
 * median of those per-group medians. This is the "run each case 3+ times and report the median"
 * rule from the brief, and it stops one flaky case from dominating.
 */
/** Per-(case, turn) medians over repeats, for bootstrapping intervals. */
export function groupMedians(
  turns: ScoredTurn[],
  pick: (t: ScoredTurn) => number | null,
): number[] {
  const groups = new Map<string, number[]>();
  for (const t of turns) {
    const v = pick(t);
    if (v == null) continue;
    const k = `${t.caseId}#${t.turnIdx}`;
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(v);
  }
  return [...groups.values()].map((v) => median(v)!);
}

function medianOfGroups(
  turns: ScoredTurn[],
  pick: (t: ScoredTurn) => number | null,
): number | null {
  const groups = new Map<string, number[]>();
  for (const t of turns) {
    const v = pick(t);
    if (v == null) continue;
    const k = `${t.caseId}#${t.turnIdx}`;
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(v);
  }
  const meds = [...groups.values()].map((v) => median(v)!);
  return median(meds);
}

const rate = (num: number, den: number): number | null => (den > 0 ? num / den : null);

export function cellFor(turns: ScoredTurn[], runs: RunRow[]): MetricsCell {
  const n = turns.length;
  const groupKeys = new Map<string, number>();
  for (const t of turns) {
    const k = `${t.caseId}#${t.turnIdx}`;
    groupKeys.set(k, (groupKeys.get(k) ?? 0) + 1);
  }
  const ttfb = turns.map((t) => t.ttfbMs).filter((v): v is number => v != null);
  const lang = turns.filter((t) => t.langCorrect != null);
  const tool = turns.filter((t) => t.toolCorrect != null);
  const intr = turns.map((t) => t.interruptMs).filter((v): v is number => v != null);
  const priced = turns.filter((t) => t.costUsd != null);
  const pricedCost = priced.reduce((a, t) => a + t.costUsd!, 0);
  const pricedMinutes = priced.reduce((a, t) => a + t.inputSeconds + t.replyAudioMs / 1000, 0) / 60;
  const werN = turns.filter((t) => t.wer != null).length;
  return {
    turns: n,
    groups: groupKeys.size,
    minRepeats: groupKeys.size ? Math.min(...groupKeys.values()) : 0,
    runsTotal: runs.length,
    runsFailed: runs.filter((r) => r.status === 'failed').length,
    runsUnsupported: runs.filter((r) => r.status === 'unsupported').length,
    ttfbMedianMs: medianOfGroups(turns, (t) => t.ttfbMs),
    ttfbP95Ms: n >= 20 ? percentile(ttfb, 95) : null,
    totalMedianMs: medianOfGroups(turns, (t) => t.totalMs),
    werMedian: medianOfGroups(turns, (t) => t.wer),
    cerMedian: medianOfGroups(turns, (t) => t.cer),
    werTranslitMedian: medianOfGroups(turns, (t) => t.werTranslit),
    werN,
    langCorrectRate: rate(lang.filter((t) => t.langCorrect).length, lang.length),
    langN: lang.length,
    toolCorrectRate: rate(tool.filter((t) => t.toolCorrect).length, tool.length),
    toolN: tool.length,
    errorRate: rate(turns.filter((t) => t.error).length, n),
    emptyRate: rate(turns.filter((t) => t.emptyResponse).length, n),
    interruptMedianMs: median(intr),
    interruptN: intr.length,
    costPerTurnUsd: priced.length ? pricedCost / priced.length : null,
    costN: priced.length,
    costPerAudioMinuteUsd: pricedMinutes > 0 ? pricedCost / pricedMinutes : null,
    enough: n >= 10,
  };
}

export function summarize(
  turns: ScoredTurn[],
  runs: RunRow[],
  batchId: string | null,
): MetricsSummary {
  const providers = [...new Set([...turns.map((t) => t.provider), ...runs.map((r) => r.provider)])];
  const slice = (key: 'category' | 'language') => {
    const out: Record<string, Record<string, MetricsCell>> = {};
    for (const p of providers) {
      const values = new Set([
        ...turns.filter((t) => t.provider === p).map((t) => t[key]),
        ...runs.filter((r) => r.provider === p).map((r) => r[key]),
      ]);
      out[p] = {};
      for (const v of values) {
        out[p]![v] = cellFor(
          turns.filter((t) => t.provider === p && t[key] === v),
          runs.filter((r) => r.provider === p && r[key] === v),
        );
      }
    }
    return out;
  };
  const overall: Record<string, MetricsCell> = {};
  for (const p of providers) {
    overall[p] = cellFor(
      turns.filter((t) => t.provider === p),
      runs.filter((r) => r.provider === p),
    );
  }
  return {
    batchId,
    generatedAt: new Date().toISOString(),
    overall,
    byCategory: slice('category'),
    byLanguage: slice('language'),
    notes: [
      'WER/CER compare what each provider says it heard against the text the clip was made from. OpenAI and Gemini transcripts come from a side channel that is not guaranteed to match what the model actually processed; Sarvam shows its real STT output.',
      'Latency medians are per (case, turn) over repeats first, then across cases. Fewer than 3 repeats per case makes them noisy.',
      'Language correctness is an automatic screen (scripts and function words), not a human judgement.',
      'Cost is an estimate from config/pricing.json; "cost n" counts turns where it could be computed.',
    ],
  };
}
