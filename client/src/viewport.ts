// A zoomed-in viewer tells the host which part of the screen to bring up to
// date first. A host offering level 2 also hears when the user is dragging.
// Each hello needs a drawn and acknowledged frame before we send a hint.

/** The rectangle is given in sixteenths of the screen on each axis. */
export const GRID = 16;
/** While still moving, `drag: true` is restated this often. The host forgets
 *  it after 380 ms, so a lost release does not hold delivery for long. */
export const DRAG_REFRESH_MS = 200;
/** A view change alone must not revive a drag after the host's pulse expires. */
const DRAG_PULSE_MS = 380;

/** Left, top, right, bottom on the 16 × 16 grid; right and bottom exclusive. */
export type GridRect = [number, number, number, number];
/** Where the canvas is shown, in CSS pixels (screen.ts, shownRect). */
export interface Shown { left: number; top: number; width: number; height: number }

/**
 * The grid cells that cover what is visible of a canvas shown at `shown`
 * within an area of `areaW` × `areaH`, rounded outward. Null when the whole
 * screen is visible, nothing is, or the numbers cannot be trusted.
 */
export function gridRect(shown: Shown, areaW: number, areaH: number): GridRect | null {
  const { left, top, width, height } = shown;
  if (![left, top, width, height, areaW, areaH].every(Number.isFinite)) return null;
  if (width <= 0 || height <= 0 || areaW <= 0 || areaH <= 0) return null;
  const x = span(left, width, areaW), y = span(top, height, areaH);
  if (!x || !y) return null;
  if (x[0] === 0 && y[0] === 0 && x[1] === GRID && y[1] === GRID) return null;
  return [x[0], y[0], x[1], y[1]];
}

/** The cells of one axis seen through [0, area) of a canvas at `start`, `size` long. */
function span(start: number, size: number, area: number): [number, number] | null {
  const a = Math.max(0, -start / size);
  const b = Math.min(1, (area - start) / size);
  if (!(b > a)) return null;
  const lo = Math.min(GRID - 1, Math.floor(a * GRID));
  const hi = Math.max(lo + 1, Math.min(GRID, Math.ceil(b * GRID)));
  return [lo, hi];
}

/** What the viewer shows now. `r` is null when delivery should not be narrowed. */
export interface Snapshot { mon: number; w: number; h: number; r: GridRect | null }
export interface ViewportHint extends Snapshot { t: 'viewport'; drag: boolean }

export interface PointerHooks {
  down(id: number, type?: string, primary?: boolean): void;
  move(id: number): void;
  up(id: number): void;
  /** Every pointer is gone (the window lost focus). */
  reset(): void;
}

export interface ViewportDeps {
  /** Computed on demand: monitor, canvas size at scale 1, and visible cells. */
  snapshot(): Snapshot;
  /** Runs `f` once soon (the next animation frame), to coalesce changes. */
  schedule(f: () => void): void;
  now(): number;
  /** Watch for a press on the picture, even at fit so we catch the first pinch. */
  watchPointers(hooks: PointerHooks): () => void;
  /** Follow movement and release outside the picture only while pressed. */
  watchContact(hooks: PointerHooks): () => void;
}

/** Mirror the host's outward pixel rounding. Skip hints the host cannot use. */
function eligible({ w, h, r }: Snapshot): GridRect | null {
  if (!r || w <= 0 || h <= 0) return null;
  const width = Math.ceil(r[2] * w / GRID) - Math.floor(r[0] * w / GRID);
  const height = Math.ceil(r[3] * h / GRID) - Math.floor(r[1] * h / GRID);
  const area = width * height;
  return width <= 16384 && height <= 16384 && area <= 512 * 1024 && area * 3 <= w * h ? r : null;
}

export type Viewport = ReturnType<typeof createViewport>;

