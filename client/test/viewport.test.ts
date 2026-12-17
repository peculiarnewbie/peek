import { describe, expect, test } from 'bun:test';
import { createViewport, DRAG_REFRESH_MS, GRID, gridRect, type GridRect, type PointerHooks, type Snapshot, type ViewportHint } from '../src/viewport';

describe('gridRect', () => {
  test('the whole screen in view narrows nothing', () => {
    expect(gridRect({ left: 0, top: 0, width: 1000, height: 500 }, 1000, 500)).toBeNull();
    // Unzoomed and letterboxed.
    expect(gridRect({ left: 100, top: 0, width: 800, height: 500 }, 1000, 500)).toBeNull();
  });

  test('a quarter in view at 2x', () => {
    expect(gridRect({ left: 0, top: 0, width: 2000, height: 1000 }, 1000, 500)).toEqual([0, 0, 8, 8]);
    expect(gridRect({ left: -1000, top: -500, width: 2000, height: 1000 }, 1000, 500)).toEqual([8, 8, 16, 16]);
  });

  test('fractional offsets round outward', () => {
    expect(gridRect({ left: -0.4, top: 0, width: 2000, height: 1000 }, 1000, 500)).toEqual([0, 0, 9, 8]);
    expect(gridRect({ left: -1000.5, top: -250.25, width: 4000, height: 2000 }, 1000, 500)).toEqual([4, 2, 9, 7]);
  });

  test('a centred axis covers its full span', () => {
    expect(gridRect({ left: 100, top: -500, width: 800, height: 2000 }, 1000, 1000)).toEqual([0, 4, 16, 12]);
  });

  test('clamped at the far edges', () => {
    expect(gridRect({ left: -3000, top: -3000, width: 4000, height: 4000 }, 1000, 1000)).toEqual([12, 12, 16, 16]);
  });

  test('untrustworthy or empty geometry gives none', () => {
    expect(gridRect({ left: NaN, top: 0, width: 2000, height: 1000 }, 1000, 500)).toBeNull();
    expect(gridRect({ left: 0, top: 0, width: 0, height: 1000 }, 1000, 500)).toBeNull();
    expect(gridRect({ left: 0, top: 0, width: 2000, height: 1000 }, 0, 500)).toBeNull();
    expect(gridRect({ left: 0, top: 0, width: Infinity, height: 1000 }, 1000, 500)).toBeNull();
    expect(gridRect({ left: 1200, top: 0, width: 2000, height: 1000 }, 1000, 500)).toBeNull();
  });

  test('always covers what is visible, within the grid', () => {
    let seed = 7;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let i = 0; i < 5000; i++) {
      const width = 200 + rand() * 8000, height = 200 + rand() * 8000;
      const areaW = 100 + rand() * 3000, areaH = 100 + rand() * 3000;
      const left = (rand() - 0.7) * width, top = (rand() - 0.7) * height;
      const r = gridRect({ left, top, width, height }, areaW, areaH);
      const x0 = Math.max(0, left), x1 = Math.min(areaW, left + width);
      const y0 = Math.max(0, top), y1 = Math.min(areaH, top + height);
      if (x1 <= x0 || y1 <= y0) { expect(r).toBeNull(); continue; }
      if (!r) {
        // Only when the cover would be the whole grid: under a cell hidden on each side.
        expect(x0 - left).toBeLessThan(width / GRID);
        expect(y0 - top).toBeLessThan(height / GRID);
        expect(left + width - x1).toBeLessThan(width / GRID);
        expect(top + height - y1).toBeLessThan(height / GRID);
        continue;
      }
      const [l, t, rr, b] = r as GridRect;
      for (const v of r) { expect(Number.isInteger(v)).toBe(true); expect(v).toBeGreaterThanOrEqual(0); expect(v).toBeLessThanOrEqual(GRID); }
      expect(l).toBeLessThan(rr);
      expect(t).toBeLessThan(b);
      expect(left + (l * width) / GRID).toBeLessThanOrEqual(x0 + 1e-6);
      expect(left + (rr * width) / GRID).toBeGreaterThanOrEqual(x1 - 1e-6);
      expect(top + (t * height) / GRID).toBeLessThanOrEqual(y0 + 1e-6);
      expect(top + (b * height) / GRID).toBeGreaterThanOrEqual(y1 - 1e-6);
    }
  });
});

