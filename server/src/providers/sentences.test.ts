import { describe, expect, it } from 'vitest';
import { SentenceChunker, cleanForSpeech } from './sentences';

function run(tokens: string[]): string[] {
  const c = new SentenceChunker();
  const out: string[] = [];
  for (const t of tokens) out.push(...c.push(t));
  const rest = c.flush();
  if (rest) out.push(rest);
  return out;
}

describe('SentenceChunker', () => {
  it('emits a sentence as soon as the next one starts, regardless of token boundaries', () => {
    expect(run(['Hello the', 're. How are', ' you today?'])).toEqual([
      'Hello there.',
      'How are you today?',
    ]);
  });

  it('does not split decimals or short abbreviations', () => {
    expect(run(['The price is 3.5 rupees. Dr. Rao is here today.'])).toEqual([
      'The price is 3.5 rupees.',
      'Dr. Rao is here today.',
    ]);
  });

  it('splits on the Devanagari danda and question marks', () => {
    expect(run(['आपका ऑर्डर कल आएगा। क्या कुछ और चाहिए? धन्यवाद'])).toEqual([
      'आपका ऑर्डर कल आएगा।',
      'क्या कुछ और चाहिए?',
      'धन्यवाद',
    ]);
  });

  it('holds back a trailing sentence until it is known to be complete', () => {
    const c = new SentenceChunker();
    expect(c.push('First sentence here.')).toEqual([]); // may still be "here.com"
    expect(c.push(' Second')).toEqual(['First sentence here.']);
    expect(c.flush()).toBe('Second');
  });

  it('breaks very long unpunctuated text at a clause or space', () => {
    const long = 'word '.repeat(60).trim(); // 299 chars
    const parts = run([long]);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((p) => p.length <= 140)).toBe(true);
    expect(parts.join(' ')).toBe(long);
  });

  it('strips markdown before speech', () => {
    expect(cleanForSpeech('**Hello** `world` # ok')).toBe('Hello world ok');
  });
});
