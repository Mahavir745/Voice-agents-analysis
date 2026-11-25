import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProviderEvent, SessionConfig } from '@bakeoff/shared';
import { FakeOpenAI } from './fake-openai';
import { OpenAIProvider } from './openai';

const cfg: SessionConfig = {
  provider: 'openai',
  model: 'gpt-realtime-2.1',
  voice: 'marin',
  language: 'hi',
  systemPrompt: 'Be brief.',
  vad: 'push-to-talk',
  silenceMs: 700,
};

function collect(p: OpenAIProvider) {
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

let fake: FakeOpenAI;
beforeEach(async () => {
  fake = new FakeOpenAI();
  await fake.ready;
});
afterEach(() => fake.close());

describe('OpenAIProvider against a fake Realtime server', () => {
  it('connects with bearer auth + model and sends a correct session.update', async () => {
    const p = new OpenAIProvider({ url: fake.base, apiKey: 'test-key-123456' });
    await p.connect({ ...cfg, vad: 'server' });
    expect(fake.headers.authorization).toBe('Bearer test-key-123456');
    expect(fake.url).toContain('model=gpt-realtime-2.1');
    const s = fake.received.find((m) => m.type === 'session.update')!.session;
    expect(s.type).toBe('realtime');
    expect(s.output_modalities).toEqual(['audio']);
    expect(s.audio.input.format).toEqual({ type: 'audio/pcm', rate: 24000 });
    expect(s.audio.output.format).toEqual({ type: 'audio/pcm', rate: 24000 });
    expect(s.audio.output.voice).toBe('marin');
    expect(s.audio.input.turn_detection).toMatchObject({
      type: 'server_vad',
      silence_duration_ms: 700,
      interrupt_response: true,
    });
    expect(s.audio.input.transcription.language).toBe('hi');
    expect(s.instructions).toContain('Be brief.');
    expect(s.instructions).toContain('Hindi');
    await p.close();
  });

  it('disables server VAD in push-to-talk mode', async () => {
    const p = new OpenAIProvider({ url: fake.base, apiKey: 'k-12345678' });
    await p.connect(cfg);
    const s = fake.received.find((m) => m.type === 'session.update')!.session;
    expect(s.audio.input.turn_detection).toBeNull();
    await p.close();
  });

  it('configures input noise reduction and can greet before user audio', async () => {
    const p = new OpenAIProvider({ url: fake.base, apiKey: 'k-12345678' });
    await p.connect({ ...cfg, noiseReduction: 'near_field' });
    const s = fake.received.find((m) => m.type === 'session.update')!.session;
    expect(s.audio.input.noise_reduction).toEqual({ type: 'near_field', strength: 1 });

    p.startGreeting('Say a short welcome and invite the user to speak.');
    await until(() => fake.received.some((m) => m.type === 'response.create'));
    const greeting = fake.received.find((m) => m.type === 'response.create')!;
    expect(greeting.response.output_modalities).toEqual(['audio']);
    expect(greeting.response.instructions).toContain('short welcome');
    await p.close();
  });

  it('resamples 16 kHz mic audio to 24 kHz before appending', async () => {
    const p = new OpenAIProvider({ url: fake.base, apiKey: 'k-12345678' });
    await p.connect(cfg);
    for (let i = 0; i < 50; i++) p.sendAudioChunk(new Int16Array(320).fill(500)); // 1 s @16k
    await until(
      () => fake.received.filter((m) => m.type === 'input_audio_buffer.append').length >= 49,
    );
    await new Promise((r) => setTimeout(r, 50));
    const bytes = fake.received
      .filter((m) => m.type === 'input_audio_buffer.append')
      .reduce((n, m) => n + Buffer.from(m.audio, 'base64').length, 0);
    expect(bytes / 2).toBeGreaterThan(23800); // ~24000 samples (minus filter latency)
    expect(bytes / 2).toBeLessThanOrEqual(24000);
    await p.close();
  });

  it('push-to-talk turn: commit + response.create, audio out, transcripts, usage, ordered completion', async () => {
    const p = new OpenAIProvider({ url: fake.base, apiKey: 'k-12345678' });
    const c = collect(p);
    await p.connect(cfg);
    p.sendAudioChunk(new Int16Array(320).fill(500));
    p.endTurn();
    await until(() => c.events.some((e) => e.type === 'turn_complete'));

    const types = fake.received.map((m) => m.type);
    expect(types).toContain('input_audio_buffer.commit');
    expect(types).toContain('response.create');
    expect(c.samples).toBe(7200);
    expect(c.outs.at(-1)).toEqual(['Hello world', true]);
    // The input transcript arrived after response.done but BEFORE the turn was closed.
    expect(c.ins.at(-1)).toEqual(['नमस्ते', true]);
    const kinds = c.events.map((e) => e.type);
    expect(kinds.indexOf('usage')).toBeLessThan(kinds.indexOf('turn_complete'));
    const usage = c.events.find((e) => e.type === 'usage');
    expect(usage).toMatchObject({
      usage: {
        audioInTokens: 100,
        textInTokens: 20,
        cachedInTokens: 40,
        audioOutTokens: 150,
        textOutTokens: 10,
      },
    });
    await p.close();
  });

  it('interrupt(): response.cancel + truncate, then interrupted and turn_complete', async () => {
    fake.mode = 'hold';
    const p = new OpenAIProvider({ url: fake.base, apiKey: 'k-12345678' });
    const c = collect(p);
    await p.connect(cfg);
    p.endTurn();
    await until(() => c.samples > 0);
    p.interrupt();
    await until(() => c.events.some((e) => e.type === 'turn_complete'));

    const trunc = fake.received.find((m) => m.type === 'conversation.item.truncate')!;
    expect(trunc.item_id).toBe('out1');
    expect(trunc.content_index).toBe(0);
    expect(typeof trunc.audio_end_ms).toBe('number');
    expect(fake.received.some((m) => m.type === 'response.cancel')).toBe(true);
    const kinds = c.events.map((e) => e.type);
    expect(kinds.indexOf('interrupted')).toBeLessThan(kinds.indexOf('turn_complete'));
    await p.close();
  });

  it('surfaces provider errors as non-fatal events', async () => {
    fake.mode = 'error';
    const p = new OpenAIProvider({ url: fake.base, apiKey: 'k-12345678' });
    const c = collect(p);
    await p.connect(cfg);
    p.endTurn();
    await until(() => c.events.some((e) => e.type === 'error'));
    expect(c.events.find((e) => e.type === 'error')).toMatchObject({
      code: 'rate_limit_exceeded',
      fatal: false,
    });
    await p.close();
  });

  it('reconnects once after an abnormal drop and re-sends session.update', async () => {
    const p = new OpenAIProvider({
      url: fake.base,
      apiKey: 'k-12345678',
      maxReconnects: 1,
      reconnectBaseMs: 10,
    });
    const c = collect(p);
    await p.connect(cfg);
    fake.sockets[0]!.terminate(); // abnormal close (1006)
    await until(() => fake.connections === 2);
    await until(() => c.events.some((e) => e.type === 'error' && e.code === 'reconnected'));
    expect(c.events.some((e) => e.type === 'reconnect' && e.attempt === 1)).toBe(true);
    expect(fake.received.filter((m) => m.type === 'session.update')).toHaveLength(2);
    await p.close();
  });

  it('fails clearly without a key, and never echoes the key on HTTP 401', async () => {
    const saved = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    await expect(new OpenAIProvider({ url: fake.base }).connect(cfg)).rejects.toThrow(
      /OPENAI_API_KEY is not set/,
    );
    if (saved) process.env.OPENAI_API_KEY = saved;

    const bad = new FakeOpenAI(true);
    await bad.ready;
    const secret = 'sk-' + 'test-SECRET-should-not-leak';
    const err = await new OpenAIProvider({ url: bad.base, apiKey: secret })
      .connect(cfg)
      .catch((e) => e as Error);
    bad.close();
    expect((err as Error).message).toMatch(/rejected the API key/);
    expect((err as Error).message).not.toContain(secret);
  });
});

describe('OpenAIProvider tool calling', () => {
  const toolCfg = { ...cfg, tools: true };

  it('offers get_weather and keeps the tool round trip inside ONE turn', async () => {
    fake.mode = 'tool';
    const p = new OpenAIProvider({ url: fake.base, apiKey: 'k-12345678' });
    const c = collect(p);
    p.onEvent((e) => {
      c.events.push(e);
      if (e.type === 'tool_call') p.sendToolResult(e.id, e.name, { temperature_c: 31 });
    });
    await p.connect(toolCfg);
    const session = fake.received.find((m) => m.type === 'session.update')!.session;
    expect(session.tools[0]).toMatchObject({ type: 'function', name: 'get_weather' });
    expect(session.tool_choice).toBe('auto');

    p.endTurn();
    await until(() => c.events.some((e) => e.type === 'turn_complete'));
    const call = c.events.find((e) => e.type === 'tool_call');
    expect(call).toMatchObject({ id: 'call1', name: 'get_weather', args: { city: 'Mumbai' } });
    expect(c.events.filter((e) => e.type === 'turn_complete')).toHaveLength(1);

    const types = fake.received.map((m) => m.type);
    expect(types.filter((t) => t === 'response.create')).toHaveLength(2); // original + after tool output
    const out = fake.received.find((m) => m.type === 'conversation.item.create')!;
    expect(out.item).toMatchObject({ type: 'function_call_output', call_id: 'call1' });
    expect(JSON.parse(out.item.output)).toEqual({ temperature_c: 31 });
    expect(types.indexOf('conversation.item.create')).toBeLessThan(
      types.lastIndexOf('response.create'),
    );
    expect(c.samples).toBe(7200); // the spoken answer came after the tool result
    await p.close();
  });

  it('also works when the tool result arrives after the first response has finished', async () => {
    fake.mode = 'tool';
    const p = new OpenAIProvider({ url: fake.base, apiKey: 'k-12345678' });
    const c = collect(p);
    p.onEvent((e) => {
      c.events.push(e);
      if (e.type === 'tool_call')
        setTimeout(() => p.sendToolResult(e.id, e.name, { ok: true }), 150);
    });
    await p.connect(toolCfg);
    p.endTurn();
    await until(() => c.events.some((e) => e.type === 'turn_complete'));
    expect(fake.received.filter((m) => m.type === 'response.create')).toHaveLength(2);
    await p.close();
  });
});
