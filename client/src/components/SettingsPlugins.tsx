// Settings' Plugins section. On the hosted site it is every machine's
// plugins side by side; on a machine's own page it is that machine's
// plugins page, in a frame (the screen behind keeps running).
import { Show } from 'solid-js';
import { HOSTED } from '../hosted';
import { EmbeddedPage, hasPlugins, PLUGINS } from './Frame';
import { PluginsOverview } from './Plugins';

/** The Plugins section of Settings. */
export function PluginsSection() {
  return (
    <Show when={HOSTED} fallback={
      <Show when={hasPlugins()} fallback={
        <p class="hint small sp-none">This machine has no plugins page (an older peek).</p>
      }>
        <div class="sp-frame">
          <EmbeddedPage name={PLUGINS} />
        </div>
      </Show>
    }>
      <div class="sp-hosted">
        <PluginsOverview embedded />
      </div>
    </Show>
  );
}
