// Peek owns the machine and provider parts of the address. An app can select
// one public, opaque segment inside its own page, or return to its root.
export const isRoute = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9_-]{1,96}$/.test(value);

export const isProvider = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z0-9-]{1,32}$/.test(value);

export function screenParts(path: string) {
  if (!path.startsWith('/screen/')) return [];
  const [machine, name, route, ...extra] = path.slice('/screen/'.length).replace(/\/$/, '').split('/');
  if (!machine) return [];
  if (name === undefined) return [machine];
  if (!isProvider(name)) return [];
  return !extra.length && isRoute(route) ? [machine, name, route] : [machine, name];
}

export type PageNavigation =
  | { to: 'route'; route: string | null; replace: boolean }
  | { to: 'settings' | 'screen' };

/** No caller-supplied provider, machine, URL or action. */
export function pageNavigation(message: unknown): PageNavigation | null {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return null;
  const { t, to, route, replace } = message as Record<string, unknown>;
  if (t !== 'peek-navigate') return null;
  if ((to === 'screen' || to === 'settings') && Object.keys(message).length === 2) return { to };
  if (to === 'route' && (route === null || isRoute(route)) && typeof replace === 'boolean' &&
      Object.keys(message).length === 4) return { to, route, replace };
  return null;
}
