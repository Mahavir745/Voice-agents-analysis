import { statSync } from 'node:fs';
import path from 'node:path';
import type { MetricsSummary, TestCaseSpec } from '@bakeoff/shared';
import type { Store } from '../db/store';
import { scoreText, summarize, type RunRow, type ScoredTurn } from './aggregate';

interface TurnRowDb {
  run_id: string;
  case_id: string;
  provider: string;
  model: string;
  repeat_idx: number;
  turn_idx: number;
  ttfb_ms: number | null;
  total_ms: number | null;
  reply_audio_ms: number | null;
  interrupt_ms: number | null;
  interrupted: number;
  empty_response: number;
  error: string | null;
  cost_usd: number | null;
  transcript_in: string | null;
  transcript_out: string | null;
  input_audio_path: string | null;
  tool_calls_json: string | null;
  batch_id: string | null;
}

/** 16 kHz mono PCM16 WAV: 44-byte header, 32,000 bytes per second. */
function wavSeconds(store: Store, file: string | null): number {
  if (!file) return 0;
  try {
    return Math.max(0, statSync(path.join(store.audioDir, file)).size - 44) / 32000;
  } catch {
    return 0;
  }
}

/** Scores every benchmark turn (optionally of one batch). */
export function loadScored(
  store: Store,
  batchId: string | null,
): { turns: ScoredTurn[]; runs: RunRow[] } {
  const specs = new Map<string, TestCaseSpec>();
  const specOf = (id: string) => {
    if (!specs.has(id)) specs.set(id, store.getCase(id) as TestCaseSpec);
    return specs.get(id);
  };
  const where = batchId ? 'WHERE r.batch_id = ?' : '';
  const params = batchId ? [batchId] : [];

  const rows = store.db
    .prepare(
      `SELECT t.run_id, r.case_id, r.provider, r.model, r.repeat_idx, t.turn_idx, t.ttfb_ms, t.total_ms,
              t.reply_audio_ms, t.interrupt_ms, t.interrupted, t.empty_response, t.error, t.cost_usd,
              t.transcript_in, t.transcript_out, t.input_audio_path, t.tool_calls_json, r.batch_id
         FROM turns t JOIN runs r ON r.id = t.run_id ${where}
        ORDER BY r.repeat_idx, t.turn_idx`,
    )
    .all(...params) as unknown as TurnRowDb[];

  const turns: ScoredTurn[] = [];
  for (const r of rows) {
    const spec = specOf(r.case_id);
    if (!spec) continue; // the case was deleted since the run
    const calls = r.tool_calls_json
      ? (JSON.parse(r.tool_calls_json) as { name: string; args: unknown }[])
      : [];
    turns.push({
      runId: r.run_id,
      batchId: r.batch_id,
      transcriptIn: r.transcript_in ?? '',
      transcriptOut: r.transcript_out ?? '',
      caseId: r.case_id,
      category: spec.category,
      language: spec.language,
      provider: r.provider,
      model: r.model,
      repeat: r.repeat_idx,
      turnIdx: r.turn_idx,
      ttfbMs: r.ttfb_ms,
      totalMs: r.total_ms,
      replyAudioMs: r.reply_audio_ms ?? 0,
      interruptMs: r.interrupt_ms,
      interrupted: !!r.interrupted,
      emptyResponse: !!r.empty_response,
      error: r.error,
      costUsd: r.cost_usd,
      inputSeconds: wavSeconds(store, r.input_audio_path),
      ...scoreText(spec, r.turn_idx, r.transcript_in ?? '', r.transcript_out ?? '', calls),
    });
  }

  const runRows = store.db
    .prepare(`SELECT r.case_id, r.provider, r.status FROM runs r ${where}`)
    .all(...params) as unknown as { case_id: string; provider: string; status: string }[];
  const runs: RunRow[] = [];
  for (const r of runRows) {
    const spec = specOf(r.case_id);
    if (spec)
      runs.push({
        provider: r.provider,
        status: r.status,
        category: spec.category,
        language: spec.language,
      });
  }
  return { turns, runs };
}

/** Scores every benchmark turn (optionally of one batch) and aggregates per provider. */
export function benchmarkSummary(store: Store, batchId: string | null): MetricsSummary {
  const { turns, runs } = loadScored(store, batchId);
  return summarize(turns, runs, batchId);
}
