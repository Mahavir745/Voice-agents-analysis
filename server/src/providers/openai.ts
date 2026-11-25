import WebSocket from 'ws';
import {
  INPUT_RATE,
  OUTPUT_RATE,
  StreamResampler,
  float32ToInt16,
  int16ToFloat32,
  type MarkName,
  type ProviderEvent,
  type SessionConfig,
  type Usage,
} from '@bakeoff/shared';
import { safeError } from '../util/redact';
import { TOOL_SPEC } from '../tools';
import type { VoiceProvider } from './types';
import { buildInstructions, bytesToInt16, int16ToBase64, primaryLanguage } from './util';

export interface OpenAIOptions {
  /** Base URL without query. Defaults to wss://api.openai.com/v1/realtime (or OPENAI_REALTIME_URL). */
  url?: string;
  apiKey?: string;
  maxReconnects?: number;
  reconnectBaseMs?: number;
  /** How long to wait for the (async) input transcript before closing a turn. */
  transcriptWaitMs?: number;
  connectTimeoutMs?: number;
}

// Errors that are expected races (e.g. cancelling when nothing is running): never shown as failures.
const IGNORED_ERROR_CODES = new Set([
  'response_cancel_not_active',
  'item_truncate_invalid_item_id',
]);
const RECONNECT_CLOSE_CODES = new Set([1006, 1011, 1012, 1013]);

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * OpenAI Realtime (GA interface) over a raw server-side WebSocket. The API key never leaves
 * the server. Input is resampled 16 -> 24 kHz; output arrives as 24 kHz PCM16 (canonical).
 */
export class OpenAIProvider implements VoiceProvider {
  readonly id = 'openai' as const;
  readonly kind = 'native-s2s' as const;

  private cfg!: SessionConfig;
  private apiKey = '';
  private ws: WebSocket | null = null;
  private closed = false;
  private reconnects = 0;
  private readonly up = new StreamResampler(INPUT_RATE, OUTPUT_RATE);

  private audioCb: (pcm: Int16Array) => void = () => {};
  private inCb: (t: string, f: boolean) => void = () => {};
  private outCb: (t: string, f: boolean) => void = () => {};
  private eventCb: (e: ProviderEvent) => void = () => {};
  private markCb: (n: MarkName, t: number) => void = () => {};

