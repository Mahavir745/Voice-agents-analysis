import { useCallback, useEffect, useRef, useState } from 'react';
import type { ClientMsg, ServerMsg, SessionConfig, TurnMetrics } from '@bakeoff/shared';
import { api, wsUrl } from '../api';
import { startCapture, type Capture } from '../audio/capture';
import { createPlayer, type Player } from '../audio/player';
import { Waveform } from '../components/Waveform';

interface AppConfig {
  providers: Record<string, { label: string; kind: string; models: string[]; voices: string[] }> & {
    defaults?: { silenceMs: number; language: string };
  };
  prompts: { default: string };
  keys: Record<string, boolean>;
  implemented: string[];
}

interface TurnRow {
  id: number;
  inText: string;
  outText: string;
  metrics?: TurnMetrics;
}

const PROVIDER_IDS = ['mock', 'openai', 'gemini', 'sarvam'] as const;

function Badge({ ms }: { ms: number | null | undefined }) {
  if (ms == null) return <span className="badge muted">no latency</span>;
  const cls = ms < 800 ? 'good' : ms < 1500 ? 'ok' : 'bad';
  return <span className={`badge ${cls}`}>TTFB {Math.round(ms)} ms</span>;
}

export function Live() {
  const [cfg, setCfg] = useState<AppConfig | null>(null);
  const [loadErr, setLoadErr] = useState('');
  const [provider, setProvider] = useState<(typeof PROVIDER_IDS)[number]>('mock');
  const [model, setModel] = useState('');
  const [voice, setVoice] = useState('');
  const [language, setLanguage] = useState('en');
  const [prompt, setPrompt] = useState('');
  const [mode, setMode] = useState<'server' | 'push-to-talk'>('server');
  const [noiseReduction, setNoiseReduction] = useState<
    'off' | 'browser' | 'near_field' | 'far_field'
  >('near_field');
  const [greetFirst, setGreetFirst] = useState(true);
  const [greeting, setGreeting] = useState(
    'Greet the user warmly in one short sentence, introduce yourself as their voice assistant, and invite them to speak.',
  );
  const [connecting, setConnecting] = useState(false);
  const [running, setRunning] = useState(false);
  const [talking, setTalking] = useState(false);
  const [status, setStatus] = useState('');
  const [turns, setTurns] = useState<TurnRow[]>([]);

  const wsRef = useRef<WebSocket | null>(null);
  const capRef = useRef<Capture | null>(null);
  const playerRef = useRef<Player | null>(null);
  const talkingRef = useRef(false);
  const modeRef = useRef(mode);
  const openTurn = useRef<number | null>(null);
  const nextId = useRef(1);
  const micLevel = useRef(0);
  const outLevel = useRef(0);
  modeRef.current = mode;

  useEffect(() => {
    api<AppConfig>('/api/config')
      .then((c) => {
        setCfg(c);
        setPrompt(c.prompts.default);
      })
      .catch((e) => setLoadErr(String(e)));
  }, []);

  useEffect(() => {
    const p = cfg?.providers[provider];
    if (p) {
      setModel(p.models[0] ?? '');
      setVoice(p.voices[0] ?? '');
    }
  }, [cfg, provider]);

  const updateTurn = useCallback((fn: (t: TurnRow) => TurnRow) => {
    setTurns((prev) => {
      let id = openTurn.current;
      if (id == null) {
        id = nextId.current++;
        openTurn.current = id;
        prev = [...prev, { id, inText: '', outText: '' }];
      }
      return prev.map((t) => (t.id === id ? fn(t) : t));
    });
  }, []);

  const onServerMsg = useCallback(
    (m: ServerMsg) => {
      switch (m.type) {
        case 'ready':
          setStatus(
            greetFirst
              ? 'Connected. The agent is greeting you—speak when it finishes.'
              : 'Connected. Speak, or hold the talk button.',
          );
          break;
        case 'transcript_in':
          updateTurn((t) => ({ ...t, inText: m.text }));
          break;
        case 'transcript_out':
          updateTurn((t) => ({ ...t, outText: m.text }));
          break;
        case 'turn_metrics':
          updateTurn((t) => ({ ...t, metrics: m.metrics }));
          openTurn.current = null;
          playerRef.current?.flush();
          break;
        case 'clear_playback':
          playerRef.current?.clear();
          break;
        case 'error':
          setStatus(`Error: ${m.message}`);
          if (m.fatal) void stop();
          break;
        case 'provider_event':
          if (m.event.type === 'error') setStatus(`Provider error: ${m.event.message}`);
          break;
      }
    },
    [greetFirst, updateTurn],
  );

  async function start() {
    if (!cfg) return;
    setConnecting(true);
    setStatus('Connecting…');
    try {
      const player = await createPlayer((p) => (outLevel.current = Math.max(outLevel.current, p)));
      playerRef.current = player;
      const ws = new WebSocket(wsUrl());
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = () => reject(new Error('WebSocket failed (wrong password or server down?)'));
        ws.onclose = () => reject(new Error('WebSocket closed while connecting'));
      });
      let readySettled = false;
      let readyTimer: ReturnType<typeof setTimeout>;
      let resolveReady!: () => void;
      let rejectReady!: (error: Error) => void;
      const ready = new Promise<void>((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
        readyTimer = setTimeout(
          () => reject(new Error('Provider did not become ready within 15 seconds')),
          15000,
        );
      });
      const finishReady = (error?: Error) => {
        if (readySettled) return;
        readySettled = true;
        clearTimeout(readyTimer);
        if (error) rejectReady(error);
        else resolveReady();
      };
      ws.onmessage = (e) => {
        if (e.data instanceof ArrayBuffer) player.push(new Int16Array(e.data));
        else {
          const message = JSON.parse(e.data as string) as ServerMsg;
          onServerMsg(message);
          if (message.type === 'ready') finishReady();
          if (message.type === 'error' && message.fatal) finishReady(new Error(message.message));
        }
      };
      ws.onclose = () => {
        finishReady(new Error('Connection closed before the provider was ready'));
        void stop();
      };
      const config: SessionConfig = {
        provider,
        model,
        voice,
        language,
        systemPrompt: prompt,
        vad: mode,
        silenceMs: cfg.providers.defaults?.silenceMs ?? 700,
        noiseReduction,
        ...(greetFirst
          ? { initialGreeting: `${greeting} Use the selected conversation language (${language}).` }
          : {}),
      };
      ws.send(JSON.stringify({ type: 'start', config } satisfies ClientMsg));
      await ready;
      capRef.current = await startCapture(
        (pcm) => {
          if (ws.readyState !== ws.OPEN) return;
          if (modeRef.current === 'push-to-talk' && !talkingRef.current) return;
          ws.send(pcm);
        },
        (p) => (micLevel.current = Math.max(micLevel.current, p)),
        { noiseSuppression: noiseReduction !== 'off' },
      );
      setRunning(true);
    } catch (e) {
      setStatus(`Could not start: ${e instanceof Error ? e.message : String(e)}`);
      await stop();
    } finally {
      setConnecting(false);
    }
  }

  async function stop() {
    capRef.current?.stop();
    capRef.current = null;
    const ws = wsRef.current;
    wsRef.current = null;
    if (ws && ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ type: 'stop' } satisfies ClientMsg));
      ws.close();
    }
    playerRef.current?.close();
    playerRef.current = null;
    setConnecting(false);
    setRunning(false);
    setTalking(false);
    talkingRef.current = false;
  }

  useEffect(() => () => void stop(), []);

  const send = (m: ClientMsg) => wsRef.current?.send(JSON.stringify(m));
  const pttDown = () => {
    talkingRef.current = true;
    setTalking(true);
  };
  const pttUp = () => {
    if (!talkingRef.current) return;
    talkingRef.current = false;
    setTalking(false);
    send({ type: 'end_turn' });
  };

  const p = cfg?.providers[provider];
  const needsKey = provider !== 'mock';
  const implemented = cfg?.implemented.includes(provider) ?? false;

  if (loadErr)
    return (
      <div className="card error">
        Cannot reach the server: {loadErr}. Is `npm run dev` running?
      </div>
    );
  if (!cfg) return <div className="card">Loading…</div>;

  return (
    <div className="stack">
      <section className="card page-intro">
        <div>
          <span className="eyebrow">Live check</span>
          <h2>Talk naturally with one model</h2>
          <p>
            Use this for a quick conversational check: turn-taking, voice character, language
            switching, and interruption. Use Quick compare or Benchmark before declaring a winner.
          </p>
        </div>
        <span className="badge ok">Exploratory—not a benchmark</span>
      </section>
      <div className="grid">
      <section className="card controls">
        <h2>Session</h2>
        <label>
          Provider
          <select
            value={provider}
            onChange={(e) => setProvider(e.target.value as typeof provider)}
            disabled={running}
          >
            {PROVIDER_IDS.map((id) => (
              <option key={id} value={id} disabled={!cfg.implemented.includes(id)}>
                {cfg.providers[id]?.label ?? id}
                {!cfg.implemented.includes(id) ? ' (not built yet)' : ''}
              </option>
            ))}
          </select>
        </label>
        {p && (
          <p className="hint">
            {p.kind === 'cascaded' && <b>Cascaded pipeline. </b>}
            {p.kind === 'native-s2s' && <b>Native speech-to-speech. </b>}
            {p.kind === 'mock' && <b>Synthetic provider, no API cost. </b>}
            {needsKey &&
              (cfg.keys[provider] ? 'API key found on server.' : 'No API key set in .env yet.')}
          </p>
        )}
        <label>
          Model
          <select value={model} onChange={(e) => setModel(e.target.value)} disabled={running}>
            {p?.models.map((m) => (
              <option key={m}>{m}</option>
            ))}
          </select>
        </label>
        <label>
          Voice
          <select value={voice} onChange={(e) => setVoice(e.target.value)} disabled={running}>
            {p?.voices.map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        </label>
        <label>
          Language hint
          <select value={language} onChange={(e) => setLanguage(e.target.value)} disabled={running}>
            {(cfg.providers as unknown as { languages: string[] }).languages.map((l) => (
              <option key={l}>{l}</option>
            ))}
          </select>
        </label>
        <label>
          Turn taking
          <select
            value={mode}
            onChange={(e) => setMode(e.target.value as typeof mode)}
            disabled={running}
          >
            <option value="server">Hands-free (server VAD, barge-in)</option>
            <option value="push-to-talk">Push-to-talk</option>
          </select>
        </label>
        <label>
          Microphone noise cleanup
          <select
            value={noiseReduction}
            onChange={(e) => setNoiseReduction(e.target.value as typeof noiseReduction)}
            disabled={running || connecting}
          >
            <option value="near_field">Strong · headset / close microphone</option>
            <option value="far_field">Strong · laptop / room microphone</option>
            <option value="browser">Browser cleanup only</option>
            <option value="off">Off · raw microphone</option>
          </select>
          <span className="hint">
            Uses echo cancellation, noise suppression and auto gain. OpenAI also filters audio
            before voice detection. Hardware headphone ANC is separate.
          </span>
        </label>
        <label className="inline">
          <input
            type="checkbox"
            checked={greetFirst}
            onChange={(e) => setGreetFirst(e.target.checked)}
            disabled={running || connecting}
          />
          Agent greets first
        </label>
        {greetFirst && (
          <label>
            Opening greeting instruction
            <textarea
              value={greeting}
              onChange={(e) => setGreeting(e.target.value)}
              rows={3}
              disabled={running || connecting}
            />
          </label>
        )}
        <label>
          System prompt (shared by all providers)
          <textarea
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            rows={4}
            disabled={running}
          />
        </label>
        <div className="row">
          {!running ? (
            <button
              className="primary"
              onClick={start}
              disabled={connecting || !implemented || (needsKey && !cfg.keys[provider])}
              title={needsKey && !cfg.keys[provider] ? 'Add the API key to .env and restart' : ''}
            >
              {connecting ? 'Connecting…' : 'Start session'}
            </button>
          ) : (
            <button onClick={() => void stop()}>Stop</button>
          )}
          <button onClick={() => send({ type: 'interrupt' })} disabled={!running}>
            Interrupt
          </button>
        </div>
        {running && mode === 'push-to-talk' && (
          <button
            className={talking ? 'ptt active' : 'ptt'}
            onPointerDown={pttDown}
            onPointerUp={pttUp}
            onPointerLeave={pttUp}
          >
            {talking ? 'Release to send' : 'Hold to talk'}
          </button>
        )}
        {status && <p className="status">{status}</p>}
        <p className="hint">Use headphones in hands-free mode so the agent does not hear itself.</p>
      </section>

      <section className="card conversation">
        <h2>Conversation</h2>
        <div className="waves">
          <Waveform label="Mic" level={micLevel} color="var(--accent)" />
          <Waveform label="Agent" level={outLevel} color="var(--accent2)" />
        </div>
        {turns.length === 0 && <p className="hint">No turns yet.</p>}
        {turns.map((t) => (
          <div key={t.id} className="turn">
            <div className="line you">
              <b>You:</b> {t.inText || '…'}
            </div>
            <div className="line agent">
              <b>Agent:</b> {t.outText || '…'}
            </div>
            {t.metrics && (
              <div className="metrics">
                <Badge ms={t.metrics.ttfbMs} />
                <span className="badge muted">total {t.metrics.totalMs ?? '–'} ms</span>
                <span className="badge muted">
                  reply {Math.round(t.metrics.replyAudioMs)} ms audio
                </span>
                <span className="badge muted">
                  {t.metrics.costUsd == null
                    ? 'cost unknown'
                    : `~$${t.metrics.costUsd.toFixed(4)} (est.)`}
                </span>
                {t.metrics.interruptMs != null && (
                  <span className="badge muted">stop {t.metrics.interruptMs} ms</span>
                )}
                {Object.entries(t.metrics.breakdown).map(([k, v]) => (
                  <span key={k} className="badge muted">
                    {k} +{v}
                  </span>
                ))}
                <span className="badge muted">T0: {t.metrics.t0Source}</span>
                {t.metrics.interrupted && <span className="badge ok">interrupted</span>}
                {t.metrics.error && <span className="badge bad">{t.metrics.error}</span>}
                {t.metrics.outputAudioFile && (
                  <audio controls src={`/api/audio/${t.metrics.outputAudioFile}`} preload="none" />
                )}
              </div>
            )}
          </div>
        ))}
      </section>
      </div>
    </div>
  );
}
