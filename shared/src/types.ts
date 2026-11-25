export type ProviderId = 'mock' | 'openai' | 'gemini' | 'sarvam';
export type ProviderKind = 'native-s2s' | 'cascaded' | 'mock';

export interface SessionConfig {
  provider: ProviderId;
  model: string;
  voice: string;
  /** BCP-47-ish short code, e.g. "hi", "en", "ta" */
  language: string;
  systemPrompt: string;
  /** "server" = provider/server VAD decides turn end; "push-to-talk" = client commits. */
  vad: 'server' | 'push-to-talk';
  /** Silence needed to end a turn, aligned across providers for fairness. */
  silenceMs: number;
  /** Optional provider-side microphone cleanup. Browser capture has its own matching controls. */
  noiseReduction?: 'off' | 'browser' | 'near_field' | 'far_field';
  /** When set, the agent speaks this opening instruction immediately after connecting. */
  initialGreeting?: string;
  /** Offer the fake `get_weather` tool to the model (tool-calling test cases only). */
  tools?: boolean;
}

/** Named timestamps a provider may report (ms, performance.now() clock of the server). */
export type MarkName = 'provider_speech_end' | 'stt_final' | 'llm_first_token' | 'tts_first_byte';

/** Provider-reported consumption for one turn. All fields optional; each adapter fills what it knows. */
export interface Usage {
  audioInTokens?: number;
  audioOutTokens?: number;
  textInTokens?: number;
  textOutTokens?: number;
  /** Input tokens served from cache (billed at the cached rate). */
  cachedInTokens?: number;
  /** Cascade providers bill by duration / characters instead of tokens. */
  audioInSeconds?: number;
  ttsChars?: number;
  llmInTokens?: number;
  llmOutTokens?: number;
  llmCachedInTokens?: number;
}

export type ProviderEvent =
  | { type: 'usage'; usage: Usage }
  | { type: 'speech_start' }
  | { type: 'speech_end' }
  | { type: 'turn_complete' }
  | { type: 'interrupted' }
  | { type: 'tool_call'; id: string; name: string; args: unknown }
  | { type: 'reconnect'; attempt: number }
  | { type: 'error'; message: string; code?: string; fatal: boolean };

export interface TurnMetrics {
  turnIndex: number;
  provider: ProviderId;
  model: string;
  /** Reference speech end -> first audio byte received by the server. */
  ttfbMs: number | null;
  /** Reference speech end -> last audio byte received. */
  totalMs: number | null;
  replyAudioMs: number;
  /** Time from barge-in / interrupt request to the agent actually stopping. */
  interruptMs: number | null;
  /** Provider-reported marks relative to the reference speech end, e.g. stt_final. */
  breakdown: Partial<Record<MarkName, number>>;
  /** How the reference speech end (t0) was determined. */
  t0Source: 'endpointer' | 'manual-commit' | 'file-reference' | 'none';
  interrupted: boolean;
  emptyResponse: boolean;
  error: string | null;
  usage: Usage | null;
  /** Tools the model called this turn (the runner answers them with the fake implementation). */
  toolCalls: { name: string; args: unknown }[];
  /** Estimate from config/pricing.json (converted to USD); null if usage or price is unknown. */
  costUsd: number | null;
  transcriptIn: string;
  transcriptOut: string;
  inputAudioFile: string | null;
  outputAudioFile: string | null;
}

/** Server -> browser JSON messages. Audio goes as binary frames (PCM16 mono 24 kHz LE). */
export type ServerMsg =
  | { type: 'ready'; sessionId: string }
  | { type: 'transcript_in'; text: string; final: boolean }
  | { type: 'transcript_out'; text: string; final: boolean }
  | { type: 'provider_event'; event: ProviderEvent }
  | { type: 'turn_metrics'; metrics: TurnMetrics }
  | { type: 'clear_playback' }
  | { type: 'error'; message: string; fatal: boolean };

/** Browser -> server JSON messages. Mic audio goes as binary frames (PCM16 mono 16 kHz LE). */
export type ClientMsg =
  | { type: 'start'; config: SessionConfig }
  | { type: 'end_turn' }
  | { type: 'interrupt' }
  | { type: 'stop' };

/** A reusable input clip (PCM16 mono 16 kHz WAV stored under data/audio). */
export interface ClipInfo {
  id: string;
  name: string;
  /** File name under /api/audio/. */
  file: string;
  durationMs: number;
  /** Reference speech end (ms) computed offline, identical for every provider. */
  speechEndMs: number | null;
}

