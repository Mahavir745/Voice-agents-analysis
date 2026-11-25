import WebSocket from 'ws';
import {
  INPUT_RATE,
  OUTPUT_RATE,
  type MarkName,
  type ProviderEvent,
  type SessionConfig,
  type Usage,
} from '@bakeoff/shared';
import { safeError } from '../util/redact';
import { SentenceChunker, cleanForSpeech } from './sentences';
import type { VoiceProvider } from './types';
import { buildInstructions, bytesToInt16, int16ToBase64, primaryLanguage } from './util';

export interface SarvamOptions {
  apiKey?: string;
  sttUrl?: string; // default wss://api.sarvam.ai/speech-to-text-realtime/ws
  ttsUrl?: string; // default wss://api.sarvam.ai/text-to-speech/ws
  llmUrl?: string; // default https://api.sarvam.ai/v1/chat/completions
  connectTimeoutMs?: number;
  maxSttFailures?: number;
  maxTokens?: number;
}

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const LANG: Record<string, string> = {
  en: 'en-IN',
  hi: 'hi-IN',
  'hi-en': 'hi-IN',
  ta: 'ta-IN',
  mr: 'mr-IN',
  bn: 'bn-IN',
};
const CHUNK_SAMPLES = INPUT_RATE / 10; // STT wants ~100 ms frames (max 500 ms)
const KEEPALIVE_MS = 20000; // both sockets close after 60 s idle

/** "saaras:v4 + sarvam-105b-conversations + bulbul:v3" -> parts (with defaults). */
export function parseCascade(model: string) {
  const [stt, llm, tts] = model.split(/\s*\+\s*/);
  return {
    stt: stt || 'saaras:v4',
    llm: llm || 'sarvam-105b-conversations',
    tts: tts || 'bulbul:v3',
  };
}

/**
 * Sarvam is a cascade: Saaras STT (WebSocket) -> Sarvam LLM (streaming SSE) -> Bulbul TTS
 * (WebSocket). Streaming at every stage: the first complete LLM sentence is sent to TTS while
 * the LLM keeps generating. All of it runs on the server; the key never reaches the browser.
 */
export class SarvamProvider implements VoiceProvider {
  readonly id = 'sarvam' as const;
  readonly kind = 'cascaded' as const;

  private cfg!: SessionConfig;
  private parts = parseCascade('');
  private apiKey = '';
  private closed = false;

  private audioCb: (pcm: Int16Array) => void = () => {};
  private inCb: (t: string, f: boolean) => void = () => {};
  private outCb: (t: string, f: boolean) => void = () => {};
  private eventCb: (e: ProviderEvent) => void = () => {};
  private markCb: (n: MarkName, t: number) => void = () => {};

  // STT
  private stt: WebSocket | null = null;
  private sttOpening: Promise<void> | null = null;
  private sttFailures = 0;
  private sttDead = false;
  private acc = new Int16Array(0);
  private queued: Int16Array[] = []; // audio captured while STT (re)connects
  private manualOpen = false; // push-to-talk: speech_start sent for the current turn
  private audioSamplesThisTurn = 0;

  // TTS
  private tts: WebSocket | null = null;
  private ttsOpening: Promise<WebSocket> | null = null;

