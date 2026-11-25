import { useEffect, useState } from 'react';
import {
  RATING_CRITERIA,
  RATING_LABELS,
  type RatingCriterion,
  type RatingItem,
  type RatingProgress,
  type RatingReveal,
  type RatingSubmit,
} from '@bakeoff/shared';
import { api } from '../api';
import { providerInfo, useAppConfig } from '../appConfig';
import { AudioButton } from '../components/AudioButton';

type Scores = Record<string, Partial<Record<RatingCriterion, number>>>;

const storedName = () => {
  try {
    return localStorage.getItem('rater') ?? '';
  } catch {
    return '';
  }
};

function Scale({ value, onChange }: { value: number | undefined; onChange: (n: number) => void }) {
  return (
    <span className="scale">
      {[1, 2, 3, 4, 5].map((n) => (
        <button
          key={n}
          type="button"
          className={value === n ? 'on' : ''}
          aria-pressed={value === n}
          onClick={() => onChange(n)}
        >
          {n}
        </button>
      ))}
    </span>
  );
}

export function Rate() {
  const { cfg, error } = useAppConfig();
  const [rater, setRater] = useState(storedName);
  const [batches, setBatches] = useState<{ id: string; startedAt: string; total: number }[]>([]);
  const [batch, setBatch] = useState('');
  const [started, setStarted] = useState(false);
  const [item, setItem] = useState<RatingItem | null>(null);
  const [progress, setProgress] = useState<RatingProgress | null>(null);
  const [scores, setScores] = useState<Scores>({});
  const [wrongLang, setWrongLang] = useState<Record<string, boolean>>({});
  const [best, setBest] = useState('');
  const [note, setNote] = useState('');
  const [reveal, setReveal] = useState<RatingReveal[] | null>(null);
  const [given, setGiven] = useState<Scores>({});
  const [msg, setMsg] = useState('');

  useEffect(() => {
    api<{ id: string; startedAt: string; total: number }[]>('/api/bench')
      .then(setBatches)
      .catch(() => {});
  }, []);

  async function load() {
    setMsg('');
    setReveal(null);
    setScores({});
    setWrongLang({});
    setBest('');
    setNote('');
    try {
      const q = new URLSearchParams({ rater: rater.trim() });
      if (batch) q.set('batch', batch);
      const res = await api<{ item: RatingItem | null; progress: RatingProgress }>(
        `/api/rating/next?${q}`,
      );
      setItem(res.item);
      setProgress(res.progress);
      setStarted(true);
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    }
  }

  function begin() {
    try {
      localStorage.setItem('rater', rater.trim());
    } catch {
      /* private mode: fine */
    }
    void load();
  }

  const complete =
    !!item &&
    !!best &&
    item.options.every((o) => RATING_CRITERIA.every((c) => scores[o.token]?.[c] != null));

  async function submit() {
    if (!item) return;
    const body: RatingSubmit = {
      rater: rater.trim(),
      itemKey: item.key,
      bestToken: best,
      note,
      scores: Object.fromEntries(
        item.options.map((o) => [
          o.token,
          {
            ...(scores[o.token] as Record<RatingCriterion, number>),
            wrongLanguage: !!wrongLang[o.token],
          },
        ]),
      ),
    };
    try {
      const res = await api<{ reveal: RatingReveal[]; progress: RatingProgress }>(
        '/api/rating/submit',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        },
      );
      setGiven(scores);
      setReveal(res.reveal);
      setProgress(res.progress);
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    }
  }

  if (error) return <div className="card error">Cannot reach the server: {error}</div>;
  if (!cfg) return <div className="card">Loading…</div>;

  return (
    <div className="stack">
      <section className="card page-intro">
        <div>
          <span className="eyebrow">Unbiased quality review</span>
          <h2>Judge the voice—not the brand</h2>
          <p>
            Replies are shuffled and model names stay hidden until you submit. Score what matters
            to listeners: naturalness, pronunciation, correctness, instruction following, and
            emotional fit.
          </p>
        </div>
        <span className="badge good">Provider hidden until submit</span>
      </section>
      <section className="card controls row-controls">
        <div>
          <h2>Blind listening test</h2>
          <p className="hint">
            You will hear anonymous replies (Option 1, 2, 3 in a random order, different for every
            rater). Providers are shown only after you submit. Judge the voice and the answer, and
            ignore any name the voice may say.
          </p>
        </div>
        <div>
          <label>
            Your name (no login; used only to keep raters apart)
            <input
              value={rater}
              maxLength={40}
              onChange={(e) => setRater(e.target.value)}
              placeholder="e.g. Asha"
            />
          </label>
          <label>
            Replies from
            <select value={batch} onChange={(e) => setBatch(e.target.value)}>
              <option value="">All benchmark and side-by-side data</option>
              {batches.map((b) => (
                <option key={b.id} value={b.id}>
                  Benchmark started {new Date(b.startedAt).toLocaleString()} ({b.total} runs)
                </option>
              ))}
            </select>
          </label>
          <button className="primary" disabled={!rater.trim()} onClick={begin}>
            {started ? 'Restart' : 'Start rating'}
          </button>
          {msg && <p className="error">{msg}</p>}
        </div>
        {progress && (
          <div>
            <p className="status">
              {rater.trim()}: {progress.rated} of {progress.total} items rated
            </p>
            <div className="bar big">
              <div style={{ width: `${(progress.rated / Math.max(1, progress.total)) * 100}%` }} />
            </div>
          </div>
        )}
      </section>

      {started && !item && (
        <div className="card">
          {progress && progress.total > 0
            ? 'You have rated everything available. Thank you!'
            : 'Nothing to rate yet: run the benchmark or a side-by-side comparison with at least two providers first.'}
        </div>
      )}

      {item && (
        <section className="card">
          <div className="colhead">
            <h2>Rate these replies</h2>
            {item.category && <span className="badge muted">{item.category}</span>}
            {item.language && <span className="badge muted">{item.language}</span>}
          </div>
          <div className="prompt-box">
            <div className="slot">
              <b>The user said:</b>
              <span>{item.question ?? '(listen to the clip)'}</span>
              {item.inputUrl && <AudioButton src={item.inputUrl} label="Play question" />}
            </div>
            {item.expectedIntent && (
              <p className="hint">
                <b>What a good answer does:</b> {item.expectedIntent}
                {item.notes ? ` (${item.notes})` : ''}
              </p>
            )}
          </div>

          <div className="cols">
            {item.options.map((o) => {
              const shown = reveal?.find((r) => r.token === o.token);
              return (
                <div key={o.token} className={`card inner opt ${best === o.token ? 'best' : ''}`}>
                  <div className="colhead">
                    <h2>{o.label}</h2>
                    <AudioButton src={o.audioUrl} label="Play reply" />
                  </div>
                  {shown && (
                    <p className="reveal">
                      <b>{providerInfo(cfg, shown.provider)?.label ?? shown.provider}</b> ·{' '}
                      {shown.model}
                      <br />
                      <span className="hint">
                        TTFB {shown.ttfbMs == null ? '–' : `${Math.round(shown.ttfbMs)} ms`} · total{' '}
                        {shown.totalMs == null ? '–' : `${Math.round(shown.totalMs)} ms`}
                        {shown.costUsd != null && ` · ~$${shown.costUsd.toFixed(4)}`}
                      </span>
                    </p>
                  )}
                  {o.transcript && (
                    <details>
                      <summary>Show reply text</summary>
                      <p className="small">{o.transcript}</p>
                    </details>
                  )}
                  {RATING_CRITERIA.map((c) => (
                    <div key={c} className="crit">
                      <span>{RATING_LABELS[c]}</span>
                      {reveal ? (
                        <b>{given[o.token]?.[c]}</b>
                      ) : (
                        <Scale
                          value={scores[o.token]?.[c]}
                          onChange={(n) =>
                            setScores((prev) => ({
                              ...prev,
                              [o.token]: { ...prev[o.token], [c]: n },
                            }))
                          }
                        />
                      )}
                    </div>
                  ))}
                  {!reveal && (
                    <label className="inline small">
                      <input
                        type="checkbox"
                        checked={!!wrongLang[o.token]}
                        onChange={(e) =>
                          setWrongLang((prev) => ({ ...prev, [o.token]: e.target.checked }))
                        }
                      />
                      The reply is in the wrong language
                    </label>
                  )}
                  <label className="inline">
                    <input
                      type="radio"
                      name="best"
                      checked={best === o.token}
                      disabled={!!reveal}
                      onChange={() => setBest(o.token)}
                    />
                    Best of these
                  </label>
                </div>
              );
            })}
          </div>

          {!reveal ? (
            <>
              <label>
                Note (optional)
                <textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
              </label>
              <button className="primary" disabled={!complete} onClick={() => void submit()}>
                Submit and reveal providers
              </button>
              {!complete && (
                <span className="hint">
                  {' '}
                  Score all five questions for every option and pick the best one.
                </span>
              )}
            </>
          ) : (
            <div className="row">
              <span className="badge good">Saved</span>
              <button className="primary" onClick={() => void load()}>
                Next item
              </button>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
