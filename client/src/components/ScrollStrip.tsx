import { createSignal, Show } from 'solid-js';
import { send } from '../connection';
import { isTouch, live, onPage, scrollStrip, sleeping, viewOnly } from '../state';
import { WHEEL_PER_PX } from '../touch';

/** Touch screens: a strip at the right edge. One finger dragged on it scrolls the
 *  machine, as two fingers do anywhere on the screen, and the content follows the
 *  finger. Turned on in Settings. Outside the stage, so touch.ts never sees it. */
export function ScrollStrip() {
  const [held, setHeld] = createSignal(false);
  let finger: number | null = null, lastY = 0, wheel = 0;
  const down = (e: PointerEvent) => {
    e.preventDefault();
    if (finger !== null) return;
    finger = e.pointerId;
    lastY = e.clientY;
    wheel = 0;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    setHeld(true);
  };
  const move = (e: PointerEvent) => {
    if (e.pointerId !== finger) return;
    e.preventDefault();
    wheel += (e.clientY - lastY) * WHEEL_PER_PX;
    lastY = e.clientY;
    const dy = Math.trunc(wheel);
    if (dy) { wheel -= dy; send({ t: 'w', dx: 0, dy }); }
  };
  const up = (e: PointerEvent) => {
    if (e.pointerId !== finger) return;
    finger = null;
    setHeld(false);
  };
  return (
    <Show when={isTouch() && scrollStrip() && live() && !sleeping() && !viewOnly() && !onPage()}>
      <div id="scroll-strip" class={{ held: held() }} aria-hidden="true"
        onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}
        onContextMenu={e => e.preventDefault()} />
    </Show>
  );
}
