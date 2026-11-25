import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  RATING_CRITERIA,
  type BenchConfig,
  type RatingItem,
  type RatingScores,
  type TurnMetrics,
} from '@bakeoff/shared';
import { Store } from './db/store';
import { bootstrapMeanCi } from './metrics/stats';
import {
  blindText,
  buildItems,
  humanSummary,
  nextItem,
  resolveAudio,
  submitRating,
} from './rating';
import { saveCaseAudio } from './testcases';

const PROVIDERS = ['openai', 'gemini', 'sarvam'] as const;

let dir: string;
let store: Store;
let batch: string;

const metrics = (provider: string, over: Partial<TurnMetrics> = {}): TurnMetrics => ({
  turnIndex: 1,
  provider: provider as TurnMetrics['provider'],
  model: `${provider}-model`,
  ttfbMs: 700,
  totalMs: 2500,
  replyAudioMs: 1000,
  interruptMs: null,
  breakdown: {},
  t0Source: 'file-reference',
  interrupted: false,
  emptyResponse: false,
  error: null,
  usage: null,
  toolCalls: [],
  costUsd: 0.01,
  transcriptIn: '',
  transcriptOut: `${provider} says hello`,
  inputAudioFile: null,
  outputAudioFile: null,
  ...over,
});

/** A benchmark batch: one case, `repeats` repeats, every provider produced audio. */
function seed(
  opts: { repeats?: number; providers?: readonly string[]; noAudio?: string[] } = {},
): void {
  store.upsertCase(
    {
      id: 'hi1',
      category: 'hindi_qa',
      language: 'hi',
      turns: [{ text: 'भारत की राजधानी क्या है?' }],
      expectedIntent: 'capital of India',
      notes: 'New Delhi',
    },
    'custom',
  );
  const wav = new Int16Array(16000);
  saveCaseAudio(store, 'hi1', 'turn', 1, new Uint8Array(encode(wav)));
  batch = store.createBatch({ caseIds: ['hi1'] } as BenchConfig, 0);
  for (let rep = 0; rep < (opts.repeats ?? 1); rep++) {
    for (const p of opts.providers ?? PROVIDERS) {
      const run = store.createRun(batch, 'hi1', p, `${p}-model`, rep);
      const file = opts.noAudio?.includes(p)
        ? null
        : store.saveAudio(`out-${p}`, new Int16Array(2400), 24000);
      store.saveTurn('s', metrics(p, { outputAudioFile: file }), run);
    }
  }
}

import { encodeWav } from '@bakeoff/shared';
const encode = (s: Int16Array) => encodeWav(s, 16000);

const scores = (n: number, wrongLanguage = false): RatingScores => ({
  ...(Object.fromEntries(RATING_CRITERIA.map((c) => [c, n])) as Record<
    (typeof RATING_CRITERIA)[number],
    number
  >),
  wrongLanguage,
});

function rateAll(rater: string, item: RatingItem, byLabel: Record<string, number>, best: string) {
  const sc: Record<string, RatingScores> = {};
  for (const o of item.options) sc[o.token] = scores(byLabel[o.label] ?? 3);
  const bestToken = item.options.find((o) => o.label === best)!.token;
  return submitRating(store, { rater, itemKey: item.key, scores: sc, bestToken });
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'bakeoff-rate-'));
  store = new Store(dir, path.join(dir, 'audio'), ':memory:');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('blind rating: nothing identifies a provider before submit', () => {
  it('serves anonymous options with opaque audio URLs and shuffles the order per rater', () => {
    seed();
    const item = nextItem(store, 'Asha', batch).item!;
    expect(item.options).toHaveLength(3);
    expect(item.options.map((o) => o.label)).toEqual(['Option 1', 'Option 2', 'Option 3']);
    const wire = JSON.stringify(item);
    for (const leak of ['openai', 'gemini', 'sarvam', 'out-', '.wav', 'model']) {
      expect(wire, `leaked "${leak}"`).not.toContain(leak);
    }
    expect(item.options.every((o) => /^\/api\/rating\/audio\/[0-9a-f]{18}$/.test(o.audioUrl))).toBe(
      true,
    );
    expect(item.question).toBe('भारत की राजधानी क्या है?');

    // Same rater, same item: stable tokens and order (a page reload must not reshuffle).
    expect(nextItem(store, 'Asha', batch).item).toEqual(item);

    // Different raters see different orders (checked over many raters; 3! = 6 orders).
    const orders = new Set<string>();
    for (let i = 0; i < 14; i++) {
      const it = nextItem(store, `rater${i}`, batch).item!;
      const reveal = rateAll(`rater${i}`, it, {}, 'Option 1').reveal;
      orders.add(reveal.map((r) => r.provider).join(','));
    }
    expect(orders.size).toBeGreaterThan(1);
  });

  it('resolves tokens to files without exposing file names, and rejects unknown tokens', () => {
    seed();
    const item = nextItem(store, 'Asha', batch).item!;
    const file = resolveAudio(store, item.options[0]!.audioUrl.split('/').pop()!)!;
    expect(existsSync(file)).toBe(true);
    const input = resolveAudio(store, item.inputUrl.split('/').pop()!)!;
    expect(path.basename(input)).toBe('hi1.t1.wav');
    expect(resolveAudio(store, 'deadbeefdeadbeef00')).toBeNull();
    expect(resolveAudio(store, '../../etc/passwd')).toBeNull();
  });

  it('skips items where fewer than two providers produced audio', () => {
    seed({ noAudio: ['gemini', 'sarvam'] });
    expect(buildItems(store, batch)).toHaveLength(0);
    expect(nextItem(store, 'Asha', batch)).toEqual({
      item: null,
      progress: { rated: 0, total: 0 },
    });
  });
});

