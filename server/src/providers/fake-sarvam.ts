import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket as WS } from 'ws';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const port = (s: { address(): unknown }) => (s.address() as AddressInfo).port;

/** Fakes of Sarvam's three services (STT WebSocket, LLM SSE over HTTP, TTS WebSocket). */
export class FakeSarvam {
  // STT
  stt: WebSocketServer;
  sttReceived: Json[] = [];
  sttQuery = new URLSearchParams();
  sttHeaders: Record<string, string | string[] | undefined> = {};
  sttSockets: WS[] = [];
  sttConnections = 0;
  /** In manual endpointing, answer speech_end with partial + final of this text. */
  finalText = 'नमस्ते आप कैसे हैं';
  // TTS
  tts: WebSocketServer;
  ttsReceived: Json[] = [];
  ttsQuery = new URLSearchParams();
  ttsSockets: WS[] = [];
  ttsConnections = 0;
  wavMode = false;
  ttsError = false;
  // LLM
  llm: http.Server;
  llmRequests: { headers: http.IncomingHttpHeaders; body: Json }[] = [];
  llmTokens = ['Hello ', 'there. ', 'How are ', 'you today?'];
  llmMode: 'normal' | 'hold' = 'normal';
  llmStatuses: number[] = []; // consumed one per request before streaming normally
  llmAborted = 0;
  llmFinished = 0;
  private release: (() => void) | null = null;
  private released = false;
  ready: Promise<void>;

  constructor() {
    this.stt = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    this.tts = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    this.llm = http.createServer((req, res) => void this.onLlm(req, res));
    this.llm.listen(0, '127.0.0.1');
    this.ready = Promise.all([
      new Promise((r) => this.stt.once('listening', r)),
      new Promise((r) => this.tts.once('listening', r)),
      new Promise((r) => this.llm.once('listening', r)),
    ]).then(() => undefined);

    this.stt.on('connection', (ws, req) => {
      this.sttConnections++;
      this.sttSockets.push(ws);
      this.sttHeaders = req.headers;
      this.sttQuery = new URL(req.url ?? '/', 'http://x').searchParams;
      ws.send(JSON.stringify({ event: 'session.begin', request_id: 'r1', config: {} }));
      ws.on('message', (d) => {
        const m = JSON.parse(d.toString());
        this.sttReceived.push(m);
        if (m.event === 'speech_end') this.say(this.finalText);
      });
    });

    this.tts.on('connection', (ws, req) => {
      this.ttsConnections++;
      this.ttsSockets.push(ws);
      this.ttsQuery = new URL(req.url ?? '/', 'http://x').searchParams;
      let pending = '';
      ws.on('message', (d) => {
        const m = JSON.parse(d.toString());
        this.ttsReceived.push(m);
        if (this.ttsError && m.type === 'text') {
          ws.send(JSON.stringify({ type: 'error', data: { message: 'bad speaker', code: 422 } }));
          return;
        }
        if (m.type === 'text') pending += m.data.text;
        if (m.type === 'flush') {
          ws.send(JSON.stringify(this.audioMsg(2400)));
          ws.send(JSON.stringify({ type: 'event', data: { event_type: 'final', text: pending } }));
          pending = '';
        }
      });
    });
  }

  get sttUrl() {
    return `ws://127.0.0.1:${port(this.stt)}/speech-to-text-realtime/ws`;
  }
  get ttsUrl() {
    return `ws://127.0.0.1:${port(this.tts)}/text-to-speech/ws`;
  }
  get llmUrl() {
    return `http://127.0.0.1:${port(this.llm)}/v1/chat/completions`;
  }
  get urls() {
    return { sttUrl: this.sttUrl, ttsUrl: this.ttsUrl, llmUrl: this.llmUrl };
  }

  /** What the real STT does in VAD mode: partial, then final, optionally with VAD events. */
  say(text: string, withVad = false) {
    const ws = this.sttSockets.at(-1)!;
    const send = (m: Json) => ws.send(JSON.stringify(m));
    if (withVad) send({ event: 'vad.speech_end', utterance_idx: 0, confidence: '0.9' });
    if (text) send({ event: 'transcript.partial', utterance_idx: 0, text: text.slice(0, 5) });
    send({ event: 'transcript.final', utterance_idx: 0, text });
  }

  private audioMsg(samples: number): Json {
    const pcm = Buffer.from(new Int16Array(samples).fill(1000).buffer);
    let bytes = pcm;
    if (this.wavMode) {
      const h = Buffer.alloc(44);
      h.write('RIFF', 0, 'ascii');
      h.writeUInt32LE(36 + pcm.length, 4);
      h.write('WAVEfmt ', 8, 'ascii');
      h.writeUInt32LE(16, 16);
      h.writeUInt16LE(1, 20);
      h.writeUInt16LE(1, 22);
      h.writeUInt32LE(24000, 24);
      h.writeUInt32LE(48000, 28);
      h.writeUInt16LE(2, 32);
      h.writeUInt16LE(16, 34);
      h.write('data', 36, 'ascii');
      h.writeUInt32LE(pcm.length, 40);
      bytes = Buffer.concat([h, pcm]);
    }
    return {
      type: 'audio',
      data: { content_type: 'audio/wav', audio: bytes.toString('base64'), request_id: 'q' },
    };
  }

  private async onLlm(req: http.IncomingMessage, res: http.ServerResponse) {
    let raw = '';
    for await (const c of req) raw += c;
    this.llmRequests.push({ headers: req.headers, body: JSON.parse(raw) });
    this.released = false;
    const status = this.llmStatuses.shift();
    if (status && status !== 200) {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'nope' } }));
      return;
    }
    let closed = false;
    res.on('close', () => {
      if (!closed && !res.writableFinished) this.llmAborted++;
      closed = true;
    });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const tok = (t: string) =>
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`);
    const tokens = this.llmMode === 'hold' ? this.llmTokens.slice(0, 3) : this.llmTokens;
    for (const t of tokens) {
      if (closed) return;
      tok(t);
      await new Promise((r) => setTimeout(r, 5));
    }
    if (this.llmMode === 'hold') {
      if (!this.released)
        await new Promise<void>((r) => {
          this.release = r;
          res.on('close', () => r());
        });
      if (closed) return;
      tok(this.llmTokens.slice(3).join(''));
    }
    res.write(
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 20 } })}\n\n`,
    );
    res.write('data: [DONE]\n\n');
    this.llmFinished++;
    res.end();
  }

  releaseLlm() {
    this.released = true;
    this.release?.();
  }

  close() {
    this.stt.close();
    this.tts.close();
    this.llm.close();
    this.llm.closeAllConnections?.();
    [...this.sttSockets, ...this.ttsSockets].forEach((s) => s.terminate());
  }
}
