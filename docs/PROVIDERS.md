# PROVIDERS.md: verified API summary (read 2026-11-24)

Sources: official docs of each provider, read on 2026-11-24 (OpenAI via developers.openai.com, Gemini via aistudio.google.com/docs which `ai.google.dev` now redirects to, Sarvam via docs.sarvam.ai).
Anything marked **UNCONFIRMED** could not be verified from the docs and must be checked with a real call during the adapter milestone.
Prices are a snapshot only. The app reads prices from `config/pricing.json`, never from code.

## Where this differs from the original brief

| Brief said                                                          | Docs say today                                                                                                                                                                               |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OpenAI `gpt-realtime-2.1`, `1.5`, `mini`                            | Newest is **`gpt-realtime-2.1`**; also `gpt-realtime-2`, `-1.5`, `gpt-realtime-2.1-mini`, `gpt-realtime-mini`. Plain `gpt-realtime` is marked **Deprecated**.                                |
| Gemini `gemini-2.5-flash-native-audio-preview-12-2025`              | Newest native-audio model is **`gemini-3.8-live`** (default for voice) and `gemini-3.8-live-extended-thinking`. `gemini-3.1-flash-live-preview` is legacy. 2.5 native audio is still listed. |
| Sarvam `saaras:v3-realtime`, `sarvam-30b`, `bulbul:v3` / `v4-flash` | STT default is **`saaras:v4`** (v3-realtime is legacy). **`sarvam-30b` is removed**; use `sarvam-105b` or **`sarvam-105b-conversations`**. TTS: `bulbul:v4-flash` (latest) and `bulbul:v3`.  |
| Sarvam realtime STT has `high_vad_sensitivity`                      | That knob exists only on the legacy `/speech-to-text/ws` endpoint. Realtime uses `threshold`, `silence_duration_ms`, `prefix_padding_ms`, `min_speech_duration_ms`.                          |

---

## 1. OpenAI Realtime (native speech-to-speech)

- **Models:** `gpt-realtime-2.1` (default for us), `gpt-realtime-2.1-mini` (cheap tier), `gpt-realtime-2`, `gpt-realtime-1.5`, `gpt-realtime-mini`. 2.1 adds configurable `reasoning.effort`. Context 128k.
- **Endpoint:** `wss://api.openai.com/v1/realtime?model=<id>`. Header `Authorization: Bearer $OPENAI_API_KEY`. Do **not** send `OpenAI-Beta: realtime=v1` (GA interface). The server opens this connection, so the key never reaches the browser and we do not need ephemeral tokens (`POST /v1/realtime/client_secrets`, response shape UNCONFIRMED).
- **Audio:** PCM16 mono **24 kHz** in and out (the only PCM rate in the schema), base64 inside JSON events. G.711 also exists but unused.
- **Session config** (`session.update`): `type:"realtime"`, `model`, `output_modalities:["audio"]`, `instructions`, `tools`, `audio.input.{format,transcription,turn_detection,noise_reduction}`, `audio.output.{format,voice,speed}`, `reasoning.effort`, `max_output_tokens`.
- **Voices:** alloy, ash, ballad, coral, echo, sage, shimmer, verse, marin, cedar (docs recommend marin / cedar). Voice cannot change once audio has been produced in a session.
- **Turn detection:** `server_vad` (`threshold` 0.5, `prefix_padding_ms` 300, `silence_duration_ms` 500, `create_response`, `interrupt_response`), `semantic_vad` (`eagerness`), or `null` (manual `input_audio_buffer.commit` + `response.create`).
- **Input transcription:** off by default; enable via `audio.input.transcription` (`model` e.g. `gpt-4o-transcribe`, `language` ISO-639-1). Async and "guidance only", so it can differ from what the model actually heard.
- **Key events:**
  - Client: `session.update`, `input_audio_buffer.append`, `.commit`, `.clear`, `conversation.item.create`, `conversation.item.truncate`, `response.create`, `response.cancel`.
  - Server: `session.created/updated`, `input_audio_buffer.speech_started/stopped/committed`, `response.created`, `response.output_audio.delta`, `response.output_audio.done`, `response.output_audio_transcript.delta/done`, `response.function_call_arguments.delta`, `response.done` (status may be `cancelled`), `rate_limits.updated`, `error`.
