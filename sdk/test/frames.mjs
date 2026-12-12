import assert from 'node:assert/strict';

export function frame(kind, channel, data) {
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data === null ? '' : JSON.stringify(data));
  const header = Buffer.alloc(13);
  header.writeUInt32LE(bytes.length);
  header[4] = kind;
  header.writeBigUInt64LE(BigInt(channel), 5);
  return Buffer.concat([header, bytes]);
}

export function decode(bytes) {
  const messages = [];
  while (bytes.length) {
    const size = bytes.readUInt32LE(), kind = bytes[4], channel = String(bytes.readBigUInt64LE(5));
    const payload = bytes.subarray(13, 13 + size);
    assert.equal(payload.length, size);
    messages.push([kind, channel, kind === 6 ? payload.toString() : kind === 4 ? payload : JSON.parse(payload)]);
    bytes = bytes.subarray(13 + size);
  }
  return messages;
}
