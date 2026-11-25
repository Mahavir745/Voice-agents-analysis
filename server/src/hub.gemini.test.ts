import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import type { ClientMsg, ServerMsg, SessionConfig } from '@bakeoff/shared';
import { Store } from './db/store';
import { handleSession } from './hub';
import { FakeGemini } from './providers/fake-gemini';

/** Browser -> hub -> Gemini adapter -> fake Gemini Live, including usage -> cost from config/pricing.json. */
describe('hub + Gemini adapter (fake Live server)', () => {
  let dir: string;
  let store: Store;
  let hub: WebSocketServer;
  let fake: FakeGemini;
  const saved = { key: process.env.GEMINI_API_KEY, url: process.env.GEMINI_BASE_URL };

  beforeAll(async () => {
    fake = new FakeGemini();
    await fake.ready;
    process.env.GEMINI_API_KEY = 'AIza-test-123456';
    process.env.GEMINI_BASE_URL = fake.baseUrl;
    dir = mkdtempSync(path.join(tmpdir(), 'bakeoff-gem-'));
    store = new Store(dir, path.join(dir, 'audio'), ':memory:');
    hub = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    hub.on('connection', (ws) => handleSession(ws, store));
    await new Promise((r) => hub.once('listening', r));
  });
  afterAll(() => {
    hub.close();
    fake.close();
    rmSync(dir, { recursive: true, force: true });
    if (saved.key === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = saved.key;
    if (saved.url === undefined) delete process.env.GEMINI_BASE_URL;
    else process.env.GEMINI_BASE_URL = saved.url;
  });

  it('returns per-turn metrics with transcripts, usage and an estimated cost', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${(hub.address() as AddressInfo).port}`);
    const msgs: ServerMsg[] = [];
    let audioBytes = 0;
    ws.on('message', (d, bin) => {
      if (bin) audioBytes += (d as Buffer).length;
      else msgs.push(JSON.parse(d.toString()) as ServerMsg);
    });
    await new Promise((r) => ws.once('open', r));
    const config: SessionConfig = {
      provider: 'gemini',
      model: 'gemini-3.8-live',
      voice: 'Kore',
      language: 'hi',
      systemPrompt: 'x',
      vad: 'push-to-talk',
      silenceMs: 700,
    };
    ws.send(JSON.stringify({ type: 'start', config } satisfies ClientMsg));
    const deadline = Date.now() + 5000;
    while (!msgs.some((m) => m.type === 'ready') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(msgs.some((m) => m.type === 'ready')).toBe(true);

    for (let i = 0; i < 10; i++) ws.send(new Int16Array(320)); // silence
    ws.send(JSON.stringify({ type: 'end_turn' } satisfies ClientMsg));
    while (!msgs.some((m) => m.type === 'turn_metrics') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    ws.close();

    const m = msgs.find(
      (x): x is Extract<ServerMsg, { type: 'turn_metrics' }> => x.type === 'turn_metrics',
    )!.metrics;
    expect(m.provider).toBe('gemini');
    expect(m.t0Source).toBe('manual-commit');
    expect(m.transcriptIn).toBe('नमस्ते जी');
    expect(m.transcriptOut).toBe('Hello world');
    expect(m.replyAudioMs).toBeCloseTo(300, 0); // 7200 samples @ 24 kHz
    expect(audioBytes).toBe(7200 * 2);
    expect(m.ttfbMs).not.toBeNull();
    // (100 audio-in*3 + 150 audio-out*12 + 40 text-in*0.75 + (10+5 thought) text-out*4.5) / 1e6
    expect(m.costUsd).toBeCloseTo(0.0021975, 7);
  }, 15000);
});
