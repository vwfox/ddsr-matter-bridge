/**
 * The DDSR side of the bridge: the catalog of the broker, the registry events,
 * the state of the devices and the operation calls.
 *
 * - Catalog: read at start, again after each registry event (GET <broker>/events,
 *   Server-Sent Events) and at a fixed interval (a broker without events, or an
 *   event that did not come).
 * - State of a device: getState of each bridged contract. A contract with the
 *   operation stateChanges (BROADCAST, served as SSE by the Matter runtime) is
 *   watched: each value event makes the bridge read getState again. Contracts
 *   without stateChanges (Zigbee and Shelly runtimes) are read at the poll interval.
 */
import { callOperation, fetchCatalog, operationOf, type DdsrDevice, type DdsrOperation } from './catalog.ts';
import { extract, type Values } from './mapping.ts';

export type Log = (line: string) => void;

/** One Server-Sent Event. */
export interface SseEvent { event: string; data: string }

/**
 * Reads a Server-Sent Events stream with fetch until close() or the end of the
 * stream. onEvent gets each event; comments (": keepalive") are dropped.
 */
export function openSse(url: string, handlers: { onOpen?: () => void; onEvent: (e: SseEvent) => void; onEnd: (error?: Error) => void },
  fetcher: typeof fetch = fetch): { close(): void } {
  const abort = new AbortController();
  let ended = false;
  const end = (error?: Error) => {
    if (ended) return;
    ended = true;
    handlers.onEnd(error);
  };
  (async () => {
    const response = await fetcher(url, { headers: { accept: 'text/event-stream' }, signal: abort.signal });
    if (!response.ok || !response.body) throw new Error(`GET ${url}: HTTP ${response.status}`);
    handlers.onOpen?.();
    const decoder = new TextDecoder();
    let buffer = '';
    let event = 'message';
    let data: string[] = [];
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      let newline: number;
      while ((newline = buffer.search(/\r?\n/)) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + (buffer[newline] === '\r' ? 2 : 1));
        if (line === '') {
          if (data.length || event !== 'message') handlers.onEvent({ event, data: data.join('\n') });
          event = 'message';
          data = [];
        } else if (line.startsWith(':')) {
          // comment (keepalive)
        } else {
          const colon = line.indexOf(':');
          const field = colon < 0 ? line : line.slice(0, colon);
          const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
          if (field === 'event') event = value;
          else if (field === 'data') data.push(value);
        }
      }
    }
  })().then(() => end(), (error) => end(abort.signal.aborted ? undefined : error as Error));
  return { close: () => { abort.abort(); end(); } };
}

