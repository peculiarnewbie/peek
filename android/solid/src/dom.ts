// The DOM facade Peek's client uses on refs, stage/canvas, touch cursor, and plugin iframes.
import { createElement, createTextNode, frameHooks, insertNode, remove, setProp, View, views } from "./renderer";

declare const peekHost: any;

const el = (view: View): any => view.instance ?? undefined;
const node = (value: any) => (value instanceof View ? el(value) : value);
const ZERO = { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };

type Extra = {
  style?: Record<string, unknown>;
  proxy?: object;
  size: Record<string, number>;
  frameId?: number;
  contentWindow?: { postMessage(message: unknown, targetOrigin?: string): void };
  wrapped?: WeakMap<Function, (event: any) => void>;
};
const extras = new WeakMap<View, Extra>();
const extra = (view: View) => {
  let value = extras.get(view);
  if (!value) extras.set(view, (value = { size: {} }));
  return value;
};

let nextFrameId = 1;
const activeFrames = new Map<number, { view: View; observer?: ResizeObserver; timer?: ReturnType<typeof setTimeout> }>();

function frameRect(view: View) {
  const r = el(view)?.getBoundingClientRect?.() ?? ZERO;
  return { left: r.left, top: r.top, width: r.width, height: r.height, viewport: globalThis.innerWidth };
}

function syncFrame(id: number) {
  const entry = activeFrames.get(id);
  if (!entry || !entry.view.instance) return;
  const src = String(entry.view.props.src ?? "");
  if (!src) return;
  peekHost.call("frameRect", { id, ...frameRect(entry.view) });
}

frameHooks.attach = (view: View) => {
  const ex = extra(view);
  const id = (ex.frameId ??= nextFrameId++);
  const entry: { view: View; observer?: ResizeObserver; timer?: ReturnType<typeof setTimeout> } = { view };
  activeFrames.set(id, entry);
  const open = () => {
    if (activeFrames.get(id) !== entry || !view.instance) return;
    const url = String(view.props.src ?? "");
    if (!url) return;
    peekHost.call("frameOpen", { id, url, ...frameRect(view) });
  };
  queueMicrotask(() => {
    open();
    if (el(view) && typeof globalThis.ResizeObserver === "function") {
      entry.observer = new globalThis.ResizeObserver(() => syncFrame(id));
      entry.observer.observe(el(view));
    }
    // One layout tick later in case initial rect settled after first frame.
    entry.timer = setTimeout(() => syncFrame(id), 80);
  });
};

frameHooks.update = (view: View, key: string, value: unknown) => {
  if (key !== "src") return;
  const id = extra(view).frameId;
  if (!id || !activeFrames.has(id)) return;
  const url = String(value ?? "");
  if (url) peekHost.call("frameOpen", { id, url, ...frameRect(view) });
};

frameHooks.detach = (view: View) => {
  const id = extras.get(view)?.frameId;
  if (!id) return;
  const entry = activeFrames.get(id);
  if (!entry) return;
  activeFrames.delete(id);
  entry.observer?.disconnect();
  if (entry.timer) clearTimeout(entry.timer);
  peekHost.call("frameClose", { id });
};

export function dispatchFrameEvent(kind: string, data: any) {
  const entry = activeFrames.get(data?.id);
  if (!entry) return;
  const view = entry.view;
  if (kind === "frameLoad") {
    const fn = view.props.onLoad as ((e: unknown) => void) | undefined;
    fn?.({ target: view, currentTarget: view });
    syncFrame(data.id);
    return;
  }
  if (kind === "frameMessage") {
    const source = (view as any).contentWindow;
    peekHost.noteUserActivation?.();
    peekHost.dispatchMessage?.({ data: data.data, origin: data.origin, source });
  }
}

export function syncAllFrames() {
  for (const id of activeFrames.keys()) syncFrame(id);
}

// Parse Peek's tiny cursor SVGs (<svg ...><path .../></svg>) into View nodes.
function parseSvgHtml(parent: View, html: string) {
  while (parent.firstChild) remove(parent, parent.firstChild);
  const svgOpen = html.match(/<svg\b([^>]*)>/i);
  if (!svgOpen) return;
  const attrs = (raw: string) => {
    const out: Record<string, string> = {};
    for (const m of raw.matchAll(/([a-zA-Z_:][\w:.-]*)\s*=\s*"([^"]*)"/g)) out[m[1]] = m[2];
    return out;
  };
  const svgAttrs = attrs(svgOpen[1]);
  const svgStyle: Record<string, string> = {};
  if (svgAttrs.style) {
    for (const part of svgAttrs.style.split(";")) {
      const i = part.indexOf(":");
      if (i > 0) svgStyle[part.slice(0, i).trim()] = part.slice(i + 1).trim();
    }
    delete svgAttrs.style;
  }
  const svg = createElement("svg", Object.keys(svgStyle).length ? { ...svgAttrs, style: svgStyle } : svgAttrs);
  for (const m of html.matchAll(/<path\b([^>]*)\/?>/gi)) {
    insertNode(svg, createElement("path", attrs(m[1])));
  }
  insertNode(parent, svg);
}

