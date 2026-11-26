/**
 * Connects the DDSR catalog with the Matter bridge:
 *
 * - every catalog change gives a new plan (mapping.ts); each bridged function gets
 *   its endpoint (added at run time when it is new);
 * - each bridged device is watched (ddsr.ts) and its values go to the attributes;
 * - an endpoint whose device is not in the catalog any more (UNREGISTERING, RETIRED,
 *   or gone) gets reachable = false; it stays in the bridge, so Apple Home keeps
 *   the room and the automations. When the device comes back, it is reachable again;
 * - a command from Matter is a DDSR call; after the call the device is read again.
 */
import type { DdsrDevice } from './catalog.ts';
import type { BridgeConfig } from './config.ts';
import type { BridgeCommand, MatterBridge } from './bridge.ts';
import { invoke, watchDevice, type DdsrCatalog, type Log } from './ddsr.ts';
import { levelCall, plan, type BridgedFunction, type Plan, type Values } from './mapping.ts';

interface Watched {
  device: DdsrDevice;
  signature: string;
  handle: { read(): Promise<void>; close(): void };
  /** Last read error; undefined when the last read worked. */
  error?: string;
}

const NOT_IN_CATALOG = 'not in the DDSR catalog (withdrawn or runtime stopped)';

export class BridgeRuntime {
  plan: Plan = { bridged: [], skipped: [] };
  private readonly watched = new Map<string, Watched>();
  private readonly devices = new Map<string, DdsrDevice>();
  private syncing: Promise<void> = Promise.resolve();
  private readonly bridge: MatterBridge;
  private readonly catalog: DdsrCatalog;
  private readonly config: BridgeConfig;
  private readonly fetcher: typeof fetch;
  private readonly log: Log;
  private unlisten?: () => void;

  constructor(options: { bridge: MatterBridge; catalog: DdsrCatalog; config: BridgeConfig; fetcher?: typeof fetch; log?: Log }) {
    this.bridge = options.bridge;
    this.catalog = options.catalog;
    this.config = options.config;
    this.fetcher = options.fetcher ?? fetch;
    this.log = options.log ?? (() => {});
  }

  /** The DDSR call of a Matter command (the CommandSink of the bridge). */
  readonly command = async (fn: BridgedFunction, command: BridgeCommand): Promise<void> => {
    const device = this.devices.get(fn.deviceId);
    if (!device) throw new Error(`${fn.deviceId} is ${NOT_IN_CATALOG}`);
    if (command.kind === 'onOff') {
      this.log(`command ${fn.deviceId}: ${fn.contract}.${command.on ? 'on' : 'off'}`);
      await invoke(device, fn.contract, command.on ? 'on' : 'off', {}, this.fetcher);
    } else {
      if (!fn.levelContract) throw new Error(`${fn.deviceId} has no level`);
      const { operation, args } = levelCall(fn.levelContract, command.level);
      this.log(`command ${fn.deviceId}: ${fn.levelContract}.${operation} ${JSON.stringify(args)}`);
      await invoke(device, fn.levelContract, operation, args, this.fetcher);
    }
    // the runtime may need a moment until its state shows the change
    const w = this.watched.get(fn.deviceId);
    if (w) setTimeout(() => void w.handle.read(), 700).unref?.();
  };

  /** First catalog read and plan; call before bridge.start(), so the endpoints are there at once. */
  async start(): Promise<void> {
    this.unlisten = this.catalog.onChange((devices) => void this.sync(devices));
    await this.catalog.start();
    await this.syncing;
  }

  /** Applies a catalog (serialised). */
  sync(devices: DdsrDevice[]): Promise<void> {
    this.syncing = this.syncing.then(() => this.syncOnce(devices)).catch((error) => this.log(`sync: ${(error as Error).message}`));
    return this.syncing;
  }

  private async syncOnce(devices: DdsrDevice[]): Promise<void> {
    this.plan = plan(devices, this.config);
    this.devices.clear();
    for (const d of devices) this.devices.set(d.id, d);
    const byDevice = new Map<string, BridgedFunction[]>();
    for (const fn of this.plan.bridged) {
      await this.bridge.ensure(fn);
      byDevice.set(fn.deviceId, [...(byDevice.get(fn.deviceId) ?? []), fn]);
    }
    // devices that went away, or are not bridged any more: stop watching, not reachable
    for (const [id, w] of this.watched) {
      if (byDevice.has(id)) continue;
      w.handle.close();
      this.watched.delete(id);
    }
    for (const entry of this.bridge.endpoints.values()) {
      if (!byDevice.has(entry.fn.deviceId)) await this.bridge.setReachable(entry.fn.key, false, NOT_IN_CATALOG);
    }
    for (const [id, functions] of byDevice) {
      const device = this.devices.get(id)!;
      const contracts = [...new Set(functions.flatMap((f) => [f.contract, f.levelContract, f.batteryContract].filter(Boolean) as string[]))];
      const signature = JSON.stringify([contracts, device.operations.map((o) => [o.contract, o.operation, o.method, o.url])]);
      const before = this.watched.get(id);
      if (before && before.signature === signature) { before.device = device; continue; }
      before?.handle.close();
      const w: Watched = { device, signature, handle: undefined as any };
      w.handle = watchDevice(device, contracts, {
        pollMs: this.config.pollMs, fetcher: this.fetcher, log: this.log,
        onValues: (contract, values) => void this.applyValues(functions, contract, values, w),
        onHealth: (error) => {
          w.error = error;
          if (error) this.log(`${id}: read failed: ${error}`);
          for (const f of functions) void this.bridge.setReachable(f.key, !error, error).catch(() => {});
        },
      });
      this.watched.set(id, w);
      void w.handle.read();
    }
  }

  private async applyValues(functions: BridgedFunction[], contract: string, values: Values, w: Watched): Promise<void> {
    for (const f of functions) {
      if (![f.contract, f.levelContract, f.batteryContract].includes(contract)) continue;
      try {
        await this.bridge.apply(f.key, values);
        if (values.online !== undefined || !w.error) {
          await this.bridge.setReachable(f.key, values.online !== false, values.online === false ? 'the runtime says: offline' : undefined);
        }
      } catch (error) {
        this.log(`${f.key}: values not set: ${(error as Error).message}`);
      }
    }
  }

  /** Reads all watched devices now (tests, status page). */
  async readAll(): Promise<void> {
    await Promise.all([...this.watched.values()].map((w) => w.handle.read()));
  }

  close(): void {
    this.unlisten?.();
    this.catalog.close();
    for (const w of this.watched.values()) w.handle.close();
    this.watched.clear();
  }
}
