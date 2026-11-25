# Speech-to-Speech Bake-off

Compare OpenAI Realtime, Gemini Live and Sarvam (cascaded STT, LLM, TTS) on voice conversations, mainly for Indian languages.
Status: **All 9 milestones built** (mock + OpenAI + Gemini + Sarvam adapters, Live, side-by-side, test suite runner, metrics, blind rating, results dashboard and report). Only the mock provider has been run end to end here: see "What is verified" below.. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/PROVIDERS.md](docs/PROVIDERS.md).

## Run

Requires Node 22.5 or newer (uses the built-in `node:sqlite`).

```powershell
npm install
npm run dev
```

Open http://127.0.0.1:5180. The mock provider works with no keys. Browsers allow the microphone on `localhost`.

Other scripts: `npm test`, `npm run typecheck`, `npm run lint`, `npm run build`, `npm run check-secrets`.

## Keys

The OpenAI, Gemini and Sarvam adapters are ready: set `OPENAI_API_KEY` / `GEMINI_API_KEY` / `SARVAM_API_KEY` to try them live (the Start button stays disabled for a provider without a key). Copy `.env.example` to `.env` and fill in. Keys stay on the server and never reach the browser.

| Variable         | Where to get it                  |
| ---------------- | -------------------------------- |
| `OPENAI_API_KEY` | platform.openai.com, API keys    |
| `GEMINI_API_KEY` | aistudio.google.com, Get API key |
| `SARVAM_API_KEY` | dashboard.sarvam.ai, API keys    |

## Safety rules (company policy)

- Use only synthetic or consented test data. No real names, phone numbers, Aadhaar, health or financial data.
- Never commit `.env`. A pre-commit hook (`scripts/check-secrets.mjs`, installed by `npm install`) blocks keys, `.env` files and PII-like digits in test data.
- The server binds to localhost only. To bind elsewhere you must set `APP_PASSWORD`; the server refuses to start otherwise.
- Audio and results are stored locally in `data/` (git-ignored). The header's "Delete all data" button wipes them.
- Tag AI-assisted commits (the Co-Authored-By line) and get a human review before merging.

## Adding a provider

1. Create `server/src/providers/<name>.ts` implementing `VoiceProvider` (`server/src/providers/types.ts`). Input is PCM16 16 kHz, output must be PCM16 24 kHz; resample inside the adapter.
2. Register it in `server/src/providers/registry.ts`.
3. Add entries to `config/providers.json` and `config/pricing.json`.

## Layout

`shared/` types, resampler, VAD, WAV; `server/` Fastify + ws + SQLite; `web/` Vite + React; `config/` editable prompts, providers, prices; `docs/`.

## Side-by-side mode

Pick any providers, then choose the input:

- **Test clip** (recommended for fairness): upload wav, mp3 or m4a (the browser converts it to 16 kHz mono). The server streams the clip at real-time pace to every provider, so bytes and timing are identical. T0 (reference speech end) is computed offline from the clip. In server-VAD mode 1.5 s of silence is appended so every VAD can fire; in push-to-talk mode streaming stops 100 ms after speech ends and all providers are committed.
- **Live mic**: one mic stream fanned out to all providers; T0 comes from a shared endpointer.

Replies are never auto-played; each turn has its own "Play reply" button. A provider that fails to connect (for example no key) shows its error in its own column and does not stop the others.

## Test suite and benchmark

`data/testset/cases.json` holds 35 synthetic cases in the 12 categories (Hindi Q&A, Hinglish, Indian-accent English, Tamil / Marathi / Bengali, numbers and dates, names and places, noisy / low-quality mic / fast / hesitant speech, interruption, long vs short answers, instruction following and tool calling, emotional tone, multi-turn memory). Numbers are spoken as words and are fictional.

1. **Get audio.** `npm run generate-audio` (auto-picks an engine) or `npm run generate-audio -- --engine sarvam|openai|synthetic`. `synthetic` makes placeholder tones, not speech: it only lets you try the whole flow with the mock provider. Real engines need their key in `.env`. You can also upload or record audio per case on the Test suite tab. Audio made by one vendor can favour that vendor's recognizer, so record the noisy, accented and interruption cases with real voices for the final comparison.
2. **Run all** on the Test suite tab: case x provider x repeats (default 3), a global and a per-provider concurrency cap, retry with exponential backoff, and per-provider failure / retry / turn-error counts. Input is streamed at real-time pace, identical for every provider, with T0 computed offline from each clip.
3. **Interruption cases** play a second clip over the agent's reply, 1.5 s after the reply starts; the reply to the interruption is measured as a second turn. If the agent finishes first, the case degrades to a normal turn.
4. **Tool calling:** cases with `expectTool` offer a fake `get_weather` tool (deterministic, no network) to OpenAI and Gemini and answer it automatically. Sarvam's adapter does not do tool calling (not verified in the docs), so those runs are marked `unsupported`, not failed.

