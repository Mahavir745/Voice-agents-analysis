/**
 * Word / character error rate with normalization that suits Indian-language ASR output.
 *
 * Two modes:
 *  - "strict": same-script comparison after cleanup (case, punctuation incl. danda, ZWJ/ZWNJ,
 *    nukta, chandrabindu/anusvara, Indic digits -> ASCII digits).
 *  - "translit": script-insensitive and LENIENT. Hinglish transcripts mix Devanagari and Latin
 *    ("ऑर्डर" vs "order"), so both sides are reduced to a rough consonant skeleton before
 *    comparing. It forgives spelling/script differences but also hides real vowel errors;
 *    treat it as an upper bound on quality, never as the headline number.
 */
export type NormMode = 'strict' | 'translit';

const DIGITS: Record<string, string> = {};
for (const base of [0x0966, 0x09e6, 0x0be6, 0x0c66, 0x0ce6, 0x0d66]) {
  // Devanagari, Bengali, Tamil, Telugu, Kannada, Malayalam digits
  for (let i = 0; i < 10; i++) DIGITS[String.fromCharCode(base + i)] = String(i);
}

export function normalizeText(input: string, mode: NormMode = 'strict'): string {
  let s = input.normalize('NFD');
  s = s.replace(/[​‌‍⁠﻿]/g, ''); // zero-width characters
  s = s.replace(/़|়/g, ''); // nukta: क़ -> क (ASR variance, not meaning)
  s = s.normalize('NFC');
  s = s.replace(/ँ/g, 'ं'); // chandrabindu -> anusvara
  s = s.replace(/[०-९০-৯௦-௯౦-౯೦-೯൦-൯]/g, (c) => DIGITS[c] ?? c);
  s = s.toLowerCase();
  s = s.replace(/[\p{P}\p{S}]/gu, ' '); // punctuation and symbols incl. । ॥ ₹
  s = s.replace(/\s+/g, ' ').trim();
  return mode === 'translit' ? s.split(' ').map(skeleton).join(' ') : s;
}

// ---- translit skeleton ------------------------------------------------------------------------

const DEVA: Record<string, string> = {
  क: 'k',
  ख: 'k',
  ग: 'g',
  घ: 'g',
  च: 'C',
  छ: 'C',
  ज: 'j',
  झ: 'j',
  ट: 't',
  ठ: 't',
  त: 't',
  थ: 't',
  ड: 'd',
  ढ: 'd',
  द: 'd',
  ध: 'd',
  न: 'n',
  ण: 'n',
  प: 'p',
  फ: 'p',
  ब: 'b',
  भ: 'b',
  म: 'm',
  र: 'r',
  ल: 'l',
  ळ: 'l',
  व: 'v',
  श: 's',
  ष: 's',
  स: 's',
};

function skeleton(word: string): string {
  if (/[ऀ-ॿ]/.test(word)) {
    // Devanagari: keep consonants only (vowels, matras, halant, visarga, anusvara are dropped).
    const t = word.replace(/क्ष/g, 'ks').replace(/ज्ञ/g, 'g');
    const out = [...t].map((c) => DEVA[c] ?? (/[ऀ-ॿ]/.test(c) ? '' : c)).join('');
    return out.replace(/(.)+/g, '$1');
  }
  // Latin: digraphs first, then single-letter unification.
  let t = word
    .replace(/ch/g, 'C')
    .replace(/sh/g, 's')
    .replace(/(k|g|t|d|b|p|j)h/g, '$1')
    .replace(/ph/g, 'p')
    .replace(/q/g, 'k')
    .replace(/x/g, 'ks')
    .replace(/w/g, 'v')
    .replace(/z/g, 'j')
    .replace(/f/g, 'p')
    .replace(/c/g, 'k');
  // A nasal right before a consonant is the Latin spelling of an anusvara ("number" ~ "नंबर").
  t = t.replace(/[mn](?=[bdgjklpstvCrk])/g, '');
  t = t.replace(/[aeiouyh]/g, ''); // vowels (and stray h) carry the least reliable spelling
  return t.replace(/(.)+/g, '$1'); // collapse doubled letters
}

// ---- edit distance ------------------------------------------------------------------------------

export interface EditCounts {
  sub: number;
  del: number;
  ins: number;
}

function align<T>(ref: T[], hyp: T[]): { distance: number; edits: EditCounts } {
  const n = ref.length;
  const m = hyp.length;
  const d: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = 0; i <= n; i++) d[i]![0] = i;
  for (let j = 0; j <= m; j++) d[0]![j] = j;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const cost = ref[i - 1] === hyp[j - 1] ? 0 : 1;
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
    }
  }
  const edits: EditCounts = { sub: 0, del: 0, ins: 0 };
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && d[i]![j] === d[i - 1]![j - 1]! + (ref[i - 1] === hyp[j - 1] ? 0 : 1)) {
      if (ref[i - 1] !== hyp[j - 1]) edits.sub++;
      i--;
      j--;
    } else if (i > 0 && d[i]![j] === d[i - 1]![j]! + 1) {
      edits.del++;
      i--;
    } else {
      edits.ins++;
      j--;
    }
  }
  return { distance: d[n]![m]!, edits };
}

export interface ErrorRate {
  rate: number;
  refLength: number;
  edits: EditCounts;
}

/** Word error rate. Returns null when the reference is empty (nothing to score). */
export function wordErrorRate(
  reference: string,
  hypothesis: string,
  mode: NormMode = 'strict',
): ErrorRate | null {
  const ref = normalizeText(reference, mode).split(' ').filter(Boolean);
  const hyp = normalizeText(hypothesis, mode).split(' ').filter(Boolean);
  if (ref.length === 0) return null;
  const { distance, edits } = align(ref, hyp);
  return { rate: distance / ref.length, refLength: ref.length, edits };
}

/** Character error rate (spaces ignored). Counts Unicode code points, so Indic scripts are fair. */
export function charErrorRate(
  reference: string,
  hypothesis: string,
  mode: NormMode = 'strict',
): ErrorRate | null {
  const ref = [...normalizeText(reference, mode).replace(/ /g, '')];
  const hyp = [...normalizeText(hypothesis, mode).replace(/ /g, '')];
  if (ref.length === 0) return null;
  const { distance, edits } = align(ref, hyp);
  return { rate: distance / ref.length, refLength: ref.length, edits };
}