  // Per-response state
  private responding = false;
  private itemId: string | null = null;
  private audioMs = 0;
  private firstDeltaAt: number | null = null;
  private outText = '';
  // Input-transcript bookkeeping: the transcript arrives async, so a turn is only closed once
  // the transcripts of the audio that triggered it have arrived (or a timeout passes).
  private pending = new Set<string>();
  private waitFor = new Set<string>();
  private inText = new Map<string, string>();
  /** Function calls of the current response: call_id -> answered? A turn spans the tool round trip. */
  private toolCalls = new Map<string, boolean>();
  private completeArmed = false;
  private completeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly opts: OpenAIOptions = {}) {}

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
    this.apiKey = this.opts.apiKey ?? process.env.OPENAI_API_KEY ?? '';
    if (!this.apiKey) throw new Error('OPENAI_API_KEY is not set (add it to .env and restart).');
    this.cfg = cfg;
    this.closed = false;
    await this.openSocket();
  }

  sendAudioChunk(pcm16k: Int16Array): void {
    if (!this.isOpen()) return;
    const up = float32ToInt16(this.up.process(int16ToFloat32(pcm16k)));
    if (up.length) this.send({ type: 'input_audio_buffer.append', audio: int16ToBase64(up) });
  }

  endTurn(): void {
    if (!this.isOpen() || this.cfg.vad !== 'push-to-talk') return;
    this.send({ type: 'input_audio_buffer.commit' });
    this.send({ type: 'response.create' });
  }

  interrupt(): void {
    if (!this.isOpen() || !this.responding) return;
    this.send({ type: 'response.cancel' });
    this.truncate();
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.completeTimer) clearTimeout(this.completeTimer);
    this.completeTimer = null;
    const ws = this.ws;
    this.ws = null;
    if (ws && ws.readyState <= WebSocket.OPEN) ws.close(1000);
  }

  // ---- internals -------------------------------------------------------------------------

  private isOpen(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  private send(msg: Json): void {
    if (this.isOpen()) this.ws!.send(JSON.stringify(msg));
  }

  private emit(e: ProviderEvent): void {
    this.eventCb(e);
  }

  /** Tell the server how much audio was actually heard so the transcript/context match playback. */
  private truncate(): void {
    if (!this.itemId) return;
    const wall = this.firstDeltaAt == null ? 0 : performance.now() - this.firstDeltaAt;
    const playedMs = Math.max(0, Math.floor(Math.min(this.audioMs, wall)));
    this.send({
      type: 'conversation.item.truncate',
      item_id: this.itemId,
      content_index: 0,
      audio_end_ms: playedMs,
    });
  }

  private sessionUpdate(): Json {
    const cfg = this.cfg;
    const server = cfg.vad === 'server';
    const session: Json = {
      type: 'realtime',
      model: cfg.model,
      output_modalities: ['audio'],
      instructions: buildInstructions(cfg),
      audio: {
        input: {
          format: { type: 'audio/pcm', rate: OUTPUT_RATE },
          transcription: { model: 'gpt-4o-transcribe', language: primaryLanguage(cfg.language) },
          ...(cfg.noiseReduction === 'near_field' || cfg.noiseReduction === 'far_field'
            ? { noise_reduction: { type: cfg.noiseReduction, strength: 1 } }
            : cfg.noiseReduction === 'off' || cfg.noiseReduction === 'browser'
              ? { noise_reduction: null }
              : {}),
          turn_detection: server
            ? {
                type: 'server_vad',
                threshold: 0.5,
                prefix_padding_ms: 300,
                silence_duration_ms: cfg.silenceMs,
                create_response: true,
                interrupt_response: true,
              }
            : null,
        },
        output: { format: { type: 'audio/pcm', rate: OUTPUT_RATE }, voice: cfg.voice },
      },
    };
    // gpt-realtime-2.1 adds reasoning effort; accepted values were not confirmed in the docs we
    // read, so it is opt-in via env instead of guessed (fairness note: pin to the lowest setting).
    if (cfg.tools) {
      session.tools = [
        {
          type: 'function',
          name: TOOL_SPEC.name,
          description: TOOL_SPEC.description,
          parameters: TOOL_SPEC.parameters,
        },
      ];
      session.tool_choice = 'auto';
    }
    const effort = process.env.OPENAI_REASONING_EFFORT?.trim();
    if (effort) session.reasoning = { effort };
    return { type: 'session.update', session };
  }

  private openSocket(): Promise<void> {
    const base =
      this.opts.url ?? process.env.OPENAI_REALTIME_URL ?? 'wss://api.openai.com/v1/realtime';
    const ws = new WebSocket(`${base}?model=${encodeURIComponent(this.cfg.model)}`, {
      headers: { Authorization: `Bearer ${this.apiKey}` },
    });
    this.ws = ws;
    this.up.reset();

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          ws.terminate();
          reject(err);
        } else resolve();
      };
      const timer = setTimeout(
        () => finish(new Error('Timed out connecting to OpenAI Realtime')),
        this.opts.connectTimeoutMs ?? 10000,
      );

      ws.on('unexpected-response', (_req, res) => {
        finish(
          new Error(
            res.statusCode === 401
              ? 'OpenAI rejected the API key (HTTP 401)'
              : `OpenAI refused the connection (HTTP ${res.statusCode})`,
          ),
        );
      });
      ws.on('open', () => this.send(this.sessionUpdate()));
      ws.on('message', (data) => {
        let ev: Json;
        try {
          ev = JSON.parse(data.toString());
        } catch {
          return;
        }
        if (!settled) {
          if (ev.type === 'session.updated') return finish();
          if (ev.type === 'error')
            return finish(new Error(safeError(ev.error?.message ?? 'OpenAI error')));
        }
        this.handle(ev);
      });
      ws.on('close', (code, reason) => {
        if (!settled) return finish(new Error(`OpenAI closed the connection (code ${code})`));
        if (ws === this.ws) this.onClose(code, reason.toString());
      });
      ws.on('error', (e) => {
        if (!settled) finish(new Error(safeError(e)));
      });
    });
  }

  private onClose(code: number, reason: string): void {
    if (this.closed) return;
    const max = this.opts.maxReconnects ?? 2;
    if (RECONNECT_CLOSE_CODES.has(code) && this.reconnects < max) {
      const attempt = ++this.reconnects;
      this.emit({ type: 'reconnect', attempt });
      const delay = (this.opts.reconnectBaseMs ?? 500) * 2 ** (attempt - 1);
      setTimeout(() => {
        if (this.closed) return;
        this.openSocket().then(
          () =>
            this.emit({
              type: 'error',
              message: 'Reconnected to OpenAI. The earlier conversation context was lost.',
              code: 'reconnected',
              fatal: false,
            }),
          (e) =>
            this.emit({
              type: 'error',
              message: safeError(e),
              code: 'reconnect_failed',
              fatal: true,
            }),
        );
      }, delay);
      return;
    }
    const hint = code === 1000 || code === 1001 ? ' (sessions are capped at 60 minutes)' : '';
    this.emit({
      type: 'error',
      message: `OpenAI connection closed (code ${code}${reason ? `: ${safeError(reason)}` : ''})${hint}`,
      code: String(code),
      fatal: true,
    });
  }

  private handle(ev: Json): void {
    switch (ev.type) {
      case 'input_audio_buffer.speech_started':
        this.emit({ type: 'speech_start' });
        if (this.responding && this.cfg.vad === 'server') this.truncate(); // barge-in: server cancels
        break;
      case 'input_audio_buffer.speech_stopped':
        this.markCb('provider_speech_end', performance.now());
        this.emit({ type: 'speech_end' });
        break;
      case 'input_audio_buffer.committed':
        if (typeof ev.item_id === 'string') this.pending.add(ev.item_id);
        break;
      case 'conversation.item.input_audio_transcription.delta': {
        const id = String(ev.item_id);
        const text = (this.inText.get(id) ?? '') + String(ev.delta ?? '');
        this.inText.set(id, text);
        this.inCb(text, false);
        break;
      }
      case 'conversation.item.input_audio_transcription.completed':
      case 'conversation.item.input_audio_transcription.failed': {
        const id = String(ev.item_id);
        if (ev.type.endsWith('completed')) this.inCb(String(ev.transcript ?? '').trim(), true);
        this.inText.delete(id);
        this.pending.delete(id);
        this.waitFor.delete(id);
        this.tryComplete();
        break;
      }
      case 'response.created':
        this.responding = true;
        this.itemId = null;
        this.audioMs = 0;
        this.firstDeltaAt = null;
        this.outText = '';
        this.waitFor = new Set(this.pending);
        break;
      case 'response.output_item.added':
        if (ev.item?.type === 'message' && typeof ev.item.id === 'string') this.itemId = ev.item.id;
        break;
      case 'response.output_audio.delta': {
        if (typeof ev.item_id === 'string') this.itemId = ev.item_id;
        this.firstDeltaAt ??= performance.now();
        const pcm = bytesToInt16(Buffer.from(String(ev.delta ?? ''), 'base64'));
        this.audioMs += (pcm.length / OUTPUT_RATE) * 1000;
        if (pcm.length) this.audioCb(pcm);
        break;
      }
      case 'response.output_audio_transcript.delta':
        this.outText += String(ev.delta ?? '');
        this.outCb(this.outText, false);
        break;
      case 'response.output_audio_transcript.done':
        this.outText = String(ev.transcript ?? this.outText);
        this.outCb(this.outText, true);
        break;
      case 'response.output_item.done':
        if (ev.item?.type === 'function_call') {
          let args: unknown = ev.item.arguments;
          try {
            args = JSON.parse(String(ev.item.arguments));
          } catch {
            /* keep raw string */
          }
          const id = String(ev.item.call_id ?? ev.item.id ?? '');
          this.toolCalls.set(id, false);
          this.emit({ type: 'tool_call', id, name: String(ev.item.name), args });
        }
        break;
      case 'response.done':
        this.onResponseDone(ev.response ?? {});
        break;
      case 'error': {
        const code = String(ev.error?.code ?? '');
        if (IGNORED_ERROR_CODES.has(code)) break;
        this.emit({
          type: 'error',
          message: safeError(ev.error?.message ?? 'OpenAI error'),
          code,
          fatal: code === 'invalid_api_key',
        });
        break;
      }
      default:
        break; // session.*, rate_limits.updated, content_part.*, etc.
    }
  }

  private onResponseDone(r: Json): void {
    this.responding = false;
    const u = r.usage;
    if (u) {
      if (process.env.DEBUG_USAGE) console.debug('[openai usage raw]', JSON.stringify(u));
      const inD = u.input_token_details ?? {};
      const outD = u.output_token_details ?? {};
      const usage: Usage = {
        audioInTokens: inD.audio_tokens,
        textInTokens: inD.text_tokens,
        cachedInTokens: inD.cached_tokens_details?.audio_tokens,
        audioOutTokens: outD.audio_tokens,
        textOutTokens: outD.text_tokens,
      };
      this.emit({ type: 'usage', usage });
    }
    if (r.status === 'failed') {
      this.emit({
        type: 'error',
        message: safeError(r.status_details?.error?.message ?? 'Response failed'),
        code: String(r.status_details?.error?.code ?? 'response_failed'),
        fatal: false,
      });
    } else if (r.status === 'cancelled') {
      this.emit({ type: 'interrupted' });
    }
    if (this.toolCalls.size > 0 && r.status !== 'cancelled' && r.status !== 'failed') {
      // The model asked for a tool: the turn continues with a second response after the result.
      this.createResponseIfToolsAnswered();
      return;
    }
    this.toolCalls.clear();
    this.completeArmed = true;
    this.tryComplete();
    if (this.completeArmed && !this.completeTimer) {
      this.completeTimer = setTimeout(
        () => this.tryComplete(true),
        this.opts.transcriptWaitMs ?? 1500,
      );
    }
  }

  sendToolResult(id: string, _name: string, output: unknown): void {
    if (!this.isOpen() || !this.toolCalls.has(id)) return;
    this.toolCalls.set(id, true);
    this.send({
      type: 'conversation.item.create',
      item: { type: 'function_call_output', call_id: id, output: JSON.stringify(output) },
    });
    // response.create is only legal once the current response has finished.
    if (!this.responding) this.createResponseIfToolsAnswered();
  }

  startGreeting(instruction: string): void {
    if (!this.isOpen()) return;
    this.send({
      type: 'response.create',
      response: {
        output_modalities: ['audio'],
        instructions: `Open the conversation now. ${instruction}`,
      },
    });
  }

  private createResponseIfToolsAnswered(): void {
    if (this.toolCalls.size === 0 || [...this.toolCalls.values()].some((a) => !a)) return;
    this.toolCalls.clear();
    this.send({ type: 'response.create' });
  }

  private tryComplete(force = false): void {
    if (!this.completeArmed) return;
    if (!force && this.waitFor.size > 0) return;
    this.completeArmed = false;
    if (this.completeTimer) clearTimeout(this.completeTimer);
    this.completeTimer = null;
    this.waitFor.clear();
    this.emit({ type: 'turn_complete' });
  }
}
