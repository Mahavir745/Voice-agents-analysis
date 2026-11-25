import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  INPUT_RATE,
  decodeWav,
  encodeWav,
  findSpeechEndMs,
  findSpeechStartMs,
  resampleInt16,
  type TestCaseInfo,
  type TestCaseSpec,
} from '@bakeoff/shared';
import type { Store } from './db/store';

export const CASE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,40}$/;
const CATEGORIES = new Set([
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
]);
const LANGUAGES = new Set(['en', 'hi', 'hi-en', 'ta', 'mr', 'bn']);

export const turnFile = (id: string, turn: number) => `${id}.t${turn}.wav`; // turn is 1-based
export const interruptFile = (id: string) => `${id}.int.wav`;

/** Throws a readable message if a user-supplied case is unusable. */
export function validateCase(raw: unknown): TestCaseSpec {
  const c = raw as Partial<TestCaseSpec> | null;
  if (!c || typeof c !== 'object') throw new Error('Case must be an object');
  if (!c.id || !CASE_ID_RE.test(c.id))
    throw new Error('id must be lowercase letters, digits, - or _');
  if (!c.category || !CATEGORIES.has(c.category))
    throw new Error(`Unknown category "${c.category}"`);
  if (!c.language || !LANGUAGES.has(c.language))
    throw new Error(`Unknown language "${c.language}"`);
  if (!Array.isArray(c.turns) || c.turns.length < 1 || c.turns.length > 6) {
    throw new Error('A case needs 1 to 6 turns');
  }
  if (c.turns.some((t) => typeof t?.text !== 'string')) throw new Error('Each turn needs text');
  if (typeof c.expectedIntent !== 'string' || !c.expectedIntent.trim()) {
    throw new Error('expectedIntent is required');
  }
  return {
    id: c.id,
    category: c.category,
    language: c.language,
    turns: c.turns.map((t) => ({
      text: t.text,
      ...(t.reference ? { reference: t.reference } : {}),
    })),
    expectedIntent: c.expectedIntent,
    ...(c.notes ? { notes: c.notes } : {}),
    ...(c.expectedReplyLanguage ? { expectedReplyLanguage: c.expectedReplyLanguage } : {}),
    ...(c.expectTool ? { expectTool: c.expectTool } : {}),
    ...(c.interrupt ? { interrupt: c.interrupt } : {}),
    ...(c.tts ? { tts: c.tts } : {}),
    ...(c.degrade ? { degrade: c.degrade } : {}),
  };
}

/** Loads data/testset/cases.json into the database (built-in rows are refreshed on every start). */
export function seedBuiltins(store: Store, jsonPath: string): number {
  if (!existsSync(jsonPath)) return 0;
  const doc = JSON.parse(readFileSync(jsonPath, 'utf8')) as { cases: unknown[] };
  let n = 0;
  for (const raw of doc.cases) {
    store.upsertCase(validateCase(raw), 'builtin');
    n++;
  }
  return n;
}

export function listCaseInfo(store: Store): TestCaseInfo[] {
  const files = new Set(safeReaddir(store.testsetDir));
  return store.listCases().map(({ spec, source }) => ({
    ...spec,
    source,
    audio: {
      turns: spec.turns.map((_, i) => files.has(turnFile(spec.id, i + 1))),
      interrupt: spec.interrupt ? files.has(interruptFile(spec.id)) : null,
    },
  }));
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

export interface CaseClip {
  samples: Int16Array;
  speechStartMs: number | null;
  speechEndMs: number | null;
  durationMs: number;
}

export function loadCaseClip(store: Store, file: string): CaseClip | null {
  const p = path.join(store.testsetDir, file);
  if (!existsSync(p)) return null;
  try {
    const { sampleRate, samples } = decodeWav(readFileSync(p));
    const s16 =
      sampleRate === INPUT_RATE ? samples : resampleInt16(samples, sampleRate, INPUT_RATE);
    return {
      samples: s16,
      speechStartMs: findSpeechStartMs(s16, INPUT_RATE),
      speechEndMs: findSpeechEndMs(s16, INPUT_RATE),
      durationMs: Math.round((s16.length / INPUT_RATE) * 1000),
    };
  } catch {
    return null;
  }
}

/** Stores an uploaded/recorded clip for a case as 16 kHz mono WAV. */
export function saveCaseAudio(
  store: Store,
  id: string,
  kind: 'turn' | 'interrupt',
  turn: number,
  wav: Uint8Array,
): string {
  if (!CASE_ID_RE.test(id)) throw new Error('bad case id');
  const { sampleRate, samples } = decodeWav(wav);
  if (samples.length === 0) throw new Error('Clip is empty');
  if (samples.length / sampleRate > 60) throw new Error('Clip is longer than 60 s');
  const s16 = sampleRate === INPUT_RATE ? samples : resampleInt16(samples, sampleRate, INPUT_RATE);
  const file = kind === 'interrupt' ? interruptFile(id) : turnFile(id, turn);
  writeFileSync(path.join(store.testsetDir, file), encodeWav(s16, INPUT_RATE));
  return file;
}
