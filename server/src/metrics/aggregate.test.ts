import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BenchConfig, TestCaseSpec, TurnMetrics } from '@bakeoff/shared';
import { Store } from '../db/store';
import {
  cellFor,
  referenceFor,
  scoreText,
  summarize,
  toolWasCalledCorrectly,
  type ScoredTurn,
} from './aggregate';
import { benchmarkSummary } from './results';

const turn = (over: Partial<ScoredTurn> = {}): ScoredTurn => ({
  runId: 'r',
  caseId: 'c1',
  category: 'hindi_qa',
  language: 'hi',
  provider: 'openai',
  model: 'm',
  repeat: 0,
  turnIdx: 1,
  ttfbMs: 500,
  totalMs: 3000,
  replyAudioMs: 2500,
  interruptMs: null,
  interrupted: false,
  emptyResponse: false,
  error: null,
  costUsd: 0.01,
  inputSeconds: 3,
  wer: 0,
  cer: 0,
  werTranslit: 0,
  langCorrect: true,
  toolCorrect: null,
  ...over,
});

describe('cellFor', () => {
  it('takes the median over repeats first, then across cases', () => {
    const turns = [
      ...[100, 200, 900].map((v, i) => turn({ caseId: 'c1', repeat: i, ttfbMs: v })),
      ...[300, 300, 300].map((v, i) => turn({ caseId: 'c2', repeat: i, ttfbMs: v })),
    ];
    const c = cellFor(turns, []);
    expect(c.ttfbMedianMs).toBe(250); // median(200, 300), not median of all six values (300)
    expect(c.groups).toBe(2);
    expect(c.minRepeats).toBe(3);
    expect(c.turns).toBe(6);
  });

  it('reports sample sizes honestly: no p95 under 20 turns, enough only from 10 turns', () => {
    expect(
      cellFor(
        Array.from({ length: 9 }, (_, i) => turn({ repeat: i })),
        [],
      ).enough,
    ).toBe(false);
    const ten = cellFor(
      Array.from({ length: 10 }, (_, i) => turn({ repeat: i })),
      [],
    );
    expect(ten.enough).toBe(true);
    expect(ten.ttfbP95Ms).toBeNull();
    const twenty = cellFor(
      Array.from({ length: 20 }, (_, i) => turn({ repeat: i, ttfbMs: 100 + i })),
      [],
    );
    expect(twenty.ttfbP95Ms).toBeCloseTo(118.05, 1);
  });

  it('computes cost per turn and per audio minute from turns with known cost only', () => {
    const c = cellFor(
      [
        turn({ costUsd: 0.01, inputSeconds: 6, replyAudioMs: 54000 }),
        turn({ repeat: 1, costUsd: 0.02, inputSeconds: 6, replyAudioMs: 54000 }),
        turn({ repeat: 2, costUsd: null }),
      ],
      [],
    );
    expect(c.costN).toBe(2);
    expect(c.costPerTurnUsd).toBeCloseTo(0.015, 6);
    expect(c.costPerAudioMinuteUsd).toBeCloseTo(0.03 / 2, 6); // 120 s of audio = 2 min
  });

  it('counts errors, empty replies, failed runs, language and tool correctness', () => {
    const c = cellFor(
      [
        turn({ error: 'boom' }),
        turn({ repeat: 1, emptyResponse: true, langCorrect: false }),
        turn({ repeat: 2, langCorrect: null }),
        turn({ repeat: 3, toolCorrect: true }),
        turn({ repeat: 4, toolCorrect: false }),
      ],
      [
        { provider: 'openai', status: 'done', category: 'x', language: 'hi' },
        { provider: 'openai', status: 'failed', category: 'x', language: 'hi' },
        { provider: 'openai', status: 'unsupported', category: 'x', language: 'hi' },
      ],
    );
    expect(c.errorRate).toBeCloseTo(1 / 5);
    expect(c.emptyRate).toBeCloseTo(1 / 5);
    expect(c.langCorrectRate).toBeCloseTo(3 / 4); // the null (no reply text) is excluded
    expect(c.langN).toBe(4);
    expect(c.toolCorrectRate).toBe(0.5);
    expect(c.toolN).toBe(2);
    expect(c).toMatchObject({ runsTotal: 3, runsFailed: 1, runsUnsupported: 1 });
  });

  it('is all-null (not zero) when there is nothing to measure', () => {
    const c = cellFor([], []);
    expect(c.ttfbMedianMs).toBeNull();
    expect(c.werMedian).toBeNull();
    expect(c.errorRate).toBeNull();
    expect(c.costPerTurnUsd).toBeNull();
    expect(c.enough).toBe(false);
  });
});

describe('summarize', () => {
  it('splits by provider, category and language', () => {
    const s = summarize(
      [
        turn({ provider: 'openai', category: 'hindi_qa', language: 'hi' }),
        turn({ provider: 'openai', category: 'regional', language: 'ta' }),
        turn({ provider: 'gemini', category: 'hindi_qa', language: 'hi', ttfbMs: 900 }),
      ],
      [],
      'b1',
    );
    expect(Object.keys(s.overall).sort()).toEqual(['gemini', 'openai']);
    expect(Object.keys(s.byCategory.openai!).sort()).toEqual(['hindi_qa', 'regional']);
    expect(s.byLanguage.gemini!.hi!.ttfbMedianMs).toBe(900);
    expect(s.batchId).toBe('b1');
    expect(s.notes.length).toBeGreaterThan(2);
  });
});

