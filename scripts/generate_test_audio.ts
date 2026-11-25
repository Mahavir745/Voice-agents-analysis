/**
 * Generates the audio for the built-in test cases (data/testset/cases.json) with a TTS engine.
 *
 *   npm run generate-audio                       # auto: sarvam if a key exists, else openai, else synthetic
 *   npm run generate-audio -- --engine sarvam    # Bulbul via the Sarvam API (best for Indic languages)
 *   npm run generate-audio -- --engine openai    # OpenAI speech API
 *   npm run generate-audio -- --engine synthetic # offline placeholder tones, NOT speech: mock runs only
 *   options: --only id1,id2   --force (overwrite)   --out <dir>
 *
 * Output: data/generated/testset/<caseId>.t<N>.wav (and .int.wav for interrupting clips), 16 kHz mono.
 * Text is synthetic only (see cases.json). Keys come from .env; they are never printed.
 * Caveat: audio made by one vendor can favour that vendor's speech recognition. Record the
 * noisy / accented / interruption cases with real voices for the final comparison.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import {
  INPUT_RATE,
  addNoise,
  decodeWav,
  encodeWav,
  lowQualityMic,
  resampleInt16,
  type TestCaseSpec,
} from '../shared/src/index';

const ROOT = path.resolve(import.meta.dirname, '..');
if (existsSync(path.join(ROOT, '.env'))) process.loadEnvFile(path.join(ROOT, '.env'));

type Engine = 'synthetic' | 'openai' | 'sarvam';
interface Synth {
  samples: Int16Array;
  rate: number;
}
interface Request {
  text: string;
  language: string;
  pace?: number;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

// ---- engines --------------------------------------------------------------------------------

/** Speech-like placeholder: syllable-modulated harmonics, length proportional to the text. */
function synthetic(r: Request): Synth {
  const rate = 16000;
  const ms = Math.min(8000, Math.max(800, ([...r.text].length * 65) / (r.pace ?? 1)));
  const n = Math.round((rate * ms) / 1000);
  const out = new Int16Array(n);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const env = 0.5 * (1 + Math.sin(2 * Math.PI * 4 * t));
    phase += (2 * Math.PI * (130 + 25 * Math.sin(2 * Math.PI * 0.7 * t))) / rate;
    out[i] = Math.round(
      7000 * env * (Math.sin(phase) + 0.4 * Math.sin(2 * phase) + 0.2 * Math.sin(3 * phase)),
    );
  }
  return { samples: out, rate };
}

async function openai(r: Request): Promise<Synth> {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error('OPENAI_API_KEY is not set');
  const accent: Record<string, string> = {
    en: 'Speak English with a natural Indian accent, at a conversational pace.',
    hi: 'Speak Hindi naturally, like a native speaker from Delhi.',
    'hi-en': 'Speak Hinglish (Hindi and English mixed) naturally, like a young urban Indian.',
    ta: 'Speak Tamil naturally, like a native speaker.',
    mr: 'Speak Marathi naturally, like a native speaker.',
    bn: 'Speak Bengali naturally, like a native speaker.',
  };
  const res = await fetch('https://api.openai.com/v1/audio/speech', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model: 'gpt-4o-mini-tts',
      voice: 'alloy',
      input: r.text,
      instructions: accent[r.language] ?? accent.en,
      response_format: 'wav',
      speed: r.pace ?? 1,
    }),
  });
  if (!res.ok)
    throw new Error(`OpenAI speech API HTTP ${res.status}: ${(await res.text()).slice(0, 160)}`);
  const { sampleRate, samples } = decodeWav(new Uint8Array(await res.arrayBuffer()));
  return { samples, rate: sampleRate };
}

const SARVAM_LANG: Record<string, string> = {
  en: 'en-IN',
  hi: 'hi-IN',
  'hi-en': 'hi-IN',
  ta: 'ta-IN',
  mr: 'mr-IN',
  bn: 'bn-IN',
};

