import {
  INPUT_RATE,
  OUTPUT_RATE,
  type MarkName,
  type ProviderEvent,
  type ServerMsg,
  type SessionConfig,
  type TurnMetrics,
  type Usage,
} from '@bakeoff/shared';
import { readPricing } from './config';
import type { Store } from './db/store';
import { computeCostUsd, type Pricing } from './metrics/cost';
import { computeTurnMetrics } from './metrics/latency';
import { createProvider } from './providers/registry';
import { runTool } from './tools';
import type { VoiceProvider } from './providers/types';
import { safeError } from './util/redact';

interface TurnState {
  t0: number | null;
  t0Source: TurnMetrics['t0Source'];
  firstAudioAt: number | null;
  lastAudioAt: number | null;
  outSamples: number;
  marks: Partial<Record<MarkName, number>>;
  interruptRequestedAt: number | null;
  interruptedEventAt: number | null;
  transcriptIn: string;
  transcriptOut: string;
  outChunks: Int16Array[];
  error: string | null;
  usage: Usage | null;
  toolCalls: { name: string; args: unknown }[];
}

const newTurn = (): TurnState => ({
  t0: null,
  t0Source: 'none',
  firstAudioAt: null,
  lastAudioAt: null,
  outSamples: 0,
  marks: {},
  interruptRequestedAt: null,
  interruptedEventAt: null,
  transcriptIn: '',
  transcriptOut: '',
  outChunks: [],
  error: null,
  usage: null,
  toolCalls: [],
});

function addUsage(a: Usage | null, b: Usage): Usage {
  const out: Usage = { ...(a ?? {}) };
  for (const [k, v] of Object.entries(b) as [keyof Usage, number | undefined][]) {
    if (typeof v === 'number') out[k] = (out[k] ?? 0) + v;
  }
  return out;
}