describe('scoring helpers', () => {
  const spec: TestCaseSpec = {
    id: 'x',
    category: 'interruption',
    language: 'en',
    turns: [{ text: 'Tell me about the Taj Mahal' }],
    interrupt: { text: 'Who built it', afterMs: 1500 },
    expectedIntent: '',
    expectTool: { name: 'get_weather', args: { city: 'Mumbai' } },
  };

  it('maps turn index to the right reference, including the interrupting clip', () => {
    expect(referenceFor(spec, 1)).toBe('Tell me about the Taj Mahal');
    expect(referenceFor(spec, 2)).toBe('Who built it');
    expect(referenceFor(spec, 3)).toBeNull();
    expect(referenceFor({ ...spec, turns: [{ text: 'a', reference: 'b' }] }, 1)).toBe('b');
  });

  it('checks tool name and arguments case-insensitively', () => {
    expect(
      toolWasCalledCorrectly(spec, [{ name: 'get_weather', args: { city: ' mumbai ' } }]),
    ).toBe(true);
    expect(toolWasCalledCorrectly(spec, [{ name: 'get_weather', args: { city: 'Delhi' } }])).toBe(
      false,
    );
    expect(toolWasCalledCorrectly(spec, [])).toBe(false);
    expect(toolWasCalledCorrectly({ ...spec, expectTool: undefined }, [])).toBeNull();
  });

  it('scores a stored turn', () => {
    const s = scoreText(spec, 1, 'tell me about the taj mahal', 'The Taj Mahal is in Agra.', []);
    expect(s.wer).toBe(0);
    expect(s.langCorrect).toBe(true);
    expect(scoreText(spec, 1, '', 'The Taj Mahal is in Agra.', []).wer).toBe(1); // heard nothing
  });
});

describe('benchmarkSummary (from stored runs)', () => {
  let dir: string;
  let store: Store;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'bakeoff-met-'));
    store = new Store(dir, path.join(dir, 'audio'), ':memory:');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const metrics = (over: Partial<TurnMetrics>): TurnMetrics => ({
    turnIndex: 1,
    provider: 'openai',
    model: 'gpt-realtime-2.1',
    ttfbMs: 800,
    totalMs: 3000,
    replyAudioMs: 2000,
    interruptMs: null,
    breakdown: {},
    t0Source: 'file-reference',
    interrupted: false,
    emptyResponse: false,
    error: null,
    usage: null,
    toolCalls: [],
    costUsd: 0.006,
    transcriptIn: '',
    transcriptOut: '',
    inputAudioFile: null,
    outputAudioFile: null,
    ...over,
  });

  it('scores transcripts against the case text and aggregates per provider', () => {
    store.upsertCase(
      {
        id: 'hi1',
        category: 'hindi_qa',
        language: 'hi',
        turns: [{ text: 'भारत की राजधानी क्या है?' }],
        expectedIntent: 'capital',
      },
      'custom',
    );
    const cfg = { caseIds: ['hi1'] } as BenchConfig;
    const batch = store.createBatch(cfg, 3);
    const inFile = store.saveAudio('in', new Int16Array(32000), 16000); // exactly 2 s
    const good = store.createRun(batch, 'hi1', 'openai', 'gpt-realtime-2.1', 0);
    const bad = store.createRun(batch, 'hi1', 'openai', 'gpt-realtime-2.1', 1);
    const failed = store.createRun(batch, 'hi1', 'openai', 'gpt-realtime-2.1', 2);
    store.updateRun(failed, 'failed', 3, 'socket hang up');

    store.saveTurn(
      'sess',
      metrics({
        transcriptIn: 'भारत की राजधानी क्या है',
        transcriptOut: 'भारत की राजधानी नई दिल्ली है और यह बहुत सुंदर शहर है।',
        inputAudioFile: inFile,
      }),
      good,
    );
    store.saveTurn(
      'sess',
      metrics({
        ttfbMs: 1200,
        transcriptIn: 'भारत की राजधानी',
        transcriptOut: 'The capital of India is New Delhi.', // wrong language for a Hindi question
        inputAudioFile: inFile,
      }),
      bad,
    );

    const s = benchmarkSummary(store, batch);
    const c = s.overall.openai!;
    expect(c.turns).toBe(2);
    expect(c.runsFailed).toBe(1);
    expect(c.runsTotal).toBe(3);
    expect(c.werMedian).toBeCloseTo((0 + 0.4) / 2, 6); // repeat 1: 0, repeat 2: 2 of 5 words missing
    expect(c.langCorrectRate).toBe(0.5);
    expect(c.costPerTurnUsd).toBeCloseTo(0.006, 6);
    // 2 s in + 2 s out per turn = 4 s each: cost 0.012 over 8 s of audio
    expect(c.costPerAudioMinuteUsd).toBeCloseTo(0.012 / (8 / 60), 6);
    expect(s.byCategory.openai!.hindi_qa!.turns).toBe(2);
    expect(s.byLanguage.openai!.hi!.turns).toBe(2);
    // A different batch id yields nothing.
    expect(benchmarkSummary(store, 'nope').overall).toEqual({});
  });
});
