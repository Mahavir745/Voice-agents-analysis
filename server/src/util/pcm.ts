import type { RawData } from 'ws';

/** ws message payload -> Int16Array on an aligned buffer (ws may hand out odd byte offsets). */
export function rawToInt16(data: RawData): Int16Array | null {
  const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Buffer);
  if (buf.length < 2) return null;
  const aligned = new Uint8Array(buf.length - (buf.length % 2));
  aligned.set(buf.subarray(0, aligned.length));
  return new Int16Array(aligned.buffer);
}
