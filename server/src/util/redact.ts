const SECRET_ENV = ['OPENAI_API_KEY', 'GEMINI_API_KEY', 'SARVAM_API_KEY', 'APP_PASSWORD'];
const GENERIC = [/sk-[A-Za-z0-9_-]{20,}/g, /AIza[0-9A-Za-z_-]{35}/g, /\bsk_[A-Za-z0-9_]{16,}/g];

/** Strip any secret (exact env values or key-shaped strings) from text before logging. */
export function redact(text: string, env: NodeJS.ProcessEnv = process.env): string {
  let out = text;
  for (const name of SECRET_ENV) {
    const v = env[name];
    if (v && v.length >= 6) out = out.split(v).join('[REDACTED]');
  }
  for (const re of GENERIC) out = out.replace(re, '[REDACTED]');
  return out;
}

export function safeError(e: unknown): string {
  return redact(e instanceof Error ? e.message : String(e));
}
