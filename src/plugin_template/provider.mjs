import { definePlugin, settings, viewOnly, text, button } from './peek.mjs';

const label = settings.label ?? 'Count';
let count = 0;

const card = () => [text(`${label}: ${count}`), button('Increment', 'increment')];

await definePlugin({
  card,
  stats: card,
  app: { snapshot: () => ({ t: 'counter', label, count, viewOnly }) },
  actions: { increment() { count++; } },
  queries: {
    echo(value) { return typeof value === 'string' ? value.slice(0, 500) : ''; },
  },
});
