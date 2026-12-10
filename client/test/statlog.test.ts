import { describe, expect, test } from 'bun:test';
import {
  hostSince, lastMovingFrame, lastQualityStep, latestHost, logEvent, recordFrame, recordHost, recordSecond, setHostInfo,
  setRecording, snapshot,
  type FrameRec, type HostStat,
} from '../src/statlog';

const frame = (seq: number, flags = 0): FrameRec => ({
  at: seq, seq, bytes: 1000, w: 1920, h: 1080, rects: 1, q: 70, flags, copies: 0, stretch: 1, host: 2, decoded: 3, drawn: 4,
});

const stat = (why: string | null, bo = 0): HostStat => ({
  t: 'stat', bo, max: 3, why, cong: false, bw: 2_000_000, rtt0: 20, hold: 1500, inflight: 4, budget: null, tile: 1800,
  acks: [5, 0, 0, 0], xmax: 12, frames: [5, 0, 0], bytes: [50_000, 0, 0],
  scroll: { found: 2, copied: 2, missed: 0, small: 0, dropped: 0, off: 0, superseded: 0, behind: 0, pending: 0, scale: 0 },
  view: { q: 'med', scale: 1, auto: true, fps: 60, soft: false, lossless: true, copy: true },
});

const context = { machine: 'desk', settings: { quality: 'med' }, canvas: { w: 1920, h: 1080 } };

describe('statlog', () => {
  test('keeps the latest frames, oldest first, and the last one of motion', () => {
    for (let seq = 1; seq <= 7300; seq++) recordFrame(frame(seq, seq === 7299 ? 0 : 2));
    const { frames } = snapshot(context);
    expect(frames.length).toBe(7200);
    expect(frames[0].seq).toBe(101);
    expect(frames.at(-1)!.seq).toBe(7300);
    expect(lastMovingFrame()?.seq).toBe(7299);
  });

  test('keeps the host figures without their tag, and its last step of quality', () => {
    recordHost(stat('moderate', 1));
    recordHost(stat(null, 1));
    expect(latestHost()?.why).toBeNull();
    expect(lastQualityStep()?.why).toBe('moderate');
    expect('t' in latestHost()!).toBe(false);
    expect(hostSince(60_000).length).toBe(2);
    expect(hostSince(-1).length).toBe(0);
  });

  test('a snapshot says what it was made under and survives JSON', () => {
    setHostInfo({ version: '0.4.7', monitors: [{ w: 1920, h: 1080 }], mon: 0, viewOnly: false });
    logEvent('cfg', { q: 'low' });
    const snap = JSON.parse(JSON.stringify(snapshot(context)));
    expect(snap.peek).toBe('stats');
    expect(snap.machine).toBe('desk');
    expect(snap.host.version).toBe('0.4.7');
    expect(snap.browser).toBeNull();
    expect(snap.events.at(-1)).toMatchObject({ e: 'cfg', q: 'low' });
    expect(snap.hostStats.at(-1).bw).toBe(2_000_000);
  });

  test('turned off, it forgets what it kept and keeps nothing new but what Stats shows', () => {
    setRecording(false);
    recordFrame(frame(9001));
    recordFrame(frame(9002, 2));
    recordSecond({ at: 1, fps: 60, kbIn: 100, kbOut: 1, rtt: 20, host: 2, client: 3 });
    logEvent('cfg', { q: 'high' });
    recordHost(stat('moderate', 1));
    const snap = snapshot(context);
    expect(snap.frames).toEqual([]);
    expect(snap.seconds).toEqual([]);
    expect(snap.events).toEqual([]);
    // Stats' Details still show the last frame of motion and the host's figures.
    expect(lastMovingFrame()?.seq).toBe(9001);
    expect(latestHost()?.bo).toBe(1);
    setRecording(true);
    recordFrame(frame(9003));
    expect(snapshot(context).frames.map(f => f.seq)).toEqual([9003]);
  });
});
