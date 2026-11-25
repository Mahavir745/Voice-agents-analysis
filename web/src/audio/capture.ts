import { INPUT_RATE, StreamResampler, float32ToInt16 } from '@bakeoff/shared';

export interface Capture {
  stop(): void;
}

export interface CaptureOptions {
  noiseSuppression?: boolean;
}

/** Opens the mic and emits ~20 ms PCM16 mono 16 kHz chunks (resampled correctly from the device rate). */
export async function startCapture(
  onChunk: (pcm: Int16Array) => void,
  onLevel: (peak: number) => void,
  options: CaptureOptions = {},
): Promise<Capture> {
  const cleanup = options.noiseSuppression !== false;
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: cleanup,
      noiseSuppression: cleanup,
      autoGainControl: cleanup,
    },
  });
  const ctx = new AudioContext();
  await ctx.audioWorklet.addModule('/capture-worklet.js');
  const src = ctx.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(ctx, 'capture-processor');
  const resampler = new StreamResampler(ctx.sampleRate, INPUT_RATE);
  const frame = INPUT_RATE / 50; // 320 samples = 20 ms
  let acc = new Int16Array(0);

  node.port.onmessage = (e: MessageEvent<Float32Array>) => {
    const raw = e.data;
    let peak = 0;
    for (let i = 0; i < raw.length; i++) peak = Math.max(peak, Math.abs(raw[i]!));
    onLevel(peak);
    const pcm = float32ToInt16(resampler.process(raw));
    const merged = new Int16Array(acc.length + pcm.length);
    merged.set(acc);
    merged.set(pcm, acc.length);
    let o = 0;
    while (merged.length - o >= frame) {
      onChunk(merged.slice(o, o + frame));
      o += frame;
    }
    acc = merged.slice(o);
  };
  src.connect(node); // not connected to destination: no mic monitoring

  return {
    stop() {
      node.port.onmessage = null;
      src.disconnect();
      stream.getTracks().forEach((t) => t.stop());
      void ctx.close();
    },
  };
}
