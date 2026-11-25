/**
 * Builds docs/sample-report.md and docs/sample-report.html from SYNTHETIC data (no network, no keys).
 * Every number is invented by server/src/report/synthetic.ts to show the report format; the report
 * is watermarked accordingly. Run: npm run sample-report
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../server/src/db/store';
import { buildResults } from '../server/src/report/build';
import { staticEnv } from '../server/src/report/env';
import { renderHtml, renderMarkdown } from '../server/src/report/render';
import { seedSyntheticBenchmark } from '../server/src/report/synthetic';

const ROOT = path.resolve(import.meta.dirname, '..');
const dir = mkdtempSync(path.join(tmpdir(), 'bakeoff-sample-'));
let store: Store | null = null;
try {
  store = new Store(dir, path.join(dir, 'audio'), 'sample.db');
  const { batchId } = seedSyntheticBenchmark(store, {
    casesJson: path.join(ROOT, 'data', 'testset', 'cases.json'),
    repeats: 3,
    seed: 7,
    raters: ['Asha', 'Ravi', 'Meera'],
    ratingItems: 30,
  });
  const providers = JSON.parse(
    readFileSync(path.join(ROOT, 'config', 'providers.json'), 'utf8'),
  ) as Record<string, { label: string; kind: string }>;
  const version = (
    JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { version: string }
  ).version;
  const payload = buildResults(store, {
    batchId,
    providers,
    synthetic: true,
    env: { ...staticEnv(version), network: null },
  });
  writeFileSync(path.join(ROOT, 'docs', 'sample-report.md'), renderMarkdown(payload));
  writeFileSync(path.join(ROOT, 'docs', 'sample-report.html'), renderHtml(payload));
  console.log(
    `Wrote docs/sample-report.md and docs/sample-report.html (${payload.setup.turns} synthetic replies).`,
  );
} finally {
  store?.db.close(); // Windows cannot delete an open database file
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
