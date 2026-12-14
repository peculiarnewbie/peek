// Include this declaration in your page project. The machine serves the module.
declare module '*/p/_sdk.js' {
  export type Capabilities = { client: 'hosted' | 'direct'; features: string[] };
  export type PageContext = { route: string | null; visible: boolean; viewOnly: boolean | null };
  export type FileOffer = { t: 'file'; url: string; name: string; size: number; ref?: unknown };
  export type Options = { timeoutMs?: number; signal?: AbortSignal };
  type Methods<T> = { [K in keyof T]: (args: never) => unknown };
  type Invoke<M extends Methods<M>> = <K extends keyof M & string>(
    method: K, ...args: Parameters<M[K]> extends [] ? [args?: undefined, options?: Options] : [...Parameters<M[K]>, options?: Options]
  ) => Promise<Awaited<ReturnType<M[K]>>>;

  export function connect<
    Events extends { [K in keyof Events]: object } = Record<string, Record<string, unknown>>,
    Actions extends Methods<Actions> = Record<string, (args?: unknown) => unknown>,
    Queries extends Methods<Queries> = Record<string, (args?: unknown) => unknown>,
  >(callbacks?: {
    onOpen?(event: Event): void;
    onClose?(event: CloseEvent): void;
    onJson?(message: unknown): void;
    onBinary?(data: ArrayBuffer): void;
    onFile?(file: FileOffer): void;
    onTheme?(vars: Record<string, string>): void;
    onCapabilities?(capabilities: Capabilities): void;
    onContext?(context: PageContext): void;
  }): {
    readonly capabilities: Capabilities | null;
    readonly context: PageContext | null;
    pickMachine(operation: string, options?: Options): Promise<string>;
    invokeMachine<Reply = unknown>(handle: string, args?: unknown, options?: Options & { file?: File }): Promise<Reply>;
    setRoute(route: string | null, options?: { replace?: boolean }): boolean;
    openSettings(): boolean;
    returnToScreen(): boolean;
    send(message: unknown): boolean;
    sendBinary(data: ArrayBuffer | ArrayBufferView | Blob): boolean;
    request<Reply = unknown>(message: object, options?: Options): Promise<Reply>;
    call: Invoke<Actions>;
    query: Invoke<Queries>;
    subscribe<K extends keyof Events & string>(type: K, listener: (msg: Events[K] & { t: K }) => void): () => void;
    notifyChanged(): void;
    close(): void;
  };
}
