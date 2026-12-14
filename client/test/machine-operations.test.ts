import { afterEach, expect, test } from 'bun:test';
import type { Machine } from '../src/hosted';
import { machineSession, type Picker } from '../src/machine-operations';

const desk = { id: 'a', host: 'desk.test', token: 'private-a', name: 'Desk', added: 1 };
const studio = { id: 'b', host: 'studio.test', token: 'private-b', name: 'Studio', added: 2 };
const original = globalThis.fetch;
afterEach(() => { globalThis.fetch = original; });

function fixture() {
  const machines: Machine[] = [desk, studio];
  const about = (machine: Machine) => ({
    t: 'operations', machine: machine.id, installation: 'original', contract: 'peek.jobs.v1', viewOnly: false,
    operations: {
      summary: { effect: 'read', label: 'Totals' }, run: { effect: 'write', label: 'Run' },
      upload: { effect: 'write', label: 'Save a file', file: true },
    },
  });
  const source = about(desk), target = about(studio);
  const requests: { url: string; body: Record<string, unknown>; authorization: string }[] = [];
  const replies: { value?: unknown; error?: string }[] = [];
  globalThis.fetch = (async (url, init) => {
    const body = init?.body instanceof File
      ? { t: 'file', data: init.body, headers: new Headers(init.headers) }
      : JSON.parse(String(init?.body));
    requests.push({ url: String(url), body, authorization: new Headers(init?.headers).get('authorization')! });
    if (body.t === 'describe') return Response.json(String(url).includes('desk.test') ? source : target);
    if (body.t === 'grant') return Response.json({ t: 'grant', grant: 'destination-secret' });
    return Response.json({ t: 'result', value: { count: 2 }, metadata: 'hidden' });
  }) as typeof fetch;

  const approvals: unknown[] = [];
  const picker: Picker = {
    async choose(_info, candidates) {
      const result = await candidates[0].check;
      if ('reason' in result) throw new Error(result.reason);
      return result.destination;
    },
    async approve(_info, _target, args, file) { approvals.push(file ? { args, file } : args); },
  };
  const session = machineSession({
    provider: 'jobs', ticket: 'page-ticket', source: desk, machines: () => machines,
    active: () => true, post: result => replies.push(result),
  }, picker);
  const pick = async (operation = 'summary', activated = true) => {
    await session.receive({ t: 'peek-pick-machine', ref: 'remote:1', operation }, activated);
    return replies.at(-1)?.value as string;
  };
  const invoke = (handle: string, args: unknown = null, file?: unknown) =>
    session.receive({ t: 'peek-invoke-machine', ref: 'remote:2', handle, args, ...(file !== undefined && { file }) }, false);
  return { source, target, machines, requests, replies, approvals, pick, invoke, picker, session };
}

test('approve a file by name and size, then upload it once to the selected destination', async () => {
  const f = fixture(), file = new File([new Uint8Array(8192)], 'report.pdf');
  const handle = await f.pick('upload');
  await f.invoke(handle, null, file);
  const metadata = { name: file.name, size: file.size };
  expect(f.approvals).toEqual([{ args: null, file: metadata }]);
  expect(f.requests[3].body.file).toEqual(metadata);
  const upload = f.requests[4];
  expect(upload.url).toBe('https://studio.test/api/operations/jobs/file');
  expect(upload.authorization).toBe('Bearer private-b');
  expect(upload.body.data).toBe(file);
  const headers = upload.body.headers as Headers;
  expect(headers.get('x-peek-grant')).toBe('destination-secret');
  expect(headers.get('x-peek-source')).toBe('a');
  expect(headers.get('content-type')).toBe('application/octet-stream');
  expect(f.replies.at(-1)?.value).toEqual({ count: 2 });
  await f.invoke(handle, null, file);
  expect(f.requests).toHaveLength(5);
});

test('a file requires two compatible write declarations, a real File and explicit approval', async () => {
  const file = new File(['x'], 'x.txt');
  for (const op of ['summary', 'run']) {
    const f = fixture();
    await f.invoke(await f.pick(op), null, file);
    expect(f.approvals).toHaveLength(0);
    expect(f.requests).toHaveLength(2);
  }
  for (const invalid of [undefined, { name: 'x', size: 1 }, new File([], '..'), new File([], 'x'.repeat(256))]) {
    const f = fixture();
    await f.invoke(await f.pick('upload'), null, invalid);
    expect(f.approvals).toHaveLength(0);
    expect(f.requests).toHaveLength(2);
  }
  const f = fixture();
  f.target.operations.upload.file = false;
  await f.pick('upload');
  expect(f.replies[0].error).toContain('Incompatible');
  const cancelled = fixture();
  cancelled.picker.approve = async () => { throw new Error('Cancelled'); };
  await cancelled.invoke(await cancelled.pick('upload'), null, file);
  expect(cancelled.requests).toHaveLength(2);
});

