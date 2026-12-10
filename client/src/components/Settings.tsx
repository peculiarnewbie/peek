import { SCREEN_PLUGIN } from '../plugin-mode';
import { createSignal, For, Show } from 'solid-js';
import { applyCfg, showScrollStrip, showSettings } from '../actions';
import { focusScreen } from '../screen';
import {
  cfg, clipboardOn, COPY_IMAGES, FPS_STEPS, isTouch, MAX_CLIP_IMAGE, monitors, QUALITY, scrollStrip, sentScale, settingsOpen,
  viewOnly, type Cfg,
} from '../state';
import { machine } from '../connection';
import { current, HOSTED, learn, updateMachine } from '../hosted';
import { checkUpdate, restartHost, upgrade, updating } from '../update';
import { own, setOwn } from '../views';
import { hasPlugins, openPage, PLUGINS } from './Frame';
import { PairDevice } from './PairDevice';

const PRESETS: [string, Partial<Cfg>][] = [
  ['Saver', { quality: 'low', scale: 'auto', soft: true, fps: 30 }],
  ['Balanced', { quality: 'med', scale: 'auto', soft: false, fps: 60 }],
  ['Crisp', { quality: 'high', scale: 1, soft: false, fps: 60 }],
];

interface Control<K extends keyof Cfg = keyof Cfg> {
  key: K;
  label: string;
  options: () => [Cfg[K], string][];
  value: () => string;
  hidden?: () => boolean;
}
// One entry per setting; each is applied as soon as it is picked.
const CONTROLS: Control[] = [
  { key: 'quality', label: 'Quality',
    options: () => [['lowest', 'Lowest'], ['low', 'Low'], ['med', 'Medium'], ['high', 'High']],
    value: () => `JPEG ${QUALITY[cfg.quality][0]} → ${QUALITY[cfg.quality][1]}` },
  { key: 'scale', label: 'Resolution', options: () => [['auto', 'Auto'], [2, 'Half'], [1, 'Full']],
    value: () => {
      const m = monitors()[cfg.mon];
      // Auto: what the host is sending now.
      const s = cfg.scale === 'auto' ? sentScale() : cfg.scale;
      return m ? `${Math.ceil(m.w / s)} × ${Math.ceil(m.h / s)}${cfg.scale === 'auto' && s === 2 ? ' (half)' : ''}` : '';
    } },
  { key: 'soft', label: 'Motion', options: () => [[false, 'Sharp'], [true, 'Soft']], value: () => '' },
  { key: 'lossless', label: 'Lossless text', options: () => [[false, 'Off'], [true, 'On']],
    value: () => cfg.lossless ? 'photos stay JPEG' : '' },
  { key: 'fps', label: 'Frame rate', options: () => FPS_STEPS.map(f => [f, String(f)]), value: () => '' },
  { key: 'mon', label: 'Monitor', options: () => monitors().map((_, i) => [i, String(i + 1)]),
    value: () => { const m = monitors()[cfg.mon]; return m ? `${m.w} × ${m.h}` : ''; },
    hidden: () => monitors().length < 2 },
  { key: 'autoSleep', label: 'Pause when unfocused', options: () => [[false, 'Off'], [true, 'On']], value: () => '' },
  { key: 'clipImages', label: 'Clipboard images', options: () => [[false, 'Off'], [true, 'On']],
    // Over plain HTTP the browser lets no page put an image on its clipboard.
    value: () => `up to ${MAX_CLIP_IMAGE >> 20} MB${COPY_IMAGES ? '' : ', paste only'}`,
    hidden: () => !clipboardOn() },
];

function Segmented<T>(props: { options: [T, string][]; selected: (v: T) => boolean; pick: (v: T) => void }) {
  return (
    <div class="seg" role="radiogroup">
      <For each={props.options}>{([value, text]) =>
        <button tabindex={-1} role="radio" aria-checked={props.selected(value) ? 'true' : 'false'}
          onClick={() => { props.pick(value); focusScreen(); }}>{text}</button>
      }</For>
    </div>
  );
}

