// Settings: a page over the screen (or the hosted site's list of machines),
// in sections. On the hosted site a setting can be changed for all machines
// or for one; each shows where its value comes from and how to put it back.
// The parts of a row are in SettingsRow.tsx; bigger sections have files of
// their own.
import { SCREEN_PLUGIN } from '../plugin-mode';
import { createEffect, createSignal, For, Show } from 'solid-js';
import {
  change, keepStatsRecord, pickMonitor, setAutoSleep, shownId, showScrollStrip, showSettings, toggleStatsPin, togglePin, toggleTouchMode,
} from '../actions';
import {
  cfg, clipboardOn, COPY_IMAGES, isTouch, keepRecord, MAX_CLIP_IMAGE, monitors, pinned, recordingKeys, scrollStrip, sentScale, settingsOpen,
  statsPinned, touchMode, viewOnly,
} from '../state';
import {
  deletePreset, FPS_STEPS, presets, QUALITY, same, savePreset, STREAM_KEYS, valueAt, type SettingKey, type StreamValues,
} from '../settings';
import { current, HOSTED, machines, path } from '../hosted';
import { own } from '../views';
import { Icon, type IconName } from './Icons';
import { KeyboardSection } from './SettingsKeyboard';
import { MachinesSection } from './SettingsMachines';
import { PluginsSection } from './SettingsPlugins';
import { ToolbarSection } from './SettingsToolbar';
import { Choice, Group, ON_OFF, Row, scope, Segmented, setScope } from './SettingsRow';
import { hasPlugins } from './Frame';
import { NATIVE } from '../util';

type Section = 'stream' | 'keyboard' | 'general' | 'toolbar' | 'plugins' | 'machines';
interface SectionInfo { id: Section; label: string; icon: IconName; scoped?: boolean }
const SECTIONS = (): SectionInfo[] => [
  { id: 'stream', label: 'Stream', icon: 'picture', scoped: true },
  { id: 'keyboard', label: 'Keyboard', icon: 'keyboard', scoped: true },
  { id: 'general', label: 'General', icon: 'gear', scoped: true },
  ...(HOSTED ? [{ id: 'toolbar' as const, label: 'Shortcuts', icon: 'star' as const, scoped: true }] : []),
  ...(SCREEN_PLUGIN || (!HOSTED && !hasPlugins()) ? [] : [{ id: 'plugins' as const, label: 'Plugins', icon: 'puzzle' as const }]),
  ...(SCREEN_PLUGIN ? [] : [{ id: 'machines' as const, label: HOSTED ? 'Machines' : 'This machine', icon: 'monitor' as const }]),
];
const [section, setSection] = createSignal<Section>('stream');
/** Opens Settings at a section (the Send keys menu's "Change these"), and
 *  scrolled to one setting's row in it, if given. */
export function openSettingsAt(id: Section, row?: SettingKey) {
  setSection(id);
  showSettings(true);
  if (row) requestAnimationFrame(() => document.querySelector(`[data-setting="${row}"]`)?.scrollIntoView({ block: 'start' }));
}

// ---- stream ----

/** Presets: a list to pick from, and the values shown now saved under a name. */
function PresetRow() {
  const values = (): StreamValues => Object.fromEntries(STREAM_KEYS.map(k => [k, valueAt(scope(), k)])) as StreamValues;
  const matching = () => presets().find(p => (Object.keys(p.values) as (keyof StreamValues)[]).every(k => same(p.values[k], values()[k])));
  const [naming, setNaming] = createSignal(false);
  const [name, setName] = createSignal('');
  let field!: HTMLInputElement;
  const save = () => {
    if (!name().trim()) return;
    savePreset(name(), values());
    setNaming(false);
  };
  return (
    <Row title="Preset" desc={`Quality, resolution, motion and frame rate together. Yours are kept in this ${NATIVE ? 'app' : 'browser'}.`}>
      <Show when={!naming()} fallback={
        <form class="preset-save" onSubmit={e => { e.preventDefault(); save(); }}>
          <input ref={field} class="sinput" placeholder="Name" maxlength={40} value={name()} onInput={e => setName(e.currentTarget.value)}
            onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); setNaming(false); } }} />
          <button class="btn small" type="submit" tabindex={-1} disabled={!name().trim()}>Save</button>
          <button class="btn small alt" type="button" tabindex={-1} onClick={() => setNaming(false)}>Cancel</button>
        </form>
      }>
        <div class="preset-pick">
          <select class="sselect" aria-label="Preset" value={matching()?.name ?? ''}
            onChange={e => { const p = presets().find(x => x.name === e.currentTarget.value); if (p) change(scope(), p.values); }}>
            <Show when={!matching()}><option value="" disabled>Custom</option></Show>
            <For each={presets()}>{p => <option value={p.name}>{p.name}</option>}</For>
          </select>
          <Show when={matching()?.own}>
            <button class="tb icon" tabindex={-1} title={`Delete the preset ${matching()!.name}`} onClick={() => deletePreset(matching()!.name)}>
              <Icon name="x" />
            </button>
          </Show>
          <Show when={!matching()}>
            <button class="btn small alt" tabindex={-1} title="Save these values as a preset of your own"
              onClick={() => { setName(''); setNaming(true); queueMicrotask(() => field?.focus()); }}>Save as preset</button>
          </Show>
        </div>
      </Show>
    </Row>
  );
}

