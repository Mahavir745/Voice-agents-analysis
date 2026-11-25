import { describe, expect, it } from 'vitest';
import { computeCostUsd, type Pricing } from './cost';

const pricing: Pricing = {
  fx: { INR_per_USD: 80 },
  openai: {
    m: {
      currency: 'USD',
      audio_in_per_1m_tokens: 32,
      audio_out_per_1m_tokens: 64,
      audio_cached_per_1m_tokens: 0.4,
      text_in_per_1m_tokens: 4,
      text_out_per_1m_tokens: 24,
    },
  },
};

describe('computeCostUsd', () => {
  it('prices audio and text tokens from the config table', () => {
    const c = computeCostUsd(
      'openai',
      'm',
      { audioInTokens: 1000, audioOutTokens: 500, textInTokens: 200, textOutTokens: 100 },
      pricing,
    );
    // 1000*32 + 500*64 + 200*4 + 100*24 = 32000+32000+800+2400 = 67200 per 1e6
    expect(c).toBeCloseTo(0.0672, 6);
  });

  it('bills cached input at the cached rate, not the full audio rate', () => {
    const c = computeCostUsd('openai', 'm', { audioInTokens: 1000, cachedInTokens: 600 }, pricing);
    expect(c).toBeCloseTo((400 * 32 + 600 * 0.4) / 1e6, 8);
  });

  it('returns null (not 0) for unknown model or missing usage', () => {
    expect(computeCostUsd('openai', 'nope', { audioInTokens: 1 }, pricing)).toBeNull();
    expect(computeCostUsd('openai', 'm', null, pricing)).toBeNull();
  });

  it('converts INR to USD with the configured rate', () => {
    const p: Pricing = {
      fx: { INR_per_USD: 80 },
      gemini: { g: { currency: 'INR', audio_out_per_1m_tokens: 800 } },
    };
    expect(computeCostUsd('gemini', 'g', { audioOutTokens: 1_000_000 }, p)).toBeCloseTo(10);
  });
});

describe('computeCostUsd (Sarvam cascade)', () => {
  const sarvam: Pricing = {
    fx: { INR_per_USD: 100 },
    sarvam: {
      stt_saaras_v4: { currency: 'INR', per_minute: 0.6 },
      'llm_sarvam-105b-conversations': {
        currency: 'INR',
        input_per_1m_tokens: 10,
        cached_input_per_1m_tokens: 1,
        output_per_1m_tokens: 20,
      },
      tts_bulbul_v4_flash: { currency: 'INR', per_1k_chars: 2 },
    },
  };
  const model = 'saaras:v4 + sarvam-105b-conversations + bulbul:v4-flash';

  it('sums STT minutes, LLM tokens and TTS characters, converted to USD', () => {
    const c = computeCostUsd(
      'sarvam',
      model,
      {
        audioInSeconds: 30,
        llmInTokens: 1000,
        llmCachedInTokens: 200,
        llmOutTokens: 100,
        ttsChars: 500,
      },
      sarvam,
    );
    // STT 0.3 + LLM (800*10 + 200*1 + 100*20)/1e6=0.0102 + TTS 1.0 = 1.3102 INR -> /100 USD
    expect(c).toBeCloseTo(0.013102, 6);
  });

  it('returns null when a billed component has no price', () => {
    expect(
      computeCostUsd(
        'sarvam',
        'saaras:v4 + sarvam-105b-conversations + bulbul:v9',
        { ttsChars: 10 },
        sarvam,
      ),
    ).toBeNull();
  });
});
