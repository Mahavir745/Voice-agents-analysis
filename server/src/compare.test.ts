import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import {
  INPUT_RATE,
  decodeWav,
  encodeWav,
  float32ToInt16,
  type ClipInfo,
  type CompareClientMsg,
  type CompareServerMsg,
  type SessionConfig,
  type TurnMetrics,
} from '@bakeoff/shared';
import { saveClip } from './clips';
import { handleCompare } from './compare';
import { Store } from './db/store';

const base: SessionConfig = {
  provider: 'mock',
  model: 'mock-1',
  voice: 'synthetic',
  language: 'en',
  systemPrompt: 'test',
  vad: 'server',
  silenceMs: 500,
};

function clipWav(): Uint8Array {
  const n = (ms: number) => Math.round((INPUT_RATE * ms) / 1000);
  const f = new Float32Array(n(200) + n(1000) + n(300)); // 300 ms of silence after the speech;
  for (let i = 0; i < n(1000); i++)
    f[n(200) + i] = 0.3 * Math.sin((2 * Math.PI * 300 * i) / INPUT_RATE);
  return encodeWav(float32ToInt16(f), INPUT_RATE);
}

describe('side-by-side hub (mock providers, real WebSocket)', () => {
  let dir: string;
  let store: Store;
  let wss: WebSocketServer;
  let url: string;
  let clip: ClipInfo;
  const savedKey = process.env.OPENAI_API_KEY;

  beforeAll(async () => {
    delete process.env.OPENAI_API_KEY; // the third channel must fail to connect
    dir = mkdtempSync(path.join(tmpdir(), 'bakeoff-cmp-'));
    store = new Store(dir, path.join(dir, 'audio'), ':memory:');
    clip = saveClip(store.audioDir, 'hello', clipWav());
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    wss.on('connection', (ws) => handleCompare(ws, store));
    await new Promise((r) => wss.once('listening', r));
    url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    wss.close();
    rmSync(dir, { recursive: true, force: true });
    if (savedKey !== undefined) process.env.OPENAI_API_KEY = savedKey;
  });

  async function open() {
    const ws = new WebSocket(url);
    const msgs: CompareServerMsg[] = [];
    ws.on('message', (d, bin) => {
      if (!bin) msgs.push(JSON.parse(d.toString()) as CompareServerMsg);
    });
    await new Promise((r) => ws.once('open', r));
    const send = (m: CompareClientMsg) => ws.send(JSON.stringify(m));
    const until = async (fn: () => boolean, ms = 25000) => {
      const end = Date.now() + ms;
      while (!fn() && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
      expect(fn(), 'condition within timeout').toBe(true);
    };
    const turns = (channel: number): TurnMetrics[] =>
      msgs.flatMap((m) =>
        m.type === 'channel' && m.channel === channel && m.msg.type === 'turn_metrics'
          ? [m.msg.metrics]
          : [],
      );
    return { ws, msgs, send, until, turns };
  }

  const readInput = (file: string | null) =>
    decodeWav(readFileSync(path.join(store.audioDir, file!)));

  it('clip, server VAD: identical input bytes and the same offline T0 for every provider; a failing provider does not block the others', async () => {
    const { ws, msgs, send, until, turns } = await open();
    send({
      type: 'start',
      configs: [base, { ...base }, { ...base, provider: 'openai', model: 'gpt-realtime-2.1' }],
    });
    await until(() => msgs.some((m) => m.type === 'compare_ready'));
    const ready = msgs.find((m) => m.type === 'compare_ready') as Extract<
      CompareServerMsg,
      { type: 'compare_ready' }
    >;
    expect(ready.ok).toEqual([true, true, false]);
    const err = msgs.find((m) => m.type === 'channel' && m.channel === 2 && m.msg.type === 'error');
    expect(JSON.stringify(err)).toContain('OPENAI_API_KEY is not set');

    send({ type: 'play_clip', clipId: clip.id });
    await until(() => turns(0).length === 1 && turns(1).length === 1);
    ws.close();

    const [a, b] = [turns(0)[0]!, turns(1)[0]!];
    expect(a.t0Source).toBe('file-reference');
    expect(b.t0Source).toBe('file-reference');
    // Mock replies 350 ms (+/-120) after its VAD fires 500 ms after speech end.
    for (const m of [a, b]) {
      expect(m.ttfbMs!).toBeGreaterThan(600);
      expect(m.ttfbMs!).toBeLessThan(1400);
    }
    expect(Math.abs(a.ttfbMs! - b.ttfbMs!)).toBeLessThan(300);

    // Byte-identical input: clip + 1.5 s of digital silence, same for both providers.
    const ia = readInput(a.inputAudioFile);
    const ib = readInput(b.inputAudioFile);
    expect(ia.sampleRate).toBe(INPUT_RATE);
    expect(Buffer.from(ia.samples.buffer).equals(Buffer.from(ib.samples.buffer))).toBe(true);
    const original = decodeWav(readFileSync(path.join(store.audioDir, clip.file))).samples;
    expect(ia.samples.length).toBe(original.length + 24000);
    expect(Array.from(ia.samples.subarray(0, original.length))).toEqual(Array.from(original));

    // Both providers' sessions are tied together by one group id.
    const groups = store.db.prepare('SELECT DISTINCT group_id FROM sessions').all();
    expect(groups).toHaveLength(1);
  }, 40000);

  it('clip, push-to-talk: stops at the end of speech and commits all providers', async () => {
    const { ws, msgs, send, until, turns } = await open();
    send({
      type: 'start',
      configs: [
        { ...base, vad: 'push-to-talk' },
        { ...base, vad: 'push-to-talk' },
      ],
    });
    await until(() => msgs.some((m) => m.type === 'compare_ready'));
    send({ type: 'play_clip', clipId: clip.id });
    await until(() => turns(0).length === 1 && turns(1).length === 1);
    ws.close();
    const m = turns(0)[0]!;
    expect(m.t0Source).toBe('file-reference');
    expect(m.ttfbMs!).toBeGreaterThan(250); // commit ~100 ms after speech end + 350 ms mock delay
    expect(m.ttfbMs!).toBeLessThan(900);
    const input = readInput(m.inputAudioFile);
    // No trailing silence in push-to-talk: speech end (1200 ms) + 100 ms tail.
    expect(Math.abs(input.samples.length - 1300 * 16)).toBeLessThanOrEqual(320);
  }, 40000);

  it('live mic: the same frames reach every provider and T0 comes from the shared endpointer', async () => {
    const { ws, msgs, send, until, turns } = await open();
    send({ type: 'start', configs: [base, { ...base }] });
    await until(() => msgs.some((m) => m.type === 'compare_ready'));
    const pcm = new Int16Array(INPUT_RATE * 2.2);
    pcm.set(
      decodeWav(readFileSync(path.join(store.audioDir, clip.file))).samples.subarray(0, INPUT_RATE),
    );
    const start = performance.now();
    for (let i = 0; i * 320 < pcm.length; i++) {
      ws.send(pcm.slice(i * 320, (i + 1) * 320));
      await new Promise((r) =>
        setTimeout(r, Math.max(0, start + (i + 1) * 20 - performance.now())),
      );
    }
    await until(() => turns(0).length === 1 && turns(1).length === 1);
    ws.close();
    expect(turns(0)[0]!.t0Source).toBe('endpointer');
    expect(turns(1)[0]!.t0Source).toBe('endpointer');
    const ia = readInput(turns(0)[0]!.inputAudioFile);
    const ib = readInput(turns(1)[0]!.inputAudioFile);
    expect(Buffer.from(ia.samples.buffer).equals(Buffer.from(ib.samples.buffer))).toBe(true);
  }, 40000);

  it('reports clear playback errors', async () => {
    const { ws, msgs, send, until } = await open();
    send({ type: 'play_clip', clipId: clip.id }); // nothing connected
    await until(() => msgs.some((m) => m.type === 'playback' && m.state === 'error'));
    send({ type: 'start', configs: [base] });
    await until(() => msgs.some((m) => m.type === 'compare_ready'));
    send({ type: 'play_clip', clipId: 'clip-nope-00000000' });
    await until(
      () => msgs.filter((m) => m.type === 'playback' && m.state === 'error').length === 2,
    );
    const errors = msgs.filter((m) => m.type === 'playback' && m.state === 'error') as Extract<
      CompareServerMsg,
      { type: 'playback' }
    >[];
    expect(errors[0]!.message).toMatch(/No provider/);
    expect(errors[1]!.message).toMatch(/Clip not found/);
    ws.close();
  });
});