function resolution() {
  const m = monitors()[cfg.mon];
  // Auto: what the host is sending now.
  const s = cfg.scale === 'auto' ? sentScale() : cfg.scale;
  return m && (!HOSTED || scope() === shownId())
    ? `${Math.ceil(m.w / s)} × ${Math.ceil(m.h / s)}${cfg.scale === 'auto' && s === 2 ? ' (half)' : ''}` : '';
}

function StreamSection() {
  const quality = () => QUALITY[valueAt(scope(), 'quality')];
  return (
    <>
      <PresetRow />
      <Choice key="fps" title="Frame rate" options={FPS_STEPS.map(f => [f, String(f)])} desc="At most, per second." />
      <Choice key="quality" title="Quality" options={[['lowest', 'Fastest'], ['low', 'Fast'], ['med', 'Medium'], ['high', 'High']]}
        desc={`Out of 100: ${quality()[0]} while changing, ${quality()[1]} once still.`} />
      <Choice key="scale" title="Resolution" options={[['auto', 'Auto'], [2, 'Half'], [1, 'Full']]}
        desc="Auto: half where the window shows the screen much smaller than it is." value={resolution()} />
      <Choice key="soft" title="Motion" options={[[false, 'Sharp'], [true, 'Soft']]} desc="Soft: changing parts at half resolution." />
      <Choice key="lossless" title="Lossless text" options={ON_OFF} desc="Text and flat UI exact; photos stay lossy." />
      <Show when={monitors().length > 1 && (!HOSTED || scope() === shownId())}>
        <Row title="Monitor" desc={`This ${NATIVE ? 'app' : 'browser'}'s choice, kept for each machine. ${(() => { const m = monitors()[cfg.mon]; return m ? `${m.w} × ${m.h}.` : ''; })()}`}>
          <Segmented options={monitors().map((_, i) => [i, String(i + 1)])} selected={v => cfg.mon === v} pick={pickMonitor} />
        </Row>
      </Show>
    </>
  );
}

// ---- general ----