- **Tools:** `session.tools = [{type:"function", name, description, parameters}]`, `tool_choice`. Returning results (`conversation.item.create` with `function_call_output`, then `response.create`) is the standard pattern but **UNCONFIRMED** in pages read.
- **Limits:** 60 min max session. Rate limits by tier: Build 400 RPM / 200k TPM, up to Grow 20k RPM / 15M TPM.
- **Pricing snapshot (USD / 1M tokens, audio in / out / cached):** 2.1 and 2: 32 / 64 / 0.40; text 4 / 24. 2.1-mini and mini: audio 10 / 20 / 0.30; text 0.60 / 2.40.
- **UNCONFIRMED:** exact `usage` fields in `response.done` (needed for cost; verify on first live call), Hindi / Indic language support statement (none found; test empirically, which is the point of this tool).

## 2. Google Gemini Live (native audio)

- **Models (Gemini Developer API):** `gemini-3.8-live` (default, "New"), `gemini-3.8-live-extended-thinking`, `gemini-3.1-flash-live-preview` (legacy), `gemini-2.5-flash-native-audio-preview-12-2025`. Also `gemini-3.5-live-translate-preview`, `gemini-3.5-transcribe-live` (not used). Docs say the Live API is "in preview"; shutdown dates not confirmed.
- **Connection:** WebSocket `BidiGenerateContent` (path `/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent`). Full host and raw API-key query form are **UNCONFIRMED**, so we use the official `@google/genai` SDK (`ai.live.connect`) server-side. Ephemeral tokens exist but are not needed because the backend proxies.
- **Setup (first message, wait for `setupComplete`):** `model`, `generationConfig.responseModalities:["AUDIO"]` (native-audio is AUDIO only), voice via `speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName` (placement under `generationConfig` is inferred, **verify**), `systemInstruction`, `inputAudioTranscription`, `outputAudioTranscription`, `realtimeInputConfig.automaticActivityDetection` (`startOfSpeechSensitivity`, `endOfSpeechSensitivity`, `prefixPaddingMs`, `silenceDurationMs`, `disabled`), `activityHandling` (`START_OF_ACTIVITY_INTERRUPTS` default, or `NO_INTERRUPTION`), `sessionResumption`, `contextWindowCompression`.
- **Language:** native-audio models do **not** accept an explicit language code. The model auto-detects and can switch mid-conversation. We steer it via the shared system prompt. `inputAudioTranscription.languageCodes` is only a transcription hint. This is an unavoidable fairness difference and is documented in the report.
- **Audio:** input raw PCM16 LE **16 kHz** (`audio/pcm;rate=16000`); output PCM16 **24 kHz**.
- **Client messages:** `realtimeInput.audio`, `realtimeInput.audioStreamEnd` (when the stream pauses, automatic VAD only), `activityStart/End` (manual VAD), `realtimeInput.text`, `clientContent`, `toolResponse`.
- **Server messages:** `setupComplete`, `serverContent` {`modelTurn.parts[].inlineData` (audio), `inputTranscription`, `outputTranscription`, `interrupted`, `generationComplete`, `turnComplete`}, `toolCall`, `toolCallCancellation`, `goAway`, `sessionResumptionUpdate`, `usageMetadata` (per-modality token counts).
- **Limits:** audio-only sessions about 15 min (**UNCONFIRMED**, text was truncated); use `sessionResumption` for long live sessions. Benchmark turns use short fresh sessions anyway.
- **Tools:** `toolCall` then `toolResponse` matched by id. Async `NON_BLOCKING` only on 3.1+.
- **Voices:** same list as Gemini TTS (e.g. Kore). Hindi (`hi`), bn, mr, ta, te, gu, kn, ml, pa, ur and more are listed (docs disagree: 70 vs 99 languages).
- **Pricing snapshot (USD / 1M tokens):** 3.8 Live: audio in 3.00, audio out 12.00; text 0.75 / 4.50. 2.5 native audio: audio 3.00 / 12.00, text 0.50 / 2.00. Free tier exists for 3.8 Live, so free-tier runs may be rate-limited. Audio tokens per second for 3.8 **UNCONFIRMED**; cost uses `usageMetadata` counts from the response, not an assumed rate.

## 3. Sarvam AI (cascaded: STT, then LLM, then TTS)

Sarvam has **no public streaming speech-to-speech endpoint**. We build the cascade ourselves and label it "cascaded" everywhere in the UI and report.

### 3a. STT: `saaras:v4` over realtime WebSocket

