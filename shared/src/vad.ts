import { rms } from './audio';

export interface EndpointerOptions {
  sampleRate: number;
  frameMs?: number;
  /** RMS (0..1 full scale) above which a frame counts as speech. */
  threshold?: number;
  /** Consecutive active frames needed to declare speech start. */
  startFrames?: number;
  /** Consecutive silence needed to declare speech end. */
  silenceMs?: number;
}

export interface EndpointEvent {
  type: 'speech_start' | 'speech_end';
  /** Stream time in ms. For speech_end this is the end of the LAST ACTIVE frame (not detection time). */
  atMs: number;
}

/**
 * Simple energy endpointer used as the provider-independent reference for "speech end" (T0)
 * and by the mock provider. Chunk-size agnostic.
 */
export class EnergyEndpointer {
  private readonly frameSamples: number;
  private readonly frameMs: number;
  private readonly threshold: number;
  private readonly startFrames: number;
  private readonly silenceFrames: number;
  private rest = new Int16Array(0);
  private frameIdx = 0;
  private inSpeech = false;
  private run = 0;
  private runStart = 0;
  private silence = 0;
  private lastActiveEnd = 0;

  constructor(opts: EndpointerOptions) {
    this.frameMs = opts.frameMs ?? 20;
    this.frameSamples = Math.round((opts.sampleRate * this.frameMs) / 1000);
    this.threshold = opts.threshold ?? 0.015;
    this.startFrames = opts.startFrames ?? 3;
    this.silenceFrames = Math.ceil((opts.silenceMs ?? 700) / this.frameMs);
  }

  get speaking(): boolean {
    return this.inSpeech;
  }

  feed(pcm: Int16Array): EndpointEvent[] {
    const events: EndpointEvent[] = [];
    const merged = new Int16Array(this.rest.length + pcm.length);
    merged.set(this.rest);
    merged.set(pcm, this.rest.length);
    let offset = 0;
    while (merged.length - offset >= this.frameSamples) {
      const frame = merged.subarray(offset, offset + this.frameSamples);
      offset += this.frameSamples;
      const active = rms(frame) > this.threshold;
      if (!this.inSpeech) {
        if (active) {
          if (this.run === 0) this.runStart = this.frameIdx;
          this.run++;
          if (this.run >= this.startFrames) {
            this.inSpeech = true;
            this.silence = 0;
            this.lastActiveEnd = this.frameIdx + 1;
            events.push({ type: 'speech_start', atMs: this.runStart * this.frameMs });
          }
        } else {
          this.run = 0;
        }
      } else if (active) {
        this.silence = 0;
        this.lastActiveEnd = this.frameIdx + 1;
      } else {
        this.silence++;
        if (this.silence >= this.silenceFrames) {
          this.inSpeech = false;
          this.run = 0;
          events.push({ type: 'speech_end', atMs: this.lastActiveEnd * this.frameMs });
        }
      }
      this.frameIdx++;
    }
    this.rest = merged.slice(offset);
    return events;
  }
}

/**
 * Offline helper: end (ms) of the last speech segment in a clip, or null if no speech.
 * Used to compute T0 for pre-recorded test cases so it is identical for every provider.
 */
export function findSpeechEndMs(
  pcm: Int16Array,
  sampleRate: number,
  opts: Omit<EndpointerOptions, 'sampleRate'> = {},
): number | null {
  const silenceMs = opts.silenceMs ?? 400;
  const ep = new EnergyEndpointer({ ...opts, sampleRate, silenceMs });
  const padded = new Int16Array(pcm.length + Math.ceil((sampleRate * (silenceMs + 100)) / 1000));
  padded.set(pcm);
  let end: number | null = null;
  for (const e of ep.feed(padded)) if (e.type === 'speech_end') end = e.atMs;
  return end;
}

/** Offline helper: start (ms) of the first speech segment, or null if there is none. */
export function findSpeechStartMs(
  pcm: Int16Array,
  sampleRate: number,
  opts: Omit<EndpointerOptions, 'sampleRate'> = {},
): number | null {
  const ep = new EnergyEndpointer({ ...opts, sampleRate });
  for (const e of ep.feed(pcm)) if (e.type === 'speech_start') return e.atMs;
  return null;
}