/** Side-by-side: browser -> server. Mic audio is binary (PCM16 mono 16 kHz), same as ClientMsg. */
export type CompareClientMsg =
  | { type: 'start'; configs: SessionConfig[] }
  | { type: 'play_clip'; clipId: string }
  | { type: 'end_turn' }
  | { type: 'interrupt' }
  | { type: 'stop' };

/** Side-by-side: server -> browser. Reply audio is NOT streamed; each turn's WAV is fetched for per-column playback. */
export type CompareServerMsg =
  | { type: 'channel'; channel: number; msg: ServerMsg }
  | { type: 'compare_ready'; ok: boolean[]; groupId: string }
  | {
      type: 'playback';
      state: 'started' | 'progress' | 'done' | 'error';
      ms?: number;
      totalMs?: number;
      message?: string;
    };

// ---- Test suite ----------------------------------------------------------------------------

export interface CaseTurn {
  /** What the user says (also the reference transcript for WER unless `reference` is given). */
  text: string;
  reference?: string;
}

export interface TestCaseSpec {
  id: string;
  category: string;
  /** Language of the user's speech: en, hi, hi-en, ta, mr, bn. */
  language: string;
  turns: CaseTurn[];
  expectedIntent: string;
  notes?: string;
  /** Language the reply should be in (defaults to `language`). */
  expectedReplyLanguage?: string;
  expectTool?: { name: string; args?: Record<string, string> };
  /** A second clip spoken over the agent's reply, `afterMs` after the reply starts. */
  interrupt?: { text: string; afterMs: number };
  /** Hints for audio generation only. */
  tts?: { pace?: number };
  degrade?: { noiseSnrDb?: number; lowMic?: boolean };
}

export interface TestCaseInfo extends TestCaseSpec {
  source: 'builtin' | 'custom';
  /** Per-turn: is there an audio clip? `interrupt` is null when the case has none. */
  audio: { turns: boolean[]; interrupt: boolean | null };
}

export interface BenchTarget {
  provider: ProviderId;
  model: string;
  voice: string;
}

export interface BenchConfig {
  caseIds: string[];
  targets: BenchTarget[];
  /** Each case is run this many times per provider; medians are reported (default 3). */
  repeats: number;
  vad: 'server' | 'push-to-talk';
  silenceMs: number;
  systemPrompt: string;
  /** Max runs in flight overall (per-provider caps also apply). */
  concurrency: number;
  maxRetries: number;
  turnTimeoutMs?: number;
}

export type RunStatus = 'pending' | 'running' | 'done' | 'failed' | 'cancelled' | 'unsupported';

export interface BenchRunInfo {
  id: string;
  caseId: string;
  provider: ProviderId;
  model: string;
  repeat: number;
  status: RunStatus;
  attempts: number;
  error: string | null;
  turns: TurnMetrics[];
}

export interface BenchProgress {
  id: string;
  status: 'running' | 'done' | 'cancelled';
  total: number;
  done: number;
  failed: number;
  unsupported: number;
  running: number;
  perProvider: Record<
    string,
    {
      total: number;
      done: number;
      failed: number;
      unsupported: number;
      retries: number;
      turnErrors: number;
    }
  >;
  recentErrors: string[];
  startedAt: string;
}

// ---- Metrics summary -----------------------------------------------------------------------

/** Aggregated results for one provider within one slice (overall, a category, or a language). */
export interface MetricsCell {
  /** Scored provider replies (turns). */
  turns: number;
  /** Distinct (case, turn) groups; each group is medianed over its repeats first. */
  groups: number;
  /** Fewest repeats seen for any group. Medians need 3 or more to mean much. */
  minRepeats: number;
  runsTotal: number;
  runsFailed: number;
  runsUnsupported: number;
  ttfbMedianMs: number | null;
  /** Only reported with 20 or more turns. */
  ttfbP95Ms: number | null;
  totalMedianMs: number | null;
  werMedian: number | null;
  cerMedian: number | null;
  /** Lenient script-insensitive WER (Hinglish); an upper bound on quality. */
  werTranslitMedian: number | null;
  werN: number;
  langCorrectRate: number | null;
  langN: number;
  toolCorrectRate: number | null;
  toolN: number;
  /** Share of turns that carried a provider error. */
  errorRate: number | null;
  /** Share of turns with no reply audio. */
  emptyRate: number | null;
  interruptMedianMs: number | null;
  interruptN: number;
  costPerTurnUsd: number | null;
  /** Turns with a known cost (cost is "unknown" when a price or usage field is missing). */
  costN: number;
  /** Total cost / total minutes of audio exchanged (input + reply). */
  costPerAudioMinuteUsd: number | null;
  /** True once there are 10 or more turns: below that no winner should be declared. */
  enough: boolean;
}