- `wss://api.sarvam.ai/speech-to-text-realtime/ws` with header `api-subscription-key: <KEY>`.
- **Query params:** `language_code` (**required**: `hi-IN`, `en-IN`, `ta-IN`, `mr-IN`, `bn-IN`, … or `auto`), `model=saaras:v4`, `stream_type` (`fast` | `balanced` default | `simulated`), `mode` (`transcribe` | `translate` | `verbatim` | `translit` | `codemix`; applies to the **final** transcript only), `endpointing` (`vad` default | `manual`), `encoding` (`linear16`), `sample_rate` (`16000` default or `8000`), `threshold` (0.3), `silence_duration_ms` (1000), `prefix_padding_ms` (300), `min_speech_duration_ms` (250), `keyterms` (JSON array, v4 only).
- **Client frames (JSON):** `{"event":"audio_input","audio":"<base64 PCM16 16k>"}` (about 100 ms chunks, max 500 ms), `flush`, `config.update`, `end`, `ping`. `speech_start` / `speech_end` only in manual mode.
- **Server events:** `session.begin`, `vad.speech_start`, `vad.speech_end`, `transcript.partial`, `transcript.final` (with `language`, `language_confidence` when `auto`), `config.updated`, `pong`, `session.end` (`audio_duration_s` is the billed quantity), `error`.
- **Close codes:** 1003 (bad key, quota, rate limit), 1008 (60 s no audio), 1011 (retry with backoff), 4000 (invalid param).
- **Hinglish:** `hi-IN` + `mode=codemix` (English words in Latin, Indic in Devanagari) or `auto`. Docs do not say which is better, so we make it a config option and test both.

### 3b. LLM: Sarvam chat (OpenAI-compatible)

