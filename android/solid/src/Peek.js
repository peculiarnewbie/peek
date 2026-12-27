// Mounts Peek's own Solid tree on One, with the browser & native services it expects.
import { createViewport } from "../fork/src/viewport";
import { assets, createElement, effect, insertNode, NativeStyles, setProp } from "solid-one/renderer";
import { cancelModal, computedStyle, dispatchFrameEvent, makeDocument, modalOpen, Observer, PageFile, reopenFrames, syncAllFrames } from "./dom";
import { start } from "../generated/app.js";
import { icon, reach } from "../generated/icon.js";
import "../generated/peek.css";

function native(op, args) {
  if (globalThis.peekTestCall) return globalThis.peekTestCall(op, args);
  __peachCall("androidNativeSourceCall", op === "listen" ? -1 : -2, JSON.stringify(["Peek", op, JSON.stringify(args), ""]));
}

export default function Peek({ storage, addBackHandler }) {
  const viewport = createViewport();
  assets["/icon.svg"] = icon;
  const root = createElement("div", { class: "pk-root" });
  const body = createElement("div", { class: "pk-body" });
  insertNode(root, NativeStyles());
  insertNode(root, body);

  let screenLive = false;
  const applyRootClass = () => setProp(root, "class", screenLive ? "pk-root screen-live" : "pk-root");

  const windowListeners = new Map();
  const emitWindow = (type, event) => {
    for (const fn of windowListeners.get(type) ?? []) {
      try { fn(event); } catch {}
    }
  };

  // The keyboard covers Android's bar at the bottom, so there is nothing to keep clear of then.
  const tallest = new Map();
  const typing = (v) => {
    const full = Math.max(v.height, tallest.get(v.width) ?? 0);
    tallest.set(v.width, full);
    return v.height < full - 150;
  };
  const safeBottom = (v) => (typing(v) ? 0 : v.safeBottom ?? 0);

  effect(() => viewport(), (v) => {
    setProp(root, "style", {
      paddingTop: v.safeTop,
      paddingRight: v.safeRight,
      paddingBottom: safeBottom(v),
      paddingLeft: v.safeLeft,
    });
    emitWindow("resize", { type: "resize" });
    syncAllFrames();
    if (typing(v)) queueMicrotask(() => document.activeElement?.scrollIntoView?.({ block: "center" }));
  });

  const origin = "https://peek.peculiarnewbie.com";
  const location = {
    pathname: "/",
    search: "",
    hash: "",
    origin,
    hostname: "peek.peculiarnewbie.com",
    get href() { return origin + this.pathname + this.search + this.hash; },
    reload() {},
  };

  let release;
  // The pages Back goes through. From the list of machines it leaves the app.
  const pages = [];
  const visit = (replace) => (_state, _title, to) => {
    if (location.pathname === "/") pages.length = 0;
    else if (!replace) pages.push(location.pathname);
    go(to);
  };
  const go = (to) => {
    const raw = String(to || "/");
    try {
      const u = new URL(raw, origin);
      location.pathname = u.pathname;
      location.search = u.search;
      location.hash = u.hash;
    } catch {
      location.pathname = raw;
      location.search = "";
      location.hash = "";
    }
    queueMicrotask(back);
  };

  const localStorage = {
    getItem: (key) => storage.getItem(key) ?? null,
    setItem: (key, value) => storage.setItem(key, value),
    removeItem: (key) => storage.removeItem(key),
  };

  const document = makeDocument(body);
  const size = () => viewport.peek?.() ?? globalThis.peachDevice ?? {};

  // Async native confirm() dialogs
  let confirmSeq = 1;
  const pendingConfirms = new Map();
  const peekConfirm = (message) => new Promise((resolve) => {
    const id = confirmSeq++;
    pendingConfirms.set(id, resolve);
    native("confirm", { id, message: String(message) });
  });

  // QR scan subscribers
  const qrListeners = new Set();
  const onQr = (fn) => {
    qrListeners.add(fn);
    return () => qrListeners.delete(fn);
  };

  let lastActivated = Date.now();
  const noteUserActivation = () => { lastActivated = Date.now(); };

  // Open external links (<a href="https://..."> or /docs, /changelog) in Android's browser.
  body.addEventListener("click", (e) => {
    noteUserActivation();
    const target = e?.target;
    const anchor = target?.closest?.("a[href]");
    if (!anchor) return;
    const href = anchor.getAttribute?.("href") ?? "";
    if (!href || href.startsWith("/screen/") || href === "/" || href === "/plugins") return;
    const url = href.startsWith("http://") || href.startsWith("https://") ? href : origin + (href.startsWith("/") ? href : "/" + href);
    if (url.startsWith("https://")) {
      e.preventDefault?.();
      native("link", { url });
    }
  });

  const host = (globalThis.peekHost = {
    location,
    localStorage,
    document,
    call: native,
    onQr,
    peekConfirm,
    noteUserActivation,
    setScreenLive(live) {
      if (screenLive === !!live) return;
      screenLive = !!live;
      applyRootClass();
    },
    dispatchMessage(event) { emitWindow("message", event); },
    history: { pushState: visit(false), replaceState: visit(true) },
    /** The page before this one. */
    previousPage: () => pages.pop(),
    peekSave: async (name, file) => {
      native("save", { name, data: Buffer.from(await file.arrayBuffer()).toString("base64") });
    },
    navigator: {
      userAgent: "Mozilla/5.0 (Linux; Android 16) Peek",
      platform: "Linux aarch64",
      maxTouchPoints: 5,
      clipboard: {
        writeText: async (text) => { native("copy", { text: String(text) }); },
      },
      permissions: { query: async () => { throw Error("unsupported"); } },
      vibrate: (pattern) => {
        const ms = Array.isArray(pattern) ? Number(pattern[0] || 0) : Number(pattern || 0);
        if (ms > 0) native("vibrate", { ms: Math.min(ms, 200) });
        return ms > 0;
      },
      userActivation: {
        get isActive() { return Date.now() - lastActivated < 5000; },
        get hasBeenActive() { return true; },
      },
    },
    insetTop: () => size().safeTop ?? 0,
    insetLeft: () => size().safeLeft ?? 0,
    get innerWidth() { const v = size(); return globalThis.innerWidth - (v.safeLeft ?? 0) - (v.safeRight ?? 0); },
    get innerHeight() { const v = size(); return globalThis.innerHeight - (v.safeTop ?? 0) - safeBottom({ ...v, width: globalThis.innerWidth, height: globalThis.innerHeight }); },
    modalOpen,
    cancelModal,
    File: PageFile,
    // A browser adds the Origin by itself, and machines look at it.
    fetch: async (url, init) => {
      const headers = new Headers(init?.headers);
      headers.set("origin", origin);
      let body = init?.body;
      if (body instanceof PageFile) {
        const { signal } = init;
        const stopped = new Promise((done) => signal?.addEventListener("abort", () => done(false), { once: true }));
        if (!await Promise.race([body.whole, stopped])) throw new Error("The file did not arrive.");
        body = Bun.file(body.path);
      }
      return fetch(reach(String(url)), { ...init, headers, body });
    },
    visualViewport: undefined,
    confirm: () => false,
    ResizeObserver: Observer,
    getComputedStyle: computedStyle,
    matchMedia: (query) =>
      query.includes("pointer: coarse")
        ? { matches: true, addEventListener() {}, removeEventListener() {} }
        : globalThis.matchMedia(query),
    addEventListener(type, fn, opts) {
      if (type === "message" || type === "resize") {
        let set = windowListeners.get(type);
        if (!set) windowListeners.set(type, (set = new Set()));
        set.add(fn);
        return;
      }
      globalThis.addEventListener?.(type, fn, opts);
    },
    removeEventListener(type, fn, opts) {
      if (type === "message" || type === "resize") {
        windowListeners.get(type)?.delete(fn);
        return;
      }
      globalThis.removeEventListener?.(type, fn, opts);
    },
    Frame: class {},
  });

  host.window = new Proxy(globalThis, {
    get(_, key) {
      if (key === "isSecureContext") return true;
      if (key === "peekBoot" || key === "peekDraft") return undefined;
      if (key === "peekConfirm") return peekConfirm;
      if (key in host) return host[key];
      const v = globalThis[key];
      return typeof v === "function" ? v.bind(globalThis) : v;
    },
    has: (_, key) => key in host || key in globalThis,
    deleteProperty: () => true,
    set(_, key, value) { globalThis[key] = value; return true; },
  });

  const app = start();

  function back() {
    if (app.canGoBack() === !!release) return;
    if (release) { release(); release = undefined; }
    else release = addBackHandler(() => { app.back(); back(); });
  }
  effect(() => app.canGoBack(), () => queueMicrotask(back));

  function receive(m) {
    if (m.kind === "recreated") {
      // Android made another Activity: what it showed for this page is gone.
      for (const resolve of pendingConfirms.values()) resolve(false);
      pendingConfirms.clear();
      app.event(m.kind);
      reopenFrames();
    } else if (m.kind === "confirmResult") {
      const resolve = pendingConfirms.get(m.data?.id);
      if (resolve) {
        pendingConfirms.delete(m.data.id);
        resolve(!!m.data.ok);
      }
    } else if (m.kind === "qr") {
      for (const fn of qrListeners) fn(m.data);
    } else if (m.kind === "frameLoad" || m.kind === "frameMessage" || m.kind === "frameFile") {
      dispatchFrameEvent(m.kind, m.data);
    } else {
      app.event(m.kind, m.data);
    }
  }

  const forward = globalThis.peachAndroidNativeSourceReply;
  globalThis.peachAndroidNativeSourceReply = (id, data, error) => {
    if (id >= 0) return forward?.(id, data, error);
    if (id !== -1) return;
    for (const m of data ? [].concat(JSON.parse(data)) : []) {
      // One that fails must not take the rest with it.
      try { receive(m); } catch (e) { console.error("peek: " + m.kind, e); }
    }
    native("listen", {});
  };
  native("listen", {});
  return root;
}
