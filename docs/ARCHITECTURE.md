# ARCHITECTURE.md: Speech-to-Speech Bake-off Tool (plan, awaiting approval)

## 1. Stack decision

**Node.js + TypeScript (strict) monorepo, npm workspaces.** Reasons: one language across backend, frontend, and shared types (the `VoiceProvider` event types are shared); first-class `ws` for the three WebSocket protocols; the official `@google/genai` SDK is JS; `npm install && npm run dev` runs both apps via `concurrently`. Python/FastAPI would be fine for the backend but splits typing and tooling in two.

```
/
  package.json            workspaces: server, web, shared
  .env.example  .gitignore  eslint + prettier + vitest
  config/pricing.json     editable prices (currency per entry, fx rate)
  config/providers.json   default models, voices, VAD settings
  config/prompts.json     shared system prompt
  shared/                 types: VoiceProvider, events, metrics, DB row types
  server/                 Fastify + ws + better-sqlite3
    providers/            mock.ts openai.ts gemini.ts sarvam.ts  (one file each)
    audio/                resample.ts, wav.ts, vad.ts (reference endpointing)
    bench/                runner.ts (queue, concurrency, retry/backoff)
    metrics/              latency.ts wer.ts lang.ts cost.ts stats.ts
    api/                  REST + WS routes, auth
    db/                   schema.sql, migrations
  web/                    Vite + React + TS
    audio/                capture-worklet.ts, player.ts (jitter buffer)
    pages/                Live, SideBySide, Suite, Rate (blind), Dashboard
  scripts/                generate_test_audio, seed, check-secrets (pre-commit)
  data/                   sqlite db + audio files (gitignored, local only)
  docs/
```

## 2. Provider adapter

```ts
interface VoiceProvider {
  readonly id: 'openai' | 'gemini' | 'sarvam' | 'mock';
  readonly kind: 'native-s2s' | 'cascaded';
  connect(cfg: SessionConfig): Promise<void>; // model, voice, lang hint, system prompt, VAD, tools
  sendAudioChunk(pcm16_16k: Int16Array): void; // canonical input; adapter resamples if needed
  endTurn(): void; // manual commit / audioStreamEnd / flush
  interrupt(): void; // cancel + truncate / client-side cut
  onAudioOut(cb: (pcm16_24k: Int16Array, t: number) => void): void; // canonical output
  onTranscriptIn(cb: (text: string, final: boolean) => void): void;
  onTranscriptOut(cb: (text: string, final: boolean) => void): void;
  onEvent(cb: (e: ProviderEvent) => void): void; // speech_start/end (provider VAD), turn_complete, tool_call, error, reconnect
  readonly metrics: TypedEmitter<MetricEvent>; // timestamped marks, see section 5
  close(): Promise<void>;
}
```

Adding a fourth provider means one file in `server/providers/` plus an entry in `providers.json` and `pricing.json`.

**Canonical audio:** browser to server and test files are PCM16 mono **16 kHz**; every provider emits PCM16 mono **24 kHz** to the server. Adapters resample at the edge: OpenAI in 16 to 24 kHz; Gemini in 16 kHz (no-op), out 24 kHz (no-op); Sarvam in 16 kHz (no-op), TTS requested as linear16 24 kHz. Resampling uses a windowed-sinc / polyphase routine, unit tested (sine-wave frequency preservation, length, no clipping). The browser capture AudioWorklet downsamples from the device rate (44.1/48 kHz) to 16 kHz with the same routine.

## 3. Data flow

```
Browser mic/file --WS binary PCM16 16k--> Server session hub --fan-out--> adapters --> provider WS
                                              |                                   |
                       Browser <--PCM16 24k + JSON events (transcripts, metrics)--+
                                              |
                                   SQLite + data/audio/*.wav (input, per-provider output)
```

