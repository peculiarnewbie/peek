import type { Machine } from './hosted';
import type { View } from './views';

export interface Answer { t: string; why?: string; place?: string; view?: View; record?: unknown; again?: number | null }

export async function ask(m: Machine, provider: string, body: object, ms = 12000, signal?: AbortSignal): Promise<Answer> {
  const r = await fetch(`https://${m.host}/api/provider/${encodeURIComponent(provider)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...body, token: m.token }),
    cache: 'no-store',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms),
  });
  const answer: Answer = await r.json().catch(() => ({ t: 'error', why: `HTTP ${r.status}` }));
  if (answer.t === 'error') throw new Error(answer.why ?? 'it refused');
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return answer;
}
