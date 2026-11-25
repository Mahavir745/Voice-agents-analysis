/**
 * Splits a token stream into speakable chunks so TTS can start on the first sentence while the
 * LLM is still generating. Handles Latin and Devanagari (danda) sentence ends.
 */
export class SentenceChunker {
  private buf = '';

  constructor(
    private readonly minChars = 8,
    private readonly maxChars = 140,
  ) {}

  private boundary(): number {
    for (let i = 0; i < this.buf.length; i++) {
      const c = this.buf[i]!;
      if (!'.?!।…\n'.includes(c)) continue;
      const next = this.buf[i + 1];
      // A '.' inside "3.5" or "a.b" has no whitespace after it, so it never splits.
      if (c !== '\n' && (next === undefined || !/\s/.test(next))) continue;
      if (c === '\n' && next === undefined) continue;
      // Too short ("Dr." / "Hi."): keep accumulating and merge with the next sentence.
      if (this.buf.slice(0, i + 1).trim().length < this.minChars) continue;
      return i + 1;
    }
    return -1;
  }

  push(text: string): string[] {
    this.buf += text;
    const out: string[] = [];
    for (let end = this.boundary(); end > 0; end = this.boundary()) {
      const s = this.buf.slice(0, end).trim();
      if (s) out.push(s);
      this.buf = this.buf.slice(end).replace(/^\s+/, '');
    }
    // Very long run without punctuation: split at the last clause break or space.
    while (this.buf.length > this.maxChars) {
      const window = this.buf.slice(0, this.maxChars);
      let cut = Math.max(window.lastIndexOf(','), window.lastIndexOf(';'), window.lastIndexOf(':'));
      if (cut < 40) cut = window.lastIndexOf(' ');
      if (cut < 20) cut = this.maxChars - 1;
      const s = this.buf.slice(0, cut + 1).trim();
      if (s) out.push(s);
      this.buf = this.buf.slice(cut + 1).replace(/^\s+/, '');
    }
    return out;
  }

  /** Remaining text when the stream ends. */
  flush(): string | null {
    const s = this.buf.trim();
    this.buf = '';
    return s || null;
  }
}

/** Remove markup the TTS would read aloud or choke on. */
export function cleanForSpeech(text: string): string {
  return text
    .replace(/[*_`#>]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
