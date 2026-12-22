import { createMutationRoot } from "@one/runtime/web/react-client";
import { PointerPhase } from "@one/runtime/web/coreContract";
import { mount, views } from "solid-one/renderer";
import { makeCore } from "../fork/src/standalone";
import Peek from "../src/Peek.js";

const { core, device } = await makeCore({ width: 393, height: 873 });
device.safeTop = 40;
device.safeBottom = 20;
globalThis.peachDevice = device;

const saved = new Map();
const calls = [];
let autoConfirm = false;
// Android's side of an update: the test sets the answers.
const updates = { check: false, install: false, allow: false, info: { version: "0.4.0", build: 4, offerNotice: true } };
const answer = (id, result, error) => sendNative("update", { id, result, error });
globalThis.peekTestCall = (op, args) => {
  calls.push([op, args]);
  if (op === "update" && args.method in updates) {
    const value = updates[args.method];
    queueMicrotask(() => (value instanceof Error ? answer(args.id, undefined, value.message) : answer(args.id, value)));
  }
  if (op === "confirm") {
    queueMicrotask(() => {
      globalThis.peachAndroidNativeSourceReply(-1, JSON.stringify({ kind: "confirmResult", data: { id: args.id, ok: autoConfirm } }), null);
    });
  }
};
globalThis.fetch = async (url) => {
  const s = String(url);
  if (s.endsWith("/.well-known/peek")) return Response.json({ id: "machine", name: "Test host", providers: [{ name: "files", frame: true }], protocol: 4 });
  if (s.endsWith("/api/pair")) return Response.json({ id: "machine", name: "Test host", token: "0".repeat(64) });
  if (s.includes("/api/frame/files")) return Response.json({ ticket: "tok123", path: "/p/files/", viewOnly: false, remote: false });
  return Response.json({}, { status: 404 });
};

let back;
const storage = {
  getItem: (k) => saved.get(k) ?? null,
  setItem: (k, v) => saved.set(k, v),
  removeItem: (k) => saved.delete(k),
};
const surface = core.createSurface(device);
const app = mount(
  (hooks) => createMutationRoot(core, surface, hooks),
  () => Peek({ storage, addBackHandler: (f) => { back = f; return () => { back = undefined; }; } }),
);

let now = 0, checks = 0;
const tick = () => { now += 17; core.advance(surface, now); app.dispatch(core.drainEvents()); };
const settle = async (ms = 40) => { for (let i = 0; i < 4; i++) { await Bun.sleep(ms / 4); tick(); } };
const check = (value, message) => { if (!value) throw Error("FAIL: " + message); checks++; if (process.env.VERBOSE) console.log("ok", message); };
const doc = globalThis.document;
const box = (e) => core.nodeBoundingClientRect(e.node);
const all = (s) => [...doc.querySelectorAll(s)];
const text = () => doc.getElementById("devices")?.textContent ?? "";
function tap(e) {
  const b = box(e);
  for (const p of [PointerPhase.down, PointerPhase.up]) {
    core.pointer(surface, p, 1, b.x + b.width / 2, b.y + b.height / 2, now);
    tick();
  }
  tick();
}
function sendNative(kind, data) {
  globalThis.peachAndroidNativeSourceReply(-1, JSON.stringify({ kind, data }), null);
}

await settle();
check(text().includes("peek is a small, fast remote desktop"), "welcome text");
check(all(".cmd-copy svg *").length >= 2, "copy icon shapes");
check(all("button").some((b) => b.textContent.includes("Scan QR code")), "Scan QR code button present");

// Pair via form
const inputs = () => all("input");
const pairBtn = () => all("button").find((b) => b.textContent.trim().startsWith("Pair"));
check(pairBtn().disabled, "Pair starts disabled");
async function type(i, value) {
  const v = views.get(inputs()[i]);
  v.props.onInput?.({ currentTarget: { value }, target: { value } });
  await settle();
}
await type(0, "peek.tail1.ts.net");
await type(1, "ABCD-EFGH-2345");
check(!pairBtn().disabled, "Pair enables after typing");
doc.getElementById("devices").scrollTop = 5000;
await settle();
tap(pairBtn());
await settle(100);
check(saved.has("peek-machines"), "machine saved");
check(calls.some((c) => c[0] === "open"), "native stream opened");

// Receive hello + first frame + clipboard
sendNative("hello", { monitors: [{ w: 1920, h: 1080 }], mon: 0, viewOnly: false, clipboard: true });
sendNative("frame", { w: 960, h: 540, bytes: 12000, tiles: 1, decodeMs: 4, captureMs: 6 });
sendNative("clip", { text: "from-host" });
await settle(100);
check(all("#cursor svg path").length >= 1, "cursor SVG arrow parsed into DOM");
check(calls.some((c) => c[0] === "copy" && c[1].text === "from-host"), "host clipboard forwarded to Android");
check(calls.some((c) => c[0] === "rect" && c[1].clipBottom > c[1].insetTop), "Pixels clipBottom sent");

// Keyboard Send text
const kbdField = doc.getElementById("kbd-text");
check(!!kbdField, "keyboard dock text field present");
kbdField.value = "PeekTest";
const enterBtn = all(".kbd-btn").at(-1);
tap(enterBtn);
await settle(60);
check(calls.some((c) => c[0] === "send" && c[1].t === "type" && c[1].s === "PeekTest"), "Send text emitted {t:'type'}");

