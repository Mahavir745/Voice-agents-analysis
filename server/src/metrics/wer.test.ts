import { describe, expect, it } from 'vitest';
import { charErrorRate, normalizeText, wordErrorRate } from './wer';

describe('normalizeText (strict)', () => {
  it('lowercases, strips punctuation incl. the danda, and collapses spaces', () => {
    expect(normalizeText('  Hello,   World!  ')).toBe('hello world');
    expect(normalizeText('भारत की राजधानी क्या है?')).toBe('भारत की राजधानी क्या है');
    expect(normalizeText('आपका ऑर्डर कल आएगा। धन्यवाद॥')).toBe('आपका ऑर्डर कल आएगा धन्यवाद');
  });

  it('removes zero-width joiners and nukta; unifies chandrabindu with anusvara', () => {
    expect(normalizeText('क‍र‌')).toBe('कर');
    expect(normalizeText('ज़रूर')).toBe(normalizeText('जरूर'));
    expect(normalizeText('हाँ')).toBe(normalizeText('हां'));
  });

  it('maps Indic digits to ASCII', () => {
    expect(normalizeText('४८२९१')).toBe('48291');
    expect(normalizeText('১২ মার্চ')).toBe('12 মার্চ');
    expect(normalizeText('₹२५५०')).toBe('2550');
  });

  it('NFC-normalizes so composed and decomposed forms match', () => {
    expect(normalizeText('é')).toBe(normalizeText('é'));
  });
});

describe('wordErrorRate / charErrorRate', () => {
  it('is 0 for identical text after normalization (case, punctuation, digits)', () => {
    expect(wordErrorRate('My order number is 48291.', 'my order number is ४८२९१')!.rate).toBe(0);
    expect(wordErrorRate('भारत की राजधानी क्या है?', 'भारत की राजधानी क्या है')!.rate).toBe(0);
  });

  it('counts substitutions, deletions and insertions', () => {
    expect(wordErrorRate('one two three four', 'one too three four five')!.edits).toEqual({
      sub: 1,
      del: 0,
      ins: 1,
    });
    expect(wordErrorRate('one two three', 'one three')!.edits).toEqual({ sub: 0, del: 1, ins: 0 });
    const r = wordErrorRate('the cat sat on the mat', 'the cat sit on mat today')!;
    expect(r.rate).toBeCloseTo(3 / 6, 6); // minimal edit distance is 3 however it is aligned
    expect(r.refLength).toBe(6);
  });

  it('can exceed 1 when the hypothesis is much longer; an empty hypothesis is 1', () => {
    expect(wordErrorRate('hi', 'hello there my friend')!.rate).toBe(4);
    expect(wordErrorRate('hello world', '')!.rate).toBe(1);
  });

  it('returns null when there is no reference to score against', () => {
    expect(wordErrorRate('  ... ', 'anything')).toBeNull();
    expect(charErrorRate('', 'x')).toBeNull();
  });

  it('CER ignores spaces and counts Devanagari characters as code points', () => {
    expect(charErrorRate('abc def', 'abcdef')!.rate).toBe(0);
    const r = charErrorRate('नमस्ते', 'नमस्त')!; // one trailing matra missing
    expect(r.edits).toEqual({ sub: 0, del: 1, ins: 0 });
    expect(r.rate).toBeCloseTo(1 / 6, 6);
  });
});

describe('translit mode (script-insensitive, lenient)', () => {
  it('treats Hinglish spelled in Devanagari and Latin as equal', () => {
    const ref = 'mera order kab tak aayega';
    expect(wordErrorRate(ref, 'मेरा ऑर्डर कब तक आएगा', 'translit')!.rate).toBeLessThan(0.21);
    expect(wordErrorRate(ref, 'मेरा ऑर्डर कब तक आएगा', 'strict')!.rate).toBe(1);
    expect(normalizeText('ऑर्डर', 'translit')).toBe(normalizeText('order', 'translit'));
    expect(normalizeText('नंबर', 'translit')).toBe(normalizeText('number', 'translit'));
  });

  it('still catches different words', () => {
    expect(
      wordErrorRate('mera order kab aayega', 'tera phone kal jayega', 'translit')!.rate,
    ).toBeGreaterThan(0.5);
  });
});
