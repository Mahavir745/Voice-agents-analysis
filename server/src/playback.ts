import { INPUT_RATE } from '@bakeoff/shared';
import type { Channel } from './channel';

export const FRAME = INPUT_RATE / 50; // 20 ms
/** Silence appended after a clip in server-VAD mode so every provider's VAD can fire. */
export const TRAILING_SILENCE_MS = 1500;
/** In push-to-talk mode the stream stops this long after the speech end, then we commit. */
export const PTT_TAIL_MS = 100;

export const sleepUntil = (t: number) =>
  new Promise((r) => setTimeout(r, Math.max(0, t - performance.now())));

/**
 * What actually gets streamed for a clip. Server VAD needs trailing silence to fire; push-to-talk
 * must stop at the end of speech (audio after the commit would start a new turn on some providers).
 */
export function prepareStream(
  samples: Int16Array,
  speechEndMs: number | null,
  vad: 'server' | 'push-to-talk',
): Int16Array {
  if (vad === 'push-to-talk') {
    const end = speechEndMs ?? (samples.length / INPUT_RATE) * 1000;
    return samples.slice(
      0,
      Math.min(samples.length, Math.round(((end + PTT_TAIL_MS) / 1000) * INPUT_RATE)),
    );
  }
  const out = new Int16Array(
    samples.length + Math.round((TRAILING_SILENCE_MS / 1000) * INPUT_RATE),
  );
  out.set(samples);
  return out;
}

export interface StreamOptions {
  /** perf-clock time the first frame starts. Frame i is delivered at start + (i+1)*20 ms, like a mic. */
  start: number;
  /** Set to cancel mid-stream. */
  state: { cancelled: boolean };
  /** Reports user speech starting over the agent (barge-in) at this stream position (ms). */
  bargeInSpeechStartMs?: number | null;
  onProgress?: (ms: number, totalMs: number) => void;
}

/**
 * Streams the same frames, in the same tick, to every channel at real-time pace: a simulated mic
 * that makes the input byte- and timing-identical for every provider.
 */
export async function streamFrames(
  stream: Int16Array,
  channels: Channel[],
  opts: StreamOptions,
): Promise<void> {
  const totalMs = Math.round((stream.length / INPUT_RATE) * 1000);
  let lastProgress = 0;
  let bargeSignalled = false;
  for (let i = 0; i * FRAME < stream.length; i++) {
    await sleepUntil(opts.start + (i + 1) * 20);
    if (opts.state.cancelled) return;
    const frame = stream.slice(i * FRAME, (i + 1) * FRAME);
    const ms = (i + 1) * 20;
    if (!bargeSignalled && opts.bargeInSpeechStartMs != null && ms > opts.bargeInSpeechStartMs) {
      bargeSignalled = true;
      for (const c of channels) c.referenceSpeechStart(opts.start + opts.bargeInSpeechStartMs);
    }
    for (const c of channels) c.pushAudio(frame); // same Int16Array to every provider
    if (opts.onProgress && ms - lastProgress >= 250) {
      lastProgress = ms;
      opts.onProgress(ms, totalMs);
    }
  }
}
