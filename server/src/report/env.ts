import os from 'node:os';
import https from 'node:https';
import type { EnvInfo } from '@bakeoff/shared';
import type { Store } from '../db/store';
import { median } from '../metrics/stats';

/** Hosts whose reachability from this machine matters for the comparison. */
export const PROBE_HOSTS: Record<string, string> = {
  openai: 'api.openai.com',
  gemini: 'generativelanguage.googleapis.com',
  sarvam: 'api.sarvam.ai',
};

/** Milliseconds from starting a fresh HTTPS request to the first response byte (DNS + TCP + TLS + server). */
export type RequestTimer = (host: string, timeoutMs: number) => Promise<number>;

export const httpsTimer: RequestTimer = (host, timeoutMs) =>
  new Promise((resolve, reject) => {
    const start = performance.now();
    // HEAD / with no credentials: nothing about the user or the app is sent.
    const req = https.request(
      { host, path: '/', method: 'HEAD', agent: false, timeout: timeoutMs },
      (res) => {
        res.resume();
        resolve(performance.now() - start);
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });

/** Median of several fresh round trips per host (the first, cold attempt is discarded). */
export async function probeNetwork(
  timer: RequestTimer = httpsTimer,
  attempts = 4,
): Promise<NonNullable<EnvInfo['network']>['rtt']> {
  const out: NonNullable<EnvInfo['network']>['rtt'] = {};
  await Promise.all(
    Object.entries(PROBE_HOSTS).map(async ([id, host]) => {
      const samples: number[] = [];
      let error: string | undefined;
      for (let i = 0; i < attempts; i++) {
        try {
          const t = await timer(host, 5000);
          if (i > 0) samples.push(t); // skip the cold-cache first attempt
        } catch (e) {
          error = e instanceof Error ? e.message : String(e);
        }
      }
      const m = median(samples);
      out[id] = {
        host,
        medianMs: m == null ? null : Math.round(m),
        ...(m == null && error ? { error } : {}),
      };
    }),
  );
  return out;
}

/**
 * Approximate location from the machine's public IP. Opt-in only: it contacts ipinfo.io, which
 * sees this machine's IP. The IP address itself is discarded; only country/region/city/org stay.
 */
export async function lookupLocation(
  fetchFn: typeof fetch = fetch,
): Promise<NonNullable<EnvInfo['network']>['location']> {
  const res = await fetchFn('https://ipinfo.io/json', { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`Location lookup failed (HTTP ${res.status})`);
  const j = (await res.json()) as Record<string, string | undefined>;
  return { country: j.country ?? '', region: j.region ?? '', city: j.city ?? '', org: j.org ?? '' };
}

export function staticEnv(appVersion: string): Omit<EnvInfo, 'network'> {
  return {
    generatedAt: new Date().toISOString(),
    app: { version: appVersion },
    // No hostname, user name, IP or paths: reports get shared.
    os: {
      platform: os.platform(),
      release: os.release(),
      arch: os.arch(),
      cpus: os.cpus().length,
      node: process.version,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    },
  };
}

const KEY = 'env_probe';

export function saveProbe(store: Store, network: NonNullable<EnvInfo['network']>): void {
  store.setSetting(KEY, JSON.stringify(network));
}

export function readEnv(store: Store, appVersion: string): EnvInfo {
  const raw = store.getSetting(KEY);
  return {
    ...staticEnv(appVersion),
    network: raw ? (JSON.parse(raw) as EnvInfo['network']) : null,
  };
}