  // Conversation + turn state
  private history: { role: 'user' | 'assistant'; content: string }[] = [];
  private gen = 0; // bumped on every new turn / interrupt; stale async work checks it
  private responding = false;
  private abort: AbortController | null = null;
  private llmDone = false;
  private flushes = 0;
  private finals = 0;
  private ttsChars = 0;
  private spoken = '';
  private firstAudio = false;
  private llmUsage: { prompt?: number; completion?: number; cached?: number } = {};
  private keepalive: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly opts: SarvamOptions = {}) {}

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
    this.apiKey = this.opts.apiKey ?? process.env.SARVAM_API_KEY ?? '';
    if (!this.apiKey) throw new Error('SARVAM_API_KEY is not set (add it to .env and restart).');
    this.cfg = cfg;
    this.parts = parseCascade(cfg.model);
    this.closed = false;
    // Open both sockets up front so the first turn does not pay connection setup.
    await Promise.all([this.openStt(), this.ensureTts()]);
    this.keepalive = setInterval(() => {
      if (this.stt?.readyState === WebSocket.OPEN) this.stt.send(JSON.stringify({ event: 'ping' }));
      if (this.tts?.readyState === WebSocket.OPEN) this.tts.send(JSON.stringify({ type: 'ping' }));
    }, KEEPALIVE_MS);
  }

  sendAudioChunk(pcm16k: Int16Array): void {
    if (this.sttDead) return;
    if (this.cfg.vad === 'push-to-talk' && !this.manualOpen) {
      this.manualOpen = true;
      this.sendStt({ event: 'speech_start' });
    }
    const merged = new Int16Array(this.acc.length + pcm16k.length);
    merged.set(this.acc);
    merged.set(pcm16k, this.acc.length);
    let o = 0;
    while (merged.length - o >= CHUNK_SAMPLES) {
      this.sendSttAudio(merged.slice(o, o + CHUNK_SAMPLES));
      o += CHUNK_SAMPLES;
    }
    this.acc = merged.slice(o);
  }

  endTurn(): void {
    if (this.cfg.vad !== 'push-to-talk' || !this.manualOpen) return;
    if (this.acc.length) this.sendSttAudio(this.acc);
    this.acc = new Int16Array(0);
    this.manualOpen = false;
    this.sendStt({ event: 'speech_end' });
  }

  startGreeting(instruction: string): void {
    if (this.responding) return;
    void this.runTurn(`Open the conversation now. ${instruction}`);
  }

  interrupt(): void {
    if (!this.responding) return;
    this.cancelTurn(true);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.gen++;
    this.abort?.abort();
    if (this.keepalive) clearInterval(this.keepalive);
    this.keepalive = null;
    for (const ws of [this.stt, this.tts]) {
      try {
        if (ws && ws.readyState <= WebSocket.OPEN) {
          if (ws === this.stt) ws.send(JSON.stringify({ event: 'end' }));
          ws.close(1000);
        }
      } catch {
        /* ignore */
      }
    }
    this.stt = null;
    this.tts = null;
  }

  // ---- helpers ---------------------------------------------------------------------------

  private scrub(text: string): string {
    return safeError(this.apiKey ? text.split(this.apiKey).join('[REDACTED]') : text);
  }

  private emit(e: ProviderEvent): void {
    this.eventCb(e);
  }

  private sttLang(): { language_code: string; mode: string } {
    const env = process.env.SARVAM_STT_LANGUAGE?.trim();
    const lang = this.cfg.language;
    return {
      language_code: env || LANG[lang] || 'en-IN',
      // Hinglish: English words stay Latin, Indic words go to Devanagari (applies to finals only).
      mode: lang === 'hi-en' ? 'codemix' : 'transcribe',
    };
  }

  private ttsLang(): string {
    return LANG[this.cfg.language] ?? 'en-IN';
  }

  /** bulbul:v3 uses plain names (ritu); v4-flash uses personas like ritu_hi_customer. */
  private speaker(): string {
    const override = process.env.SARVAM_TTS_SPEAKER?.trim();
    if (override) return override;
    const v = this.cfg.voice;
    if (this.parts.tts.includes('v4') && !v.includes('_')) {
      return `${v}_${primaryLanguage(this.cfg.language)}_customer`;
    }
    return v;
  }

  // ---- STT -------------------------------------------------------------------------------

  private openStt(): Promise<void> {
    if (this.sttOpening) return this.sttOpening;
    const base =
      this.opts.sttUrl ??
      process.env.SARVAM_STT_URL ??
      'wss://api.sarvam.ai/speech-to-text-realtime/ws';
    const { language_code, mode } = this.sttLang();
    const q = new URLSearchParams({
      language_code,
      model: this.parts.stt,
      stream_type: 'fast',
      mode,
      endpointing: this.cfg.vad === 'server' ? 'vad' : 'manual',
      encoding: 'linear16',
      sample_rate: String(INPUT_RATE),
      silence_duration_ms: String(this.cfg.silenceMs),
      prefix_padding_ms: '300',
    });
    const ws = new WebSocket(`${base}?${q}`, { headers: { 'api-subscription-key': this.apiKey } });
    this.stt = ws;

    const p = new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.sttOpening = null;
        if (err) {
          ws.terminate();
          if (this.stt === ws) this.stt = null;
          reject(err);
        } else {
          this.sttFailures = 0;
          resolve();
        }
      };
      const timer = setTimeout(
        () => finish(new Error('Timed out connecting to Sarvam speech-to-text')),
        this.opts.connectTimeoutMs ?? 10000,
      );
      ws.on('unexpected-response', (_r, res) =>
        finish(
          new Error(
            res.statusCode === 401 || res.statusCode === 403
              ? `Sarvam rejected the API key (HTTP ${res.statusCode})`
              : `Sarvam speech-to-text refused the connection (HTTP ${res.statusCode})`,
          ),
        ),
      );
      ws.on('message', (d) => {
        let ev: Json;
        try {
          ev = JSON.parse(d.toString());
        } catch {
          return;
        }
        if (!settled && ev.event === 'session.begin') return finish();
        if (!settled && ev.event === 'error') {
          return finish(
            new Error(this.scrub(`Sarvam STT error: ${ev.message ?? ev.code ?? 'unknown'}`)),
          );
        }
        this.onSttEvent(ev);
      });
      ws.on('close', (code, reason) => {
        if (!settled) {
          const why =
            code === 1003
              ? 'bad key, quota or rate limit'
              : code === 4000
                ? 'invalid parameter or model'
                : reason.toString();
          return finish(
            new Error(
              this.scrub(`Sarvam speech-to-text closed the connection (code ${code}: ${why})`),
            ),
          );
        }
        if (this.stt === ws) this.stt = null;
        this.manualOpen = false;
        if (!this.closed) this.emit({ type: 'reconnect', attempt: ++this.sttFailures }); // reopened lazily on next audio
      });
      ws.on('error', (e) => {
        if (!settled) finish(new Error(this.scrub(e.message)));
      });
    });
    this.sttOpening = p;
    return p;
  }

  private sendStt(msg: Json): void {
    if (this.stt?.readyState === WebSocket.OPEN) this.stt.send(JSON.stringify(msg));
  }

  private sendSttAudio(chunk: Int16Array): void {
    this.audioSamplesThisTurn += chunk.length;
    if (this.stt?.readyState === WebSocket.OPEN && this.queued.length === 0) {
      this.stt.send(JSON.stringify({ event: 'audio_input', audio: int16ToBase64(chunk) }));
      return;
    }
    // STT is down (idle timeout etc.): buffer up to ~3 s while reconnecting.
    this.queued.push(chunk);
    if (this.queued.length > 30) this.queued.shift();
    if (this.sttOpening || this.sttDead) return;
    if (this.sttFailures > (this.opts.maxSttFailures ?? 3)) {
      this.sttDead = true;
      this.emit({
        type: 'error',
        message: 'Sarvam speech-to-text keeps disconnecting; stop and start a new session.',
        code: 'stt_unavailable',
        fatal: true,
      });
      return;
    }
    this.openStt().then(
      () => {
        for (const q of this.queued.splice(0)) {
          this.stt?.send(JSON.stringify({ event: 'audio_input', audio: int16ToBase64(q) }));
        }
      },
      (e) => {
        this.sttFailures++;
        this.emit({
          type: 'error',
          message: this.scrub(String(e?.message ?? e)),
          code: 'stt_reconnect',
          fatal: false,
        });
      },
    );
  }

  private onSttEvent(ev: Json): void {
    switch (ev.event) {
      case 'vad.speech_start':
        this.emit({ type: 'speech_start' });
        // A cascade has no server-side barge-in: stop our own reply when the user starts talking.
        if (this.responding && this.cfg.vad === 'server') this.cancelTurn(true);
        break;
      case 'vad.speech_end':
        this.markCb('provider_speech_end', performance.now());
        this.emit({ type: 'speech_end' });
        break;
      case 'transcript.partial':
        if (typeof ev.text === 'string') this.inCb(ev.text, false);
        break;
      case 'transcript.final': {
        const text = String(ev.text ?? '').trim();
        this.markCb('stt_final', performance.now());
        if (!text) {
          // Noise / nothing recognised: record an empty turn so benchmarks count it.
          this.emit({
            type: 'error',
            message: 'Sarvam STT returned an empty transcript',
            code: 'empty_transcript',
            fatal: false,
          });
          this.emit({ type: 'turn_complete' });
          break;
        }
        this.inCb(text, true);
        if (this.responding) this.cancelTurn(true);
        void this.runTurn(text);
        break;
      }
      case 'error': {
        const fatal = ev.is_fatal === true || ev.code === 'invalid_subscription_key';
        if (ev.code === 'inactivity_timeout') break; // reopened lazily
        this.emit({
          type: 'error',
          message: this.scrub(`Sarvam STT: ${ev.message ?? ev.code ?? 'error'}`),
          code: String(ev.code ?? ''),
          fatal,
        });
        break;
      }
      default:
        break; // session.begin/end, config.updated, pong
    }
  }

  // ---- TTS -------------------------------------------------------------------------------

  private ensureTts(): Promise<WebSocket> {
    if (this.tts?.readyState === WebSocket.OPEN) return Promise.resolve(this.tts);
    if (this.ttsOpening) return this.ttsOpening;
    const base =
      this.opts.ttsUrl ?? process.env.SARVAM_TTS_URL ?? 'wss://api.sarvam.ai/text-to-speech/ws';
    const q = new URLSearchParams({ model: this.parts.tts, send_completion_event: 'true' });
    const ws = new WebSocket(`${base}?${q}`, { headers: { 'api-subscription-key': this.apiKey } });
    this.tts = ws;

    const p = new Promise<WebSocket>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.ttsOpening = null;
        if (err) {
          ws.terminate();
          if (this.tts === ws) this.tts = null;
          reject(err);
        } else resolve(ws);
      };
      const timer = setTimeout(
        () => finish(new Error('Timed out connecting to Sarvam text-to-speech')),
        this.opts.connectTimeoutMs ?? 10000,
      );
      ws.on('unexpected-response', (_r, res) =>
        finish(
          new Error(
            res.statusCode === 403 || res.statusCode === 401
              ? `Sarvam rejected the API key (HTTP ${res.statusCode})`
              : `Sarvam text-to-speech refused the connection (HTTP ${res.statusCode})`,
          ),
        ),
      );
      ws.on('open', () => {
        // Config must be the first message. A new config would flush, so send it exactly once.
        ws.send(
          JSON.stringify({
            type: 'config',
            data: {
              language_code: this.ttsLang(),
              speaker: this.speaker(),
              pace: 1.0,
              speech_sample_rate: String(OUTPUT_RATE),
              output_audio_codec: 'linear16',
              min_buffer_size: 30,
              max_chunk_length: 150,
            },
          }),
        );
        finish();
      });
      ws.on('message', (d) => {
        if (ws !== this.tts) return; // stale socket from before an interrupt
        let m: Json;
        try {
          m = JSON.parse(d.toString());
        } catch {
          return;
        }
        this.onTtsMessage(m);
      });
      ws.on('close', (code, reason) => {
        if (!settled)
          return finish(
            new Error(this.scrub(`Sarvam text-to-speech closed (code ${code} ${reason})`)),
          );
        if (this.tts === ws) this.tts = null; // reopened on demand
      });
      ws.on('error', (e) => {
        if (!settled) finish(new Error(this.scrub(e.message)));
      });
    });
    this.ttsOpening = p;
    return p;
  }

  private onTtsMessage(m: Json): void {
    if (m.type === 'audio') {
      const ct = String(m.data?.content_type ?? '');
      if (
        ct.includes('mpeg') ||
        ct.includes('mp3') ||
        ct.includes('opus') ||
        ct.includes('aac') ||
        ct.includes('flac')
      ) {
        this.failTurn(`Sarvam TTS returned ${ct}; expected raw PCM (linear16)`);
        return;
      }
      if (!this.responding) return;
      let bytes: Buffer = Buffer.from(String(m.data?.audio ?? ''), 'base64');
      if (bytes.length >= 44 && bytes.toString('ascii', 0, 4) === 'RIFF')
        bytes = stripWavHeader(bytes);
      const pcm = bytesToInt16(bytes);
      if (!pcm.length) return;
      if (!this.firstAudio) {
        this.firstAudio = true;
        this.markCb('tts_first_byte', performance.now());
      }
      this.audioCb(pcm);
    } else if (m.type === 'event' && m.data?.event_type === 'final') {
      this.finals++;
      this.maybeFinish(this.gen);
    } else if (m.type === 'error') {
      this.failTurn(
        this.scrub(`Sarvam TTS: ${m.data?.message ?? 'error'} (${m.data?.code ?? '?'})`),
      );
    }
  }

  // ---- the turn pipeline -----------------------------------------------------------------

  private resetTurnState(): void {
    this.llmDone = false;
    this.flushes = 0;
    this.finals = 0;
    this.ttsChars = 0;
    this.spoken = '';
    this.firstAudio = false;
    this.llmUsage = {};
  }

  private async runTurn(userText: string): Promise<void> {
    const gen = ++this.gen;
    this.resetTurnState();
    this.responding = true;
    const ac = new AbortController();
    this.abort = ac;
    const chunker = new SentenceChunker();
    let reply = '';
    let first = true;

    try {
      const messages = [
        { role: 'system', content: buildInstructions(this.cfg) },
        ...this.history,
        { role: 'user', content: userText },
      ];
      for await (const token of this.streamLlm(messages, ac.signal)) {
        if (gen !== this.gen) return;
        if (first) {
          first = false;
          this.markCb('llm_first_token', performance.now());
        }
        reply += token;
        this.outCb(reply.trim(), false);
        for (const s of chunker.push(token)) await this.speak(s, gen);
      }
      if (gen !== this.gen) return;
      const rest = chunker.flush();
      if (rest) await this.speak(rest, gen);
    } catch (e) {
      if (gen !== this.gen || ac.signal.aborted) return;
      this.failTurn(this.scrub(e instanceof Error ? e.message : String(e)));
      return;
    }
    if (gen !== this.gen) return;
    this.history.push(
      { role: 'user', content: userText },
      { role: 'assistant', content: reply.trim() },
    );
    this.outCb(reply.trim(), true);
    this.llmDone = true;
    this.maybeFinish(gen);
  }

  private async speak(sentence: string, gen: number): Promise<void> {
    const text = cleanForSpeech(sentence);
    if (!text) return;
    const ws = await this.ensureTts();
    if (gen !== this.gen) return;
    ws.send(JSON.stringify({ type: 'text', data: { text } }));
    ws.send(JSON.stringify({ type: 'flush' }));
    this.flushes++;
    this.ttsChars += text.length;
    this.spoken += (this.spoken ? ' ' : '') + sentence;
  }

  private buildUsage(): Usage {
    const u: Usage = {
      audioInSeconds: this.audioSamplesThisTurn / INPUT_RATE,
      ttsChars: this.ttsChars,
    };
    if (this.llmUsage.prompt != null) u.llmInTokens = this.llmUsage.prompt;
    if (this.llmUsage.completion != null) u.llmOutTokens = this.llmUsage.completion;
    if (this.llmUsage.cached != null) u.llmCachedInTokens = this.llmUsage.cached;
    return u;
  }

  private maybeFinish(gen: number): void {
    if (gen !== this.gen || !this.responding || !this.llmDone) return;
    if (this.finals < this.flushes) return;
    this.responding = false;
    if (this.flushes === 0) {
      this.emit({
        type: 'error',
        message: 'Sarvam LLM returned an empty reply',
        code: 'empty_reply',
        fatal: false,
      });
    }
    this.finishTurn();
  }

  private finishTurn(): void {
    this.emit({ type: 'usage', usage: this.buildUsage() });
    this.audioSamplesThisTurn = 0;
    this.emit({ type: 'turn_complete' });
  }

  /** Stop the current reply: abort the LLM stream, drop the TTS socket (its audio is stale). */
  private cancelTurn(emitInterrupted: boolean): void {
    this.gen++;
    this.abort?.abort();
    this.responding = false;
    const ws = this.tts;
    this.tts = null;
    ws?.terminate();
    void this.ensureTts().catch(() => {}); // pre-open for the next turn
    if (this.spoken) this.history.push({ role: 'assistant', content: this.spoken });
    if (emitInterrupted) this.emit({ type: 'interrupted' });
    this.finishTurn();
  }

  private failTurn(message: string): void {
    const wasResponding = this.responding;
    this.gen++;
    this.abort?.abort();
    this.responding = false;
    this.emit({ type: 'error', message, code: 'turn_failed', fatal: false });
    if (wasResponding) this.finishTurn();
  }

  // ---- LLM (OpenAI-compatible SSE) -------------------------------------------------------

  private async *streamLlm(messages: Json[], signal: AbortSignal): AsyncGenerator<string> {
    const url =
      this.opts.llmUrl ?? process.env.SARVAM_LLM_URL ?? 'https://api.sarvam.ai/v1/chat/completions';
    const body: Json = {
      model: this.parts.llm,
      messages,
      stream: true,
      max_tokens: this.opts.maxTokens ?? 400,
    };
    // Reasoning adds latency and eats max_tokens; -conversations has it off permanently.
    if (!this.parts.llm.endsWith('-conversations')) body.reasoning_effort = null;

    let res: Response | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'api-subscription-key': this.apiKey },
        body: JSON.stringify(body),
        signal,
      });
      if ((res.status === 429 || res.status === 503) && attempt === 0) {
        await new Promise((r) => setTimeout(r, 400)); // one retry before the first token
        continue;
      }
      break;
    }
    if (!res || !res.ok || !res.body) {
      const status = res?.status ?? 0;
      const detail = res ? (await res.text().catch(() => '')).slice(0, 200) : '';
      throw new Error(
        status === 401 || status === 403
          ? `Sarvam rejected the API key (HTTP ${status})`
          : status === 402
            ? 'Sarvam credits are exhausted (HTTP 402)'
            : status === 429 || status === 503
              ? `Sarvam is rate-limiting or overloaded (HTTP ${status})`
              : `Sarvam LLM error (HTTP ${status}) ${detail}`,
      );
    }

    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') return;
        let j: Json;
        try {
          j = JSON.parse(data);
        } catch {
          continue;
        }
        if (j.usage) {
          if (process.env.DEBUG_USAGE) console.debug('[sarvam usage raw]', JSON.stringify(j.usage));
          this.llmUsage = {
            prompt: j.usage.prompt_tokens,
            completion: j.usage.completion_tokens,
            cached: j.usage.prompt_tokens_details?.cached_tokens,
          };
        }
        const t = j.choices?.[0]?.delta?.content;
        if (typeof t === 'string' && t) yield t;
      }
    }
  }
}

function stripWavHeader(b: Buffer): Buffer {
  // Find the 'data' chunk; fall back to the canonical 44-byte header.
  const i = b.indexOf('data', 12, 'ascii');
  return i >= 0 && i + 8 <= b.length ? b.subarray(i + 8) : b.subarray(44);
}
