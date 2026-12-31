// End to end with InputTest in the test APK. Stop replay.ts first.
// All app input terminates on the rig's private Wayland socket inside bwrap.
import {rig, sleep, until} from '../../../blood-host/tests/rig';
import {resolve} from 'node:path';
import assert from 'node:assert/strict';

const binary=process.argv[2];
if (!binary) throw Error('Pass the Blood host binary');
const adb=(...args:string[])=>{
  const result=Bun.spawnSync(['adb','-d','shell',...args]);
  assert(result.success);
  return result.stdout.toString().trim();
};
const rotation=adb('settings get system accelerometer_rotation; settings get system user_rotation').split(/\s+/);
assert(rotation.every(n=>/^[0-3]$/.test(n)));
const r=await rig(19321,['sh','-ec',`
  test ! -e /dev/uinput
  test -S "$WAYLAND_DISPLAY"
  umask 077
  mkdir -p "$PEEK_CONFIG_DIR"
  printf '%064d' 0 > "$PEEK_CONFIG_DIR/token"
  printf cafecafe00001111 > "$PEEK_CONFIG_DIR/host-id"
  exec "$@"
`,'test',resolve(binary),'--bind','127.0.0.1','--no-clipboard']);
try {
  adb('settings put system accelerometer_rotation 0; settings put system user_rotation 0');
  adb('input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard');
  await sleep(800);
  const result=adb('am instrument -w -e cardY 1360 dev.peek.blood/.InputTest');
  assert(result.includes('status=delivered'),result);
  console.log(result.split('\n').filter(line=>line.includes('_us=')).join('\n'));
  await until('composition commit',()=>r.log.some(l=>l.startsWith('typed')),3000);
  const typed=r.log.filter(l=>l.startsWith('typed')).map(l=>JSON.parse(l.slice(6))).join('');
  assert(typed==='peek ✓','unexpected committed text');
  const buttons=r.log.filter(l=>l.startsWith('button'));
  assert.deepEqual(buttons,['button 0x110 1','button 0x110 0','button 0x110 1','button 0x110 0']);
  const wheels=r.log.filter(l=>/^(notch|axis) /.test(l));
  assert(wheels.length>0);
  console.log('two clicks,',wheels.length,'axis/notch events, one composed string');
} finally {
  await r.stop();
  adb('settings put system accelerometer_rotation '+rotation[0]+'; settings put system user_rotation '+rotation[1]);
}
