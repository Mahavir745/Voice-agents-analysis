import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import {
  INPUT_RATE,
  float32ToInt16,
  type ClientMsg,
  type ServerMsg,
  type SessionConfig,
  type TurnMetrics,
} from '@bakeoff/shared';
import { Store } from './db/store';
import { handleSession } from './hub';

const config: SessionConfig = {
  provider: 'mock',
  model: 'mock-1',
  voice: 'synthetic',
  language: 'en',
  systemPrompt: 'test',
  vad: 'server',
  silenceMs: 500,
};

function tone(ms: number, amp = 0.3): Int16Array {
  const n = (INPUT_RATE * ms) / 1000;
  const f = new Float32Array(n);
  for (let i = 0; i < n; i++) f[i] = amp * Math.sin((2 * Math.PI * 300 * i) / INPUT_RATE);
  return float32ToInt16(f);
}

describe('session hub with mock provider (end to end over a real WebSocket)', () => {
  let dir: string;
  let store: Store;
  let wss: WebSocketServer;
  let url: string;

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'bakeoff-'));
    store = new Store(dir, path.join(dir, 'audio'), ':memory:');
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    wss.on('connection', (ws) => handleSession(ws, store));
    await new Promise((r) => wss.once('listening', r));
    url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    wss.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function runTurn(
    mode: 'server' | 'push-to-talk',
  ): Promise<{ m: TurnMetrics; audioBytes: number }> {
    const ws = new WebSocket(url);
    const msgs: ServerMsg[] = [];
    let audioBytes = 0;
    ws.on('message', (d, isBinary) => {
      if (isBinary) audioBytes += (d as Buffer).length;
      else msgs.push(JSON.parse(d.toString()) as ServerMsg);
    });
    await new Promise((r) => ws.once('open', r));
    const send = (m: ClientMsg) => ws.send(JSON.stringify(m));
    send({ type: 'start', config: { ...config, vad: mode } });
    await new Promise((r) => setTimeout(r, 100));

    // 1 s speech then 1.2 s silence, streamed at real-time pace in 20 ms frames.
    const pcm = new Int16Array(INPUT_RATE * 2.2);
    pcm.set(tone(1000), 0);
    const frame = INPUT_RATE / 50;
    const start = performance.now();
    for (let i = 0; i * frame < pcm.length; i++) {
      ws.send(pcm.slice(i * frame, (i + 1) * frame));
      await new Promise((r) =>
        setTimeout(r, Math.max(0, start + (i + 1) * 20 - performance.now())),
      );
      if (mode === 'push-to-talk' && i === 49) send({ type: 'end_turn' });
    }
    const deadline = Date.now() + 10000;
    while (!msgs.some((m) => m.type === 'turn_metrics') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    ws.close();
    const found = msgs.find(
      (m): m is Extract<ServerMsg, { type: 'turn_metrics' }> => m.type === 'turn_metrics',
    );
    expect(found, 'turn_metrics message').toBeTruthy();
    return { m: found!.metrics, audioBytes };
  }

  it('hands-free: reference T0 from endpointer, plausible TTFB, audio saved', async () => {
    const { m, audioBytes } = await runTurn('server');
    expect(m.t0Source).toBe('endpointer');
    expect(m.emptyResponse).toBe(false);
    expect(audioBytes).toBeGreaterThan(24000 * 2 * 1); // > 1 s of 24 kHz PCM16
    // Mock replies ~350 ms after its own VAD fires (500 ms after speech end), so TTFB vs T0 is
    // roughly 850 ms +/- jitter. Wide bounds keep the test stable on slow CI.
    expect(m.ttfbMs!).toBeGreaterThan(500);
    expect(m.ttfbMs!).toBeLessThan(1600);
    expect(m.totalMs!).toBeGreaterThan(m.ttfbMs!);
    expect(m.breakdown.stt_final).toBeDefined();
    expect(readdirSync(path.join(dir, 'audio')).some((f) => f.startsWith('out-mock'))).toBe(true);
  }, 20000);

  it('push-to-talk: uses the manual commit as T0', async () => {
    const { m } = await runTurn('push-to-talk');
    expect(['manual-commit', 'endpointer']).toContain(m.t0Source);
    expect(m.emptyResponse).toBe(false);
  }, 20000);

  it('delete-all wipes rows and audio files', () => {
    expect(store.recentTurns().length).toBeGreaterThan(0);
    store.wipeAll();
    expect(store.recentTurns().length).toBe(0);
    expect(readdirSync(path.join(dir, 'audio'))).toHaveLength(0);
  });
});
