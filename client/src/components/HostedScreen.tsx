// Hosted site: a machine's page, at `/screen/<name>[/<provider>]` (site/).
// The page decides the connection: it connects to the machine its address
// names, and lets go when it changes or the page closes.
import { createEffect, createMemo, onSettled, untrack } from 'solid-js';
import { App } from '../App';
import { showSettings, syncCfg } from '../actions';
import { boot } from '../boot';
import { connect, disconnect, onFirstFrame } from '../connection';
import { about, current, learn, navigate, onScreenPage, shownPage } from '../hosted';
import { focusScreen } from '../screen';
import { setDesktopReady, setMessage } from '../state';

export function HostedScreen() {
  // (The connection code reads the state it needs as it goes: untracked here,
  // where only the machine shown decides when to run.)
  onSettled(() => {
    untrack(boot);
    return () => untrack(() => { disconnect(); showSettings(false); setMessage(''); });
  });
  // An app only needs its ticket. Once Screen has been opened, keep that
  // socket for this machine: ProviderPage pauses it while an app is visible.
  const session = createMemo<{ id: string; desktop: boolean } | null>(previous => {
    const id = current()?.id;
    if (!id) return null;
    if (previous?.id === id && (previous.desktop || shownPage())) return previous;
    return { id, desktop: !shownPage() };
  });
  createEffect(session, target => untrack(() => {
    disconnect();
    if (!target) {
      // Not (or no longer) a paired machine: back to the list, unless we are
      // already navigating away from `/screen/` (`onBeforeLoad` updates `path`
      // before this component unmounts).
      setMessage('');
      if (onScreenPage()) navigate('/', true);
      return;
    }
    const m = current()!;
    // Its own settings, if it has any, from the first frame.
    syncCfg();
    let disposed = false;
    function discover() {
      // Its providers as they are now: this page may be the first to ask.
      about(m.host).then(a => { if (!disposed && a.id === m.id && current()?.token === m.token) learn(m, a); }, () => {});
    }
    if (!target.desktop) {
      setMessage('');
      discover();
      return () => { disposed = true; };
    }
    setMessage(`Connecting to ${m.name}…`);
    let discovered = false;
    const timer = setTimeout(() => { discovered = true; discover(); }, 400);
    const stopWaiting = onFirstFrame(() => {
      clearTimeout(timer);
      setDesktopReady(true);
      if (!discovered) discover();
    });
    connect();
    focusScreen();
    return () => { disposed = true; setDesktopReady(false); clearTimeout(timer); stopWaiting(); };
  }));
  return <App />;
}