describe('submit and reveal', () => {
  it('stores one row per option, reveals providers only now, and advances progress', () => {
    seed({ repeats: 2 });
    const first = nextItem(store, 'Asha', batch);
    expect(first.progress).toEqual({ rated: 0, total: 2 });
    const res = rateAll(
      'Asha',
      first.item!,
      { 'Option 1': 5, 'Option 2': 2, 'Option 3': 3 },
      'Option 1',
    );
    expect(res.progress).toEqual({ rated: 1, total: 2 });
    expect(res.reveal.map((r) => r.label)).toEqual(['Option 1', 'Option 2', 'Option 3']);
    expect(new Set(res.reveal.map((r) => r.provider))).toEqual(new Set(PROVIDERS));
    expect(res.reveal[0]).toMatchObject({ ttfbMs: 700, totalMs: 2500, costUsd: 0.01 });

    const rows = store.db.prepare('SELECT * FROM ratings WHERE rater = ?').all('Asha') as {
      picked_best: number;
      naturalness: number;
      item_key: string;
    }[];
    expect(rows).toHaveLength(3);
    expect(rows.filter((r) => r.picked_best)).toHaveLength(1);
    expect(rows.find((r) => r.picked_best)!.naturalness).toBe(5);

    // Next item is a different one; after the last, the queue is empty.
    const second = nextItem(store, 'Asha', batch);
    expect(second.item!.key).not.toBe(first.item!.key);
    rateAll('Asha', second.item!, {}, 'Option 2');
    expect(nextItem(store, 'Asha', batch)).toEqual({
      item: null,
      progress: { rated: 2, total: 2 },
    });
    // Another rater still has everything to do.
    expect(nextItem(store, 'Ravi', batch).progress).toEqual({ rated: 0, total: 2 });
  });

  it('re-rating replaces the previous rating by the same rater', () => {
    seed();
    const item = nextItem(store, 'Asha', batch).item!;
    rateAll('Asha', item, {}, 'Option 1');
    rateAll('Asha', item, {}, 'Option 2');
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM ratings').get()).toEqual({ n: 3 });
    expect(
      store.db.prepare('SELECT COUNT(*) AS n FROM ratings WHERE picked_best = 1').get(),
    ).toEqual({ n: 1 });
  });

  it('validates scores, completeness, the best pick, the rater name, and unknown items', () => {
    seed();
    const item = nextItem(store, 'Asha', batch).item!;
    const t = item.options.map((o) => o.token);
    const ok = Object.fromEntries(t.map((k) => [k, scores(4)]));
    const submit = (over: object) =>
      submitRating(store, {
        rater: 'Asha',
        itemKey: item.key,
        scores: ok,
        bestToken: t[0]!,
        ...over,
      });

    expect(() => submit({ scores: { [t[0]!]: scores(4) } })).toThrow(/every option/);
    expect(() => submit({ scores: { ...ok, [t[1]!]: { ...scores(4), naturalness: 6 } } })).toThrow(
      /1 to 5/,
    );
    expect(() =>
      submit({ scores: { ...ok, [t[1]!]: { ...scores(4), correctness: 2.5 } } }),
    ).toThrow(/whole numbers/);
    expect(() => submit({ bestToken: 'nope' })).toThrow(/best option/);
    expect(() => submit({ rater: '  ' })).toThrow(/Name must be/);
    expect(() => submit({ itemKey: 'b:x:y:0:1' })).toThrow(/Unknown item/);
    // Another rater cannot submit against Asha's tokens.
    expect(() =>
      submitRating(store, { rater: 'Ravi', itemKey: item.key, scores: ok, bestToken: t[0]! }),
    ).toThrow(/Unknown item/);
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM ratings').get()).toEqual({ n: 0 });
  });

  it('"Delete all data" also removes ratings and anonymous option handles', () => {
    seed();
    rateAll('Asha', nextItem(store, 'Asha', batch).item!, {}, 'Option 1');
    store.wipeAll();
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM ratings').get()).toEqual({ n: 0 });
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM rating_options').get()).toEqual({ n: 0 });
  });
});

