// When to look for an app update, and what has become of it. Android's side (Updates.java)
// decides which file that is and checks it. It never tells this side an address.
import { createSignal, flush } from "solid-js";

declare const peekHost: any;

export type Status = "available" | "downloading" | "ready" | "permission" | "installing" | "installer";
export type Update = { version: string; build: number; size: number; status: Status };
export type Installed = { version: string; build: number; offerNotice: boolean };

const AGAIN = 5 * 60_000, RETRY = 30_000;

export const [update, setUpdate] = createSignal<Update | null>(null, { ownedWrite: true });
export const [installed, setInstalled] = createSignal<Installed | null>(null, { ownedWrite: true });
export const [checking, setChecking] = createSignal(false, { ownedWrite: true });
export const [cancelling, setCancelling] = createSignal(false, { ownedWrite: true });
export const [percent, setPercent] = createSignal(0, { ownedWrite: true });
export const [checkedAt, setCheckedAt] = createSignal<number | null>(null, { ownedWrite: true });
export const [failure, setFailure] = createSignal("", { ownedWrite: true });
export const [updatesOpen, setUpdatesOpen] = createSignal(false, { ownedWrite: true });

let seq = 0;
const waiting = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
let attempted = 0, failed = false;
// Signals are written in batches: what the next step must know is kept here as well.
let now: Update | null = null, looking = false;

function native<T>(method: string): Promise<T> {
  return new Promise((resolve, reject) => {
    waiting.set(++seq, { resolve, reject });
    peekHost.call("update", { id: seq, method });
  });
}

function become(next: Update | null, error = "") {
  now = next;
  setUpdate(next);
  setFailure(error);
  flush();
}
const step = (status: Status, error = "") => { if (now) become({ ...now, status }, error); };
const text = (error: unknown) => (error instanceof Error ? error.message : String(error));

export async function readInstalled() {
  try { setInstalled(await native<Installed>("info")); flush(); } catch { /* the version line stays away */ }
}

export async function check() {
  if (looking || (now && now.status !== "available" && now.status !== "ready")) return;
  looking = true;
  attempted = Date.now();
  setChecking(true);
  setFailure("");
  flush();
  try {
    const found = await native<false | { version: string; build: number; size: number; ready: boolean }>("check");
    failed = false;
    setCheckedAt(Date.now());
    become(found ? { version: found.version, build: found.build, size: found.size, status: found.ready ? "ready" : "available" } : null);
  } catch (error) {
    failed = true;
    setFailure(text(error));
  } finally {
    looking = false;
    setChecking(false);
    flush();
  }
}

export async function download() {
  if (looking || now?.status !== "available") return;
  setPercent(0);
  step("downloading");
  try {
    await native("download");
    step("ready");
  } catch (error) {
    step("available", cancelling() ? "" : text(error));
  } finally {
    setCancelling(false);
    flush();
  }
}

export function cancel() {
  if (now?.status !== "downloading" || cancelling()) return;
  setCancelling(true);
  void native("cancel").catch(() => {});
}

export async function install() {
  if (now?.status !== "ready" && now?.status !== "permission" && now?.status !== "installer") return;
  const returning = now.status === "permission";
  step("installing");
  try {
    if (await native<boolean>("install")) return; // The installer says the rest.
    // Back from Android's settings without it: do not send anyone there in circles.
    if (returning) return step("ready", "Allow Peek to install updates in Android’s settings, then try again.");
    step("permission");
    if (await native<boolean>("allow")) void install();
  } catch (error) {
    // A file that no longer checks out has to be downloaded again.
    step("available", text(error));
  }
}

export const askToNotify = () => { void native("notify").catch(() => {}); };

/** Peek is back in front: from Android's settings, or from its installer. */
export function returned() {
  if (now?.status === "permission") void install();
  else if (now?.status === "installer") step("ready");
}

/** The list of machines is in view. */
export function lookAgain() {
  if (Date.now() - attempted >= (failed ? RETRY : AGAIN)) void check();
}

/** Android forgot what it was doing, and what it had found: ask again. */
export function startOver() {
  for (const call of waiting.values()) call.reject(Error("Interrupted. Try again."));
  waiting.clear();
  attempted = 0;
  become(null);
}

/** Whether this event was about updates. */
export function updateEvent(kind: string, data: any): boolean {
  if (kind === "update") {
    const call = waiting.get(data.id);
    waiting.delete(data.id);
    if (data.error !== undefined) call?.reject(Error(data.error));
    else call?.resolve(data.result);
  } else if (kind === "updateProgress") {
    if (now?.status === "downloading") setPercent(data.percent);
  } else if (kind === "updateInstall") {
    if (now?.status === "installing" || now?.status === "installer") {
      step(data.status === "asked" ? "installer" : "ready", data.error ?? "");
    }
  } else if (kind === "updateNotice") {
    const was = installed();
    if (was) setInstalled({ ...was, offerNotice: data.offer });
  } else return false;
  return true;
}
