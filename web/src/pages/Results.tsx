import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CHART_CSS,
  RATING_CRITERIA,
  boxPlotSvg,
  groupedBarsSvg,
  type EnvInfo,
  type MetricsCell,
  type Recommendation,
  type ResultsPayload,
} from '@bakeoff/shared';
import { api, downloadFile, openInNewTab } from '../api';
import { KIND_LABEL } from '../appConfig';

const ms = (v: number | null) => (v == null ? '–' : `${Math.round(v)} ms`);
const pct = (v: number | null) => (v == null ? '–' : `${Math.round(v * 100)}%`);
const usd = (v: number | null) => (v == null ? '–' : `$${v < 0.01 ? v.toFixed(5) : v.toFixed(3)}`);
const sc = (v: number | null) => (v == null ? '–' : v.toFixed(2));

const STATUS = {
  winner: { cls: 'good', text: 'Winner' },
  inconclusive: { cls: 'ok', text: 'No winner' },
  insufficient: { cls: 'muted', text: 'Not enough data' },
} as const;

type Metric = 'human' | 'ttfb' | 'wer' | 'lang' | 'cost';
const METRICS: Record<Metric, string> = {
  human: 'Human score (1 to 5)',
  ttfb: 'Median TTFB',
  wer: 'WER',
  lang: 'Reply language OK',
  cost: 'Cost per audio minute',
};

function RecRow({ r, label }: { r: Recommendation; label: (id: string) => string }) {
  const s = STATUS[r.status];
  return (
    <tr>
      <td>{r.title}</td>
      <td>
        <span className={`badge ${s.cls}`}>{s.text}</span>{' '}
        {r.status === 'winner' && <b>{label(r.winner!)}</b>}
        {r.status === 'inconclusive' && <span className="hint">nominally {label(r.leader!)}</span>}
      </td>
      <td className="small">{r.basis}</td>
      <td className="small">{r.detail}</td>
    </tr>
  );
}

