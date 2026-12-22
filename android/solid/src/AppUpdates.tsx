// The app's own updates: a line at the foot of the list of machines while there is one, and a page.
// "Check for updates" among the machines is about peek on those machines.
import { createEffect, Show } from "solid-js";
import {
  askToNotify, cancel, cancelling, check, checkedAt, checking, download, failure, install, installed, percent,
  readInstalled, setUpdatesOpen, update, updatesOpen,
} from "./updates";

const size = (bytes: number) => (bytes < 1e6 ? `${Math.ceil(bytes / 1e3)} KB` : `${(bytes / 1e6).toFixed(1)} MB`);
const at = (status: string) => update()?.status === status;

function headline() {
  const u = update();
  if (cancelling()) return "Cancelling…";
  if (!u) return checking() ? "Checking for updates…" : failure() ? "Could not check for updates"
    : checkedAt() ? "Peek is up to date" : "App updates";
  switch (u.status) {
    case "available": return `Peek ${u.version} is available`;
    case "downloading": return percent() < 100 ? `Downloading Peek ${u.version} · ${percent()}%` : "Checking the download…";
    case "permission": return "Allow Peek to install updates";
    case "installing": return "Installing…";
    default: return `Peek ${u.version} is ready to install`;
  }
}

function detail() {
  const u = update();
  if (!u) return "Peek looks for a new version of this app when you open it. You choose when to download and install it.";
  switch (u.status) {
    case "available": return `${size(u.size)} to download. Your machines stay paired.`;
    case "downloading": return "You can keep using Peek meanwhile.";
    case "permission": return "Turn on “Allow from this source” for Peek, then come back. The update carries on from there.";
    case "installing": return "Peek closes and opens again when it is done.";
    case "installer": return "Android is asking you to approve the update. If you cancelled, you can try again.";
    default: return "Installing takes a few seconds and restarts Peek. If Android keeps it closed, open it again from your home screen.";
  }
}

export function UpdateBanner() {
  return (
    <Show when={update()}>
      <button id="update-banner" onClick={() => setUpdatesOpen(true)}>{headline()}</button>
    </Show>
  );
}

export function AppUpdates() {
  createEffect(() => updatesOpen(), open => { if (open) void readInstalled(); });
  const quiet = () => !update() || at("available");
  return (
    <div id="app-updates">
      <div class="au-head">
        <h2>App updates</h2>
        <button class="tb" onClick={() => setUpdatesOpen(false)}>Done</button>
      </div>
      <section class="panel au-card">
        <div class="au-title" role="status">{headline()}</div>
        <p class="hint">{detail()}</p>
        <Show when={at("downloading")}>
          <div class="au-track" role="progressbar" aria-label="Download" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent()}>
            <div class="au-bar" style={{ width: `${percent()}%` }} />
          </div>
          <button class="btn alt" disabled={cancelling()} onClick={cancel}>Cancel</button>
        </Show>
        <Show when={at("available")}>
          <button class="btn" disabled={checking()} onClick={() => void download()}>Download update</button>
        </Show>
        <Show when={at("ready") || at("installer") || at("permission")}>
          <button class="btn" disabled={checking()} onClick={() => void install()}>Install update</button>
        </Show>
        <Show when={at("ready") && installed()?.offerNotice}>
          <button class="btn alt" onClick={askToNotify}>Notify me when it is installed</button>
        </Show>
        <Show when={failure()}><p class="err" role="alert">{failure()}</p></Show>
        <Show when={quiet()}>
          <button class={update() ? "btn alt" : "btn"} disabled={checking()} onClick={() => void check()}>
            {checking() ? "Checking…" : failure() && !update() ? "Try again" : "Check for updates"}
          </button>
        </Show>
      </section>
      <Show when={installed()}>
        <p class="hint small">{`Peek ${installed()!.version}, build ${installed()!.build}`}</p>
      </Show>
    </div>
  );
}
