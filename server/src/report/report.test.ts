import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import os from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ROOT } from '../config';
import { Store } from '../db/store';
import { loadScored } from '../metrics/results';
import { buildResults } from './build';
import { lookupLocation, probeNetwork, readEnv, saveProbe, staticEnv } from './env';
import { ratingRows, ratingsCsv, toCsv, turnsCsv } from './export';
import { renderHtml, renderMarkdown } from './render';
import { seedSyntheticBenchmark } from './synthetic';

const CASES = path.join(ROOT, 'data', 'testset', 'cases.json');
const PROVIDERS = {
  openai: { label: 'OpenAI Realtime', kind: 'native-s2s' },
  gemini: { label: 'Gemini Live', kind: 'native-s2s' },
  sarvam: { label: 'Sarvam (cascaded)', kind: 'cascaded' },
};

describe('toCsv', () => {
  it('quotes fields, doubles quotes, keeps Indic text, and neutralises spreadsheet formulas', () => {
    const csv = toCsv(
      ['a', 'b'],
      [
        ['plain', 'has, comma'],
        ['say "hi"', 'line\nbreak'],
        ['=HYPERLINK("http://evil")', 'नमस्ते'],
        [null, true],
        ['-5', 'ok'],
      ],
    );
    expect(csv).toBe(
      'a,b\r\nplain,"has, comma"\r\n"say ""hi""","line\nbreak"\r\n\'=HYPERLINK("http://evil")'.replace(
        '\'=HYPERLINK("http://evil")',
        '"\'=HYPERLINK(""http://evil"")",नमस्ते',
      ) + '\r\n,1\r\n-5,ok\r\n',
    );
  });
});

