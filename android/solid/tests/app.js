import { createMutationRoot } from "@one/runtime/web/react-client";
import { PointerPhase } from "@one/runtime/web/coreContract";
import { mount, views } from "solid-one/renderer";
import { makeCore } from "../fork/src/standalone";
import Peek from "../src/Peek.js";

const { core, device } = await makeCore({ width: 393, height: 873 });
device.safeTop = 40;
device.safeBottom = 20;
globalThis.peachDevice = device;
// As on Android.
globalThis.requestAnimationFrame ??= (f) => setTimeout(() => f(performance.now()), 16);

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
const asked2 = [];
const operations = { save: { label: "Save a note", effect: "write", file: true } };
globalThis.fetch = async (url, init) => {
  const s = String(url);
  if (s.includes("/api/operations/")) {
    const other = s.includes("other.tail1");
    if (new Headers(init.headers).get("origin") !== "https://peek.peculiarnewbie.com") return Response.json({}, { status: 403 });
    if (s.endsWith("/file")) { asked2.push(["file", s, await init.body.text()]); return Response.json({ t: "result", value: "done" }); }
    const m = JSON.parse(init.body);
    asked2.push([m.t, s, m]);
    if (m.t === "describe") return Response.json({ t: "operations", machine: other ? "other" : "machine", viewOnly: false, contract: "notes.v1", installation: other ? "b" : "a", operations });
    if (m.t === "grant") return Response.json({ t: "grant", grant: "g1" });
  }
  if (s.includes("other.tail1")) return Response.json({ id: "other", name: "Other host", token: "1".repeat(64), providers: [], protocol: 4 });
  if (s.endsWith("/.well-known/peek")) return Response.json({ id: "machine", name: "Test host", providers: [{ name: "files", frame: true }], protocol: 4 });
  if (s.endsWith("/api/pair")) return Response.json({ id: "machine", name: "Test host", token: "0".repeat(64) });
  if (s.includes("/api/frame/files")) return Response.json({ ticket: "tok123", path: "/p/files/", viewOnly: false, remote: true });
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

// The desktop's connection. The messages are the host's own: see onJson in client/src/connection.ts.
const opens = () => calls.filter((c) => c[0] === "open").map((c) => c[1]);
const sent = (t) => calls.filter((c) => c[0] === "send" && c[1].t === t).map((c) => c[1]);
const screen = (t, data = {}, n = opens().at(-1).n) => sendNative("screen", { n, t, ...data });
const say = (m) => screen("message", { m, bytes: 50 });
const status = () => doc.getElementById("msg")?.textContent ?? "";
const oneFrame = () => screen("frames", { w: 960, h: 540, list: [[1, 12000, 1, 6000, 70, 2, 0, 1, 4000]] });
const hello = () => say({ t: "hello", monitors: [{ w: 1920, h: 1080 }], mon: 0, viewOnly: false, clipboard: true });
check(opens()[0].vis === true && opens()[0].copy === true && opens()[0].pal === true && opens()[0].strip === true && opens()[0].cache === true && opens()[0].vid === 2, "asks for all decoders Frame.java reads");
screen("open");
hello();
oneFrame();
say({ t: "clip", s: "from-host" });
say({ t: "cur", c: "none" });
await settle(100);
check(sent("vis").at(-1)?.v === true, "watching, once connected");
check(doc.getElementById("cursor").style.visibility === "hidden", "the host's pointer is hidden");
say({ t: "cur", c: "default" });
await settle(60);
check(doc.getElementById("cursor").style.visibility !== "hidden", "and shown");

// Android tells of several events at once, and one that fails keeps none of the others
globalThis.peachAndroidNativeSourceReply(-1, JSON.stringify([
  { kind: "screen", data: { n: opens().at(-1).n, t: "message", m: { t: "hello" }, bytes: 1 } },
  { kind: "screen", data: { n: opens().at(-1).n, t: "message", m: { t: "clip", s: "second" }, bytes: 1 } }]), null);
await settle(60);
check(calls.some((c) => c[0] === "copy" && c[1].text === "second"), "events together");

// Images on either clipboard
check(sent("clipimg").at(-1)?.on === true, "asks for images copied there");
say({ t: "clipimg", id: "ab".repeat(16) });
await settle(60);
check(calls.some((c) => c[0] === "copyImage" && c[1].base === "https://peek.tail1.ts.net" && c[1].id === "ab".repeat(16)), "Android fetches it");
sendNative("image", true);
await settle(60);
check(!calls.some((c) => c[0] === "sendImage"), "an image pasted elsewhere stays here");
doc.getElementById("kbd-text").focus();
await settle(60);
sendNative("image", true);
await settle(60);
check(calls.some((c) => c[0] === "sendImage") && sent("k").slice(-4).map((k) => k.c + k.d).join() === "ControlLeft1,KeyV1,KeyV0,ControlLeft0", "one pasted into Send text is pasted there");
doc.activeElement?.blur?.();
await settle(60);

// Lost connections come back by themselves
screen("closed", { code: 0, why: "" });
await settle(60);
check(status().includes("Reconnecting"), "says that it reconnects: " + status());
await settle(300);
check(opens().length === 2 && opens()[1].n !== opens()[0].n, "reconnected");
screen("closed", { code: 4403, why: "" }, opens()[0].n); // Of the connection before: ignored.
screen("open");
hello();
oneFrame();
await settle(60);
check(!status(), "nothing left to say once connected: " + status());
screen("bad", { why: "test" });
await settle(60);
check(opens().length === 3 && opens()[2].copy === true, "a frame that can't be read starts over at once");
screen("open");
screen("bad", { why: "test" });
await settle(400);
check(opens().length === 4 && opens()[3].copy === false, "and again, without copies");
screen("open");
hello();
oneFrame();
sendNative("visible", false);
await settle(60);
check(sent("vis").at(-1).v === false, "the host stops sending in the background");
screen("closed", { code: 0, why: "" });
await settle(400);
check(opens().length === 4, "no reconnecting in the background");
sendNative("visible", true);
await settle(60);
check(opens().length === 5 && opens()[4].vis === true, "reconnects on return");
screen("closed", { code: 0, why: "certificate" });
await settle(60);
check(status().includes("certificate"), "a bad certificate is named: " + status());
await settle(500);
check(opens().length === 6, "and tried again");
screen("closed", { code: 0, why: "address" });
await settle(400);
check(opens().length === 6 && status().includes("cannot connect to"), "an address Android refuses says so: " + status());
back();
await settle(100);
tap(all(".dopen")[0]);
await settle(100);
check(opens().length === 7, "opens after a refused address");
screen("closed", { code: 4403, why: "" });
await settle(400);
check(opens().length === 7 && status().includes("no longer paired"), "a revoked pairing is not retried: " + status());
back();
await settle(100);
tap(all(".dopen")[0]);
await settle(100);
check(opens().length === 8, "opens again from the list");
screen("open");
hello();
oneFrame();
await settle(100);
check(all("#cursor svg path").length >= 1, "cursor SVG arrow parsed into DOM");
check(calls.some((c) => c[0] === "copy" && c[1].text === "from-host"), "host clipboard forwarded to Android");
check(calls.some((c) => c[0] === "rect" && c[1].clipBottom > c[1].insetTop), "Pixels clipBottom sent");

// Two fingers apart on the desktop: full resolution, and the part in view first
say({ t: "hello", monitors: [{ w: 1920, h: 1080 }], mon: 0, viewOnly: false, clipboard: true, viewport: 2 });
const stage = box(doc.getElementById("stage"));
const midX = stage.x + stage.width / 2, midY = stage.y + stage.height / 2;
// The test's core knows one finger only, so these go to the stage's own listeners.
const finger = (type, pointerId, clientX) => {
  const e = { type, pointerId, pointerType: "touch", isPrimary: pointerId === 1, clientX, clientY: midY, preventDefault() {} };
  for (const [t, listener] of views.get(doc.getElementById("stage")).listeners) if (t === type) listener(e);
};
finger("pointerdown", 1, midX - 20);
finger("pointerdown", 2, midX + 20);
for (let d = 30; d <= 120; d += 10) {
  finger("pointermove", 1, midX - d);
  finger("pointermove", 2, midX + d);
}
finger("pointerup", 1, midX - 120);
finger("pointerup", 2, midX + 120);
await settle(400);
check(sent("cfg").at(-1)?.scale === 1, "zoomed in asks for full resolution");
screen("frames", { w: 1920, h: 1080, list: [[2, 12000, 1, 6000, 70, 2, 0, 1, 4000]] });
await settle(100);
const hint = sent("viewport").at(-1);
check(hint?.w === 1920 && hint.r?.length === 4 && hint.r[0] > 0 && hint.r[2] < 16, "tells which part is in view: " + JSON.stringify(hint));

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

// Stats: opens with its contents, and pinned it keeps going with the rest of the page
const id = (name) => doc.getElementById(name);
const openBar = async () => { if (!id("bar").className.includes("open")) { tap(id("bar")); await settle(60); } };
await openBar();
tap(id("b-stats"));
await settle(100);
for (let i = 0; i < 12; i++) {
  screen("frames", { w: 1920, h: 1080, list: [[10 + i, 90_000, 3, 6000, 70, 8, 0, 1, 4000]] });
  await settle(100);
}
check(box(id("stats")).height > 200, "Stats shows its contents: " + box(id("stats")).height);
check(all("#stats details").every((d) => !d.open && box(d).height < 60), "Details start closed");
tap(id("b-stats-pin"));
await settle(1200);
check(id("b-stats-pin").getAttribute("aria-pressed") === "true", "Stats pinned");
check(all("#chart-wrap div").length > 3, "the chart is drawn");
const panel = box(id("stats")), head = box(id("stats-head"));
const grab = { x: head.x + 60, y: head.y + 10 };
core.pointer(surface, PointerPhase.down, 1, grab.x, grab.y, now); tick();
core.pointer(surface, PointerPhase.move, 1, grab.x + 3, grab.y + 12, now); tick();
core.pointer(surface, PointerPhase.up, 1, grab.x + 3, grab.y + 12, now); tick();
await settle(60);
check(Math.abs(box(id("stats")).y - panel.y - 12) <= 1, `Stats moves with the finger: ${panel.y} to ${box(id("stats")).y}`);
id("stats-body").scrollTop = 5000;
await settle(60);
tap(all("#stats button").find((b) => b.textContent.trim() === "Download"));
await settle(150);
const saved1 = calls.find((c) => c[0] === "save")?.[1];
check(saved1?.name.startsWith("peek-stats-") && saved1.data.length > 100, "Stats' Download is handed to Android: " + saved1?.name);
tap(id("b-close"));
await settle(60);
await openBar();
tap(id("b-full"));
await settle(60);
check(calls.some((c) => c[0] === "fullscreen" && c[1].on === true), "full screen asks Android");
back();
await settle(60);
check(calls.at(-1)[0] !== "exit" && calls.some((c) => c[0] === "fullscreen" && c[1].on === false) && id("stage"), "Back leaves full screen first");
await openBar();
tap(id("b-settings"));
await settle(150);
check(all("#settings, .spage, #psettings").length > 0 || all("select").length > 0, "Settings still opens after Stats");
const preset = () => all("select").find((e) => e.getAttribute("aria-label") === "Preset");
check(preset().value === "Balanced", "a preset is named");
tap(all("button").find((b) => b.textContent.trim() === "Fastest"));
await settle(100);
// (Its label follows on Android only: this core has no native select.)
check(sent("cfg").at(-1).q === "lowest" && views.get(preset()).props.value === "", "a setting changed: the preset is Custom");
check(JSON.parse(saved.get("peek-settings")).machines.machine?.quality === "lowest", "one change is saved, for this machine: " + saved.get("peek-settings"));
back();
await settle(60);
// Back goes to the page before, as in a browser
sendNative("route", { pathname: "/screen/peek/files", search: "", hash: "" });
await settle(120);
back();
await settle(120);
check(!!id("stage") && !text().includes("Test host"), "Back from an app returns to the desktop");

// Back returns to saved machine card
check(!!back, "Back handler registered on screen");
back();
await settle(100);
check(text().includes("Test host"), "saved machine card shown");
check(!back, "Back handler released on home");

// A machine's own settings are asked for as soon as it opens
tap(all(".dopen")[0]);
await settle(100);
check(opens().at(-1).q === "lowest", "opens with its own quality: " + opens().at(-1).q);

// A quick tap on the PC keyboard lets the key go again
screen("open");
hello();
oneFrame();
await settle(60);
const a = all("#kbd .key").find((e) => e.textContent.trim() === "a"), from = calls.length;
const keyProps = views.get(a).props;
for (const [type, listener] of [["pointerdown", keyProps.onPointerDown], ["pointerup", keyProps.onPointerUp]])
  listener({ type, button: 0, pointerId: 1, currentTarget: {}, preventDefault() {} });
await settle(60);
const keys = calls.slice(from).filter((c) => c[0] === "send" && c[1].t === "k").map((c) => c[1]);
check(keys.length === 2 && keys[0].d === 1 && keys[1].d === 0, "a quick tap presses and lets go: " + JSON.stringify(keys));
back();
await settle(100);

// A plugin's page asks for something on another machine, and hands over a file for it
sendNative("route", { pathname: "/pair", search: "?host=other.tail1.ts.net", hash: "#code=ABCD-EFGH-2345" });
await settle(200);
sendNative("route", { pathname: "/screen/machine/files", search: "", hash: "" });
await settle(200);
const frame = calls.filter((c) => c[0] === "frameOpen").at(-1)[1];
const fromPage = (data) => sendNative("frameMessage", { id: frame.id, origin: "https://peek.tail1.ts.net", touched: true, data });
const toPage = () => calls.filter((c) => c[0] === "framePost").map((c) => c[1].message);
fromPage({ t: "peek-hello" });
await settle(60);
check(toPage().some((m) => m.t === "peek-capabilities" && m.features.includes("machine-files")), "pages may ask for other machines");
fromPage({ t: "peek-pick-machine", ref: "remote:1", operation: "save" });
await settle(200);
const picker = () => all(".machine-picker")[0];
check(picker()?.textContent.includes("Choose a machine") && picker().textContent.includes("Other host"), "the picker opens: " + picker()?.textContent);
check(calls.filter((c) => c[0] === "frameRect").at(-1)[1].aside === true, "the page goes aside meanwhile");
check(box(picker()).height > 700, "over all of the page: " + box(picker()).height);
back();
await settle(60);
check(!picker() && toPage().at(-1).error === "Request cancelled.", "Back cancels it");
check(calls.filter((c) => c[0] === "frameRect").at(-1)[1].aside === false && doc.querySelector(".pk-iframe"), "and the page is back");
fromPage({ t: "peek-pick-machine", ref: "remote:2", operation: "save" });
await settle(200);
tap(all(".op-choice")[0]);
await settle(60);
const handle = toPage().at(-1).value;
check(/^[0-9a-f]{32}$/.test(handle) && !picker(), "a machine is chosen: " + JSON.stringify(toPage().at(-1)));
await Bun.write("/tmp/peek-test-page-file", "from the phone");
fromPage({ t: "peek-invoke-machine", ref: "remote:3", handle, args: null, file: { name: "a.txt", path: "/tmp/peek-test-page-file", size: 14 } });
await settle(200);
check(picker()?.textContent.includes("Allow this change?") && picker().textContent.includes("a.txt"), "asks before it changes something: " + picker()?.textContent);
tap(all(".operation-approve")[0]);
await settle(200);
check(asked2.at(-1)[0] === "grant", "waits for the rest of the file: " + JSON.stringify(asked2.at(-1)));
sendNative("frameFile", { id: frame.id, path: "/tmp/peek-test-page-file", whole: true });
await settle(120);
check(toPage().at(-1).value === "done", "the answer reaches the page: " + JSON.stringify(toPage().at(-1)));
check(asked2.at(-1)[0] === "file" && asked2.at(-1)[1].includes("other.tail1") && asked2.at(-1)[2] === "from the phone", "with the file: " + JSON.stringify(asked2.at(-1)));
await Bun.file("/tmp/peek-test-page-file").delete();
while (back) { back(); await settle(120); }
autoConfirm = true;
tap(all(".dcard").find((e) => e.textContent.includes("Other host")).querySelector(".dforget"));
await settle(120);
check(!text().includes("Other host"), "and it is forgotten");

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
const openedFrame = calls.filter((c) => c[0] === "frameOpen").at(-1)[1];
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

// Android made another Activity: its side of everything is gone, and the page starts it again
screen("open");
hello();
oneFrame();
await settle(60);
const before = { opens: opens().length };
sendNative("recreated");
await settle(120);
check(opens().length === before.opens + 1, "connects again in a new Activity");
sendNative("route", { pathname: "/screen/peek/files", search: "", hash: "" });
await settle(120);
before.frames = calls.filter((c) => c[0] === "frameOpen").length;
sendNative("recreated");
await settle(120);
check(calls.filter((c) => c[0] === "frameOpen").length === before.frames + 1, "opens plugin pages again");
sendNative("route", { pathname: "/", search: "?updates", hash: "" });
await settle(60);
check(!page().includes("Installing…"), "updates start over: " + page());

console.log("PASS", checks);
process.exit(0);
