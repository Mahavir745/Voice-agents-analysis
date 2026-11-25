import { describe, expect, it } from 'vitest';
import { redact } from './redact';

describe('redact', () => {
  it('removes exact env secret values', () => {
    const env = { OPENAI_API_KEY: 'abc123SECRETvalue' } as NodeJS.ProcessEnv;
    expect(redact('auth failed for abc123SECRETvalue!', env)).toBe('auth failed for [REDACTED]!');
  });
  it('removes key-shaped strings even if not in env', () => {
    const out = redact(
      'bad key ' + 'sk-' + 'proj-ABCDEFGHIJKLMNOPQRSTUV and AIza' + 'x'.repeat(35),
      {},
    );
    expect(out).not.toMatch(/sk-proj|AIza/);
  });
  it('leaves normal text alone', () => {
    expect(redact('hello world', {})).toBe('hello world');
  });
});
