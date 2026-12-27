import { createRenderer } from "@solidjs/universal";
import { flatten, flush } from "solid-js";
import type { Instance, MutationRoot, Props } from "../fork/src/host";

// Shared by every node without props. Copied before the first write.
const EMPTY_PROPS: Props = Object.freeze({});

// View flags.
const TEXT = 1;
// Marks the position of an empty dynamic slot. It never reaches Peach.
const VIRTUAL = 2;
// An element that takes its text as a prop instead of child nodes.
const TEXT_ONLY = 4;
// Text that a dynamic slot made from a string. Nothing else can hold it, so the
// slot may rewrite it. Text nodes supplied by an app stay intact.
const SLOT_TEXT = 8;
// Nothing else holds the props object, so it can be written in place.
const OWNS_PROPS = 16;

// JSX creates nodes and sets props before it gives us the parent. Delay
// creating the Peach instance until we know its surface and host context.
export class View {
  parent?: View;
  firstChild?: View;
  lastChild?: View;
  prevSibling?: View;
  nextSibling?: View;
  // Set while the node is mounted. The surface root has a session and a null
  // instance.
  session?: Session;
  instance?: Instance | null;
  childContext?: object;
  // The dynamic slot that placed this node. Any other insert clears it, so a
  // slot can tell when one of its nodes has been moved away.
  slot?: Slot;
  // Assigned from lastMark. See updateList() and reconcile().
  mark = 0;
  // Peek: listeners added through the DOM facade in dom.ts.
  listeners?: [string, (event: unknown) => void, unknown][];

  constructor(
    readonly tag: string,
    public flags = 0,
    public text = "",
    public props: Props = EMPTY_PROPS,
  ) {}
}

// Peek: finds the Solid node of an element One hands out.
export const views = new WeakMap<object, View>();

// Peek: native overlay hooks for <iframe> elements (on-demand PluginWebView).
export const frameHooks: {
  attach?: (view: View) => void;
  update?: (view: View, key: string, value: unknown) => void;
  detach?: (view: View) => void;
} = {};

class Session {
  // Set while the caller is certain to call finish() before it returns.
  dispatching = false;
  private writing = false;
  private queued = false;
  private mounts?: Set<View>;
  private readonly finishQueued = () => {
    this.queued = false;
    this.finish();
  };

  constructor(readonly target: MutationRoot) {}

  begin() {
    if (this.writing) return;
    this.target.host.prepareForCommit(this.target.container);
    this.writing = true;
    // Updates outside dispatch (timers, promises) need a commit too.
    if (this.dispatching || this.queued) return;
    this.queued = true;
    queueMicrotask(this.finishQueued);
  }

  finish() {
    if (!this.writing) return;
    this.writing = false;
    const { mounts } = this;
    this.mounts = undefined;
    this.target.host.resetAfterCommit(this.target.container);
    if (!mounts) return;
    for (const { instance } of mounts) if (instance) this.target.host.commitMount(instance);
  }

  attach(view: View, context: object): Instance {
    const { host, container } = this.target;
    if (view.flags & TEXT) {
      view.session = this;
      return (view.instance = host.createTextInstance(view.text, container, context));
    }
    view.flags &= ~OWNS_PROPS;
    const hostTag = view.tag === "iframe" ? "div" : view.tag;
    const instance = host.createInstance(hostTag, view.props, container, context);
    const childContext = host.getChildHostContext(context, hostTag, container);
    if (!(view.flags & TEXT_ONLY)) {
      for (let child = view.firstChild; child; child = child.nextSibling) {
        if (!(child.flags & VIRTUAL))
          host.appendInitialChild(instance, this.attach(child, childContext));
      }
    }
    view.session = this;
    view.instance = instance;
    view.childContext = childContext;
    views.set(instance, view);
    if (view.listeners)
      for (const [type, listener, options] of view.listeners)
        (instance as any).addEventListener(type, listener, options);
    if (view.tag === "iframe") frameHooks.attach?.(view);
    if (host.finalizeInitialChildren(instance, hostTag, view.props))
      (this.mounts ??= new Set()).add(view);
    return instance;
  }
}

function writeProp(view: View, key: string, value: unknown) {
  const { session, instance, props: previous } = view;
  // Peach compares the props it holds with the next ones, so a mounted node
  // always needs a new object.
  const props = (view.flags & OWNS_PROPS ? previous : { ...previous }) as Record<string, unknown>;
  if (value === undefined) delete props[key];
  else props[key] = value;
  view.props = props;
  if (session && instance) {
    session.begin();
    const hostTag = view.tag === "iframe" ? "div" : view.tag;
    session.target.host.commitUpdate(instance, hostTag, previous, props);
    if (view.tag === "iframe") frameHooks.update?.(view, key, value);
  } else view.flags |= OWNS_PROPS;
}

