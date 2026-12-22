import { SCREEN_PLUGIN } from '../plugin-mode';
import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from 'solid-js';
import { setStats, toggleStatsPin } from '../actions';
import { cv, focusScreen } from '../screen';
import { send } from '../connection';
import { current, HOSTED } from '../hosted';
import { active, cfg, isTouch, keepRecord, live, sentScale, sleeping, statsMode, statsPinned, tabHidden } from '../state';
import { first, L, opened, RATE_SECONDS, rate, S, shown } from '../stats';
import { downloadStats, hostSince, lastMovingFrame, lastQualityStep, latestHost, type HostRec } from '../statlog';
import { askConfirm, bytes, duration, ms, perSec, store } from '../util';
import { dropPages, own, pageProviders, pages, refreshOwn } from '../views';
import { Icon } from './Icons';
import { Figure, Items } from './View';
import { appPages, openPage } from './Frame';

/** Served by a host: read its descriptor; Frame refreshes it after changes. */
if (!HOSTED && !SCREEN_PLUGIN) void refreshOwn();

/** Title bar height: the part of the panel always kept inside the window. */
const HEAD = 40;

function niceScale(peakKb: number) {
  const [unit, div] = peakKb >= 1024 ? ['MB/s', 1024] : ['KB/s', 1];
  const v = Math.max(peakKb / div, unit === 'KB/s' ? 10 : 1);
  const p = 10 ** Math.floor(Math.log10(v));
  const top = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].map(s => s * p).find(s => s >= v)!;
  return { max: top * div, label: (n: number) => String(+(n / div).toFixed(2)), unit };
}

/** Why the host last stepped motion quality (engine.rs, `Session::note_ack`). */
const STEP_WHY: Record<string, string> = {
  moderate: 'replies slow (50–100 ms), four in a row',
  congested: 'replies late (over 100 ms)',
  severe: 'a reply very late (over 250 ms)',
  stall: 'no reply for 8 s',
  recover: 'replies prompt again, so a step back up',
};
/** Why scrolls went as tiles rather than a copy (engine.rs, `Refusal`). */
const SCROLL_WHY: [string, string][] = [
  ['superseded', 'overtaken by the next'], ['behind', 'canvas behind'], ['pending', 'tiles still to send'],
  ['scale', 'odd distance at half resolution'], ['off', 'copies off'],
];
const sizeName = (stretch: number) => stretch === 2 ? 'half' : `1/${stretch}`;

/** What the host's own figures (statlog.ts) say about motion, the link and scrolls. */
function hostRows(): [string, string][] {
  const host = latestHost();
  if (!host) return [['Host figures', 'none yet (an older peek, or nothing sent)']];
  const recent = hostSince(60_000);
  const total = (pick: (h: HostRec) => number) => recent.reduce((a, h) => a + pick(h), 0);
  const rows: [string, string][] = [];
  const f = lastMovingFrame(), step = lastQualityStep();
  let motion = host.bo ? `${host.bo} of ${host.max} steps down` : 'not stepped down';
  if (f) motion += `; last moving frame q${f.q}${f.stretch > 1 ? `, ${sizeName(f.stretch)} size` : ''}`;
  rows.push(['Motion quality', motion]);
  if (step?.why) rows.push(['Last step', `${STEP_WHY[step.why] ?? step.why}, ${duration(performance.now() - step.at)} ago`]);
  const link = [host.bw != null ? `${(host.bw * 8 / 1e6).toFixed(1)} Mbit/s` : 'speed not measured yet'];
  if (host.rtt0 != null) link.push(`${ms(host.rtt0)} round trip at best`);
  if (host.cong) link.push('congested');
  rows.push(['Link, as the host sees it', link.join(', ')]);
  const acks = [0, 1, 2, 3].map(i => total(h => h.acks[i] ?? 0));
  if (acks.some(n => n)) {
    const worst = Math.max(...recent.map(h => h.xmax));
    rows.push(['Replies, last minute',
      `${acks[0]} prompt, ${acks[1]} slow, ${acks[2] + acks[3]} late; slowest ${ms(worst)} over the best`]);
  }
  const sc = (k: string) => total(h => h.scroll[k] ?? 0);
  if (sc('found') || sc('missed') || sc('small')) {
    const tiles = SCROLL_WHY.filter(([k]) => sc(k)).map(([k, say]) => `${sc(k)} ${say}`);
    let text = `${sc('found')} found, ${sc('copied')} sent as copies`;
    if (tiles.length) text += `; as tiles: ${tiles.join(', ')}`;
    if (sc('missed')) text += `; ${sc('missed')} large changes matched no scroll`;
    if (sc('small')) text += `; ${sc('small')} too small to copy`;
    rows.push(['Scrolls, last minute', text]);
  }
  return rows;
}