// Toolbar opens on tap
tap(doc.getElementById("bar"));
await settle(60);
check(doc.getElementById("bar").className.includes("open"), "Toolbar opens on tap");

// Back returns to saved machine card
check(!!back, "Back handler registered on screen");
back();
await settle(100);
check(text().includes("Test host"), "saved machine card shown");
check(!back, "Back handler released on home");

// Forget confirm dialog: cancel keeps machine, ok removes machine
const forgetBtn = all(".dforget")[0];
autoConfirm = false;
tap(forgetBtn);
await settle(60);
check(calls.some((c) => c[0] === "confirm"), "native confirm requested");
check(text().includes("Test host"), "cancel keeps saved machine");

autoConfirm = true;
tap(forgetBtn);
await settle(60);
check(!text().includes("Test host"), "confirm removes saved machine");

// Deep link /pair auto-pairs
sendNative("route", { pathname: "/pair", search: "?host=peek.tail1.ts.net", hash: "#code=ABCD-EFGH-2345" });
await settle(120);
check(saved.has("peek-machines") && JSON.parse(saved.get("peek-machines")).length === 1, "deep link paired machine");

// Plugin page iframe opens native overlay and receives theme
sendNative("route", { pathname: "/screen/peek/files", search: "", hash: "" });
await settle(120);
check(calls.some((c) => c[0] === "frameOpen" && c[1].url.includes("/p/files/#ticket=tok123")), "plugin iframe opened native overlay");
const openedFrame = calls.find((c) => c[0] === "frameOpen")[1];
check(openedFrame.width > 300 && openedFrame.height > 500, "plugin iframe sized to full page: " + openedFrame.width + "x" + openedFrame.height);
sendNative("frameLoad", { id: openedFrame.id });
await settle(60);
check(calls.some((c) => c[0] === "framePost" && c[1].message?.t === "theme" && c[1].message?.vars?.["--page"] === "#0d0d0d"), "theme posted to plugin frame");

// App updates
const asked = (method) => calls.filter((c) => c[0] === "update" && c[1].method === method);
const button = (label) => all("button").find((b) => b.textContent.trim() === label);
const page = () => doc.getElementById("app-updates")?.textContent ?? "";
const banner = () => doc.getElementById("update-banner")?.textContent ?? "";
check(!asked("check").length, "no update check while a machine is open");
sendNative("route", { pathname: "/", search: "?updates", hash: "" });
await settle(60);
check(page().includes("Peek is up to date") && page().includes("Peek 0.4.0, build 4"), "shortcut opens Updates and checks: " + page());
updates.check = Error("No release has been published yet.");
tap(button("Check for updates"));
await settle(60);
check(page().includes("No release has been published yet.") && button("Try again"), "a failed check says why");
updates.check = { version: "0.5.0", build: 5, size: 5_200_000, ready: false };
tap(button("Try again"));
await settle(60);
check(page().includes("Peek 0.5.0 is available") && page().includes("5.2 MB"), "update offered with its size: " + page());
back();
await settle(60);
check(!page() && banner().includes("Peek 0.5.0 is available"), "Back closes Updates, banner stays");
const bar = box(doc.getElementById("update-banner")), list = box(doc.getElementById("devices"));
check(Math.abs(list.y + list.height - bar.y) < 1 && bar.height > 40, "banner sits below the list");
tap(doc.getElementById("update-banner"));
await settle(60);
tap(button("Download update"));
await settle(60);
sendNative("updateProgress", { percent: 41 });
await settle(60);
check(page().includes("41%"), "download progress");
const track = box(all(".au-track")[0]), fill = box(all(".au-bar")[0]);
check(Math.abs(fill.width / track.width - .41) < .02, "progress bar width");
tap(button("Cancel"));
await settle(60);
check(asked("cancel").length === 1, "cancel sent");
answer(asked("download")[0][1].id, undefined, "Cancelled.");
await settle(60);
check(button("Download update") && !page().includes("Cancelled."), "a cancelled download can start again");
tap(button("Download update"));
await settle(60);
answer(asked("download")[1][1].id, true);
await settle(60);
check(page().includes("ready to install") && button("Notify me when it is installed"), "ready to install");
tap(button("Install update"));
await settle(60);
check(asked("allow").length === 1 && page().includes("Allow Peek to install updates"), "asks for permission");
sendNative("visible", false);
sendNative("visible", true);
await settle(60);
check(asked("allow").length === 1 && page().includes("then try again"), "refusal does not loop");
updates.install = true;
tap(button("Install update"));
await settle(60);
check(page().includes("Installing…"), "installing");
sendNative("updateInstall", { status: "asked" });
await settle(60);
check(page().includes("Android is asking you"), "Android's own question");
sendNative("updateInstall", { status: "stopped" });
await settle(60);
check(button("Install update") && !all("#app-updates .err").length, "declining is not an error");
tap(button("Install update"));
await settle(60);
sendNative("updateInstall", { status: "stopped", error: "There is not enough room to install the update." });
await settle(60);
check(page().includes("not enough room"), "a failed install says why");
sendNative("route", { pathname: "/screen/peek", search: "", hash: "" });
await settle(60);
check(!page() && !banner(), "nothing about updates over a desktop");

console.log("PASS", checks);
process.exit(0);
