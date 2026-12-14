// Open a plugin page's socket and keep it connected while the page is open.
export function connect({ onJson, onBinary, onOpen, onClose, onFile, onTheme, onCapabilities, onContext } = {}) {
  const name = /^\/p\/([a-z0-9-]+)\//.exec(location.pathname)?.[1];
  if (!name) throw new Error('Open this page from peek at /p/<name>/.');

  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const url = `${proto}://${location.host}/api/frame/${encodeURIComponent(name)}/ws`;
  const tellParent = t => {
    if (parent !== window) parent.postMessage({ t }, '*');
  };
  const pending = new Map();
  const machinePending = new Map();
  const listeners = new Map();
  let sequence = 0;
  let machineSequence = 0;
  let capabilities = null;
  let context = null;
  let parentOrigin;
  const routeOK = route => route === null || (typeof route === 'string' && /^[a-zA-Z0-9_-]{1,96}$/.test(route));
  const operationOK = operation => typeof operation === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,47}$/.test(operation);
  const handleOK = handle => typeof handle === 'string' && /^[a-f0-9]{32}$/.test(handle);
  const MACHINE_MAX = 32;
  function navigate(to, options = {}) {
    if (stopped || !capabilities?.features.includes(to)) return false;
    parent.postMessage({ t: 'peek-navigate', to, ...options }, parentOrigin);
    return true;
  }

  function machineAvailable() {
    return !stopped && parent !== window && parentOrigin && capabilities?.client === 'hosted' &&
      capabilities.features.includes('machine-operations');
  }

  function cancelMachine(ref) {
    if (!parentOrigin || parent === window) return;
    try { parent.postMessage({ t: 'peek-cancel-machine', ref }, parentOrigin); } catch { /* parent went away */ }
  }

  function finishMachine(ref, error, value, cancelled = false) {
    const request = machinePending.get(ref);
    if (!request) return;
    machinePending.delete(ref);
    clearTimeout(request.timer);
    request.signal?.removeEventListener('abort', request.abort);
    if (cancelled) cancelMachine(ref);
    if (error) request.reject(error);
    else request.resolve(value);
  }

  function machineRequest(message, kind, { timeoutMs = 90000, signal } = {}) {
    return new Promise((resolve, reject) => {
      if (!machineAvailable()) return reject(new Error('Machine operations are unavailable.'));
      if (signal?.aborted) return reject(signal.reason ?? new Error('Request cancelled.'));
      if (machinePending.size >= MACHINE_MAX) return reject(new Error('Too many pending machine operations.'));
      const ref = `remote:${++machineSequence}`;
      const request = { resolve, reject, signal, timer: undefined, abort: undefined, kind };
      request.abort = () => finishMachine(ref, signal.reason ?? new Error('Request cancelled.'), undefined, true);
      request.timer = setTimeout(() => finishMachine(ref, new Error('Machine operation timed out.'), undefined, true), timeoutMs);
      machinePending.set(ref, request);
      signal?.addEventListener('abort', request.abort, { once: true });
      try {
        parent.postMessage({ ...message, ref }, parentOrigin);
      } catch (error) {
        finishMachine(ref, error instanceof Error ? error : new Error('Could not contact the parent.'), undefined, true);
      }
    });
  }

  const fromParent = ({ source, origin, data }) => {
    if (source !== parent || parent === window || (parentOrigin && origin !== parentOrigin)) return;
    if (data?.t === 'peek-capabilities' && data.version === 1 &&
        ['hosted', 'direct'].includes(data.client) && Array.isArray(data.features) &&
        data.features.every(f => typeof f === 'string')) {
      parentOrigin = origin;
      capabilities = { client: data.client, features: [...data.features] };
      onCapabilities?.(capabilities);
      return;
    }
    if (data?.t === 'peek-context' && data.version === 1 && capabilities?.features.includes('context') &&
        routeOK(data.route) && typeof data.visible === 'boolean' &&
        (data.viewOnly === null || typeof data.viewOnly === 'boolean')) {
      context = { route: data.route, visible: data.visible, viewOnly: data.viewOnly };
      onContext?.(context);
      return;
    }
    if (data?.t === 'peek-machine-result' && typeof data.ref === 'string' && /^remote:\d+$/.test(data.ref)) {
      const request = machinePending.get(data.ref);
      if (!request) return;
      if (typeof data.error === 'string') finishMachine(data.ref, new Error(data.error));
      else if (request.kind === 'pick') {
        if (handleOK(data.value)) finishMachine(data.ref, null, data.value);
        else finishMachine(data.ref, new Error('The parent returned an invalid machine handle.'));
      } else finishMachine(data.ref, null, data.value);
      return;
    }
    if (data?.t !== 'theme' || !data.vars || typeof data.vars !== 'object') return;
    for (const [key, value] of Object.entries(data.vars)) {
      if (key.startsWith('--') && typeof value === 'string') {
        document.documentElement.style.setProperty(key, value);
      }
    }
    onTheme?.(data.vars);
  };

  let socket;
  let stopped = false;
  let retry;
  let delay = 500;

  function send(obj) {
    if (stopped || socket?.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify(obj));
    return true;
  }

  // Requests are scoped to a socket. A lost reply never retries a write.
  function request(message, { timeoutMs = 15000, signal } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      if (pending.size >= 128) return reject(new Error('Too many pending requests.'));
      const ref = `peek:${++sequence}`;
      const finish = (error, value) => {
        pending.delete(ref);
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (error != null) reject(error);
        else resolve(value);
      };
      const abort = () => finish(signal.reason ?? new Error('Request cancelled.'));
      const timer = setTimeout(() => finish(new Error('Request timed out.')), timeoutMs);
      signal?.addEventListener('abort', abort);
      pending.set(ref, finish);
      try {
        if (!send({ ...message, ref })) finish(new Error('Disconnected.'));
      } catch (error) { finish(error); }
    });
  }

  function disconnect() {
    for (const finish of pending.values()) finish(new Error('Disconnected.'));
    for (const ref of machinePending.keys()) finishMachine(ref, new Error('Disconnected.'), undefined, true);
  }

  async function invoke(message, options) {
    const reply = await request(message, options);
    return reply.t === 'result' ? reply.value : reply;
  }

  function open() {
    const ticket = new URLSearchParams(location.hash.slice(1)).get('ticket') ?? '';
    const ws = new WebSocket(`${url}?ticket=${encodeURIComponent(ticket)}`);
    socket = ws;
    ws.binaryType = 'arraybuffer';
    ws.onopen = event => {
      delay = 500;
      onOpen?.(event);
    };
    ws.onmessage = ({ data }) => {
      if (stopped) return;
      if (typeof data !== 'string') {
        onBinary?.(data);
        return;
      }
      let message;
      try { message = JSON.parse(data); } catch { return; }
      const finish = pending.get(message?.ref);
      if (finish) {
        if (message.t === 'error') finish(new Error(message.why || 'Request failed.'));
        else if (message.t === 'file' && message.error) finish(new Error(message.error));
        else finish(null, message);
        return;
      }
      // A cancelled or timed-out download must not become an unsolicited file.
      if (typeof message?.ref === 'string' && /^peek:\d+$/.test(message.ref)) return;
      for (const listener of listeners.get(message?.t) ?? []) listener(message);
      if (onFile && message?.t === 'file' && typeof message.url === 'string') onFile(message);
      else onJson?.(message);
    };
    ws.onclose = event => {
      socket = undefined;
      disconnect();
      if (!stopped) {
        if (event.code === 4403) {
          // The parent reloads the frame with a fresh ticket.
          tellParent('renew-ticket');
        } else {
          retry = setTimeout(open, delay);
          delay = Math.min(delay * 2, 8000);
        }
      }
      onClose?.(event);
    };
  }

  window.addEventListener('message', fromParent);
  tellParent('peek-hello');
  open();
  return {
    send,
    request,
    call: (t, args, options) => invoke({ t: 'do', do: { t, args } }, options),
    query: (t, args, options) => invoke({ t: 'query', query: { t, args } }, options),
    get capabilities() { return capabilities; },
    get context() { return context; },
    pickMachine(operation, options) {
      if (!operationOK(operation)) return Promise.reject(new TypeError('Invalid machine operation.'));
      return machineRequest({ t: 'peek-pick-machine', operation }, 'pick', options);
    },
    invokeMachine(handle, args, options) {
      if (!handleOK(handle)) return Promise.reject(new TypeError('Invalid machine handle.'));
      const message = { t: 'peek-invoke-machine', handle, args: args === undefined ? null : args };
      if (options?.file !== undefined) {
        if (!capabilities?.features.includes('machine-files')) return Promise.reject(new Error('File transfers are unavailable.'));
        if (!(options.file instanceof File)) return Promise.reject(new TypeError('Expected a File.'));
        message.file = options.file;
      }
      return machineRequest(message, 'invoke', options);
    },
    setRoute(route, { replace = false } = {}) {
      if (!routeOK(route) || typeof replace !== 'boolean') return false;
      return navigate('route', { route, replace });
    },
    openSettings: () => navigate('settings'),
    returnToScreen: () => navigate('screen'),
    subscribe(type, listener) {
      if (stopped) throw new Error('Disconnected.');
      if (!listeners.has(type)) listeners.set(type, new Set());
      const group = listeners.get(type);
      group.add(listener);
      return () => {
        if (group.delete(listener) && !group.size) listeners.delete(type);
      };
    },
    sendBinary(buf) {
      if (stopped || socket?.readyState !== WebSocket.OPEN) return false;
      socket.send(buf);
      return true;
    },
    close() {
      stopped = true;
      clearTimeout(retry);
      window.removeEventListener('message', fromParent);
      listeners.clear();
      disconnect();
      socket?.close();
    },
    notifyChanged() { tellParent('changed'); },
  };
}