function syncText(parent: View) {
  const first = parent.firstChild;
  let children = first ? first.text : "";
  for (let child = first?.nextSibling; child; child = child.nextSibling) children += child.text;
  if (children !== parent.props.children) writeProp(parent, "children", children);
}

function detach(view: View) {
  if (view.tag === "iframe") frameHooks.detach?.(view);
  view.session = undefined;
  view.instance = undefined;
  view.childContext = undefined;
  // Keep the slots of descendants. They still update a subtree that an app
  // removed and may insert again.
  for (let child = view.firstChild; child; child = child.nextSibling) detach(child);
}

function unlink(parent: View, child: View) {
  const { prevSibling: prev, nextSibling: next } = child;
  if (prev) prev.nextSibling = next;
  else parent.firstChild = next;
  if (next) next.prevSibling = prev;
  else parent.lastChild = prev;
  child.parent = undefined;
  child.prevSibling = undefined;
  child.nextSibling = undefined;
  child.slot = undefined;
}

function linkBefore(parent: View, child: View, anchor?: View | null) {
  const prev = anchor ? anchor.prevSibling : parent.lastChild;
  child.parent = parent;
  child.prevSibling = prev;
  child.nextSibling = anchor ?? undefined;
  if (prev) prev.nextSibling = child;
  else parent.firstChild = child;
  if (anchor) anchor.prevSibling = child;
  else parent.lastChild = child;
}

export function remove(parent: View, child: View) {
  if (child.parent !== parent) return;
  unlink(parent, child);
  if (parent.flags & TEXT_ONLY) return syncText(parent);
  const { session, instance } = parent;
  if (session && child.instance) {
    const { host, container } = session.target;
    session.begin();
    if (instance) host.removeChild(instance, child.instance);
    else host.removeChildFromContainer(container, child.instance);
    detach(child);
  }
}

function place(parent: View, child: View, anchor?: View | null) {
  if (child === anchor) return;
  if (anchor && anchor.parent !== parent) throw Error("Invalid insert anchor");
  // Solid can move an existing descriptor directly. Reject an ancestor move
  // before detaching anything, otherwise parent/child links become cyclic and
  // sibling walks can loop forever during a later cleanup. A node without
  // children can only be its own ancestor.
  if (child === parent || child.firstChild) {
    for (let ancestor: View | undefined = parent; ancestor; ancestor = ancestor.parent) {
      if (ancestor === child) throw Error("Cannot insert an ancestor into its descendant");
    }
  }
  if (parent.flags & TEXT_ONLY && !(child.flags & (TEXT | VIRTUAL)))
    throw Error(`${parent.tag} expects text`);
  // Peach place() moves within the same parent without releasing the node.
  if (child.parent === parent) unlink(parent, child);
  else if (child.parent) remove(child.parent, child);
  linkBefore(parent, child, anchor);
  if (parent.flags & TEXT_ONLY) return syncText(parent);
  insertLive(parent, child, anchor);
}

// Peach doesn't know about empty slots. Use the next sibling that it has.
function instanceFrom(anchor: View) {
  for (let view: View | undefined = anchor; view; view = view.nextSibling) {
    if (view.instance) return view.instance;
  }
}

function insertLive(parent: View, child: View, anchor?: View | null) {
  const { session, instance, childContext } = parent;
  if (!session || child.flags & VIRTUAL) return;

  const { host, container } = session.target;
  session.begin();
  let next: Instance;
  try {
    next = child.instance ?? session.attach(child, childContext!);
  } catch (error) {
    // No insert reached Peach. Clean up staging without issuing a removal.
    detach(child);
    remove(parent, child);
    throw error;
  }
  const before = anchor ? instanceFrom(anchor) : undefined;
  if (instance) {
    if (before) host.insertBefore(instance, next, before);
    else host.appendChild(instance, next);
  } else {
    if (before) host.insertInContainerBefore(container, next, before);
    else host.appendChildToContainer(container, next);
  }
}

function replaceText(view: View, text: string) {
  const prev = view.text;
  if (prev === text) return;
  view.text = text;
  const { parent } = view;
  if (parent && parent.flags & TEXT_ONLY) return syncText(parent);
  const { session, instance } = view;
  if (!session || !instance) return;
  session.begin();
  session.target.host.commitTextUpdate(instance, prev, text);
}

