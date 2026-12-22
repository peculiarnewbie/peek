// What every channel of the registry uses.
import { Buffer } from 'node:buffer';
import { timingSafeEqual } from 'node:crypto';

export type Artifact = { version: number; size: number; sha256: string };

export const certificate = 'fc89805e98dfdbfc77db09616a3868b48aee646cc3488f3cf052cd16b7c6dfa8';

export const headers = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'Referrer-Policy': 'no-referrer',
};

export function problem(status: number, message: string) {
  return new Response(message, { status, headers });
}

export function valid(item: Artifact, limit: number) {
  return item && Number.isInteger(item.version) && item.version > 0 && item.version <= 2100000000 &&
    Number.isInteger(item.size) && item.size > 0 && item.size <= limit &&
    typeof item.sha256 === 'string' && /^[a-f0-9]{64}$/.test(item.sha256);
}

export function authorized(request: Request, secret: string) {
  if (!secret) return false;
  const expected = Buffer.from('Bearer ' + secret);
  const received = Buffer.from(request.headers.get('authorization') ?? '');
  return received.length === expected.length && timingSafeEqual(received, expected);
}