export function createViewport(deps: ViewportDeps) {
  /** The socket the controller speaks for, and how it sends there. */
  let owner: object | null = null;
  let send: ((hint: ViewportHint) => boolean) | null = null;
  /** Bumped on every unbind, so a queued evaluation for an old socket does nothing. */
  let gen = 0;
  let queued = false;
  let refreshWanted = false;
  /** The last hint the host took that narrows delivery; null once cleared. */
  let last: ViewportHint | null = null;
  let lastAt = 0;
  const down = new Map<number, string>();
  let movedAt = -Infinity;
  let unwatch: (() => void) | null = null;
  let endContact: (() => void) | null = null;

  const dragging = () => down.size > 0 && deps.now() - movedAt < DRAG_PULSE_MS;

  function deliver(hint: ViewportHint) {
    if (!send || !send(hint)) return;
    last = hint.r === null ? null : hint;
    lastAt = deps.now();
  }

  function evaluate(refresh = false) {
    if (!send) return;
    const s = deps.snapshot();
    const r = eligible(s);
    const hint: ViewportHint = { t: 'viewport', mon: s.mon, w: s.w, h: s.h, r, drag: r !== null && dragging() };
    if (r === null) {
      if (last) deliver(hint);
      return;
    }
    if (last && same(hint, last) && !(refresh && hint.drag)) return;
    deliver(hint);
  }

  function changed() {
    if (!send || queued) return;
    queued = true;
    const g = gen;
    deps.schedule(() => {
      if (g !== gen) return;
      queued = false;
      const refresh = refreshWanted;
      refreshWanted = false;
      evaluate(refresh);
    });
  }

  const pointers: PointerHooks = {
    down(id, type = '', primary = false) {
      // A new primary touch means all earlier fingers lifted, even if the
      // browser missed an up. A mouse or pen may still be held separately.
      if (type === 'touch' && primary) {
        for (const [other, kind] of down) if (kind === 'touch') pointers.up(other);
      }
      down.set(id, type);
      endContact ??= deps.watchContact(pointers);
    },
    move(id) {
      if (!down.has(id)) return;
      movedAt = deps.now();
      // With no region out there is no drag to report; a view change that
      // makes one also reports the drag.
      if (!last) return;
      if (!last.drag) changed();
      else if (movedAt - lastAt >= DRAG_REFRESH_MS) { refreshWanted = true; changed(); }
    },
    up(id) {
      if (!down.delete(id) || down.size) return;
      release();
    },
    reset: release,
  };

  /** Said at once, not on the next frame: the host waits for it. */
  function release() {
    clearContact();
    if (last?.drag) evaluate();
  }

  function clearContact() {
    endContact?.();
    endContact = null;
    down.clear();
    movedAt = -Infinity;
    refreshWanted = false;
  }

  function reset(keepPointers = false) {
    gen++;
    queued = false;
    refreshWanted = false;
    if (!keepPointers) {
      unwatch?.();
      unwatch = null;
      clearContact();
    }
    owner = null;
    send = null;
    viewport.afterAck = undefined;
    last = null;
  }

  const viewport = {
    /** Armed only for the first successful ACK after a supported hello. */
    afterAck: undefined as ((sock: object) => void) | undefined,
    /** The host behind `sock` offered `viewport` at `lvl` (0: not offered). */
    bind(sock: object, sendOn: (hint: ViewportHint) => boolean, lvl: number, prior?: Promise<unknown>) {
      // Auto can switch resolution mid-pinch. Keep observing the fingers
      // across that hello, but forget the old picture and its hint.
      reset(sock === owner && lvl === 2);
      if (lvl !== 1 && lvl !== 2) return;
      owner = sock;
      // The same socket can announce a new picture while older decodes
      // are still queued. Their ACKs belong to the previous configuration.
      const g = gen;
      const arm = () => {
        if (gen !== g) return;
        viewport.afterAck = acked => {
          if (acked !== owner || gen !== g) return;
          viewport.afterAck = undefined;
          send = sendOn;
          if (lvl === 2) unwatch ??= deps.watchPointers(pointers);
          changed();
        };
      };
      if (prior) void prior.then(arm);
      else arm();
    },
    /** `sock` is gone or replaced: forget it without sending anything. */
    unbind(sock?: object) {
      if (sock === undefined || sock === owner) reset();
    },
    /** The view, visibility or settings changed. `now` skips coalescing. */
    changed(now = false) {
      if (now) evaluate();
      else changed();
    },
    /** A hidden viewer may never see the release that ended its drag. */
    inactive() {
      clearContact();
      if (last) deliver({ ...last, r: null, drag: false });
    },
    /** A monitor switch always sends a new hello before its first frame. */
    monitor() {
      if (last) deliver({ ...last, r: null, drag: false });
      reset();
    },
  };
  return viewport;
}

function same(a: ViewportHint, b: ViewportHint) {
  return a.mon === b.mon && a.w === b.w && a.h === b.h && a.drag === b.drag &&
    !!a.r && !!b.r && a.r.every((v, i) => v === b.r![i]);
}