- `POST https://api.sarvam.ai/v1/chat/completions`, header `api-subscription-key` or `Authorization: Bearer`. SSE with `stream:true`; text in `choices[0].delta.content`, `[DONE]` terminator, usage on the final chunk.
- Models: **`sarvam-105b-conversations`** (32K context, reasoning always off, the docs' recommendation for voice, our default) and `sarvam-105b` (128K, reasoning default `low`; set `reasoning_effort: null` for latency). `sarvam-30b` removed Aug 2026.
- Beware: reasoning tokens count toward `max_tokens` and can yield empty output with `finish_reason:"length"`.

### 3c. TTS: Bulbul over WebSocket

- `wss://api.sarvam.ai/text-to-speech/ws?model=bulbul:v4-flash` (or `bulbul:v3`, the default if omitted). Header `Api-Subscription-Key`. The key cannot go in the query string.
- Send `{"type":"config","data":{language_code, speaker, pace, speech_sample_rate, output_audio_codec, min_buffer_size, max_chunk_length, ...}}` first, then `{"type":"text","data":{"text":"..."}}` per sentence, then `{"type":"flush"}`. Optional `send_completion_event=true` emits a `final` event after each flush.
- Output: `{"type":"audio","data":{"content_type","audio":"<base64>"}}` (JSON, not binary). Set `output_audio_codec:"linear16"` and `speech_sample_rate:"24000"` so output is raw PCM16 24 kHz like the other providers (no MP3 decode).
- Languages (11): bn, en, gu, hi, kn, ml, mr, od, pa, ta, te (`-IN`). Speakers: v3 has 37 named (default `shubh`, also `ritu`, `priya`, `kavya`, …); **v4-flash uses 200+ persona IDs** like `ritu_hi_customer`, and `shubh` is invalid there (full catalog on the Voices page, **not read**).
- Max 2,500 chars per text message (under 500 recommended). Idle connection closes after 60 s.

### 3d. Pricing snapshot (INR, ex-GST) and limits

- STT: ₹0.49/min pay-as-you-go. TTS: v4-flash ₹2.00 per 1,000 chars; v3 ₹3.00. LLM `sarvam-105b`: ₹10 in / ₹0.25 cached / ₹25 out per 1M tokens (introductory, through end 2026). **CONFLICT:** the Aug 2026 changelog cites a higher rate (₹29.28 / ₹10.98 / ₹73.2), so verify in the dashboard. `pricing.json` carries a currency per entry plus an editable INR to USD rate.
- Concurrency on pay-as-you-go: 20 STT WebSockets, 60 TTS WebSockets, 60 LLM req/min. The runner must respect these (Sarvam concurrency cap default 4 test cases at once). Space new WS connections about 300 ms apart.

### 3e. Sarvam Voice Agents (not built)

Managed dashboard product (indus.sarvam.ai/samvaad) at about ₹3.50/min end to end. It has a management API (deployments, campaigns, analytics) and SDK-based real-time sessions, but the WebSocket interface has no documented URL or message format. **Not used**; revisit if you ask.

---

## Open verification list (resolved at adapter milestones, needs real keys)

1. OpenAI `response.done.usage` shape; function-result return shape; Hindi quality.
2. Gemini: `speechConfig` placement, session length cap, behavior of `silenceDurationMs` default.
3. Sarvam: whether `flush` is honored in VAD mode; Odia code (`or-IN` STT vs `od-IN` TTS); LLM price conflict; v4-flash speaker catalog.

## M2 status: OpenAI adapter (written against the docs, verified only against a fake server)

Implemented in `server/src/providers/openai.ts`. Assumptions to confirm with the first real call (set `DEBUG_USAGE=1` to log the raw usage object):

- `response.done.response.usage` shape (`input_token_details.audio_tokens`, `cached_tokens_details.audio_tokens`, `output_token_details.*`) is assumed from the standard Realtime schema. If a field is missing, cost shows "unknown" rather than a wrong number.
- Input transcription event names (`conversation.item.input_audio_transcription.delta/completed`) and `input_audio_buffer.committed` carrying `item_id`.
- `reasoning.effort` is NOT sent by default (accepted values unconfirmed). Set `OPENAI_REASONING_EFFORT` to pin it for fairness once you know the allowed value.
- Truncation on barge-in uses an estimate of audio actually played (min of received audio and wall time), because the server cannot see browser playback.
- Function-call results are not returned yet (tool calling lands with the test suite, M6).

## M3 status: Gemini adapter (verified only against a fake server driven by the real SDK)

Implemented in `server/src/providers/gemini.ts` with `@google/genai` 3.6.1 (types read from the installed SDK, which settled several earlier open items).

- **Resolved:** `speechConfig` is a top-level field of the SDK's `LiveConnectConfig`; the SDK puts it in the wire message (test asserts the wire format). The SDK builds the WebSocket URL and key handling itself, so the unconfirmed raw host no longer matters.
- **Resumption:** `sessionResumption` handles are stored and reused on reconnect (up to 2 attempts), so a dropped socket keeps context.
- **Interrupt button is client-side only.** The Live API has no cancel-response message. Speaking over the agent (barge-in) is handled by the server (`interrupted`). The button mutes locally, closes the turn and drops the server's remainder, so its "stop time" is about 0 ms and is NOT comparable to OpenAI's or to barge-in. Compare interruption using barge-in tests.
- **Push-to-talk** uses manual activity (`activityStart` on first audio, `activityEnd` on release) with automatic VAD disabled.
- **Turn close timing:** `turnComplete` can arrive only after the audio would have finished playing (docs: model assumes real-time playback), so turn metrics appear late. TTFB / total latency use audio arrival time, not `turnComplete`.
- **UNCONFIRMED, verify on first live call (`DEBUG_USAGE=1` logs raw usage):** whether `usageMetadata` is per response or cumulative for the session. The adapter keeps the latest report per turn and waits up to 400 ms after `turnComplete` for it. If it turns out cumulative, per-turn cost will be overstated until we subtract the previous report.
- **Not sent by default:** `thinkingConfig` (opt in with `GEMINI_THINKING_LEVEL=minimal|low|medium|high`; allowed levels depend on the model), VAD sensitivities (left at the server default), transcription language hints (the shared system prompt carries the language).
- On a barge-in, the user's interrupting speech transcript may be attributed to the interrupted turn (the API does not tag transcripts to turns).

## M4 status: Sarvam cascade (verified only against fake STT / LLM / TTS servers)

Implemented in `server/src/providers/sarvam.ts`. The "model" in the UI is a preset `stt + llm + tts` (e.g. `saaras:v4 + sarvam-105b-conversations + bulbul:v3`); cost is priced per component from `config/pricing.json`.

- **Streaming path:** mic (16 kHz, batched into 100 ms frames) -> Saaras realtime WebSocket -> on `transcript.final` -> Sarvam chat SSE -> sentence chunker -> one TTS `text` + `flush` per sentence -> raw PCM 24 kHz. A test proves the first sentence reaches TTS while the LLM is still generating. Both sockets are opened at session start and kept alive with pings (they close after 60 s idle).
- **Metrics:** marks `stt_final`, `llm_first_token`, `tts_first_byte` are shown relative to T0 in the UI. Turns end when the LLM is done and every flush has a completion event (`send_completion_event=true`).
- **Barge-in:** a cascade has no server-side interruption, so the adapter stops itself when STT reports `vad.speech_start` during a reply (abort LLM, drop TTS socket, pre-open a new one). Its interrupt time therefore includes STT VAD detection delay; that is real cascade behavior, not a bug.
- **Billing estimate:** STT seconds = audio streamed to STT for the turn (continuous mic silence is billed too); TTS = characters spoken; LLM = tokens from the final SSE chunk.
- **UNCONFIRMED, verify on the first live call (`DEBUG_USAGE=1` logs raw LLM usage):**
  1. Whether `output_audio_codec: "linear16"` returns raw PCM or WAV-wrapped chunks (the adapter strips a RIFF header if present, and errors clearly on MP3/Opus/etc.).
  2. That manual-endpointing `speech_end` triggers a `transcript.final` (push-to-talk relies on it).
  3. `bulbul:v4-flash` speaker ids: the adapter maps `ritu` to `ritu_hi_customer` (pattern from the docs' examples). Not guaranteed to exist for every language; override with `SARVAM_TTS_SPEAKER`. The `bulbul:v3` preset uses plain speaker names that the docs list, so it is the safe default.
  4. LLM usage field names (`prompt_tokens`, `completion_tokens`, `prompt_tokens_details.cached_tokens`) are assumed from the OpenAI-compatible format.
  5. Hinglish: `hi-en` uses `hi-IN` + `mode=codemix` (set `SARVAM_STT_LANGUAGE=auto` to test auto-detect).
- **Not done:** `reasoning_effort` is sent as `null` for `sarvam-105b` (to cut latency) but omitted for `-conversations`. Sarvam LLM prices conflict between the pricing page and the changelog; check your dashboard.

## M6 status: tool calling and the benchmark runner (verified only against fakes)

- **OpenAI:** `session.tools` + `tool_choice: auto`. A `function_call` item ends the first response; the turn is kept open, `function_call_output` is sent, then `response.create` once the first response is done. Usage of both responses is summed into one turn. UNCONFIRMED against the real API: the `function_call_output` item shape and whether the follow-up needs `response.create` (assumed from the Realtime docs).
- **Gemini:** `tools: [{functionDeclarations}]` in setup; `toolCall` is answered with `toolResponse`. UNCONFIRMED: whether `turnComplete` arrives once (after the answer) or also before the tool call; the adapter assumes once.
- **Sarvam:** no tool calling (OpenAI-compatible `tools` on the chat endpoint is not confirmed in the docs read). Tool cases show as `unsupported` for it.
- **Reference T0 for clips:** computed offline with the energy endpointer (identical for all providers) and applied before streaming; barge-in clips use their own speech start/end.
- **Per-provider concurrency caps** (editable in `server/src/bench/runner.ts`): mock 8, OpenAI 4, Gemini 4, Sarvam 4 (Sarvam pay-as-you-go allows 20 STT / 60 TTS WebSockets and 60 LLM requests per minute, so large Sarvam batches may still hit the LLM limit; failures are retried with backoff and counted).

## First live checks (2026-11-24, real keys)

- **Gemini (verified live):** `gemini-3.8-live` (and 2.5 native-audio, 3.1 live preview) are listed by the models API. The Live WebSocket returns **HTTP 404 on the SDK's default `v1beta`** path and only connects on **`v1alpha`**; the adapter now uses `v1alpha` (override with `GEMINI_API_VERSION`). One real turn through the benchmark runner worked: heard text exact, reply correct, TTFB about 1.2 s, audio arrives faster than real time (total_ms is arrival time, not playback). The raw `usageMetadata` was a single message `{promptTokenCount, responseTokenCount, totalTokenCount, promptTokensDetails[TEXT, AUDIO], responseTokensDetails[AUDIO], thoughtsTokenCount}`: field names match the adapter. Whether usage is per response or cumulative across turns still needs a multi-turn check.
- **OpenAI (not verified):** the supplied key is rejected by the API with HTTP 401 `invalid_organization` ("You do not have access to the organization tied to the API key"). That is an account/key problem: create a new key in an organization and project you belong to. Nothing in the adapters could be confirmed against the real Realtime API yet.
- **Sarvam (not verified):** no key was set.
