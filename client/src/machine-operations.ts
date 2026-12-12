// One hosted page, one pending request and one short-lived selection. Both
// the pairing credentials and the destination's grant stay in this client.
import type { Machine } from './hosted';

type Effect = 'read' | 'write';
interface Operation {
  contract: string;
  installation: string;
  name: string;
  label: string;
  effect: Effect;
  file: boolean;
}
type FileInfo = Pick<File, 'name' | 'size'>;
type HostRequest =
  | { t: 'describe'; ticket?: string }
  | { t: 'grant'; source: string; contract: string; installation: string; operation: string;
      effect: Effect; args: unknown; file?: FileInfo }
  | { t: 'invoke'; source: string; grant: string; file?: File };
interface Destination { machine: Machine; operation: Operation }
interface Selection {
  handle: string;
  until: number;
  source: Operation;
  target: Destination;
}
type Choice = { destination: Destination } | { reason: string };
interface RequestInfo {
  provider: string;
  source: Machine;
  operation: Operation;
  signal: AbortSignal;
}
export interface Picker {
  choose(info: RequestInfo, candidates: { machine: Machine; check: Promise<Choice> }[]): Promise<Destination>;
  approve(info: RequestInfo, target: Destination, args: unknown, file?: FileInfo): Promise<void>;
}

interface Page {
  provider: string;
  ticket: string;
  source: Machine;
  machines: () => Machine[];
  active: () => boolean;
  post: (message: object) => void;
}

const operationName = /^[A-Za-z][A-Za-z0-9_-]{0,47}$/;
const contractName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const size = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
const same = (a: Machine, b: Machine) => a.id === b.id && a.host === b.host && a.token === b.token;
const expired = () => new Error('Selection expired. Choose a machine again.');

// Only a fixed host endpoint is reachable. Drop redirects and never relay
// network diagnostics, operation catalogs or grant responses into the page.
async function request(machine: Machine, provider: string, body: HostRequest, signal: AbortSignal) {
  const url = `https://${machine.host}/api/operations/${provider}`;
  const upload = body.t === 'invoke' && body.file ? body : undefined;
  const headers = new Headers({ authorization: 'Bearer ' + machine.token });
  headers.set('content-type', upload ? 'application/octet-stream' : 'application/json');
  if (upload) {
    headers.set('x-peek-grant', upload.grant);
    headers.set('x-peek-source', upload.source);
  }
  const ms = upload ? 90000 : body.t === 'invoke' ? 12000 : 5000;
  const response = await fetch(upload ? url + '/file' : url, {
    method: 'POST', cache: 'no-store', redirect: 'error', credentials: 'omit',
    headers,
    signal: AbortSignal.any([signal, AbortSignal.timeout(ms)]),
    body: upload?.file ?? JSON.stringify(body),
  });
  if (!response.ok) throw new Error('Request refused.');
  const result = await response.json();
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('Invalid response.');
  return result;
}

async function describe(machine: Machine, provider: string, name: string, signal: AbortSignal, ticket?: string) {
  const response = await request(machine, provider, { t: 'describe', ticket }, signal);
  const { contract, installation, operations, viewOnly } = response;
  const item = operations && Object.hasOwn(operations, name) ? operations[name] : null;
  if (response.t !== 'operations' || response.machine !== machine.id || typeof viewOnly !== 'boolean' ||
      typeof contract !== 'string' || !contractName.test(contract) || typeof installation !== 'string' ||
      !installation || typeof item?.label !== 'string' || !item.label.trim() || [...item.label].length > 80 ||
      /[\x00-\x1f\x7f-\x9f]/.test(item.label) || (item.effect !== 'read' && item.effect !== 'write')) {
    throw new Error('Operation unavailable.');
  }
  if (item.file !== undefined && (typeof item.file !== 'boolean' || (item.file && item.effect !== 'write'))) {
    throw new Error('Invalid file operation.');
  }
  const operation: Operation = { contract, installation, name, label: item.label, effect: item.effect, file: item.file === true };
  return { operation, viewOnly };
}

async function candidate(info: RequestInfo, machine: Machine): Promise<Choice> {
  const { provider, operation: source, signal } = info;
  try {
    const { operation, viewOnly } = await describe(machine, provider, source.name, signal);
    if (source.contract !== operation.contract || source.effect !== operation.effect || source.file !== operation.file) {
      return { reason: 'Incompatible' };
    }
    if (source.effect === 'write' && viewOnly) return { reason: 'View only' };
    return { destination: { machine, operation } };
  } catch {
    return { reason: 'Unavailable' };
  }
}

// postMessage can carry cycles, sparse arrays and shared references. Bound
// the expanded tree before JSON encoding it or showing it for approval.
function validArgs(value: unknown) {
  let remaining = 4096;
  function visit(node: unknown, depth: number): boolean {
    if (depth > 32 || --remaining < 0) return false;
    if (node === null || typeof node === 'boolean') return true;
    if (typeof node === 'string') return (remaining -= node.length) >= 0;
    if (typeof node === 'number') return Number.isFinite(node);
    if (!node || typeof node !== 'object') return false;
    if (Array.isArray(node)) {
      if (node.length > remaining || Object.keys(node).length !== node.length) return false;
      return node.every(child => visit(child, depth + 1));
    }
    return Object.getPrototypeOf(node) === Object.prototype &&
      Object.entries(node).every(([key, child]) => (remaining -= key.length) >= 0 && visit(child, depth + 1));
  }
  return visit(value, 0) && size(value) <= 4096;
}

