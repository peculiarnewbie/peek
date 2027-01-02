// Settings, Keyboard: when desktop shortcuts and Super go to the machine,
// and remaps, which nothing applies unless set up here.
import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js';
import { setRecordingKeys } from '../state';
import { MAX_DOES, MAX_SEND_KEYS, same, setSetting, valueAt, type SendKey } from '../settings';
import { CLIENT_OS, comboLabel, keyLabel, KEYS, MOD_OF, MODS, modLabel, type KeyGroup, type Mod } from '../keynames';
import type { Combo, KeyRule, ShortcutRule } from '../keymap';
import { ALL_BUILT_IN, sameCombo } from '../sendkeys';
import { Icon } from './Icons';
import { Choice, Row, scope } from './SettingsRow';
import { NATIVE } from '../util';

const MAC = CLIENT_OS === 'mac' || CLIENT_OS === 'ios';
/** The machine's own names for keys: its OS is not known here. */
const HOST_OS = 'other';

/** Remaps offered with one click; none applies unless picked. */
const KEY_PRESETS: { label: string; rules: KeyRule[]; mac?: boolean }[] = [
  { label: `Right ${modLabel('alt')} → Super`, rules: [{ from: 'AltRight', to: 'MetaLeft' }] },
  { label: 'Caps Lock → Ctrl', rules: [{ from: 'CapsLock', to: 'ControlLeft' }] },
  { label: 'Menu → Super', rules: [{ from: 'ContextMenu', to: 'MetaLeft' }] },
  { label: 'Swap Cmd and Ctrl', mac: true, rules: [
    { from: 'MetaLeft', to: 'ControlLeft' }, { from: 'MetaRight', to: 'ControlRight' },
    { from: 'ControlLeft', to: 'MetaLeft' }, { from: 'ControlRight', to: 'MetaRight' },
  ] },
];
/** Cmd+letter as Ctrl+letter for editing, as a Mac user expects. Only keys a
 *  page may keep from the browser: Cmd+W, Cmd+T and Cmd+Q never reach it. */
const MAC_EDITING: ShortcutRule[] = [
  ...['KeyA', 'KeyB', 'KeyC', 'KeyF', 'KeyI', 'KeyK', 'KeyO', 'KeyP', 'KeyS', 'KeyU', 'KeyV', 'KeyX', 'KeyZ']
    .map(key => ({ from: { mods: ['meta'] as Mod[], key }, to: { mods: ['ctrl'] as Mod[], key } })),
  { from: { mods: ['meta', 'shift'], key: 'KeyZ' }, to: { mods: ['ctrl', 'shift'], key: 'KeyZ' } },
];

// ---- picking keys ----

/** Stops the key press being waited for, if any: one at a time. */
let stopRecording: (() => void) | null = null;
const cancelRecording = () => stopRecording?.();

/** Wait for a key press, for a remap. `take` returns true when it has what
 *  it wants; Escape gives up. Keys go nowhere else meanwhile. Waiting for
 *  another, or leaving the section, gives up too. */
function record(take: (e: KeyboardEvent, held: ReadonlySet<string>) => boolean, done: () => void) {
  cancelRecording();
  const held = new Set<string>();
  const stop = () => {
    if (stopRecording !== stop) return;
    stopRecording = null;
    removeEventListener('keydown', onDown, true);
    removeEventListener('keyup', onUp, true);
    setRecordingKeys(false);
    done();
  };
  const onDown = (e: KeyboardEvent) => {
    e.preventDefault(); e.stopPropagation();
    if (e.code === 'Escape' && !held.size) { stop(); return; }
    if (!e.code || e.code === 'Unidentified' || e.repeat) return;
    held.add(e.code);
    if (take(e, held)) stop();
  };
  const onUp = (e: KeyboardEvent) => { e.preventDefault(); held.delete(e.code); };
  stopRecording = stop;
  setRecordingKeys(true);
  addEventListener('keydown', onDown, true);
  addEventListener('keyup', onUp, true);
}

const GROUPS = [...new Set(KEYS.map(k => k.group))] as KeyGroup[];
/** Every key the machine knows, by group. */
function KeySelect(props: { value: string; os: typeof CLIENT_OS | 'other'; pick: (code: string) => void; label: string; noMods?: boolean }) {
  return (
    <select class="keysel" aria-label={props.label} value={props.value} onChange={e => props.pick(e.currentTarget.value)}>
      <For each={GROUPS.filter(g => !(props.noMods && g === 'Modifiers'))}>{g =>
        <optgroup label={g}>
          <For each={KEYS.filter(k => k.group === g)}>{k => <option value={k.code}>{keyLabel(k.code, props.os)}</option>}</For>
        </optgroup>
      }</For>
    </select>
  );
}

