import { createHash, randomBytes, randomInt } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  RATING_CRITERIA,
  type HumanCell,
  type HumanSummary,
  type ProviderId,
  type RatingCriterion,
  type RatingItem,
  type RatingProgress,
  type RatingReveal,
  type RatingSubmit,
} from '@bakeoff/shared';
import type { Store } from './db/store';
import { referenceFor } from './metrics/aggregate';
import { bootstrapMeanCi, mean } from './metrics/stats';
import { interruptFile, turnFile } from './testcases';

/**
 * Blind A/B/C rating. The server never sends anything that identifies a provider before a rating
 * is submitted: replies are served through per-rater random tokens (not file names, which contain
 * the provider), and the option order is shuffled independently for every rater.
 */

interface Reply {
  turnId: string;
  file: string;
  transcriptOut: string | null;
  provider: string;
  model: string;
}
interface RawItem {
  key: string;
  category: string | null;
  language: string | null;
  question: string | null;
  expectedIntent: string | null;
  notes: string | null;
  inputDir: 'audio' | 'testset';
  inputFile: string | null;
  replies: Reply[];
}

interface DbRow {
  turn_id: string;
  turn_idx: number;
  file: string;
  transcript_out: string | null;
  provider: string;
  model: string;
  input_audio_path: string | null;
  batch_id: string | null;
  case_id: string | null;
  repeat_idx: number | null;
  group_id: string | null;
}

const COLUMN: Record<RatingCriterion, string> = {
  naturalness: 'naturalness',
  pronunciation: 'pronunciation',
  correctness: 'correctness',
  instructionFollowing: 'instruction_following',
  emotionalFit: 'emotional_fit',
};
const RATER_RE = /^[\p{L}\p{N} _.-]{1,40}$/u;

/** Items with at least two replies that produced audio, from benchmark runs and live side-by-side runs. */
export function buildItems(store: Store, batchId: string | null): RawItem[] {
  const bench = store.db
    .prepare(
      `SELECT t.id AS turn_id, t.turn_idx, t.output_audio_path AS file, t.transcript_out, r.provider, r.model,
              t.input_audio_path, r.batch_id, r.case_id, r.repeat_idx, NULL AS group_id
         FROM turns t JOIN runs r ON r.id = t.run_id
        WHERE t.output_audio_path IS NOT NULL ${batchId ? 'AND r.batch_id = ?' : ''}
        ORDER BY r.batch_id, r.case_id, r.repeat_idx, t.turn_idx`,
    )
    .all(...(batchId ? [batchId] : [])) as unknown as DbRow[];
  const live = batchId
    ? []
    : (store.db
        .prepare(
          `SELECT t.id AS turn_id, t.turn_idx, t.output_audio_path AS file, t.transcript_out, t.provider, t.model,
                  t.input_audio_path, NULL AS batch_id, NULL AS case_id, NULL AS repeat_idx, s.group_id
             FROM turns t JOIN sessions s ON s.id = t.session_id
            WHERE t.run_id IS NULL AND s.group_id IS NOT NULL AND t.output_audio_path IS NOT NULL
            ORDER BY s.created_at, t.turn_idx`,
        )
        .all() as unknown as DbRow[]);

  const items = new Map<string, RawItem>();
  for (const r of [...bench, ...live]) {
    const spec = r.case_id ? store.getCase(r.case_id) : null;
    const key = r.case_id
      ? `b:${r.batch_id}:${r.case_id}:${r.repeat_idx}:${r.turn_idx}`
      : `g:${r.group_id}:${r.turn_idx}`;
    let item = items.get(key);
    if (!item) {
      let inputFile: string | null = null;
      let inputDir: 'audio' | 'testset' = 'audio';
      if (spec) {
        inputDir = 'testset';
        const f =
          spec.interrupt && r.turn_idx === spec.turns.length + 1
            ? interruptFile(spec.id)
            : turnFile(spec.id, r.turn_idx);
        inputFile = existsSync(path.join(store.testsetDir, f)) ? f : null;
      } else {
        inputFile = r.input_audio_path;
      }
      item = {
        key,
        category: spec?.category ?? null,
        language: spec?.language ?? null,
        question: spec ? referenceFor(spec, r.turn_idx) : null,
        expectedIntent: spec?.expectedIntent ?? null,
        notes: spec?.notes ?? null,
        inputDir,
        inputFile,
        replies: [],
      };
      items.set(key, item);
    }
    item.replies.push({
      turnId: r.turn_id,
      file: r.file,
      transcriptOut: r.transcript_out,
      provider: r.provider,
      model: r.model,
    });
  }
  return [...items.values()].filter((i) => i.replies.length >= 2);
}

/**
 * Models sometimes say who made them ("I am Gemini"). Raters see the reply text, so vendor and
 * product names are masked there. (The audio itself cannot be masked: raters should ignore it.)
 */
