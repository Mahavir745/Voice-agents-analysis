import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProviderEvent, SessionConfig } from '@bakeoff/shared';
import { FakeGemini } from './fake-gemini';
import { GeminiProvider } from './gemini';

const cfg: SessionConfig = {
  provider: 'gemini',
  model: 'gemini-3.8-live',
  voice: 'Kore',
  language: 'hi',
  systemPrompt: 'Be brief.',
  vad: 'push-to-talk',
  silenceMs: 700,
};

function collect(p: GeminiProvider) {
  const events: ProviderEvent[] = [];
  const ins: [string, boolean][] = [];
  const outs: [string, boolean][] = [];
  let samples = 0;
  p.onEvent((e) => events.push(e));
  p.onTranscriptIn((t, f) => ins.push([t, f]));
  p.onTranscriptOut((t, f) => outs.push([t, f]));
  p.onAudioOut((a) => (samples += a.length));
  return {
    events,
    ins,
    outs,
    get samples() {
      return samples;
    },
  };
}

const until = async (fn: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!fn() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  expect(fn(), 'condition within timeout').toBe(true);
};

const KEY = 'AIza-test-key-0123456789';
let fake: FakeGemini;
const make = (extra = {}) => new GeminiProvider({ apiKey: KEY, baseUrl: fake.baseUrl, ...extra });

beforeEach(async () => {
  fake = new FakeGemini();
  await fake.ready;
});
afterEach(() => fake.close());

