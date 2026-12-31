// A host beside a made-up compositor, for tests: nothing here can reach the
// real desktop. The host runs in bwrap without /dev/uinput, and its Wayland
// socket is the fake one.
import { existsSync, mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const here = import.meta.dir;
export const root = resolve(here, '../../..');
export const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
export async function until<T>(what: string, f: () => Promise<T> | T, ms = 10000, tick = 20): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const v = await f(); if (v) return v as NonNullable<T>; } catch { /* not yet */ }
    await sleep(tick);
  }
  throw new Error(`timed out: ${what}`);
}

// The standalone CLI suites start and restart hosts themselves. Run the
// entire suite with a private compositor and without the real input device.
export async function isolateCli() {
  if (process.env.PEEK_TEST_WRAPPED === Bun.main) return;
  const dir = mkdtempSync(join(tmpdir(), 'peek-cli-'));
  const socket = join(dir,'wl');
  const fake = Bun.spawn(['python3',join(here,'fake_compositor.py'),socket],{stdin:'pipe',stdout:'ignore',stderr:'inherit'});
  let code = 1;
  try {
    await until('test socket',()=>existsSync(socket));
    const child = Bun.spawn(['bwrap','--dev-bind','/','/','--dev','/dev','--die-with-parent',process.execPath,...Bun.argv.slice(1)], {
      env:{...process.env,PEEK_TEST_WRAPPED:Bun.main,WAYLAND_DISPLAY:socket,DISPLAY:'',PEEK_CONFIG_DIR:dir},
      stdout:'inherit',stderr:'inherit'
    });
    code = await child.exited;
  } finally {
    fake.kill();
    await fake.exited;
    rmSync(dir,{recursive:true,force:true});
  }
  process.exit(code);
}

export type Rig = Awaited<ReturnType<typeof rig>>;
/** Start both. `command` is the host's program and flags, less the port. */
export async function rig(port: number, command: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'peek-blood-'));
  const log: string[] = [];
  const startFake = () => {
    const p = Bun.spawn(['python3', join(here, 'fake_compositor.py'), join(dir, 'wl')], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' });
    void (async () => {
      let rest = '';
      const text = new TextDecoder();
      for await (const b of p.stdout) {
        const lines = (rest + text.decode(b, { stream: true })).split('\n');
        rest = lines.pop()!;
        log.push(...lines);
      }
    })();
    return p;
  };
  let fake = startFake();
  await until('the compositor', () => log.includes('ready'));
  // Isolate HOME, XDG dirs, and stub tailscale/systemctl on PATH so tests
  // never touch real autostart or Tailscale Serve (AGENTS.md).
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  for (const name of ['tailscale', 'systemctl']) {
    const p = join(bin, name);
    writeFileSync(p, '#!/bin/sh\nexit 127\n');
    chmodSync(p, 0o755);
  }
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    HOME: join(dir, 'home'),
    XDG_CONFIG_HOME: join(dir, 'xdg-config'),
    XDG_DATA_HOME: join(dir, 'xdg-data'),
    PEEK_CONFIG_DIR: join(dir, 'config'),
    WAYLAND_DISPLAY: join(dir, 'wl'),
  };
  const driArgs = process.env.PEEK_TEST_VAAPI === '1' ? ['--dev-bind', '/dev/dri', '/dev/dri'] : [];
  const start = performance.now();
  const host = Bun.spawn(['bwrap', '--dev-bind', '/', '/', '--dev', '/dev', ...driArgs, '--die-with-parent', ...command, '--port', String(port)],
    { env, stdout: 'ignore', stderr: Bun.file(join(dir, 'host.log')) });
  const base = `http://127.0.0.1:${port}`;
  const stop = async () => {
    host.kill();
    fake.kill();
    await Promise.all([host.exited, fake.exited]);
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    await until('the host', () => fetch(`${base}/.well-known/peek`), 10000, 2);
  } catch (e) {
    console.log(readFileSync(join(dir, 'host.log'), 'utf8'));
    await stop();
    throw e;
  }
  return {
    port, base, dir, log, env, stop, startupMs:performance.now()-start,
    token: readFileSync(join(dir, 'config/token'), 'utf8').trim(),
    hostLog: () => readFileSync(join(dir, 'host.log'), 'utf8').trim(),
    /** The host's own process, inside bwrap. */
    pid: () => Bun.spawnSync(['ss', '-ltnpH', `sport = :${port}`]).stdout.toString().match(/pid=(\d+)/)![1],
    /** A command to the compositor. */
    tell: (line: string) => { fake.stdin.write(line + '\n'); fake.stdin.flush(); },
    /** The compositor ends, and a new one takes its place. */
    restartCompositor: async () => {
      fake.kill();
      await fake.exited;
      rmSync(join(dir, 'wl'));
      await sleep(500);
      log.length = 0;
      fake = startFake();
      await until('a new compositor', () => log.includes('ready'));
    },
  };
}

/** What the shipped client asks for on connecting. */
export const AS_CLIENT = { q: 'high', scale: '1', auto: '0', fps: '60', soft: '0', lossless: '1', copy: '1', strip: '1', pal: '1', cache: '1', stat: '1', webp: '0', mon: '0', vis: '1' };

export interface Viewer {
  ws: WebSocket;
  /** Every JSON message so far, and every frame's flags, size and time. */
  messages: any[];
  frames: { seq: number; flags: number; quality: number; bytes: number; at: number }[];
  binary: Uint8Array[];
  send: (m: unknown) => void;
  closed: Promise<number>;
  started: number;
}
/** A viewer that only counts. `ackAfter` says how long to take over each frame. */
export function view(base: string, token: string, query: Record<string, string> = AS_CLIENT, ackAfter?: (bytes: number) => number, origin = base): Viewer {
  const q = new URLSearchParams({ v: '4', token, ...query });
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws?${q}`, { headers: { Origin: origin } } as any);
  ws.binaryType = 'arraybuffer';
  const v: Viewer = { ws, messages: [], frames: [], binary: [], send: m => ws.send(m instanceof Uint8Array ? m : JSON.stringify(m)), closed: new Promise(r => { ws.onclose = e => r(e.code); }), started: performance.now() };
  ws.onmessage = e => {
    if (typeof e.data === 'string') { v.messages.push(JSON.parse(e.data)); return; }
    const b = new Uint8Array(e.data as ArrayBuffer), d = new DataView(b.buffer);
    if (b[0] !== 1) { v.binary.push(b); return; }
    const seq = d.getUint32(1, true);
    v.frames.push({ seq, flags: b[16], quality: b[15], bytes: b.length, at: performance.now() - v.started });
    const ack = () => { if (ws.readyState === 1) ws.send(`{"t":"ack","s":${seq}}`); };
    const wait = ackAfter?.(b.length) ?? 0;
    if (wait) setTimeout(ack, wait); else ack();
  };
  return v;
}

/** Acknowledge as a link of so many bytes a second and so long a round trip would. */
export function link(bytesPerSecond: number, rtt: number) {
  let free = 0;
  return (bytes: number) => {
    const now = performance.now();
    free = Math.max(free, now) + bytes / bytesPerSecond * 1000;
    return free - now + rtt;
  };
}
