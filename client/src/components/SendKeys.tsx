// The toolbar's Send keys menu: combinations this computer's desktop keeps
// for itself, so the browser never sees them (Ctrl+Alt+Del, Alt+Tab, the
// Windows key), pressed on the machine with a click. A few for the
// machine's system, then the user's own (Settings, Keyboard).
import { createEffect, For, onSettled, Show } from 'solid-js';
import { focusScreen } from '../screen';
import { current, HOSTED } from '../hosted';
import { sendCombo, sendSas } from '../keyboard';
import type { Combo } from '../keymap';
import { comboLabel, MOD_OF, modLabel, type KeyOS, type Mod } from '../keynames';
import { cfg, keysMenu, sasReply, setKeysMenu, setSasReply, settingsOpen } from '../state';
import { own } from '../views';
import { openSettingsAt } from './Settings';

interface Item { combo: Combo; does?: string }
const c = (key: string, ...mods: Mod[]): Combo => ({ mods, key });

const WINDOWS: Item[] = [
  { combo: c('Escape', 'ctrl', 'shift'), does: 'Task Manager' },
  { combo: c('Tab', 'alt'), does: 'The last window' },
  { combo: c('MetaLeft'), does: 'Start' },
  { combo: c('KeyR', 'meta'), does: 'Run' },
  { combo: c('KeyD', 'meta'), does: 'The desktop' },
  { combo: c('F4', 'alt'), does: 'Close the window' },
  { combo: c('PrintScreen'), does: 'Screenshot' },
];
const OTHER: Item[] = [
  { combo: c('MetaLeft') },
  { combo: c('Tab', 'alt'), does: 'Switch windows' },
  { combo: c('F4', 'alt'), does: 'Close the window' },
  { combo: c('PrintScreen'), does: 'Screenshot' },
];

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
  const sas = () => os() === 'windows' ? about()?.sas : undefined;
  const items = () => os() === 'windows' ? WINDOWS : OTHER;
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
  return (
    <Show when={keysMenu()}>
      <div id="keys-menu" class="panel" role="menu" aria-label="Send keys to the machine" ref={menu}>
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
          <div class="km-sep" />
          <For each={cfg.sendKeys}>{k =>
            <button class="km-item" role="menuitem" tabindex={-1} onClick={() => press(k)}>
              <span class="km-keys">{label(k, os())}</span>
            </button>
          }</For>
        </Show>
        <div class="km-sep" />
        <button class="km-item km-edit" role="menuitem" tabindex={-1} onClick={() => openSettingsAt('keyboard')}>
          {cfg.sendKeys.length ? 'Change your own…' : 'Add your own…'}
        </button>
      </div>
    </Show>
  );
}