const ZOOMED: GridRect = [0, 0, 8, 8];

function harness() {
  let snap: Snapshot = { mon: 0, w: 1920, h: 1080, r: ZOOMED };
  let time = 0;
  const queue: (() => void)[] = [];
  let hooks: PointerHooks | null = null;
  let watching = 0;
  let contacts = 0;
  const vp = createViewport({
    snapshot: () => snap,
    schedule: f => { queue.push(f); },
    now: () => time,
    watchPointers(h) {
      hooks = h;
      watching++;
      return () => { watching--; hooks = null; };
    },
    watchContact() {
      contacts++;
      return () => { contacts--; };
    },
  });
  const sent: { sock: string; hint: ViewportHint }[] = [];
  const open = new Set<string>();
  const socket = (name: string) => {
    open.add(name);
    return { name, send: (hint: ViewportHint) => open.has(name) && (sent.push({ sock: name, hint }), true) };
  };
  return {
    vp, sent, open,
    socket,
    ack(sock: object) { vp.afterAck?.(sock); },
    set r(r: GridRect | null) { snap = { ...snap, r }; },
    set snap(s: Snapshot) { snap = s; },
    advance(ms: number) { time += ms; },
    flush() { for (const f of queue.splice(0)) f(); },
    get queued() { return queue.length; },
    get hooks() { return hooks; },
    get watching() { return watching; },
    get contacts() { return contacts; },
    hints: () => sent.map(s => s.hint),
  };
}

