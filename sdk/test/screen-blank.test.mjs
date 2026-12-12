import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { frame, decode } from './frames.mjs';

// PATH contains just these two executables. Never touch the actual display.
async function fakeDisplay(root) {
  const bin = join(root, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'brightnessctl'), `#!/bin/sh
set -eu
echo "brightnessctl $*" >> "$commands"
case "$3" in
  get) /bin/cat "$brightness" ;;
  max) echo 100 ;;
  set) echo "$4" > "$brightness" ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  await writeFile(join(bin, 'niri'), `#!/bin/sh
set -eu
echo "niri $*" >> "$commands"
if [ "$*" = "msg -j outputs" ]; then
  echo '{"eDP-1":{"current_mode":{"width":1}}}'
fi
`, { mode: 0o755 });
  return bin;
}

// Consume the next response in order, including unsolicited Stats updates.
// The child timeout also bounds a missing response or a timer left alive on EOF.
async function* replies(stream) {
  let pending = Buffer.alloc(0);
  for await (const chunk of stream) {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 13) {
      const size = 13 + pending.readUInt32LE();
      if (pending.length < size) break;
      const [message] = decode(pending.subarray(0, size));
      pending = pending.subarray(size);
      if (message[0] !== 6) yield message;
    }
  }
  assert.equal(pending.length, 0);
}

async function session(env, test, { viewOnly = false, idle = 0.25, dpms = true, device = '' } = {}) {
  const child = spawn(process.execPath, ['index.mjs'], {
    cwd: env.plugin, timeout: 10000, stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...env, PEEK_SETTINGS: JSON.stringify({ dpms, device, idle_seconds: idle }),
      PEEK_VIEW_ONLY: viewOnly ? '1' : '0' },
  });
  const closed = once(child, 'close');
  const messages = replies(child.stdout);
  const send = (id, message) => child.stdin.write(frame(3, id, message));
  async function next(id, type = 'view') {
    const { value } = await messages.next();
    assert.ok(value, 'missing ' + type);
    assert.equal(value[1], String(id));
    assert.equal(value[2].t, type);
    return value[2];
  }
  const item = async id => (await next(id)).view.items[0];
  async function open(id, place) {
    child.stdin.write(frame(1, id, {}));
    send(id, { t: 'view', place });
    return item(id);
  }
  const screen = screen => send(0, { t: 'event', screen });
  const press = (id, button) => send(id, { t: 'do', do: button.do });
  try {
    assert.deepEqual((await messages.next()).value, [7, '0', { places: ['card', 'page', 'toolbar'], events: ['screen'] }]);
    await test({ screen, open, item, press, next });
    child.stdin.end();
    for await (const message of messages) assert.fail('unexpected reply ' + JSON.stringify(message));
    assert.equal((await closed)[0], 0);
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill();
    await closed;
  }
}

test('Screen Blank survives restart and updates Stats on screen events and idle timeout', {
  skip: process.platform === 'win32',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'peek-screen-blank-'));
  try {
    const plugin = join(root, 'plugin');
    await cp(new URL('../../examples/provider/screen-blank/', import.meta.url), plugin, { recursive: true });
    const brightness = join(root, 'brightness'), commands = join(root, 'commands');
    const env = { plugin, brightness, commands, PATH: await fakeDisplay(root),
      PEEK_CONFIG_DIR: root, PEEK_DATA_DIR: join(root, 'data') };
    await writeFile(brightness, '73\n');
    const level = async () => (await readFile(brightness, 'utf8')).trim();
    const log = () => readFile(commands, 'utf8');

    await session(env, async ({ screen, open, item, press }) => {
      screen('active');
      assert.equal((await open(1, 'page')).note, '73% backlight');
      press(2, await open(2, 'card'));
      assert.equal((await item(2)).label, 'Restore screen');
      assert.equal((await item(1)).note, 'dark · viewing');
      assert.equal(await level(), '0');

      screen('idle');
      screen('active');
      assert.equal((await item(1)).note, 'dark · sleeping soon');
      assert.equal((await item(1)).note, 'dark · viewing');
      await wait(350);
      assert.doesNotMatch(await log(), /output eDP-1 off|power-off-monitors/);

      screen('idle');
      assert.equal((await item(1)).note, 'dark · sleeping soon');
      assert.equal((await item(1)).note, 'dark · display asleep');
      assert.match(await log(), /output eDP-1 off/);
    });

    const before = await log();
    await session(env, async ({ screen, open, next, press }) => {
      screen('active');
      screen('idle');
      const disabled = await open(1, 'toolbar');
      assert.equal(disabled.disabled, 'View only');
      assert.equal((await open(2, 'page')).kind, 'text');
      press(1, disabled);
      assert.match((await next(1, 'error')).why, /view-only/i);
    }, { viewOnly: true, idle: 0 });
    assert.equal(await log(), before);

    // A pending idle timer must be cancelled on EOF, even while still blanked.
    await session(env, async ({ screen, open, item }) => {
      screen('idle');
      assert.equal((await open(1, 'page')).note, 'backlight off');
      screen('active');
      screen('idle');
      assert.equal((await item(1)).note, 'dark · viewing');
      assert.equal((await item(1)).note, 'dark · sleeping soon');
    }, { idle: 60 });
    assert.doesNotMatch((await log()).slice(before.length), /output eDP-1 off|power-off-monitors/);

    await session(env, async ({ open, press, item }) => {
      const restore = await open(1, 'toolbar');
      assert.equal(restore.label, 'Restore screen');
      assert.equal(restore.active, true);
      press(1, restore);
      assert.equal((await item(1)).active, false);
      assert.equal(await level(), '73');
      assert.equal(JSON.parse(await readFile(join(env.PEEK_DATA_DIR, 'state.json'))).blanked, false);
    });

    const restored = await log();
    await session(env, async ({ open, press, item, next }) => {
      const blank = await open(1, 'card');
      // A pre-upgrade button can be stale. Missing SDK args must never toggle the display.
      press(1, { do: { t: 'blank', on: true } });
      await next(1, 'error');
      assert.equal(await level(), '73');
      press(1, blank);
      const restore = await item(1);
      assert.equal(restore.note, 'backlight off');
      press(1, restore);
      assert.equal((await item(1)).note, '73% backlight');
    }, { dpms: false, device: 'panel' });
    const backlightOnly = (await log()).slice(restored.length);
    assert.match(backlightOnly, /brightnessctl -d panel set 73/);
    assert.doesNotMatch(backlightOnly, /niri/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
