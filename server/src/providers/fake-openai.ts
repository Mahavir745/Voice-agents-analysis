import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket as WS } from 'ws';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Minimal fake of the OpenAI Realtime WebSocket, following the documented event names. */
export class FakeOpenAI {
  wss: WebSocketServer;
  ready: Promise<void>;
  received: Json[] = [];
  headers: Record<string, string | string[] | undefined> = {};
  url = '';
  connections = 0;
  sockets: WS[] = [];
  mode: 'normal' | 'hold' | 'error' | 'tool' = 'normal';
  toolAnswered = false;

  constructor(reject401 = false) {
    this.wss = new WebSocketServer({
      port: 0,
      host: '127.0.0.1',
      verifyClient: reject401 ? (_i, cb) => cb(false, 401, 'Unauthorized') : undefined,
    });
    this.ready = new Promise<void>((r) => this.wss.once('listening', () => r()));
    this.wss.on('connection', (ws, req) => {
      this.connections++;
      this.sockets.push(ws);
      this.headers = req.headers;
      this.url = req.url ?? '';
      ws.on('message', (d) => this.onMessage(ws, JSON.parse(d.toString())));
    });
  }
  get base(): string {
    return `ws://127.0.0.1:${(this.wss.address() as AddressInfo).port}/v1/realtime`;
  }
  private sendJson(ws: WS, m: Json) {
    ws.send(JSON.stringify(m));
  }
  private delta(ws: WS, samples = 2400) {
    const pcm = new Int16Array(samples).fill(1000);
    this.sendJson(ws, {
      type: 'response.output_audio.delta',
      item_id: 'out1',
      delta: Buffer.from(pcm.buffer).toString('base64'),
    });
  }
  private onMessage(ws: WS, m: Json) {
    this.received.push(m);
    if (m.type === 'conversation.item.create' && m.item?.type === 'function_call_output') {
      this.toolAnswered = true;
      return;
    }
    if (m.type === 'response.create' && this.mode === 'tool' && !this.toolAnswered) {
      // First response of a tool turn: the model asks for get_weather and stops.
      this.sendJson(ws, { type: 'response.created', response: { id: 'r0' } });
      this.sendJson(ws, {
        type: 'response.output_item.done',
        item: {
          type: 'function_call',
          name: 'get_weather',
          call_id: 'call1',
          arguments: '{"city":"Mumbai"}',
        },
      });
      this.sendJson(ws, {
        type: 'response.done',
        response: { status: 'completed', usage: { input_token_details: { audio_tokens: 50 } } },
      });
      return;
    }
    if (m.type === 'session.update')
      this.sendJson(ws, { type: 'session.updated', session: m.session });
    else if (m.type === 'input_audio_buffer.commit')
      this.sendJson(ws, { type: 'input_audio_buffer.committed', item_id: 'in1' });
    else if (m.type === 'response.cancel')
      this.sendJson(ws, { type: 'response.done', response: { status: 'cancelled' } });
    else if (m.type === 'response.create') {
      if (this.mode === 'error') {
        this.sendJson(ws, {
          type: 'error',
          error: { code: 'rate_limit_exceeded', message: 'slow down' },
        });
        return;
      }
      this.sendJson(ws, { type: 'response.created', response: { id: 'r1' } });
      this.sendJson(ws, {
        type: 'response.output_item.added',
        item: { type: 'message', id: 'out1' },
      });
      this.delta(ws);
      if (this.mode === 'hold') return; // keep "speaking" until cancelled
      this.delta(ws);
      this.delta(ws);
      this.sendJson(ws, { type: 'response.output_audio_transcript.delta', delta: 'Hello ' });
      this.sendJson(ws, { type: 'response.output_audio_transcript.delta', delta: 'world' });
      this.sendJson(ws, {
        type: 'response.output_audio_transcript.done',
        transcript: 'Hello world',
      });
      this.sendJson(ws, {
        type: 'response.done',
        response: {
          status: 'completed',
          usage: {
            input_token_details: {
              audio_tokens: 100,
              text_tokens: 20,
              cached_tokens_details: { audio_tokens: 40 },
            },
            output_token_details: { audio_tokens: 150, text_tokens: 10 },
          },
        },
      });
      // Real API: the input transcript can arrive AFTER response.done.
      setTimeout(
        () =>
          this.sendJson(ws, {
            type: 'conversation.item.input_audio_transcription.completed',
            item_id: 'in1',
            transcript: ' नमस्ते ',
          }),
        80,
      );
    }
  }
  close() {
    this.wss.close();
    this.sockets.forEach((s) => s.terminate());
  }
}
