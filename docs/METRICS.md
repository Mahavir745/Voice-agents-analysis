# METRICS.md: how every number is defined

All of this is computed from stored benchmark runs (`GET /api/metrics?batch=<id>`), by `server/src/metrics/`.

## Latency

- **T0 (reference speech end)** is the same for every provider.
  - Test clips: computed once, offline, with an energy endpointer over the clip (end of the last speech segment). The clip is streamed at real-time pace, so T0 is `stream start + speech end`.
  - Live mic: the shared server-side endpointer's speech end (last active frame, not the detection time).
  - Push-to-talk without a clip: the moment the commit is sent (`manual-commit`).
  - Each turn records which one was used (`t0Source`).
- **TTFB** = first reply audio byte received by our server minus T0. **Total** = last audio byte minus T0. These are arrival times at the server, not playback times.
- **Provider VAD silence** is aligned at 700 ms for all providers, but each provider's VAD adds its own delay on top of T0, and that delay is part of what is measured. A cascade (Sarvam) also pays STT final, LLM first token and TTS first byte; the breakdown marks are stored per turn.
- **Stop time (interruption)** = time from the barge-in (or Interrupt press) to the agent's last audio / `interrupted` event. Gemini's Interrupt button is client-side only (see PROVIDERS.md), so compare interruption using barge-in cases.
- **Aggregation:** medians are taken over repeats for each (case, turn) first, then the median of those across cases, so every case counts once. p95 is shown only with 20 or more turns.

## Accuracy (WER / CER)

- Compares what each provider reports it **heard** (`transcript_in`) with the text the clip was generated from (or the case's `reference`). For an interruption case, the second turn is scored against the interrupting clip's text.
- Caveat: OpenAI and Gemini transcripts are a side channel that is not guaranteed to match what the model actually processed. Sarvam's is its real STT output.
- **Normalization (strict):** Unicode NFC; lowercase; punctuation and symbols removed (including the danda `।`); zero-width characters removed; nukta removed (क़ = क); chandrabindu = anusvara; Indic digits mapped to ASCII. A provider that heard nothing scores 100%.
- **Lenient WER:** for Hinglish, where one transcript writes "ऑर्डर" and another "order". Both sides are reduced to a rough consonant skeleton. It forgives script and spelling differences and also hides vowel errors, so it is an upper bound on quality, never the headline number.
- Spoken digit words versus numerals ("four" vs "4") are not equated, so numbers cases can show WER from formatting alone.

## Reply language

Automatic screen on the reply transcript: script ranges, plus short function-word lists to separate Hindi from Marathi and Hinglish from English. Expected language is the case language (or `expectedReplyLanguage`). Hindi replies with English words count as correct for Hindi and Hinglish. A human can override it on the blind-rating page (next milestones).

## Tool calling

A turn is correct if the model called the expected tool with each expected argument (case-insensitive). Cases only make sense for providers whose adapter supports tools; others are `unsupported`, not failures.

## Errors

- **Turn error rate** = turns carrying a provider error. **Empty rate** = turns with no reply audio. **Failed runs** = runs that still failed after retries (with retry counts shown separately). Disconnect and reconnect events are recorded as turn errors.

## Cost

- Per turn from provider-reported usage times `config/pricing.json` (edit it freely; nothing is hardcoded). Unknown price or missing usage field shows as unknown, never as 0.
- **Cost per audio minute** = total cost of turns with known cost divided by the minutes of audio exchanged in those turns (input clip + reply). Sarvam's STT is billed for all audio streamed, silence included.
- Currency conversion (INR to USD) uses `fx.INR_per_USD` in the same file.

## Honest statistics

Every cell shows its sample size. Under 10 turns it is flagged "small n" and the report must not declare a winner. Under 3 repeats per case the medians are noisy. The mock provider's numbers mean nothing: its "transcripts" are placeholders.

## Recommendations (report and dashboard)

`server/src/report/recommend.ts`. A winner needs: at least two providers with data; at least 10 observations for each of the top two (5 for interruption); and either non-overlapping 95% bootstrap intervals (human scores; latency and WER medians over per-case medians) or, where no interval exists (cost, reliability, interruption), a minimum relative gap (20%, 50% with a 3-point absolute floor, 25%). Otherwise the call is "No winner" (nominal leader shown) or "Not enough data". Quality questions use blind human scores when at least two providers have them, else strict WER, and say so in the "Based on" column. "Best value" considers only providers within 0.5 points of the best human score when every provider has ratings.
