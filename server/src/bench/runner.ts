import {
  INPUT_RATE,
  type BenchConfig,
  type BenchProgress,
  type BenchRunInfo,
  type BenchTarget,
  type ProviderId,
  type RunStatus,
  type ServerMsg,
  type SessionConfig,
  type TestCaseSpec,
  type TurnMetrics,
} from '@bakeoff/shared';
import { Channel } from '../channel';
import type { Store } from '../db/store';
import { prepareStream, streamFrames } from '../playback';
import type { VoiceProvider } from '../providers/types';
import { interruptFile, loadCaseClip, turnFile, type CaseClip } from '../testcases';
import { safeError } from '../util/redact';

/** Max simultaneous runs per provider: stays under each vendor's documented concurrency limits. */
const DEFAULT_LIMITS: Record<string, number> = { mock: 8, openai: 4, gemini: 4, sarvam: 4 };
/** Adapters that cannot answer the fake tool: those cases are marked unsupported, not failed. */
const NO_TOOLS = new Set<ProviderId>(['sarvam']);
const NO_RETRY = /(is not set|rejected the API key|credits are exhausted|Unknown model)/i;

export interface RunnerOptions {
  providerFactory?: (id: ProviderId) => VoiceProvider;
  limits?: Record<string, number>;
  retryBaseMs?: number;
}

interface Job {
  runId: string;
  caseSpec: TestCaseSpec;
  target: BenchTarget;
  repeat: number;
  status: RunStatus;
  attempts: number;
  error: string | null;
  turns: TurnMetrics[];
}

interface Batch {
  id: string;
  cfg: BenchConfig;
  jobs: Job[];
  startedAt: string;
  cancelled: boolean;
  finished: boolean;
  active: number;
  activeBy: Map<string, number>;
  retries: Map<string, number>;
  recentErrors: string[];
  streamState: { cancelled: boolean };
  /** Called when something may have freed capacity or finished. */
  pump: () => void;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface StartResult {
  batchId: string;
  total: number;
  /** Cases left out because audio is missing for some turn. */
  skipped: { caseId: string; reason: string }[];
}

/**
 * Runs the whole suite: case x provider x repeat, with an overall and a per-provider concurrency
 * cap, retry with exponential backoff, and real-time paced input identical for every provider.
 */
export class BenchRunner {
  private batches = new Map<string, Batch>();

  constructor(
    private readonly store: Store,
    private readonly opts: RunnerOptions = {},
  ) {}

  start(raw: BenchConfig): StartResult {
    const cfg: BenchConfig = {
      ...raw,
      repeats: Math.min(10, Math.max(1, Math.round(raw.repeats || 3))),
      concurrency: Math.min(16, Math.max(1, Math.round(raw.concurrency || 3))),
      maxRetries: Math.min(5, Math.max(0, Math.round(raw.maxRetries ?? 2))),
    };
    if (cfg.targets.length === 0) throw new Error('Pick at least one provider');
    if (cfg.caseIds.length === 0) throw new Error('Pick at least one test case');

    const skipped: StartResult['skipped'] = [];
    const cases: TestCaseSpec[] = [];
    for (const id of cfg.caseIds) {
      const spec = this.store.getCase(id);
      if (!spec) {
        skipped.push({ caseId: id, reason: 'unknown case' });
        continue;
      }
      const missing = spec.turns.findIndex(
        (_, i) => !loadCaseClip(this.store, turnFile(id, i + 1)),
      );
      if (missing >= 0) {
        skipped.push({ caseId: id, reason: `no audio for turn ${missing + 1}` });
        continue;
      }
      if (spec.interrupt && !loadCaseClip(this.store, interruptFile(id))) {
        skipped.push({ caseId: id, reason: 'no audio for the interrupting clip' });
        continue;
      }
      cases.push(spec);
    }
    if (cases.length === 0) throw new Error('None of the selected cases has audio yet');

    // Interleave providers (repeat -> case -> provider) so network conditions are shared fairly.
    const plan: { spec: TestCaseSpec; target: BenchTarget; repeat: number }[] = [];
    for (let r = 0; r < cfg.repeats; r++)
      for (const spec of cases)
        for (const target of cfg.targets) plan.push({ spec, target, repeat: r });

    const batchId = this.store.createBatch(cfg, plan.length);
    const batch: Batch = {
      id: batchId,
      cfg,
      startedAt: new Date().toISOString(),
      cancelled: false,
      finished: false,
      active: 0,
      activeBy: new Map(),
      retries: new Map(),
      recentErrors: [],
      streamState: { cancelled: false },
      pump: () => {},
      jobs: plan.map((p) => ({
        runId: this.store.createRun(
          batchId,
          p.spec.id,
          p.target.provider,
          p.target.model,
          p.repeat,
        ),
        caseSpec: p.spec,
        target: p.target,
        repeat: p.repeat,
        status: 'pending',
        attempts: 0,
        error: null,
        turns: [],
      })),
    };
    this.batches.set(batchId, batch);
    batch.pump = () => this.pump(batch);
    this.pump(batch);
    return { batchId, total: plan.length, skipped };
  }