/** A key: chosen from the list, or by pressing it. */
function KeyField(props: { value: string; os: typeof CLIENT_OS | 'other'; label: string; pick: (code: string) => void }) {
  const [listening, setListening] = createSignal(false);
  const listen = () => {
    setListening(true);
    record(e => { props.pick(e.code); return true; }, () => setListening(false));
  };
  return (
    <span class="keyfield">
      <KeySelect value={props.value} os={props.os} label={props.label} pick={props.pick} />
      <button class={['press', { on: listening() }]} tabindex={-1} title="Press the key instead" onClick={listen}>
        {listening() ? 'Press a key…' : <Icon name="keyboard" />}
      </button>
    </span>
  );
}

const without = (set: ReadonlySet<string>, code: string) => new Set([...set].filter(c => c !== code));
/** Modifiers as they would reach the machine, after key remaps. */
function heldMods(held: ReadonlySet<string>, rules: readonly KeyRule[]): Mod[] {
  const mods = new Set<Mod>();
  for (const c of held) { const m = MOD_OF[rules.find(r => r.from === c)?.to ?? c]; if (m) mods.add(m); }
  return MODS.filter(m => mods.has(m));
}

/** A combination: modifiers to switch, a key to pick, or the whole thing pressed. */
function ComboField(props: { value: Combo; os: typeof CLIENT_OS | 'other'; label: string; pick: (c: Combo) => void }) {
  const [listening, setListening] = createSignal(false);
  const listen = () => {
    setListening(true);
    const rules = valueAt(scope(), 'keyMap');
    record((e, held) => {
      const key = rules.find(r => r.from === e.code)?.to ?? e.code;
      if (MOD_OF[key]) return false;   // a modifier: wait for the key
      props.pick({ mods: heldMods(without(held, e.code), rules), key });
      return true;
    }, () => setListening(false));
  };
  const toggle = (m: Mod) => {
    const mods = props.value.mods.includes(m) ? props.value.mods.filter(x => x !== m) : [...props.value.mods, m];
    props.pick({ ...props.value, mods: MODS.filter(x => mods.includes(x)) });
  };
  return (
    <span class="combofield" aria-label={props.label}>
      <For each={MODS}>{m =>
        <button class="modchip" tabindex={-1} aria-pressed={props.value.mods.includes(m) ? 'true' : 'false'}
          onClick={() => toggle(m)}>{modLabel(m, props.os)}</button>
      }</For>
      <KeySelect value={props.value.key} os={props.os} label={`${props.label}: key`} noMods
        pick={key => props.pick({ ...props.value, key })} />
      <button class={['press', { on: listening() }]} tabindex={-1} title="Press the combination instead" onClick={listen}>
        {listening() ? 'Press it…' : <Icon name="keyboard" />}
      </button>
    </span>
  );
}

function KeyRemaps() {
  const rules = () => valueAt(scope(), 'keyMap');
  const save = (next: KeyRule[]) => setSetting(scope(), 'keyMap', next);
  const [adding, setAdding] = createSignal(false);
  const add = () => {
    setAdding(true);
    record(e => { save([...rules(), { from: e.code, to: e.code }]); return true; }, () => setAdding(false));
  };
  const presets = () => KEY_PRESETS.filter(p => !p.mac || MAC);
  return (
    <Row key="keyMap" title="Key remaps" wide
      desc="A key pressed here becomes another key on the machine. Pick a key your own desktop does not use, so it reaches the browser: Right Alt as Super, say, when your desktop takes Super for itself.">
      <div class="rules">
        <For each={rules()}>{(r, i) =>
          <div class="rule">
            <span class="side">Here</span>
            <KeyField value={r.from} os={CLIENT_OS} label="Key pressed here"
              pick={from => save(rules().map((x, j) => j === i() ? { ...x, from } : x))} />
            <button class="tb icon" tabindex={-1} title="Remove" aria-label={`Remove ${keyLabel(r.from)} → ${keyLabel(r.to, HOST_OS)}`}
              onClick={() => save(rules().filter((_, j) => j !== i()))}><Icon name="x" /></button>
            <span class="side">On the machine</span>
            <KeyField value={r.to} os={HOST_OS} label="Key on the machine"
              pick={to => save(rules().map((x, j) => j === i() ? { ...x, to } : x))} />
          </div>
        }</For>
        <div class="rule-add">
          <button class="btn small alt" tabindex={-1} onClick={add} disabled={adding()}>
            {adding() ? 'Press the key to remap… (Esc to cancel)' : 'Add a key remap'}
          </button>
          <For each={presets().filter(p => !p.rules.every(x => rules().some(y => same(x, y))))}>{p =>
            <button class="chip" tabindex={-1} title="Add this remap" onClick={() => save([...rules().filter(x => !p.rules.some(y => y.from === x.from)), ...p.rules])}>
              <Icon name="plus" />{p.label}
            </button>
          }</For>
        </div>
      </div>
    </Row>
  );
}