describe('viewport controller', () => {
  test('says nothing before the first drawn and acknowledged frame', () => {
    const h = harness();
    const a = h.socket('a');
    h.vp.bind(a, a.send, 1);
    h.vp.changed();
    h.vp.changed(true);
    h.flush();
    expect(h.sent).toEqual([]);
    h.ack(a);
    h.flush();
    expect(h.hints()).toEqual([{ t: 'viewport', mon: 0, w: 1920, h: 1080, r: ZOOMED, drag: false }]);
  });

  test('a frame on another socket does not count', () => {
    const h = harness();
    const a = h.socket('a');
    h.vp.bind(a, a.send, 1);
    h.ack({});
    h.flush();
    expect(h.sent).toEqual([]);
    h.ack(a);
    h.flush();
    expect(h.sent.length).toBe(1);
  });

  test('at fit only the first ACK per hello arms stage down, with no hints or global tracking', () => {
    const h = harness(), a = h.socket('a');
    h.r = null;
    for (const level of [0, 1, 2, 2]) {
      h.vp.bind(a, a.send, level);
      expect(!!h.vp.afterAck).toBe(level !== 0);
      h.ack(a);
      h.flush();
      expect(h.vp.afterAck).toBeUndefined();
      for (let i = 0; i < 100; i++) h.ack(a);
      expect(h.queued).toBe(0);
      expect(h.watching).toBe(level === 2 ? 1 : 0);
      expect(h.contacts).toBe(0);
      expect(h.sent).toEqual([]);
    }
  });

  test('says nothing unzoomed, and clears once on returning there', () => {
    const h = harness();
    const a = h.socket('a');
    h.r = null;
    h.vp.bind(a, a.send, 1);
    h.ack(a);
    h.flush();
    expect(h.sent).toEqual([]);
    h.r = ZOOMED;
    h.vp.changed();
    h.flush();
    h.r = null;
    h.vp.changed();
    h.flush();
    h.vp.changed();
    h.flush();
    expect(h.hints().map(m => [m.r, m.drag])).toEqual([[ZOOMED, false], [null, false]]);
  });

  test('coalesces changes and skips duplicates', () => {
    const h = harness();
    const a = h.socket('a');
    h.vp.bind(a, a.send, 1);
    h.ack(a);
    h.vp.changed(); h.vp.changed(); h.vp.changed();
    expect(h.queued).toBe(1);
    h.flush();
    h.vp.changed();
    h.flush();
    expect(h.sent.length).toBe(1);
    h.r = [4, 4, 12, 12];
    h.vp.changed();
    h.flush();
    expect(h.hints().map(m => m.r)).toEqual([ZOOMED, [4, 4, 12, 12]]);
  });

  test('becoming inactive clears at once, without waiting for a frame', () => {
    const h = harness();
    const a = h.socket('a');
    h.vp.bind(a, a.send, 1);
    h.ack(a);
    h.flush();
    h.r = null;
    h.vp.changed(true);
    expect(h.hints().at(-1)).toEqual({ t: 'viewport', mon: 0, w: 1920, h: 1080, r: null, drag: false });
  });

  test('capability 1 never watches pointers or reports drags', () => {
    const h = harness();
    const a = h.socket('a');
    h.vp.bind(a, a.send, 1);
    h.ack(a);
    h.flush();
    expect(h.watching).toBe(0);
    expect(h.hints().every(m => !m.drag)).toBe(true);
  });

  test('capability 2 watches pointers only after the first frame', () => {
    const h = harness();
    const a = h.socket('a');
    h.vp.bind(a, a.send, 2);
    expect(h.watching).toBe(0);
    h.ack(a);
    expect(h.watching).toBe(1);
    h.vp.unbind(a);
    expect(h.watching).toBe(0);
  });

  test('drag: on while moving, refreshed within the pulse, off at once on release', () => {
    const h = harness();
    const a = h.socket('a');
    h.vp.bind(a, a.send, 2);
    h.ack(a);
    h.flush();
    h.hooks!.down(1);
    h.flush();
    expect(h.sent.length).toBe(1);  // A press alone is not a drag.
    h.hooks!.move(1);
    h.flush();
    expect(h.hints().at(-1)!.drag).toBe(true);
    // More movement soon after: nothing new to say.
    h.advance(50);
    h.hooks!.move(1);
    h.flush();
    expect(h.sent.length).toBe(2);
    // Still moving later: restated before the host's 380 ms pulse runs out.
    h.advance(DRAG_REFRESH_MS);
    h.hooks!.move(1);
    h.flush();
    expect(h.sent.length).toBe(3);
    expect(h.hints().at(-1)).toEqual(h.hints().at(-2)!);
    // Held still: no timers, nothing sent, so the host's pulse lapses.
    h.advance(1000);
    expect(h.queued).toBe(0);
    // Release is sent immediately, not on the next frame.
    h.hooks!.up(1);
    expect(h.hints().at(-1)).toEqual({ t: 'viewport', mon: 0, w: 1920, h: 1080, r: ZOOMED, drag: false });
    expect(h.queued).toBe(0);
  });

  test('a pan while dragging moves the region and keeps drag on', () => {
    const h = harness();
    const a = h.socket('a');
    h.vp.bind(a, a.send, 2);
    h.ack(a);
    h.flush();
    h.hooks!.down(1);
    h.hooks!.move(1);
    h.r = [1, 0, 9, 8];
    h.vp.changed();
    h.flush();
    expect(h.hints().at(-1)).toMatchObject({ r: [1, 0, 9, 8], drag: true });
  });

  test('two fingers: released only when both lift; cancel and blur release too', () => {
    const h = harness();
    const a = h.socket('a');
    h.vp.bind(a, a.send, 2);
    h.ack(a);
    h.flush();
    h.hooks!.down(1); h.hooks!.down(2);
    expect(h.contacts).toBe(1);
    h.hooks!.move(2);
    h.flush();
    h.hooks!.up(1);
    expect(h.contacts).toBe(1);
    expect(h.hints().at(-1)!.drag).toBe(true);
    h.hooks!.up(2);  // pointercancel arrives as up too
    expect(h.contacts).toBe(0);
    expect(h.hints().at(-1)!.drag).toBe(false);
    h.hooks!.down(3);
    h.hooks!.move(3);
    h.flush();
    expect(h.hints().at(-1)!.drag).toBe(true);
    h.hooks!.reset();
    expect(h.contacts).toBe(0);
    expect(h.hints().at(-1)!.drag).toBe(false);
  });

  test('no drag without a region, and a move of a pointer never pressed is ignored', () => {
    const h = harness();
    const a = h.socket('a');
    h.r = null;
    h.vp.bind(a, a.send, 2);
    h.ack(a);
    h.flush();
    h.hooks!.move(9);
    h.hooks!.down(1);
    h.hooks!.move(1);
    h.flush();
    h.hooks!.up(1);
    expect(h.sent).toEqual([]);
  });

  test('a stale socket is forgotten without a word', () => {
    const h = harness();
    const a = h.socket('a');
    h.vp.bind(a, a.send, 2);
    h.ack(a);
    h.flush();
    h.hooks!.down(1);
    h.hooks!.move(1);
    h.vp.unbind(a);  // closed or replaced before the queued send
    h.flush();
    expect(h.contacts).toBe(0);
    expect(h.watching).toBe(0);
    expect(h.sent.length).toBe(1);
    // A later socket starts afresh: it does not inherit the region.
    const b = h.socket('b');
    h.vp.bind(b, b.send, 2);
    h.r = null;
    h.ack(b);
    h.flush();
    expect(h.sent.length).toBe(1);
    h.r = ZOOMED;
    h.vp.changed();
    h.flush();
    expect(h.sent.map(s => s.sock)).toEqual(['a', 'b']);
  });

  test('unbinding another socket changes nothing', () => {
    const h = harness();
    const a = h.socket('a');
    h.vp.bind(a, a.send, 1);
    h.ack(a);
    h.vp.unbind({});
    h.flush();
    expect(h.sent.length).toBe(1);
  });

  test('a host that stops offering it on the same socket ends it', () => {
    const h = harness();
    const a = h.socket('a');
    h.vp.bind(a, a.send, 2);
    h.ack(a);
    h.flush();
    h.vp.bind(a, a.send, 0);
    h.ack(a);
    expect(h.watching).toBe(0);
    h.vp.changed(true);
    h.flush();
    expect(h.sent.length).toBe(1);
  });

  test('a new hello forgets the old drag and restates unchanged bounds only after ACK', () => {
    const h = harness();
    const a = h.socket('a');
    h.vp.bind(a, a.send, 2);
    h.ack(a);
    h.flush();
    h.hooks!.down(1);
    h.hooks!.move(1);
    h.flush();
    h.vp.bind(a, a.send, 1);
    h.flush();
    expect(h.sent.length).toBe(2);
    expect(h.watching).toBe(0);
    h.ack(a);
    h.flush();
    expect(h.sent.length).toBe(3);
    expect(h.hints().at(-1)).toMatchObject({ r: ZOOMED, drag: false });
  });

  test('another monitor clears with the old one and waits for a frame', () => {
    const h = harness();
    const a = h.socket('a');
    h.vp.bind(a, a.send, 2);
    h.ack(a);
    h.flush();
    h.vp.changed();
    h.vp.monitor();
    expect(h.hints().at(-1)).toEqual({ t: 'viewport', mon: 0, w: 1920, h: 1080, r: null, drag: false });
    expect(h.watching).toBe(0);
    h.snap = { mon: 1, w: 2560, h: 1440, r: [2, 2, 6, 6] };
    h.flush();  // the change queued before the switch is dropped
    h.vp.changed();
    h.flush();
    expect(h.sent.length).toBe(2);
    h.ack(a);  // an old frame cannot reopen the previous monitor
    h.flush();
    expect(h.sent.length).toBe(2);
    h.vp.bind(a, a.send, 2);
    h.ack(a);
    h.flush();
    expect(h.hints().at(-1)).toEqual({ t: 'viewport', mon: 1, w: 2560, h: 1440, r: [2, 2, 6, 6], drag: false });
    expect(h.watching).toBe(1);
  });

  test('a send the socket refused is tried again', () => {
    const h = harness();
    const a = h.socket('a');
    h.open.delete('a');
    h.vp.bind(a, a.send, 1);
    h.ack(a);
    h.flush();
    expect(h.sent).toEqual([]);
    h.open.add('a');
    h.vp.changed();
    h.flush();
    expect(h.sent.length).toBe(1);
  });
});

