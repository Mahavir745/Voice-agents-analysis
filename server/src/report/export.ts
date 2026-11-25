import type { Store } from '../db/store';
import type { ScoredTurn } from '../metrics/aggregate';

type Cell = string | number | boolean | null | undefined;

/** RFC 4180 CSV. Fields with commas, quotes or line breaks are quoted; quotes are doubled. */
export function toCsv(header: string[], rows: Cell[][]): string {
  const esc = (v: Cell): string => {
    if (v == null) return '';
    const s = typeof v === 'boolean' ? (v ? '1' : '0') : String(v);
    // Spreadsheet formula injection: transcripts are untrusted text.
    const safe = /^[=+\-@\t\r]/.test(s) && Number.isNaN(Number(s)) ? `'${s}` : s;
    return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  return [header, ...rows].map((r) => r.map(esc).join(',')).join('\r\n') + '\r\n';
}

export const TURN_HEADER = [
  'batch_id',
  'run_id',
  'case_id',
  'category',
  'language',
  'provider',
  'model',
  'repeat',
  'turn',
  'ttfb_ms',
  'total_ms',
  'reply_audio_ms',
  'interrupt_ms',
  'interrupted',
  'empty_response',
  'error',
  'cost_usd',
  'input_seconds',
  'wer',
  'cer',
  'wer_lenient',
  'reply_language_ok',
  'tool_ok',
  'transcript_in',
  'transcript_out',
];

export function turnsCsv(turns: ScoredTurn[]): string {
  return toCsv(
    TURN_HEADER,
    turns.map((t) => [
      t.batchId,
      t.runId,
      t.caseId,
      t.category,
      t.language,
      t.provider,
      t.model,
      t.repeat,
      t.turnIdx,
      t.ttfbMs,
      t.totalMs,
      t.replyAudioMs,
      t.interruptMs,
      t.interrupted,
      t.emptyResponse,
      t.error,
      t.costUsd,
      Number(t.inputSeconds.toFixed(2)),
      t.wer,
      t.cer,
      t.werTranslit,
      t.langCorrect,
      t.toolCorrect,
      t.transcriptIn,
      t.transcriptOut,
    ]),
  );
}

export interface RatingExportRow {
  created_at: string;
  rater: string;
  item_key: string;
  case_id: string | null;
  provider: string;
  model: string;
  naturalness: number;
  pronunciation: number;
  correctness: number;
  instruction_following: number;
  emotional_fit: number;
  picked_best: number;
  language_ok: number | null;
  note: string | null;
}

export function ratingRows(store: Store, batchId: string | null): RatingExportRow[] {
  return store.db
    .prepare(
      `SELECT rt.created_at, rt.rater, rt.item_key, r.case_id, t.provider, t.model, rt.naturalness,
              rt.pronunciation, rt.correctness, rt.instruction_following, rt.emotional_fit,
              rt.picked_best, rt.language_ok, rt.note
         FROM ratings rt JOIN turns t ON t.id = rt.turn_id LEFT JOIN runs r ON r.id = t.run_id
        ${batchId ? 'WHERE r.batch_id = ?' : ''}
        ORDER BY rt.created_at, rt.rater, rt.item_key`,
    )
    .all(...(batchId ? [batchId] : [])) as unknown as RatingExportRow[];
}

export function ratingsCsv(rows: RatingExportRow[]): string {
  const header = [
    'created_at',
    'rater',
    'item_key',
    'case_id',
    'provider',
    'model',
    'naturalness',
    'pronunciation',
    'correctness',
    'instruction_following',
    'emotional_fit',
    'picked_best',
    'language_ok',
    'note',
  ];
  return toCsv(
    header,
    rows.map((r) => header.map((h) => r[h as keyof RatingExportRow])),
  );
}
