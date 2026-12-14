export const settings: Readonly<Record<string, string | boolean | string[]>>;
export const dataDir: string | undefined;
export const viewOnly: boolean;
export function publish(event: { t: string; [key: string]: unknown }): Promise<void>;
export type BinarySource = Uint8Array | (() => Uint8Array | Promise<Uint8Array>);
/** Send bytes to open app pages. A source is lazy when no app is open. */
export function publishBinary(source: BinarySource): Promise<number>;
/** Redraw open Stats views and app snapshots after a timer or external event. */
export function refresh(): Promise<void>;
export function log(line: unknown): Promise<void>;
export function text(value: unknown): { kind: 'text'; text: string };
export type ButtonOptions = {
  active?: boolean; disabled?: string; icon?: string; confirm?: string; note?: string;
  style?: 'primary';
};
export function button(label: string, action: string, args?: unknown, options?: ButtonOptions): {
  kind: 'button'; label: string; do: { t: string; args?: unknown };
} & ButtonOptions;
export function openApp(label: string, route?: string): {
  kind: 'open'; label: string; route?: string;
};
export function offer(path: string, name?: string): { path: string; name?: string };

export type Item =
  | (ReturnType<typeof text> & { tone?: 'hint' | 'error'; busy?: boolean })
  | ReturnType<typeof button>
  | { kind: 'open'; label: string; route?: string }
  | { kind: 'thumbnail'; jpeg: string; alt: string }
  | { kind: 'tiles'; tiles: { label: string; value: string }[] }
  | { kind: 'meters'; meters: { label: string; fraction: number; text: string }[] };
export type View = Item[] | {
  items: Item[]; title?: string; aside?: string; again?: number; record?: unknown;
};
type Async<T> = T | Promise<T>;
type Handler = (args: unknown) => unknown;
export type RemoteEffect = 'read' | 'write';
/** The temporary path is valid only during the operation. Never use name as a path. */
export type ReceivedFile = Readonly<{ name: string; size: number; path: string }>;
export type RemoteOperation = { label: string } & (
  | { effect: RemoteEffect; file?: false; run: (args: unknown) => Async<unknown> }
  | { effect: 'write'; file: true; run: (args: unknown, file: ReceivedFile) => Async<unknown> }
);
export type Remote = {
  contract: string;
  operations: Record<string, RemoteOperation>;
};
export type Plugin = {
  card?: () => Async<View>;
  stats?: () => Async<View>;
  toolbar?: () => Async<View>;
  app?: {
    directory?: string;
    snapshot?: () => Async<{ t: string; [key: string]: unknown }>;
    onBinary?: (data: Uint8Array) => Async<Uint8Array | { t: string; [key: string]: unknown } | void>;
  };
  actions?: Record<string, Handler>;
  queries?: Record<string, Handler>;
  remote?: Remote;
  onScreen?: (state: 'active' | 'idle') => Async<void>;
  onShutdown?: () => Async<void>;
};
export function definePlugin(plugin: Plugin): Promise<void>;