function sarvam(r: Request): Promise<Synth> {
  const key = process.env.SARVAM_API_KEY;
  if (!key) return Promise.reject(new Error('SARVAM_API_KEY is not set'));
  const url = `wss://api.sarvam.ai/text-to-speech/ws?model=bulbul:v3&send_completion_event=true`;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { 'api-subscription-key': key } });
    const chunks: Buffer[] = [];
    const timer = setTimeout(
      () => (ws.terminate(), reject(new Error('Sarvam TTS timed out'))),
      30000,
    );
    const fail = (e: Error) => (clearTimeout(timer), ws.terminate(), reject(e));
    ws.on('open', () => {
      ws.send(
        JSON.stringify({
          type: 'config',
          data: {
            language_code: SARVAM_LANG[r.language] ?? 'en-IN',
            speaker: process.env.SARVAM_TTS_SPEAKER || 'ritu',
            pace: r.pace ?? 1,
            speech_sample_rate: '24000',
            output_audio_codec: 'linear16',
          },
        }),
      );
      ws.send(JSON.stringify({ type: 'text', data: { text: r.text } }));
      ws.send(JSON.stringify({ type: 'flush' }));
    });
    ws.on('message', (d) => {
      const m = JSON.parse(d.toString());
      if (m.type === 'audio') {
        let b = Buffer.from(String(m.data?.audio ?? ''), 'base64');
        if (b.length >= 44 && b.toString('ascii', 0, 4) === 'RIFF') {
          const i = b.indexOf('data', 12, 'ascii');
          b = i >= 0 ? b.subarray(i + 8) : b.subarray(44);
        }
        chunks.push(b);
      } else if (m.type === 'event' && m.data?.event_type === 'final') {
        clearTimeout(timer);
        ws.close();
        const all = Buffer.concat(chunks);
        const even = new Uint8Array(all.length - (all.length % 2));
        even.set(all.subarray(0, even.length));
        resolve({ samples: new Int16Array(even.buffer), rate: 24000 });
      } else if (m.type === 'error') {
        fail(new Error(`Sarvam TTS error: ${m.data?.message ?? 'unknown'}`));
      }
    });
    ws.on('unexpected-response', (_q, res) => fail(new Error(`Sarvam TTS HTTP ${res.statusCode}`)));
    ws.on('error', (e) => fail(new Error(`Sarvam TTS: ${e.message}`)));
  });
}

// ---- driver ---------------------------------------------------------------------------------

function pickEngine(): Engine {
  const e = arg('engine');
  if (e === 'synthetic' || e === 'openai' || e === 'sarvam') return e;
  if (e) throw new Error(`Unknown engine "${e}" (use sarvam, openai or synthetic)`);
  if (process.env.SARVAM_API_KEY) return 'sarvam';
  if (process.env.OPENAI_API_KEY) return 'openai';
  return 'synthetic';
}

const pad = (s: Int16Array, leadMs: number, tailMs: number): Int16Array => {
  const lead = Math.round((INPUT_RATE * leadMs) / 1000);
  const tail = Math.round((INPUT_RATE * tailMs) / 1000);
  const out = new Int16Array(lead + s.length + tail);
  out.set(s, lead);
  return out;
};

async function main() {
  const engine = pickEngine();
  const outDir = path.resolve(arg('out') ?? path.join(ROOT, 'data', 'generated', 'testset'));
  const only = new Set(
    arg('only')
      ?.split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const force = flag('force');
  mkdirSync(outDir, { recursive: true });

  const doc = JSON.parse(
    readFileSync(path.join(ROOT, 'data', 'testset', 'cases.json'), 'utf8'),
  ) as {
    cases: TestCaseSpec[];
  };
  const synth = (r: Request): Promise<Synth> | Synth =>
    engine === 'synthetic' ? synthetic(r) : engine === 'openai' ? openai(r) : sarvam(r);

  console.log(`Engine: ${engine}  ->  ${outDir}`);
  if (engine === 'synthetic') {
    console.log(
      'NOTE: synthetic audio is placeholder tones, not speech. Use it with the mock provider only.',
    );
  }

  let made = 0;
  let skipped = 0;
  const failures: string[] = [];
  const jobs: { file: string; req: Request; spec: TestCaseSpec; degrade: boolean }[] = [];
  for (const c of doc.cases) {
    if (only.size && !only.has(c.id)) continue;
    c.turns.forEach((t, i) =>
      jobs.push({
        file: `${c.id}.t${i + 1}.wav`,
        req: { text: t.text, language: c.language, pace: c.tts?.pace },
        spec: c,
        degrade: true,
      }),
    );
    if (c.interrupt) {
      jobs.push({
        file: `${c.id}.int.wav`,
        req: { text: c.interrupt.text, language: c.language },
        spec: c,
        degrade: false,
      });
    }
  }

  for (const j of jobs) {
    const target = path.join(outDir, j.file);
    if (existsSync(target) && !force) {
      skipped++;
      continue;
    }
    try {
      const s = await synth(j.req);
      let pcm = s.rate === INPUT_RATE ? s.samples : resampleInt16(s.samples, s.rate, INPUT_RATE);
      pcm = pad(pcm, 200, 300);
      if (j.degrade && j.spec.degrade?.lowMic) pcm = lowQualityMic(pcm, INPUT_RATE);
      if (j.degrade && j.spec.degrade?.noiseSnrDb != null)
        pcm = addNoise(pcm, j.spec.degrade.noiseSnrDb);
      writeFileSync(target, encodeWav(pcm, INPUT_RATE));
      made++;
      console.log(`  ok   ${j.file}  (${(pcm.length / INPUT_RATE).toFixed(1)} s)`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      failures.push(`${j.file}: ${msg}`);
      console.error(`  FAIL ${j.file}: ${msg}`);
    }
  }
  console.log(`Done: ${made} written, ${skipped} already present, ${failures.length} failed.`);
  if (failures.length) process.exit(1);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
