import { createEffect, createSignal, For, onSettled, Show } from 'solid-js';
import { setSleep, setStats, showSettings, toggleFullscreen, toggleKeyboard, togglePin, toggleTouchMode } from '../actions';
import { focusScreen } from '../screen';
import {
  barOpen, cfg, desktopReady, framed, fullscreen, isTouch, kbdOpen, keysMenu, live, monitors, onPage, pinned, setBarOpen, setIsTouch, setKeysMenu,
  settingsOpen, sleeping, statsMode, touchMode, viewOnly,
} from '../state';
import { current, home, HOSTED } from '../hosted';
import { askConfirm } from '../util';
import { Icon } from './Icons';
import { appPages, openPage } from './Frame';
import { SendKeys } from './SendKeys';
import {
  invokeToolbar, loadToolbar, pinnedProviders, toolbarBusy, toolbarShortcuts, type ToolbarShortcut,
} from '../toolbar';

/** The pill at the top: a dot until hovered (or tapped), unless pinned or settings are open. */
export function Toolbar() {
  const open = () => pinned() || settingsOpen() || barOpen() || keysMenu();
  const [hovered, setHovered] = createSignal(false);
  const [failure, setFailure] = createSignal('');
  const shownShortcuts = () => {
    const m = current();
    return HOSTED && desktopReady() && m ? toolbarShortcuts(m) : [];
  };
  // An app route and the first desktop frame never wait on provider views.
  createEffect(() => {
    if (!HOSTED || !desktopReady() || onPage() || !(hovered() || pinned() || barOpen() || keysMenu())) return '';
    const m = current();
    return m ? JSON.stringify([m.id, m.host, m.token, pinnedProviders(m)]) : '';
  }, signature => {
    const m = current();
    if (m && signature) void loadToolbar(m, pinnedProviders(m));
    setFailure('');
  });
  // No hover on a touch screen: the first tap opens the bar, a tap on the screen
  // closes it. Opened on the click itself (in the capture phase, stopped there):
  // opened any sooner, the bar grows under the finger and the click lands on
  // whichever button is there now.
  let bar!: HTMLDivElement;
  onSettled(() => {
    bar.addEventListener('click', e => {
      if ((e as PointerEvent).pointerType !== 'touch') return;
      setIsTouch(true);
      if (!open()) { setBarOpen(true); e.stopPropagation(); }
    }, true);
  });
  const status = () => {
    const m = monitors()[cfg.mon];
    const state = !live() ? 'Connecting' : sleeping() ? 'Paused' : 'Live';
    return state + (live() && m ? ` · ${m.w}×${m.h}` : '') + (viewOnly() ? ' · view only' : '');
  };
  const activate = async (shortcut: ToolbarShortcut) => {
    if (viewOnly() || shortcut.item.disabled || toolbarBusy(shortcut)) return;
    if (shortcut.item.confirm && !(await askConfirm(shortcut.item.confirm))) return;
    setFailure('');
    try { await invokeToolbar(shortcut, current()); }
    catch (error) {
      if (current()?.id === shortcut.machineId) {
        setFailure(`${shortcut.provider} · ${error instanceof Error ? error.message : 'Action failed.'}`);
      }
    }
  };
  return (
    <div id="bar" class={['panel', { open: open() }]} ref={bar}
      onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}>
      <Show when={failure()}>
        <button class="panel toolbar-error" role="alert" title="Dismiss" onClick={() => setFailure('')}>
          {failure()} <Icon name="x" />
        </button>
      </Show>
      <div id="status">
        <span id="dot" class={!live() ? '' : sleeping() ? 'asleep' : 'on'} />
        <span id="status-text">{status()}</span>
      </div>
      <div class="more">
        <span class="sep" />
        <Show when={HOSTED}>
          <button id="b-machines" class="tb" tabindex={-1} title="All machines" aria-label={`${current()?.name}: all machines`} onClick={home}>
            <Icon name="back" /><span>{current()?.name}</span>
          </button>
        </Show>
        {/* The machine's apps with a page of their own (Frame.tsx); plugins are under Settings. */}
        {/* They scroll sideways when there are more than the bar has room for. */}
        <Show when={appPages().length || shownShortcuts().length}>
          <div class="pages">
            <For each={appPages()}>{p =>
              <button class="tb text" tabindex={-1} title={`${p}: its page on this machine`} aria-pressed={framed() === p ? 'true' : 'false'}
                onClick={e => { e.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' }); openPage(p); }}>
                <span>{p}</span>
              </button>
            }</For>
            <For each={shownShortcuts()}>{shortcut => {
              const item = shortcut.item;
              return (
                <button class="tb text toolbar-action" tabindex={-1} aria-pressed={item.active === undefined ? undefined : item.active ? 'true' : 'false'}
                  aria-label={`${shortcut.provider} on ${shortcut.machineName}: ${item.label}`}
                  title={[`${shortcut.provider} · ${shortcut.machineName}`, item.note, item.disabled].filter(Boolean).join(' · ')}
                  disabled={!!item.disabled || toolbarBusy(shortcut) || viewOnly()} onClick={() => void activate(shortcut)}>
                  <Show when={item.icon}><Icon name={item.icon!} /></Show><span>{item.label}</span>
                </button>
              );
            }}</For>
          </div>
        </Show>
        {/* Labels as well as text: a narrow screen shows the icons only. */}
        <button id="b-sleep" class="tb" tabindex={-1} onClick={() => setSleep(!sleeping())}
          aria-label={sleeping() ? 'Resume' : 'Pause'}
          title={sleeping() ? 'Resume the picture' : 'Pause the picture in this browser, keeping the connection'}>
          <Show when={sleeping()} fallback={<><Icon name="pause" /><span>Pause</span></>}>
            <Icon name="play" /><span>Resume</span>
          </Show>
        </button>
        <button id="b-settings" class="tb" tabindex={-1} aria-label="Settings" title="Settings" aria-pressed={settingsOpen() ? 'true' : 'false'}
          onClick={() => showSettings(!settingsOpen())}>
          <Icon name="sliders" /><span>Settings</span>
        </button>
        <button id="b-stats" class="tb" tabindex={-1} aria-label="Stats" title="Stats" aria-pressed={statsMode() !== 'off' ? 'true' : 'false'}
          onClick={() => { setStats(statsMode() === 'off' ? 'open' : 'off'); focusScreen(); }}>
          <Icon name="chart" /><span>Stats</span>
        </button>
        {/* Keys this computer's desktop would take for itself: Ctrl+Alt+Del, Alt+Tab, Win. */}
        <Show when={!viewOnly()}>
          <button id="b-keys" class="tb" tabindex={-1} aria-label="Send keys" title="Send keys: Ctrl+Alt+Del, Alt+Tab, Win…"
            aria-pressed={keysMenu() ? 'true' : 'false'} aria-haspopup="menu" onClick={() => setKeysMenu(!keysMenu())}>
            <Icon name="keys" /><span>Keys</span>
          </button>
        </Show>
        <Show when={!isTouch()}>
          <button id="b-kbd" class="tb" tabindex={-1} aria-label="Keyboard" title="On-screen keyboard"
            aria-pressed={kbdOpen() ? 'true' : 'false'} onClick={toggleKeyboard}>
            <Icon name="keyboard" /><span>Keyboard</span>
          </button>
        </Show>
        <Show when={isTouch()}>
          <button id="b-touch" class="tb" tabindex={-1} onClick={toggleTouchMode}
            aria-label={touchMode() === 'trackpad' ? 'Trackpad' : 'Touch'}
            title={touchMode() === 'trackpad'
              ? 'Trackpad: drag to move the pointer, tap to click. Switch to touch'
              : 'Touch: tap where you want to click. Switch to trackpad'}>
            <Icon name={touchMode() === 'trackpad' ? 'trackpad' : 'hand'} />
            <span>{touchMode() === 'trackpad' ? 'Trackpad' : 'Touch'}</span>
          </button>
        </Show>
        <button id="b-full" class="tb icon" tabindex={-1} title={fullscreen() ? 'Exit fullscreen' : 'Fullscreen'}
          aria-label={fullscreen() ? 'Exit fullscreen' : 'Fullscreen'} onClick={toggleFullscreen}>
          <Icon name={fullscreen() ? 'shrink' : 'expand'} />
        </button>
        <button id="b-pin" class="tb icon" tabindex={-1} aria-pressed={pinned() ? 'true' : 'false'} title={pinned() ? 'Unpin' : 'Pin'}
          aria-label={pinned() ? 'Unpin the toolbar' : 'Pin the toolbar'} onClick={togglePin}>
          <Icon name="pin" />
        </button>
      </div>
      <SendKeys />
    </div>
  );
}
