import {
  ActivityHandling,
  GoogleGenAI,
  Modality,
  Type,
  ThinkingLevel,
  type LiveServerMessage,
  type Session,
  type UsageMetadata,
} from '@google/genai';
import {
  INPUT_RATE,
  type MarkName,
  type ProviderEvent,
  type SessionConfig,
  type Usage,
} from '@bakeoff/shared';
import { safeError } from '../util/redact';
import type { VoiceProvider } from './types';
import { TOOL_SPEC } from '../tools';
import { buildInstructions, bytesToInt16, int16ToBase64 } from './util';

export interface GeminiOptions {
  apiKey?: string;
  /** Override for tests (the SDK turns http(s) into ws(s)). Also GEMINI_BASE_URL. */
  baseUrl?: string;
  maxReconnects?: number;
  reconnectBaseMs?: number;
  /** How long to wait for usageMetadata after turnComplete before closing the turn. */
  usageWaitMs?: number;
  connectTimeoutMs?: number;
}

const THINKING: Record<string, ThinkingLevel> = {
  minimal: ThinkingLevel.MINIMAL,
  low: ThinkingLevel.LOW,
  medium: ThinkingLevel.MEDIUM,
  high: ThinkingLevel.HIGH,
};

function tokens(list: UsageMetadata['promptTokensDetails'], modality: string): number | undefined {
  const hit = list?.find((m) => m.modality === modality);
  return hit?.tokenCount;
}

/**
 * Gemini Live (native audio) through the official @google/genai SDK, server side.
 * Input is already 16 kHz (no resampling); output is 24 kHz PCM16 (canonical).
 * Native-audio models take no explicit language code: language comes from the shared prompt.
 */
export class GeminiProvider implements VoiceProvider {
  readonly id = 'gemini' as const;
  readonly kind = 'native-s2s' as const;

  private cfg!: SessionConfig;
  private apiKey = '';
  private ai!: GoogleGenAI;
  private session: Session | null = null;
  private closed = false;
  private reconnects = 0;
  private resumeHandle: string | undefined;

  private audioCb: (pcm: Int16Array) => void = () => {};
  private inCb: (t: string, f: boolean) => void = () => {};
  private outCb: (t: string, f: boolean) => void = () => {};
  private eventCb: (e: ProviderEvent) => void = () => {};
  private markCb: (n: MarkName, t: number) => void = () => {};

  // Turn state
  private inText = '';
  private outText = '';
  private activityOpen = false; // push-to-talk: user activity currently open
  private lastUsage: Usage | null = null;
  private completeArmed = false;
  private completeTimer: ReturnType<typeof setTimeout> | null = null;
  private responding = false;
  /** After a local interrupt we already closed the turn; swallow the server's remainder. */
  private discarding = false;

  constructor(private readonly opts: GeminiOptions = {}) {}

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

  async connect(cfg: SessionConfig): Promise<void> {
    this.apiKey = this.opts.apiKey ?? process.env.GEMINI_API_KEY ?? '';
    if (!this.apiKey) throw new Error('GEMINI_API_KEY is not set (add it to .env and restart).');
    this.cfg = cfg;
    this.closed = false;
    const baseUrl = this.opts.baseUrl ?? process.env.GEMINI_BASE_URL;
    // Found with a real key: the Live WebSocket answers HTTP 404 on the SDK's default v1beta path
    // for the current Live models and only accepts v1alpha. Override with GEMINI_API_VERSION.
    const apiVersion = process.env.GEMINI_API_VERSION?.trim() || 'v1alpha';
    this.ai = new GoogleGenAI({
      apiKey: this.apiKey,
      httpOptions: { apiVersion, ...(baseUrl ? { baseUrl } : {}) },
    });
    await this.openSession();
  }

  sendAudioChunk(pcm16k: Int16Array): void {
    const s = this.session;
    if (!s) return;
    try {
      if (this.cfg.vad === 'push-to-talk' && !this.activityOpen) {
        this.activityOpen = true;
        s.sendRealtimeInput({ activityStart: {} }); // also interrupts any ongoing reply
      }
      s.sendRealtimeInput({
        audio: { data: int16ToBase64(pcm16k), mimeType: `audio/pcm;rate=${INPUT_RATE}` },
      });
    } catch {
      /* socket closing: the close handler reports it */
    }
  }

  endTurn(): void {
    const s = this.session;
    if (!s || this.cfg.vad !== 'push-to-talk' || !this.activityOpen) return;
    this.activityOpen = false;
    try {
      s.sendRealtimeInput({ activityEnd: {} });
    } catch {
      /* ignore */
    }
  }