  cancel(id: string): boolean {
    const b = this.batches.get(id);
    if (!b) return false;
    b.cancelled = true;
    b.streamState.cancelled = true;
    for (const j of b.jobs) {
      if (j.status === 'pending') this.setStatus(j, 'cancelled', null);
    }
    this.pump(b);
    return true;
  }

  progress(id: string): BenchProgress | null {
    const b = this.batches.get(id);
    if (!b) return null;
    const per: BenchProgress['perProvider'] = {};
    let done = 0;
    let failed = 0;
    let unsupported = 0;
    let running = 0;
    for (const j of b.jobs) {
      const p = (per[j.target.provider] ??= {
        total: 0,
        done: 0,
        failed: 0,
        unsupported: 0,
        retries: 0,
        turnErrors: 0,
      });
      p.total++;
      if (j.status === 'done') {
        p.done++;
        done++;
      } else if (j.status === 'failed') {
        p.failed++;
        failed++;
      } else if (j.status === 'unsupported') {
        p.unsupported++;
        unsupported++;
      } else if (j.status === 'running') running++;
      p.turnErrors += j.turns.filter((t) => t.error || t.emptyResponse).length;
    }
    for (const [prov, n] of b.retries) if (per[prov]) per[prov].retries = n;
    return {
      id,
      status: b.finished ? (b.cancelled ? 'cancelled' : 'done') : 'running',
      total: b.jobs.length,
      done,
      failed,
      unsupported,
      running,
      perProvider: per,
      recentErrors: b.recentErrors.slice(-8),
      startedAt: b.startedAt,
    };
  }

  runs(id: string): BenchRunInfo[] | null {
    const b = this.batches.get(id);
    if (!b) return null;
    return b.jobs.map((j) => ({
      id: j.runId,
      caseId: j.caseSpec.id,
      provider: j.target.provider,
      model: j.target.model,
      repeat: j.repeat,
      status: j.status,
      attempts: j.attempts,
      error: j.error,
      turns: j.turns,
    }));
  }

  /** Batches started in this server session, newest first (for the rating page's batch picker). */
  list(): { id: string; startedAt: string; total: number; status: string }[] {
    return [...this.batches.values()]
      .map((b) => ({
        id: b.id,
        startedAt: b.startedAt,
        total: b.jobs.length,
        status: this.progress(b.id)!.status,
      }))
      .reverse();
  }