describe('environment info', () => {
  it('takes the median of warm round trips per host and reports unreachable hosts', async () => {
    let n = 0;
    const rtt = await probeNetwork(async (host) => {
      if (host.includes('sarvam')) throw new Error('ENOTFOUND');
      return [900, 40, 60, 50][n++ % 4]!; // first (cold) sample must be ignored
    });
    expect(rtt.sarvam).toMatchObject({ host: 'api.sarvam.ai', medianMs: null, error: 'ENOTFOUND' });
    expect(rtt.openai!.medianMs).toBeLessThan(100);
    expect(Object.keys(rtt).sort()).toEqual(['gemini', 'openai', 'sarvam']);
  });

  it('keeps only coarse location (never the IP) and surfaces lookup failures', async () => {
    const loc = await lookupLocation(
      (async () =>
        new Response(
          JSON.stringify({
            ip: '203.0.113.9',
            city: 'Pune',
            region: 'Maharashtra',
            country: 'IN',
            org: 'ExampleNet',
          }),
        )) as typeof fetch,
    );
    expect(loc).toEqual({ city: 'Pune', region: 'Maharashtra', country: 'IN', org: 'ExampleNet' });
    expect(JSON.stringify(loc)).not.toContain('203.0.113');
    await expect(
      lookupLocation((async () => new Response('no', { status: 429 })) as typeof fetch),
    ).rejects.toThrow(/429/);
  });

  it('static info carries no hostname or user name; probes persist and wipe with the data', () => {
    const e = staticEnv('1.2.3');
    const wire = JSON.stringify(e);
    expect(wire).not.toContain(os.hostname());
    expect(wire).not.toContain(os.userInfo().username);
    const dir = mkdtempSync(path.join(tmpdir(), 'bakeoff-env-'));
    const store = new Store(dir, path.join(dir, 'a'), ':memory:');
    expect(readEnv(store, '1.2.3').network).toBeNull();
    saveProbe(store, {
      probedAt: '2026-01-01T00:00:00Z',
      rtt: {},
      location: { country: 'IN', region: '', city: '', org: '' },
    });
    expect(readEnv(store, '1.2.3').network!.location!.country).toBe('IN');
    store.wipeAll();
    expect(readEnv(store, '1.2.3').network).toBeNull();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('results, exports and report from synthetic data', () => {
  let dir: string;
  let store: Store;
  let batch: string;

  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'bakeoff-rep-'));
    store = new Store(dir, path.join(dir, 'audio'), ':memory:');
    batch = seedSyntheticBenchmark(store, {
      casesJson: CASES,
      repeats: 3,
      caseLimit: 14,
      ratingItems: 14,
      seed: 3,
    }).batchId;
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const payload = (synthetic = true) =>
    buildResults(store, {
      batchId: batch,
      providers: PROVIDERS,
      synthetic,
      env: { ...staticEnv('0.0.0'), network: null },
    });

  it('assembles providers, setup, latency samples and the full recommendation set', () => {
    const p = payload();
    expect(p.providers.map((x) => x.id).sort()).toEqual(['gemini', 'openai', 'sarvam']);
    expect(p.setup).toMatchObject({ repeats: 3, vad: 'server', silenceMs: 700 });
    expect(p.setup.cases).toBe(14);
    expect(p.setup.turns).toBeGreaterThan(100);
    expect(p.latency.openai!.length).toBeGreaterThan(30);
    expect(p.recommendations.map((r) => r.id)).toEqual([
      'best_hindi',
      'best_hinglish',
      'best_english',
      'best_regional',
      'best_latency',
      'best_accuracy',
      'best_value',
      'best_interruption',
      'best_reliability',
    ]);
    for (const r of p.recommendations) {
      expect(['winner', 'inconclusive', 'insufficient']).toContain(r.status);
      expect(r.winner !== null).toBe(r.status === 'winner');
      expect(r.leader !== null).toBe(r.status !== 'insufficient');
    }
    // The invented profiles make OpenAI clearly faster than Sarvam; with this much data it is a real call.
    expect(p.recommendations.find((r) => r.id === 'best_latency')).toMatchObject({
      status: 'winner',
      winner: 'openai',
    });
  });

  it('declares no winner anywhere when there is almost no data', () => {
    const dir2 = mkdtempSync(path.join(tmpdir(), 'bakeoff-rep2-'));
    const tiny = new Store(dir2, path.join(dir2, 'a'), ':memory:');
    const b = seedSyntheticBenchmark(tiny, {
      casesJson: CASES,
      repeats: 1,
      caseLimit: 2,
      raters: ['A'],
      ratingItems: 2,
      seed: 5,
    }).batchId;
    const p = buildResults(tiny, {
      batchId: b,
      providers: PROVIDERS,
      env: { ...staticEnv('0'), network: null },
    });
    for (const r of p.recommendations) {
      expect(r.winner, r.id).toBeNull();
      expect(r.status, r.id).toBe('insufficient');
    }
    rmSync(dir2, { recursive: true, force: true });
  });

  it('exports every scored turn and rating as parseable CSV with matching column counts', () => {
    const turns = loadScored(store, batch).turns;
    const lines = turnsCsv(turns).trim().split('\r\n');
    expect(lines.length).toBeGreaterThanOrEqual(turns.length + 1); // transcripts may contain line breaks
    expect(lines[0]!.split(',')).toHaveLength(25);
    const ratings = ratingRows(store, batch);
    expect(ratings.length).toBeGreaterThan(30);
    expect(ratingsCsv(ratings).split('\r\n')[0]).toContain('instruction_following');
  });

  it('renders Markdown and HTML with the synthetic watermark, every provider, and no script', () => {
    const md = renderMarkdown(payload());
    expect(md).toMatch(/^> \*\*SYNTHETIC SAMPLE/);
    for (const name of ['OpenAI Realtime', 'Gemini Live', 'Sarvam (cascaded)'])
      expect(md).toContain(name);
    expect(md).toContain('## Recommendations');
    expect(md).toContain('Cascaded pipeline');
    expect(md).toContain('Native speech-to-speech');
    expect(md).toContain('Network info was not recorded');

    const html = renderHtml(payload());
    expect(html).toContain('<svg');
    expect(html).toContain('viz-root');
    expect(html).toContain('SYNTHETIC SAMPLE');
    expect(html).not.toMatch(/<script/i);

    // Real data is not watermarked.
    expect(renderMarkdown(payload(false))).not.toContain('SYNTHETIC SAMPLE');
  });

  it('escapes provider labels and other text in the HTML report', () => {
    const p = payload();
    p.providers[0]!.label = '<img src=x onerror=alert(1)>';
    const html = renderHtml(p);
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img src=x');
  });
});
