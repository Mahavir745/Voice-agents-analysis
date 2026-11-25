import { OUTPUT_RATE, int16ToFloat32 } from '@bakeoff/shared';

export interface Player {
  push(pcm24k: Int16Array): void;
  flush(): void;
  clear(): void;
  close(): void;
}

/** Plays PCM16 24 kHz through an AudioWorklet jitter buffer (120 ms prebuffer). */
export async function createPlayer(onLevel: (peak: number) => void): Promise<Player> {
  const ctx = new AudioContext({ sampleRate: OUTPUT_RATE });
  await ctx.audioWorklet.addModule('/playback-worklet.js');
  const node = new AudioWorkletNode(ctx, 'playback-processor', {
    outputChannelCount: [1],
    processorOptions: { prebuffer: Math.round(OUTPUT_RATE * 0.12) },
  });
  node.connect(ctx.destination);
  if (ctx.state === 'suspended') await ctx.resume();
  return {
    push(pcm) {
      const f = int16ToFloat32(pcm);
      let peak = 0;
      for (let i = 0; i < f.length; i++) peak = Math.max(peak, Math.abs(f[i]!));
      onLevel(peak);
      node.port.postMessage({ type: 'push', samples: f }, [f.buffer]);
    },
    flush: () => node.port.postMessage({ type: 'flush' }),
    clear: () => node.port.postMessage({ type: 'clear' }),
    close: () => void ctx.close(),
  };
}
