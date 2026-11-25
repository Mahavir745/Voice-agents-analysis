import type { BenchConfig, EnvInfo, ResultsPayload } from '@bakeoff/shared';
import type { Store } from '../db/store';
import { groupMedians } from '../metrics/aggregate';
import { loadScored } from '../metrics/results';
import { summarize } from '../metrics/aggregate';
import { humanSummary } from '../rating';
import { buildRecommendations } from './recommend';

export interface BuildOptions {
  batchId: string | null;
  /** id -> display label and kind, from config/providers.json. */
  providers: Record<string, { label: string; kind: string }>;
  env: EnvInfo;
  /** Marks the report as made-up data (the sample report). */
  synthetic?: boolean;
}

/** Everything the dashboard, exports and report show, computed from the stored runs and ratings. */
export function buildResults(store: Store, o: BuildOptions): ResultsPayload {
  const { turns, runs } = loadScored(store, o.batchId);
  const metrics = summarize(turns, runs, o.batchId);
  const human = humanSummary(store, o.batchId);
  const ids = Object.keys(metrics.overall);

  const latency: Record<string, number[]> = {};
  const ttfbGroups: Record<string, number[]> = {};
  const werGroups: Record<string, number[]> = {};
  for (const p of ids) {
    const mine = turns.filter((t) => t.provider === p);
    latency[p] = mine
      .map((t) => t.ttfbMs)
      .filter((v): v is number => v != null)
      .slice(0, 5000);
    ttfbGroups[p] = groupMedians(mine, (t) => t.ttfbMs);
    werGroups[p] = groupMedians(mine, (t) => t.wer);
  }
  const label = (p: string) => o.providers[p]?.label ?? p;

  const cfgRow = (
    o.batchId
      ? store.db.prepare('SELECT config_json FROM batches WHERE id = ?').get(o.batchId)
      : store.db.prepare('SELECT config_json FROM batches ORDER BY created_at DESC LIMIT 1').get()
  ) as { config_json: string } | undefined;
  const cfg = cfgRow ? (JSON.parse(cfgRow.config_json) as Partial<BenchConfig>) : null;

  const models: Record<string, string[]> = {};
  for (const t of turns) {
    const list = (models[t.provider] ??= []);
    if (!list.includes(t.model)) list.push(t.model);
  }

  return {
    batchId: o.batchId,
    generatedAt: new Date().toISOString(),
    synthetic: !!o.synthetic,
    providers: ids.map((id) => ({
      id,
      label: label(id),
      kind: o.providers[id]?.kind ?? 'unknown',
    })),
    setup: {
      cases: new Set(turns.map((t) => t.caseId)).size,
      turns: turns.length,
      repeats: cfg?.repeats ?? null,
      vad: cfg?.vad ?? null,
      silenceMs: cfg?.silenceMs ?? null,
      systemPrompt: cfg?.systemPrompt ?? null,
      models,
    },
    metrics,
    human,
    latency,
    recommendations: buildRecommendations({ metrics, human, ttfbGroups, werGroups, label }),
    env: o.env,
  };
}