function concat(chunks: Int16Array[]): Int16Array {
  const out = new Int16Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

export interface ChannelSink {
  json(msg: ServerMsg): void;
  /** Reply audio as it arrives (live mode plays it; side-by-side leaves it for per-column playback). */
  audio?(pcm: Int16Array): void;
}

/**
 * One provider session plus its turn bookkeeping and metrics. Used by the single-provider Live
 * hub and, N at a time, by the side-by-side hub. The reference speech-end (T0) is decided by the
 * owner and handed in, so every channel measures against the same definition.
 */
export class Channel {
  private provider: VoiceProvider | null = null;
  private cfg: SessionConfig | null = null;
  private sessionId = '';
  private turnIdx = 0;
  private turn = newTurn();
  private pendingInput: Int16Array[] = [];
  private speaking = false;

  constructor(
    private readonly store: Store,
    private readonly sink: ChannelSink,
    private readonly groupId: string | null = null,
    private readonly opts: {
      /** Ties saved turns to a benchmark run. */
      runId?: string | null;
      /** Test seam: build providers without the registry. */
      providerFactory?: (id: SessionConfig['provider']) => VoiceProvider;
    } = {},
  ) {}

  get agentSpeaking(): boolean {
    return this.speaking;
  }
  get ready(): boolean {
    return this.provider != null;
  }

  /** Connects the provider. Resolves false (after reporting a fatal error to the sink) on failure. */
  async start(config: SessionConfig): Promise<boolean> {
    await this.stop();
    this.cfg = config;
    try {
      const p = (this.opts.providerFactory ?? createProvider)(config.provider);
      this.wire(p);
      await p.connect(config);
      this.provider = p;
      this.sessionId = this.store.createSession(config, this.groupId);
      if (config.initialGreeting?.trim()) p.startGreeting?.(config.initialGreeting.trim());
      this.sink.json({ type: 'ready', sessionId: this.sessionId });
      return true;
    } catch (e) {
      this.provider = null;
      this.sink.json({ type: 'error', message: safeError(e), fatal: true });
      return false;
    }
  }

  async stop(): Promise<void> {
    const p = this.provider;
    this.provider = null;
    this.turn = newTurn();
    this.pendingInput = [];
    this.speaking = false;
    if (p) await p.close().catch(() => {});
  }

  pushAudio(pcm: Int16Array): void {
    if (!this.provider) return;
    this.pendingInput.push(pcm);
    this.provider.sendAudioChunk(pcm);
  }

  /** Reference says the user started talking. Over the agent's reply that is a barge-in. */
  referenceSpeechStart(atPerf: number): void {
    if (this.speaking && this.turn.interruptRequestedAt == null) {
      this.turn.interruptRequestedAt = atPerf;
      this.sink.json({ type: 'clear_playback' }); // silence the speaker immediately
    }
  }

  /** Reference says the user stopped talking: this is T0 unless a reply is already underway. */
  referenceSpeechEnd(atPerf: number): void {
    if (!this.speaking || this.turn.t0 == null) {
      this.turn.t0 = atPerf;
      this.turn.t0Source = 'endpointer';
    }
  }

  /** T0 known in advance (pre-recorded clip: computed offline, identical for every provider). */
  setT0(atPerf: number, source: TurnMetrics['t0Source']): void {
    this.turn.t0 = atPerf;
    this.turn.t0Source = source;
  }

  /** Push-to-talk release. If no T0 is known yet, the commit time is T0. */
  commit(nowPerf: number): void {
    if (this.turn.t0 == null) {
      this.turn.t0 = nowPerf;
      this.turn.t0Source = 'manual-commit';
    }
    this.provider?.endTurn();
  }

  interrupt(nowPerf: number): void {
    this.turn.interruptRequestedAt = nowPerf;
    this.sink.json({ type: 'clear_playback' });
    this.provider?.interrupt();
  }

  // ---- internals -------------------------------------------------------------------------

  private finalizeTurn(): void {
    const cfg = this.cfg;
    if (!this.provider || !cfg) return;
    const t = this.turn;
    const core = computeTurnMetrics({ ...t });
    const inputAudioFile = this.pendingInput.length
      ? this.store.saveAudio('in', concat(this.pendingInput), INPUT_RATE)
      : null;
    const outputAudioFile = t.outSamples
      ? this.store.saveAudio(`out-${cfg.provider}`, concat(t.outChunks), OUTPUT_RATE)
      : null;
    let costUsd: number | null = null;
    try {
      costUsd = computeCostUsd(cfg.provider, cfg.model, t.usage, readPricing() as Pricing);
    } catch {
      /* unreadable pricing file: leave cost unknown */
    }
    const metrics: TurnMetrics = {
      ...core,
      usage: t.usage,
      toolCalls: t.toolCalls,
      costUsd,
      turnIndex: ++this.turnIdx,
      provider: cfg.provider,
      model: cfg.model,
      t0Source: t.t0Source,
      interrupted: t.interruptedEventAt != null,
      error: t.error,
      transcriptIn: t.transcriptIn,
      transcriptOut: t.transcriptOut,
      inputAudioFile,
      outputAudioFile,
    };
    try {
      this.store.saveTurn(this.sessionId, metrics, this.opts.runId ?? null);
    } catch (e) {
      this.sink.json({
        type: 'error',
        message: `Could not save turn: ${safeError(e)}`,
        fatal: false,
      });
    }
    this.sink.json({ type: 'turn_metrics', metrics });
    this.turn = newTurn();
    this.pendingInput = [];
    this.speaking = false;
  }

  private wire(p: VoiceProvider): void {
    p.onAudioOut((pcm) => {
      const now = performance.now();
      const t = this.turn;
      t.firstAudioAt ??= now;
      t.lastAudioAt = now;
      t.outSamples += pcm.length;
      t.outChunks.push(pcm);
      this.speaking = true;
      this.sink.audio?.(pcm);
    });
    p.onTranscriptIn((text, final) => {
      this.turn.transcriptIn = text;
      this.sink.json({ type: 'transcript_in', text, final });
    });
    p.onTranscriptOut((text, final) => {
      this.turn.transcriptOut = text;
      this.sink.json({ type: 'transcript_out', text, final });
    });
    p.onMark((name, t) => {
      this.turn.marks[name] = t;
    });
    p.onEvent((e: ProviderEvent) => {
      this.sink.json({ type: 'provider_event', event: e });
      if (e.type === 'tool_call') {
        this.turn.toolCalls.push({ name: e.name, args: e.args });
        // Answer with the fake implementation so the model can finish its reply.
        p.sendToolResult?.(e.id, e.name, runTool(e.name, e.args));
      } else if (e.type === 'usage') {
        this.turn.usage = addUsage(this.turn.usage, e.usage);
      } else if (e.type === 'interrupted') {
        this.turn.interruptedEventAt = performance.now();
        this.sink.json({ type: 'clear_playback' });
      } else if (e.type === 'error') {
        this.turn.error = e.message;
        if (e.fatal) this.sink.json({ type: 'error', message: e.message, fatal: true });
      } else if (e.type === 'turn_complete') {
        this.finalizeTurn();
      }
    });
  }
}
