import { readFileSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import Fastify, { type FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import { WebSocketServer } from 'ws';
import {
  APP_PASSWORD,
  AUDIO_DIR,
  CONFIG_DIR,
  DATA_DIR,
  HOST,
  PORT,
  isLocalHost,
  keyStatus,
  ROOT,
} from './config';
import { Store } from './db/store';
import { BenchRunner } from './bench/runner';
import { handleCompare } from './compare';
import { listClips, saveClip } from './clips';
import { handleSession } from './hub';
import { benchmarkSummary, loadScored } from './metrics/results';
import { buildResults } from './report/build';
import { lookupLocation, probeNetwork, readEnv, saveProbe } from './report/env';
import { ratingRows, ratingsCsv, turnsCsv } from './report/export';
import { renderHtml, renderMarkdown } from './report/render';
import { humanSummary, nextItem, resolveAudio, submitRating } from './rating';
import { implementedProviders } from './providers/registry';
import { CASE_ID_RE, listCaseInfo, saveCaseAudio, seedBuiltins, validateCase } from './testcases';
import type { BenchConfig, RatingSubmit } from '@bakeoff/shared';
import { safeError } from './util/redact';

if (!isLocalHost(HOST) && !APP_PASSWORD) {
  console.error(
    `Refusing to bind to ${HOST} without APP_PASSWORD set. Use HOST=127.0.0.1 or set APP_PASSWORD in .env.`,
  );
  process.exit(1);
}

const APP_VERSION = (
  JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { version: string }
).version;
const store = new Store(DATA_DIR, AUDIO_DIR);
const seeded = seedBuiltins(store, path.join(DATA_DIR, 'testset', 'cases.json'));
const runner = new BenchRunner(store);
const app = Fastify({ logger: { level: 'info' } });

function passwordOk(candidate: string | undefined): boolean {
  if (!APP_PASSWORD) return true;
  if (!candidate) return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(APP_PASSWORD);
  return a.length === b.length && timingSafeEqual(a, b);
}

const readJson = (file: string) => JSON.parse(readFileSync(path.join(CONFIG_DIR, file), 'utf8'));

app.addHook('onRequest', async (req, reply) => {
  // /api/health stays public so the host's health check can reach it without the password.
  if (
    req.url.startsWith('/api/') &&
    req.url !== '/api/health' &&
    !passwordOk(req.headers['x-app-password'] as string | undefined)
  ) {
    return reply.code(401).send({ error: 'unauthorized' });
  }
});

app.get('/api/health', async () => ({ ok: true }));

app.get('/api/config', async () => ({
  providers: readJson('providers.json'),
  prompts: readJson('prompts.json'),
  keys: keyStatus(), // booleans only, never values
  implemented: implementedProviders(),
}));

app.get('/api/turns', async () => store.recentTurns());

app.get('/api/audio/:file', async (req: FastifyRequest<{ Params: { file: string } }>, reply) => {
  const name = path.basename(req.params.file);
  if (!/^[\w.-]+\.wav$/.test(name)) return reply.code(400).send({ error: 'bad name' });
  try {
    const data = readFileSync(path.join(AUDIO_DIR, name));
    return reply.header('content-type', 'audio/wav').send(data);
  } catch {
    return reply.code(404).send({ error: 'not found' });
  }
});

// Clip upload: the browser sends a 16-bit PCM WAV body (it decodes/resamples mp3 etc. itself).
app.addContentTypeParser(
  ['audio/wav', 'audio/x-wav', 'application/octet-stream'],
  { parseAs: 'buffer', bodyLimit: 20 * 1024 * 1024 },
  (_req, body, done) => done(null, body),
);

app.get('/api/clips', async () => listClips(AUDIO_DIR));

app.post('/api/clips', async (req: FastifyRequest<{ Querystring: { name?: string } }>, reply) => {
  try {
    return saveClip(AUDIO_DIR, req.query.name ?? 'clip', req.body as Buffer);
  } catch (e) {
    return reply.code(400).send({ error: safeError(e) });
  }
});

// ---- test cases --------------------------------------------------------------------------

app.get('/api/testcases', async () => listCaseInfo(store));

app.post('/api/testcases', async (req, reply) => {
  try {
    const spec = validateCase(req.body);
    const existing = store.listCases().find((c) => c.spec.id === spec.id);
    if (existing?.source === 'builtin') {
      return reply.code(400).send({ error: 'That id belongs to a built-in case; pick another id' });
    }
    store.upsertCase(spec, 'custom');
    return spec;
  } catch (e) {
    return reply.code(400).send({ error: safeError(e) });
  }
});

app.delete('/api/testcases/:id', async (req: FastifyRequest<{ Params: { id: string } }>, reply) => {
  const id = req.params.id;
  if (!CASE_ID_RE.test(id)) return reply.code(400).send({ error: 'bad id' });
  store.deleteCase(id);
  return { ok: true };
});

// Case audio (recorded or uploaded in the browser as 16 kHz WAV). kind=turn&turn=1 | kind=interrupt
app.post(
  '/api/testcases/:id/audio',
  async (
    req: FastifyRequest<{ Params: { id: string }; Querystring: { kind?: string; turn?: string } }>,
    reply,
  ) => {
    try {
      if (!store.getCase(req.params.id)) return reply.code(404).send({ error: 'unknown case' });
      const kind = req.query.kind === 'interrupt' ? 'interrupt' : 'turn';
      const file = saveCaseAudio(
        store,
        req.params.id,
        kind,
        Number(req.query.turn) || 1,
        req.body as Buffer,
      );
      return { file };
    } catch (e) {
      return reply.code(400).send({ error: safeError(e) });
    }
  },
);

app.get(
  '/api/testaudio/:file',
  async (req: FastifyRequest<{ Params: { file: string } }>, reply) => {
    const name = path.basename(req.params.file);
    if (!/^[\w-]+\.(t\d+|int)\.wav$/.test(name)) return reply.code(400).send({ error: 'bad name' });
    try {
      return reply
        .header('content-type', 'audio/wav')
        .send(readFileSync(path.join(store.testsetDir, name)));
    } catch {
      return reply.code(404).send({ error: 'not found' });
    }
  },
);

// ---- benchmark ---------------------------------------------------------------------------

app.post('/api/bench/start', async (req, reply) => {
  try {
    return runner.start(req.body as BenchConfig);
  } catch (e) {
    return reply.code(400).send({ error: safeError(e) });
  }
});

app.get('/api/bench/:id', async (req: FastifyRequest<{ Params: { id: string } }>, reply) => {
  const progress = runner.progress(req.params.id);
  if (!progress) return reply.code(404).send({ error: 'unknown batch' });
  return { progress, runs: runner.runs(req.params.id) };
});

app.post(
  '/api/bench/:id/cancel',
  async (req: FastifyRequest<{ Params: { id: string } }>, reply) => {
    if (!runner.cancel(req.params.id)) return reply.code(404).send({ error: 'unknown batch' });
    return { ok: true };
  },
);

// Scored results of the benchmark runs (all, or one batch): WER/CER, language, cost, latency medians.
app.get('/api/metrics', async (req: FastifyRequest<{ Querystring: { batch?: string } }>) =>
  benchmarkSummary(store, req.query.batch ?? null),
);

// ---- blind rating ------------------------------------------------------------------------
// Nothing returned by next/audio identifies a provider. Only `submit` reveals them, after the
// rating is stored; `summary` is for the results view and does identify providers.

app.get(
  '/api/rating/next',
  async (req: FastifyRequest<{ Querystring: { rater?: string; batch?: string } }>, reply) => {
    try {
      return nextItem(store, req.query.rater ?? '', req.query.batch || null);
    } catch (e) {
      return reply.code(400).send({ error: safeError(e) });
    }
  },
);

app.post('/api/rating/submit', async (req, reply) => {
  try {
    return submitRating(store, req.body as RatingSubmit);
  } catch (e) {
    return reply.code(400).send({ error: safeError(e) });
  }
});

app.get(
  '/api/rating/audio/:token',
  async (req: FastifyRequest<{ Params: { token: string } }>, reply) => {
    const file = resolveAudio(store, req.params.token);
    if (!file) return reply.code(404).send({ error: 'not found' });
    try {
      return reply.header('content-type', 'audio/wav').send(readFileSync(file));
    } catch {
      return reply.code(404).send({ error: 'not found' });
    }
  },
);

app.get('/api/rating/summary', async (req: FastifyRequest<{ Querystring: { batch?: string } }>) =>
  humanSummary(store, req.query.batch || null),
);

app.get('/api/bench', async () => runner.list());

// ---- results dashboard, exports and report ------------------------------------------------

const results = (batch?: string) =>
  buildResults(store, {
    batchId: batch || null,
    providers: readJson('providers.json'),
    env: readEnv(store, APP_VERSION),
  });
const attach = (name: string) => `attachment; filename="${name}"`;

app.get('/api/results', async (req: FastifyRequest<{ Querystring: { batch?: string } }>) =>
  results(req.query.batch),
);

app.get(
  '/api/export/turns.csv',
  async (req: FastifyRequest<{ Querystring: { batch?: string } }>, reply) =>
    reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', attach('turns.csv'))
      .send('﻿' + turnsCsv(loadScored(store, req.query.batch || null).turns)),
);

app.get(
  '/api/export/ratings.csv',
  async (req: FastifyRequest<{ Querystring: { batch?: string } }>, reply) =>
    reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', attach('ratings.csv'))
      .send('﻿' + ratingsCsv(ratingRows(store, req.query.batch || null))),
);

app.get(
  '/api/export/all.json',
  async (req: FastifyRequest<{ Querystring: { batch?: string } }>, reply) => {
    const batch = req.query.batch || null;
    return reply.header('content-disposition', attach('bakeoff-data.json')).send({
      results: results(batch ?? undefined),
      turns: loadScored(store, batch).turns,
      ratings: ratingRows(store, batch),
    });
  },
);

app.get(
  '/api/report',
  async (
    req: FastifyRequest<{ Querystring: { batch?: string; format?: string; download?: string } }>,
    reply,
  ) => {
    const payload = results(req.query.batch);
    const html = req.query.format === 'html';
    const body = html ? renderHtml(payload) : renderMarkdown(payload);
    reply.header(
      'content-type',
      html ? 'text/html; charset=utf-8' : 'text/markdown; charset=utf-8',
    );
    if (req.query.download)
      reply.header('content-disposition', attach(html ? 'report.html' : 'report.md'));
    return reply.send(body);
  },
);

app.get('/api/env', async () => readEnv(store, APP_VERSION));

// Opt-in measurements. `location: true` contacts ipinfo.io (which sees this machine's IP).
app.post(
  '/api/env/probe',
  async (req: FastifyRequest<{ Body: { location?: boolean } | undefined }>, reply) => {
    try {
      const rtt = await probeNetwork();
      const location = req.body?.location ? await lookupLocation() : null;
      saveProbe(store, { probedAt: new Date().toISOString(), rtt, location });
      return readEnv(store, APP_VERSION);
    } catch (e) {
      return reply.code(502).send({ error: safeError(e) });
    }
  },
);

app.delete('/api/data', async (req, reply) => {
  if (req.headers['x-confirm'] !== 'delete-all') {
    return reply.code(400).send({ error: 'missing x-confirm: delete-all' });
  }
  store.wipeAll();
  return { ok: true };
});

// In production the API and built React application share one Render service/domain.
if (process.env.NODE_ENV === 'production') {
  const webRoot = path.join(ROOT, 'web', 'dist');
  await app.register(fastifyStatic, { root: webRoot });
  app.setNotFoundHandler((req, reply) => {
    if (req.raw.method === 'GET' && !req.url.startsWith('/api/')) {
      return reply.type('text/html').sendFile('index.html');
    }
    return reply.code(404).send({ error: 'not found' });
  });
}

const wss = new WebSocketServer({ noServer: true });
app.server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const handler =
    url.pathname === '/ws/session'
      ? handleSession
      : url.pathname === '/ws/compare'
        ? handleCompare
        : null;
  if (!handler) return socket.destroy();
  if (!passwordOk(url.searchParams.get('pw') ?? undefined)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (ws) => handler(ws, store));
});

if (seeded) app.log.info(`Seeded ${seeded} built-in test cases`);
app.listen({ host: HOST, port: PORT }).catch((e) => {
  console.error(safeError(e));
  process.exit(1);
});