const createSentinel = () => new View("#sentinel", VIRTUAL);

// Peek is written for the DOM: HTML attribute names, class lists and kebab-case styles.
const names: Record<string, string> = {
  class: "className", for: "htmlFor", tabindex: "tabIndex", autocapitalize: "autoCapitalize",
  autocorrect: "autoCorrect", autocomplete: "autoComplete", inputmode: "inputMode",
  enterkeyhint: "enterKeyHint", maxlength: "maxLength", readonly: "readOnly", spellcheck: "spellCheck",
};
function propName(name: string) {
  return names[name] ?? name;
}
function classes(value: any): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(classes).filter(Boolean).join(" ");
  if (value && typeof value === "object") return Object.keys(value).filter((key) => value[key]).join(" ");
  return "";
}
function styles(value: any) {
  const out: Record<string, unknown> = {};
  for (const key in value) {
    if (value[key] == null || value[key] === "") continue;
    out[key.startsWith("--") ? key : key.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = value[key];
  }
  return out;
}
export const assets: Record<string, string> = {};
// One draws SVG shapes, but not a <use> of a <symbol>. Copy the symbol's shapes in.
const symbols = new Map<string, View>();
const uses = new WeakSet<View>();
export function collectSymbols(sprite: View) {
  for (let child = sprite.firstChild; child; child = child.nextSibling)
    if (child.tag === "symbol") symbols.set("#" + child.props.id, child);
}
function copyShapes(from: View, to: View) {
  for (let child = from.firstChild; child; child = child.nextSibling) {
    if (child.flags & (TEXT | VIRTUAL)) continue;
    const shape = new View(child.tag, 0, "", child.props);
    copyShapes(child, shape);
    place(to, shape);
  }
}
function propValue(key: string, value: any) {
  if (key === "className") return value === undefined ? value : classes(value);
  if (key === "style" && value && typeof value === "object") return styles(value);
  if (key === "src" && typeof value === "string") return assets[value] ?? value;
  return value;
}

const isTextOnly = (tag: string) => tag === "style" || tag === "textarea" || tag === "peach-text";

// Same contract as setProp() in @solidjs/universal, without its wrapper.
export function setProp<T>(view: View, name: string, value: T, _previous?: T): T {
  const key = propName(name);
  const { props } = view;
  if (key === "href" && uses.has(view)) {
    while (view.firstChild) remove(view, view.firstChild);
    const symbol = symbols.get(String(value));
    if (symbol) {
      copyShapes(symbol, view);
      // The <svg> around it has no size of its own for the shapes.
      queueMicrotask(() => { if (view.parent) setProp(view.parent, "viewBox", symbol.props.viewBox); });
      if (view.parent) setProp(view.parent, "viewBox", symbol.props.viewBox);
    }
    return value;
  }
  const next = propValue(key, value);
  if (next === undefined ? key in props : props[key] !== next) writeProp(view, key, next);
  return value;
}

const renderer = createRenderer<View>({
  createElement(tag, props) {
    const view = new View(tag === "use" ? "g" : tag === "bdi" ? "span" : tag, isTextOnly(tag) ? TEXT_ONLY : 0);
    if (tag === "use") uses.add(view);
    let own: Record<string, unknown> | undefined;
    if (props) {
      for (const key in props) {
        if (Object.hasOwn(props, key)) (own ??= {})[propName(key)] = propValue(propName(key), props[key]);
      }
    }
    if (tag === "iframe") {
      own ??= {};
      own.className = own.className ? `pk-iframe ${own.className}` : "pk-iframe";
    }
    if (own) {
      view.props = own;
      view.flags |= OWNS_PROPS;
    }
    return view;
  },
  createTextNode: (text) => new View("#text", TEXT, text),
  isTextNode: (view) => (view.flags & TEXT) !== 0,
  createSentinel,
  replaceText,
  setProperty: setProp,
  insertNode: place,
  removeNode: remove,
  getParentNode: (view) => view.parent,
  getFirstChild: (view) => view.firstChild,
  getNextSibling: (view) => view.nextSibling,
});

export const {
  createElement,
  createTextNode,
  createComponent,
  effect,
  memo,
  insertNode,
  spread,
  mergeProps,
  applyRef,
  ref,
} = renderer;

type Text = string | number;
type Item = Text | View;
type Content = Item | Item[] | undefined;
type InsertOptions = {
  name?: string;
  schedule?: boolean;
  scope?: boolean;
  onUpdate?(value: Content): void;
};

// The nodes that one insert() controls. Most slots hold a single node, so that
// needs no array.
class Slot {
  node?: View;
  // Two or more nodes. Then there is no single node.
  nodes?: View[];

  constructor(
    readonly parent: View,
    readonly marker: View | null | undefined,
    readonly read?: () => unknown,
    public options?: InsertOptions,
  ) {}
}

const INNER_OWNED = Symbol();
const SCHEDULED: InsertOptions = Object.freeze({ schedule: true });
const FLATTEN_KEEP = Object.freeze({ skipNonRendered: true, doNotUnwrap: true });
const FLATTEN_UNWRAP = Object.freeze({ skipNonRendered: true, doNotUnwrap: false });

const isText = (value: unknown): value is Text =>
  typeof value === "string" || typeof value === "number";

// flatten() with a shortcut for everything that isn't an array.
function normalize(value: unknown, doNotUnwrap: boolean): Content | (() => unknown) {
  switch (typeof value) {
    case "string":
      return value === "" ? undefined : value;
    case "number":
      return value;
    case "undefined":
    case "boolean":
      return undefined;
    case "function":
      if (doNotUnwrap && !value.length) return value as () => unknown;
      break;
    default:
      if (value === null) return undefined;
      if (value instanceof View) return value;
  }
  return flatten(value as never, doNotUnwrap ? FLATTEN_KEEP : FLATTEN_UNWRAP) as
    | Content
    | (() => unknown);
}

// Same contract as insert() in @solidjs/universal. Text nodes are created when
// an update is applied instead of when it's computed, so the slot can compare
// new strings with the nodes it already has.
export function insert(
  parent: View,
  accessor: unknown,
  marker?: View | null,
  initial?: Content,
  options?: InsertOptions,
) {
  if (typeof accessor !== "function") {
    const value = normalize(accessor, true);
    if (typeof value !== "function") {
      // Nothing will update this node, so it doesn't need a slot.
      if (value instanceof View && initial === undefined && !options)
        return place(parent, value, marker);
      const slot = new Slot(parent, marker, undefined, options);
      adopt(slot, initial);
      return apply(slot, value);
    }
    accessor = value;
  }
  const slot = new Slot(parent, marker, accessor as () => unknown, options);
  adopt(slot, initial);
  track(slot, options);
  // The compiler passes a marker, or null for the end, if there are siblings.
  // Hold this position if the first update is still to come, as the effects of
  // neighboring slots can run first.
  if (marker !== undefined && !slot.node && !slot.nodes) updateSlot(slot, undefined);
}

function adopt(slot: Slot, initial: Content) {
  if (initial == null) return;
  if (Array.isArray(initial)) setNodes(slot, initial as View[]);
  else slot.node = initial instanceof View ? initial : slot.parent.firstChild;
  if (slot.node) slot.node.slot = slot;
  else if (slot.nodes) for (const view of slot.nodes) view.slot = slot;
}

// Separate from insert() so that these closures retain nothing but the slot.
function track(slot: Slot, options?: InsertOptions) {
  effect<Content | typeof INNER_OWNED>(
    () => compute(slot),
    (value) => {
      if (value !== INNER_OWNED) apply(slot, value);
    },
    options,
  );
}

function compute(slot: Slot) {
  const { read, options } = slot;
  const value = normalize(read!(), true);
  // After the first run, nested effects wait for the queue.
  if (!options?.schedule) slot.options = options ? { ...options, schedule: true } : SCHEDULED;
  if (typeof value !== "function") return value;
  effect<Content>(
    () => normalize(value, false) as Content,
    (content) => apply(slot, content),
    options,
  );
  return INNER_OWNED;
}

function apply(slot: Slot, value: Content) {
  updateSlot(slot, value);
  const onUpdate = slot.options?.onUpdate;
  if (!onUpdate) return;
  const list = slot.marker !== undefined || Array.isArray(value);
  onUpdate(list ? getNodes(slot) : value);
}

const getNodes = (slot: Slot) => slot.nodes ?? (slot.node ? [slot.node] : []);

function setNodes(slot: Slot, views: View[]) {
  const many = views.length > 1;
  slot.node = many ? undefined : views[0];
  slot.nodes = many ? views : undefined;
}

const owns = (slot: Slot, view: View) => view.slot === slot && view.parent === slot.parent;

const createSlotText = (text: Text) => new View("#text", TEXT | SLOT_TEXT, "" + text);

let lastMark = 0;

// Solid doesn't compare the values of an effect. A node must be placed again
// even if it's the same one, as another slot can have taken it.
function updateSlot(slot: Slot, value: Content) {
  if (Array.isArray(value) && value.length > 1) return updateList(slot, value);
  const item = Array.isArray(value) ? value[0] : value;
  const { parent, marker } = slot;
  let current = slot.node;
  if (current && !owns(slot, current)) current = undefined;
  let next: View | undefined;
  if (isText(item)) {
    if (current && current.flags & SLOT_TEXT) return replaceText(current, "" + item);
    next = createSlotText(item);
  } else if (item != null) {
    if (item === current) return;
    next = item;
  } else if (marker !== undefined) {
    if (current && current.flags & VIRTUAL) return;
    next = createSentinel();
  }

  if (marker === undefined && (!next || isText(value))) {
    // A slot without siblings owns everything in its parent.
    while (parent.firstChild) remove(parent, parent.firstChild);
    slot.node = slot.nodes = current = undefined;
    if (!next) return;
  }
  if (slot.nodes) reconcile(slot, slot.nodes, [next!]);
  else {
    // Neighboring slots can share a marker, so prefer the current position.
    const anchor = current ? current.nextSibling : marker;
    if (current) remove(parent, current);
    place(parent, next!, anchor);
    next!.slot = slot;
  }
  slot.node = next;
  slot.nodes = undefined;
}

// Takes two or more items.
function updateList(slot: Slot, items: Item[]) {
  if (slot.nodes && updateTexts(slot, slot.nodes, items)) return;

  // flatten() always returns a new array, so the slot can keep it.
  let next = items as View[];
  let repeated = false;
  const mark = ++lastMark;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (isText(item)) {
      if (next === items) next = items.slice() as View[];
      next[i] = createSlotText(item);
    } else if (item.mark === mark) repeated = true;
    else item.mark = mark;
  }
  if (repeated) next = keepLast(next);
  reconcile(slot, getNodes(slot), next);
  setNodes(slot, next);
}

