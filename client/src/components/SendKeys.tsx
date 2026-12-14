// The toolbar's Send keys menu: combinations this computer's desktop keeps
// for itself, so the browser never sees them (Ctrl+Alt+Del, Alt+Tab, the
// Windows key), pressed on the machine with a click. A few for the
// machine's system (sendkeys.ts), less any left out, then the user's own
// (Settings, Keyboard).
import { createEffect, createSignal, For, onSettled, Show } from 'solid-js';
import { focusScreen } from '../screen';
import { current, HOSTED } from '../hosted';
import { sendCombo, sendSas } from '../keyboard';
import type { Combo } from '../keymap';
import { comboLabel, MOD_OF, modLabel, type KeyOS } from '../keynames';
import { OTHER_KEYS, SAS, sameCombo, WINDOWS_KEYS } from '../sendkeys';
import { cfg, keysMenu, sasReply, setKeysMenu, setSasReply, settingsOpen } from '../state';
import { own } from '../views';
import { openSettingsAt } from './Settings';

/** Where the README says how Windows can be let take Ctrl+Alt+Del. */
const SAS_HELP = 'https://github.com/peculiarnewbie/peek#run-as-a-windows-service-login-screen-lock-screen-and-uac-prompts';
/** Why Ctrl+Alt+Del cannot go, by what /api/about says (`sas`). */
const SAS_WHY: Record<string, string> = {
  policy: 'Windows there does not take it from peek yet.',
  service: 'It needs peek running as a service there (peek install --service).',
};

/** What the machine says of itself: its system, and Ctrl+Alt+Del. */
const about = () => HOSTED ? current() : own();
const hostOS = (): KeyOS => about()?.os === 'windows' ? 'windows' : about()?.os === 'linux' ? 'linux' : 'other';

/** A combination in the machine's names: one modifier alone is its name (Win). */
const label = (k: Combo, os: KeyOS) =>
  !k.mods.length && MOD_OF[k.key] ? modLabel(MOD_OF[k.key], os) : comboLabel(k.mods, k.key, os);

export function SendKeys() {
  let menu!: HTMLDivElement;
  const os = hostOS;
  const shown = (k: Combo) => !cfg.hideKeys.some(h => sameCombo(h, k));
  const sas = () => os() === 'windows' && shown(SAS) ? about()?.sas : undefined;
  const items = () => (os() === 'windows' ? WINDOWS_KEYS : OTHER_KEYS).filter(k => shown(k.combo));
  const press = (k: Combo) => { sendCombo(k); focusScreen(); };
  // Closed by a click anywhere else (which still goes where it was aimed),
  // and by Settings opening over it.
  onSettled(() => {
    const away = (e: PointerEvent) => {
      const t = e.target as Element | null;
      if (keysMenu() && !menu?.contains(t) && !t?.closest?.('#b-keys')) setKeysMenu(false);
    };
    addEventListener('pointerdown', away, true);
    return () => removeEventListener('pointerdown', away, true);
  });
  createEffect(settingsOpen, open => { if (open) setKeysMenu(false); });
  createEffect(keysMenu, open => { if (open) setSasReply(null); });
  // Under the Keys button, kept inside the window: `left` is the menu's
  // middle, in the toolbar's own coordinates.
  const [left, setLeft] = createSignal<number>();
  const place = () => {
    const b = document.getElementById('b-keys'), bar = document.getElementById('bar');
    if (!b || !bar) return;
    const br = b.getBoundingClientRect(), half = Math.min(270, innerWidth - 16) / 2;
    const mid = Math.min(Math.max(br.left + br.width / 2, 8 + half), innerWidth - 8 - half);
    setLeft(mid - bar.getBoundingClientRect().left);
  };
  createEffect(keysMenu, open => {
    if (!open) return;
    place();
    addEventListener('resize', place);
    return () => removeEventListener('resize', place);
  });
  return (
    <Show when={keysMenu()}>
      <div id="keys-menu" class="panel" role="menu" aria-label="Send keys to the machine" ref={menu}
        style={left() === undefined ? undefined : { left: `${left()}px` }}>
        <p class="km-head">Pressed on the machine</p>
        <Show when={sas()}>
          <button class="km-item" role="menuitem" tabindex={-1} disabled={sas() !== 'ready'}
            onClick={() => { sendSas(); focusScreen(); }}>
            <span class="km-keys">Ctrl+Alt+Del</span><span class="km-does">Security screen</span>
          </button>
          <Show when={sas() !== 'ready'}>
            <p class="km-note">{SAS_WHY[sas()!] ?? 'Not available.'} <a href={SAS_HELP} target="_blank" rel="noopener">How</a></p>
          </Show>
          <Show when={sasReply()}>{r =>
            <p class={['km-note', { wrong: !r().ok }]} role="status">{r().ok ? 'Sent.' : r().why ?? 'Not sent.'}</p>
          }</Show>
        </Show>
        <For each={items()}>{item =>
          <button class="km-item" role="menuitem" tabindex={-1} onClick={() => press(item.combo)}>
            <span class="km-keys">{label(item.combo, os())}</span>
            <Show when={item.does}><span class="km-does">{item.does}</span></Show>
          </button>
        }</For>
        <Show when={cfg.sendKeys.length}>
          <Show when={sas() || items().length}><div class="km-sep" /></Show>
          <For each={cfg.sendKeys}>{k =>
            <button class="km-item" role="menuitem" tabindex={-1} onClick={() => press(k)}>
              <span class="km-keys">{label(k, os())}</span>
              <Show when={k.does}><span class="km-does">{k.does}</span></Show>
            </button>
          }</For>
        </Show>
        <Show when={sas() || items().length || cfg.sendKeys.length}><div class="km-sep" /></Show>
        <button class="km-item km-edit" role="menuitem" tabindex={-1} onClick={() => openSettingsAt('keyboard', 'hideKeys')}>
          Change these…
        </button>
      </div>
    </Show>
  );
}
