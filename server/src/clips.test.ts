import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { INPUT_RATE, encodeWav, float32ToInt16 } from '@bakeoff/shared';
import { listClips, loadClip, saveClip } from './clips';

function tone(rate: number, leadMs: number, speechMs: number, tailMs: number): Int16Array {
  const n = (ms: number) => Math.round((rate * ms) / 1000);
  const f = new Float32Array(n(leadMs) + n(speechMs) + n(tailMs));
  for (let i = 0; i < n(speechMs); i++) {
    f[n(leadMs) + i] = 0.3 * Math.sin((2 * Math.PI * 300 * i) / rate);
  }
  return float32ToInt16(f);
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'clips-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('clips', () => {
  it('stores any-rate WAV as 16 kHz mono and computes the reference speech end offline', () => {
    const info = saveClip(dir, 'Order status.mp3', encodeWav(tone(48000, 200, 1000, 500), 48000));
    expect(info.name).toBe('order-status');
    expect(info.id).toMatch(/^clip-order-status-[0-9a-f]{8}$/);
    expect(Math.abs(info.durationMs - 1700)).toBeLessThanOrEqual(2);
    expect(Math.abs(info.speechEndMs! - 1200)).toBeLessThanOrEqual(25);
    const loaded = loadClip(dir, info.id)!;
    expect(loaded.samples.length).toBeCloseTo((INPUT_RATE * 1700) / 1000, -1);
  });

  it('lists saved clips with the same info', () => {
    const a = saveClip(dir, 'b clip', encodeWav(tone(16000, 100, 500, 300), 16000));
    saveClip(dir, 'a clip', encodeWav(tone(16000, 100, 500, 300), 16000));
    const list = listClips(dir);
    expect(list.map((c) => c.name)).toEqual(['a-clip', 'b-clip']);
    expect(list.find((c) => c.id === a.id)!.speechEndMs).toBe(a.speechEndMs);
  });

  it('rejects non-WAV input, empty audio, and path-like ids', () => {
    expect(() => saveClip(dir, 'x', new Uint8Array([1, 2, 3, 4]))).toThrow();
    expect(() => saveClip(dir, 'x', encodeWav(new Int16Array(0), 16000))).toThrow(/empty/i);
    expect(loadClip(dir, '../secret')).toBeNull();
    expect(loadClip(dir, 'out-mock-123')).toBeNull(); // only clip-* files are loadable
  });

  it('reports null speech end for silence', () => {
    const info = saveClip(dir, 'quiet', encodeWav(new Int16Array(16000), 16000));
    expect(info.speechEndMs).toBeNull();
  });
});
