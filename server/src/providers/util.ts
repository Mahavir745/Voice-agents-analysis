import type { SessionConfig } from '@bakeoff/shared';

const LANGUAGE_NAMES: Record<string, string> = {
  en: 'English (Indian accent)',
  hi: 'Hindi',
  'hi-en': 'Hinglish (Hindi and English mixed)',
  ta: 'Tamil',
  mr: 'Marathi',
  bn: 'Bengali',
};

/**
 * Identical for every provider so the language hint is a fair, shared input.
 * (Providers also get their native hint where one exists, e.g. transcription language.)
 */
export function buildInstructions(cfg: Pick<SessionConfig, 'systemPrompt' | 'language'>): string {
  const name = LANGUAGE_NAMES[cfg.language] ?? cfg.language;
  return `${cfg.systemPrompt}\n\nThe user is expected to speak: ${name}.`;
}

/** ISO-639-1 code for transcription hints ("hi-en" -> "hi"). */
export function primaryLanguage(language: string): string {
  return language.split('-')[0] ?? language;
}

/** PCM16 little-endian bytes -> Int16Array on an aligned buffer. */
export function bytesToInt16(bytes: Uint8Array): Int16Array {
  const even = bytes.length - (bytes.length % 2);
  const copy = new Uint8Array(even);
  copy.set(bytes.subarray(0, even));
  return new Int16Array(copy.buffer);
}

export function int16ToBase64(pcm: Int16Array): string {
  return Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString('base64');
}
