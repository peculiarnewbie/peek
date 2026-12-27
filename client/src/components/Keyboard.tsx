// The keyboard dock at the bottom of the screen: always shown on phones and
// tablets, and toggleable from the toolbar on desktop as a fallback.
// Two faces: a text field that types through the phone's own keyboard, and
// a PC keyboard (with a Shift layer and an Fn layer of F-keys, numpad and
// navigation keys) for everything a phone keyboard lacks.
import { createSignal, For, onSettled } from 'solid-js';
import {
  dock, field, keyDown, keyUp, lockModifier, mods, sendDraft, setDock, shifted, tap, tapModifier,
} from '../keyboard';
import { setBottomInset } from '../screen';
import { isTouch, kbdOpen } from '../state';
import { Icon } from './Icons';

type Kind = 'key' | 'mod' | 'fn' | 'text' | 'gap';
interface KeyDef { code: string; label: string; shift?: string; w: number; kind: Kind; small?: boolean }

const key = (code: string, label: string, shift?: string, w = 1): KeyDef => ({ code, label, shift, w, kind: 'key' });
const wide = (code: string, label: string, w: number): KeyDef => ({ code, label, w, kind: 'key', small: label.length > 2 });
const small = (code: string, label: string, w = 1): KeyDef => ({ code, label, w, kind: 'key', small: true });
const mod = (code: string, label: string, w = 1): KeyDef => ({ code, label, w, kind: 'mod', small: label.length > 2 });
const gap = (w = 0.4): KeyDef => ({ code: '', label: '', w, kind: 'gap' });
const special = (kind: Kind, label: string, w = 1): KeyDef => ({ code: '', label, w, kind, small: label.length > 2 });
const letters = (s: string) => [...s].map(c => key('Key' + c.toUpperCase(), c, c.toUpperCase()));
const pairs = (codes: string[], plain: string, shift: string) => codes.map((c, i) => key(c, plain[i], shift[i]));
const DIGITS = [...'1234567890'].map(d => 'Digit' + d);

const BOTTOM_RIGHT = [mod('AltRight', 'Alt'), mod('MetaRight', 'Win'), small('ContextMenu', 'Menu'),
  mod('ControlRight', 'Ctrl'), special('text', '✎')];

const MAIN: KeyDef[][] = [
  [key('Backquote', '`', '~'), ...pairs(DIGITS, '1234567890', '!@#$%^&*()'), key('Minus', '-', '_'),
    key('Equal', '=', '+'), wide('Backspace', '⌫', 1.5)],
  [wide('Tab', 'Tab', 1.5), ...letters('qwertyuiop'), key('BracketLeft', '[', '{'), key('BracketRight', ']', '}'),
    key('Backslash', '\\', '|')],
  [wide('CapsLock', 'Caps', 1.75), ...letters('asdfghjkl'), key('Semicolon', ';', ':'), key('Quote', "'", '"'),
    wide('Enter', '↵', 1.75)],
  [mod('ShiftLeft', '⇧', 2.25), ...letters('zxcvbnm'), key('Comma', ',', '<'), key('Period', '.', '>'),
    key('Slash', '/', '?'), mod('ShiftRight', '⇧', 2.25)],
  [special('fn', 'Fn'), mod('ControlLeft', 'Ctrl'), mod('MetaLeft', 'Win'), mod('AltLeft', 'Alt'),
    key('Space', '', undefined, 5.5), ...BOTTOM_RIGHT],
];

