import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  INPUT_RATE,
  decodeWav,
  encodeWav,
  findSpeechEndMs,
  resampleInt16,
  type ClipInfo,
} from '@bakeoff/shared';

/** Input clips live next to the other audio so "Delete all data" wipes them too. */
const CLIP_RE = /^clip-[\w-]+\.wav$/;
const cache = new Map<string, ClipInfo>(); // key: file + size + mtime

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/\.[a-z0-9]+$/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'clip';

function infoFor(audioDir: string, file: string, samples: Int16Array): ClipInfo {
  const base = file.replace(/^clip-/, '').replace(/\.wav$/, '');
  return {
    id: file.replace(/\.wav$/, ''),
    name: base.replace(/-[0-9a-f]{8}$/, '') || base,
    file,
    durationMs: Math.round((samples.length / INPUT_RATE) * 1000),
    speechEndMs: findSpeechEndMs(samples, INPUT_RATE),
  };
}

/** Accepts any PCM16 WAV, stores it as mono 16 kHz (the canonical input format). */
export function saveClip(audioDir: string, name: string, wavBytes: Uint8Array): ClipInfo {
  const { sampleRate, samples } = decodeWav(wavBytes);
  if (samples.length === 0) throw new Error('Clip is empty');
  if (samples.length / sampleRate > 120) throw new Error('Clip is longer than 120 s');
  const s16 = sampleRate === INPUT_RATE ? samples : resampleInt16(samples, sampleRate, INPUT_RATE);
  const file = `clip-${slug(name)}-${randomUUID().slice(0, 8)}.wav`;
  writeFileSync(path.join(audioDir, file), encodeWav(s16, INPUT_RATE));
  return infoFor(audioDir, file, s16);
}

export function loadClip(
  audioDir: string,
  id: string,
): { info: ClipInfo; samples: Int16Array } | null {
  const file = `${id}.wav`;
  if (!CLIP_RE.test(file)) return null;
  try {
    const { samples } = decodeWav(readFileSync(path.join(audioDir, file)));
    return { info: infoFor(audioDir, file, samples), samples };
  } catch {
    return null;
  }
}

export function listClips(audioDir: string): ClipInfo[] {
  let files: string[];
  try {
    files = readdirSync(audioDir).filter((f) => CLIP_RE.test(f));
  } catch {
    return [];
  }
  const out: ClipInfo[] = [];
  for (const f of files) {
    try {
      const st = statSync(path.join(audioDir, f));
      const key = `${f}:${st.size}:${st.mtimeMs}`;
      let info = cache.get(key);
      if (!info) {
        const { samples } = decodeWav(readFileSync(path.join(audioDir, f)));
        info = infoFor(audioDir, f, samples);
        cache.set(key, info);
      }
      out.push(info);
    } catch {
      /* unreadable file: skip */
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
