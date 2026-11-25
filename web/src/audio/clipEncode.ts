import { INPUT_RATE, encodeWav, float32ToInt16, resampleOnce } from '@bakeoff/shared';
import { startCapture } from './capture';

/**
 * Decode any audio file the browser understands (wav, mp3, m4a, ogg...), mix to mono, resample to
 * 16 kHz with the shared resampler, and return a PCM16 WAV ready to upload as a clip.
 */
export async function fileToWav16k(file: File): Promise<Uint8Array> {
  const ctx = new AudioContext();
  try {
    const audio = await ctx.decodeAudioData(await file.arrayBuffer());
    const mono = new Float32Array(audio.length);
    for (let c = 0; c < audio.numberOfChannels; c++) {
      const ch = audio.getChannelData(c);
      for (let i = 0; i < mono.length; i++) mono[i]! += ch[i]! / audio.numberOfChannels;
    }
    return encodeWav(float32ToInt16(resampleOnce(mono, audio.sampleRate, INPUT_RATE)), INPUT_RATE);
  } finally {
    void ctx.close();
  }
}

/** Records the mic until stop() is called and returns a 16 kHz mono WAV. */
export async function recordWav16k(): Promise<{ stop: () => Uint8Array; cancel: () => void }> {
  const chunks: Int16Array[] = [];
  const cap = await startCapture(
    (pcm) => chunks.push(pcm),
    () => {},
  );
  return {
    stop() {
      cap.stop();
      const all = new Int16Array(chunks.reduce((n, c) => n + c.length, 0));
      let o = 0;
      for (const c of chunks) {
        all.set(c, o);
        o += c.length;
      }
      return encodeWav(all, INPUT_RATE);
    },
    cancel: () => cap.stop(),
  };
}