describe('viewport changes during a session', () => {
  test('a grid change after a missed up cannot revive a drag, and the next primary clears orphaned fingers', () => {
    const h = harness(), a = h.socket('a');
    h.vp.bind(a, a.send, 2);
    h.ack(a);
    h.flush();
    const pointers = h.hooks!;
    pointers.down(1, 'touch', true);
    pointers.down(2, 'touch', false);
    pointers.move(2);
    h.flush();
    pointers.up(2); // The up for finger 1 is lost.
    expect(h.hints().at(-1)?.drag).toBe(true);
    h.advance(1800);
    h.r = [1, 0, 9, 8];
    h.vp.changed();
    h.flush();
    expect(h.hints().at(-1)).toMatchObject({ r: [1, 0, 9, 8], drag: false });

    pointers.down(3, 'touch', true);
    pointers.move(1);
    h.flush();
    expect(h.hints().at(-1)?.drag).toBe(false);
    pointers.move(3);
    h.flush();
    expect(h.hints().at(-1)?.drag).toBe(true);
    pointers.up(3);
    expect(h.hints().at(-1)?.drag).toBe(false);
    expect(h.contacts).toBe(0);
  });

  test('Auto rebind keeps the first pinch from fit, including movement and release while waiting for ACK', () => {
    const h = harness(), a = h.socket('a');
    h.r = null;
    h.vp.bind(a, a.send, 2);
    h.ack(a);
    h.flush();
    h.hooks!.down(1, 'touch', true);
    h.hooks!.down(2, 'touch', false);
    h.hooks!.move(2);
    h.vp.bind(a, a.send, 2);
    h.advance(500);
    h.r = ZOOMED;
    h.hooks!.move(1);
    h.vp.changed(true);
    h.flush();
    expect(h.sent).toEqual([]);
    expect(h.contacts).toBe(1);
    h.ack(a);
    h.flush();
    expect(h.hints().at(-1)).toMatchObject({ r: ZOOMED, drag: true });
    h.vp.bind(a, a.send, 2);
    h.hooks!.up(1);
    h.hooks!.up(2);
    expect(h.contacts).toBe(0);
    expect(h.sent.length).toBe(1);
    h.ack(a);
    h.flush();
    expect(h.hints().at(-1)).toMatchObject({ r: ZOOMED, drag: false });
  });

  test('a queued ACK cannot activate a later hello on the same socket', async () => {
    const h = harness(), a = h.socket('a');
    const previous = Promise.resolve();
    h.vp.bind(a, a.send, 2, previous);
    h.ack(a);
    h.flush();
    expect(h.watching).toBe(0);
    expect(h.sent).toEqual([]);
    await previous;
    h.ack(a);
    h.flush();
    expect(h.sent.length).toBe(1);
    h.vp.bind(a, a.send, 2, previous);
    h.vp.unbind(a);
    await previous;
    h.ack(a);
    h.flush();
    expect(h.watching).toBe(0);
    expect(h.sent.length).toBe(1);
  });

  test('returning after a missed release cannot refresh an old drag', () => {
    const h = harness(), a = h.socket('a');
    h.vp.bind(a, a.send, 2);
    h.ack(a);
    h.flush();
    h.hooks!.down(1);
    h.hooks!.move(1);
    h.flush();
    expect(h.hints().at(-1)?.drag).toBe(true);
    h.r = null;
    h.vp.inactive();
    expect(h.contacts).toBe(0);
    expect(h.hints().at(-1)).toMatchObject({ r: null, drag: false });
    h.r = ZOOMED;
    h.hooks!.move(1);
    h.vp.changed();
    h.flush();
    expect(h.hints().at(-1)).toMatchObject({ r: ZOOMED, drag: false });
  });

  test('omit oversized regions and clear a previously useful one', () => {
    const h = harness(), a = h.socket('a');
    h.snap = { mon: 0, w: 3840, h: 2160, r: ZOOMED };
    h.vp.bind(a, a.send, 2);
    h.ack(a);
    h.flush();
    expect(h.sent).toEqual([]);
    h.r = [0, 0, 4, 4];
    h.vp.changed(true);
    h.r = ZOOMED;
    h.vp.changed(true);
    h.snap = { mon: 0, w: 800, h: 600, r: [0, 0, 12, 12] };
    h.vp.changed(true);
    expect(h.hints().map(x => x.r)).toEqual([[0, 0, 4, 4], null]);
  });
});
