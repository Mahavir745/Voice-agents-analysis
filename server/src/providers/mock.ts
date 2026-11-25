import {
  EnergyEndpointer,
  INPUT_RATE,
  OUTPUT_RATE,
  type MarkName,
  type ProviderEvent,
  type SessionConfig,
} from '@bakeoff/shared';
import type { VoiceProvider } from './types';

export interface MockOptions {
  /** Base latency from end of user speech to first audio. */
  replyDelayMs?: number;
  jitterMs?: number;
  /** Seed so tests/benchmarks are reproducible. */
  seed?: number;
  /** Fixed reply audio length (ms); default scales with the reply text. */
  replyMs?: number;
  /** If set, the mock fails the n-th turn (1-based) to exercise error handling. */
  failOnTurn?: number;
}

const REPLIES: Record<string, string> = {
  en: 'Hello! This is a mock reply so you can test the pipeline without spending API credits.',
  hi: 'नमस्ते! यह एक परीक्षण उत्तर है, ताकि आप बिना API खर्च के पाइपलाइन जाँच सकें।',
};

function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** Deterministic fake provider: no network, synthetic "speech", realistic pacing. */
export class MockProvider implements VoiceProvider {
  readonly id = 'mock' as const;
  readonly kind = 'mock' as const;

  private cfg!: SessionConfig;
  private endpointer!: EnergyEndpointer;
  private readonly rand: () => number;
  private audioCb: (pcm: Int16Array) => void = () => {};
  private inCb: (t: string, f: boolean) => void = () => {};
  private outCb: (t: string, f: boolean) => void = () => {};
  private eventCb: (e: ProviderEvent) => void = () => {};
  private markCb: (n: MarkName, t: number) => void = () => {};
  private heardSamples = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private responding = false;
  private turns = 0;

  constructor(private readonly opts: MockOptions = {}) {
    this.rand = rng(opts.seed ?? 42);
  }

  async connect(cfg: SessionConfig): Promise<void> {
    this.cfg = cfg;
    this.endpointer = new EnergyEndpointer({ sampleRate: INPUT_RATE, silenceMs: cfg.silenceMs });
  }

  onAudioOut(cb: (pcm: Int16Array) => void) {
    this.audioCb = cb;
  }
  onTranscriptIn(cb: (t: string, f: boolean) => void) {
    this.inCb = cb;
  }
  onTranscriptOut(cb: (t: string, f: boolean) => void) {
    this.outCb = cb;
  }
  onEvent(cb: (e: ProviderEvent) => void) {
    this.eventCb = cb;
  }
  onMark(cb: (n: MarkName, t: number) => void) {
    this.markCb = cb;
  }

  sendAudioChunk(pcm: Int16Array): void {
    this.heardSamples += pcm.length;
    for (const ev of this.endpointer.feed(pcm)) {
      if (ev.type === 'speech_start') {
        this.eventCb({ type: 'speech_start' });
        if (this.responding && this.cfg.vad === 'server') this.interrupt(); // barge-in
      } else {
        this.eventCb({ type: 'speech_end' });
        this.markCb('provider_speech_end', performance.now());
        if (this.cfg.vad === 'server') this.respond();
      }
    }
  }

  endTurn(): void {
    this.respond();
  }

  startGreeting(_instruction: string): void {
    this.respond(true);
  }

  interrupt(): void {
    if (!this.responding) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.responding = false;
    this.eventCb({ type: 'interrupted' });
    this.eventCb({ type: 'turn_complete' });
  }

  async close(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.responding = false;
  }

  private respond(greeting = false): void {
    if (this.responding) return;
    const heardSec = this.heardSamples / INPUT_RATE;
    this.heardSamples = 0;
    if (!greeting && heardSec < 0.2) return; // nothing worth answering
    this.turns++;
    this.responding = true;

    if (this.opts.failOnTurn === this.turns) {
      this.responding = false;
      this.eventCb({
        type: 'error',
        message: 'Mock provider: simulated failure',
        code: 'mock_fail',
        fatal: false,
      });
      this.eventCb({ type: 'turn_complete' });
      return;
    }

    if (!greeting) this.inCb(`(mock) heard ${heardSec.toFixed(1)} s of speech`, true);
    const text = greeting
      ? 'Hello! I am ready whenever you are. How can I help today?'
      : (REPLIES[this.cfg.language] ?? REPLIES.en!);
    const base = this.opts.replyDelayMs ?? 350;
    const delay = base + (this.rand() - 0.5) * 2 * (this.opts.jitterMs ?? 120);
    const t0 = performance.now();
    // Pretend to be a cascade so the latency-breakdown UI gets exercised.
    this.markCb('stt_final', t0 + delay * 0.3);
    this.markCb('llm_first_token', t0 + delay * 0.7);
    this.markCb('tts_first_byte', t0 + delay);

    const totalMs = this.opts.replyMs ?? Math.min(6000, Math.max(1500, [...text].length * 55));
    const chunkMs = 40;
    const chunkSamples = (OUTPUT_RATE * chunkMs) / 1000;
    const nChunks = Math.ceil(totalMs / chunkMs);
    const words = text.split(' ');
    let i = 0;
    let startAt = 0;
    let phase = 0;

    const tick = () => {
      if (!this.responding) return;
      const chunk = new Int16Array(chunkSamples);
      for (let s = 0; s < chunkSamples; s++) {
        const t = ((i * chunkSamples + s) / OUTPUT_RATE) as number;
        const env = 0.5 * (1 + Math.sin(2 * Math.PI * 4 * t)); // ~4 syllables/s
        const f = 140 + 25 * Math.sin(2 * Math.PI * 0.7 * t);
        phase += (2 * Math.PI * f) / OUTPUT_RATE;
        chunk[s] = Math.round(8000 * env * (Math.sin(phase) + 0.4 * Math.sin(2 * phase)));
      }
      this.audioCb(chunk);
      i++;
      this.outCb(words.slice(0, Math.ceil((i / nChunks) * words.length)).join(' '), false);
      if (i >= nChunks) {
        this.responding = false;
        this.timer = null;
        this.outCb(text, true);
        this.eventCb({ type: 'turn_complete' });
        return;
      }
      // Pace at real time against a fixed schedule so timers do not drift.
      this.timer = setTimeout(tick, Math.max(0, startAt + i * chunkMs - performance.now()));
    };

    this.timer = setTimeout(() => {
      startAt = performance.now();
      tick();
    }, delay);
  }
}
