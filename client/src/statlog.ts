// A record of the last minutes of the connection, to save from Stats
// (Download) and read later: each frame as it was drawn, the host's own
// figures (its `stat` messages: how far motion quality is stepped down and
// why, how it sees the link, what became of scrolls), each second's totals,
// and what happened (connecting, settings sent). Kept all the time, since a
// problem is noticed after it happened; a frame costs one array write.
// Settings can turn it off (General, Keep a stats record): then nothing is
// kept but the host's figures Stats shows while it is open.
/** The latest `max` entries, oldest first. */
class Ring<T> {
  private items: T[] = [];
  private start = 0;
  constructor(private readonly max: number) {}
  push(v: T) {
    if (this.items.length < this.max) this.items.push(v);
    else { this.items[this.start] = v; this.start = (this.start + 1) % this.max; }
  }
  all(): T[] { return [...this.items.slice(this.start), ...this.items.slice(0, this.start)]; }
  clear() { this.items = []; this.start = 0; }
  last(): T | undefined { return this.items.length ? this.items[(this.start + this.items.length - 1) % this.items.length] : undefined; }
}

/** A frame drawn. Times in ms; `at` is `performance.now()` when it arrived. */
export interface FrameRec {
  at: number;
  seq: number;
  bytes: number;
  /** The canvas: the host's screen, or half of it. */
  w: number;
  h: number;
  rects: number;
  /** JPEG quality, and flags as in the frame header (connection.ts). */
  q: number;
  flags: number;
  copies: number;
  /** How far its JPEGs were stretched onto the canvas: 1 none, 2 half size,
   *  4 quarter. 0: it had none. */
  stretch: number;
  /** On the host, from capture to send. */
  host: number;
  /** From arriving here to decoded, and to drawn (after the frames before it). */
  decoded: number;
  drawn: number;
}

/** The host's figures for its stream to this browser (engine.rs, `Session::send_stat`),
 *  counted since the one before. */
export interface HostStat {
  t: 'stat';
  /** Steps motion quality is down, of at most `max`, and why it last stepped
   *  (moderate, congested, severe, stall, recover), if it did. */
  bo: number;
  max: number;
  why: string | null;
  cong: boolean;
  /** Bytes per second it measures the link at; the round trip it counts as
   *  no queueing; how long acks must stay prompt to step back up (ms). */
  bw: number | null;
  rtt0: number | null;
  hold: number;
  /** Frames it lets be in flight, and tiles a sharpening frame may take (null: all). */
  inflight: number;
  budget: number | null;
  tile: number | null;
  /** Acks by delay beyond `rtt0`: up to 50 ms, up to 100, up to 250, beyond. */
  acks: number[];
  xmax: number;
  /** Frames and bytes sent: moving, sharpening, whole picture. */
  frames: number[];
  bytes: number[];
  /** Scrolls: found; sent as copies; sent as tiles, by why (off, superseded,
   *  behind, pending, scale); copies dropped; large changes no scroll
   *  matched (missed); scrolls a copy would save too little on (small). */
  scroll: Record<string, number>;
  view: { q: string; scale: number; auto: boolean; fps: number; soft: boolean; lossless: boolean; copy: boolean };
}
export type HostRec = Omit<HostStat, 't'> & { at: number };

export interface SecondRec {
  at: number;
  fps: number;
  kbIn: number;
  kbOut: number;
  /** Averages over the second, when there was something to average. */
  rtt: number | null;
  host: number | null;
  client: number | null;
}

export type EventRec = { at: number; e: string } & Record<string, unknown>;

/** What the host said of itself on connecting. */
export interface HostInfo { version?: string; monitors: { w: number; h: number }[]; mon: number; viewOnly: boolean }

const frames = new Ring<FrameRec>(7200);   // two minutes at 60 fps
const hosts = new Ring<HostRec>(900);      // fifteen minutes at one a second
const seconds = new Ring<SecondRec>(900);
const events = new Ring<EventRec>(500);
let hostInfo: HostInfo | null = null;
let lastMoving: FrameRec | undefined;
let lastStep: HostRec | undefined;
let recording = true;