const F = (n: number) => small('F' + n, 'F' + n);
const NUM = (d: string) => key('Numpad' + d, d);
const blank = (w = 1) => gap(w);
// Three blocks, as on a full-size keyboard: F-keys, numpad, navigation.
const FN: KeyDef[][] = [
  [small('Escape', 'Esc'), F(1), F(2), F(3), F(4), gap(),
    small('NumLock', 'Num'), key('NumpadDivide', '/'), key('NumpadMultiply', '*'), key('NumpadSubtract', '-'), gap(),
    small('Insert', 'Ins'), small('Home', 'Home'), small('PageUp', 'PgUp'), key('Backspace', '⌫')],
  [small('Tab', 'Tab'), F(5), F(6), F(7), F(8), gap(),
    NUM('7'), NUM('8'), NUM('9'), key('NumpadAdd', '+'), gap(),
    small('Delete', 'Del'), small('End', 'End'), small('PageDown', 'PgDn'), blank()],
  [blank(), F(9), F(10), F(11), F(12), gap(),
    NUM('4'), NUM('5'), NUM('6'), blank(), gap(),
    blank(), key('ArrowUp', '↑'), blank(), blank()],
  [mod('ShiftLeft', '⇧'), small('PrintScreen', 'PrtSc'), small('ScrollLock', 'ScrLk'), small('Pause', 'Pause'), blank(), gap(),
    NUM('1'), NUM('2'), NUM('3'), key('NumpadEnter', '↵'), gap(),
    key('ArrowLeft', '←'), key('ArrowDown', '↓'), key('ArrowRight', '→'), mod('ShiftRight', '⇧')],
  [special('fn', 'Fn'), mod('ControlLeft', 'Ctrl'), mod('MetaLeft', 'Win'), mod('AltLeft', 'Alt'), key('Space', ''), gap(),
    key('Numpad0', '0', undefined, 2), key('NumpadDecimal', '.'), blank(), gap(),
    mod('ControlRight', 'Ctrl'), mod('AltRight', 'Alt'), mod('MetaRight', 'Win'), special('text', '✎')],
];

const LONG_PRESS_MS = 450;

function Key(props: { def: KeyDef; fn: boolean; toggleFn: () => void }) {
  const d = props.def;
  const [down, setDown] = createSignal(false);
  let lockTimer: ReturnType<typeof setTimeout> | undefined, locked = false;
  // `down` is for its looks: in a quick tap it still reads false when the finger lifts.
  let pressed = false;

  const press = (e: PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();   // keep focus (and the phone's keyboard) where it is
    (e.currentTarget as Element).releasePointerCapture?.(e.pointerId);
    pressed = true;
    setDown(true);
    if (d.kind === 'key') keyDown(d.code);
    else if (d.kind === 'mod') {
      locked = false;
      lockTimer = setTimeout(() => { locked = true; navigator.vibrate?.(15); lockModifier(d.code); }, LONG_PRESS_MS);
    }
  };
  const release = (e: PointerEvent) => {
    if (!pressed) return;
    pressed = false;
    setDown(false);
    if (d.kind === 'key') keyUp();
    else if (d.kind === 'mod') { clearTimeout(lockTimer); if (!locked && e.type === 'pointerup') tapModifier(d.code); }
    else if (e.type !== 'pointerup') return;
    else if (d.kind === 'fn') props.toggleFn();
  };
  // ✎ switches on its click, not on pointerup: the text bar's Send button
  // takes its place under the finger, and the tap's click would land on Send,
  // pressing Enter on the host.
  const click = () => { if (d.kind === 'text') setDock('text'); };
  const label = () => (shifted() && d.shift) || d.label;
  return d.kind === 'gap'
    ? <div class="key gap" style={{ 'flex-grow': d.w }} />
    : <button class={['key', {
          down: down(), small: !!d.small, mod: d.kind === 'mod', space: d.code === 'Space',
          latched: d.kind === 'mod' && mods[d.code] === 'latched',
          locked: d.kind === 'mod' && mods[d.code] === 'locked',
          on: d.kind === 'fn' && props.fn,
        }]} tabindex={-1} style={{ 'flex-grow': d.w }}

        onPointerDown={press} onPointerUp={release} onPointerCancel={release} onPointerLeave={release} onClick={click}
        onContextMenu={e => e.preventDefault()}>{label()}</button>;
}

