import type { ProviderId } from '@bakeoff/shared';
import { GeminiProvider } from './gemini';
import { MockProvider } from './mock';
import { OpenAIProvider } from './openai';
import { SarvamProvider } from './sarvam';
import type { VoiceProvider } from './types';

/** Adding a provider = one adapter file + one line here + entries in config/*.json. */
const factories: Partial<Record<ProviderId, () => VoiceProvider>> = {
  mock: () => new MockProvider(),
  openai: () => new OpenAIProvider(),
  gemini: () => new GeminiProvider(),
  sarvam: () => new SarvamProvider(),
};

export function createProvider(id: ProviderId): VoiceProvider {
  const f = factories[id];
  if (!f) throw new Error(`Provider "${id}" is not implemented yet`);
  return f();
}

export function implementedProviders(): ProviderId[] {
  return Object.keys(factories) as ProviderId[];
}
