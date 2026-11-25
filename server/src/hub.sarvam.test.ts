import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import type { ClientMsg, ServerMsg, SessionConfig } from '@bakeoff/shared';
import { Store } from './db/store';
import { handleSession } from './hub';
import { FakeSarvam } from './providers/fake-sarvam';

/** Browser -> hub -> Sarvam cascade -> fake Sarvam, including usage -> cost from config/pricing.json. */
describe('hub + Sarvam cascade (fake STT/LLM/TTS)', () => {
  let dir: string;
  let store: Store;
  let hub: WebSocketServer;
  let fake: FakeSarvam;
  const names = ['SARVAM_API_KEY', 'SARVAM_STT_URL', 'SARVAM_TTS_URL', 'SARVAM_LLM_URL'] as const;
  const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));

  beforeAll(async () => {
    fake = new FakeSarvam();
    await fake.ready;
    process.env.SARVAM_API_KEY = 'sk_' + 'test_0123456789abcdef';
    process.env.SARVAM_STT_URL = fake.sttUrl;
    process.env.SARVAM_TTS_URL = fake.ttsUrl;
    process.env.SARVAM_LLM_URL = fake.llmUrl;
    dir = mkdtempSync(path.join(tmpdir(), 'bakeoff-sar-'));
    store = new Store(dir, path.join(dir, 'audio'), ':memory:');
    hub = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    hub.on('connection', (ws) => handleSession(ws, store));
    await new Promise((r) => hub.once('listening', r));
  });
  afterAll(() => {
    hub.close();
    fake.close();
    rmSync(dir, { recursive: true, force: true });
    for (const n of names) {
      if (saved[n] === undefined) delete process.env[n];
      else process.env[n] = saved[n];
    }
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
      provider: 'sarvam',
      model: 'saaras:v4 + sarvam-105b-conversations + bulbul:v3',
      voice: 'ritu',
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
    expect(m.provider).toBe('sarvam');
    expect(m.t0Source).toBe('manual-commit');
    expect(m.breakdown.stt_final).toBeDefined();
    expect(m.breakdown.llm_first_token).toBeDefined();
    expect(m.breakdown.tts_first_byte).toBeDefined();
    expect(m.transcriptIn).toBe(fake.finalText);
    expect(m.transcriptOut).toBe('Hello there. How are you today?');
    expect(m.replyAudioMs).toBeCloseTo(200, 0); // 2 sentences x 2400 samples @ 24 kHz
    expect(audioBytes).toBe(4800 * 2);
    expect(m.ttfbMs).not.toBeNull();
    // STT 0.2 s @ 0.49/min + LLM (50 in*10 + 20 out*25)/1e6 + TTS 30 chars @ 3/1k, INR -> USD at 88
    expect(m.costUsd).toBeCloseTo(((0.2 / 60) * 0.49 + 0.001 + 0.09) / 88, 7);
  }, 15000);
});