/** A registry event: its type and the implementation ids in it (read from the XMI or JSON text). */
export function registryEvent(data: string): { type: string; ids: string[] } {
  const type = /\btype="([A-Z_]+)"/.exec(data)?.[1] ?? /"type"\s*:\s*"([A-Z_]+)"/.exec(data)?.[1] ?? 'UNSPECIFIED';
  const ids = [...new Set([...data.matchAll(/implementationId(?:="|"\s*:\s*")([^"]+)"/g)].map((m) => m[1]))];
  return { type, ids };
}

/** Registry event types after which an implementation is gone. */
export const GONE = new Set(['UNREGISTERING', 'RETIRED', 'MODIFIED_ENDMATCH']);

export interface DdsrSourceOptions {
  /** Broker REST root, e.g. http://192.168.60.106:8887/ddsr/rest */
  broker: string;
  /** Catalog read interval in ms (default 60 s). */
  catalogMs?: number;
  /** Listen to the registry events (default true). */
  events?: boolean;
  fetcher?: typeof fetch;
  log?: Log;
}

/** The catalog of the broker, kept current. */
export class DdsrCatalog {
  devices: DdsrDevice[] = [];
  /** Ids that a registry event withdrew; the catalog can still list them for a short time. */
  readonly withdrawn = new Set<string>();
  lastRead?: string;
  lastError?: string;
  private readonly listeners = new Set<(devices: DdsrDevice[]) => void>();
  private readonly options: DdsrSourceOptions;
  private timer?: ReturnType<typeof setInterval>;
  private retry?: ReturnType<typeof setTimeout>;
  private later = new Set<ReturnType<typeof setTimeout>>();
  private events?: { close(): void };
  private running: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(options: DdsrSourceOptions) {
    this.options = options;
  }

  private get log(): Log { return this.options.log ?? (() => {}); }

  onChange(listener: (devices: DdsrDevice[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Reads the catalog once (serialised); the listeners get the devices that are not withdrawn. */
  refresh(): Promise<void> {
    this.running = this.running.then(async () => {
      if (this.closed) return;
      try {
        const devices = await fetchCatalog(this.options.broker, this.options.fetcher);
        this.devices = devices.filter((d) => !this.withdrawn.has(d.id));
        this.lastRead = new Date().toISOString();
        this.lastError = undefined;
      } catch (error) {
        this.lastError = (error as Error).message;
        this.log(`catalog: ${this.lastError}`);
        return;
      }
      for (const l of this.listeners) {
        try { l(this.devices); } catch (error) { this.log(`catalog listener: ${(error as Error).message}`); }
      }
    });
    return this.running;
  }

  async start(): Promise<void> {
    await this.refresh();
    this.timer = setInterval(() => void this.refresh(), this.options.catalogMs ?? 60_000);
    if (this.options.events !== false) this.watchEvents();
  }

  private watchEvents(): void {
    if (this.closed) return;
    const url = `${this.options.broker.replace(/\/+$/, '')}/events/`;
    this.events = openSse(url, {
      // a new connection: events may be lost in between, so read the catalog again
      onOpen: () => { this.log('registry events: connected'); void this.refresh(); },
      onEvent: (e) => {
        if (!e.data) return;
        const { type, ids } = registryEvent(e.data);
        this.log(`registry event ${type} ${ids.join(', ')}`);
        if (GONE.has(type)) for (const id of ids) this.withdrawn.add(id);
        else for (const id of ids) this.withdrawn.delete(id);
        void this.refresh();
        // the catalog can lag behind the event: read it again shortly after
        for (const ms of [1000, 4000]) {
          const t = setTimeout(() => { this.later.delete(t); void this.refresh(); }, ms);
          this.later.add(t);
        }
      },
      onEnd: (error) => {
        if (this.closed) return;
        this.log(`registry events: ended${error ? ` (${error.message})` : ''}, reconnect in 10 s`);
        this.retry = setTimeout(() => this.watchEvents(), 10_000);
      },
    }, this.options.fetcher);
  }

  close(): void {
    this.closed = true;
    clearInterval(this.timer);
    clearTimeout(this.retry);
    for (const t of this.later) clearTimeout(t);
    this.events?.close();
  }
}

/** Reads the getState answer of one contract of a device (as the runtime sends it). */
export async function readState(device: DdsrDevice, contract: string, fetcher: typeof fetch = fetch): Promise<unknown> {
  const op = operationOf(device, contract, 'getState');
  if (!op) throw new Error(`${device.id} has no ${contract}.getState`);
  return callOperation(op, {}, fetcher);
}

/** Reads the getState of one contract of a device and gives the values of the fixed table. */
export async function readContract(device: DdsrDevice, contract: string, fetcher: typeof fetch = fetch): Promise<Values> {
  return extract(contract, await readState(device, contract, fetcher));
}

/**
 * The state object of a getState answer: the Zigbee and Shelly runtimes wrap it
 * ({model, capabilities, operations, state: {...}}), the Matter runtime does not.
 * The paths of the device mappings start at this object (an instance of the contract class).
 */
export function unwrapState(answer: unknown): Record<string, unknown> {
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) return {};
  const a = answer as Record<string, unknown>;
  const inner = a.state;
  if (inner && typeof inner === 'object' && !Array.isArray(inner) && ('capabilities' in a || 'operations' in a || 'model' in a)) return inner as Record<string, unknown>;
  return a;
}

/** Calls contract.operation on a device. */
export async function invoke(device: DdsrDevice, contract: string, operation: string, args: Record<string, unknown>, fetcher: typeof fetch = fetch): Promise<unknown> {
  const op = operationOf(device, contract, operation);
  if (!op) throw new Error(`${device.id} has no REST call for ${contract}.${operation}`);
  return callOperation(op, args, fetcher);
}

/** The stateChanges operation of a contract (BROADCAST over GET), when the device offers it. */
export function stateChangesOf(device: DdsrDevice, contract: string): DdsrOperation | undefined {
  const op = operationOf(device, contract, 'stateChanges');
  return op && op.method === 'GET' && (op.delivery === 'BROADCAST' || op.delivery === 'STREAM') ? op : undefined;
}

export interface WatchOptions {
  pollMs: number;
  fetcher?: typeof fetch;
  log?: Log;
  /** The getState answer of a contract after a read. */
  onState: (contract: string, answer: unknown) => void;
  /** A read failed (the device does not answer its runtime) or worked again (error undefined). */
  onHealth: (error?: string) => void;
}

/**
 * Watches the contracts of one device: SSE where it has stateChanges, else polling.
 * Every value event makes a getState read (coalesced). Returns a handle with read()
 * (read all contracts now) and close().
 */
export function watchDevice(device: DdsrDevice, contracts: string[], options: WatchOptions): { read(): Promise<void>; close(): void } {
  const fetcher = options.fetcher ?? fetch;
  const log = options.log ?? (() => {});
  let closed = false;
  const streams = new Set<{ close(): void }>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const pending = new Map<string, Promise<void>>();
  let failing = false;

  const readOne = (contract: string): Promise<void> => {
    const running = pending.get(contract);
    if (running) return running;
    const p = readState(device, contract, fetcher)
      .then((answer) => {
        if (closed) return;
        if (failing) { failing = false; options.onHealth(undefined); }
        options.onState(contract, answer);
      })
      .catch((error) => {
        if (closed) return;
        failing = true;
        options.onHealth((error as Error).message);
      })
      .finally(() => pending.delete(contract));
    pending.set(contract, p);
    return p;
  };
  const readAll = async () => { await Promise.all(contracts.map(readOne)); };

  const polled = contracts.filter((c) => !stateChangesOf(device, c));
  const streamed = contracts.filter((c) => stateChangesOf(device, c));
  const poll = polled.length ? setInterval(() => { for (const c of polled) void readOne(c); }, options.pollMs) : undefined;

  const subscribe = (contract: string) => {
    if (closed) return;
    const op = stateChangesOf(device, contract)!;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stream = openSse(op.url, {
      onEvent: (e) => {
        if (e.event !== 'value' && e.event !== 'message') return;
        if (timer) return;
        timer = setTimeout(() => { timer = undefined; void readOne(contract); }, 50);
      },
      onEnd: (error) => {
        streams.delete(stream);
        if (closed) return;
        clearTimeout(timer);
        log(`${device.id} ${contract}.stateChanges ended${error ? ` (${error.message})` : ''}, reconnect in 10 s`);
        void readOne(contract);
        const t = setTimeout(() => { timers.delete(t); subscribe(contract); }, 10_000);
        timers.add(t);
      },
    }, fetcher);
    streams.add(stream);
  };
  for (const c of streamed) subscribe(c);

  return {
    read: readAll,
    close: () => {
      closed = true;
      if (poll) clearInterval(poll);
      for (const t of timers) clearTimeout(t);
      for (const s of streams) s.close();
    },
  };
}