export function blindText(text: string | null): string | null {
  if (text == null) return null;
  return text.replace(
    /(?<![A-Za-z])(open\s?ai|chat\s?gpt|gpt[-\w.]*|gemini|google|bard|deepmind|sarvam|bulbul|saaras|samvaad|anthropic|claude)(?![A-Za-z])/gi,
    '[name hidden]',
  );
}

const orderHash = (rater: string, key: string) =>
  createHash('sha1').update(`${rater}\u0000${key}`).digest('hex');

function shuffle<T>(arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

export function cleanRater(raw: string): string {
  const name = (raw ?? '').trim();
  if (!RATER_RE.test(name))
    throw new Error('Name must be 1 to 40 letters, digits, spaces, . _ or -');
  return name;
}

/** The next item this rater has not rated yet, in an order that differs per rater. */
export function nextItem(
  store: Store,
  raterRaw: string,
  batchId: string | null,
): { item: RatingItem | null; progress: RatingProgress } {
  const rater = cleanRater(raterRaw);
  const items = buildItems(store, batchId);
  const rated = new Set(
    (
      store.db.prepare('SELECT DISTINCT item_key FROM ratings WHERE rater = ?').all(rater) as {
        item_key: string;
      }[]
    ).map((r) => r.item_key),
  );
  const todo = items
    .filter((i) => !rated.has(i.key))
    .sort((a, b) => orderHash(rater, a.key).localeCompare(orderHash(rater, b.key)));
  const progress = { rated: items.length - todo.length, total: items.length };
  const raw = todo[0];
  if (!raw) return { item: null, progress };

  const existing = store.db
    .prepare(
      "SELECT token, position, turn_id FROM rating_options WHERE rater = ? AND item_key = ? AND kind = 'reply' ORDER BY position",
    )
    .all(rater, raw.key) as { token: string; position: number; turn_id: string }[];
  let order = existing;
  if (existing.length !== raw.replies.length) {
    store.db
      .prepare('DELETE FROM rating_options WHERE rater = ? AND item_key = ?')
      .run(rater, raw.key);
    const ins = store.db.prepare(
      'INSERT INTO rating_options (token, rater, item_key, position, turn_id, kind, dir, file) VALUES (?,?,?,?,?,?,?,?)',
    );
    order = shuffle(raw.replies).map((rep, position) => {
      const token = randomBytes(9).toString('hex');
      ins.run(token, rater, raw.key, position, rep.turnId, 'reply', 'audio', rep.file);
      return { token, position, turn_id: rep.turnId };
    });
    if (raw.inputFile) {
      ins.run(
        randomBytes(9).toString('hex'),
        rater,
        raw.key,
        -1,
        null,
        'input',
        raw.inputDir,
        raw.inputFile,
      );
    }
  }
  const byTurn = new Map(raw.replies.map((r) => [r.turnId, r]));
  const input = store.db
    .prepare("SELECT token FROM rating_options WHERE rater = ? AND item_key = ? AND kind = 'input'")
    .get(rater, raw.key) as { token: string } | undefined;

  return {
    item: {
      key: raw.key,
      category: raw.category,
      language: raw.language,
      question: raw.question,
      expectedIntent: raw.expectedIntent,
      notes: raw.notes,
      inputUrl: input ? `/api/rating/audio/${input.token}` : '',
      options: order.map((o) => ({
        token: o.token,
        label: `Option ${o.position + 1}`,
        audioUrl: `/api/rating/audio/${o.token}`,
        transcript: blindText(byTurn.get(o.turn_id)?.transcriptOut ?? null),
      })),
    },
    progress,
  };
}

/** Absolute path of the audio behind an opaque token, or null. */
export function resolveAudio(store: Store, token: string): string | null {
  if (!/^[0-9a-f]{18}$/.test(token)) return null;
  const row = store.db
    .prepare('SELECT dir, file FROM rating_options WHERE token = ?')
    .get(token) as { dir: string; file: string } | undefined;
  if (!row) return null;
  return path.join(row.dir === 'testset' ? store.testsetDir : store.audioDir, row.file);
}

export function submitRating(
  store: Store,
  body: RatingSubmit,
): { reveal: RatingReveal[]; progress: RatingProgress } {
  const rater = cleanRater(body.rater);
  const options = store.db
    .prepare(
      "SELECT token, position, turn_id FROM rating_options WHERE rater = ? AND item_key = ? AND kind = 'reply' ORDER BY position",
    )
    .all(rater, body.itemKey) as { token: string; position: number; turn_id: string }[];
  if (options.length === 0) throw new Error('Unknown item for this rater: load it first');

  const tokens = new Set(options.map((o) => o.token));
  const given = Object.keys(body.scores ?? {});
  if (given.length !== tokens.size || given.some((t) => !tokens.has(t))) {
    throw new Error('Rate every option of the item');
  }
  for (const t of given) {
    for (const c of RATING_CRITERIA) {
      const v = body.scores[t]![c];
      if (!Number.isInteger(v) || v < 1 || v > 5)
        throw new Error(`Scores must be whole numbers from 1 to 5 (${c})`);
    }
  }
  if (!tokens.has(body.bestToken)) throw new Error('Pick the best option');
  const note = (body.note ?? '').slice(0, 2000);

  const insert = store.db.prepare(
    `INSERT INTO ratings (created_at, rater, turn_id, naturalness, pronunciation, correctness,
       instruction_following, emotional_fit, note, picked_best, item_key, language_ok)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  store.db.exec('BEGIN');
  try {
    // Re-rating an item replaces the earlier rating by the same rater.
    store.db
      .prepare('DELETE FROM ratings WHERE rater = ? AND item_key = ?')
      .run(rater, body.itemKey);
    const now = new Date().toISOString();
    for (const o of options) {
      const s = body.scores[o.token]!;
      insert.run(
        now,
        rater,
        o.turn_id,
        s.naturalness,
        s.pronunciation,
        s.correctness,
        s.instructionFollowing,
        s.emotionalFit,
        note || null,
        o.token === body.bestToken ? 1 : 0,
        body.itemKey,
        s.wrongLanguage ? 0 : 1,
      );
    }
    store.db.exec('COMMIT');
  } catch (e) {
    store.db.exec('ROLLBACK');
    throw e;
  }

  const reveal: RatingReveal[] = options.map((o) => {
    const t = store.db
      .prepare('SELECT provider, model, ttfb_ms, total_ms, cost_usd FROM turns WHERE id = ?')
      .get(o.turn_id) as {
      provider: ProviderId;
      model: string;
      ttfb_ms: number | null;
      total_ms: number | null;
      cost_usd: number | null;
    };
    return {
      token: o.token,
      label: `Option ${o.position + 1}`,
      provider: t.provider,
      model: t.model,
      ttfbMs: t.ttfb_ms,
      totalMs: t.total_ms,
      costUsd: t.cost_usd,
    };
  });
  return { reveal, progress: nextItem(store, rater, null).progress };
}

// ---- human score summary (identifies providers: only for the results view, never for raters) ----

interface SummaryRow {
  rater: string;
  item_key: string;
  provider: string;
  case_id: string | null;
  picked_best: number;
  language_ok: number | null;
  [k: string]: unknown;
}

function humanCell(rows: SummaryRow[]): HumanCell {
  const meanOf = (c: RatingCriterion) => mean(rows.map((r) => r[COLUMN[c]] as number));
  const perRow = rows.map((r) => mean(RATING_CRITERIA.map((c) => r[COLUMN[c]] as number))!);
  const appearances = new Set(rows.map((r) => `${r.rater}|${r.item_key}`)).size;
  const bestPicks = rows.filter((r) => r.picked_best).length;
  const langRows = rows.filter((r) => r.language_ok != null);
  return {
    ratings: rows.length,
    raters: new Set(rows.map((r) => r.rater)).size,
    items: new Set(rows.map((r) => r.item_key)).size,
    mean: Object.fromEntries(RATING_CRITERIA.map((c) => [c, meanOf(c)])) as HumanCell['mean'],
    overallMean: mean(perRow),
    overallCi: bootstrapMeanCi(perRow),
    bestPicks,
    bestRate: appearances ? bestPicks / appearances : null,
    wrongLanguageRate: langRows.length
      ? langRows.filter((r) => r.language_ok === 0).length / langRows.length
      : null,
    enough: rows.length >= 10,
  };
}

export function humanSummary(store: Store, batchId: string | null): HumanSummary {
  const rows = store.db
    .prepare(
      `SELECT rt.rater, rt.item_key, rt.naturalness, rt.pronunciation, rt.correctness,
              rt.instruction_following, rt.emotional_fit, rt.picked_best, rt.language_ok,
              t.provider, r.case_id, r.batch_id
         FROM ratings rt
         JOIN turns t ON t.id = rt.turn_id
         LEFT JOIN runs r ON r.id = t.run_id
        ${batchId ? 'WHERE r.batch_id = ?' : ''}`,
    )
    .all(...(batchId ? [batchId] : [])) as unknown as SummaryRow[];

  const providers = [...new Set(rows.map((r) => r.provider))];
  const specs = new Map<string, ReturnType<Store['getCase']>>();
  const specOf = (id: string) =>
    specs.has(id) ? specs.get(id)! : (specs.set(id, store.getCase(id)), specs.get(id)!);
  const slice = (pick: (id: string) => string | undefined) => {
    const out: HumanSummary['byCategory'] = {};
    for (const p of providers) {
      const groups = new Map<string, SummaryRow[]>();
      for (const r of rows.filter((x) => x.provider === p && x.case_id)) {
        const k = pick(r.case_id!);
        if (k) (groups.get(k) ?? groups.set(k, []).get(k)!).push(r);
      }
      out[p] = Object.fromEntries([...groups].map(([k, v]) => [k, humanCell(v)]));
    }
    return out;
  };
  return {
    batchId,
    overall: Object.fromEntries(
      providers.map((p) => [p, humanCell(rows.filter((r) => r.provider === p))]),
    ),
    byCategory: slice((id) => specOf(id)?.category),
    byLanguage: slice((id) => specOf(id)?.language),
  };
}
