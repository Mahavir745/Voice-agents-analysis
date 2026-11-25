import type { MetricsCell, MetricsSummary } from '@bakeoff/shared';

const ms = (v: number | null) => (v == null ? '–' : `${Math.round(v)} ms`);
const pct = (v: number | null) => (v == null ? '–' : `${Math.round(v * 100)}%`);
const usd = (v: number | null) => (v == null ? '–' : `$${v < 0.01 ? v.toFixed(5) : v.toFixed(3)}`);

function Row({ name, c }: { name: string; c: MetricsCell }) {
  return (
    <tr>
      <td>{name}</td>
      <td>
        {c.turns}
        <span className="hint">
          {' '}
          ({c.groups}×{c.minRepeats}+)
        </span>
        {!c.enough && (
          <span className="badge ok" title="Under 10 turns: indicative only, no winner">
            small n
          </span>
        )}
      </td>
      <td>
        {ms(c.ttfbMedianMs)}
        {c.ttfbP95Ms != null && <span className="hint"> p95 {ms(c.ttfbP95Ms)}</span>}
      </td>
      <td>{ms(c.totalMedianMs)}</td>
      <td>
        {pct(c.werMedian)}
        <span className="hint"> / CER {pct(c.cerMedian)}</span>
      </td>
      <td title="Lenient script-insensitive WER: an upper bound on quality">
        {pct(c.werTranslitMedian)}
      </td>
      <td>{c.langN ? `${pct(c.langCorrectRate)} (n=${c.langN})` : '–'}</td>
      <td>{c.toolN ? `${pct(c.toolCorrectRate)} (n=${c.toolN})` : '–'}</td>
      <td className={c.errorRate ? 'warn' : ''}>
        {pct(c.errorRate)}
        {c.emptyRate ? <span className="hint"> empty {pct(c.emptyRate)}</span> : null}
      </td>
      <td>{c.interruptN ? `${ms(c.interruptMedianMs)} (n=${c.interruptN})` : '–'}</td>
      <td>
        {usd(c.costPerTurnUsd)}
        <span className="hint">
          {' '}
          · {usd(c.costPerAudioMinuteUsd)}/min (n={c.costN})
        </span>
      </td>
    </tr>
  );
}

const Head = ({ first }: { first: string }) => (
  <thead>
    <tr>
      <th>{first}</th>
      <th title="turns (case-turn groups x minimum repeats)">Turns</th>
      <th>TTFB median</th>
      <th>Total median</th>
      <th>WER / CER</th>
      <th>WER lenient</th>
      <th>Reply language OK</th>
      <th>Tool OK</th>
      <th>Turn errors</th>
      <th>Stop time</th>
      <th>Est. cost</th>
    </tr>
  </thead>
);

/** Per-provider metrics from the benchmark runs, with sample sizes and an honest-statistics note. */
export function MetricsTable({
  summary,
  label,
}: {
  summary: MetricsSummary;
  label: (id: string) => string;
}) {
  const providers = Object.keys(summary.overall);
  if (providers.length === 0) return <p className="hint">No scored turns yet.</p>;
  const cats = [
    ...new Set(providers.flatMap((p) => Object.keys(summary.byCategory[p] ?? {}))),
  ].sort();
  return (
    <div>
      <h3>Metrics so far</h3>
      <div className="scroll">
        <table className="cmp">
          <Head first="Provider" />
          <tbody>
            {providers.map((p) => (
              <Row key={p} name={label(p)} c={summary.overall[p]!} />
            ))}
          </tbody>
        </table>
      </div>
      <details>
        <summary>By category</summary>
        {cats.map((cat) => (
          <div key={cat} className="scroll">
            <h4>{cat}</h4>
            <table className="cmp">
              <Head first="Provider" />
              <tbody>
                {providers
                  .filter((p) => summary.byCategory[p]?.[cat])
                  .map((p) => (
                    <Row key={p} name={label(p)} c={summary.byCategory[p]![cat]!} />
                  ))}
              </tbody>
            </table>
          </div>
        ))}
      </details>
      <details>
        <summary>How to read these numbers</summary>
        <ul className="small">
          {summary.notes.map((n, i) => (
            <li key={i}>{n}</li>
          ))}
        </ul>
      </details>
    </div>
  );
}