  /** Resolves when the batch has finished (used by tests). */
  async whenDone(id: string, timeoutMs = 60000): Promise<BenchProgress> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const p = this.progress(id);
      if (!p) throw new Error('unknown batch');
      if (p.status !== 'running') return p;
      if (Date.now() > end) throw new Error('batch did not finish in time');
      await sleep(25);
    }
  }

  // ---- scheduling ------------------------------------------------------------------------

  private setStatus(j: Job, status: RunStatus, error: string | null): void {
    j.status = status;
    j.error = error;
    this.store.updateRun(j.runId, status, j.attempts, error);
  }

  private pump(b: Batch): void {
    const limits = { ...DEFAULT_LIMITS, ...this.opts.limits };
    for (const job of b.jobs) {
      if (b.active >= b.cfg.concurrency) break;
      if (job.status !== 'pending' || b.cancelled) continue;
      const prov = job.target.provider;
      if ((b.activeBy.get(prov) ?? 0) >= (limits[prov] ?? 4)) continue;

      if (job.caseSpec.expectTool && NO_TOOLS.has(prov)) {
        this.setStatus(job, 'unsupported', `${prov} adapter does not support tool calling`);
        continue;
      }
      b.active++;
      b.activeBy.set(prov, (b.activeBy.get(prov) ?? 0) + 1);
      this.setStatus(job, 'running', null);
      void this.execute(b, job).finally(() => {
        b.active--;
        b.activeBy.set(prov, (b.activeBy.get(prov) ?? 1) - 1);
        this.pump(b);
      });
    }
    if (
      !b.finished &&
      b.active === 0 &&
      b.jobs.every((j) => j.status !== 'pending' && j.status !== 'running')
    ) {
      b.finished = true;
      this.store.setBatchStatus(b.id, b.cancelled ? 'cancelled' : 'done');
    }
  }

  private async execute(b: Batch, job: Job): Promise<void> {
    const attempts = b.cfg.maxRetries + 1;
    let lastError = 'unknown error';
    for (let a = 1; a <= attempts; a++) {
      if (b.cancelled) return this.setStatus(job, 'cancelled', null);
      job.attempts = a;
      this.store.deleteRunTurns(job.runId);
      job.turns = [];
      try {
        job.turns = await this.runOnce(b, job);
        return this.setStatus(job, 'done', null);
      } catch (e) {
        lastError = safeError(e);
        if (b.cancelled) return this.setStatus(job, 'cancelled', null);
        if (NO_RETRY.test(lastError)) break;
        if (a < attempts) {
          b.retries.set(job.target.provider, (b.retries.get(job.target.provider) ?? 0) + 1);
          await sleep((this.opts.retryBaseMs ?? 1000) * 2 ** (a - 1)); // exponential backoff
        }
      }
    }
    b.recentErrors.push(`${job.target.provider} / ${job.caseSpec.id}: ${lastError}`);
    this.setStatus(job, 'failed', lastError);
  }

  // ---- one run (one provider, one case, one repeat) --------------------------------------

  private async runOnce(b: Batch, job: Job): Promise<TurnMetrics[]> {
    const spec = job.caseSpec;
    const target = job.target;
    const cfg = b.cfg;
    const turns: TurnMetrics[] = [];
    let fatal: string | null = null;
    let waiter: { resolve: (m: TurnMetrics) => void; reject: (e: Error) => void } | null = null;
    const queue: TurnMetrics[] = []; // turn results that arrived before anyone waited

    const onMsg = (m: ServerMsg) => {
      if (m.type === 'turn_metrics') {
        turns.push(m.metrics);
        if (waiter) {
          const w = waiter;
          waiter = null;
          w.resolve(m.metrics);
        } else queue.push(m.metrics);
      } else if (m.type === 'error' && m.fatal) {
        fatal = m.message;
        if (waiter) {
          const w = waiter;
          waiter = null;
          w.reject(new Error(m.message));
        }
      }
    };
    const nextTurn = (timeoutMs: number): Promise<TurnMetrics> => {
      if (fatal) return Promise.reject(new Error(fatal));
      const ready = queue.shift();
      if (ready) return Promise.resolve(ready);
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => {
          waiter = null;
          reject(new Error('Timed out waiting for the reply'));
        }, timeoutMs);
        waiter = {
          resolve: (m) => (clearTimeout(t), resolve(m)),
          reject: (e) => (clearTimeout(t), reject(e)),
        };
      });
    };

    const channel = new Channel(this.store, { json: onMsg }, b.id, {
      runId: job.runId,
      providerFactory: this.opts.providerFactory,
    });
    const sessionCfg: SessionConfig = {
      provider: target.provider,
      model: target.model,
      voice: target.voice,
      language: spec.language,
      systemPrompt: cfg.systemPrompt,
      vad: cfg.vad,
      silenceMs: cfg.silenceMs,
      tools: !!spec.expectTool,
    };
    const ctx: TurnCtx = {
      channel,
      vad: cfg.vad,
      state: b.streamState,
      nextTurn,
      timeout: cfg.turnTimeoutMs ?? 45000,
    };

    try {
      if (!(await channel.start(sessionCfg))) throw new Error(fatal ?? 'Could not connect');
      for (let i = 0; i < spec.turns.length; i++) {
        if (ctx.state.cancelled) throw new Error('cancelled');
        const clip = loadCaseClip(this.store, turnFile(spec.id, i + 1))!;
        const last = i === spec.turns.length - 1;
        if (last && spec.interrupt) await this.playWithInterrupt(ctx, clip, spec);
        else await this.playTurn(ctx, clip);
        if (!last) await sleep(500); // natural gap between conversational turns
      }
    } finally {
      await channel.stop();
    }
    return turns;
  }

  /** Streams one clip and waits for the provider's turn result. */
  private async playTurn(ctx: TurnCtx, clip: CaseClip): Promise<void> {
    const { result } = await this.sendClip(ctx, clip);
    await result;
  }

  /** Streams a clip (T0 known offline) and returns the promise of the turn result. */
  private async sendClip(ctx: TurnCtx, clip: CaseClip): Promise<{ result: Promise<TurnMetrics> }> {
    const stream = prepareStream(clip.samples, clip.speechEndMs, ctx.vad);
    const start = performance.now() + 50;
    ctx.channel.setT0(start + (clip.speechEndMs ?? clip.durationMs), 'file-reference');
    const result = ctx.nextTurn(Math.round((stream.length / INPUT_RATE) * 1000) + ctx.timeout);
    result.catch(() => {}); // surfaced when awaited; avoids an unhandled rejection while streaming
    await streamFrames(stream, [ctx.channel], { start, state: ctx.state });
    if (ctx.vad === 'push-to-talk') ctx.channel.commit(performance.now());
    return { result }; // wrapped: returning a bare promise from an async function would await it
  }

  /**
   * Barge-in: once the agent has been speaking for `afterMs`, play the interrupting clip over it.
   * The reply to that clip is a second turn, measured against the interrupting clip's speech end.
   * If the agent finishes before the interruption is due, the case degrades to a normal turn.
   */
  private async playWithInterrupt(ctx: TurnCtx, clip: CaseClip, spec: TestCaseSpec): Promise<void> {
    const afterMs = spec.interrupt!.afterMs;
    const { result: first } = await this.sendClip(ctx, clip);
    let firstDone = false;
    first.then(
      () => (firstDone = true),
      () => (firstDone = true),
    );

    let speakingSince: number | null = null;
    let barge = false;
    const deadline = performance.now() + ctx.timeout;
    while (!firstDone && performance.now() < deadline && !ctx.state.cancelled) {
      if (ctx.channel.agentSpeaking) {
        speakingSince ??= performance.now();
        if (performance.now() - speakingSince >= afterMs) {
          barge = true;
          break;
        }
      }
      await sleep(20);
    }
    if (!barge) return void (await first);

    const ic = loadCaseClip(this.store, interruptFile(spec.id))!;
    const istream = prepareStream(ic.samples, ic.speechEndMs, ctx.vad);
    const istart = performance.now() + 20;
    // Push-to-talk has no server VAD to notice the barge-in, so "press interrupt" first.
    if (ctx.vad === 'push-to-talk') ctx.channel.interrupt(performance.now());
    await streamFrames(istream, [ctx.channel], {
      start: istart,
      state: ctx.state,
      bargeInSpeechStartMs: ic.speechStartMs ?? 0,
    });
    if (ctx.vad === 'push-to-talk') ctx.channel.commit(performance.now());

    await first; // the interrupted reply is finalized (the channel resets its turn state)
    ctx.channel.setT0(istart + (ic.speechEndMs ?? ic.durationMs), 'file-reference');
    await ctx.nextTurn(ctx.timeout); // the reply to the interruption
  }
}

interface TurnCtx {
  channel: Channel;
  vad: 'server' | 'push-to-talk';
  state: { cancelled: boolean };
  nextTurn: (ms: number) => Promise<TurnMetrics>;
  timeout: number;
}
