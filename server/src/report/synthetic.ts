import type {
  BenchConfig,
  ProviderId,
  RatingScores,
  TestCaseSpec,
  TurnMetrics,
} from '@bakeoff/shared';
import type { Store } from '../db/store';
import { checkReplyLanguage } from '../metrics/language';
import { nextItem, submitRating } from '../rating';
import { seedBuiltins } from '../testcases';

/**
 * MADE-UP data for the sample report and for tests. Every number comes from the invented
 * "profiles" below, not from any real provider. Never present output of this module as a result.
 */

interface Profile {
  model: string;
  ttfb: [number, number];
  /** Strict WER by language group. */
  wer: { en: number; hi: number; hien: number; reg: number };
  langOk: number;
  costUsd: number;
  err: number;
  interruptMs: [number, number];
  human: [number, number, number, number, number]; // naturalness, pronunciation, correctness, instruction, emotion
  cascaded?: boolean;
}

const PROFILES: Record<string, Profile> = {
  openai: {
    model: 'gpt-realtime-2.1',
    ttfb: [680, 110],
    wer: { en: 0.05, hi: 0.12, hien: 0.15, reg: 0.3 },
    langOk: 0.97,
    costUsd: 0.012,
    err: 0.02,
    interruptMs: [220, 50],
    human: [4.4, 3.8, 4.2, 4.3, 4.0],
  },
  gemini: {
    model: 'gemini-3.8-live',
    ttfb: [820, 150],
    wer: { en: 0.06, hi: 0.1, hien: 0.12, reg: 0.22 },
    langOk: 0.94,
    costUsd: 0.0045,
    err: 0.035,
    interruptMs: [90, 30],
    human: [4.2, 4.0, 3.9, 4.0, 4.1],
  },
  sarvam: {
    model: 'saaras:v4 + sarvam-105b-conversations + bulbul:v3',
    ttfb: [1180, 190],
    wer: { en: 0.08, hi: 0.07, hien: 0.08, reg: 0.11 },
    langOk: 0.98,
    costUsd: 0.0021,
    err: 0.02,
    interruptMs: [540, 120],
    human: [3.7, 4.5, 3.8, 3.6, 3.7],
    cascaded: true,
  },
};

const REPLIES: Record<string, string[]> = {
  en: [
    'Sure, here is a short answer to your question.',
    'Thanks for asking. I can help with that.',
  ],
  hi: [
    'जी, मैं आपकी मदद कर सकता हूँ। यह रहा आपका जवाब।',
    'बिल्कुल, यह जानकारी आपके लिए है और आप इसे इस्तेमाल कर सकते हैं।',
  ],
  'hi-en': [
    'Aapka order kal tak aa jayega, tension mat lo yaar.',
    'Haan bilkul, main aapki madad kar sakta hoon, aap bataiye.',
  ],
  ta: ['நிச்சயமாக, உங்களுக்கு உதவ முடியும், இதோ உங்கள் பதில்.'],
  mr: ['नक्कीच, मी तुम्हाला मदत करू शकतो आणि हे तुमचे उत्तर आहे.'],
  bn: ['অবশ্যই, আমি আপনাকে সাহায্য করতে পারি, এই নিন আপনার উত্তর।'],
};

function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

export interface SyntheticOptions {
  casesJson: string;
  repeats?: number;
  seed?: number;
  /** Use only the first N built-in cases (tests). */
  caseLimit?: number;
  raters?: string[];
  ratingItems?: number;
}

function werGroup(lang: string, category: string): keyof Profile['wer'] {
  if (category === 'regional') return 'reg';
  if (lang === 'hi-en') return 'hien';
  return lang === 'hi' ? 'hi' : 'en';
}

