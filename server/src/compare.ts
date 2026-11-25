import { randomUUID } from 'node:crypto';
import type { WebSocket, RawData } from 'ws';
import {
  EnergyEndpointer,
  INPUT_RATE,
  type CompareClientMsg,
  type CompareServerMsg,
  type SessionConfig,
} from '@bakeoff/shared';
import { Channel } from './channel';
import { loadClip } from './clips';
import type { Store } from './db/store';
import { prepareStream, streamFrames } from './playback';
import { rawToInt16 } from './util/pcm';
import { safeError } from './util/redact';

const MAX_CHANNELS = 4;

/**
 * Side-by-side: the same input goes to every selected provider at once.
 *  - live mic: the browser's frames are fanned out as they arrive;
 *  - clip: the server streams the stored WAV at real-time pace (a simulated mic), so the bytes
 *    and timing are identical for every provider, and T0 comes from an offline analysis of the clip.
 * Reply audio is not streamed back; each turn's WAV is fetched for per-column playback.
 */
export function handleCompare(ws: WebSocket, store: Store): void {
  const send = (m: CompareServerMsg) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m));
  };
  let channels: Channel[] = [];
  let configs: SessionConfig[] = [];
  let reference = new EnergyEndpointer({ sampleRate: INPUT_RATE, silenceMs: 500 });
  let streamStartPerf: number | null = null;
  let playback: { cancelled: boolean } | null = null;

  async function stopAll(): Promise<void> {
    if (playback) playback.cancelled = true;
    const cs = channels;
    channels = [];
    streamStartPerf = null;
    await Promise.all(cs.map((c) => c.stop()));
  }

  async function start(cfgs: SessionConfig[]): Promise<void> {
    await stopAll();
    configs = cfgs.slice(0, MAX_CHANNELS);
    if (configs.length === 0) return send({ type: 'compare_ready', ok: [], groupId: '' });
    reference = new EnergyEndpointer({ sampleRate: INPUT_RATE, silenceMs: 500 });
    const groupId = randomUUID();
    channels = configs.map(
      (_, i) =>
        new Channel(store, { json: (msg) => send({ type: 'channel', channel: i, msg }) }, groupId),
    );
    // One provider failing to connect (e.g. no key) must not stop the others.
    const ok = await Promise.all(channels.map((c, i) => c.start(configs[i]!)));
    send({ type: 'compare_ready', ok, groupId });
  }

  function onMic(pcm: Int16Array): void {
    if (playback) return; // a clip is playing: ignore the mic
    const live = channels.filter((c) => c.ready);
    if (live.length === 0) return;
    streamStartPerf ??= performance.now() - (pcm.length / INPUT_RATE) * 1000;
    for (const ev of reference.feed(pcm)) {
      const at = streamStartPerf + ev.atMs;
      for (const c of live) {
        if (ev.type === 'speech_start') c.referenceSpeechStart(at);
        else c.referenceSpeechEnd(at);
      }
    }
    for (const c of live) c.pushAudio(pcm);
  }

  async function playClip(clipId: string): Promise<void> {
    if (playback)
      return send({ type: 'playback', state: 'error', message: 'A clip is already playing' });
    const live = channels.filter((c) => c.ready);
    if (live.length === 0)
      return send({ type: 'playback', state: 'error', message: 'No provider is connected' });
    const clip = loadClip(store.audioDir, clipId);
    if (!clip) return send({ type: 'playback', state: 'error', message: 'Clip not found' });

    const pushToTalk = configs[0]?.vad === 'push-to-talk';
    const speechEnd = clip.info.speechEndMs ?? clip.info.durationMs;
    const stream = prepareStream(
      clip.samples,
      clip.info.speechEndMs,
      pushToTalk ? 'push-to-talk' : 'server',
    );
    const totalMs = Math.round((stream.length / INPUT_RATE) * 1000);

    const state = { cancelled: false };
    playback = state;
    try {
      const start = performance.now() + 50;
      // T0 is start + speechEndMs: the moment the last speech sample was "captured".
      for (const c of live) c.setT0(start + speechEnd, 'file-reference');
      send({ type: 'playback', state: 'started', totalMs });
      await streamFrames(stream, live, {
        start,
        state,
        onProgress: (ms, total) =>
          send({ type: 'playback', state: 'progress', ms, totalMs: total }),
      });
      if (!state.cancelled && pushToTalk) for (const c of live) c.commit(performance.now());
      send({ type: 'playback', state: 'done', ms: totalMs, totalMs });
    } finally {
      playback = null;
    }
  }

  ws.on('message', (data: RawData, isBinary: boolean) => {
    try {
      if (isBinary) {
        const pcm = rawToInt16(data);
        if (pcm) onMic(pcm);
        return;
      }
      const msg = JSON.parse(data.toString()) as CompareClientMsg;
      switch (msg.type) {
        case 'start':
          void start(msg.configs);
          break;
        case 'play_clip':
          void playClip(msg.clipId);
          break;
        case 'end_turn':
          for (const c of channels) c.commit(performance.now());
          break;
        case 'interrupt':
          for (const c of channels) c.interrupt(performance.now());
          break;
        case 'stop':
          void stopAll();
          break;
      }
    } catch (e) {
      send({ type: 'playback', state: 'error', message: `Bad message: ${safeError(e)}` });
    }
  });

  ws.on('close', () => void stopAll());
  ws.on('error', () => void stopAll());
}
