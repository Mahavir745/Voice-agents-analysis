import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MarkName, ProviderEvent, SessionConfig } from '@bakeoff/shared';
import { FakeSarvam } from './fake-sarvam';
import { SarvamProvider, parseCascade } from './sarvam';

const cfg: SessionConfig = {
  provider: 'sarvam',
  model: 'saaras:v4 + sarvam-105b-conversations + bulbul:v3',
  voice: 'ritu',
  language: 'hi',
  systemPrompt: 'Be brief.',
  vad: 'push-to-talk',
  silenceMs: 700,
};
const KEY = 'sk_' + 'test_0123456789abcdef';

function collect(p: SarvamProvider) {
  const events: ProviderEvent[] = [];
  const ins: [string, boolean][] = [];
  const outs: [string, boolean][] = [];
  const marks: [MarkName, number][] = [];
  let samples = 0;
  p.onEvent((e) => events.push(e));
  p.onTranscriptIn((t, f) => ins.push([t, f]));
  p.onTranscriptOut((t, f) => outs.push([t, f]));
  p.onMark((n, t) => marks.push([n, t]));
  p.onAudioOut((a) => (samples += a.length));
  return {
    events,
    ins,
    outs,
    marks,
    get samples() {
      return samples;
    },
    kinds: () => events.map((e) => e.type),
  };
}

const until = async (fn: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!fn() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  expect(fn(), 'condition within timeout').toBe(true);
};
const speak = (p: SarvamProvider, frames = 10) => {
  for (let i = 0; i < frames; i++) p.sendAudioChunk(new Int16Array(320).fill(500)); // 20 ms each
  p.endTurn();
};

let fake: FakeSarvam;
const make = () => new SarvamProvider({ apiKey: KEY, ...fake.urls, connectTimeoutMs: 2000 });

beforeEach(async () => {
  fake = new FakeSarvam();
  await fake.ready;
});
afterEach(() => fake.close());

describe('parseCascade', () => {
  it('splits stt + llm + tts and fills defaults', () => {
    expect(parseCascade('a + b + c')).toEqual({ stt: 'a', llm: 'b', tts: 'c' });
    expect(parseCascade('')).toEqual({
      stt: 'saaras:v4',
      llm: 'sarvam-105b-conversations',
      tts: 'bulbul:v3',
    });
  });
});