describe('humanSummary', () => {
  it('averages per provider with sample sizes, best-pick rate, language flags and a CI', () => {
    seed({ repeats: 6 });
    for (const rater of ['A', 'B']) {
      for (;;) {
        const { item } = nextItem(store, rater, batch);
        if (!item) break;
        const sc: Record<string, RatingScores> = {};
        for (const o of item.options) sc[o.token] = scores(3);
        // The rater secretly prefers whichever option is OpenAI: find it through the DB (test only).
        const turn = store.db.prepare(
          'SELECT t.provider FROM rating_options ro JOIN turns t ON t.id = ro.turn_id WHERE ro.token = ?',
        );
        let best = item.options[0]!.token;
        for (const o of item.options) {
          const prov = (turn.get(o.token) as { provider: string }).provider;
          if (prov === 'openai') {
            best = o.token;
            sc[o.token] = scores(5);
          }
          if (prov === 'sarvam') sc[o.token] = scores(2, true);
        }
        submitRating(store, { rater, itemKey: item.key, scores: sc, bestToken: best });
      }
    }
    const s = humanSummary(store, batch);
    const o = s.overall.openai!;
    expect(o).toMatchObject({
      ratings: 12,
      raters: 2,
      items: 6,
      bestPicks: 12,
      bestRate: 1,
      enough: true,
    });
    expect(o.overallMean).toBe(5);
    expect(o.mean.pronunciation).toBe(5);
    expect(s.overall.gemini!.overallMean).toBe(3);
    expect(s.overall.gemini!.bestRate).toBe(0);
    expect(s.overall.sarvam!.overallMean).toBe(2);
    expect(s.overall.sarvam!.wrongLanguageRate).toBe(1);
    expect(o.wrongLanguageRate).toBe(0);
    expect(s.overall.gemini!.overallCi![0]).toBeLessThanOrEqual(3);
    expect(s.overall.gemini!.overallCi![1]).toBeGreaterThanOrEqual(3);
    expect(s.byCategory.openai!.hindi_qa!.ratings).toBe(12);
    expect(s.byLanguage.sarvam!.hi!.overallMean).toBe(2);
  });

  it('flags small samples', () => {
    seed();
    rateAll('Asha', nextItem(store, 'Asha', batch).item!, {}, 'Option 1');
    expect(humanSummary(store, batch).overall.openai!.enough).toBe(false);
  });
});

describe('bootstrapMeanCi', () => {
  it('is deterministic, brackets the mean, and is null for a single value', () => {
    const v = [1, 2, 3, 4, 5, 3, 4, 2, 5, 3];
    const a = bootstrapMeanCi(v)!;
    expect(bootstrapMeanCi(v)).toEqual(a);
    expect(a[0]).toBeLessThan(3.2);
    expect(a[1]).toBeGreaterThan(3.2);
    expect(bootstrapMeanCi([4])).toBeNull();
    expect(bootstrapMeanCi([4, 4, 4])).toEqual([4, 4]);
  });
});

describe('blindText', () => {
  it('masks vendor and product names in reply text', () => {
    expect(blindText('I am Gemini, trained by Google.')).toBe(
      'I am [name hidden], trained by [name hidden].',
    );
    expect(blindText('This is ChatGPT (gpt-realtime-2.1) from OpenAI')).toBe(
      'This is [name hidden] ([name hidden]) from [name hidden]',
    );
    expect(blindText('मैं Sarvam का सहायक हूँ')).toBe('मैं [name hidden] का सहायक हूँ');
    expect(blindText('Hello there')).toBe('Hello there');
    expect(blindText(null)).toBeNull();
  });
});
