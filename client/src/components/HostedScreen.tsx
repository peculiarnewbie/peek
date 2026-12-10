// Hosted site: a machine's page, at `/screen/<name>[/<provider>]` (site/).
// The page decides the connection: it connects to the machine its address
// names, and lets go when it changes or the page closes.
import { createEffect, createMemo, onSettled, untrack } from 'solid-js';
import { App } from '../App';
import { showSettings, syncCfg } from '../actions';
import { boot } from '../boot';
import { connect, disconnect, onFirstFrame } from '../connection';
import { about, current, learn, navigate, onScreenPage } from '../hosted';
import { focusScreen } from '../screen';
import { setMessage } from '../state';

export function HostedScreen() {
  // (The connection code reads the state it needs as it goes: untracked here,
  // where only the machine shown decides when to run.)
  onSettled(() => {
    untrack(boot);
    return () => untrack(() => { disconnect(); showSettings(false); setMessage(''); });
  });
  // (A memo: the list of machines changes whenever one says something new
  // of itself, and that must not reconnect the one being shown.)
  const shownId = createMemo(() => current()?.id);
  createEffect(shownId, id => untrack(() => {
    disconnect();
    if (!id) {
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
    setMessage(`Connecting to ${m.name}…`);
    let disposed = false;
    const timer = setTimeout(fetchAbout, 400);
    const stopWaiting = onFirstFrame(fetchAbout);
    function fetchAbout() {
      clearTimeout(timer);
      stopWaiting();
      // Its providers as they are now: this page may be the first to ask.
      about(m.host).then(a => { if (!disposed && a.id === m.id) learn(m, a); }, () => {});
    }
    connect();
    focusScreen();
    return () => { disposed = true; clearTimeout(timer); stopWaiting(); };
  }));
  return <App />;
}
