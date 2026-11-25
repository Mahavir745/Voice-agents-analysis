import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  INPUT_RATE,
  encodeWav,
  float32ToInt16,
  type BenchConfig,
  type ProviderId,
  type SessionConfig,
  type TestCaseSpec,
} from '@bakeoff/shared';
import { Store } from '../db/store';
import { MockProvider, type MockOptions } from '../providers/mock';
import { saveCaseAudio } from '../testcases';
import { BenchRunner } from './runner';

/** 200 ms lead-in, 800 ms of tone, 300 ms tail. */
function wav(): Uint8Array {
  const n = (ms: number) => Math.round((INPUT_RATE * ms) / 1000);
  const f = new Float32Array(n(1300));
  for (let i = 0; i < n(800); i++)
    f[n(200) + i] = 0.3 * Math.sin((2 * Math.PI * 300 * i) / INPUT_RATE);
  return encodeWav(float32ToInt16(f), INPUT_RATE);
}

const mkCase = (id: string, extra: Partial<TestCaseSpec> = {}, turns = 1): TestCaseSpec => ({
  id,
  category: 'custom',
  language: 'en',
  turns: Array.from({ length: turns }, (_, i) => ({ text: `turn ${i + 1}` })),
  expectedIntent: 'test',
  ...extra,
});