export interface MetricsSummary {
  batchId: string | null;
  generatedAt: string;
  overall: Record<string, MetricsCell>;
  byCategory: Record<string, Record<string, MetricsCell>>;
  byLanguage: Record<string, Record<string, MetricsCell>>;
  notes: string[];
}

// ---- Blind human rating --------------------------------------------------------------------

export const RATING_CRITERIA = [
  'naturalness',
  'pronunciation',
  'correctness',
  'instructionFollowing',
  'emotionalFit',
] as const;
export type RatingCriterion = (typeof RATING_CRITERIA)[number];

export const RATING_LABELS: Record<RatingCriterion, string> = {
  naturalness: 'Naturalness of voice',
  pronunciation: 'Pronunciation / accent (Hindi, Indian names)',
  correctness: 'Correctness of the answer',
  instructionFollowing: 'Instruction following',
  emotionalFit: 'Emotional appropriateness',
};

/** One anonymous reply. Nothing here identifies the provider (tokens and URLs are opaque). */
export interface RatingOption {
  token: string;
  label: string;
  audioUrl: string;
  transcript: string | null;
}

export interface RatingItem {
  key: string;
  category: string | null;
  language: string | null;
  /** What the user asked (benchmark items); null for live side-by-side items. */
  question: string | null;
  expectedIntent: string | null;
  notes: string | null;
  inputUrl: string;
  options: RatingOption[];
}

export type RatingScores = Record<RatingCriterion, number> & { wrongLanguage?: boolean };

export interface RatingSubmit {
  rater: string;
  itemKey: string;
  /** Scores per option token, each criterion 1 to 5. */
  scores: Record<string, RatingScores>;
  bestToken: string;
  note?: string;
}

/** Revealed only after a rating is submitted. */
export interface RatingReveal {
  token: string;
  label: string;
  provider: ProviderId;
  model: string;
  ttfbMs: number | null;
  totalMs: number | null;
  costUsd: number | null;
}

export interface RatingProgress {
  rated: number;
  total: number;
}

export interface HumanCell {
  /** Rated replies (one rating of one reply by one rater). */
  ratings: number;
  raters: number;
  items: number;
  /** Mean 1-5 score per criterion, and the mean of all five. */
  mean: Record<RatingCriterion, number | null>;
  overallMean: number | null;
  /** 95% bootstrap confidence interval of the overall mean. */
  overallCi: [number, number] | null;
  /** Times picked best, and the share of the items this provider appeared in. */
  bestPicks: number;
  bestRate: number | null;
  /** Share of ratings where the rater flagged the reply language as wrong. */
  wrongLanguageRate: number | null;
  /** True from 10 ratings: below that no winner should be declared. */
  enough: boolean;
}

export interface HumanSummary {
  batchId: string | null;
  overall: Record<string, HumanCell>;
  byCategory: Record<string, Record<string, HumanCell>>;
  byLanguage: Record<string, Record<string, HumanCell>>;
}

// ---- Results dashboard and report ---------------------------------------------------------

export interface EnvInfo {
  generatedAt: string;
  app: { version: string };
  os: {
    platform: string;
    release: string;
    arch: string;
    cpus: number;
    node: string;
    timezone: string;
  };
  /** Optional, recorded on request: round-trip time to each provider's API host. */
  network: {
    probedAt: string;
    rtt: Record<string, { host: string; medianMs: number | null; error?: string }>;
    /** Approximate location, only if the user asked for the lookup (the IP address is not stored). */
    location: { country: string; region: string; city: string; org: string } | null;
  } | null;
}

export type RecStatus = 'winner' | 'inconclusive' | 'insufficient';

export interface Recommendation {
  id: string;
  title: string;
  /** What the call rests on, e.g. "human overall score (Hindi)" or "median TTFB". */
  basis: string;
  status: RecStatus;
  /** Set only when `status` is "winner". */
  winner: string | null;
  /** Nominal front-runner (shown for "inconclusive"; null when there is not enough data). */
  leader: string | null;
  detail: string;
  values: { provider: string; display: string; n: number }[];
}

export interface ResultsPayload {
  batchId: string | null;
  generatedAt: string;
  /** True for the sample report: every number in it is made up. */
  synthetic: boolean;
  providers: { id: string; label: string; kind: string }[];
  setup: {
    cases: number;
    turns: number;
    repeats: number | null;
    vad: string | null;
    silenceMs: number | null;
    systemPrompt: string | null;
    models: Record<string, string[]>;
  };
  metrics: MetricsSummary;
  human: HumanSummary;
  /** Raw time-to-first-audio values per provider (ms) for the latency chart. */
  latency: Record<string, number[]>;
  recommendations: Recommendation[];
  env: EnvInfo;
}