test('the page sees only a single-use handle and the operation result', async () => {
  const f = fixture();
  const handle = await f.pick();
  expect(handle).toMatch(/^[0-9a-f]{32}$/);
  await f.invoke(handle);
  expect(f.approvals).toHaveLength(0);
  expect(f.replies).toEqual([
    { t: 'peek-machine-result', ref: 'remote:1', value: handle },
    { t: 'peek-machine-result', ref: 'remote:2', value: { count: 2 } },
  ]);
  expect(f.requests.map(r => r.body.t)).toEqual(['describe', 'describe', 'describe', 'grant', 'invoke']);
  for (const r of f.requests) {
    const local = r.url.includes('desk.test');
    expect(r.url).toBe(`https://${local ? desk.host : studio.host}/api/operations/jobs`);
    expect(r.authorization).toBe('Bearer ' + (local ? desk.token : studio.token));
    expect(r.body.ticket).toBe(local ? 'page-ticket' : undefined);
  }
  expect(f.requests.at(-1)?.body).toEqual({ t: 'invoke', source: desk.id, grant: 'destination-secret' });
  await f.invoke(handle);
  expect(f.replies.at(-1)?.error).toContain('expired');
  expect(f.requests).toHaveLength(5);
});

test('a page cannot address another host, inject a path or open a picker without activation', async () => {
  const f = fixture();
  await f.pick('summary', false);
  await f.pick('../jobs');
  await f.session.receive({ t: 'peek-pick-machine', ref: 'remote:3', operation: 'run', machine: 'other' }, true);
  expect(f.requests).toHaveLength(0);
  expect(f.replies.filter(r => r.error)).toHaveLength(3);
});

test('picker rejects an unrelated host identity, contract, effect or view-only writer', async () => {
  for (const patch of [
    { machine: 'other' }, { contract: 'another.v1' }, { viewOnly: true },
    { operations: { run: { effect: 'read', label: 'Run' } } },
  ]) {
    const f = fixture();
    Object.assign(f.target, patch);
    await f.pick('run');
    expect(f.replies[0].error).toBeTruthy();
  }
  const f = fixture();
  f.source.viewOnly = true;
  await f.pick('run');
  expect(f.replies[0].error).toContain('view-only');
  expect(f.requests).toHaveLength(1);
});

test('a cancelled write consumes the selection without issuing any grant', async () => {
  const f = fixture();
  f.picker.approve = async () => { throw new Error('Cancelled'); };
  const handle = await f.pick('run');
  await f.invoke(handle);
  expect(f.replies.at(-1)?.error).toBe('Cancelled');
  await f.invoke(handle);
  expect(f.replies.at(-1)?.error).toContain('expired');
  expect(f.requests).toHaveLength(2);
});

test('approval covers every write and any arguments sent to the destination', async () => {
  const f = fixture();
  await f.invoke(await f.pick('run'));
  await f.invoke(await f.pick(), { max: 3 });
  expect(f.approvals).toEqual([null, { max: 3 }]);
  expect(f.requests.filter(r => r.body.t === 'grant').map(r => r.body.args)).toEqual(f.approvals);
});

test('a changed source, forgotten destination or replaced pairing invalidates the selection', async () => {
  for (const change of ['source', 'forget', 'pair', 'reload']) {
    const f = fixture();
    const handle = await f.pick('run');
    if (change === 'source') f.source.installation = 'new';
    if (change === 'forget') f.machines.pop();
    if (change === 'pair') f.machines[1] = { ...studio, token: 'other' };
    if (change === 'reload') f.session.close();
    await f.invoke(handle);
    expect(f.replies.at(-1)?.error).toContain('expired');
    expect(f.requests.some(r => r.body.t === 'grant')).toBe(false);
  }
});

test('non-JSON, large and circular arguments fail before approval', async () => {
  const cyclic: unknown[] = [];
  cyclic.push(cyclic);
  for (const args of ['é'.repeat(2048), 42n, new Date(), new Map(), new Array(4097), cyclic, NaN]) {
    const f = fixture();
    await f.invoke(await f.pick(), args);
    expect(f.replies.at(-1)?.error).toContain('JSON');
    expect(f.approvals).toHaveLength(0);
  }
});

test('abort during approval stops the write even if the prompt finishes later', async () => {
  const f = fixture();
  let finish!: () => void;
  f.picker.approve = () => new Promise(resolve => { finish = resolve; });
  const invoke = f.invoke(await f.pick('run'));
  await f.session.receive({ t: 'peek-cancel-machine', ref: 'remote:2' }, false);
  finish();
  await invoke;
  expect(f.requests).toHaveLength(2);
  expect(f.replies).toHaveLength(1);
});

test('a selection expires after one minute, including time spent approving', async () => {
  const f = fixture();
  const clock = Date.now;
  const now = clock();
  try {
    Date.now = () => now;
    const handle = await f.pick('run');
    f.picker.approve = async () => { Date.now = () => now + 60000; };
    await f.invoke(handle);
    expect(f.replies.at(-1)?.error).toContain('expired');
    expect(f.requests).toHaveLength(2);
  } finally {
    Date.now = clock;
  }
});
