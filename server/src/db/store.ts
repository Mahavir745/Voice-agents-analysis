import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  encodeWav,
  type BenchConfig,
  type RunStatus,
  type SessionConfig,
  type TestCaseSpec,
  type TurnMetrics,
} from '@bakeoff/shared';

const SCHEMA = readFileSync(path.join(import.meta.dirname, 'schema.sql'), 'utf8');

export class Store {
  readonly db: DatabaseSync;
  /** Test-case audio (generated, uploaded or recorded): `<caseId>.t<N>.wav`, `<caseId>.int.wav`. */
  readonly testsetDir: string;

  constructor(
    private readonly dataDir: string,
    readonly audioDir: string,
    dbFile = 'bakeoff.db',
  ) {
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(audioDir, { recursive: true });
    this.testsetDir = path.join(dataDir, 'generated', 'testset');
    mkdirSync(this.testsetDir, { recursive: true });
    this.db = new DatabaseSync(dbFile === ':memory:' ? dbFile : path.join(dataDir, dbFile));
    this.db.exec(SCHEMA);
    this.migrate();
  }

  /** Additive migrations for databases created by earlier milestones. */
  private migrate(): void {
    const add = (table: string, col: string, def: string) => {
      const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
      if (!cols.some((c) => c.name === col))
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
    };
    add('sessions', 'group_id', 'TEXT');
    add('turns', 'tool_calls_json', 'TEXT');
    add('runs', 'batch_id', 'TEXT');
    add('runs', 'model', 'TEXT');
    add('runs', 'error', 'TEXT');
    add('runs', 'attempts', 'INTEGER NOT NULL DEFAULT 0');
    add('ratings', 'item_key', 'TEXT');
    add('ratings', 'language_ok', 'INTEGER');
    add('test_cases', 'spec_json', 'TEXT');
    add('test_cases', 'source', "TEXT NOT NULL DEFAULT 'custom'");
  }

  /** `groupId` ties together the sessions of one side-by-side run (same input for every provider). */
  createSession(cfg: SessionConfig, groupId: string | null = null): string {
    const id = randomUUID();
    this.db
      .prepare(
        'INSERT INTO sessions (id, created_at, provider, model, config_json, group_id) VALUES (?,?,?,?,?,?)',
      )
      .run(id, new Date().toISOString(), cfg.provider, cfg.model, JSON.stringify(cfg), groupId);
    return id;
  }

  /** Writes a WAV under data/audio and returns its file name (relative to the audio dir). */
  saveAudio(prefix: string, samples: Int16Array, rate: number): string {
    const name = `${prefix}-${randomUUID().slice(0, 8)}.wav`;
    writeFileSync(path.join(this.audioDir, name), encodeWav(samples, rate));
    return name;
  }

