import { useState } from 'react';
import { Live } from './pages/Live';
import { Rate } from './pages/Rate';
import { Results } from './pages/Results';
import { SideBySide } from './pages/SideBySide';
import { Suite } from './pages/Suite';
import { api } from './api';

const TABS = [
  { id: 'live', label: '1. Live check', short: 'Talk to one model', page: Live },
  { id: 'side', label: '2. Quick compare', short: 'Same audio, up to 4 models', page: SideBySide },
  { id: 'suite', label: '3. Benchmark', short: 'Repeat a fair test set', page: Suite },
  { id: 'rate', label: '4. Blind review', short: 'Judge quality without labels', page: Rate },
  { id: 'dash', label: '5. Decision report', short: 'Choose with evidence', page: Results },
] as const;

export function App() {
  const [tab, setTab] = useState<(typeof TABS)[number]['id']>('live');
  const [msg, setMsg] = useState('');
  const Page = (TABS.find((t) => t.id === tab) ?? TABS[0]).page;

  async function deleteAll() {
    if (
      !window.confirm(
        'Delete ALL sessions, turns, ratings, recorded audio, custom test cases, test-set audio and recorded network info (you can regenerate test audio with npm run generate-audio)? This cannot be undone.',
      )
    )
      return;
    try {
      await api('/api/data', { method: 'DELETE', headers: { 'x-confirm': 'delete-all' } });
      setMsg('All local data deleted.');
    } catch (e) {
      setMsg(`Delete failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return (
    <div className="app">
      <header>
        <div className="brand">
          <h1>Voice Model Lab</h1>
          <span>Find the best speech-to-speech model for your use case</span>
        </div>
        <nav>
          {TABS.map((t) => (
            <button
              key={t.id}
              className={tab === t.id ? 'tab active' : 'tab'}
              onClick={() => setTab(t.id)}
            >
              <span>{t.label}</span>
              <small>{t.short}</small>
            </button>
          ))}
        </nav>
        <button className="danger" onClick={deleteAll}>
          Delete all data
        </button>
      </header>
      {msg && <div className="notice">{msg}</div>}
      <div className="workflow-note">
        <b>Recommended:</b> compare the same clip, benchmark the finalists, rate replies blind, then
        use the report to decide. Lower latency or cost does not automatically mean better voice
        quality.
      </div>
      <main>
        <Page />
      </main>
    </div>
  );
}