Custom cases can be added in the UI. "Delete all data" removes custom cases and all test-set audio; built-in cases stay.

## Metrics

After a run, the Test suite tab shows per-provider medians (TTFB, total), WER / CER with Indic normalization (plus a lenient script-insensitive WER for Hinglish), reply-language correctness, tool-call correctness, error and empty-reply rates, stop time on interruption, and cost per turn and per audio minute, always with sample sizes. Every definition, and its caveats, is in [docs/METRICS.md](docs/METRICS.md). The same data is available as JSON at `GET /api/metrics?batch=<id>`.

## Blind rating

The Blind rating tab plays anonymous replies (Option 1, 2, 3) for the same question, in an order that differs per rater. You score each reply 1 to 5 on naturalness of voice, pronunciation and accent (especially Hindi and Indian names), correctness, instruction following and emotional appropriateness, flag a wrong reply language if needed, add a note, and pick the best. Providers are revealed (with latency and cost) only after you submit. Raters just type a name; no login.

How blindness is enforced: the server serves audio through random per-rater tokens (file names contain the provider, so they are never sent), shuffles the option order per rater, masks vendor and product names in the reply text, and returns provider identities only from the submit response. It cannot mask the audio itself, so raters are asked to ignore a voice that says its own name. Items need at least two providers that produced audio. Re-rating an item replaces your earlier rating.

Aggregates (mean per criterion, overall mean with a 95% bootstrap interval, best-pick rate, wrong-language rate, always with the number of ratings and raters) are available at `GET /api/rating/summary?batch=<id>`. That endpoint names providers, so it belongs to the results view, not to raters. The bootstrap treats ratings as independent; ratings by the same rater on the same item are correlated, so the interval is slightly optimistic. Under 10 ratings the cell is flagged as too small to declare a winner.

## Results dashboard and report

The Results tab shows, for all runs or one batch: a recommendations table, a leaderboard (human score with 95% interval, TTFB median and p95, WER, reply-language and tool correctness, errors, failed runs, cost per audio minute, sample sizes), a latency box plot, human score by category, and a breakdown by category or language for any metric.

**Recommendations never overclaim.** "Best for Hindi / Hinglish / English / regional", "best latency", "best speech recognition", "best value", "best interruption handling" and "most reliable" each name a winner only when the top two providers both have enough observations (10, or 5 for interruptions) and the gap is larger than noise: non-overlapping 95% bootstrap intervals, or a minimum relative gap where no interval exists. Otherwise the row says "No winner" (with the nominal leader) or "Not enough data". "Best value" is the cheapest cost per audio minute among providers within 0.5 points of the best human score.

**Export:** Turns CSV, Ratings CSV (UTF-8 with BOM so Excel shows Devanagari, formula-like text is neutralised) and one JSON file with everything.

**Report:** "Open HTML report" or "Download Markdown" produce a one-page report: recommendations, what was compared (native vs cascaded, models, shared prompt, unavoidable differences), leaderboard, charts, human ratings, breakdown by language, test environment and caveats. Both formats are also served at `GET /api/report?format=html|md&batch=<id>`.

**Test environment / network info:** the report lists OS, CPU count, Node version and timezone (never host or user name). "Measure latency to provider APIs" records the median round trip to each provider host (no credentials sent). The optional "approximate location" button contacts ipinfo.io, which sees this machine's public IP; only country, region, city and network name are kept, and "Delete all data" removes them.

**Sample report:** [docs/sample-report.html](docs/sample-report.html) and [docs/sample-report.md](docs/sample-report.md) show the format using **synthetic, made-up data**, watermarked as such. Regenerate with `npm run sample-report`. Do not read any number in it as a result.

## What is verified (and what is not)

Verified here: unit and integration tests (resampling, VAD, WER/CER, language detection, cost, statistics, recommendations, rating blindness, runner retries and cancellation, exports, report rendering) and end-to-end runs through the real server and browser UI with the **mock provider**. The OpenAI, Gemini and Sarvam adapters were tested only against fake servers written from the docs, never against the real services, because no API keys were available. Their open assumptions (usage field shapes, tool-call round trips, TTS codec details, and so on) are listed per milestone in [docs/PROVIDERS.md](docs/PROVIDERS.md). Microphone capture, audio playback and file-upload conversion in the browser were not exercised.

First steps with real keys: put keys in `.env`, run a few cases on one provider at a time with `DEBUG_USAGE=1`, compare the logged usage objects with what the adapters assume, then run the full suite.
#   V o i c e - a g e n t s - a n a l y s i s  
 