/** The peek this machine runs, and controls for updating or restarting it. */
function Version() {
  const about = () => HOSTED ? current() : own();
  const base = () => machine()?.base ?? '';
  const [error, setError] = createSignal('');
  const [checked, setChecked] = createSignal<string | null>(null);
  const check = () => {
    const m = machine();
    if (!m) return;
    const shown = HOSTED ? current() : null;
    setError('');
    setChecked(null);
    checkUpdate(m.base, m.token, ({ version, update }) => {
      if (shown) updateMachine(shown.id, { version, update });
      if (!HOSTED) setOwn(a => ({ ...a, version, update }));
      if (!update) setChecked(m.base);
    }).catch(e => setError(`Could not check for updates: ${e?.message ?? e}`));
  };
  const go = () => {
    const m = machine();
    if (!m) return;
    const shown = HOSTED ? current() : null;
    setError('');
    setChecked(null);
    upgrade(m.base, m.token, a => {
      if (shown) learn(shown, a);
      if (!HOSTED) location.reload();
    }).catch(e => setError(`Not updated: ${e?.message ?? e}`));
  };
  const restart = () => {
    const m = machine();
    if (!m) return;
    setError('');
    restartHost(m.base, m.token).catch(e => setError(`Could not restart: ${e?.message ?? e}`));
  };
  return (
    <Show when={about()?.version}>
      <Group label="peek" value={about()!.version!}>
        <Show when={!viewOnly()}>
          <div class="host-actions">
            <button class="btn wide alt" tabindex={-1} disabled={!!updating[base()]} onClick={() => about()?.update ? go() : check()}>
              {updating[base()] ?? (about()?.update ? `Update to ${about()!.update}` : 'Check for updates')}
            </button>
            <button class="btn wide alt" tabindex={-1} disabled={!!updating[base()]} onClick={restart}>Restart peek</button>
          </div>
          <Show when={!updating[base()] && !about()?.update && checked() === base()}><p class="vtext" role="status">Up to date</p></Show>
        </Show>
        <Show when={error()}><p class="vtext wrong" style={{ 'margin-top': '8px' }}>{error()}</p></Show>
      </Group>
    </Show>
  );
}

function Group(props: { label: string; value: string; children: any }) {
  return (
    <div class="group">
      <div class="label"><span>{props.label}</span><span class="val">{props.value}</span></div>
      {props.children}
    </div>
  );
}

export function Settings() {
  const preset = () => PRESETS.find(([, p]) =>
    (Object.keys(p) as (keyof Cfg)[]).every(k => p[k] === cfg[k]));
  return (
    <div id="settings" class={['panel', { show: settingsOpen() }]} role="dialog" aria-label="Stream settings">
      <Group label="Preset" value={preset() ? '' : 'custom'}>
        <Segmented options={PRESETS.map(([name]) => [name, name])}
          selected={name => preset()?.[0] === name}
          pick={name => applyCfg(PRESETS.find(([n]) => n === name)![1])} />
      </Group>
      <For each={CONTROLS}>{c =>
        <Show when={!c.hidden?.()}>
          <Group label={c.label} value={c.value()}>
            <Segmented options={c.options()} selected={v => cfg[c.key] === v}
              pick={v => applyCfg({ [c.key]: v })} />
          </Group>
        </Show>
      }</For>
      <Show when={isTouch() && !viewOnly()}>
        <Group label="Scroll strip" value={scrollStrip() ? 'one finger, at the right edge' : ''}>
          <Segmented options={[[false, 'Off'], [true, 'On']]} selected={v => scrollStrip() === v} pick={showScrollStrip} />
        </Group>
      </Show>
      <Show when={!SCREEN_PLUGIN && hasPlugins()}>
        <Group label="Plugins" value="">
          <button class="btn wide alt" tabindex={-1} onClick={() => { showSettings(false); openPage(PLUGINS); }}>
            Manage plugins
          </button>
        </Group>
      </Show>
      <Show when={!SCREEN_PLUGIN}>
        <Version />
      </Show>
      <Show when={!SCREEN_PLUGIN && !viewOnly()}>
        <Group label="Pair a device" value="">
          <PairDevice />
        </Group>
      </Show>
    </div>
  );
}
