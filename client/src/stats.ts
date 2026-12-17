// Counters for the stats panel. The per-second ones are reset by the tick in
// connection.ts, which also publishes a snapshot for the UI.
import { createSignal } from 'solid-js';
import { recordSecond } from './statlog';

export const S = {
  bytesIn: 0, bytesOut: 0, frames: 0, rects: 0, host: 0, client: 0, rtt: 0, pongs: 0,
  totalIn: 0, totalOut: 0, lastSize: 0, lastKind: '',
};
/** Latest averages, kept across quiet seconds. */
export const L: { host: number | null; client: number | null; rtt: number | null } =
  { host: null, client: null, rtt: null };
/** KB/s received, one entry per second, newest last. */
export const rate: number[] = [];
export const RATE_SECONDS = 60;
export const ping = { n: 0, at: 0 };
export const opened = performance.now();
/** How long the screen took to show: from opening the socket (and, for the
 *  page's first connection, from navigating to the page) to the first frame
 *  drawn. Null until a connection made while watching has drawn one. */
export const first: Record<'connect' | 'page' | 'boot' | 'live', number | null> =
  { connect: null, page: null, boot: null, live: null };

/** Navigation-relative paint times. The early and live canvas share the same
 *  performance clock, including time spent downloading and mounting the app. */
export function recordFirst(started: number, pageLoad: boolean, live: number, boot?: number) {
  first.boot = boot ?? null;
  first.live = live;
  first.connect = (boot ?? live) - started;
  first.page = pageLoad ? boot ?? live : null;
}

export const countOut = (n: number) => { S.bytesOut += n; S.totalOut += n; };
export const countIn = (n: number) => { S.bytesIn += n; S.totalIn += n; };

export interface Shown { fps: number; kbIn: number; kbOut: number; rects: number }
/** Last second's figures. Set every second, also when unchanged, so totals
 *  and durations read alongside it refresh too. */
export const [shown, setShown] = createSignal<Shown>({ fps: 0, kbIn: 0, kbOut: 0, rects: 0 }, { equals: false });

/** Zero per-second counters so paused/idle intervals do not skew the next tick. */
export function resetTick(zeroShown = false) {
  Object.assign(S, { bytesIn: 0, bytesOut: 0, frames: 0, rects: 0, host: 0, client: 0, rtt: 0, pongs: 0 });
  if (zeroShown) setShown({ fps: 0, kbIn: 0, kbOut: 0, rects: 0 });
}

export function tick() {
  const next = { fps: S.frames, kbIn: S.bytesIn / 1024, kbOut: S.bytesOut / 1024, rects: S.frames ? S.rects / S.frames : 0 };
  const r1 = (v: number) => Math.round(v * 10) / 10;
  recordSecond({
    at: Math.round(performance.now()), fps: next.fps, kbIn: r1(next.kbIn), kbOut: r1(next.kbOut),
    rtt: S.pongs ? r1(S.rtt / S.pongs) : null,
    host: S.frames ? r1(S.host / S.frames) : null, client: S.frames ? r1(S.client / S.frames) : null,
  });
  if (S.frames) { L.host = S.host / S.frames; L.client = S.client / S.frames; }
  if (S.pongs) L.rtt = S.rtt / S.pongs;
  rate.push(next.kbIn);
  if (rate.length > RATE_SECONDS) rate.shift();
  resetTick();
  setShown(next);
}
