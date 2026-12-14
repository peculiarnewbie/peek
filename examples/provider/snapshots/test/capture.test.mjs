import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureDesktop, jpegBase64, MAX_BASE64_BYTES, MAX_JPEG_BYTES } from '../capture.mjs';

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x04, 0xff, 0xd9]);

test('prefers grim for Wayland and keeps its JPEG bytes in memory', () => {
  const calls = [];
  const result = captureDesktop({
    env: { WAYLAND_DISPLAY: 'wayland-1' },
    run(file, args, input) {
      if (file === 'convert') assert.deepEqual(input, jpeg);
      calls.push([file, args]);
      return jpeg;
    },
  });
  assert.deepEqual(calls, [['grim', ['-t', 'png', '-']], ['convert', ['png:-', '-resize', '320x200>', '-quality', '55', '-define', 'jpeg:extent=36000', 'jpeg:-']]]);
  assert.deepEqual(result, jpeg);
  assert.equal(jpegBase64(result), jpeg.toString('base64'));
});

test('falls back to ImageMagick on X11 and supplies a bounded resize', () => {
  const calls = [];
  captureDesktop({
    env: { DISPLAY: ':0' },
    run(file, args) {
      calls.push([file, args]);
      return jpeg;
    },
  });
  assert.equal(calls[0][0], 'import');
  assert.deepEqual(calls[0][1], ['-window', 'root', '-resize', '320x200>', '-quality', '55', '-define', 'jpeg:extent=36000', 'jpeg:-']);
});

test('reports Wayland capture as unavailable if grim is missing', () => {
  const calls = [];
  assert.throws(() => captureDesktop({
    env: { WAYLAND_DISPLAY: 'wayland-1', DISPLAY: ':0' },
    run(file) {
      calls.push(file);
      if (file === 'grim') throw new Error('missing grim');
      return jpeg;
    },
  }), /Wayland/);
  assert.deepEqual(calls, ['grim']);
});

test('decodes the Windows base64 output without invoking a shell', () => {
  const calls = [];
  const result = captureDesktop({
    platform: 'win32',
    run(file, args) {
      calls.push([file, args]);
      return Buffer.from(jpeg.toString('base64') + '\r\n');
    },
  });
  assert.equal(calls[0][0], 'powershell.exe');
  assert.equal(calls[0][1][0], '-NoLogo');
  assert.deepEqual(result, jpeg);
});

test('rejects missing displays, invalid output and oversized images', () => {
  assert.throws(() => captureDesktop({ env: {} }), /No graphical display/);
  assert.throws(() => captureDesktop({ env: { DISPLAY: ':0' }, run: () => Buffer.from('bad') }), /unavailable|JPEG/);
  const large = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(MAX_JPEG_BYTES + 1), Buffer.from([0xff, 0xd9])]);
  assert.throws(() => captureDesktop({ env: { DISPLAY: ':0' }, run: () => large }), /48 KiB/);
  const bounded = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(1024), Buffer.from([0xff, 0xd9])]);
  assert.ok(jpegBase64(bounded).length <= MAX_BASE64_BYTES);
});