- Browser talks only to our server over a local WebSocket (`/ws/session`) and REST. **No provider key ever leaves the server.** Keys come from `.env` and are never logged (log redaction filter plus a unit test).
- **Side-by-side:** the hub gives one input stream to N adapters. For test-set playback, the server reads the WAV and streams 20 ms frames at real-time pace using a monotonic clock; input is byte-identical for every provider. Live-mic mode fans out the same live frames.
- **Playback:** AudioWorklet player with a small jitter buffer (about 120 ms prebuffer), per-column play buttons, never auto-play three at once. Replies are saved as WAV for replay and for blind rating.
- **Interrupt:** barge-in from the client triggers `interrupt()`. OpenAI: `response.cancel` plus `conversation.item.truncate`. Gemini: native (`interrupted`). Sarvam: abort LLM stream, close the TTS stream, drop queued audio.

### Sarvam cascade (streaming at every stage)

Pre-open the TTS WebSocket at session start. Mic PCM goes to STT WS. On `transcript.final` (after `vad.speech_end`), start the LLM streaming request. Tokens are buffered into sentences (split on `.?!।` and clause fallback at about 80 chars) and each sentence goes to the TTS WS immediately, with a flush per sentence. Audio out is streamed as it arrives. History is kept for multi-turn. Marks recorded: `stt_final`, `llm_first_token`, `tts_first_byte`.

## 4. Fairness controls (also printed in every report)

- Same system prompt, same language hint (in the prompt for all; STT `language_code` for Sarvam; transcription hint for OpenAI and Gemini), same input bytes, comparable voices (configured per provider in `providers.json`).
- Turn detection: all use server VAD with `silence_duration` aligned at **700 ms** by default (OpenAI `server_vad.silence_duration_ms`, Gemini `silenceDurationMs`, Sarvam `silence_duration_ms`). Unavoidable differences are listed (Gemini cannot take an explicit language code; Sarvam has an extra hop and its own VAD; thinking/reasoning settings are pinned to "off or lowest").
- Each case is run **3 or more times**, median reported. The report records OS, region and IP-derived location (via an optional lookup), RTT to each provider host, and app version.
- Sarvam is labeled **cascaded**; OpenAI and Gemini **native speech-to-speech**.

## 5. Metrics definitions

- **T0 = reference speech end**, defined once and identical for all providers:
  - Test files: computed offline by an energy-based endpointer over the WAV (last frame above threshold), stored with the test case; the server appends the same 1.5 s of digital silence to every input so server VADs can fire.
  - Live mic: our client-side VAD end of speech.
  - Secondary metric: provider VAD `speech_stopped` event time (documented as provider-specific).
- **TTFB** = first audio byte received from the provider minus T0. **Total latency** = last audio chunk minus T0. **Reply audio duration** from sample count.
- **Sarvam breakdown:** T0 to `stt_final`, to LLM first token, to TTS first byte.
- **Interruption response** = time from sending barge-in to the last non-silent audio chunk received (and `interrupted` / `cancelled` event where present).
- **WER / CER** (`jiwer`-equivalent in TS, or a small Python helper): applies to what each provider _heard_ versus reference text. Normalization: Unicode NFC, strip punctuation and ZWJ/ZWNJ, lowercase Latin, map Devanagari digits and numerals, optional transliteration-insensitive mode for Hinglish. OpenAI and Gemini transcripts are side-channel transcriptions, flagged as "guidance" in the UI.
- **Language correctness:** script and language detection on the reply transcript (script ranges plus a lightweight detector) versus the expected language, with a manual override in the rating page.
- **Cost per turn** from `usageMetadata` / `response.done.usage` / STT `audio_duration_s` / LLM usage / TTS chars, multiplied by `pricing.json`. Currency per entry plus a configurable fx rate.
- **Errors:** disconnects, empty responses, reconnect count, rate-limit hits, and error codes recorded per turn.

## 6. Storage (SQLite, `better-sqlite3`)

`sessions`, `test_cases` (id, category, language, text, expected_intent, reference_answer_notes, audio_path, t0_ms), `runs` (case x provider x repeat), `turns` (marks JSON, transcripts, audio paths, usage, cost, errors), `ratings` (rater, run_id, five 1-5 scores, note, best_pick, blind_order), `settings`. Audio is stored under `data/audio/` as WAV. "Delete all data" wipes the DB and the folder (confirmation required).

## 7. Features mapped to milestones

