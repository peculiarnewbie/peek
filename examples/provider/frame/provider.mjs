// A provider with a page of its own. The SDK handles framing, app channels,
// view-only actions and binary delivery. Its page draws a live waveform and
// accepts short notes.

import { definePlugin, log, openApp, publishBinary, text, viewOnly } from './peek.mjs';

const notes = [];
const MAX_NOTES = 200;
let cursor = 0, timer, stopped = false;

function snapshot() {
  if (!timer) timer = setTimeout(stream, 0);
  return { t: 'notes', notes, viewOnly };
}

function addNote(value) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Write a note first.');
  const note = value.trim();
  if (note.length > 500) throw new Error('Notes are limited to 500 characters.');
  if (notes.length >= MAX_NOTES) notes.shift();
  notes.push({ text: note, at: Date.now() });
}

function waveform() {
  const samples = new Float32Array(32);
  for (let i = 0; i < samples.length; i++) {
    const x = cursor + i / samples.length;
    samples[i] = 0.5 + 0.3 * Math.sin(x * 2.1) + 0.15 * Math.sin(x * 7.3) + 0.05 * Math.random();
  }
  cursor += 1 / 30;
  return Buffer.from(samples.buffer);
}

// The first snapshot starts the stream. Wait for each write before
// scheduling another, and stop when the last page leaves.
async function stream() {
  try {
    const sent = await publishBinary(waveform);
    timer = sent && !stopped ? setTimeout(stream, 1000 / 30) : undefined;
  } catch (error) {
    timer = undefined;
    await log(error);
  }
}

await definePlugin({
  app: {
    snapshot,
    onBinary: data => ({ t: 'got', bytes: data.byteLength }),
  },
  card: () => [text(`${notes.length} notes`), openApp('Open notes')],
  actions: { note: addNote },
  onShutdown() {
    stopped = true;
    clearTimeout(timer);
  },
});