describe('GeminiProvider against a fake Live server (real @google/genai client)', () => {
  it('sends a correct setup message (server VAD)', async () => {
    const p = make();
    await p.connect({ ...cfg, vad: 'server' });
    const setup = fake.received.find((m) => m.setup)!.setup;
    expect(setup.model).toContain('gemini-3.8-live');
    expect(setup.generationConfig.responseModalities).toEqual(['AUDIO']);
    expect(setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName).toBe(
      'Kore',
    );
    expect(setup.systemInstruction.parts[0].text).toContain('Be brief.');
    expect(setup.systemInstruction.parts[0].text).toContain('Hindi');
    expect(setup.inputAudioTranscription).toBeDefined();
    expect(setup.outputAudioTranscription).toBeDefined();
    expect(setup.realtimeInputConfig.automaticActivityDetection).toMatchObject({
      disabled: false,
      silenceDurationMs: 700,
    });
    expect(setup.realtimeInputConfig.activityHandling).toBe('START_OF_ACTIVITY_INTERRUPTS');
    await p.close();
  });

  it('connects on the v1alpha Live path (v1beta returns 404 for current Live models)', async () => {
    const p = make();
    await p.connect(cfg);
    expect(fake.requestUrls[0]).toContain(
      '/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContent',
    );
    await p.close();
  });

  it('disables automatic VAD in push-to-talk mode', async () => {
    const p = make();
    await p.connect(cfg);
    const setup = fake.received.find((m) => m.setup)!.setup;
    expect(setup.realtimeInputConfig.automaticActivityDetection.disabled).toBe(true);
    await p.close();
  });

  it('streams 16 kHz mic audio unchanged with the right mime type', async () => {
    const p = make();
    await p.connect({ ...cfg, vad: 'server' });
    for (let i = 0; i < 10; i++) p.sendAudioChunk(new Int16Array(320).fill(500));
    await until(() => fake.received.filter((m) => m.realtimeInput?.audio).length === 10);
    const first = fake.received.find((m) => m.realtimeInput?.audio)!.realtimeInput.audio;
    expect(first.mimeType).toBe('audio/pcm;rate=16000');
    expect(Buffer.from(first.data, 'base64').length).toBe(640); // 320 samples, not resampled
    await p.close();
  });

  it('push-to-talk turn: activityStart once, activityEnd on endTurn, audio, transcripts, usage, ordering', async () => {
    const p = make();
    const c = collect(p);
    await p.connect(cfg);
    for (let i = 0; i < 5; i++) p.sendAudioChunk(new Int16Array(320).fill(500));
    p.endTurn();
    await until(() => c.events.some((e) => e.type === 'turn_complete'));

    const rt = fake.received.map((m) => m.realtimeInput).filter(Boolean);
    expect(rt.filter((r) => r.activityStart)).toHaveLength(1);
    expect(rt.filter((r) => r.activityEnd)).toHaveLength(1);
    expect(rt.findIndex((r) => r.activityStart)).toBeLessThan(rt.findIndex((r) => r.audio));
    expect(c.samples).toBe(7200);
    expect(c.ins.at(-1)).toEqual(['नमस्ते जी', true]);
    expect(c.outs.at(-1)).toEqual(['Hello world', true]);
    const kinds = c.events.map((e) => e.type);
    expect(kinds.indexOf('usage')).toBeLessThan(kinds.indexOf('turn_complete'));
    expect(c.events.find((e) => e.type === 'usage')).toMatchObject({
      usage: { audioInTokens: 100, textInTokens: 40, audioOutTokens: 150, textOutTokens: 15 }, // 10 + 5 thought
    });
    await p.close();
  });

  it('waits briefly for usageMetadata that arrives after turnComplete', async () => {
    fake.usageAfterTurnComplete = true;
    const p = make();
    const c = collect(p);
    await p.connect(cfg);
    p.sendAudioChunk(new Int16Array(320).fill(500));
    p.endTurn();
    await until(() => c.events.some((e) => e.type === 'turn_complete'));
    const kinds = c.events.map((e) => e.type);
    expect(kinds).toContain('usage');
    expect(kinds.indexOf('usage')).toBeLessThan(kinds.indexOf('turn_complete'));
    await p.close();
  });

  it('server-side barge-in: interrupted then turn_complete', async () => {
    fake.mode = 'hold';
    const p = make();
    const c = collect(p);
    await p.connect(cfg);
    p.sendAudioChunk(new Int16Array(320).fill(500));
    p.endTurn();
    await until(() => c.samples > 0);
    fake.sockets[0]!.send(JSON.stringify({ serverContent: { interrupted: true } }));
    fake.sockets[0]!.send(JSON.stringify({ serverContent: { turnComplete: true } }));
    await until(() => c.events.some((e) => e.type === 'turn_complete'), 3000);
    const kinds = c.events.map((e) => e.type);
    expect(kinds.indexOf('interrupted')).toBeLessThan(kinds.indexOf('turn_complete'));
    await p.close();
  });

  it('Interrupt button: closes the turn locally and drops the server remainder', async () => {
    fake.mode = 'hold';
    const p = make();
    const c = collect(p);
    await p.connect(cfg);
    p.sendAudioChunk(new Int16Array(320).fill(500));
    p.endTurn();
    await until(() => c.samples > 0);
    const before = c.samples;
    p.interrupt();
    await until(() => c.events.some((e) => e.type === 'turn_complete'));
    expect(c.events.map((e) => e.type)).toContain('interrupted');

    // Server keeps going for the cancelled reply: audio must be ignored, no second turn_complete.
    fake.audioChunk(fake.sockets[0]!);
    fake.sockets[0]!.send(JSON.stringify({ serverContent: { turnComplete: true } }));
    await new Promise((r) => setTimeout(r, 150));
    expect(c.samples).toBe(before);
    expect(c.events.filter((e) => e.type === 'turn_complete')).toHaveLength(1);
    await p.close();
  });

  it('reconnects after a drop and resumes with the saved session handle', async () => {
    const p = make({ maxReconnects: 1, reconnectBaseMs: 10 });
    const c = collect(p);
    await p.connect(cfg);
    await until(() => true);
    await new Promise((r) => setTimeout(r, 50)); // let the resumption handle arrive
    fake.sockets[0]!.terminate();
    await until(() => fake.connections === 2);
    await until(() => c.events.some((e) => e.type === 'error' && e.code === 'reconnected'));
    const setups = fake.received.filter((m) => m.setup);
    expect(setups).toHaveLength(2);
    expect(setups[1]!.setup.sessionResumption).toMatchObject({ handle: 'handle-1' });
    expect(c.events.some((e) => e.type === 'reconnect' && e.attempt === 1)).toBe(true);
    await p.close();
  });

  it('fails clearly without a key; scrubs the key from server close reasons', async () => {
    const saved = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    await expect(new GeminiProvider({ baseUrl: fake.baseUrl }).connect(cfg)).rejects.toThrow(
      /GEMINI_API_KEY is not set/,
    );
    if (saved) process.env.GEMINI_API_KEY = saved;

    fake.closeOnConnect = { code: 1008, reason: `API key not valid: ${KEY}` };
    const err = await make()
      .connect(cfg)
      .catch((e) => e as Error);
    expect((err as Error).message).toMatch(/closed the connection/);
    expect((err as Error).message).not.toContain(KEY);
  });
});

describe('GeminiProvider tool calling', () => {
  it('declares get_weather and answers a toolCall with a toolResponse', async () => {
    fake.mode = 'tool';
    const p = make();
    const c = collect(p);
    p.onEvent((e) => {
      c.events.push(e);
      if (e.type === 'tool_call') p.sendToolResult(e.id, e.name, { temperature_c: 31 });
    });
    await p.connect({ ...cfg, tools: true });
    const decl = fake.received.find((m) => m.setup)!.setup.tools[0].functionDeclarations[0];
    expect(decl.name).toBe('get_weather');
    expect(decl.parameters.required).toEqual(['city']);

    p.sendAudioChunk(new Int16Array(320).fill(500));
    p.endTurn();
    await until(() => c.events.some((e) => e.type === 'turn_complete'));
    expect(c.events.find((e) => e.type === 'tool_call')).toMatchObject({
      id: 'f1',
      name: 'get_weather',
      args: { city: 'Mumbai' },
    });
    const tr = fake.received.find((m) => m.toolResponse)!.toolResponse.functionResponses[0];
    expect(tr).toMatchObject({
      id: 'f1',
      name: 'get_weather',
      response: { output: { temperature_c: 31 } },
    });
    expect(c.events.filter((e) => e.type === 'turn_complete')).toHaveLength(1);
    expect(c.samples).toBe(2400);
    await p.close();
  });
});