export function machineSession(page: Page, picker: Picker) {
  const { provider, source, ticket } = page;
  let selected: Selection | undefined;
  let pending: { ref: string; controller: AbortController } | undefined;

  function check(signal: AbortSignal, choice?: Selection) {
    if (signal.aborted || !page.active() || !page.machines().some(m => same(m, source))) throw expired();
    if (choice && (choice.until <= Date.now() || !page.machines().some(m => same(m, choice.target.machine)))) {
      throw expired();
    }
  }

  async function sourceOperation(name: string, signal: AbortSignal) {
    const { operation, viewOnly } = await describe(source, provider, name, signal, ticket)
      .catch(() => { throw new Error('This app or pairing no longer offers the operation.'); });
    if (operation.effect === 'write' && viewOnly) throw new Error('This machine is view-only.');
    return operation;
  }

  async function pick(name: string, signal: AbortSignal) {
    selected = undefined;
    const operation = await sourceOperation(name, signal);
    check(signal);
    const info = { source, provider, operation, signal };
    const choices = page.machines().filter(m => m.id !== source.id)
      .map(machine => ({ machine, check: candidate(info, machine) }));
    const target = await picker.choose(info, choices);
    const handle = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
    const choice = { source: operation, target, handle, until: Date.now() + 60000 };
    check(signal, choice);
    selected = choice;
    return handle;
  }

  async function invoke(handle: string, args: unknown, signal: AbortSignal, file?: File) {
    const choice = selected;
    if (!choice || choice.handle !== handle) throw expired();
    selected = undefined; // Consume before the first await, including cancellation or failure.
    check(signal, choice);
    if (!validArgs(args)) throw new Error('Expected at most 4 KiB of JSON.');
    const { target } = choice;
    const { machine, operation } = target;
    if (operation.file !== (file !== undefined)) throw new Error('File does not match the selected operation.');
    if (file && (!file.name || file.name === '.' || file.name === '..' || /[\\/:\x00-\x1f\x7f-\x9f]/.test(file.name) ||
        new TextEncoder().encode(file.name).length > 255 || file.size > 64 * 1024 * 1024)) {
      throw new Error('Choose a file with a valid name and a size of at most 64 MiB.');
    }
    const metadata = file ? { name: file.name, size: file.size } : undefined;
    if (operation.effect === 'write' || args !== null) {
      await picker.approve({ provider, source, operation, signal }, target, args, metadata);
      check(signal, choice);
    }
    // Recheck the source ticket after any user interaction. The destination
    // checks its live installation and declaration when issuing and spending.
    const fresh = await sourceOperation(operation.name, signal);
    if (fresh.installation !== choice.source.installation || fresh.contract !== operation.contract ||
        fresh.effect !== operation.effect || fresh.file !== operation.file) throw expired();
    check(signal, choice);
    const issued = await request(machine, provider, {
      t: 'grant', source: source.id, contract: operation.contract, installation: operation.installation,
      operation: operation.name, effect: operation.effect, args, file: metadata,
    }, signal).catch(() => { throw expired(); });
    check(signal, choice);
    if (issued.t !== 'grant' || typeof issued.grant !== 'string' || !issued.grant) throw expired();
    const answer = await request(machine, provider, { t: 'invoke', source: source.id, grant: issued.grant, file }, signal)
      .catch(() => { throw new Error('No reply. Check the destination before trying again.'); });
    check(signal);
    if (answer.t !== 'result' || !Object.hasOwn(answer, 'value') || size(answer.value) > 16384) {
      throw new Error('The destination could not complete the operation.');
    }
    return answer.value;
  }

  function close(notify = false) {
    selected = undefined;
    if (notify && pending) page.post({ t: 'peek-machine-result', ref: pending.ref, error: 'Request cancelled.' });
    pending?.controller.abort();
    pending = undefined;
  }

  async function receive(data: Record<string, unknown>, activated: boolean) {
    const { t, ref, operation, handle, args } = data;
    if (typeof ref !== 'string' || !/^remote:[0-9]{1,16}$/.test(ref)) return;
    if (t === 'peek-cancel-machine') {
      if (pending?.ref === ref) close();
      return;
    }
    const reply = (body: object) => page.post({ t: 'peek-machine-result', ref, ...body });
    if (pending) return reply({ error: 'Finish the current request first.' });
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(90000)]);
    pending = { ref, controller };
    try {
      check(signal);
      let value;
      if (t === 'peek-pick-machine' && Object.keys(data).length === 3 &&
          typeof operation === 'string' && operationName.test(operation)) {
        if (!activated) throw new Error('Choose a machine from a click or tap.');
        value = await pick(operation, signal);
      } else if (t === 'peek-invoke-machine' && Object.hasOwn(data, 'args') &&
                 Object.keys(data).length === (data.file === undefined ? 4 : 5) &&
                 (data.file === undefined || data.file instanceof File) &&
                 typeof handle === 'string' && /^[a-f0-9]{32}$/.test(handle)) {
        value = await invoke(handle, args, signal, data.file);
      } else throw new Error('Invalid machine request.');
      if (!signal.aborted && page.active()) reply({ value });
    } catch (error) {
      if (!controller.signal.aborted && page.active()) {
        reply({ error: error instanceof Error ? error.message : 'Request cancelled.' });
      }
    } finally {
      controller.abort(); // Stop any unfinished discovery.
      if (pending?.controller === controller) pending = undefined;
    }
  }
  return { receive, close };
}
