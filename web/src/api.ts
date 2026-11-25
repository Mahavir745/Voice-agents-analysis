/** Shared-password support: only used when the server has APP_PASSWORD set. */
export function getPassword(): string {
  try {
    return sessionStorage.getItem('pw') ?? '';
  } catch {
    return '';
  }
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = { ...(init.headers as Record<string, string>), 'x-app-password': getPassword() };
  let res = await fetch(path, { ...init, headers });
  if (res.status === 401) {
    const pw = window.prompt('This server requires a password:') ?? '';
    try {
      sessionStorage.setItem('pw', pw);
    } catch {
      /* ignore */
    }
    res = await fetch(path, { ...init, headers: { ...headers, 'x-app-password': pw } });
  }
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return (await res.json()) as T;
}

export function wsUrl(): string {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const pw = getPassword();
  return `${proto}://${location.host}/ws/session${pw ? `?pw=${encodeURIComponent(pw)}` : ''}`;
}

export function compareWsUrl(): string {
  return wsUrl().replace('/ws/session', '/ws/compare');
}

/** Upload a prepared 16 kHz WAV as a reusable clip. */
export async function uploadClip(name: string, wav: Uint8Array): Promise<void> {
  const call = (pw: string) =>
    fetch(`/api/clips?name=${encodeURIComponent(name)}`, {
      method: 'POST',
      headers: { 'content-type': 'audio/wav', 'x-app-password': pw },
      body: new Blob([wav as BlobPart], { type: 'audio/wav' }),
    });
  const res = await call(getPassword());
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `upload failed (${res.status})`);
  }
}

/** Fetches a file with the password header (plain links cannot) and saves or opens it. */
export async function fetchBlob(path: string): Promise<Blob> {
  const res = await fetch(path, { headers: { 'x-app-password': getPassword() } });
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return res.blob();
}

export async function downloadFile(path: string, filename: string): Promise<void> {
  const url = URL.createObjectURL(await fetchBlob(path));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export async function openInNewTab(path: string): Promise<void> {
  const url = URL.createObjectURL(await fetchBlob(path));
  window.open(url, '_blank', 'noopener');
}
