// The home page as built is plain HTML: this takes the place of the app's
// script there (vite.config.ts) and loads it only when it is needed. A
// browser with machines paired needs it now, for its list; any other only
// once someone starts adding a machine.
(() => {
  const APP = '%APP%', PRELOAD = '%PRELOAD%';
  // Retry bypassed the worker. Restore the launch URL before the router starts.
  const retry = /^\?(?:(favorite|shortcut=[ab])&)?retry=\d+$/.exec(location.search);
  if (retry) history.replaceState(history.state, '', retry[1] ? '/?' + retry[1] : '/');
  let loaded = false, failed = false;
  const load = () => {
    if (loaded) return;
    loaded = true;
    for (const href of PRELOAD) {
      const link = document.createElement('link');
      link.rel = 'modulepreload';
      link.href = href;
      document.head.append(link);
    }
    import(APP).catch(fail);
  };
  // Keep the welcome and its hydration markers intact. Solid replaces this
  // whole main (including the extra children at its end) in one update.
  const main = document.querySelector('#devices.static');
  const fail = async () => {
    if (failed) return;
    failed = true;
    const start = main.peekHome;
    start?.fallback?.();
    // Don't move a card between pointerdown and its native click.
    if (start?.tap) await start.tap;
    // A fresh document bypasses the cached home and the failed module.
    // Carry only a known launch shortcut, even on repeated retries.
    const intent = /^\?(favorite|shortcut=[ab])(?:&retry=\d+)?$/.exec(location.search)?.[1];
    const retry = document.createElement('a');
    retry.href = '/?' + (intent ? intent + '&' : '') + 'retry=' + Date.now();
    retry.textContent = 'Retry';
    const notice = document.createElement('p');
    notice.className = 'err banner';
    notice.setAttribute('role', 'alert');
    notice.append('Could not load peek. Check your connection. ', retry);
    if (start) {
      for (const state of main.querySelectorAll('.dstate')) state.textContent = 'Open';
      main.querySelector('.dgrid').before(notice);
    } else {
      if (scan) scan.hidden = true;
      main.querySelector('.dadd').append(notice);
    }
  };
  const saved = [];
  let listed = false;
  try {
    const list = JSON.parse(localStorage.getItem('peek-machines') || '[]');
    if (Array.isArray(list)) for (const m of list) {
      if (typeof m?.id !== 'string' || !/^[\w-]+$/.test(m.id) ||
          typeof m.host !== 'string' || !/^[\w.-]+(:\d+)?$/.test(m.host) ||
          typeof m.token !== 'string' || !m.token) continue;
      const slug = m.host.split(/[.:]/)[0].toLowerCase();
      if (slug) saved.push({ id: m.id, name: typeof m.name === 'string' ? m.name : m.host, host: m.host, slug, items: m.plugins?.items });
    }
    if (saved.length) listed = localStorage.getItem('peek-machines-view') === 'list' && matchMedia('(min-width: 601px)').matches;
  } catch {}
  if (saved.length) {
    document.documentElement.classList.add('paired');
    const start = main.peekHome = { fail };
    load();
    const row = document.createElement('div');
    row.className = 'dtabs-row';
    row.innerHTML = '<div class="dtabs"><button class="tb" aria-pressed="true" disabled>Machines</button>' +
      '<a class="tb" href="/plugins">Plugins</a></div>';
    // Match FleetUpdates and PluginFilter, including wrapped rows, until Solid takes over.
    const updates = document.createElement('div');
    updates.className = 'fleet-updates';
    updates.innerHTML = '<div class="vrow"><button class="btn small alt flip" disabled>' +
      '<span>Check for updates</span><span class="hide">Checking…</span></button></div>';
    main.append(row, updates);
    const known = saved.filter(m => Array.isArray(m.items));
    const plugins = new Map();
    for (const m of known) for (const i of m.items) {
      if (typeof i?.name !== 'string') continue;
      if (!plugins.has(i.name)) plugins.set(i.name, { name: i.name, own: i.kind === "peek's own", on: new Set() });
      if (i.on) plugins.get(i.name).on.add(m);
    }
    if (plugins.size) {
      let picked;
      try { picked = localStorage.getItem('peek-plugins-picked'); } catch {}
      const filter = document.createElement('div');
      filter.className = 'pfilter';
      filter.innerHTML = '<span>Plugins</span><button class="pill" disabled>All</button>';
      if (!plugins.has(picked)) filter.lastChild.classList.add('sel');
      for (const { name, on } of [...plugins.values()].sort((a, b) => b.own - a.own || a.name.localeCompare(b.name))) {
        const pill = document.createElement('button');
        pill.className = name === picked ? 'pill sel' : 'pill';
        pill.disabled = true;
        pill.textContent = name + ' ';
        const count = document.createElement('em');
        count.textContent = on.size + '/' + known.length;
        pill.append(count);
        filter.append(pill);
      }
      main.append(filter);
    }
    const grid = document.createElement('div');
    grid.className = listed ? 'dgrid list' : 'dgrid';
    const card = document.createElement('div');
    card.className = 'dcard';
    card.innerHTML = '<div class="dtop"><a class="dopen">' +
      '<span class="dicon"><svg class="i"><use href="#i-monitor"></use></svg></span>' +
      '<span class="dname"></span><span class="dhost"></span>' +
      '<span class="dstate"><span class="mdot"></span>Checking…</span></a></div>';
    const counts = new Map();
    for (const { slug } of saved) counts.set(slug, (counts.get(slug) || 0) + 1);
    for (const { id, name, host, slug } of saved) {
      const item = card.cloneNode(true);
      const link = item.querySelector('a');
      link.href = '/screen/' + (counts.get(slug) > 1 ? id : slug);
      item.querySelector('.dname').textContent = name;
      item.querySelector('.dhost').textContent = host;
      // Don't swap the link out from under a finger between down and click.
      link.onpointerdown = () => {
        start.tap = new Promise(resolve => {
          link.addEventListener('click', resolve, { once: true });
          setTimeout(resolve, 600);
        });
      };
      link.onclick = e => {
        if (failed || e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        start.id = id;
        item.querySelector('.dstate').textContent = 'Opening…';
        // A failed or stalled import must still leave a working link.
        const fallback = start.fallback = () => {
          if (start.fallback !== fallback || !link.isConnected || location.pathname !== '/') return;
          delete start.fallback;
          location.assign(link.href);
        };
        setTimeout(fallback, 2500);
      };
      grid.append(item);
    }
    main.append(grid);
    return;
  }
  main.peekHome = null;
  document.documentElement.classList.remove('paired');
  // Never let the browser send pairing fields to the site, even before hydration.
  main.querySelector('.dadd form').addEventListener('submit', e => e.preventDefault());
  // What is typed before the app takes the form over, for it to start from.
  const draft = window.peekDraft = {};
  const inForm = e => e.target.closest && e.target.closest('#devices.static .dadd');
  for (const type of ['pointerdown', 'focusin', 'keydown']) document.addEventListener(type, e => { if (inForm(e)) load(); });
  document.addEventListener('input', e => { if (inForm(e) && e.target.name) draft[e.target.name] = e.target.value; });
  const scan = document.querySelector('#devices.static .scan');
  if (scan && 'BarcodeDetector' in window && navigator.mediaDevices) {
    scan.hidden = false;
    scan.addEventListener('click', () => { draft.scan = true; load(); });
  }
  // The copy button, while the app is not there to do it.
  document.addEventListener('click', e => {
    const button = e.target.closest && e.target.closest('.cmd-copy');
    if (!button || loaded) return;
    navigator.clipboard.writeText(button.parentElement.querySelector('code').textContent).then(() => {
      const icon = button.querySelector('use');
      icon.setAttribute('href', '#i-check');
      setTimeout(() => icon.setAttribute('href', '#i-copy'), 1200);
    }, () => {});
  });
  if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('/sw.js').catch(() => {});
})();