export function Keyboard() {
  let box!: HTMLDivElement;
  const [fn, setFn] = createSignal(false);

  // The remote screen is fitted into the space above the dock.
  onSettled(() => {
    const ro = new ResizeObserver(() => setBottomInset(box.offsetHeight));
    ro.observe(box);
    return () => ro.disconnect();
  });

  // Android's Back closes the phone's keyboard but leaves the field focused,
  // so the next tap anywhere would bring the keyboard back. Seeing the window
  // grow back to its full height while the field has focus means the
  // keyboard went away: let go of the field too.
  // Only once the keyboard has been seen open, though: while it is opening,
  // Chrome moves its own bars and the window can briefly be its full height
  // (or taller), which must not count as the keyboard closing.
  onSettled(() => {
    const height = () => window.visualViewport?.height ?? innerHeight;
    let full = height(), keyboardSeen = false;
    const onResize = () => {
      if (document.activeElement !== field.el) { full = height(); keyboardSeen = false; return; }
      if (height() < full - 150) keyboardSeen = true;
      else if (keyboardSeen && height() >= full - 80) { keyboardSeen = false; field.el?.blur(); }
    };
    addEventListener('resize', onResize);
    visualViewport?.addEventListener('resize', onResize);
    return () => { removeEventListener('resize', onResize); visualViewport?.removeEventListener('resize', onResize); };
  });

  // The phone keyboard's Enter sends the draft, and the keyboard stays open
  // to type the rest. It is a plain Enter key (enterkeyhint="enter"), not a
  // Send action: phones treat an action key as being done with the field and
  // close the keyboard. On an empty field, keys it reports as keys
  // (Backspace, arrows) go to the host.
  const onKeyDown = (e: KeyboardEvent) => {
    e.stopPropagation();
    const empty = !(e.currentTarget as HTMLTextAreaElement).value;
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendDraft(); }
    else if (empty && e.code && e.key.length > 1 && e.key !== 'Unidentified' && e.key !== 'Process') {
      e.preventDefault();
      tap(e.code);
    }
  };
  // Some keyboards send Enter as text rather than as a key: a line break
  // the field never shows, sent the same way.
  const onBeforeInput = (e: InputEvent) => {
    if (e.inputType !== 'insertLineBreak' && e.inputType !== 'insertParagraph') return;
    e.preventDefault();
    sendDraft();
  };

  // ⌫ in the bar is the host's Backspace, repeating while held.
  let repeat: ReturnType<typeof setTimeout> | undefined;
  const holdBackspace = (e: PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    tap('Backspace');
    const again = (wait: number) => { repeat = setTimeout(() => { tap('Backspace'); again(60); }, wait); };
    again(400);
  };
  const stopBackspace = () => clearTimeout(repeat);
  const keep = (e: PointerEvent) => e.preventDefault();   // buttons must not take focus from the field

  return (
    <div id="kbd" ref={box} class={{ show: isTouch() || kbdOpen(), keys: dock() === 'keys' }}>
      <div class="kbd-bar">
        <button class="kbd-btn" tabindex={-1} title="PC keyboard: Esc, Ctrl, F-keys, arrows…" onPointerDown={keep}
          onClick={() => setDock('keys')}><Icon name="keyboard" /></button>
        {/* A textarea, not an input: Chrome puts its autofill bar (passwords,
            cards, addresses) above the keyboard for inputs. */}
        <textarea id="kbd-text" ref={el => { field.el = el; }} placeholder="Send text" rows={1}
          autocomplete="off" autocapitalize="off" enterkeyhint="enter" onKeyDown={onKeyDown} onBeforeInput={onBeforeInput} />
        <button class="kbd-btn" tabindex={-1} title="Backspace on the host" onPointerDown={holdBackspace}
          onPointerUp={stopBackspace} onPointerCancel={stopBackspace} onPointerLeave={stopBackspace}>
          <Icon name="backspace" /></button>
        <button class="kbd-btn" tabindex={-1} title="Send the text; Enter when there is none" onPointerDown={keep}
          onClick={sendDraft}><Icon name="enter" /></button>
      </div>
      <div class="kbd-keys">
        <For each={fn() ? FN : MAIN}>{row =>
          <div class="kbd-row">
            <For each={row}>{d => <Key def={d} fn={fn()} toggleFn={() => setFn(!fn())} />}</For>
          </div>
        }</For>
      </div>
    </div>
  );
}