describe('SarvamProvider cascade against fake STT / LLM / TTS', () => {
  it('opens STT and TTS up front with the documented parameters and key header', async () => {
    const p = make();
    await p.connect({ ...cfg, vad: 'server', language: 'hi-en' });
    expect(fake.sttHeaders['api-subscription-key']).toBe(KEY);
    const q = fake.sttQuery;
    expect(q.get('language_code')).toBe('hi-IN');
    expect(q.get('model')).toBe('saaras:v4');
    expect(q.get('mode')).toBe('codemix');
    expect(q.get('endpointing')).toBe('vad');
    expect(q.get('encoding')).toBe('linear16');
    expect(q.get('sample_rate')).toBe('16000');
    expect(q.get('silence_duration_ms')).toBe('700');
    expect(fake.ttsQuery.get('model')).toBe('bulbul:v3');
    await until(() => fake.ttsReceived.some((m) => m.type === 'config'));
    const config = fake.ttsReceived.find((m) => m.type === 'config')!.data;
    expect(config).toMatchObject({
      language_code: 'hi-IN',
      speaker: 'ritu',
      speech_sample_rate: '24000',
      output_audio_codec: 'linear16',
    });
    await p.close();
  });

  it('uses manual endpointing for push-to-talk and batches mic audio into 100 ms frames', async () => {
    const p = make();
    await p.connect(cfg);
    expect(fake.sttQuery.get('endpointing')).toBe('manual');
    expect(fake.sttQuery.get('mode')).toBe('transcribe');
    speak(p, 12); // 240 ms: two full 100 ms frames + a 40 ms tail flushed on release
    await until(() => fake.sttReceived.some((m) => m.event === 'speech_end'));
    const events = fake.sttReceived.map((m) => m.event);
    expect(events[0]).toBe('speech_start');
    const audio = fake.sttReceived.filter((m) => m.event === 'audio_input');
    expect(audio.map((m) => Buffer.from(m.audio, 'base64').length)).toEqual([3200, 3200, 1280]);
    expect(events.at(-1)).toBe('speech_end');
    await p.close();
  });

  it('full turn: STT final -> LLM stream -> per-sentence TTS -> ordered completion with usage and marks', async () => {
    const p = make();
    const c = collect(p);
    await p.connect(cfg);
    speak(p);
    await until(() => c.kinds().includes('turn_complete'));

    // LLM request: system prompt + user text, streaming, no reasoning flag for -conversations.
    const req = fake.llmRequests[0]!;
    expect(req.headers['api-subscription-key']).toBe(KEY);
    expect(req.body.model).toBe('sarvam-105b-conversations');
    expect(req.body.stream).toBe(true);
    expect('reasoning_effort' in req.body).toBe(false);
    expect(req.body.messages[0].role).toBe('system');
    expect(req.body.messages[0].content).toContain('Be brief.');
    expect(req.body.messages.at(-1)).toEqual({ role: 'user', content: fake.finalText });

    // Each sentence went to TTS with its own flush.
    const texts = fake.ttsReceived.filter((m) => m.type === 'text').map((m) => m.data.text);
    expect(texts).toEqual(['Hello there.', 'How are you today?']);
    expect(fake.ttsReceived.filter((m) => m.type === 'flush')).toHaveLength(2);
    expect(c.samples).toBe(4800);

    expect(c.ins.at(-1)).toEqual([fake.finalText, true]);
    expect(c.outs.at(-1)).toEqual(['Hello there. How are you today?', true]);
    const names = c.marks.map(([n]) => n);
    expect(names.indexOf('stt_final')).toBeLessThan(names.indexOf('llm_first_token'));
    expect(names.indexOf('llm_first_token')).toBeLessThan(names.indexOf('tts_first_byte'));

    const usage = c.events.find((e) => e.type === 'usage');
    expect(usage).toMatchObject({
      usage: {
        llmInTokens: 50,
        llmOutTokens: 20,
        ttsChars: 'Hello there.How are you today?'.length,
      },
    });
    expect((usage as { usage: { audioInSeconds: number } }).usage.audioInSeconds).toBeCloseTo(
      0.2,
      2,
    );
    const kinds = c.kinds();
    expect(kinds.indexOf('usage')).toBeLessThan(kinds.indexOf('turn_complete'));
    await p.close();
  });

  it('streams: the first sentence reaches TTS while the LLM is still generating', async () => {
    fake.llmMode = 'hold';
    const p = make();
    const c = collect(p);
    await p.connect(cfg);
    speak(p);
    await until(() => fake.ttsReceived.some((m) => m.type === 'text'));
    expect(fake.llmFinished).toBe(0); // LLM stream not finished yet
    expect(fake.ttsReceived.find((m) => m.type === 'text')!.data.text).toBe('Hello there.');
    expect(c.kinds()).not.toContain('turn_complete');
    fake.releaseLlm();
    await until(() => c.kinds().includes('turn_complete'));
    await p.close();
  });

  it('keeps conversation history across turns', async () => {
    const p = make();
    const c = collect(p);
    await p.connect(cfg);
    speak(p);
    await until(() => c.kinds().filter((k) => k === 'turn_complete').length === 1);
    fake.finalText = 'और बताइए';
    speak(p);
    await until(() => c.kinds().filter((k) => k === 'turn_complete').length === 2);
    const msgs = fake.llmRequests[1]!.body.messages;
    expect(msgs.map((m: { role: string }) => m.role)).toEqual([
      'system',
      'user',
      'assistant',
      'user',
    ]);
    expect(msgs[2].content).toBe('Hello there. How are you today?');
    await p.close();
  });

  it('interrupt(): aborts the LLM, resets TTS, emits interrupted + turn_complete, ignores stale audio', async () => {
    fake.llmMode = 'hold';
    const p = make();
    const c = collect(p);
    await p.connect(cfg);
    speak(p);
    await until(() => c.samples > 0);
    const before = c.samples;
    p.interrupt();
    await until(() => c.kinds().includes('turn_complete'));
    expect(c.kinds()).toContain('interrupted');
    await until(() => fake.llmAborted === 1);
    await until(() => fake.ttsConnections === 2); // fresh TTS socket pre-opened for the next turn
    await new Promise((r) => setTimeout(r, 100));
    expect(c.samples).toBe(before);
    expect(c.kinds().filter((k) => k === 'turn_complete')).toHaveLength(1);
    await p.close();
  });

  it('hands-free barge-in: STT speech_start while replying stops the reply', async () => {
    fake.llmMode = 'hold';
    const p = make();
    const c = collect(p);
    await p.connect({ ...cfg, vad: 'server' });
    fake.say(fake.finalText, true);
    await until(() => c.samples > 0);
    fake.sttSockets
      .at(-1)!
      .send(JSON.stringify({ event: 'vad.speech_start', utterance_idx: 1, confidence: '0.9' }));
    await until(() => c.kinds().includes('interrupted'));
    expect(c.kinds()).toContain('turn_complete');
    expect(c.kinds()).toContain('speech_end'); // from the first utterance's VAD events
    await p.close();
  });

  it('strips a WAV header from TTS audio if the server sends one', async () => {
    fake.wavMode = true;
    const p = make();
    const c = collect(p);
    await p.connect(cfg);
    speak(p);
    await until(() => c.kinds().includes('turn_complete'));
    expect(c.samples).toBe(4800); // not 4800 + header bytes
    await p.close();
  });

  it('empty transcript records an error and an empty turn instead of hanging', async () => {
    fake.finalText = '';
    const p = make();
    const c = collect(p);
    await p.connect(cfg);
    speak(p);
    await until(() => c.kinds().includes('turn_complete'));
    expect(c.events.find((e) => e.type === 'error')).toMatchObject({
      code: 'empty_transcript',
      fatal: false,
    });
    expect(fake.llmRequests).toHaveLength(0);
    await p.close();
  });

  it('retries the LLM once on 429, then succeeds', async () => {
    fake.llmStatuses = [429];
    const p = make();
    const c = collect(p);
    await p.connect(cfg);
    speak(p);
    await until(() => c.kinds().includes('turn_complete'));
    expect(fake.llmRequests).toHaveLength(2);
    expect(c.kinds()).not.toContain('error');
    await p.close();
  });

  it('LLM 403 surfaces a clear non-fatal error and still closes the turn', async () => {
    fake.llmStatuses = [403];
    const p = make();
    const c = collect(p);
    await p.connect(cfg);
    speak(p);
    await until(() => c.kinds().includes('turn_complete'));
    const err = c.events.find((e) => e.type === 'error') as { message: string };
    expect(err.message).toMatch(/rejected the API key/);
    expect(err.message).not.toContain(KEY);
    await p.close();
  });

  it('TTS error fails the turn cleanly', async () => {
    fake.ttsError = true;
    const p = make();
    const c = collect(p);
    await p.connect(cfg);
    speak(p);
    await until(() => c.kinds().includes('turn_complete'));
    expect(c.events.find((e) => e.type === 'error')).toMatchObject({ code: 'turn_failed' });
    await p.close();
  });

  it('maps bulbul:v4-flash voices to persona ids', async () => {
    const p = make();
    await p.connect({ ...cfg, model: 'saaras:v4 + sarvam-105b-conversations + bulbul:v4-flash' });
    await until(() => fake.ttsReceived.some((m) => m.type === 'config'));
    expect(fake.ttsReceived.find((m) => m.type === 'config')!.data.speaker).toBe(
      'ritu_hi_customer',
    );
    await p.close();
  });

  it('fails clearly without a key', async () => {
    const saved = process.env.SARVAM_API_KEY;
    delete process.env.SARVAM_API_KEY;
    await expect(new SarvamProvider({ ...fake.urls }).connect(cfg)).rejects.toThrow(
      /SARVAM_API_KEY is not set/,
    );
    if (saved) process.env.SARVAM_API_KEY = saved;
  });
});