export function seedSyntheticBenchmark(store: Store, o: SyntheticOptions): { batchId: string } {
  const rand = rng(o.seed ?? 7);
  const gauss = () => {
    const u = Math.max(1e-9, rand());
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
  };
  seedBuiltins(store, o.casesJson);
  let specs: TestCaseSpec[] = store.listCases().map((c) => c.spec);
  if (o.caseLimit) specs = specs.slice(0, o.caseLimit);
  const repeats = o.repeats ?? 3;
  const targets = Object.entries(PROFILES).map(([provider, p]) => ({
    provider: provider as ProviderId,
    model: p.model,
    voice: 'default',
  }));
  const cfg: BenchConfig = {
    caseIds: specs.map((s) => s.id),
    targets,
    repeats,
    vad: 'server',
    silenceMs: 700,
    systemPrompt:
      'You are a helpful voice assistant. Reply briefly, in the same language the user speaks.',
    concurrency: 3,
    maxRetries: 2,
  };
  const batchId = store.createBatch(cfg, specs.length * targets.length * repeats);

  // One tiny shared audio file per kind: enough for the rating page, no storage blow-up.
  const inFile = store.saveAudio('in', new Int16Array(16000 * 3), 16000);
  const outFiles = Object.fromEntries(
    Object.keys(PROFILES).map((p) => [
      p,
      store.saveAudio(`out-${p}`, new Int16Array(24000), 24000),
    ]),
  );

  const noisy = (ref: string, p: number): string =>
    ref
      .split(/\s+/)
      .flatMap((w) => {
        const r = rand();
        if (r < p * 0.4) return [];
        if (r < p * 0.8) return ['xyz'];
        if (r < p) return [w, 'uh'];
        return [w];
      })
      .join(' ');

  for (let rep = 0; rep < repeats; rep++) {
    for (const spec of specs) {
      for (const t of targets) {
        const prof = PROFILES[t.provider]!;
        const runId = store.createRun(batchId, spec.id, t.provider, t.model, rep);
        if (spec.expectTool && prof.cascaded) {
          store.updateRun(runId, 'unsupported', 0, 'sarvam adapter does not support tool calling');
          continue;
        }
        const nTurns = spec.turns.length + (spec.interrupt ? 1 : 0);
        for (let ti = 0; ti < nTurns; ti++) {
          const isInterruptTurn = !!spec.interrupt && ti === spec.turns.length;
          const ref = isInterruptTurn
            ? spec.interrupt!.text
            : (spec.turns[ti]!.reference ?? spec.turns[ti]!.text);
          const wrongLang = rand() > prof.langOk;
          const replyLang = wrongLang ? (spec.language === 'en' ? 'hi' : 'en') : spec.language;
          const replies = REPLIES[replyLang] ?? REPLIES.en!;
          const failed = rand() < prof.err;
          const lang = spec.category === 'regional' ? 1.08 : 1;
          const ttfb = Math.max(250, (prof.ttfb[0] + gauss() * prof.ttfb[1]) * lang);
          const replyMs = 1500 + rand() * 4500;
          const firstOfInterrupt = !!spec.interrupt && ti === 0;
          const hit = !spec.expectTool
            ? []
            : rand() < (t.provider === 'openai' ? 0.92 : 0.85)
              ? [{ name: 'get_weather', args: { city: spec.expectTool.args?.city ?? 'Mumbai' } }]
              : [{ name: 'get_weather', args: { city: 'Delhi' } }];
          const m: TurnMetrics = {
            turnIndex: ti + 1,
            provider: t.provider,
            model: t.model,
            ttfbMs: failed ? null : Math.round(ttfb),
            totalMs: failed ? null : Math.round(ttfb + replyMs),
            replyAudioMs: failed ? 0 : Math.round(replyMs),
            interruptMs: firstOfInterrupt
              ? Math.max(20, Math.round(prof.interruptMs[0] + gauss() * prof.interruptMs[1]))
              : null,
            breakdown: prof.cascaded
              ? {
                  stt_final: Math.round(ttfb * 0.35),
                  llm_first_token: Math.round(ttfb * 0.7),
                  tts_first_byte: Math.round(ttfb * 0.98),
                }
              : {},
            t0Source: 'file-reference',
            interrupted: firstOfInterrupt,
            emptyResponse: failed,
            error: failed ? 'simulated provider error' : null,
            usage: null,
            toolCalls: spec.expectTool ? hit : [],
            costUsd: Number((prof.costUsd * (0.8 + rand() * 0.4)).toFixed(6)),
            transcriptIn: noisy(ref, prof.wer[werGroup(spec.language, spec.category)]),
            transcriptOut: failed ? '' : replies[Math.floor(rand() * replies.length)]!,
            inputAudioFile: inFile,
            outputAudioFile: failed ? null : outFiles[t.provider]!,
          };
          store.saveTurn('synthetic', m, runId);
        }
        store.updateRun(runId, 'done', 1, null);
      }
    }
  }
  store.setBatchStatus(batchId, 'done');

  // Blind ratings by a few invented raters, with scores drawn around each profile's human means.
  const clamp = (v: number) => Math.max(1, Math.min(5, Math.round(v)));
  const turnInfo = store.db.prepare(
    'SELECT t.provider, t.transcript_out, r.case_id FROM rating_options ro JOIN turns t ON t.id = ro.turn_id JOIN runs r ON r.id = t.run_id WHERE ro.token = ?',
  );
  for (const rater of o.raters ?? ['Asha', 'Ravi', 'Meera']) {
    for (let i = 0; i < (o.ratingItems ?? 24); i++) {
      const { item } = nextItem(store, rater, batchId);
      if (!item) break;
      const scores: Record<string, RatingScores> = {};
      let bestToken = item.options[0]!.token;
      let bestSum = -1;
      for (const opt of item.options) {
        const row = turnInfo.get(opt.token) as {
          provider: string;
          transcript_out: string | null;
          case_id: string;
        };
        const h = PROFILES[row.provider]!.human;
        const spec = store.getCase(row.case_id)!;
        const sc = {
          naturalness: clamp(h[0] + gauss() * 0.7),
          pronunciation: clamp(h[1] + gauss() * 0.7),
          correctness: clamp(h[2] + gauss() * 0.7),
          instructionFollowing: clamp(h[3] + gauss() * 0.7),
          emotionalFit: clamp(h[4] + gauss() * 0.7),
          wrongLanguage:
            checkReplyLanguage(
              spec.expectedReplyLanguage ?? spec.language,
              row.transcript_out ?? '',
            ).correct === false,
        };
        scores[opt.token] = sc;
        const sum =
          sc.naturalness +
          sc.pronunciation +
          sc.correctness +
          sc.instructionFollowing +
          sc.emotionalFit +
          gauss() * 0.5;
        if (sum > bestSum) {
          bestSum = sum;
          bestToken = opt.token;
        }
      }
      submitRating(store, { rater, itemKey: item.key, scores, bestToken });
    }
  }
  return { batchId };
}
