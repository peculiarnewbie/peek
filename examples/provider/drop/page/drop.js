import { connect } from '/p/_sdk.js';

const $ = selector => document.querySelector(selector);
const output = $('output');
const maxSize = 64 * 1024 * 1024;
const size = n => n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.ceil(n / 1024)} KiB` : `${+(n / 1024 / 1024).toFixed(1)} MiB`;
const time = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
let inbox, capabilities, mode = 'text', pending, confirming;
const canSend = () => inbox && !inbox.viewOnly && capabilities?.client === 'hosted'
  && capabilities.features.includes('machine-operations');
const canSendFiles = () => canSend() && capabilities.features.includes('machine-files');
const link = connect({
  onCapabilities(value) { capabilities = value; draw(); },
  onClose() {
    inbox = undefined;
    pending?.abort();
    $('#status').textContent = 'Reconnecting…';
    draw();
  },
});
link.subscribe('inbox', snapshot => { inbox = snapshot; draw(); });

function button(label, action, disabled = false) {
  const element = document.createElement('button');
  element.textContent = label;
  element.disabled = disabled;
  element.onclick = async () => {
    try { await action(); }
    catch (error) { output.textContent = error.message; }
  };
  return element;
}

function row(item) {
  const li = document.createElement('li');
  const stamp = document.createElement('div');
  stamp.className = 'stamp';
  const label = document.createElement('b');
  label.textContent = { text: 'Text', link: 'Link', file: 'File' }[item.kind];
  stamp.append(label, time.format(item.at));
  if (item.kind === 'file') stamp.append('· ' + size(item.size));
  const body = document.createElement('div');
  body.className = 'body';
  body.dir = 'auto';
  body.textContent = item.kind === 'file' ? item.name : item.text;
  const controls = document.createElement('div');
  controls.className = 'controls';
  if (item.kind === 'file') {
    controls.append(button('Download', async () => {
      const file = await link.query('download', item.id);
      const a = document.createElement('a');
      a.href = file.url;
      a.download = file.name;
      a.click();
    }));
  } else {
    controls.append(button(item.kind === 'link' ? 'Copy link' : 'Copy', async () => {
      try {
        await navigator.clipboard.writeText(item.text);
        output.textContent = 'Copied.';
      } catch {
        window.getSelection()?.selectAllChildren(body);
        output.textContent = 'Text selected. Copy it with your device’s Copy command.';
      }
    }));
  }
  if (item.kind === 'file' ? canSendFiles() : canSend()) {
    controls.append(button('Forward', () => send(item, false), !!pending));
  }
  if (!inbox.viewOnly) {
    if (confirming === item.id) {
      controls.append(button('Keep', () => { confirming = undefined; draw(); }));
    }
    const remove = button(confirming === item.id ? 'Delete now' : 'Delete', async () => {
      if (confirming !== item.id) { confirming = item.id; draw(); return; }
      remove.disabled = true;
      confirming = undefined;
      try { await link.call('remove', item.id); }
      finally { draw(); }
    }, !!pending);
    remove.className = 'remove';
    controls.append(remove);
  }
  li.append(stamp, body, controls);
  return li;
}

function draw() {
  $('form').hidden = !canSend();
  $('fieldset').disabled = !!pending;
  $('#notice').hidden = !inbox || canSend();
  $('#notice').textContent = inbox?.viewOnly ? 'View only. You can read and download items.' :
    'To send, open Drop on the hosted site and pair a second machine running Drop.';
  $('[data-mode=file]').hidden = !canSendFiles();
  $('[data-mode=source]').hidden = !canSendFiles() || !inbox.outbox;
  $('#items').replaceChildren(...(inbox?.items ?? []).map(row));
  $('#empty').hidden = !inbox || inbox.items.length > 0;
  $('#usage').textContent = inbox ? `${inbox.items.length} of ${inbox.maxItems} · ${size(inbox.used)} of ${size(inbox.capacity)}` : '';
  if (inbox) $('#status').textContent = inbox.viewOnly ? 'View only' : 'Connected';
  validate();
}

function message() {
  const text = $('#message').value;
  let kind = 'text';
  if (/^https?:\/\/\S+$/i.test(text.trim())) {
    try { new URL(text); kind = 'link'; } catch {}
  }
  return { kind, text: kind === 'link' ? text.trim() : text };
}
function validate() {
  let valid, hint;
  if (mode === 'text') {
    const content = message();
    const bytes = new TextEncoder().encode(JSON.stringify(content)).length;
    valid = !!content.text.trim() && bytes <= 4096;
    hint = bytes > 4096 ? 'Message too long. Send it as a file.' : content.kind === 'link' ? 'Web link' : 'Up to 4 KiB including formatting';
  } else if (mode === 'file') {
    const file = $('#file').files[0];
    valid = file && file.size <= maxSize;
    hint = !file ? 'One file, up to 64 MiB' : valid ? size(file.size) : 'File exceeds 64 MiB';
  } else {
    valid = !!$('#source').value;
    hint = 'From the folder shared in Drop settings';
  }
  $('#hint').textContent = hint;
  $('#send').disabled = !valid || (mode === 'text' ? !canSend() : !canSendFiles());
}
for (const tab of document.querySelectorAll('[data-mode]')) {
  tab.onclick = async () => {
    mode = tab.dataset.mode;
    for (const other of document.querySelectorAll('[data-mode]')) other.setAttribute('aria-pressed', String(other === tab));
    $('#message').hidden = mode !== 'text';
    $('#file').hidden = mode !== 'file';
    $('#source').hidden = mode !== 'source';
    output.textContent = '';
    if (mode === 'source') {
      const list = $('#source');
      list.replaceChildren(new Option('Checking folder…', ''));
      validate();
      try {
        const files = await link.query('outbox');
        list.replaceChildren(new Option(files.length ? 'Select a file…' : 'No eligible files', ''),
          ...files.map(file => new Option(file.name + ' · ' + size(file.size), file.id)));
      } catch { list.replaceChildren(new Option('Folder unavailable. Check Drop settings.', '')); }
    }
    validate();
  };
}
$('form').oninput = validate;
$('form').onsubmit = event => {
  event.preventDefault();
  if ($('#send').disabled) return;
  const item = mode === 'file' ? $('#file').files[0] : mode === 'source'
    ? { kind: 'file', source: true, id: $('#source').value } : message();
  send(item, true);
};

async function asFile(item, signal) {
  if (item instanceof File) return item;
  const offer = await link.query(item.source ? 'source' : 'download', item.id, { signal });
  if (offer.size > maxSize || !offer.url) throw new Error('File unavailable or too large.');
  const response = await fetch(offer.url, { signal, credentials: 'omit', redirect: 'error', cache: 'no-store' });
  if (!response.ok || Number(response.headers.get('content-length')) !== offer.size) throw new Error('File changed. Select it again.');
  const data = await response.blob();
  if (data.size !== offer.size) throw new Error('File incomplete.');
  return new File([data], offer.name);
}

async function send(item, clear) {
  if (pending || !canSend()) return;
  pending = new AbortController();
  const { signal } = pending;
  const isFile = item instanceof File || item.kind === 'file';
  try {
    // Pick directly from the click. The parent keeps the identity and credentials.
    const selection = link.pickMachine(isFile ? 'file' : 'message', { signal });
    output.textContent = 'Choose a destination…';
    draw();
    const handle = await selection;
    output.textContent = isFile ? 'Preparing file for approval…' : 'Waiting for approval…';
    const file = isFile ? await asFile(item, signal) : undefined;
    output.textContent = 'Review the transfer in Peek. Keep this page open until it finishes.';
    const result = await link.invokeMachine(handle, isFile ? null : { kind: item.kind, text: item.text }, { file, signal });
    if (result?.status === 'full') throw new Error('Destination inbox full. Delete an item there and try again.');
    if (result?.status !== 'saved') throw new Error('No receipt. Check the destination before trying again.');
    output.textContent = 'Saved to the other machine’s Drop inbox.';
    if (clear) {
      if (mode === 'file') $('#file').value = '';
      else if (mode === 'source') $('#source').value = '';
      else $('#message').value = '';
    }
  } catch (error) {
    output.textContent = signal.aborted ? 'Connection lost. Check the destination before trying again.' : error.message;
  } finally {
    pending = undefined;
    draw();
  }
}