const POINTER_EVENTS = new Set(["pointerdown", "pointermove", "pointerup", "pointercancel", "wheel", "mousedown", "mouseup", "mousemove"]);

function wrapListener(view: View, type: string, listener: (e: any) => void) {
  const needsInset = POINTER_EVENTS.has(type) && (view.props.id === "stage" || view.props.id === "screen");
  const needsTouchClick = type === "click";
  if (!needsInset && !needsTouchClick) return listener;
  const ex = extra(view);
  const map = (ex.wrapped ??= new WeakMap());
  let wrapped = map.get(listener);
  if (!wrapped) {
    wrapped = (e: any) => {
      if (!e || typeof e !== "object") return listener(e);
      if (needsTouchClick && e.pointerType === "touch") return listener(e);
      const dx = needsInset ? (peekHost?.insetLeft?.() ?? 0) : 0;
      const dy = needsInset ? (peekHost?.insetTop?.() ?? 0) : 0;
      if (needsInset && !dx && !dy) return listener(e);
      const proxy = new Proxy(e, {
        get(target, key) {
          if (key === "clientX") return target.clientX - dx;
          if (key === "clientY") return target.clientY - dy;
          if (needsTouchClick && key === "pointerType") return "touch";
          const value = target[key];
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      return listener(proxy);
    };
    map.set(listener, wrapped);
  }
  return wrapped;
}

const methods: Record<string, (this: View, ...args: any[]) => unknown> = {
  addEventListener(type, listener, options) {
    const fn = wrapListener(this, type, listener);
    (this.listeners ??= []).push([type, fn, options]);
    el(this)?.addEventListener(type, fn, options);
  },
  removeEventListener(type, listener, options) {
    const fn = extras.get(this)?.wrapped?.get(listener) ?? listener;
    this.listeners = this.listeners?.filter((item) => item[0] !== type || item[1] !== fn);
    el(this)?.removeEventListener(type, fn, options);
  },
  append(...nodes) {
    for (const item of nodes) insertNode(this, item instanceof View ? item : createTextNode(String(item)));
  },
  appendChild(item) { insertNode(this, item); return item; },
  replaceChildren(...nodes) {
    while (this.firstChild) remove(this, this.firstChild);
    (this as any).append(...nodes);
  },
  remove() { if (this.parent) remove(this.parent, this); },
  setAttribute(name, value) { setProp(this, name, value); },
  removeAttribute(name) { setProp(this, name, undefined); },
  getAttribute(name) { return el(this)?.getAttribute(name) ?? (this.props[name] as string) ?? null; },
  getBoundingClientRect() { return el(this)?.getBoundingClientRect() ?? ZERO; },
  contains(other) { return !!el(this)?.contains(node(other)); },
  // The browser can focus a node as soon as it's inserted. One has to commit it first.
  focus(options) { queueMicrotask(() => { if (el(this)) el(this).focus(options); }); },
  getContext() { return null; },
};
for (const name of ["blur", "click", "select", "closest", "matches", "querySelector", "querySelectorAll",
  "scrollIntoView", "setPointerCapture", "releasePointerCapture", "scrollTo", "setSelectionRange"])
  methods[name] = function (...args) { return el(this)?.[name]?.(...args); };

const accessors: Record<string, [(this: View) => unknown, ((this: View, value: any) => void)?]> = {
  id: [function () { return this.props.id ?? ""; }, function (value) { setProp(this, "id", value); }],
  tabIndex: [function () { return this.props.tabIndex; }, function (value) { setProp(this, "tabIndex", value); }],
  className: [function () { return this.props.className ?? ""; }, function (value) { setProp(this, "class", value); }],
  textContent: [function () { return el(this)?.textContent ?? ""; }, function (value) { (this as any).replaceChildren(String(value)); }],
  innerHTML: [
    function () { return ""; },
    function (value) { parseSvgHtml(this, String(value ?? "")); },
  ],
  isConnected: [function () { return !!this.instance; }],
  contentWindow: [function () {
    if (this.tag !== "iframe") return null;
    const view = this, ex = extra(view);
    return (ex.contentWindow ??= {
      postMessage(message: unknown, targetOrigin?: string) {
        const id = ex.frameId;
        if (id && activeFrames.has(id)) {
          peekHost.call("framePost", { id, message, origin: targetOrigin ?? "*" });
        }
      },
    });
  }],
  value: [function () { return el(this)?.value ?? this.props.value ?? ""; },
    function (value) { const e = el(this); if (e) e.value = value; else setProp(this, "value", value); }],
  classList: [function () {
    const view = this;
    const toggle = (name: string, on?: boolean) => {
      const list = new Set(String(view.props.className ?? "").split(" ").filter(Boolean));
      const add = on ?? !list.has(name);
      if (add) list.add(name); else list.delete(name);
      setProp(view, "class", [...list].join(" "));
      return add;
    };
    return {
      toggle,
      add: (n: string) => toggle(n, true),
      remove: (n: string) => toggle(n, false),
      contains: (n: string) => String(view.props.className ?? "").split(" ").includes(n),
    };
  }],
  style: [function () {
    const view = this, own = extra(view);
    const write = (key: string, value: unknown) => {
      own.style = { ...own.style, [key]: value };
      setProp(view, "style", { ...own.style });
      return true;
    };
    return (own.proxy ??= new Proxy({}, {
      get: (_, key) => key === "setProperty" ? write : key === "removeProperty" ? (k: string) => write(k, "")
        : own.style?.[key as string] ?? "",
      set: (_, key, value) => write(key as string, value),
    }));
  }],
};
for (const name of ["width", "height"])
  accessors[name] = [function () { return extra(this).size[name] ?? 0; }, function (value) { extra(this).size[name] = value; }];
for (const name of ["offsetWidth", "offsetHeight", "clientWidth", "clientHeight", "scrollWidth", "scrollHeight"])
  accessors[name] = [function () { return el(this)?.[name] ?? 0; }];
for (const name of ["scrollTop", "scrollLeft"])
  accessors[name] = [function () { return el(this)?.[name] ?? 0; }, function (value) { const e = el(this); if (e) e[name] = value; }];

for (const name in methods) Object.defineProperty(View.prototype, name, { value: methods[name] });
for (const name in accessors)
  Object.defineProperty(View.prototype, name, { get: accessors[name][0], set: accessors[name][1] });

const THEME_VARS: Record<string, string> = {
  "--page": "#0d0d0d",
  "--surface": "#141414",
  "--raised": "#1a1a1a",
  "--ink": "#ececec",
  "--ink-2": "#a8a8a8",
  "--muted": "#757575",
  "--line": "#262626",
  "--s1": "#4b8bff",
  "--good": "#4ade80",
  "--warning": "#fbbf24",
  "--sans": "system-ui, sans-serif",
};

/** The client's `document`, with the elements it makes, visibility events, and its own body. */
export function makeDocument(body: View) {
  const real = globalThis.document as any;
  const docListeners = new Map<string, Set<(e: any) => void>>();
  let hidden = false;
  const documentElement = {
    style: { setProperty: (name: string, value: string) => (body as any).style.setProperty(name, value) },
    __peekRoot: true,
  };
  const own: Record<string, any> = {
    body,
    documentElement,
    createElement: (tag: string) => createElement(tag),
    hasFocus: () => !hidden,
    get hidden() { return hidden; },
    get visibilityState() { return hidden ? "hidden" : "visible"; },
    fullscreenElement: null,
    execCommand: () => false,
    addEventListener(type: string, fn: (e: any) => void, opts?: any) {
      if (type === "visibilitychange" || type === "fullscreenchange") {
        let set = docListeners.get(type);
        if (!set) docListeners.set(type, (set = new Set()));
        set.add(fn);
        return;
      }
      real.addEventListener(type, fn, opts);
    },
    removeEventListener(type: string, fn: (e: any) => void, opts?: any) {
      if (type === "visibilitychange" || type === "fullscreenchange") {
        docListeners.get(type)?.delete(fn);
        return;
      }
      real.removeEventListener(type, fn, opts);
    },
    __setHidden(next: boolean) {
      if (hidden === next) return;
      hidden = next;
      for (const fn of docListeners.get("visibilitychange") ?? []) fn({ type: "visibilitychange" });
    },
  };
  return new Proxy(real, {
    get(_, key) {
      if (key in own) return own[key as string];
      if (key === "activeElement") return views.get(real.activeElement) ?? real.activeElement;
      const value = real[key];
      return typeof value === "function" ? value.bind(real) : value;
    },
    set(_, key, value) { own[key as string] = value; return true; },
  });
}

export class Observer {
  private real: ResizeObserver;
  constructor(callback: ResizeObserverCallback) { this.real = new globalThis.ResizeObserver(callback); }
  observe(view: any) { queueMicrotask(() => { const e = node(view); if (e) this.real.observe(e); }); }
  unobserve(view: any) { const e = node(view); if (e) this.real.unobserve(e); }
  disconnect() { this.real.disconnect(); }
}

export const computedStyle = (view: any) => {
  if (view?.__peekRoot) {
    return { getPropertyValue: (name: string) => THEME_VARS[name] ?? "" };
  }
  return globalThis.getComputedStyle(node(view));
};
