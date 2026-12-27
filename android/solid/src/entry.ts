import { createComponent, createEffect, createMemo, Errored, flush } from "solid-js";
import { MachinesPage, pairFromUrl } from "../../../client/src/components/Devices";
import { HostedScreen } from "../../../client/src/components/HostedScreen";
import { IconSprite } from "../../../client/src/components/Icons";
import { home, launcherPath, navigate, onPluginsPage, onScreenPage, path } from "../../../client/src/hosted";
import { onPage, setTabHidden, settingsOpen, tabHidden } from "../../../client/src/state";
import { showSettings } from "../../../client/src/actions";
import { collectSymbols, createElement, insert } from "solid-one/renderer";
import { place, receive, reconnect } from "./transport";
import { closeScan, scanOpen } from "./qr";
import { AppUpdates, UpdateBanner } from "./AppUpdates";
import { check, lookAgain, returned, setUpdatesOpen, startOver, update, updateEvent, updatesOpen } from "./updates";

declare const peekHost: any;

const body = peekHost.document.body;
// Before a desktop is opened as well: the list of machines has a layout for fingers.
body.classList.add("touch");
collectSymbols(createComponent(IconSprite, {}) as any);

const page = createMemo(() =>
  onScreenPage()
    ? createComponent(HostedScreen, {})
    : createComponent(MachinesPage, { get plugins() { return onPluginsPage(); } }),
);
// Uncaught, an error would leave everything on the page as it is for good.
insert(body, createComponent(Errored, {
  fallback: (error: () => unknown, reset: () => void) => {
    console.error("peek: page", error());
    const box = createElement("div", { class: "failed" }), button = createElement("button", { class: "btn alt", onClick: () => { home(); reset(); } });
    insert(box, "Something went wrong.");
    insert(button, "Back to your machines");
    insert(box, button, null);
    return box as any;
  },
  get children() { return page(); },
}), null);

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

// Leaving the desktop leaves full screen.
createEffect(onScreenPage, (screen) => { if (!screen && document.fullscreenElement) void document.exitFullscreen(); });

function applyRoute(pathname: string, search: string, hash: string) {
  const target = (pathname || "/").replace(/(.)\/$/, "$1");
  // What was asked for must not open behind these.
  closeScan();
  peekHost.cancelModal();
  if (settingsOpen()) showSettings(false);
  setUpdatesOpen(false);
  if (target === "/" && search === "?updates") {
    navigate("/", true);
    setUpdatesOpen(true);
    void check();
    return;
  }
  if (target === "/pair") {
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
    if (scanOpen()) closeScan();
    else if (peekHost.modalOpen()) peekHost.cancelModal();
    else if (updatesOpen()) setUpdatesOpen(false);
    else if (settingsOpen()) showSettings(false);
    else if (document.fullscreenElement) void document.exitFullscreen();
    else if (path() !== "/") {
      const before = peekHost.previousPage();
      if (before) navigate(before, true);
      else home();
    }
    else return false;
    flush();
    return true;
  },
  canGoBack: () => scanOpen() || peekHost.modalOpen() || updatesOpen() || settingsOpen() || path() !== "/",
  route(pathname: string, search: string, hash: string) {
    applyRoute(pathname, search, hash);
    flush();
  },
  event(kind: string, data: any) {
    if (kind === "visible") {
      setTabHidden(!data);
      flush();
      peekHost.document.__setHidden?.(!data);
      if (data) returned();
    } else if (kind === "recreated") {
      closeScan();
      startOver();
      if (document.fullscreenElement) void document.exitFullscreen();
      peekHost.call("hide", { hidden: !desktopVisible() });
      reconnect();
      place();
    } else if (kind === "route") {
      applyRoute(data.pathname ?? "/", data.search ?? "", data.hash ?? "");
    } else if (!updateEvent(kind, data)) {
      receive(kind, data);
    }
    flush();
  },
};
