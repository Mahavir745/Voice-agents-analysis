import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ClipInfo,
  CompareClientMsg,
  CompareServerMsg,
  ProviderId,
  ServerMsg,
  SessionConfig,
  TurnMetrics,
} from '@bakeoff/shared';
import { api, compareWsUrl, uploadClip } from '../api';
import { KIND_LABEL, providerInfo, useAppConfig, type ProviderInfo } from '../appConfig';
import { fileToWav16k } from '../audio/clipEncode';
import { startCapture, type Capture } from '../audio/capture';
import { AudioButton } from '../components/AudioButton';
import { Waveform } from '../components/Waveform';

const PROVIDERS: ProviderId[] = ['mock', 'openai', 'gemini', 'sarvam'];

interface TurnRow {
  id: number;
  inText: string;
  outText: string;
  metrics?: TurnMetrics;
}
interface Column {
  provider: ProviderId;
  model: string;
  info: ProviderInfo;
  state: 'connecting' | 'ready' | 'failed';
  error: string;
  turns: TurnRow[];
  open: number | null;
}
interface Candidate {
  id: number;
  provider: ProviderId;
  model: string;
  voice: string;
}

let nextTurnId = 1;

/** Pure reducer for one column's incoming message. */
function applyMsg(col: Column, msg: ServerMsg): Column {
  const withOpen = (fn: (t: TurnRow) => TurnRow): Column => {
    let { turns, open } = col;
    if (open == null) {
      open = nextTurnId++;
      turns = [...turns, { id: open, inText: '', outText: '' }];
    }
    return { ...col, open, turns: turns.map((t) => (t.id === open ? fn(t) : t)) };
  };
  switch (msg.type) {
    case 'transcript_in':
      return withOpen((t) => ({ ...t, inText: msg.text }));
    case 'transcript_out':
      return withOpen((t) => ({ ...t, outText: msg.text }));
    case 'turn_metrics': {
      const c = withOpen((t) => ({ ...t, metrics: msg.metrics }));
      return { ...c, open: null };
    }
    case 'error':
      return { ...col, error: msg.message, state: msg.fatal ? 'failed' : col.state };
    case 'provider_event':
      return msg.event.type === 'error' ? { ...col, error: msg.event.message } : col;
    default:
      return col;
  }
}

function PlayButton({ file, label = 'Play reply' }: { file: string; label?: string }) {
  return <AudioButton src={`/api/audio/${file}`} label={label} />;
}

const ms = (n: number | null | undefined) => (n == null ? '–' : `${Math.round(n)} ms`);

