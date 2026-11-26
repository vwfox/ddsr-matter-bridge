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
 *
 * A function from a device mapping (profile) is evaluated through its compiled mapping
 * (cwm/mapping-model.ts: stateOf, commandCall). A function of the fixed table (fallback)
 * uses mapping.ts extract and levelCall.
 */
import type { DdsrDevice } from './catalog.ts';
import type { BridgeConfig } from './config.ts';
import type { BridgeCommand, MatterBridge } from './bridge.ts';
import { commandCall, stateOf } from './cwm/mapping-model.ts';
import { invoke, unwrapState, watchDevice, type DdsrCatalog, type Log } from './ddsr.ts';
import { extract, levelCall, plan, type BridgedFunction, type Plan } from './mapping.ts';
import type { ProfileSet } from './profiles.ts';

interface Watched {
  device: DdsrDevice;
  signature: string;
  handle: { read(): Promise<void>; close(): void };
  /** Last read error; undefined when the last read worked. */
  error?: string;
}

const NOT_IN_CATALOG = 'not in the DDSR catalog (withdrawn or runtime stopped)';

export class BridgeRuntime {
  plan: Plan = { bridged: [], skipped: [], fallback: [] };
  readonly profiles?: ProfileSet;
  private reportedFallback = '';
  private readonly watched = new Map<string, Watched>();
  private readonly devices = new Map<string, DdsrDevice>();
  private syncing: Promise<void> = Promise.resolve();
  private readonly bridge: MatterBridge;
  private readonly catalog: DdsrCatalog;
  private readonly config: BridgeConfig;
  private readonly fetcher: typeof fetch;
  private readonly log: Log;
  private unlisten?: () => void;

  constructor(options: { bridge: MatterBridge; catalog: DdsrCatalog; config: BridgeConfig; profiles?: ProfileSet; fetcher?: typeof fetch; log?: Log }) {
    this.bridge = options.bridge;
    this.profiles = options.profiles;
    this.catalog = options.catalog;
    this.config = options.config;
    this.fetcher = options.fetcher ?? fetch;
    this.log = options.log ?? (() => {});
  }

  /** The DDSR call of a Matter command (the CommandSink of the bridge). */
  readonly command = async (fn: BridgedFunction, command: BridgeCommand): Promise<void> => {
    const device = this.devices.get(fn.deviceId);
    if (!device) throw new Error(`${fn.deviceId} is ${NOT_IN_CATALOG}`);
    let call: { contract: string; operation: string; args: Record<string, unknown> } | undefined;
    if (fn.mapping) {
      call = commandCall(fn.mapping, command.cluster, command.command, command.fields);
      if (!call) throw new Error(`the device mapping ${fn.mapping.name} maps no command ${command.cluster}.${command.command}`);
    } else if (command.cluster === 'OnOff' && (command.command === 'on' || command.command === 'off')) {
      call = { contract: fn.contract, operation: command.command, args: {} };
    } else if (command.cluster === 'LevelControl' && fn.levelContract) {
      call = { contract: fn.levelContract, ...levelCall(fn.levelContract, Number(command.fields.level)) };
    }
    if (!call) throw new Error(`${fn.deviceId}: no DDSR operation for ${command.cluster}.${command.command}`);
    this.log(`command ${fn.deviceId}: ${call.contract}.${call.operation} ${JSON.stringify(call.args)}`);
    await invoke(device, call.contract, call.operation, call.args, this.fetcher);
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
    if (this.profiles) await this.profiles.update(devices);
    this.plan = plan(devices, this.config, this.profiles?.mappings);
    const fallback = this.plan.fallback.join(', ');
    if (fallback && fallback !== this.reportedFallback) this.log(`mapping: no profile maps ${fallback}: fixed table (fallback)`);
    this.reportedFallback = fallback;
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
        onState: (contract, answer) => void this.applyState(functions, contract, answer, w),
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

  private async applyState(functions: BridgedFunction[], contract: string, answer: unknown, w: Watched): Promise<void> {
    const state = unwrapState(answer);
    // reachability from the runtime: "online" (Shelly state, Matter runtime) or "available" (false only)
    const raw = state.online ?? (answer as any)?.online;
    const online = raw === false || state.available === false ? false : raw === true ? true : undefined;
    for (const f of functions) {
      if (![f.contract, f.levelContract, f.batteryContract].includes(contract)) continue;
      try {
        if (f.mapping) await this.bridge.applyPatch(f.key, stateOf(f.mapping, contract, state));
        else await this.bridge.apply(f.key, extract(contract, answer));
        if (online !== undefined || !w.error) {
          await this.bridge.setReachable(f.key, online !== false, online === false ? 'the runtime says: offline' : undefined);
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