describe('BenchRunner (mock providers, real-time paced)', () => {
  let dir: string;
  let store: Store;

  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'bakeoff-bench-'));
    store = new Store(dir, path.join(dir, 'audio'), ':memory:');
    const withAudio = (spec: TestCaseSpec) => {
      store.upsertCase(spec, 'custom');
      spec.turns.forEach((_, i) => saveCaseAudio(store, spec.id, 'turn', i + 1, wav()));
      if (spec.interrupt) saveCaseAudio(store, spec.id, 'interrupt', 0, wav());
    };
    withAudio(mkCase('one'));
    withAudio(mkCase('two-turn', {}, 2));
    withAudio(mkCase('tool', { expectTool: { name: 'get_weather', args: { city: 'Mumbai' } } }));
    withAudio(mkCase('barge', { interrupt: { text: 'stop', afterMs: 300 } }));
    store.upsertCase(mkCase('no-audio'), 'custom'); // no clips on purpose
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const target = (provider: ProviderId = 'mock') => ({
    provider,
    model: 'mock-1',
    voice: 'synthetic',
  });
  const cfg = (over: Partial<BenchConfig>): BenchConfig => ({
    caseIds: ['one'],
    targets: [target()],
    repeats: 1,
    vad: 'push-to-talk',
    silenceMs: 300,
    systemPrompt: 'test',
    concurrency: 4,
    maxRetries: 1,
    ...over,
  });
  const fastMock =
    (o: MockOptions = {}) =>
    () =>
      new MockProvider({ replyDelayMs: 100, jitterMs: 10, replyMs: 400, ...o });
  const runner = (opts: ConstructorParameters<typeof BenchRunner>[1] = {}) =>
    new BenchRunner(store, { providerFactory: fastMock(), retryBaseMs: 10, ...opts });

  it('runs case x provider x repeat, links turns to runs, and reports progress', async () => {
    const r = runner();
    const res = r.start(
      cfg({
        caseIds: ['one', 'two-turn'],
        repeats: 2,
        targets: [target('mock'), target('openai')],
      }),
    );
    expect(res.total).toBe(8);
    const p = await r.whenDone(res.batchId);
    expect(p.status).toBe('done');
    expect(p).toMatchObject({ total: 8, done: 8, failed: 0, running: 0 });
    expect(p.perProvider.mock).toMatchObject({ total: 4, done: 4 });
    expect(p.perProvider.openai).toMatchObject({ total: 4, done: 4 });

    const runs = r.runs(res.batchId)!;
    const multi = runs.filter((x) => x.caseId === 'two-turn');
    expect(multi.every((x) => x.turns.length === 2)).toBe(true);
    expect(runs.filter((x) => x.caseId === 'one').every((x) => x.turns.length === 1)).toBe(true);
    for (const run of runs) {
      for (const t of run.turns) {
        expect(t.t0Source).toBe('file-reference');
        expect(t.ttfbMs!).toBeGreaterThan(0);
        expect(t.emptyResponse).toBe(false);
      }
    }
    // Persisted: every turn row carries its run id; runs are marked done.
    const rows = store.db
      .prepare('SELECT run_id, COUNT(*) AS n FROM turns WHERE run_id IS NOT NULL GROUP BY run_id')
      .all() as { run_id: string; n: number }[];
    expect(rows).toHaveLength(8);
    expect(
      store.db
        .prepare("SELECT COUNT(*) AS n FROM runs WHERE batch_id = ? AND status = 'done'")
        .get(res.batchId),
    ).toEqual({ n: 8 });
    expect(store.db.prepare('SELECT status FROM batches WHERE id = ?').get(res.batchId)).toEqual({
      status: 'done',
    });
  }, 60000);

  it('leaves out cases without audio and says why', () => {
    const r = runner();
    const res = r.start(cfg({ caseIds: ['one', 'no-audio', 'ghost'] }));
    expect(res.total).toBe(1);
    expect(res.skipped).toEqual([
      { caseId: 'no-audio', reason: 'no audio for turn 1' },
      { caseId: 'ghost', reason: 'unknown case' },
    ]);
    expect(() => r.start(cfg({ caseIds: ['no-audio'] }))).toThrow(/audio/);
  });

  it('retries with backoff after a connection failure and then succeeds', async () => {
    const flaky = { n: 1 };
    const r = runner({
      providerFactory: () =>
        new (class extends MockProvider {
          override async connect(c: SessionConfig) {
            if (flaky.n-- > 0) throw new Error('connection refused');
            return super.connect(c);
          }
        })({ replyDelayMs: 100, jitterMs: 10, replyMs: 400 }),
    });
    const res = r.start(cfg({ maxRetries: 2 }));
    const p = await r.whenDone(res.batchId);
    expect(p).toMatchObject({ done: 1, failed: 0 });
    expect(p.perProvider.mock!.retries).toBe(1);
    expect(r.runs(res.batchId)![0]).toMatchObject({ status: 'done', attempts: 2 });
  }, 30000);

  it('gives up after maxRetries and counts the failure per provider; other runs are unaffected', async () => {
    const r = runner({
      providerFactory: (id) =>
        id === 'openai'
          ? new (class extends MockProvider {
              override async connect(): Promise<void> {
                throw new Error('socket hang up');
              }
            })()
          : new MockProvider({ replyDelayMs: 100, jitterMs: 10, replyMs: 400 }),
    });
    const res = r.start(cfg({ targets: [target('mock'), target('openai')], maxRetries: 2 }));
    const p = await r.whenDone(res.batchId);
    expect(p.perProvider.mock).toMatchObject({ done: 1, failed: 0 });
    expect(p.perProvider.openai).toMatchObject({ done: 0, failed: 1, retries: 2 });
    const bad = r.runs(res.batchId)!.find((x) => x.provider === 'openai')!;
    expect(bad).toMatchObject({ status: 'failed', attempts: 3 });
    expect(bad.error).toMatch(/socket hang up/);
    expect(p.recentErrors[0]).toMatch(/openai \/ one: .*socket hang up/);
  }, 30000);

  it('does not retry configuration errors like a missing key', async () => {
    const r = runner({
      providerFactory: () =>
        new (class extends MockProvider {
          override async connect(): Promise<void> {
            throw new Error('OPENAI_API_KEY is not set (add it to .env and restart).');
          }
        })(),
    });
    const res = r.start(cfg({ maxRetries: 3 }));
    await r.whenDone(res.batchId);
    expect(r.runs(res.batchId)![0]).toMatchObject({ status: 'failed', attempts: 1 });
  });

  it('marks tool-calling cases unsupported for providers without tool support', async () => {
    const r = runner();
    const res = r.start(cfg({ caseIds: ['tool'], targets: [target('mock'), target('sarvam')] }));
    const p = await r.whenDone(res.batchId);
    expect(p.perProvider.sarvam).toMatchObject({ unsupported: 1, failed: 0, done: 0 });
    expect(p.perProvider.mock).toMatchObject({ done: 1 });
    expect(r.runs(res.batchId)!.find((x) => x.provider === 'sarvam')!.error).toMatch(
      /tool calling/,
    );
  }, 30000);

  it('respects the per-provider concurrency cap', async () => {
    let active = 0;
    let max = 0;
    const r = runner({
      limits: { mock: 2 },
      providerFactory: () =>
        new (class extends MockProvider {
          override async connect(c: SessionConfig) {
            active++;
            max = Math.max(max, active);
            return super.connect(c);
          }
          override async close() {
            active--;
            return super.close();
          }
        })({ replyDelayMs: 100, jitterMs: 10, replyMs: 400 }),
    });
    const res = r.start(cfg({ repeats: 6, concurrency: 8 }));
    const p = await r.whenDone(res.batchId);
    expect(p.done).toBe(6);
    expect(max).toBe(2);
  }, 60000);

  it('cancel stops pending runs and finishes the batch as cancelled', async () => {
    const r = runner();
    const res = r.start(cfg({ repeats: 6, concurrency: 1 }));
    await new Promise((x) => setTimeout(x, 400));
    expect(r.cancel(res.batchId)).toBe(true);
    const p = await r.whenDone(res.batchId);
    expect(p.status).toBe('cancelled');
    const statuses = r.runs(res.batchId)!.map((x) => x.status);
    expect(statuses.filter((s) => s === 'cancelled').length).toBeGreaterThanOrEqual(4);
    expect(statuses).not.toContain('pending');
    expect(statuses).not.toContain('running');
  }, 30000);

  it('interruption case: barges in over the reply, then measures the reply to the interruption', async () => {
    const r = runner({ providerFactory: fastMock({ replyMs: 2500 }) });
    const res = r.start(cfg({ caseIds: ['barge'], vad: 'server' }));
    const p = await r.whenDone(res.batchId, 45000);
    expect(p).toMatchObject({ done: 1, failed: 0 });
    const turns = r.runs(res.batchId)![0]!.turns;
    expect(turns).toHaveLength(2);
    expect(turns[0]).toMatchObject({ interrupted: true });
    expect(turns[0]!.interruptMs).not.toBeNull();
    expect(turns[0]!.interruptMs!).toBeLessThan(1500);
    expect(turns[1]!.t0Source).toBe('file-reference');
    expect(turns[1]!.ttfbMs!).toBeGreaterThan(0);
  }, 60000);
});