  saveTurn(sessionId: string, m: TurnMetrics, runId: string | null = null): string {
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO turns (id, created_at, session_id, turn_idx, provider, model, ttfb_ms, total_ms,
          reply_audio_ms, interrupt_ms, breakdown_json, t0_source, transcript_in, transcript_out,
          input_audio_path, output_audio_path, error, empty_response, interrupted, usage_json, cost_usd,
          run_id, tool_calls_json)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        new Date().toISOString(),
        sessionId,
        m.turnIndex,
        m.provider,
        m.model,
        m.ttfbMs,
        m.totalMs,
        m.replyAudioMs,
        m.interruptMs,
        JSON.stringify(m.breakdown),
        m.t0Source,
        m.transcriptIn,
        m.transcriptOut,
        m.inputAudioFile,
        m.outputAudioFile,
        m.error,
        m.emptyResponse ? 1 : 0,
        m.interrupted ? 1 : 0,
        m.usage ? JSON.stringify(m.usage) : null,
        m.costUsd,
        runId,
        m.toolCalls.length ? JSON.stringify(m.toolCalls) : null,
      );
    return id;
  }

  recentTurns(limit = 50): Record<string, unknown>[] {
    return this.db
      .prepare('SELECT * FROM turns ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Record<string, unknown>[];
  }

  getSetting(key: string): string | null {
    const r = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
      { value: string | null } | undefined;
    return r?.value ?? null;
  }

  setSetting(key: string, value: string): void {
    this.db
      .prepare(
        'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(key, value);
  }

  // ---- test cases ------------------------------------------------------------------------

  /** Built-in cases are re-seeded from data/testset/cases.json; custom ones are the user's. */
  upsertCase(spec: TestCaseSpec, source: 'builtin' | 'custom'): void {
    this.db
      .prepare(
        `INSERT INTO test_cases (id, category, language, prompt_text, expected_intent, reference_notes, spec_json, source)
         VALUES (?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET category=excluded.category, language=excluded.language,
           prompt_text=excluded.prompt_text, expected_intent=excluded.expected_intent,
           reference_notes=excluded.reference_notes, spec_json=excluded.spec_json, source=excluded.source`,
      )
      .run(
        spec.id,
        spec.category,
        spec.language,
        spec.turns.map((t) => t.text).join(' / '),
        spec.expectedIntent,
        spec.notes ?? null,
        JSON.stringify(spec),
        source,
      );
  }

  listCases(): { spec: TestCaseSpec; source: 'builtin' | 'custom' }[] {
    const rows = this.db
      .prepare(
        'SELECT spec_json, source FROM test_cases WHERE spec_json IS NOT NULL ORDER BY category, id',
      )
      .all() as { spec_json: string; source: 'builtin' | 'custom' }[];
    return rows.map((r) => ({ spec: JSON.parse(r.spec_json) as TestCaseSpec, source: r.source }));
  }

  getCase(id: string): TestCaseSpec | null {
    const r = this.db.prepare('SELECT spec_json FROM test_cases WHERE id = ?').get(id) as
      { spec_json: string | null } | undefined;
    return r?.spec_json ? (JSON.parse(r.spec_json) as TestCaseSpec) : null;
  }

  deleteCase(id: string): void {
    this.db.prepare("DELETE FROM test_cases WHERE id = ? AND source = 'custom'").run(id);
  }

  // ---- benchmark batches and runs --------------------------------------------------------

  createBatch(cfg: BenchConfig, total: number): string {
    const id = randomUUID();
    this.db
      .prepare(
        'INSERT INTO batches (id, created_at, status, config_json, total) VALUES (?,?,?,?,?)',
      )
      .run(id, new Date().toISOString(), 'running', JSON.stringify(cfg), total);
    return id;
  }

  setBatchStatus(id: string, status: 'running' | 'done' | 'cancelled'): void {
    this.db.prepare('UPDATE batches SET status = ? WHERE id = ?').run(status, id);
  }

  createRun(
    batchId: string,
    caseId: string,
    provider: string,
    model: string,
    repeat: number,
  ): string {
    const id = randomUUID();
    this.db
      .prepare(
        'INSERT INTO runs (id, created_at, case_id, provider, repeat_idx, status, batch_id, model) VALUES (?,?,?,?,?,?,?,?)',
      )
      .run(id, new Date().toISOString(), caseId, provider, repeat, 'pending', batchId, model);
    return id;
  }

  /** A retry starts from scratch: drop turns saved by the failed attempt. */
  deleteRunTurns(runId: string): void {
    this.db.prepare('DELETE FROM turns WHERE run_id = ?').run(runId);
  }

  updateRun(id: string, status: RunStatus, attempts: number, error: string | null): void {
    this.db
      .prepare('UPDATE runs SET status = ?, attempts = ?, error = ? WHERE id = ?')
      .run(status, attempts, error, id);
  }

  /** "Delete all data": every row, every recording, and all test-set audio. Built-in cases survive. */
  wipeAll(): void {
    for (const t of [
      'rating_options',
      'ratings',
      'turns',
      'runs',
      'batches',
      'sessions',
      'settings',
    ]) {
      this.db.exec(`DELETE FROM ${t}`);
    }
    this.db.exec("DELETE FROM test_cases WHERE source != 'builtin'");
    for (const dir of [this.audioDir, this.testsetDir]) {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
    }
  }
}