function EnvPanel({
  env,
  onProbe,
}: {
  env: EnvInfo;
  onProbe: (location: boolean) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const run = async (loc: boolean) => {
    setBusy(true);
    try {
      await onProbe(loc);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="card">
      <h2>Test environment</h2>
      <p className="small">
        {env.os.platform} {env.os.release} ({env.os.arch}), {env.os.cpus} CPUs, Node {env.os.node},{' '}
        {env.os.timezone}, app {env.app.version}
      </p>
      {env.network ? (
        <>
          <p className="small">
            Network probed {env.network.probedAt.slice(0, 16).replace('T', ' ')} UTC
            {env.network.location
              ? ` · approx. location ${[env.network.location.city, env.network.location.region, env.network.location.country].filter(Boolean).join(', ')} (${env.network.location.org})`
              : ''}
          </p>
          <table className="cmp">
            <tbody>
              {Object.entries(env.network.rtt).map(([id, r]) => (
                <tr key={id}>
                  <td>{r.host}</td>
                  <td>
                    {r.medianMs == null
                      ? `unreachable ${r.error ?? ''}`
                      : `${r.medianMs} ms to first byte`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : (
        <p className="hint">
          Network info is not recorded yet. The report includes it when available.
        </p>
      )}
      <div className="row">
        <button disabled={busy} onClick={() => void run(false)}>
          Measure latency to provider APIs
        </button>
        <button
          disabled={busy}
          title="Contacts ipinfo.io, which sees this machine's public IP. Only country, region, city and network name are kept."
          onClick={() => {
            if (
              window.confirm(
                "This contacts ipinfo.io, which will see this machine's public IP address. The IP itself is not stored, only country, region, city and network name. Continue?",
              )
            ) {
              void run(true);
            }
          }}
        >
          Also look up approximate location…
        </button>
      </div>
    </section>
  );
}

export function Results() {
  const [data, setData] = useState<ResultsPayload | null>(null);
  const [err, setErr] = useState('');
  const [batches, setBatches] = useState<{ id: string; startedAt: string; total: number }[]>([]);
  const [batch, setBatch] = useState('');
  const [dim, setDim] = useState<'category' | 'language'>('category');
  const [metric, setMetric] = useState<Metric>('human');
  const [note, setNote] = useState('');

  const load = useCallback(async () => {
    try {
      setErr('');
      setData(await api<ResultsPayload>(`/api/results${batch ? `?batch=${batch}` : ''}`));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, [batch]);

  useEffect(() => {
    api<{ id: string; startedAt: string; total: number }[]>('/api/bench')
      .then((list) => {
        setBatches(list);
        setBatch((current) => current || list[0]?.id || '');
      })
      .catch(() => {});
  }, []);
  useEffect(() => void load(), [load]);

  const ids = useMemo(() => data?.providers.map((p) => p.id) ?? [], [data]);
  const label = (id: string) => data?.providers.find((p) => p.id === id)?.label ?? id;
  const decisionLabel = (id: string) => {
    const models = data?.setup.models[id] ?? [];
    return models.length ? `${label(id)} · ${models.join(', ')}` : label(id);
  };

  const q = batch ? `?batch=${batch}` : '';
  const reportPath = (format: 'html' | 'md') =>
    `/api/report?${batch ? `batch=${batch}&` : ''}format=${format}`;
  const dl = (path: string, file: string) => () =>
    void downloadFile(path + q, file).catch((e) => setNote(String(e)));

  if (err) return <div className="card error">Could not load results: {err}</div>;
  if (!data) return <div className="card">Loading…</div>;

  const hasData = data.setup.turns > 0;
  const mixedModelProviders = Object.entries(data.setup.models)
    .filter(([, models]) => models.length > 1)
    .map(([id]) => label(id));
  const slices = dim === 'category' ? 'byCategory' : 'byLanguage';
  const keys = [
    ...new Set(ids.flatMap((id) => Object.keys(data.metrics[slices][id] ?? {}))),
  ].sort();
  const cellValue = (id: string, k: string): string => {
    const c: MetricsCell | undefined = data.metrics[slices][id]?.[k];
    const h = data.human[slices][id]?.[k];
    switch (metric) {
      case 'human':
        return h && h.ratings ? `${sc(h.overallMean)} (n=${h.ratings})` : '–';
      case 'ttfb':
        return c ? `${ms(c.ttfbMedianMs)} (n=${c.turns})` : '–';
      case 'wer':
        return c ? `${pct(c.werMedian)} (n=${c.werN})` : '–';
      case 'lang':
        return c && c.langN ? `${pct(c.langCorrectRate)} (n=${c.langN})` : '–';
      case 'cost':
        return c ? usd(c.costPerAudioMinuteUsd) : '–';
    }
  };
  const cats = [
    ...new Set(ids.flatMap((id) => Object.keys(data.human.byCategory[id] ?? {}))),
  ].sort();

  return (
    <div className="stack">
      <style>{CHART_CSS}</style>
      <section className="card page-intro">
        <div>
          <span className="eyebrow">Decision report</span>
          <h2>Choose the model that fits your priorities</h2>
          <p>
            Quality comes from Blind review; responsiveness, recognition, reliability, and cost
            come from the benchmark. Treat “No winner” as an honest result when the sample is too
            small or the difference is within normal variation.
          </p>
        </div>
        <span className={`badge ${data.setup.turns >= 10 ? 'good' : 'ok'}`}>
          {data.setup.turns >= 10 ? 'Evidence available' : 'More runs needed'}
        </span>
      </section>
      <section className="card controls row-controls">
        <div>
          <h2>Results</h2>
          <label>
            Data
            <select value={batch} onChange={(e) => setBatch(e.target.value)}>
              <option value="">All benchmark runs (can mix model versions)</option>
              {batches.map((b) => (
                <option key={b.id} value={b.id}>
                  Benchmark started {new Date(b.startedAt).toLocaleString()} ({b.total} runs)
                </option>
              ))}
            </select>
          </label>
          <button onClick={() => void load()}>Refresh</button>
          <p className="hint">
            {data.setup.turns} scored replies over {data.setup.cases} cases
            {data.setup.repeats ? `, ${data.setup.repeats} repeats` : ''}.
          </p>
          {!batch && mixedModelProviders.length > 0 && (
            <p className="warn small">
              This combined view mixes multiple models for {mixedModelProviders.join(', ')}. Pick
              one benchmark run above before making a model decision.
            </p>
          )}
        </div>
        <div>
          <h2>Export and report</h2>
          <div className="row" style={{ flexWrap: 'wrap' }}>
            <button onClick={dl('/api/export/turns.csv', 'turns.csv')}>Turns CSV</button>
            <button onClick={dl('/api/export/ratings.csv', 'ratings.csv')}>Ratings CSV</button>
            <button onClick={dl('/api/export/all.json', 'bakeoff-data.json')}>All data JSON</button>
          </div>
          <div className="row" style={{ flexWrap: 'wrap' }}>
            <button className="primary" onClick={() => void openInNewTab(reportPath('html'))}>
              Open HTML report
            </button>
            <button
              onClick={() => void downloadFile(reportPath('md') + '&download=1', 'report.md')}
            >
              Download Markdown
            </button>
          </div>
          {note && <p className="error small">{note}</p>}
        </div>
      </section>

      {!hasData && (
        <div className="card">
          No scored benchmark data yet. Generate or add test audio, run the suite on the Test suite
          tab, then come back.
          <p className="hint">
            To see what this page looks like, open the <b>synthetic</b> sample in{' '}
            <code>docs/sample-report.html</code> (made-up numbers, clearly watermarked).
          </p>
        </div>
      )}

      {hasData && (
        <>
          <section className="card">
            <h2>Recommendations</h2>
            <div className="scroll">
              <table className="cmp">
                <thead>
                  <tr>
                    <th>Question</th>
                    <th>Call</th>
                    <th>Based on</th>
                    <th>Evidence</th>
                  </tr>
                </thead>
                <tbody>
                  {data.recommendations.map((r) => (
                    <RecRow key={r.id} r={r} label={decisionLabel} />
                  ))}
                </tbody>
              </table>
            </div>
            <p className="hint">
              A winner needs 10+ observations for each of the top two and a gap bigger than noise
              (non-overlapping 95% intervals, or a minimum relative gap). Otherwise: no winner.
            </p>
          </section>

          <section className="card">
            <h2>Leaderboard</h2>
            <div className="scroll">
              <table className="cmp">
                <thead>
                  <tr>
                    <th>Provider</th>
                    <th>Type</th>
                    <th>Human score [95% CI]</th>
                    <th>TTFB median (p95)</th>
                    <th>WER</th>
                    <th>Reply language OK</th>
                    <th>Turn errors</th>
                    <th>Failed runs</th>
                    <th>Cost / audio min</th>
                    <th>Replies</th>
                  </tr>
                </thead>
                <tbody>
                  {data.providers.map((p) => {
                    const c = data.metrics.overall[p.id]!;
                    const h = data.human.overall[p.id];
                    return (
                      <tr key={p.id}>
                        <td>
                          <b>{p.label}</b>
                          <div className="hint">
                            {(data.setup.models[p.id] ?? []).join(', ') || 'model unavailable'}
                          </div>
                        </td>
                        <td className="small">
                          {KIND_LABEL[p.kind as keyof typeof KIND_LABEL] ?? p.kind}
                        </td>
                        <td>
                          {h && h.ratings
                            ? `${sc(h.overallMean)}${h.overallCi ? ` [${sc(h.overallCi[0])}–${sc(h.overallCi[1])}]` : ''} (n=${h.ratings})`
                            : '–'}
                        </td>
                        <td>
                          {ms(c.ttfbMedianMs)}
                          {c.ttfbP95Ms != null && (
                            <span className="hint"> ({ms(c.ttfbP95Ms)})</span>
                          )}
                        </td>
                        <td>{pct(c.werMedian)}</td>
                        <td>{c.langN ? pct(c.langCorrectRate) : '–'}</td>
                        <td>{pct(c.errorRate)}</td>
                        <td>
                          {c.runsFailed}/{c.runsTotal}
                        </td>
                        <td>{usd(c.costPerAudioMinuteUsd)}</td>
                        <td>
                          {c.turns}
                          {!c.enough && <span className="badge ok">small n</span>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          <section className="card">
            <h2>Time to first audio</h2>
            <div className="viz-root scroll">
              <div
                dangerouslySetInnerHTML={{
                  __html: boxPlotSvg(
                    data.providers.map((p) => ({
                      id: p.id,
                      label: p.label,
                      values: data.latency[p.id] ?? [],
                    })),
                    {
                      title:
                        'Time to first audio per provider (box: quartiles, whiskers: 5th to 95th percentile)',
                    },
                  ),
                }}
              />
            </div>
            <p className="hint">
              Box = quartiles, whiskers = 5th to 95th percentile, measured from the reference speech
              end. The table above gives the exact medians.
            </p>
          </section>

          {cats.length > 0 && (
            <section className="card">
              <h2>Human score by category</h2>
              <div className="viz-root scroll">
                <div
                  dangerouslySetInnerHTML={{
                    __html: groupedBarsSvg(
                      cats,
                      ids.map((id) => ({
                        id,
                        label: label(id),
                        values: cats.map(
                          (c) => data.human.byCategory[id]?.[c]?.overallMean ?? null,
                        ),
                      })),
                      { max: 5, title: 'Mean human score by category (1 to 5)' },
                    ),
                  }}
                />
              </div>
              <p className="hint">
                Criteria averaged: {RATING_CRITERIA.length} per reply. Hover a bar for its value;
                the matrix below has the numbers with sample sizes.
              </p>
            </section>
          )}

          <section className="card">
            <div className="colhead">
              <h2>Breakdown</h2>
              <select value={dim} onChange={(e) => setDim(e.target.value as typeof dim)}>
                <option value="category">by category</option>
                <option value="language">by language</option>
              </select>
              <select value={metric} onChange={(e) => setMetric(e.target.value as Metric)}>
                {Object.entries(METRICS).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </div>
            <div className="scroll">
              <table className="cmp">
                <thead>
                  <tr>
                    <th>{dim === 'category' ? 'Category' : 'Language'}</th>
                    {ids.map((id) => (
                      <th key={id}>{label(id)}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {keys.map((k) => (
                    <tr key={k}>
                      <td>{k}</td>
                      {ids.map((id) => (
                        <td key={id}>{cellValue(id, k)}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}

      <EnvPanel
        env={data.env}
        onProbe={async (location) => {
          await api('/api/env/probe', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ location }),
          });
          await load();
        }}
      />

      <section className="card">
        <h2>How to read these numbers</h2>
        <ul className="small">
          {data.metrics.notes.map((n, i) => (
            <li key={i}>{n}</li>
          ))}
        </ul>
      </section>
    </div>
  );
}