function ShortcutRemaps() {
  const rules = () => valueAt(scope(), 'shortcuts');
  const save = (next: ShortcutRule[]) => setSetting(scope(), 'shortcuts', next);
  const [adding, setAdding] = createSignal(false);
  const add = () => {
    setAdding(true);
    const keyRules = valueAt(scope(), 'keyMap');
    record((e, held) => {
      const key = keyRules.find(r => r.from === e.code)?.to ?? e.code;
      if (MOD_OF[key]) return false;
      const from = { mods: heldMods(without(held, e.code), keyRules), key };
      save([...rules(), { from, to: { ...from, mods: [...from.mods] } }]);
      return true;
    }, () => setAdding(false));
  };
  const missing = () => MAC_EDITING.filter(x => !rules().some(y => same(x.from, y.from)));
  return (
    <Row key="shortcuts" title="Shortcut remaps" wide
      desc="A combination pressed here becomes another on the machine. Its modifiers wait to be sent until it is clear the combination is not one of these.">
      <div class="rules">
        <For each={rules()}>{(r, i) =>
          <div class="rule">
            <span class="side">Here</span>
            <ComboField value={r.from} os={CLIENT_OS} label="Pressed here"
              pick={from => save(rules().map((x, j) => j === i() ? { ...x, from } : x))} />
            <button class="tb icon" tabindex={-1} title="Remove"
              aria-label={`Remove ${comboLabel(r.from.mods, r.from.key)} → ${comboLabel(r.to.mods, r.to.key, HOST_OS)}`}
              onClick={() => save(rules().filter((_, j) => j !== i()))}><Icon name="x" /></button>
            <span class="side">On the machine</span>
            <ComboField value={r.to} os={HOST_OS} label="On the machine"
              pick={to => save(rules().map((x, j) => j === i() ? { ...x, to } : x))} />
          </div>
        }</For>
        <div class="rule-add">
          <button class="btn small alt" tabindex={-1} onClick={add} disabled={adding()}>
            {adding() ? 'Press the combination… (Esc to cancel)' : 'Add a shortcut remap'}
          </button>
          <Show when={MAC && missing().length}>
            <button class="chip" tabindex={-1} title="Cmd+C, Cmd+V, Cmd+Z and the like become Ctrl+C, Ctrl+V, Ctrl+Z"
              onClick={() => save([...rules(), ...missing()])}>
              <Icon name="plus" />Cmd+letter as Ctrl+letter, for editing
            </button>
          </Show>
        </div>
      </div>
    </Row>
  );
}

/** A combination in the machine's names: one modifier alone is its name (Super). */
const sendKeyLabel = (k: Combo) =>
  !k.mods.length && MOD_OF[k.key] ? modLabel(MOD_OF[k.key], HOST_OS) : comboLabel(k.mods, k.key, HOST_OS);

/** Which of the Send keys menu's own combinations it offers. */
function BuiltInKeys() {
  const hidden = () => valueAt(scope(), 'hideKeys');
  const isShown = (k: Combo) => !hidden().some(h => sameCombo(h, k));
  const toggle = (k: Combo) =>
    setSetting(scope(), 'hideKeys', isShown(k) ? [...hidden(), k] : hidden().filter(h => !sameCombo(h, k)));
  return (
    <Row key="hideKeys" title="Send keys menu" wide
      desc="The toolbar's Keys menu presses these on the machine, for combinations your desktop keeps for itself, so the browser never sees them. Click one to leave it out of the menu, or to put it back.">
      <div class="rule-add">
        <For each={ALL_BUILT_IN}>{b =>
          <button class="modchip" tabindex={-1} aria-pressed={isShown(b.combo) ? 'true' : 'false'}
            title={isShown(b.combo) ? 'In the menu: click to leave it out' : 'Left out: click to put it back'}
            onClick={() => toggle(b.combo)}>
            {sendKeyLabel(b.combo)}<Show when={b.windows}><span class="only"> · Windows</span></Show>
          </button>
        }</For>
      </div>
    </Row>
  );
}

