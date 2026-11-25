import type { ProviderId, Usage } from '@bakeoff/shared';

type PriceEntry = Record<string, number | string>;
export interface Pricing {
  fx?: { INR_per_USD?: number };
  [provider: string]: unknown;
}

const num = (v: unknown): number => (typeof v === 'number' ? v : 0);

function toUsd(amount: number, currency: unknown, pricing: Pricing): number | null {
  if (currency === 'USD') return amount;
  if (currency === 'INR') {
    const fx = pricing.fx?.INR_per_USD;
    return fx ? amount / fx : null;
  }
  return null;
}

/**
 * Cost estimate for one turn in USD, from config/pricing.json (never hardcoded here).
 * Returns null if the model has no price entry or usage is unknown, so the UI shows "unknown"
 * rather than a misleading 0. Cascaded Sarvam cost is assembled by the Sarvam adapter (M4).
 */
export function computeCostUsd(
  provider: ProviderId,
  model: string,
  usage: Usage | null,
  pricing: Pricing,
): number | null {
  if (!usage) return null;
  if (provider === 'sarvam') return sarvamCost(model, usage, pricing);
  const table = pricing[provider] as Record<string, PriceEntry> | undefined;
  const p = table?.[model];
  if (!p) return null;
  const M = 1_000_000;
  if (provider === 'openai' || provider === 'gemini') {
    const cached = usage.cachedInTokens ?? 0;
    const audioIn = Math.max(0, (usage.audioInTokens ?? 0) - cached);
    const native =
      (audioIn * num(p.audio_in_per_1m_tokens) +
        cached * num(p.audio_cached_per_1m_tokens) +
        (usage.audioOutTokens ?? 0) * num(p.audio_out_per_1m_tokens) +
        (usage.textInTokens ?? 0) * num(p.text_in_per_1m_tokens) +
        (usage.textOutTokens ?? 0) * num(p.text_out_per_1m_tokens)) /
      M;
    return toUsd(native, p.currency, pricing);
  }
  return null;
}

/**
 * Sarvam is a cascade: the "model" string is "stt + llm + tts" (e.g.
 * "saaras:v4 + sarvam-105b-conversations + bulbul:v3"); each part has its own price entry.
 * Returns null if any billed component has no price (no misleading partial totals).
 */
function sarvamCost(model: string, u: Usage, pricing: Pricing): number | null {
  const [stt = '', llm = '', tts = ''] = model.split(/\s*\+\s*/);
  const table = (pricing.sarvam ?? {}) as Record<string, PriceEntry>;
  const key = (prefix: string, name: string, keepHyphen: boolean) =>
    `${prefix}_${keepHyphen ? name.replace(/[:.]/g, '_') : name.replace(/[:.-]/g, '_')}`;
  let totalUsd = 0;
  const add = (native: number, currency: unknown): boolean => {
    const usd = toUsd(native, currency, pricing);
    if (usd == null) return false;
    totalUsd += usd;
    return true;
  };

  if (u.audioInSeconds != null) {
    const p = table[key('stt', stt, false)];
    if (!p || !add((u.audioInSeconds / 60) * num(p.per_minute), p.currency)) return null;
  }
  if (u.llmInTokens != null || u.llmOutTokens != null) {
    const p = table[`llm_${llm}`];
    if (!p) return null;
    const cached = u.llmCachedInTokens ?? 0;
    const native =
      (Math.max(0, (u.llmInTokens ?? 0) - cached) * num(p.input_per_1m_tokens) +
        cached * num(p.cached_input_per_1m_tokens) +
        (u.llmOutTokens ?? 0) * num(p.output_per_1m_tokens)) /
      1_000_000;
    if (!add(native, p.currency)) return null;
  }
  if (u.ttsChars != null) {
    const p = table[key('tts', tts, false)];
    if (!p || !add((u.ttsChars / 1000) * num(p.per_1k_chars), p.currency)) return null;
  }
  return totalUsd;
}
