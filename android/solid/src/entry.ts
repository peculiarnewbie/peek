import { createComponent, createEffect, createMemo, flush } from "solid-js";
import { MachinesPage, pairFromUrl } from "../../../client/src/components/Devices";
import { HostedScreen } from "../../../client/src/components/HostedScreen";
import { IconSprite } from "../../../client/src/components/Icons";
import { home, launcherPath, navigate, onPluginsPage, onScreenPage, path } from "../../../client/src/hosted";
import { onPage, setTabHidden, settingsOpen, tabHidden } from "../../../client/src/state";
import { showSettings } from "../../../client/src/actions";
import { collectSymbols, insert } from "solid-one/renderer";
import { place, receive } from "./transport";
import { AppUpdates, UpdateBanner } from "./AppUpdates";
import { check, lookAgain, returned, setUpdatesOpen, update, updateEvent, updatesOpen } from "./updates";

declare const peekHost: any;

const body = peekHost.document.body;
collectSymbols(createComponent(IconSprite, {}) as any);

const page = createMemo(() =>
  onScreenPage()
    ? createComponent(HostedScreen, {})
    : createComponent(MachinesPage, { get plugins() { return onPluginsPage(); } }),
);
insert(body, page, null);

// App updates belong to the list of machines: nothing is said, or asked of the network, over a desktop.
const listVisible = createMemo(() => !onScreenPage() && !settingsOpen());
insert(body, () => (listVisible() && !updatesOpen() ? createComponent(UpdateBanner, {}) : null), null);
insert(body, () => (listVisible() && updatesOpen() ? createComponent(AppUpdates, {}) : null), null);
createEffect(() => listVisible() && !!update(), (shown) => { body.classList.toggle("has-update", shown); });
// Well after the first frame and the first look at the machines.
createEffect(() => listVisible() && !tabHidden(), (looking) => {
  if (!looking) return;
  const timer = setTimeout(lookAgain, 2500);
  return () => clearTimeout(timer);
});

// Keep Pixels behind Peach's transparent stage while on the live desktop,
// and hide it whenever leaving the desktop or opening a full-screen overlay/plugin page.
const desktopVisible = createMemo(() => onScreenPage() && !onPage() && !settingsOpen());
createEffect(desktopVisible, (visible) => {
  peekHost.setScreenLive?.(visible);
  peekHost.call("hide", { hidden: !visible });
  if (visible) place();
});

function applyRoute(pathname: string, search: string, hash: string) {
  const target = pathname || "/";
  setUpdatesOpen(false);
  if (target === "/" && search === "?updates") {
    navigate("/", true);
    setUpdatesOpen(true);
    void check();
    return;
  }
  if (target === "/pair" || target === "/pair/") {
    navigate("/pair", true);
    peekHost.location.search = search || "";
    peekHost.location.hash = hash || "";
    pairFromUrl();
    return;
  }
  peekHost.location.search = search || "";
  peekHost.location.hash = hash || "";
  if (target === "/" && search) {
    const dest = launcherPath(search);
    navigate(dest, true);
    return;
  }
  navigate(target, false);
}

// Handle any initial deep link or shortcut provided at Activity startup.
if (peekHost.location.pathname !== "/" || peekHost.location.search || peekHost.location.hash) {
  queueMicrotask(() => {
    applyRoute(peekHost.location.pathname, peekHost.location.search, peekHost.location.hash);
    flush();
  });
}

export const app = {
  back() {
    if (updatesOpen()) setUpdatesOpen(false);
    else if (settingsOpen()) showSettings(false);
    else if (path() !== "/") home();
    else return false;
    flush();
    return true;
  },
  canGoBack: () => updatesOpen() || settingsOpen() || path() !== "/",
  route(pathname: string, search: string, hash: string) {
    applyRoute(pathname, search, hash);
    flush();
  },
  event(kind: string, data: any) {
    if (kind === "visible") {
      peekHost.document.__setHidden?.(!data);
      setTabHidden(!data);
      if (data) returned();
    } else if (kind === "route") {
      applyRoute(data.pathname ?? "/", data.search ?? "", data.hash ?? "");
    } else if (!updateEvent(kind, data)) {
      receive(kind, data);
    }
    flush();
  },
};
