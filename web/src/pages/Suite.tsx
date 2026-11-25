import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BenchConfig,
  BenchProgress,
  BenchRunInfo,
  MetricsSummary,
  ProviderId,
  TestCaseInfo,
  TestCaseSpec,
} from '@bakeoff/shared';
import { api, getPassword } from '../api';
import { providerInfo, useAppConfig } from '../appConfig';
import { fileToWav16k, recordWav16k } from '../audio/clipEncode';
import { AudioButton } from '../components/AudioButton';
import { MetricsTable } from '../components/MetricsTable';

const PROVIDERS: ProviderId[] = ['mock', 'openai', 'gemini', 'sarvam'];
const CATEGORIES = [
  'hindi_qa',
  'hinglish',
  'english_indian_accent',
  'regional',
  'numbers_dates',
  'names_places',
  'noisy_fast_hesitant',
  'interruption',
  'brevity',
  'instruction_tools',
  'emotional_tone',
  'multi_turn',
  'custom',
];
const LANGS = ['en', 'hi', 'hi-en', 'ta', 'mr', 'bn'];

const hasAllAudio = (c: TestCaseInfo) =>
  c.audio.turns.every(Boolean) && (c.audio.interrupt === null || c.audio.interrupt);

async function uploadCaseAudio(
  id: string,
  kind: 'turn' | 'interrupt',
  turn: number,
  wav: Uint8Array,
) {
  const res = await fetch(`/api/testcases/${id}/audio?kind=${kind}&turn=${turn}`, {
    method: 'POST',
    headers: { 'content-type': 'audio/wav', 'x-app-password': getPassword() },
    body: new Blob([wav as BlobPart], { type: 'audio/wav' }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `upload failed (${res.status})`);
  }
}

/** One clip slot (a turn or the interrupting clip): play, upload, record. */
function ClipSlot(props: {
  label: string;
  text: string;
  exists: boolean;
  file: string;
  onSave: (wav: Uint8Array) => Promise<void>;
}) {
  const [rec, setRec] = useState<{ stop: () => Uint8Array; cancel: () => void } | null>(null);
  const [busy, setBusy] = useState('');
  const run = async (fn: () => Promise<void>) => {
    try {
      setBusy('…');
      await fn();
      setBusy('');
    } catch (e) {
      setBusy(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <div className="slot">
      <span className="slotlabel">{props.label}</span>
      <span className="slottext">{props.text}</span>
      <span className={`badge ${props.exists ? 'good' : 'bad'}`}>
        {props.exists ? 'audio ready' : 'no audio'}
      </span>
      {props.exists && <AudioButton src={`/api/testaudio/${props.file}`} label="Play" />}
      <label className="filebtn">
        Upload
        <input
          type="file"
          accept="audio/*"
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (f) void run(async () => props.onSave(await fileToWav16k(f)));
          }}
        />
      </label>
      {rec ? (
        <button
          className="danger"
          onClick={() => {
            const wav = rec.stop();
            setRec(null);
            void run(() => props.onSave(wav));
          }}
        >
          Stop &amp; save
        </button>
      ) : (
        <button onClick={() => void run(async () => setRec(await recordWav16k()))}>Record</button>
      )}
      {busy && <span className="hint">{busy}</span>}
    </div>
  );
}

export function Suite() {
  const { cfg, error } = useAppConfig();
  const [cases, setCases] = useState<TestCaseInfo[]>([]);
  const [category, setCategory] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState<string | null>(null);
  const [providers, setProviders] = useState<Record<string, boolean>>({});
  const [models, setModels] = useState<Record<string, string>>({});
  const [repeats, setRepeats] = useState(3);
  const [concurrency, setConcurrency] = useState(3);
  const [retries, setRetries] = useState(2);
  const [mode, setMode] = useState<'server' | 'push-to-talk'>('server');
  const [prompt, setPrompt] = useState('');
  const [note, setNote] = useState('');
  const [batch, setBatch] = useState<{
    id: string;
    progress: BenchProgress;
    runs: BenchRunInfo[];
  } | null>(null);
  const [form, setForm] = useState<{
    id: string;
    category: string;
    language: string;
    text: string;
    intent: string;
    notes: string;
  } | null>(null);
  const [summary, setSummary] = useState<MetricsSummary | null>(null);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  const refresh = useCallback(async () => {
    const list = await api<TestCaseInfo[]>('/api/testcases');
    setCases(list);
    setSelected((prev) => (prev.size ? prev : new Set(list.filter(hasAllAudio).map((c) => c.id))));
  }, []);

  useEffect(() => {
    if (!cfg) return;
    setPrompt(cfg.prompts.default);
    const p: Record<string, boolean> = {};
    const m: Record<string, string> = {};
    for (const id of PROVIDERS) {
      m[id] = providerInfo(cfg, id)?.models[0] ?? '';
      p[id] = id !== 'mock' && cfg.keys[id] === true;
    }
    if (!Object.values(p).some(Boolean)) p.mock = true;
    setProviders(p);
    setModels(m);
    void refresh();
  }, [cfg, refresh]);

  useEffect(() => () => void (timer.current && clearInterval(timer.current)), []);

  const shown = useMemo(
    () => cases.filter((c) => !category || c.category === category),
    [cases, category],
  );
  const withAudio = cases.filter((c) => selected.has(c.id) && hasAllAudio(c)).length;
  const toggle = (id: string) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  async function poll(id: string) {
    const res = await api<{ progress: BenchProgress; runs: BenchRunInfo[] }>(`/api/bench/${id}`);
    setBatch({ id, ...res });
    setSummary(await api<MetricsSummary>(`/api/metrics?batch=${id}`));
    if (res.progress.status !== 'running' && timer.current) {
      clearInterval(timer.current);
      timer.current = null;
    }
  }

  async function runAll() {
    if (!cfg) return;
    const targets = PROVIDERS.filter((id) => providers[id]).map((id) => ({
      provider: id,
      model: models[id]!,
      voice: providerInfo(cfg, id)?.voices[0] ?? '',
    }));
    const body: BenchConfig = {
      caseIds: [...selected],
      targets,
      repeats,
      vad: mode,
      silenceMs: cfg.providers.defaults?.silenceMs ?? 700,
      systemPrompt: prompt,
      concurrency,
      maxRetries: retries,
    };
    try {
      const res = await api<{
        batchId: string;
        total: number;
        skipped: { caseId: string; reason: string }[];
      }>('/api/bench/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      setNote(
        res.skipped.length
          ? `Started ${res.total} runs. Skipped ${res.skipped.length} case(s): ${res.skipped.map((s) => `${s.caseId} (${s.reason})`).join(', ')}`
          : `Started ${res.total} runs.`,
      );
      if (timer.current) clearInterval(timer.current);
      await poll(res.batchId);
      timer.current = setInterval(() => void poll(res.batchId), 1000);
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    }
  }

  async function saveCase() {
    if (!form) return;
    const spec: TestCaseSpec = {
      id: form.id.trim(),
      category: form.category,
      language: form.language,
      turns: form.text
        .split('\n')
        .map((t) => t.trim())
        .filter(Boolean)
        .map((text) => ({ text })),
      expectedIntent: form.intent,
      ...(form.notes ? { notes: form.notes } : {}),
    };
    try {
      await api('/api/testcases', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(spec),
      });
      setForm(null);
      await refresh();
    } catch (e) {
      setNote(`Could not save case: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  if (error) return <div className="card error">Cannot reach the server: {error}</div>;
  if (!cfg) return <div className="card">Loading…</div>;

  const p = batch?.progress;
  const pct = p
    ? Math.round(((p.done + p.failed + p.unsupported) / Math.max(1, p.total)) * 100)
    : 0;
  return (
    <div className="stack">
      <section className="card page-intro">
        <div>
          <span className="eyebrow">Repeatable benchmark</span>
          <h2>Test the finalists across real use cases</h2>
          <p>
            Choose one model configuration per provider, run every selected recording at least
            three times, and compare medians. Use Quick compare first when you need to shortlist
            several models from the same provider.
          </p>
        </div>
        <span className="badge good">3+ repeats recommended</span>
      </section>
      <section className="card controls row-controls">
        <div>
          <h2>1. Choose configurations</h2>
          {PROVIDERS.map((id) => {
            const hasKey = id === 'mock' || cfg.keys[id] === true;
            const info = providerInfo(cfg, id);
            return (
              <div key={id} className="prov">
                <label className="inline">
                  <input
                    type="checkbox"
                    checked={!!providers[id]}
                    disabled={!hasKey || !cfg.implemented.includes(id)}
                    onChange={(e) => setProviders({ ...providers, [id]: e.target.checked })}
                  />
                  {info?.label ?? id}
                  {!hasKey && <span className="hint"> (no key)</span>}
                </label>
                {providers[id] && (
                  <div className="sub">
                    <select
                      aria-label={`${info?.label ?? id} model`}
                      value={models[id]}
                      onChange={(e) => setModels({ ...models, [id]: e.target.value })}
                    >
                      {info?.models.map((model) => (
                        <option key={model}>{model}</option>
                      ))}
                    </select>
                  </div>
                )}
              </div>
            );
          })}
        </div>
        <div>
          <h2>2. Set test strength</h2>
          <label>
            Repeats per case and provider (medians need 3 or more)
            <input
              type="number"
              min={1}
              max={10}
              value={repeats}
              onChange={(e) => setRepeats(Number(e.target.value))}
            />
          </label>
          <label>
            Max runs in flight
            <input
              type="number"
              min={1}
              max={16}
              value={concurrency}
              onChange={(e) => setConcurrency(Number(e.target.value))}
            />
          </label>
          <label>
            Retries per run (exponential backoff)
            <input
              type="number"
              min={0}
              max={5}
              value={retries}
              onChange={(e) => setRetries(Number(e.target.value))}
            />
          </label>
        </div>
        <div>
          <h2>3. Run</h2>
          <label>
            Turn taking
            <select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
              <option value="server">Server VAD (clip + 1.5 s silence)</option>
              <option value="push-to-talk">Commit at speech end</option>
            </select>
          </label>
          <label>
            Shared system prompt
            <textarea rows={3} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
          </label>
          <button
            className="primary"
            disabled={
              withAudio === 0 || !Object.values(providers).some(Boolean) || p?.status === 'running'
            }
            onClick={() => void runAll()}
          >
            Run benchmark ({withAudio} cases × {Object.values(providers).filter(Boolean).length}{' '}
            configurations × {repeats} repeats)
          </button>
          {withAudio < selected.size && (
            <p className="hint">
              {selected.size - withAudio} selected case(s) have no audio yet and will be skipped.
            </p>
          )}
          {note && <p className="status">{note}</p>}
        </div>
      </section>

      {p && batch && (
        <section className="card">
          <h2>
            Progress{' '}
            <span className={`badge ${p.status === 'running' ? 'ok' : 'good'}`}>{p.status}</span>
          </h2>
          <div className="bar big">
            <div style={{ width: `${pct}%` }} />
          </div>
          <p className="hint">
            {p.done} done, {p.failed} failed, {p.unsupported} unsupported, {p.running} running, of{' '}
            {p.total}
          </p>
          <table className="cmp">
            <thead>
              <tr>
                <th>Provider</th>
                <th>Done</th>
                <th>Failed runs</th>
                <th>Unsupported</th>
                <th>Retries</th>
                <th>Turn errors / empty</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(p.perProvider).map(([prov, v]) => {
                return (
                  <tr key={prov}>
                    <td>{providerInfo(cfg, prov)?.label ?? prov}</td>
                    <td>
                      {v.done}/{v.total}
                    </td>
                    <td className={v.failed ? 'error' : ''}>{v.failed}</td>
                    <td>{v.unsupported}</td>
                    <td>{v.retries}</td>
                    <td className={v.turnErrors ? 'warn' : ''}>{v.turnErrors}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {p.recentErrors.length > 0 && (
            <details open>
              <summary>Recent errors</summary>
              {p.recentErrors.map((e, i) => (
                <p key={i} className="error small">
                  {e}
                </p>
              ))}
            </details>
          )}
          {summary && (
            <MetricsTable summary={summary} label={(id) => providerInfo(cfg, id)?.label ?? id} />
          )}
          {p.status === 'running' && (
            <button
              className="danger"
              onClick={() =>
                void api(`/api/bench/${batch.id}/cancel`, { method: 'POST' }).then(() =>
                  poll(batch.id),
                )
              }
            >
              Cancel
            </button>
          )}
        </section>
      )}

      <section className="card">
        <div className="colhead">
          <h2>Test cases ({cases.length})</h2>
          <select value={category} onChange={(e) => setCategory(e.target.value)}>
            <option value="">All categories</option>
            {CATEGORIES.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
          <button onClick={() => setSelected(new Set(shown.filter(hasAllAudio).map((c) => c.id)))}>
            Select shown with audio
          </button>
          <button onClick={() => setSelected(new Set())}>Clear</button>
          <button
            onClick={() =>
              setForm({
                id: '',
                category: 'custom',
                language: 'en',
                text: '',
                intent: '',
                notes: '',
              })
            }
          >
            Add case
          </button>
        </div>
        <p className="hint">
          Missing audio? Run <code>npm run generate-audio</code> (see its header for engines), or
          upload / record per case below. Use only synthetic or consented data.
        </p>

        {form && (
          <div className="card inner">
            <h2>New custom case</h2>
            <div className="row-controls">
              <label>
                Id (a-z, 0-9, - _)
                <input value={form.id} onChange={(e) => setForm({ ...form, id: e.target.value })} />
              </label>
              <label>
                Category
                <select
                  value={form.category}
                  onChange={(e) => setForm({ ...form, category: e.target.value })}
                >
                  {CATEGORIES.map((c) => (
                    <option key={c}>{c}</option>
                  ))}
                </select>
              </label>
              <label>
                Language
                <select
                  value={form.language}
                  onChange={(e) => setForm({ ...form, language: e.target.value })}
                >
                  {LANGS.map((c) => (
                    <option key={c}>{c}</option>
                  ))}
                </select>
              </label>
            </div>
            <label>
              What the user says (one line per turn; used as the reference transcript)
              <textarea
                rows={3}
                value={form.text}
                onChange={(e) => setForm({ ...form, text: e.target.value })}
              />
            </label>
            <label>
              Expected intent
              <input
                value={form.intent}
                onChange={(e) => setForm({ ...form, intent: e.target.value })}
              />
            </label>
            <label>
              Reference answer notes (optional)
              <input
                value={form.notes}
                onChange={(e) => setForm({ ...form, notes: e.target.value })}
              />
            </label>
            <div className="row">
              <button className="primary" onClick={() => void saveCase()}>
                Save case
              </button>
              <button onClick={() => setForm(null)}>Cancel</button>
            </div>
          </div>
        )}

        <table className="cmp">
          <thead>
            <tr>
              <th></th>
              <th>Id</th>
              <th>Category</th>
              <th>Lang</th>
              <th>Prompt</th>
              <th>Audio</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {shown.map((c) => (
              <Fragment key={c.id}>
                <tr>
                  <td>
                    <input
                      type="checkbox"
                      checked={selected.has(c.id)}
                      onChange={() => toggle(c.id)}
                    />
                  </td>
                  <td>
                    <code>{c.id}</code>
                    {c.source === 'custom' && <span className="badge muted">custom</span>}
                  </td>
                  <td>{c.category}</td>
                  <td>{c.language}</td>
                  <td className="prompt">{c.turns.map((t) => t.text).join(' / ')}</td>
                  <td>
                    <span className={`badge ${hasAllAudio(c) ? 'good' : 'bad'}`}>
                      {c.audio.turns.filter(Boolean).length}/{c.turns.length}
                      {c.audio.interrupt !== null && (c.audio.interrupt ? ' +int' : ' int?')}
                    </span>
                  </td>
                  <td>
                    <button onClick={() => setOpen(open === c.id ? null : c.id)}>
                      {open === c.id ? 'Hide' : 'Details'}
                    </button>
                  </td>
                </tr>
                {open === c.id && (
                  <tr>
                    <td></td>
                    <td colSpan={6}>
                      <p className="hint">
                        <b>Expected:</b> {c.expectedIntent}
                        {c.notes ? ` Notes: ${c.notes}` : ''}
                        {c.expectTool
                          ? ` Tool: ${c.expectTool.name}(${JSON.stringify(c.expectTool.args ?? {})}).`
                          : ''}
                      </p>
                      {c.turns.map((t, i) => (
                        <ClipSlot
                          key={i}
                          label={c.turns.length > 1 ? `Turn ${i + 1}` : 'Clip'}
                          text={t.text}
                          exists={c.audio.turns[i] ?? false}
                          file={`${c.id}.t${i + 1}.wav`}
                          onSave={async (wav) => {
                            await uploadCaseAudio(c.id, 'turn', i + 1, wav);
                            await refresh();
                          }}
                        />
                      ))}
                      {c.interrupt && (
                        <ClipSlot
                          label={`Interrupt (+${c.interrupt.afterMs} ms)`}
                          text={c.interrupt.text}
                          exists={c.audio.interrupt ?? false}
                          file={`${c.id}.int.wav`}
                          onSave={async (wav) => {
                            await uploadCaseAudio(c.id, 'interrupt', 0, wav);
                            await refresh();
                          }}
                        />
                      )}
                      {c.source === 'custom' && (
                        <button
                          className="danger"
                          onClick={() =>
                            void api(`/api/testcases/${c.id}`, { method: 'DELETE' }).then(refresh)
                          }
                        >
                          Delete case
                        </button>
                      )}
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}