// A node can only be in one place. Like repeated DOM inserts, the last wins.
function keepLast(views: View[]) {
  const mark = ++lastMark;
  const kept: View[] = [];
  for (let i = views.length - 1; i >= 0; i--) {
    if (views[i].mark === mark) continue;
    views[i].mark = mark;
    kept.push(views[i]);
  }
  return kept.reverse();
}

// Update strings in place if every other item stays where it was.
function updateTexts(slot: Slot, nodes: View[], items: Item[]) {
  if (nodes.length !== items.length) return false;
  let hasText = false;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const view = nodes[i];
    if (!owns(slot, view)) return false;
    if (isText(item)) {
      if (!(view.flags & SLOT_TEXT)) return false;
      hasText = true;
    } else if (item !== view) return false;
  }
  if (!hasText) return true;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (isText(item)) replaceText(nodes[i], "" + item);
  }
  return true;
}

// Replace the nodes of a slot, a, with b. Removing a node destroys its native
// subtree, so a node in both lists is left alone or moved, never removed.
function reconcile(slot: Slot, a: View[], b: View[]) {
  const { parent } = slot;
  let start = 0;
  let aEnd = a.length;
  let bEnd = b.length;
  while (start < aEnd && start < bEnd && a[start] === b[start] && owns(slot, a[start])) start++;
  while (aEnd > start && bEnd > start && a[aEnd - 1] === b[bEnd - 1] && owns(slot, a[aEnd - 1])) {
    aEnd--;
    bEnd--;
  }
  if (start === aEnd && start === bEnd) return;

  // Neighboring slots can share a marker, so find the end of this one from
  // the last node it still owns.
  let anchor = slot.marker;
  if (bEnd < b.length) anchor = b[bEnd];
  else {
    for (let i = a.length - 1; i >= 0; i--) {
      if (!owns(slot, a[i])) continue;
      anchor = a[i].nextSibling;
      break;
    }
  }
  const put = (view: View) => {
    place(parent, view, anchor);
    view.slot = slot;
  };

  if (start === aEnd) {
    for (let i = start; i < bEnd; i++) {
      // This can be a node taken from the slot that follows.
      if (b[i] === anchor) anchor = anchor.nextSibling;
      put(b[i]);
    }
    return;
  }
  if (start === bEnd) {
    for (let i = start; i < aEnd; i++) if (owns(slot, a[i])) remove(parent, a[i]);
    return;
  }

  // A range of marks gives the position of each node in b.
  const base = lastMark + 1;
  for (let i = start; i < bEnd; i++) b[i].mark = ++lastMark;
  // Old index of each node in b, or -1 if it has to be inserted.
  const previous = new Array<number>(bEnd - start).fill(-1);
  let last = -1;
  let survivors = 0;
  let moved = false;
  for (let i = start; i < aEnd; i++) {
    if (!owns(slot, a[i])) continue;
    const position = a[i].mark - base;
    if (position < 0) {
      remove(parent, a[i]);
      continue;
    }
    previous[position] = i;
    survivors++;
    if (position < last) moved = true;
    last = position;
  }
  if (!moved && survivors === previous.length) return;
  const stay = moved ? longestIncreasing(previous) : undefined;
  let kept = stay ? stay.length - 1 : -1;
  for (let i = previous.length - 1; i >= 0; i--) {
    const view = b[start + i];
    if (stay && stay[kept] === i) kept--;
    else if (stay || previous[i] < 0) put(view);
    anchor = view;
  }
}