function GeneralSection() {
  return (
    <>
      <Choice key="clipImages" title="Clipboard images" options={ON_OFF}
        // Over plain HTTP the browser lets no page put an image on its clipboard.
        desc={`Images copied on either side, up to ${MAX_CLIP_IMAGE >> 20} MB${COPY_IMAGES ? '' : '. Pasting only: this page is not HTTPS'}.${NATIVE ? ' Paste one into Send text.' : ''}${clipboardOn() || !current() && HOSTED ? '' : ' The machine shown has the clipboard turned off.'}`} />
      <Group title={NATIVE ? 'This app' : 'This browser'} note="the same for every machine" />
      {/* The app is only ever in front or in the background, where the picture stops anyway. */}
      <Show when={!NATIVE}>
        <Row title="Pause when unfocused" desc="Stop the picture while this window is in the background.">
          <Segmented options={ON_OFF} selected={v => cfg.autoSleep === v} pick={setAutoSleep} />
        </Row>
      </Show>
      <Row title="Pin the toolbar" desc="Keep it open instead of a dot until hovered.">
        <Segmented options={ON_OFF} selected={v => pinned() === v} pick={v => { if (v !== pinned()) togglePin(); }} />
      </Row>
      <Row title="Pin the stats" desc="Keep the stats panel open over the screen.">
        <Segmented options={ON_OFF} selected={v => statsPinned() === v} pick={v => { if (v !== statsPinned()) toggleStatsPin(); }} />
      </Row>
      <Row title="Keep a stats record"
        desc="The last few minutes of the stream in detail, for Download in Stats. Off: nothing is kept, and the machine sends its own figures only while Stats is open.">
        <Segmented options={ON_OFF} selected={v => keepRecord() === v} pick={keepStatsRecord} />
      </Row>
      <Show when={isTouch()}>
        <Row title="Touch" desc="Trackpad: a finger moves the pointer, tap to click. Direct: tap where you want to click.">
          <Segmented options={[['trackpad', 'Trackpad'], ['direct', 'Direct']]} selected={v => touchMode() === v}
            pick={v => { if (v !== touchMode()) toggleTouchMode(); }} />
        </Row>
        <Show when={!viewOnly()}>
          <Row title="Scroll strip" desc="One finger scrolls at the right edge.">
            <Segmented options={ON_OFF} selected={v => scrollStrip() === v} pick={showScrollStrip} />
          </Row>
        </Show>
      </Show>
    </>
  );
}

// ---- the page ----

/** "Changing settings for [All machines]": the hosted site only. */
function ScopePicker() {
  return (
    <div class="scope">
      <span>Changing settings for</span>
      <select class="sselect" aria-label="Which machines these settings are for" value={scope() ?? ''}
        onChange={e => setScope(e.currentTarget.value || null)}>
        <option value="">All machines</option>
        <For each={machines()}>{m =>
          <option value={m.id}>{m.name}{m.id === shownId() ? ' (shown)' : ''}</option>
        }</For>
      </select>
      <Show when={scope() !== null && !machines().some(m => m.id === scope())}>
        <span class="origin over">That machine is no longer paired.</span>
      </Show>
    </div>
  );
}

export function Settings() {
  const info = () => SECTIONS().find(s => s.id === section()) ?? SECTIONS()[0];
  // Another page (a machine's plugins, say) takes over: settings close.
  if (HOSTED) createEffect(path, () => showSettings(false));
  // Esc closes it (on the screen, input.ts already has, first).
  createEffect(settingsOpen, open => {
    if (!open) return;
    // Changes go to the machine shown (all machines, with none shown), not
    // to the one picked last time, perhaps on another machine's page.
    setScope(shownId());
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !recordingKeys()) showSettings(false); };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  });
  const crumb = () => info().id === 'machines' && !HOSTED && own()?.name ? `${info().label}: ${own()!.name}` : info().label;
  return (
    <Show when={settingsOpen()}>
      <div id="settings-back" onClick={() => showSettings(false)} />
      <div id="settings" class="panel" role="dialog" aria-label="Settings">
        <nav id="s-nav" aria-label="Settings sections">
          <For each={SECTIONS()}>{s =>
            <button class="s-tab" tabindex={-1} aria-current={info().id === s.id ? 'page' : undefined} onClick={() => setSection(s.id)}>
              <Icon name={s.icon} /><span>{s.label}</span>
            </button>
          }</For>
        </nav>
        <div id="s-main">
          <div id="s-head">
            <span>Settings <span class="crumb">/ {crumb()}</span></span>
            <button class="tb icon" tabindex={-1} title="Close" aria-label="Close settings" onClick={() => showSettings(false)}><Icon name="x" /></button>
          </div>
          <div id="s-body" class={{ flush: info().id === 'plugins' && !HOSTED }}>
            <Show when={HOSTED && info().scoped}><ScopePicker /></Show>
            <Show when={!info().scoped || scope() === null || machines().some(m => m.id === scope())}>
              <Show when={info().id === 'stream'}><StreamSection /></Show>
              <Show when={info().id === 'keyboard'}><KeyboardSection /></Show>
              <Show when={info().id === 'general'}><GeneralSection /></Show>
              {HOSTED && <Show when={info().id === 'toolbar'}><ToolbarSection /></Show>}
              <Show when={info().id === 'plugins'}><PluginsSection /></Show>
              <Show when={info().id === 'machines'}><MachinesSection /></Show>
            </Show>
          </div>
        </div>
      </div>
    </Show>
  );
}
