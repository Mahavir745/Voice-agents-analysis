import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { INPUT_RATE, encodeWav, float32ToInt16, type TestCaseSpec } from '@bakeoff/shared';
import { ROOT } from './config';
import { Store } from './db/store';
import { listCaseInfo, loadCaseClip, saveCaseAudio, seedBuiltins, validateCase } from './testcases';

let dir: string;
let store: Store;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'bakeoff-tc-'));
  store = new Store(dir, path.join(dir, 'audio'), ':memory:');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const tone = () => {
  const f = new Float32Array(INPUT_RATE);
  for (let i = 0; i < 8000; i++) f[3200 + i] = 0.3 * Math.sin((2 * Math.PI * 300 * i) / INPUT_RATE);
  return encodeWav(float32ToInt16(f), INPUT_RATE);
};

describe('built-in test set (data/testset/cases.json)', () => {
  it('has about 35 valid cases covering all 12 categories, with unique ids', () => {
    const n = seedBuiltins(store, path.join(ROOT, 'data', 'testset', 'cases.json'));
    const cases = store.listCases().map((c) => c.spec);
    expect(n).toBe(cases.length);
    expect(n).toBeGreaterThanOrEqual(30);
    expect(new Set(cases.map((c) => c.id)).size).toBe(n);
    const cats = new Set(cases.map((c) => c.category));
    for (const c of [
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
    ]) {
      expect(cats, c).toContain(c);
    }
    // Regional covers Tamil, Marathi and Bengali; tool cases name their tool; memory cases are 3-5 turns.
    const regional = new Set(cases.filter((c) => c.category === 'regional').map((c) => c.language));
    expect([...regional].sort()).toEqual(['bn', 'mr', 'ta']);
    expect(
      cases.filter((c) => c.expectTool).every((c) => c.expectTool!.name === 'get_weather'),
    ).toBe(true);
    for (const c of cases.filter((x) => x.category === 'multi_turn')) {
      expect(c.turns.length).toBeGreaterThanOrEqual(3);
      expect(c.turns.length).toBeLessThanOrEqual(5);
    }
    expect(cases.filter((c) => c.interrupt)).toHaveLength(2);
  });

  it('is re-seedable and never overwrites custom cases', () => {
    const p = path.join(ROOT, 'data', 'testset', 'cases.json');
    seedBuiltins(store, p);
    store.upsertCase({ ...validateCase(minimal('mine')) }, 'custom');
    seedBuiltins(store, p);
    expect(
      store
        .listCases()
        .filter((c) => c.source === 'custom')
        .map((c) => c.spec.id),
    ).toEqual(['mine']);
  });
});

const minimal = (id: string): TestCaseSpec => ({
  id,
  category: 'custom',
  language: 'en',
  turns: [{ text: 'hello' }],
  expectedIntent: 'greets',
});

describe('case validation and audio', () => {
  it('rejects unusable cases with readable messages', () => {
    expect(() => validateCase({ ...minimal('Bad Id') })).toThrow(/id must be/);
    expect(() => validateCase({ ...minimal('x'), category: 'nope' })).toThrow(/category/);
    expect(() => validateCase({ ...minimal('x'), language: 'fr' })).toThrow(/language/);
    expect(() => validateCase({ ...minimal('x'), turns: [] })).toThrow(/1 to 6 turns/);
    expect(() => validateCase({ ...minimal('x'), expectedIntent: ' ' })).toThrow(/expectedIntent/);
  });

  it('stores per-turn audio and reports which turns have it', () => {
    store.upsertCase(
      {
        ...minimal('two'),
        turns: [{ text: 'a' }, { text: 'b' }],
        interrupt: { text: 'stop', afterMs: 500 },
      },
      'custom',
    );
    saveCaseAudio(store, 'two', 'turn', 2, tone());
    const info = listCaseInfo(store).find((c) => c.id === 'two')!;
    expect(info.audio).toEqual({ turns: [false, true], interrupt: false });
    saveCaseAudio(store, 'two', 'interrupt', 0, tone());
    expect(listCaseInfo(store).find((c) => c.id === 'two')!.audio.interrupt).toBe(true);
  });

  it('computes speech start/end offline and rejects path-like ids', () => {
    store.upsertCase(minimal('clipcase'), 'custom');
    saveCaseAudio(store, 'clipcase', 'turn', 1, tone());
    const clip = loadCaseClip(store, 'clipcase.t1.wav')!;
    expect(Math.abs(clip.speechStartMs! - 200)).toBeLessThanOrEqual(25);
    expect(Math.abs(clip.speechEndMs! - 700)).toBeLessThanOrEqual(25);
    expect(() => saveCaseAudio(store, '../evil', 'turn', 1, tone())).toThrow(/bad case id/);
  });

  it('delete-all keeps built-in cases but removes custom cases and test-set audio', () => {
    seedBuiltins(store, path.join(ROOT, 'data', 'testset', 'cases.json'));
    store.upsertCase(minimal('mine'), 'custom');
    saveCaseAudio(store, 'mine', 'turn', 1, tone());
    store.wipeAll();
    const ids = store.listCases().map((c) => c.spec.id);
    expect(ids).not.toContain('mine');
    expect(ids.length).toBeGreaterThanOrEqual(30);
    expect(loadCaseClip(store, 'mine.t1.wav')).toBeNull();
  });
});
