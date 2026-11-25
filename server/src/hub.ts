import type { WebSocket, RawData } from 'ws';
import { EnergyEndpointer, INPUT_RATE, type ClientMsg, type ServerMsg } from '@bakeoff/shared';
import { Channel } from './channel';
import type { Store } from './db/store';
import { rawToInt16 } from './util/pcm';
import { safeError } from './util/redact';

/** Live mode: one browser connection = one provider session, reply audio streamed back live. */
export function handleSession(ws: WebSocket, store: Store): void {
  const send = (m: ServerMsg) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m));
  };
  const channel = new Channel(store, {
    json: send,
    audio: (pcm) => {
      if (ws.readyState === ws.OPEN)
        ws.send(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
    },
  });
  let reference = new EnergyEndpointer({ sampleRate: INPUT_RATE, silenceMs: 500 });
  let streamStartPerf: number | null = null;

  function onAudio(pcm: Int16Array): void {
    if (!channel.ready) return;
    streamStartPerf ??= performance.now() - (pcm.length / INPUT_RATE) * 1000;
    for (const ev of reference.feed(pcm)) {
      const at = streamStartPerf + ev.atMs;
      if (ev.type === 'speech_start') channel.referenceSpeechStart(at);
      else channel.referenceSpeechEnd(at);
    }
    channel.pushAudio(pcm);
  }

  async function start(msg: Extract<ClientMsg, { type: 'start' }>): Promise<void> {
    reference = new EnergyEndpointer({ sampleRate: INPUT_RATE, silenceMs: 500 });
    streamStartPerf = null;
    await channel.start(msg.config);
  }

  ws.on('message', (data: RawData, isBinary: boolean) => {
    try {
      if (isBinary) {
        const pcm = rawToInt16(data);
        if (pcm) onAudio(pcm);
        return;
      }
      const msg = JSON.parse(data.toString()) as ClientMsg;
      switch (msg.type) {
        case 'start':
          void start(msg);
          break;
        case 'end_turn':
          channel.commit(performance.now());
          break;
        case 'interrupt':
          channel.interrupt(performance.now());
          break;
        case 'stop':
          streamStartPerf = null;
          void channel.stop();
          break;
      }
    } catch (e) {
      send({ type: 'error', message: `Bad message: ${safeError(e)}`, fatal: false });
    }
  });

  ws.on('close', () => void channel.stop());
  ws.on('error', () => void channel.stop());
}