/** Keep frames, seconds and events, or not (and forget those kept). */
export function setRecording(on: boolean) {
  recording = on;
  if (!on) { frames.clear(); seconds.clear(); events.clear(); }
}

const r1 = (v: number) => Math.round(v * 10) / 10;

export function recordFrame(f: FrameRec) {
  if (!(f.flags & 2)) lastMoving = f;
  if (recording) frames.push(f);
}

export function recordHost(m: HostStat) {
  const { t: _, ...rest } = m;
  const rec: HostRec = { at: r1(performance.now()), ...rest };
  hosts.push(rec);
  if (rec.why) lastStep = rec;
}

export function recordSecond(s: SecondRec) { if (recording) seconds.push(s); }

export function logEvent(e: string, data: Record<string, unknown> = {}) {
  if (recording) events.push({ at: r1(performance.now()), e, ...data });
}

export function setHostInfo(h: HostInfo) { hostInfo = h; }

/** The host's latest figures, if it sends any (older hosts do not). */
export const latestHost = () => hosts.last();
/** The last frame of motion drawn, and the host's last step of motion quality. */
export const lastMovingFrame = () => lastMoving;
export const lastQualityStep = () => lastStep;
/** The host's figures from the last `ms`. */
export function hostSince(ms: number): HostRec[] {
  const from = performance.now() - ms;
  return hosts.all().filter(h => h.at >= from);
}

/** What the record was made under, as the page has it. */
export interface Context { machine: string; settings: object; canvas: { w: number; h: number } }

/** Everything recorded, with what it was recorded under. */
export function snapshot({ machine, settings, canvas }: Context) {
  return {
    peek: 'stats',
    format: 1,
    saved: new Date().toISOString(),
    /** Wall-clock time of `at` 0, so `at` values can be turned into times. */
    origin: new Date(Date.now() - performance.now()).toISOString(),
    machine,
    host: hostInfo,
    browser: typeof window === 'undefined' ? null : {
      userAgent: navigator.userAgent,
      screen: { w: screen.width, h: screen.height, dpr: devicePixelRatio },
      window: { w: innerWidth, h: innerHeight },
    },
    settings,
    canvas,
    legend: {
      at: 'ms since the page opened (see origin)',
      frames: 'one per frame drawn: bytes, canvas w×h, rects, JPEG q, flags (1 full colour, 2 sharp, 4 half size, '
        + '8 lossless text, 16 copy), copies, stretch (1 none, 2 half, 4 quarter of the canvas), host ms (capture to '
        + 'send), decoded and drawn ms after arriving',
      hostStats: 'the host\'s figures, about once a second while frames flow and at once when motion quality steps: '
        + 'bo/max steps down and why; bw bytes/s and rtt0 ms as it measures the link; acks by delay beyond rtt0 '
        + '(≤50, ≤100, ≤250, more ms) and xmax the longest; frames and bytes (moving, sharpening, whole); scroll: '
        + 'found, copied, sent as tiles by why (off, superseded, behind, pending, scale), dropped, missed (large '
        + 'change, no scroll matched), small (a copy would save too little)',
      seconds: 'each second while connected and active: fps, KB in and out, ping rtt, host and browser ms per frame',
    },
    events: events.all(),
    seconds: seconds.all(),
    hostStats: hosts.all(),
    frames: frames.all(),
  };
}

/** Save `snapshot` as a file, gzipped where the browser can. */
export async function downloadStats(context: Context) {
  const json = JSON.stringify(snapshot(context));
  let blob = new Blob([json], { type: 'application/json' });
  let ext = 'json';
  if (typeof CompressionStream !== 'undefined') {
    blob = new Blob([await new Response(blob.stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer()],
      { type: 'application/gzip' });
    ext = 'json.gz';
  }
  const d = new Date(), pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const name = context.machine.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || 'host';
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `peek-stats-${name}-${stamp}.${ext}`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}