  sendToolResult(id: string, name: string, output: unknown): void {
    try {
      this.session?.sendToolResponse({
        functionResponses: [{ id, name, response: { output } }],
      });
    } catch {
      /* socket closing: the close handler reports it */
    }
  }

  startGreeting(instruction: string): void {
    try {
      this.session?.sendClientContent({
        turns: `Open the conversation now. ${instruction}`,
        turnComplete: true,
      });
    } catch {
      /* socket closing: the close handler reports it */
    }
  }

  /**
   * The Live API has no "cancel response" message. Speaking over the agent (barge-in) is
   * handled by the server (`interrupted`). For the Interrupt button we stop locally: mute,
   * close the turn now, and drop whatever the server still sends for it.
   */
  interrupt(): void {
    if (!this.responding) return;
    this.discarding = true;
    this.responding = false;
    this.eventCb({ type: 'interrupted' });
    this.armComplete(true);
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.completeTimer) clearTimeout(this.completeTimer);
    this.completeTimer = null;
    const s = this.session;
    this.session = null;
    try {
      s?.close();
    } catch {
      /* ignore */
    }
  }

  // ---- internals -------------------------------------------------------------------------

  private scrub(text: string): string {
    const t = this.apiKey ? text.split(this.apiKey).join('[REDACTED]') : text;
    return safeError(t);
  }

  private liveConfig() {
    const cfg = this.cfg;
    const server = cfg.vad === 'server';
    const level = THINKING[process.env.GEMINI_THINKING_LEVEL?.trim().toLowerCase() ?? ''];
    return {
      responseModalities: [Modality.AUDIO],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: cfg.voice } } },
      systemInstruction: buildInstructions(cfg),
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      realtimeInputConfig: {
        automaticActivityDetection: server
          ? { disabled: false, silenceDurationMs: cfg.silenceMs }
          : { disabled: true },
        activityHandling: ActivityHandling.START_OF_ACTIVITY_INTERRUPTS,
      },
      sessionResumption: this.resumeHandle ? { handle: this.resumeHandle } : {},
      // Opt-in: allowed levels depend on the model, so we do not guess a default.
      ...(level ? { thinkingConfig: { thinkingLevel: level } } : {}),
      ...(cfg.tools
        ? {
            tools: [
              {
                functionDeclarations: [
                  {
                    name: TOOL_SPEC.name,
                    description: TOOL_SPEC.description,
                    parameters: {
                      type: Type.OBJECT,
                      properties: {
                        city: {
                          type: Type.STRING,
                          description: TOOL_SPEC.parameters.properties.city.description,
                        },
                      },
                      required: ['city'],
                    },
                  },
                ],
              },
            ],
          }
        : {}),
    };
  }

  private openSession(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          try {
            this.session?.close();
          } catch {
            /* ignore */
          }
          this.session = null;
          reject(err);
        } else resolve();
      };
      const timer = setTimeout(
        () => finish(new Error('Timed out connecting to Gemini Live')),
        this.opts.connectTimeoutMs ?? 10000,
      );

      this.ai.live
        .connect({
          model: this.cfg.model,
          config: this.liveConfig(),
          callbacks: {
            onopen: () => {},
            onmessage: (m) => {
              if (!settled) {
                if (m.setupComplete) return finish();
                return;
              }
              this.handle(m);
            },
            onerror: (e) => {
              const msg = this.scrub(e?.message ?? 'Gemini connection error');
              if (!settled) finish(new Error(msg));
              else this.eventCb({ type: 'error', message: msg, code: 'ws_error', fatal: false });
            },
            onclose: (e) => {
              const detail = this.scrub(`code ${e?.code}${e?.reason ? `: ${e.reason}` : ''}`);
              if (!settled) return finish(new Error(`Gemini closed the connection (${detail})`));
              this.onClose(detail);
            },
          },
        })
        .then((s) => {
          this.session = s;
        })
        .catch((e) => finish(new Error(this.scrub(e instanceof Error ? e.message : String(e)))));
    });
  }

  private onClose(detail: string): void {
    if (this.closed) return;
    this.session = null;
    this.activityOpen = false;
    const max = this.opts.maxReconnects ?? 2;
    if (this.reconnects < max) {
      const attempt = ++this.reconnects;
      this.eventCb({ type: 'reconnect', attempt });
      const delay = (this.opts.reconnectBaseMs ?? 500) * 2 ** (attempt - 1);
      setTimeout(() => {
        if (this.closed) return;
        this.openSession().then(
          () =>
            this.eventCb({
              type: 'error',
              message: this.resumeHandle
                ? 'Reconnected to Gemini (session resumed).'
                : 'Reconnected to Gemini. The earlier conversation context was lost.',
              code: 'reconnected',
              fatal: false,
            }),
          (e) =>
            this.eventCb({
              type: 'error',
              message: this.scrub(String(e?.message ?? e)),
              code: 'reconnect_failed',
              fatal: true,
            }),
        );
      }, delay);
      return;
    }
    this.eventCb({
      type: 'error',
      message: `Gemini connection closed (${detail}). Audio sessions have a time cap; start a new session.`,
      code: 'closed',
      fatal: true,
    });
  }

  private handle(m: LiveServerMessage): void {
    if (m.sessionResumptionUpdate?.resumable && m.sessionResumptionUpdate.newHandle) {
      this.resumeHandle = m.sessionResumptionUpdate.newHandle;
    }
    if (m.goAway) {
      this.eventCb({
        type: 'error',
        message: `Gemini will disconnect soon (time left: ${m.goAway.timeLeft ?? 'unknown'}).`,
        code: 'go_away',
        fatal: false,
      });
    }
    if (m.voiceActivity?.voiceActivityType === 'ACTIVITY_START')
      this.eventCb({ type: 'speech_start' });
    if (m.voiceActivity?.voiceActivityType === 'ACTIVITY_END') {
      this.markCb('provider_speech_end', performance.now());
      this.eventCb({ type: 'speech_end' });
    }
    if (m.toolCall?.functionCalls) {
      for (const fc of m.toolCall.functionCalls) {
        this.eventCb({
          type: 'tool_call',
          id: String(fc.id ?? ''),
          name: String(fc.name),
          args: fc.args,
        });
      }
    }
    if (m.usageMetadata && !this.discarding) this.onUsage(m.usageMetadata);
    if (m.serverContent) this.onContent(m.serverContent);
  }

  private onUsage(u: UsageMetadata): void {
    if (process.env.DEBUG_USAGE) console.debug('[gemini usage raw]', JSON.stringify(u));
    // Keep only the latest report: each message is assumed to carry totals for the response
    // (UNCONFIRMED in the docs; verify with DEBUG_USAGE on the first live call).
    this.lastUsage = {
      audioInTokens: tokens(u.promptTokensDetails, 'AUDIO'),
      textInTokens: tokens(u.promptTokensDetails, 'TEXT'),
      cachedInTokens: tokens(u.cacheTokensDetails, 'AUDIO'),
      audioOutTokens: tokens(u.responseTokensDetails, 'AUDIO'),
      // Thinking tokens are billed as output; fold them into text output.
      textOutTokens:
        (tokens(u.responseTokensDetails, 'TEXT') ?? 0) + (u.thoughtsTokenCount ?? 0) || undefined,
    };
    if (this.completeArmed) this.armComplete(); // usage arrived late: close the turn now
  }

  private onContent(c: NonNullable<LiveServerMessage['serverContent']>): void {
    if (c.interrupted) {
      if (!this.discarding) this.eventCb({ type: 'interrupted' });
      this.responding = false;
      this.discarding = false; // server caught up: anything after this belongs to a new turn
    }
    if (this.discarding) {
      if (c.turnComplete) this.discarding = false;
      return;
    }
    const inT = c.inputTranscription?.text;
    if (inT) {
      this.inText += inT;
      this.inCb(this.inText.trim(), false);
    }
    for (const part of c.modelTurn?.parts ?? []) {
      const d = part.inlineData;
      if (d?.data && !part.thought) {
        this.responding = true;
        const pcm = bytesToInt16(Buffer.from(d.data, 'base64'));
        if (pcm.length) this.audioCb(pcm);
      }
    }
    const outT = c.outputTranscription?.text;
    if (outT) {
      this.outText += outT;
      this.outCb(this.outText.trim(), false);
    }
    if (c.turnComplete) {
      this.responding = false;
      if (this.inText.trim()) this.inCb(this.inText.trim(), true);
      if (this.outText.trim()) this.outCb(this.outText.trim(), true);
      this.armComplete();
    }
  }

  /**
   * Close the turn. usageMetadata can arrive just after turnComplete, so give it a short grace
   * period unless it is already here (or we are force-closing after a local interrupt).
   */
  private armComplete(force = false): void {
    this.completeArmed = true;
    if (!force && !this.lastUsage) {
      if (!this.completeTimer) {
        this.completeTimer = setTimeout(() => this.armComplete(true), this.opts.usageWaitMs ?? 400);
      }
      return;
    }
    if (this.completeTimer) clearTimeout(this.completeTimer);
    this.completeTimer = null;
    this.completeArmed = false;
    if (this.lastUsage) this.eventCb({ type: 'usage', usage: this.lastUsage });
    this.lastUsage = null;
    this.inText = '';
    this.outText = '';
    this.eventCb({ type: 'turn_complete' });
  }
}
