import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket as WS } from 'ws';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * Minimal fake of the Gemini Live WebSocket (BidiGenerateContent), following the documented
 * message names. The official SDK is pointed at it via baseUrl, so the real client code runs.
 */
export class FakeGemini {
  wss: WebSocketServer;
  ready: Promise<void>;
  received: Json[] = [];
  requestUrls: string[] = [];
  sockets: WS[] = [];
  connections = 0;
  mode: 'normal' | 'hold' | 'tool' = 'normal';
  /** If set, the server closes the socket right after the handshake with this code/reason. */
  closeOnConnect: { code: number; reason: string } | null = null;
  /** Send usageMetadata after turnComplete instead of before (real ordering is not guaranteed). */
  usageAfterTurnComplete = false;

  constructor() {
    this.wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    this.ready = new Promise<void>((r) => this.wss.once('listening', () => r()));
    this.wss.on('connection', (ws, req) => {
      this.connections++;
      this.sockets.push(ws);
      this.requestUrls.push(req.url ?? '');
      if (this.closeOnConnect) {
        ws.close(this.closeOnConnect.code, this.closeOnConnect.reason);
        return;
      }
      ws.on('message', (d) => this.onMessage(ws, JSON.parse(d.toString())));
    });
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${(this.wss.address() as AddressInfo).port}`;
  }

  private sendJson(ws: WS, m: Json) {
    ws.send(JSON.stringify(m));
  }

  audioChunk(ws: WS, samples = 2400) {
    const pcm = new Int16Array(samples).fill(1000);
    this.sendJson(ws, {
      serverContent: {
        modelTurn: {
          parts: [
            {
              inlineData: {
                mimeType: 'audio/pcm;rate=24000',
                data: Buffer.from(pcm.buffer).toString('base64'),
              },
            },
          ],
        },
      },
    });
  }

  private usage() {
    return {
      usageMetadata: {
        promptTokenCount: 140,
        responseTokenCount: 160,
        thoughtsTokenCount: 5,
        promptTokensDetails: [
          { modality: 'AUDIO', tokenCount: 100 },
          { modality: 'TEXT', tokenCount: 40 },
        ],
        responseTokensDetails: [
          { modality: 'AUDIO', tokenCount: 150 },
          { modality: 'TEXT', tokenCount: 10 },
        ],
      },
    };
  }

  private onMessage(ws: WS, m: Json) {
    this.received.push(m);
    if (m.setup) {
      this.sendJson(ws, { setupComplete: {} });
      this.sendJson(ws, { sessionResumptionUpdate: { newHandle: 'handle-1', resumable: true } });
    } else if (m.realtimeInput?.activityEnd && this.mode === 'tool') {
      this.sendJson(ws, {
        toolCall: { functionCalls: [{ id: 'f1', name: 'get_weather', args: { city: 'Mumbai' } }] },
      });
    } else if (m.toolResponse) {
      this.audioChunk(ws);
      this.sendJson(ws, {
        serverContent: { outputTranscription: { text: 'It is warm in Mumbai' } },
      });
      this.sendJson(ws, this.usage());
      this.sendJson(ws, { serverContent: { turnComplete: true } });
    } else if (m.realtimeInput?.activityEnd) {
      this.audioChunk(ws);
      if (this.mode === 'hold') return;
      this.audioChunk(ws);
      this.audioChunk(ws);
      this.sendJson(ws, { serverContent: { inputTranscription: { text: 'नमस्ते ' } } });
      this.sendJson(ws, { serverContent: { inputTranscription: { text: 'जी' } } });
      this.sendJson(ws, { serverContent: { outputTranscription: { text: 'Hello ' } } });
      this.sendJson(ws, { serverContent: { outputTranscription: { text: 'world' } } });
      this.sendJson(ws, { serverContent: { generationComplete: true } });
      if (!this.usageAfterTurnComplete) this.sendJson(ws, this.usage());
      this.sendJson(ws, { serverContent: { turnComplete: true } });
      if (this.usageAfterTurnComplete) setTimeout(() => this.sendJson(ws, this.usage()), 60);
    }
  }

  close() {
    this.wss.close();
    this.sockets.forEach((s) => s.terminate());
  }
}
