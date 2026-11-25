import type {
  MarkName,
  ProviderEvent,
  ProviderId,
  ProviderKind,
  SessionConfig,
} from '@bakeoff/shared';

/**
 * One adapter per provider. Canonical audio: sendAudioChunk takes PCM16 mono 16 kHz,
 * onAudioOut delivers PCM16 mono 24 kHz. Adapters resample at their own edge if the provider
 * needs another rate.
 */
export interface VoiceProvider {
  readonly id: ProviderId;
  readonly kind: ProviderKind;
  connect(cfg: SessionConfig): Promise<void>;
  sendAudioChunk(pcm16k: Int16Array): void;
  /** Manual turn commit (push-to-talk) / audioStreamEnd / flush. */
  endTurn(): void;
  /** Stop the agent now (cancel generation, drop queued audio). */
  interrupt(): void;
  onAudioOut(cb: (pcm24k: Int16Array) => void): void;
  onTranscriptIn(cb: (text: string, final: boolean) => void): void;
  onTranscriptOut(cb: (text: string, final: boolean) => void): void;
  onEvent(cb: (e: ProviderEvent) => void): void;
  /** Metrics emitter: provider-internal timestamps (performance.now() clock). */
  onMark(cb: (name: MarkName, tMs: number) => void): void;
  /** Answer a `tool_call` event (only adapters that support tools implement this). */
  sendToolResult?(id: string, name: string, output: unknown): void;
  /** Ask the agent to open the conversation without waiting for user audio. */
  startGreeting?(instruction: string): void;
  close(): Promise<void>;
}

export type ProviderFactory = () => VoiceProvider;