/** The user's own combinations in the toolbar's Send keys menu. Typed in
 *  rather than pressed: they are the ones this computer's desktop keeps. */
function OwnKeys() {
  const list = () => valueAt(scope(), 'sendKeys');
  const save = (next: SendKey[]) => setSetting(scope(), 'sendKeys', next);
  const put = (i: number, k: SendKey) => save(list().map((x, j) => j === i ? k : x));
  /** What it does: none when left empty. */
  const withDoes = (k: Combo, does: string | undefined): SendKey => {
    const d = does?.trim().slice(0, MAX_DOES);
    return d ? { mods: k.mods, key: k.key, does: d } : { mods: k.mods, key: k.key };
  };
  const [draft, setDraft] = createSignal<Combo>({ mods: ['meta'], key: 'Tab' });
  const full = () => list().length >= MAX_SEND_KEYS;
  return (
    <Row key="sendKeys" title="Your own in the Send keys menu" wide
      desc="Combinations of your own, after those above in the menu, each with what it does there if you like.">
      <div class="rules">
        <For each={list()}>{(k, i) =>
          <div class="sendkey">
            <ComboField value={k} os={HOST_OS} label="Combination" pick={v => put(i(), withDoes(v, k.does))} />
            <input class="sinput" placeholder="What it does" maxlength={MAX_DOES} value={k.does ?? ''}
              aria-label={`What ${comboLabel(k.mods, k.key, HOST_OS)} does`}
              onChange={e => put(i(), withDoes(k, e.currentTarget.value))} />
            <button class="tb icon" tabindex={-1} title="Remove" aria-label={`Remove ${comboLabel(k.mods, k.key, HOST_OS)}`}
              onClick={() => save(list().filter((_, j) => j !== i()))}><Icon name="x" /></button>
          </div>
        }</For>
        <div class="rule-add">
          <ComboField value={draft()} os={HOST_OS} label="New combination" pick={setDraft} />
          <button class="btn small alt" tabindex={-1} disabled={full() || list().some(x => sameCombo(x, draft()))}
            title={full() ? `The menu is full: ${MAX_SEND_KEYS} at most. Remove one to add another.` : undefined}
            onClick={() => { if (!full()) save([...list(), withDoes(draft(), undefined)]); }}>{full() ? 'The menu is full' : 'Add to the menu'}</button>
        </div>
      </div>
    </Row>
  );
}

const canLock = typeof navigator !== 'undefined' && !!(navigator as { keyboard?: { lock?: unknown } }).keyboard?.lock;

export function KeyboardSection() {
  // A key press waited for belongs to the remap and machine it was for: it
  // ends with this section (Settings closed, another tab) or another machine.
  createEffect(scope, () => cancelRecording());
  onCleanup(cancelRecording);
  return (
    <>
      <Show when={!NATIVE}><Choice key="lockKeys" title="Desktop shortcuts in fullscreen" options={[[false, 'Stay here'], [true, 'Go to the machine']]}
        desc={canLock
          ? 'In fullscreen, keys your desktop would act on (Alt+Tab, Super) go to the machine instead. Hold Esc to leave fullscreen.'
          : 'This browser keeps your desktop\'s shortcuts (Super, Alt+Tab) even in fullscreen; Chrome and Edge can pass them on. A key remap can stand in for them.'} /></Show>
      <Choice key="metaKey" title={`The ${modLabel('meta')} key`} options={[['fullscreen', 'In fullscreen'], ['always', 'Always'], ['never', 'Never']]}
        desc={`When ${modLabel('meta')} goes to the machine. Outside fullscreen your own desktop acts on it too${MAC ? ', and Cmd shortcuts stay with the browser' : ''}.`} />
      <KeyRemaps />
      <ShortcutRemaps />
      <BuiltInKeys />
      <OwnKeys />
    </>
  );
}

