import { useEffect, useState } from 'react';
import { api } from './api';

export interface ProviderInfo {
  label: string;
  kind: 'native-s2s' | 'cascaded' | 'mock';
  models: string[];
  voices: string[];
}

export interface AppConfig {
  providers: Record<string, unknown> & {
    defaults?: { silenceMs: number; language: string };
    languages: string[];
  };
  prompts: { default: string };
  keys: Record<string, boolean>;
  implemented: string[];
}

export const providerInfo = (cfg: AppConfig, id: string): ProviderInfo | undefined =>
  cfg.providers[id] as ProviderInfo | undefined;

export function useAppConfig(): { cfg: AppConfig | null; error: string } {
  const [cfg, setCfg] = useState<AppConfig | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    api<AppConfig>('/api/config')
      .then(setCfg)
      .catch((e) => setError(String(e)));
  }, []);
  return { cfg, error };
}

export const KIND_LABEL: Record<ProviderInfo['kind'], string> = {
  'native-s2s': 'native speech-to-speech',
  cascaded: 'cascaded pipeline (STT, LLM, TTS)',
  mock: 'mock (synthetic)',
};