export function Stats() {
  let box!: HTMLDivElement, chart!: HTMLCanvasElement, tip!: HTMLDivElement;

  // ---- position ----
  // Dragged by its title bar. The position is remembered; it is kept inside
  // the window (at least the title bar) without being overwritten by that.
  let pos = (() => {
    try {
      const p = JSON.parse(store.get('stats-pos') ?? '');
      if (Number.isFinite(p.x) && Number.isFinite(p.y)) return p as { x: number; y: number };
    } catch {}
    return { x: 8, y: 56 };
  })();
  function place() {
    const compact = isTouch() || innerWidth <= 640;
    const head = compact ? 34 : HEAD;
    const x = Math.min(Math.max(pos.x, 0), Math.max(innerWidth - (box.offsetWidth || (compact ? 280 : 320)), 0));
    const y = Math.min(Math.max(pos.y, 0), Math.max(innerHeight - head, 0));
    box.style.left = x + 'px';
    box.style.top = y + 'px';
    const avail = Math.max(innerHeight - y - 8, head);
    // Keep the panel short and scrollable on phones so the desktop stays visible.
    box.style.maxHeight = (compact ? Math.min(avail, Math.max(Math.round(innerHeight * 0.4), 210)) : avail) + 'px';
  }

  // While dragging, the window takes every pointer event first (capture phase)
  // and stops it there, so none reaches the remote screen underneath, even
  // when the pointer outruns the panel.
  const [dragging, setDragging] = createSignal(false);
  let drag: { id: number; dx: number; dy: number } | null = null;
  function startDrag(e: PointerEvent) {
    if (e.button !== 0 || (e.target as Element).closest('button')) return;
    const r = box.getBoundingClientRect();
    drag = { id: e.pointerId, dx: e.clientX - r.left, dy: e.clientY - r.top };
    try { (e.currentTarget as Element).setPointerCapture(e.pointerId); } catch {}
    setDragging(true);
    e.preventDefault();
  }
  const moveDrag = (e: PointerEvent) => {
    if (!drag || e.pointerId !== drag.id) return;
    e.stopPropagation();
    pos = { x: e.clientX - drag.dx, y: e.clientY - drag.dy };
    place();
  };
  const endDrag = (e: PointerEvent) => {
    if (!drag || e.pointerId !== drag.id) return;
    e.stopPropagation();
    drag = null;
    setDragging(false);
    const r = box.getBoundingClientRect();
    pos = { x: Math.round(r.left), y: Math.round(r.top) };
    store.set('stats-pos', JSON.stringify(pos));
    focusScreen();
  };
  const onResize = () => { place(); drawChart(); };
  onSettled(() => {
    addEventListener('pointermove', moveDrag, true);
    addEventListener('pointerup', endDrag, true);
    addEventListener('pointercancel', endDrag, true);
    addEventListener('resize', onResize);
    return () => {
      removeEventListener('pointermove', moveDrag, true);
      removeEventListener('pointerup', endDrag, true);
      removeEventListener('pointercancel', endDrag, true);
      removeEventListener('resize', onResize);
    };
  });

  // ---- figures ----
  const total = () => {
    shown();
    return L.host != null && L.rtt != null && L.client != null ? L.host + L.rtt / 2 + L.client : null;
  };
  const latencyParts = () => { shown(); return [L.host, L.rtt == null ? null : L.rtt / 2, L.client]; };
  const average = () => { shown(); return rate.length ? rate.reduce((a, b) => a + b, 0) / rate.length : 0; };
  const peak = () => { shown(); return rate.length ? Math.max(...rate) : 0; };
  const scale = () => niceScale(peak());
  const details = () => {
    const s = shown();
    const state = !live() ? 'offline' : sleeping() ? 'paused' : tabHidden() ? 'tab hidden' : 'live';
    return [
      ['Frames', s.fps ? `${s.fps}/s, ${s.rects.toFixed(1)} rectangles each` : 'none, screen unchanged'],
      ['Last frame', S.lastSize ? `${bytes(S.lastSize)}, ${S.lastKind}` : '–'],
      ...hostRows(),
      ['Sending', `${perSec(s.kbOut)} (input and acks)`],
      ['Host', `${ms(L.host)} from capture to send`],
      ['Network', `${ms(L.rtt)} round trip, half counted`],
      ['Browser', `${ms(L.client)} from receive to draw`],
      ['First frame', first.connect == null ? '–'
        : `${ms(first.connect)} after connecting` + (first.page == null ? '' : `, ${ms(first.page)} after opening the page`)],
      ['Stream', `${cv.width} × ${cv.height}, ${cfg.quality} quality, ${cfg.soft ? 'soft' : 'sharp'} motion, ${cfg.lossless ? 'lossless' : 'JPEG'} text, ≤ ${cfg.fps} fps`],
      ['State', state],
    ];
  };

  async function save() {
    try {
      await downloadStats({
        machine: HOSTED ? current()?.name ?? 'machine' : location.hostname,
        // (Remaps are left out: they say nothing about the stream.)
        settings: { ...cfg, keyMap: undefined, shortcuts: undefined, sentScale: sentScale() },
        canvas: { w: cv.width, h: cv.height },
      });
    } catch (err) {
      console.error('Could not save the stats:', err);
    }
    focusScreen();
  }

  // ---- chart ----
  // Bar chart of KB/s received per second. One series, so no legend: the
  // section title names it. Hovering a bar shows its value.
  const [hoverX, setHoverX] = createSignal<number | null>(null);
  function geometry() {
    const w = chart.clientWidth, h = chart.clientHeight, gutter = 34;
    return { w, h, gutter, top: 6, bottom: h - 1, slot: (w - gutter) / RATE_SECONDS };
  }
  function hoveredBar() {
    const x = hoverX();
    if (x == null) return -1;
    const { gutter, slot } = geometry();
    const i = Math.floor((x - gutter) / slot) - (RATE_SECONDS - rate.length);
    return i >= 0 && i < rate.length ? i : -1;
  }
  function drawChart() {
    if (untrack(statsMode) !== 'open') return;   // (and a hidden body draws nothing: its width is 0)
    const { w, h, gutter, top, bottom, slot } = geometry();
    if (!w) return;
    const dpr = devicePixelRatio || 1;
    if (chart.width !== Math.round(w * dpr) || chart.height !== Math.round(h * dpr)) {
      chart.width = Math.round(w * dpr); chart.height = Math.round(h * dpr);
    }
    const g = chart.getContext('2d')!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    const css = getComputedStyle(document.documentElement);
    const color = (name: string) => css.getPropertyValue(name).trim();
    const sc = scale();
    const y = (v: number) => bottom - (v / sc.max) * (bottom - top);

    // Gridlines (hairline) with clean tick labels in the left gutter.
    g.font = `11px ${color('--sans')}`; g.textAlign = 'right'; g.textBaseline = 'middle';
    for (const v of [0, sc.max / 2, sc.max]) {
      const yy = Math.round(y(v)) + 0.5;
      g.strokeStyle = v === 0 ? color('--axis') : color('--grid'); g.lineWidth = 1;
      g.beginPath(); g.moveTo(gutter, yy); g.lineTo(w, yy); g.stroke();
      g.fillStyle = color('--muted');
      g.fillText(sc.label(v), gutter - 6, Math.min(Math.max(yy, 6), h - 6));
    }

    // Bars: newest on the right, 2px gap between neighbours, rounded tops.
    const hovered = hoveredBar();
    const bw = Math.max(1, Math.min(24, slot - 2));
    rate.forEach((v, i) => {
      if (v <= 0) return;
      const x = gutter + (RATE_SECONDS - rate.length + i) * slot + (slot - bw) / 2;
      const barTop = Math.min(y(v), bottom - 1);
      const r = Math.min(4, bw / 2, bottom - barTop);
      g.fillStyle = i === hovered ? color('--s1-hover') : color('--s1');
      g.beginPath(); g.roundRect(x, barTop, bw, bottom - barTop, [r, r, 0, 0]); g.fill();
    });
    showTip(hovered, hovered >= 0 ? y(rate[hovered]) : 0);
  }
  // The tooltip sits just above the hovered bar, kept inside the chart.
  function showTip(i: number, barTop: number) {
    if (i < 0) { tip.style.display = 'none'; return; }
    const { gutter, slot } = geometry();
    const ago = rate.length - 1 - i;
    const b = document.createElement('b'), span = document.createElement('span');
    b.textContent = perSec(rate[i]);
    span.textContent = ago ? `${ago} s ago` : 'last second';
    tip.replaceChildren(b, span);
    const x = gutter + (RATE_SECONDS - rate.length + i + 0.5) * slot;
    tip.style.display = 'block';
    tip.style.left = Math.min(Math.max(x, 44), chart.clientWidth - 44) + 'px';
    tip.style.top = Math.max(barTop - 6, tip.offsetHeight) + 'px';
  }

  // Redraw every second, on hover, and when the panel opens or is pinned.
  createEffect(() => { shown(); hoverX(); statsPinned(); return statsMode() === 'open'; }, open => { if (open) { place(); drawChart(); } });
  // While the panel shows on a live connection, watch what the machine's
  // providers have for it: each sends its view now, and again as it changes.
  const watched = createMemo(
    () => !SCREEN_PLUGIN && live() && statsMode() !== 'off' && active() ? pageProviders(HOSTED ? current() : own()) : [],
    { equals: (a, b) => a.join() === b.join() });
  createEffect(watched, names => {
    for (const p of names) {
      send({ t: 'open', p });
      send({ t: 'to', p, m: { t: 'view', place: 'page' } });
    }
    return () => {
      for (const p of names) send({ t: 'close', p });
      dropPages();
    };
  });

  return (
    <div id="stats" class={['panel', { show: statsMode() !== 'off', pinned: statsPinned(), dragging: dragging() }]} ref={box}

      // Opening on hover: draw at once rather than at the next one-second tick.
      onMouseEnter={drawChart}>
      <div id="stats-head" onPointerDown={startDrag}>
        <span id="stats-title">Stats</span>
        <span id="stats-sum">{`${shown().fps} fps · ${perSec(shown().kbIn)} · ${ms(total())}`}</span>
        <button id="b-stats-pin" class="tb icon" tabindex={-1} aria-pressed={statsPinned() ? 'true' : 'false'}
          title={statsPinned() ? 'Unpin' : 'Pin'} onClick={toggleStatsPin}><Icon name="pin" /></button>
        <button id="b-close" class="tb icon" tabindex={-1} title="Close"
          onClick={() => { setStats('off'); focusScreen(); }}><Icon name="x" /></button>
      </div>
      <div id="stats-body">
        <div class="tiles">
          <div class="tile"><div class="k">Frame rate</div><div class="v"><Figure text={`${shown().fps} fps`} /></div></div>
          <div class="tile"><div class="k">Receiving</div><div class="v"><Figure text={perSec(shown().kbIn)} /></div></div>
          <div class="tile"><div class="k">Latency</div><div class="v">
            <Figure text={total() == null ? '– ms' : ms(total())} /></div></div>
        </div>

        {/* What the machine's other providers ask to be shown here (views.ts). */}
        <For each={Object.keys(pages)}>{name => (
          <div class="section">
            <Show when={pages[name]?.title}>
              <div class="section-title"><span>{pages[name].title}</span><span class="aside">{pages[name].aside}</span></div>
            </Show>
            <Items items={pages[name]?.items ?? []}
              onOpen={!SCREEN_PLUGIN && appPages().includes(name) ? route => openPage(name, route) : undefined}
              onPress={item => { void (item.confirm ? askConfirm(item.confirm) : Promise.resolve(true)).then(ok => { if (ok) send({ t: 'to', p: name, m: { t: 'do', do: item.do } }); }); }} />
          </div>
        )}</For>

        <div class="section">
          <div class="section-title">
            <span>{`Received per second, ${scale().unit}`}</span><span class="aside">last 60 s</span>
          </div>
          <div id="chart-wrap">
            <canvas id="chart" ref={chart}
              onPointerMove={e => setHoverX(e.clientX - chart.getBoundingClientRect().left)}
              onPointerLeave={() => setHoverX(null)} />
            <div id="tip" ref={tip} />
          </div>
          <div class="chart-foot">
            <span>Average <b>{perSec(average())}</b></span><span>Peak <b>{perSec(peak())}</b></span>
          </div>
        </div>

        <div class="section">
          <div class="section-title"><span>Latency</span><span class="aside">screen change → drawn here</span></div>
          <div id="lat-bar">
            <For each={['--s1', '--s2', '--s3']}>{(c, i) =>
              <div style={{ background: `var(${c})`, flex: `${total() ? (latencyParts()[i()] ?? 0) / total()! : 0} 1 0` }} />
            }</For>
          </div>
          <div class="legend">
            <span><i style={{ background: 'var(--s1)' }} />Host <b>{ms(latencyParts()[0])}</b></span>
            <span><i style={{ background: 'var(--s2)' }} />Network <b>{ms(latencyParts()[1])}</b></span>
            <span><i style={{ background: 'var(--s3)' }} />Browser <b>{ms(latencyParts()[2])}</b></span>
          </div>
        </div>

        <div class="section">
          <div class="section-title"><span>This session</span><span class="aside">resets on reload</span></div>
          <div class="session">
            <div><div class="k">Received</div><div class="v">{(shown(), bytes(S.totalIn))}</div></div>
            <div><div class="k">Sent</div><div class="v">{(shown(), bytes(S.totalOut))}</div></div>
            <div><div class="k">Open for</div><div class="v">{(shown(), duration(performance.now() - opened))}</div></div>
            <div title="From connecting to the screen drawn here">
              <div class="k">First frame</div><div class="v">{(shown(), ms(first.connect))}</div></div>
          </div>
        </div>

        <details>
          <summary><Icon name="chev" />Details</summary>
          <table id="details"><tbody>
            <For each={details()} keyed={false}>{row => <tr><td>{row()[0]}</td><td>{row()[1]}</td></tr>}</For>
          </tbody></table>
        </details>

        <div class="stats-foot">
          <button class="btn alt small" tabindex={-1} disabled={!keepRecord()} onClick={() => void save()}>
            <Icon name="download" />Download</button>
          <span>{keepRecord() ? 'the last few minutes in detail, as a file' : 'nothing kept: Settings, General'}</span>
        </div>
      </div>
    </div>
  );
}
