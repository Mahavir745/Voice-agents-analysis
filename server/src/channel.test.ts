import { describe, expect, it } from 'vitest';
import type { MarkName, ProviderEvent, ServerMsg, SessionConfig } from '@bakeoff/shared';
import { Channel } from './channel';
import { Store } from './db/store';
import type { VoiceProvider } from './providers/types';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** A stub provider that asks for get_weather and only finishes after receiving the tool result. */
class ToolStub implements VoiceProvider {
  readonly id = 'openai' as const;
  readonly kind = 'native-s2s' as const;
  private ev: (e: ProviderEvent) => void = () => {};
  results: { id: string; name: string; output: unknown }[] = [];
  async connect(_cfg: SessionConfig) {}
  sendAudioChunk() {}
  endTurn() {
    this.ev({ type: 'tool_call', id: 'c1', name: 'get_weather', args: { city: 'Mumbai' } });
  }
  sendToolResult(id: string, name: string, output: unknown) {
    this.results.push({ id, name, output });
    this.ev({ type: 'turn_complete' });
  }
  interrupt() {}
  onAudioOut() {}
  onTranscriptIn() {}
  onTranscriptOut() {}
  onEvent(cb: (e: ProviderEvent) => void) {
    this.ev = cb;
  }
  onMark(_cb: (n: MarkName, t: number) => void) {}
  async close() {}
}

describe('Channel tool handling', () => {
  it('answers get_weather with the fake implementation and records the call in the turn metrics', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bakeoff-ch-'));
    try {
      const store = new Store(dir, path.join(dir, 'audio'), ':memory:');
      const stub = new ToolStub();
      const msgs: ServerMsg[] = [];
      const ch = new Channel(store, { json: (m) => msgs.push(m) }, null, {
        providerFactory: () => stub,
      });
      await ch.start({
        provider: 'openai',
        model: 'gpt-realtime-2.1',
        voice: 'marin',
        language: 'en',
        systemPrompt: 'x',
        vad: 'push-to-talk',
        silenceMs: 700,
        tools: true,
      });
      ch.commit(performance.now());
      expect(stub.results).toHaveLength(1);
      expect(stub.results[0]).toMatchObject({ id: 'c1', name: 'get_weather' });
      expect(stub.results[0]!.output).toMatchObject({ city: 'Mumbai', temperature_c: 31 });
      const m = msgs.find((x) => x.type === 'turn_metrics');
      expect(m && m.type === 'turn_metrics' && m.metrics.toolCalls).toEqual([
        { name: 'get_weather', args: { city: 'Mumbai' } },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