// Positions of a longest increasing subsequence, ignoring negative values.
function longestIncreasing(values: number[]) {
  const tails: number[] = []; // position of the smallest tail for each length
  const before = new Array<number>(values.length);
  for (let i = 0; i < values.length; i++) {
    if (values[i] < 0) continue;
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (values[tails[middle]] < values[i]) low = middle + 1;
      else high = middle;
    }
    before[i] = low ? tails[low - 1] : -1;
    tails[low] = i;
  }
  for (let i = tails.length - 1, at = tails[i]; i >= 0; i--, at = before[at]) tails[i] = at;
  return tails;
}

// One looks for the first registry marker in document order when applying
// imported PCSS sheets. Its standard wrapper creates this with React.
export function NativeStyles() {
  return createElement("style", { peachStylesheet: { key: "\0", source: "" } });
}

type MutationHooks = { dispose(): void; flush(): void };

export function mount(createTarget: (hooks: MutationHooks) => MutationRoot, app: () => View) {
  const surface = new View("#root");
  let dispose: (() => void) | undefined;
  let closed = false;
  // One requests synchronous work inside controlled input handlers, before
  // restoring their values. Native container callbacks can bypass dispatch.
  function flushChanges() {
    if (closed) return;
    try {
      flush();
    } finally {
      session.finish();
    }
  }
  const target = createTarget({
    flush: flushChanges,
    dispose() {
      try {
        dispose?.();
      } finally {
        while (surface.firstChild) remove(surface, surface.firstChild);
      }
    },
  });
  const session = new Session(target);
  // Peek: a click's updates are committed before its default action. If they removed the clicked
  // button, One still asks whether it is disabled, and throws as the node is gone. Say that it is
  // (every state is set): in a browser too, nothing more comes of clicking a removed button.
  const core = (target.container as any).core;
  const readState = core.cssReadState;
  if (readState)
    core.cssReadState = (node: unknown) => {
      try {
        return readState.call(core, node);
      } catch (error) {
        if ((error as { status?: number }).status === 2) return -1;
        throw error;
      }
    };

  function close() {
    if (closed) return;
    closed = true;
    try {
      target.root.unmount();
    } finally {
      session.finish();
      surface.session = undefined;
      surface.instance = undefined;
      surface.childContext = undefined;
    }
  }

  try {
    // Validate the first native tree after Solid has returned its disposer.
    // Throwing a host error inside a Solid render effect halts its scheduler.
    dispose = renderer.render(app, surface);
    surface.childContext = target.host.getRootHostContext(target.container);
    surface.instance = null;
    surface.session = session;
    session.dispatching = true;
    for (let child = surface.firstChild; child; child = child.nextSibling)
      insertLive(surface, child);
    session.dispatching = false;
    session.finish();
  } catch (error) {
    session.dispatching = false;
    close();
    throw error;
  }
  return {
    root: target.root,
    dispatch(
      events: readonly unknown[],
      work?: readonly [boolean, boolean],
      stage?: "events" | "finish",
    ) {
      if (closed) return;
      session.dispatching = true;
      try {
        target.root.dispatch(events, work, stage);
      } finally {
        try {
          if (!closed) flush();
        } finally {
          // Focus handlers can write during finish(). Those need a microtask.
          session.dispatching = false;
          session.finish();
        }
      }
    },
    close,
  };
}
