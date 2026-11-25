import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export const ROOT = path.resolve(import.meta.dirname, '../..');
const envPath = path.join(ROOT, '.env');
if (existsSync(envPath)) process.loadEnvFile(envPath);

export const HOST = process.env.HOST?.trim() || '127.0.0.1';
// SERVER_PORT wins locally; hosted platforms such as Render inject PORT.
export const PORT = Number(process.env.SERVER_PORT || process.env.PORT) || 8787;
export const APP_PASSWORD = process.env.APP_PASSWORD?.trim() || '';
export const DATA_DIR = path.join(ROOT, 'data');
export const AUDIO_DIR = path.join(DATA_DIR, 'audio');
export const CONFIG_DIR = path.join(ROOT, 'config');

/** Prices are editable config, re-read on every call so edits apply without a restart. */
export function readPricing(): unknown {
  return JSON.parse(readFileSync(path.join(CONFIG_DIR, 'pricing.json'), 'utf8'));
}

export function isLocalHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

/** Never returns key values, only whether each is configured. */
export function keyStatus(): Record<string, boolean> {
  return {
    openai: !!process.env.OPENAI_API_KEY,
    gemini: !!process.env.GEMINI_API_KEY,
    sarvam: !!process.env.SARVAM_API_KEY,
  };
}