export function SideBySide() {
  const { cfg, error } = useAppConfig();
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [language, setLanguage] = useState('en');
  const [prompt, setPrompt] = useState('');
  const [mode, setMode] = useState<'server' | 'push-to-talk'>('server');
  const [source, setSource] = useState<'clip' | 'mic'>('clip');
  const [clips, setClips] = useState<ClipInfo[]>([]);
  const [clipId, setClipId] = useState('');
  const [running, setRunning] = useState(false);
  const [talking, setTalking] = useState(false);
  const [progress, setProgress] = useState<{ ms: number; total: number } | null>(null);
  const [status, setStatus] = useState('');
  const [cols, setCols] = useState<Column[]>([]);

  const wsRef = useRef<WebSocket | null>(null);
  const capRef = useRef<Capture | null>(null);
  const talkingRef = useRef(false);
  const modeRef = useRef(mode);
  const micLevel = useRef(0);
  modeRef.current = mode;

  const refreshClips = useCallback(async () => {
    const list = await api<ClipInfo[]>('/api/clips');
    setClips(list);
    setClipId((id) => (list.some((c) => c.id === id) ? id : (list[0]?.id ?? '')));
  }, []);

  useEffect(() => {
    if (!cfg) return;
    setPrompt(cfg.prompts.default);
    const usable = PROVIDERS.filter(
      (id) => cfg.implemented.includes(id) && (id === 'mock' || cfg.keys[id] === true),
    );
    const initial = (usable.filter((id) => id !== 'mock').length
      ? usable.filter((id) => id !== 'mock')
      : usable
    ).slice(0, 3);
    setCandidates(
      initial.map((provider, id) => {
        const info = providerInfo(cfg, provider);
        return { id, provider, model: info?.models[0] ?? '', voice: info?.voices[0] ?? '' };
      }),
    );
    void refreshClips();
  }, [cfg, refreshClips]);

  const usableProviders = PROVIDERS.filter(
    (id) => cfg?.implemented.includes(id) && (id === 'mock' || cfg.keys[id] === true),
  );
  const updateCandidate = (id: number, patch: Partial<Candidate>) =>
    setCandidates((list) => list.map((c) => (c.id === id ? { ...c, ...patch } : c)));
  const addCandidate = () => {
    if (!cfg || candidates.length >= 4 || usableProviders.length === 0) return;
    const provider = usableProviders[0]!;
    const info = providerInfo(cfg, provider);
    const id = Math.max(-1, ...candidates.map((c) => c.id)) + 1;
    setCandidates([
      ...candidates,
      { id, provider, model: info?.models[0] ?? '', voice: info?.voices[0] ?? '' },
    ]);
  };

  async function onUpload(file: File | undefined) {
    if (!file) return;
    setStatus(`Preparing ${file.name}…`);
    try {
      await uploadClip(file.name, await fileToWav16k(file));
      await refreshClips();
      setStatus(`Added clip ${file.name}`);
    } catch (e) {
      setStatus(`Could not add clip: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const stop = useCallback(async () => {
    capRef.current?.stop();
    capRef.current = null;
    const ws = wsRef.current;
    wsRef.current = null;
    if (ws && ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ type: 'stop' } satisfies CompareClientMsg));
      ws.close();
    }
    setRunning(false);
    setTalking(false);
    talkingRef.current = false;
    setProgress(null);
  }, []);

  useEffect(() => () => void stop(), [stop]);

  async function start() {
    if (!cfg) return;
    if (candidates.length < 2) return setStatus('Add at least two model candidates to compare.');
    if (source === 'clip' && !clipId) return setStatus('Add a clip first (or switch to live mic).');
    const configs: SessionConfig[] = candidates.map((candidate) => ({
      provider: candidate.provider,
      model: candidate.model,
      voice: candidate.voice,
      language,
      systemPrompt: prompt,
      vad: mode,
      silenceMs: cfg.providers.defaults?.silenceMs ?? 700,
    }));
    setCols(
      candidates.map((candidate) => ({
        provider: candidate.provider,
        model: candidate.model,
        info: providerInfo(cfg, candidate.provider)!,
        state: 'connecting',
        error: '',
        turns: [],
        open: null,
      })),
    );
    setStatus('Connecting providers…');
    try {
      const ws = new WebSocket(compareWsUrl());
      wsRef.current = ws;
      ws.onmessage = (e) => {
        if (typeof e.data === 'string') onServerMsg(JSON.parse(e.data) as CompareServerMsg);
      };
      ws.onclose = () => void stop();
      await new Promise<void>((res, rej) => {
        ws.onopen = () => res();
        ws.onerror = () => rej(new Error('WebSocket failed (wrong password or server down?)'));
      });
      ws.send(JSON.stringify({ type: 'start', configs } satisfies CompareClientMsg));
      if (source === 'mic') {
        capRef.current = await startCapture(
          (pcm) => {
            if (ws.readyState !== ws.OPEN) return;
            if (modeRef.current === 'push-to-talk' && !talkingRef.current) return;
            ws.send(pcm);
          },
          (p) => (micLevel.current = Math.max(micLevel.current, p)),
        );
      }
      setRunning(true);
    } catch (e) {
      setStatus(`Could not start: ${e instanceof Error ? e.message : String(e)}`);
      await stop();
    }
  }

  function onServerMsg(m: CompareServerMsg) {
    if (m.type === 'compare_ready') {
      setCols((cs) =>
        cs.map((c, i) => (m.ok[i] ? { ...c, state: 'ready' } : { ...c, state: 'failed' })),
      );
      const failed = m.ok.filter((x) => !x).length;
      setStatus(
        failed
          ? `${m.ok.length - failed} of ${m.ok.length} candidates connected. See the failed column for the reason.`
          : 'All model candidates connected.',
      );
    } else if (m.type === 'channel') {
      setCols((cs) => cs.map((c, i) => (i === m.channel ? applyMsg(c, m.msg) : c)));
    } else if (m.type === 'playback') {
      if (m.state === 'error') setStatus(m.message ?? 'Playback error');
      else if (m.state === 'done') setProgress(null);
      else setProgress({ ms: m.ms ?? 0, total: m.totalMs ?? 0 });
    }
  }

  const send = (m: CompareClientMsg) => wsRef.current?.send(JSON.stringify(m));
  const pttUp = () => {
    if (!talkingRef.current) return;
    talkingRef.current = false;
    setTalking(false);
    send({ type: 'end_turn' });
  };

  if (error) return <div className="card error">Cannot reach the server: {error}</div>;
  if (!cfg) return <div className="card">Loading…</div>;

  const clip = clips.find((c) => c.id === clipId);
  const latest = Math.max(0, ...cols.map((c) => c.turns.filter((t) => t.metrics).length));
  const latestMetrics = cols.map((c) => c.turns.filter((t) => t.metrics).at(-1)?.metrics);
  const finite = (values: (number | null | undefined)[]) =>
    values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  const bestTtfb = Math.min(...finite(latestMetrics.map((m) => m?.ttfbMs)));
  const bestCost = Math.min(...finite(latestMetrics.map((m) => m?.costUsd)));

  return (
    <div className="stack">
      <section className="card page-intro">
        <div>
          <span className="eyebrow">Quick model comparison</span>
          <h2>Send one recording to every candidate</h2>
          <p>
            Add up to four provider/model combinations—including multiple models from the same
            provider. Use a saved clip for the fairest comparison, then listen before looking at
            latency or cost.
          </p>
        </div>
        <span className="badge good">Same input · same prompt · same timing</span>
      </section>
      <section className="card controls compare-controls">
        <div className="compare-candidates">
          <h2>Model candidates ({candidates.length}/4)</h2>
          <div className="candidate-list">
            <div className="candidate-head" aria-hidden="true">
              <span />
              <span>Provider</span>
              <span>Model</span>
              <span>Voice</span>
              <span />
            </div>
            {candidates.map((candidate, index) => {
              const info = providerInfo(cfg, candidate.provider)!;
              return (
                <div className="candidate" key={candidate.id}>
                  <span className="candidate-index">{String.fromCharCode(65 + index)}</span>
                  <select
                    aria-label={`Candidate ${index + 1} provider`}
                    value={candidate.provider}
                    disabled={running}
                    onChange={(e) => {
                      const provider = e.target.value as ProviderId;
                      const next = providerInfo(cfg, provider)!;
                      updateCandidate(candidate.id, {
                        provider,
                        model: next.models[0] ?? '',
                        voice: next.voices[0] ?? '',
                      });
                    }}
                  >
                    {usableProviders.map((id) => (
                      <option key={id} value={id}>
                        {providerInfo(cfg, id)?.label ?? id}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label={`Candidate ${index + 1} model`}
                    value={candidate.model}
                    disabled={running}
                    onChange={(e) => updateCandidate(candidate.id, { model: e.target.value })}
                  >
                    {info.models.map((model) => (
                      <option key={model}>{model}</option>
                    ))}
                  </select>
                  <select
                    aria-label={`Candidate ${index + 1} voice`}
                    value={candidate.voice}
                    disabled={running}
                    onChange={(e) => updateCandidate(candidate.id, { voice: e.target.value })}
                  >
                    {info.voices.map((voice) => (
                      <option key={voice}>{voice}</option>
                    ))}
                  </select>
                  <button
                    title="Remove candidate"
                    disabled={running || candidates.length <= 1}
                    onClick={() =>
                      setCandidates((list) => list.filter((c) => c.id !== candidate.id))
                    }
                  >
                    Remove
                  </button>
                </div>
              );
            })}
          </div>
          <button disabled={running || candidates.length >= 4} onClick={addCandidate}>
            + Add another model
          </button>
          <p className="hint">
            To compare OpenAI models, add OpenAI twice and choose a different model in each row.
          </p>
        </div>

        <div className="compare-settings">
          <h2>Shared settings</h2>
          <label>
            Language hint
            <select
              value={language}
              onChange={(e) => setLanguage(e.target.value)}
              disabled={running}
            >
              {cfg.providers.languages.map((l) => (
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
              <option value="server">Server VAD (hands-free)</option>
              <option value="push-to-talk">Push-to-talk / commit at speech end</option>
            </select>
          </label>
          <label>
            System prompt (identical for every provider)
            <textarea
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              rows={3}
              disabled={running}
            />
          </label>
        </div>

        <div className="compare-input">
          <h2>Input</h2>
          <label className="inline">
            <input
              type="radio"
              checked={source === 'clip'}
              disabled={running}
              onChange={() => setSource('clip')}
            />
            Test clip (byte-identical for all, real-time pace)
          </label>
          <label className="inline">
            <input
              type="radio"
              checked={source === 'mic'}
              disabled={running}
              onChange={() => setSource('mic')}
            />
            Live mic (same stream fanned out)
          </label>
          {source === 'clip' && (
            <>
              <select value={clipId} onChange={(e) => setClipId(e.target.value)} disabled={running}>
                {clips.length === 0 && <option value="">(no clips yet)</option>}
                {clips.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} ({(c.durationMs / 1000).toFixed(1)} s)
                  </option>
                ))}
              </select>
              <label className="file">
                Add clip (wav, mp3, m4a…)
                <input
                  type="file"
                  accept="audio/*"
                  onChange={(e) => void onUpload(e.target.files?.[0])}
                />
              </label>
              {clip && <PlayButton file={clip.file} label="Listen to clip" />}
              {clip && (
                <p className="hint">
                  Reference speech end (T0):{' '}
                  {clip.speechEndMs == null ? 'no speech found' : `${clip.speechEndMs} ms`}.
                  {mode === 'server'
                    ? ' 1.5 s of silence is appended so every server VAD can fire.'
                    : ' Streaming stops 100 ms after speech ends, then all providers are committed.'}
                </p>
              )}
            </>
          )}
          <div className="row">
            {!running ? (
              <button className="primary" onClick={start}>
                Connect {candidates.length} candidates
              </button>
            ) : (
              <button onClick={() => void stop()}>Disconnect</button>
            )}
            {running && source === 'clip' && (
              <button
                className="primary"
                disabled={!!progress || !clipId}
                onClick={() => send({ type: 'play_clip', clipId })}
              >
                Play clip to all
              </button>
            )}
            <button disabled={!running} onClick={() => send({ type: 'interrupt' })}>
              Interrupt all
            </button>
          </div>
          {running && source === 'mic' && mode === 'push-to-talk' && (
            <button
              className={talking ? 'ptt active' : 'ptt'}
              onPointerDown={() => {
                talkingRef.current = true;
                setTalking(true);
              }}
              onPointerUp={pttUp}
              onPointerLeave={pttUp}
            >
              {talking ? 'Release to send to all' : 'Hold to talk (all providers)'}
            </button>
          )}
          {running && source === 'mic' && (
            <Waveform label="Mic" level={micLevel} color="var(--accent)" />
          )}
          {progress && (
            <div className="bar" title="Streaming clip">
              <div
                style={{
                  width: `${Math.min(100, (progress.ms / Math.max(1, progress.total)) * 100)}%`,
                }}
              />
            </div>
          )}
          {status && <p className="status">{status}</p>}
          {source === 'mic' && (
            <p className="hint">
              Use headphones so providers do not hear each other&apos;s replies.
            </p>
          )}
        </div>
      </section>

      {cols.length > 0 && (
        <>
          <div className="cols">
            {cols.map((c, i) => (
              <section key={i} className={`card col ${c.state}`}>
                <header className="colhead">
                  <span className="candidate-index">{String.fromCharCode(65 + i)}</span>
                  <h2>{c.info.label}</h2>
                  <span className={`badge ${c.info.kind === 'cascaded' ? 'ok' : 'muted'}`}>
                    {KIND_LABEL[c.info.kind]}
                  </span>
                  <span className="hint">{c.model}</span>
                </header>
                {c.state === 'connecting' && <p className="hint">Connecting…</p>}
                {c.error && <p className={c.state === 'failed' ? 'error' : 'warn'}>{c.error}</p>}
                {c.turns.length === 0 && c.state === 'ready' && (
                  <p className="hint">Waiting for input…</p>
                )}
                {c.turns.map((t) => (
                  <div key={t.id} className="turn">
                    <div className="line you">
                      <b>Heard:</b> {t.inText || '…'}
                    </div>
                    <div className="line agent">
                      <b>Reply:</b> {t.outText || '…'}
                    </div>
                    {t.metrics && (
                      <div className="metrics">
                        <span className="badge muted">TTFB {ms(t.metrics.ttfbMs)}</span>
                        <span className="badge muted">total {ms(t.metrics.totalMs)}</span>
                        <span className="badge muted">
                          {Math.round(t.metrics.replyAudioMs)} ms audio
                        </span>
                        <span className="badge muted">
                          {t.metrics.costUsd == null
                            ? 'cost unknown'
                            : `~$${t.metrics.costUsd.toFixed(4)}`}
                        </span>
                        {Object.entries(t.metrics.breakdown).map(([k, v]) => (
                          <span key={k} className="badge muted">
                            {k} +{v}
                          </span>
                        ))}
                        {t.metrics.emptyResponse && (
                          <span className="badge bad">empty response</span>
                        )}
                        {t.metrics.error && <span className="badge bad">{t.metrics.error}</span>}
                        {t.metrics.outputAudioFile && (
                          <PlayButton file={t.metrics.outputAudioFile} />
                        )}
                      </div>
                    )}
                  </div>
                ))}
              </section>
            ))}
          </div>

          {latest > 0 && (
            <section className="card">
              <h2>Latest turn, same input</h2>
              <table className="cmp">
                <thead>
                  <tr>
                    <th>Candidate</th>
                    <th>TTFB</th>
                    <th>Total</th>
                    <th>Reply audio</th>
                    <th>Est. cost</th>
                    <th>T0 source</th>
                  </tr>
                </thead>
                <tbody>
                  {cols.map((c, i) => {
                    const m = c.turns.filter((t) => t.metrics).at(-1)?.metrics;
                    return (
                      <tr key={i}>
                        <td>
                          <b>
                            Candidate {String.fromCharCode(65 + i)} · {c.info.label}
                          </b>
                          <div className="hint">{c.model}</div>
                        </td>
                        <td className={m?.ttfbMs === bestTtfb ? 'winner-cell' : ''}>
                          {ms(m?.ttfbMs)} {m?.ttfbMs === bestTtfb ? '· fastest' : ''}
                        </td>
                        <td>{ms(m?.totalMs)}</td>
                        <td>{m ? ms(m.replyAudioMs) : '–'}</td>
                        <td className={m?.costUsd === bestCost ? 'winner-cell' : ''}>
                          {m?.costUsd == null
                            ? '–'
                            : `~$${m.costUsd.toFixed(4)}${m.costUsd === bestCost ? ' · lowest' : ''}`}
                        </td>
                        <td>{m?.t0Source ?? '–'}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              <div className="decision-grid">
                <div className="decision-item">
                  <b>Voice quality</b>
                  <span>Listen first. Confirm with Blind review so model names do not bias you.</span>
                </div>
                <div className="decision-item">
                  <b>Responsiveness</b>
                  <span>Lower TTFB feels faster. Compare medians in Benchmark, not one turn.</span>
                </div>
                <div className="decision-item">
                  <b>Recognition</b>
                  <span>Compare “Heard” text here; Benchmark reports WER across many cases.</span>
                </div>
                <div className="decision-item">
                  <b>Value</b>
                  <span>Use cost only after quality is acceptable. Unknown is not the same as free.</span>
                </div>
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}
