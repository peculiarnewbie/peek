import { button, definePlugin, openApp, settings, text, viewOnly } from './peek.mjs';

// Simulate a queue in memory. No shell commands or persistent changes.
const queue = ['Build thumbnails', 'Index photos', 'Export contact sheet'];
const completed = [];
const next = () => button('Run next', 'run', undefined, {
  icon: 'play', note: queue[0], disabled: queue.length ? undefined : 'Queue empty',
});
const card = () => [
  text(`${queue.length} jobs waiting`), openApp('Review queue', 'queue'),
  ...(queue.length ? [next()] : []),
];

await definePlugin({
  card, stats: card,
  toolbar: () => [next()],
  app: { snapshot: () => ({ t: 'jobs', queue, completed, viewOnly, label: settings.label }) },
  actions: {
    run() {
      if (queue.length) completed.unshift(queue.shift());
    },
  },
});