| #   | Milestone                    | Deliverable                                                                                                                                                | Verifiable without keys         |
| --- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| M1  | Skeleton + **mock provider** | monorepo, lint, strict TS, git init, secret pre-commit check, mock adapter (synthetic delays and audio), Live page, waveform, audio worklet and player, DB | yes, fully                      |
| M2  | OpenAI adapter               | raw WS adapter, VAD, barge-in, usage                                                                                                                       | mock-server protocol tests only |
| M3  | Gemini adapter               | `@google/genai` Live adapter                                                                                                                               | same                            |
| M4  | Sarvam cascade               | STT, LLM, TTS streaming adapter                                                                                                                            | same                            |
| M5  | Side-by-side                 | fan-out hub, file playback at real-time pace, 3 columns                                                                                                    | yes (mock)                      |
| M6  | Test suite runner            | case manager, 30 prompts, generator script, Run all (concurrency, retry/backoff, per-provider error counts)                                                | yes (mock)                      |
| M7  | Metrics                      | definitions above, WER/CER, language check, cost, unit tests                                                                                               | yes                             |
| M8  | Blind rating                 | Option 1/2/3 random order, reveal after submit, multi-rater by name                                                                                        | yes                             |
| M9  | Dashboard + report           | leaderboard by category/language, latency distribution charts, CSV/JSON export, MD/HTML report with recommendation table, sample report from mock data     | yes                             |

After each milestone I run it and report what works, what does not, and what I could not verify (real-API behavior needs keys, which only you add to `.env`).

## 8. Honest statistics

Leaderboards show **n per cell**, median and p95 (p95 only if n >= 20), bootstrap 95% CIs for human scores and latency medians. A "winner" badge is shown only when n >= 10 rated or measured items per cell **and** CIs do not overlap; otherwise the report says "insufficient data". Sample-report numbers from the mock provider are watermarked as synthetic.

## 9. Security and data handling

- Server binds to `127.0.0.1` by default. Binding elsewhere requires `APP_PASSWORD` (shared password via login cookie); startup refuses a non-local bind without it.
- Keys only from env (`OPENAI_API_KEY`, `GEMINI_API_KEY`, `SARVAM_API_KEY`); `.env` gitignored; `scripts/check-secrets` runs as a pre-commit hook (key-pattern scan); log redaction.
- Test prompts use only synthetic data (fake tracking IDs, fake numbers such as 98XXXXXXXX patterns, fictional names). A lint script scans test data for phone / Aadhaar-like patterns.
- Audio stays local. Delete-all button. Commits tagged `AI-assisted` with the Co-Authored-By line, per policy. Human review before merge.
- The prompt-injection note: provider transcripts and replies are treated as data only and are never executed. The single demo tool (`get_weather`) is a local fake.

## 10. Test set and generator

`data/testset/cases.json`: about 30 synthetic prompts across the 12 categories (Hindi Q&A, Hinglish, Indian-accent English, Tamil / Marathi / Bengali, numbers and dates, Indian place names, noisy and hesitant speech, interruption, brevity, tool call, emotional tone, 3-5 turn memory). `scripts/generate_test_audio` synthesizes WAVs and computes T0 for each. Noise, low-quality-mic and fast-speech variants are produced by post-processing (noise mix, band-limit 300-3400 Hz, tempo change). You can also record or upload real audio.

## 11. Decisions I need from you

1. **Stack:** OK with Node/TS monorepo as above?
2. **Test-audio TTS for the generator.** Options: (a) Sarvam Bulbul for Indic, plus a free no-key TTS (e.g. `edge-tts`) for English; (b) OpenAI TTS; (c) mixed. Caveat: audio synthesized by one vendor can favor that vendor's STT, so I recommend recording at least the "noisy / accented / interruption" cases with real voices. Default if you say nothing: **(c) mix of Sarvam + edge-tts**.
3. **Sarvam LLM default:** `sarvam-105b-conversations` (docs-recommended for voice, lowest latency) rather than `sarvam-105b`. OK?
4. **Gemini default:** `gemini-3.8-live` (also tests `gemini-2.5-flash-native-audio-preview-12-2025` as selectable). OK?
5. **Voice mapping** (default): OpenAI `marin`, Gemini `Kore`, Sarvam `ritu` (v3) or the v4-flash persona. Change if you want different "comparable voice style" pairings.
