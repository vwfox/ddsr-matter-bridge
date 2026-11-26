/**
 * The Matter side of the bridge: one matter.js ServerNode (device type Aggregator)
 * with one bridged endpoint per BridgedFunction (see mapping.ts).
 *
 * - A command from a Matter controller (Apple Home: on, off, level) goes to the
 *   CommandSink first (the DDSR call). Only when the call is done does the bridge
 *   change the Matter attribute. When the call fails, the controller gets the
 *   status FAILURE and the attribute stays.
 * - apply() writes values that came from DDSR to the attributes (no command, so
 *   no call back to DDSR).
 * - setReachable() writes BridgedDeviceBasicInformation.reachable (matter.js sends
 *   the event ReachableChanged).
 * - Endpoints can be added while the node runs. The endpoint ids are stable, so
 *   matter.js keeps the endpoint numbers in its storage across restarts.
 */
import { Endpoint, Environment, ServerNode, VendorId } from '@matter/main';
import { BridgedDeviceBasicInformationServer } from '@matter/main/behaviors/bridged-device-basic-information';
import { PowerSourceServer } from '@matter/main/behaviors/power-source';
import { PowerSource } from '@matter/main/clusters/power-source';
import { ContactSensorDevice } from '@matter/main/devices/contact-sensor';
import { DimmableLightDevice, DimmableLightRequirements } from '@matter/main/devices/dimmable-light';
import { HumiditySensorDevice } from '@matter/main/devices/humidity-sensor';
import { LightSensorDevice } from '@matter/main/devices/light-sensor';
import { OccupancySensorDevice, OccupancySensorRequirements } from '@matter/main/devices/occupancy-sensor';
import { OnOffLightDevice, OnOffLightRequirements } from '@matter/main/devices/on-off-light';
import { OnOffPlugInUnitDevice, OnOffPlugInUnitRequirements } from '@matter/main/devices/on-off-plug-in-unit';
import { TemperatureSensorDevice } from '@matter/main/devices/temperature-sensor';
import { AggregatorEndpoint } from '@matter/main/endpoints/aggregator';
import { DeviceCommissioner } from '@matter/main/protocol';
import { Status, StatusResponseError } from '@matter/main/types';
import type { BridgedFunction, Values } from './mapping.ts';
import { truncateUtf8 } from './mapping.ts';

/** A command from a Matter controller, as the bridge sends it to DDSR. */
/**
 * A command from a Matter controller: cluster and command (Matter names, the command in
 * camel case as resource.matter has it) and the command fields.
 */
export interface BridgeCommand { cluster: string; command: string; fields: Record<string, unknown> }

/** Does the DDSR call of a command; throws when it fails. */
export type CommandSink = (fn: BridgedFunction, command: BridgeCommand) => Promise<void>;

/** The CommandSink of each endpoint (the behaviors find it through their endpoint). */
const sinks = new WeakMap<object, { fn: BridgedFunction; sink: CommandSink }>();

async function send(endpoint: object, command: BridgeCommand): Promise<void> {
  const target = sinks.get(endpoint);
  if (!target) throw new StatusResponseError('the endpoint has no DDSR device', Status.Failure);
  try {
    await target.sink(target.fn, command);
  } catch (error) {
    throw new StatusResponseError(`DDSR call failed: ${(error as Error).message}`, Status.Failure);
  }
}

/** On/off of a plug: the DDSR call first, then the attribute. toggle() uses on() and off(). */
class DdsrPlugOnOffServer extends OnOffPlugInUnitRequirements.OnOffServer {
  override async on() {
    await send(this.endpoint, { cluster: 'OnOff', command: 'on', fields: {} });
    await super.on();
  }

  override async off() {
    await send(this.endpoint, { cluster: 'OnOff', command: 'off', fields: {} });
    await super.off();
  }
}

/** On/off of a light (feature Lighting). */
class DdsrLightOnOffServer extends OnOffLightRequirements.OnOffServer {
  override async on() {
    await send(this.endpoint, { cluster: 'OnOff', command: 'on', fields: {} });
    await super.on();
  }

  override async off() {
    await send(this.endpoint, { cluster: 'OnOff', command: 'off', fields: {} });
    await super.off();
  }
}

/**
 * The level of a dimmable light. moveToLevel and moveToLevelWithOnOff come here; the
 * level goes to DDSR at once (no transition in the bridge, the device does its own).
 */
class DdsrLevelControlServer extends DimmableLightRequirements.LevelControlServer {
  override async moveToLevelLogic(level: number, transitionTime: number | null, withOnOff: boolean) {
    await send(this.endpoint, {
      cluster: 'LevelControl', command: withOnOff ? 'moveToLevelWithOnOff' : 'moveToLevel', fields: { level, transitionTime: transitionTime ?? 0 },
    });
    this.state.currentLevel = level;
    if (withOnOff) {
      const onOff = this.agent.get(DdsrLightOnOffServer);
      onOff.state.onOff = level > (this.state.minLevel ?? 1);
    }
  }
}

/** Occupancy from a PIR sensor (the cluster needs a feature since revision 5). */
const PirOccupancyServer = OccupancySensorRequirements.OccupancySensingServer.with('PassiveInfrared');

const BatteryServer = PowerSourceServer.with(PowerSource.Feature.Battery);

/** The matter.js endpoint type of a function. */
function endpointType(fn: BridgedFunction) {
  const withBattery = <T extends { with: (...b: any[]) => any }>(type: T) =>
    (fn.batteryContract ? type.with(BridgedDeviceBasicInformationServer, BatteryServer) : type.with(BridgedDeviceBasicInformationServer));
  switch (fn.type) {
    case 'plug': return withBattery(OnOffPlugInUnitDevice.with(DdsrPlugOnOffServer));
    case 'light': return withBattery(OnOffLightDevice.with(DdsrLightOnOffServer));
    case 'dimmable': return withBattery(DimmableLightDevice.with(DdsrLightOnOffServer, DdsrLevelControlServer));
    case 'temperature': return withBattery(TemperatureSensorDevice);
    case 'humidity': return withBattery(HumiditySensorDevice);
    case 'contact': return withBattery(ContactSensorDevice);
    case 'occupancy': return withBattery(OccupancySensorDevice.with(PirOccupancyServer));
    case 'illuminance': return withBattery(LightSensorDevice);
  }
}

/** The attribute values of a function for its Values (only the values that are set). */
function attributes(fn: BridgedFunction, v: Values): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  switch (fn.type) {
    case 'plug': case 'light':
      if (v.onOff !== undefined) out.onOff = { onOff: v.onOff };
      break;
    case 'dimmable':
      if (v.onOff !== undefined) out.onOff = { onOff: v.onOff };
      if (v.level !== undefined) out.levelControl = { currentLevel: v.level };
      break;
    case 'temperature':
      if (v.temperature !== undefined) out.temperatureMeasurement = { measuredValue: v.temperature };
      break;
    case 'humidity':
      if (v.humidity !== undefined) out.relativeHumidityMeasurement = { measuredValue: v.humidity };
      break;
    case 'contact':
      if (v.contact !== undefined) out.booleanState = { stateValue: v.contact };
      break;
    case 'occupancy':
      if (v.occupied !== undefined) out.occupancySensing = { occupancy: { occupied: v.occupied } };
      break;
    case 'illuminance':
      if (v.illuminance !== undefined) out.illuminanceMeasurement = { measuredValue: v.illuminance };
      break;
  }
  if (fn.batteryContract && v.battery !== undefined) {
    out.powerSource = {
      batPercentRemaining: v.battery,
      batChargeLevel: v.battery < 20 ? PowerSource.BatChargeLevel.Critical : v.battery < 40 ? PowerSource.BatChargeLevel.Warning : PowerSource.BatChargeLevel.Ok,
    };
  }
  return out;
}

/** The values of the status page (mapping.ts Values) for an attribute patch. */
export function valuesOfPatch(p: Record<string, Record<string, any>>): Values {
  const v: Values = {};
  if (p.onOff?.onOff !== undefined) v.onOff = p.onOff.onOff;
  if (p.levelControl?.currentLevel !== undefined) v.level = p.levelControl.currentLevel;
  if (p.temperatureMeasurement?.measuredValue !== undefined) v.temperature = p.temperatureMeasurement.measuredValue;
  if (p.relativeHumidityMeasurement?.measuredValue !== undefined) v.humidity = p.relativeHumidityMeasurement.measuredValue;
  if (p.booleanState?.stateValue !== undefined) v.contact = p.booleanState.stateValue;
  if (p.occupancySensing?.occupancy !== undefined) v.occupied = !!p.occupancySensing.occupancy?.occupied;
  if (p.illuminanceMeasurement?.measuredValue !== undefined) v.illuminance = p.illuminanceMeasurement.measuredValue;
  if (p.powerSource?.batPercentRemaining !== undefined) v.battery = p.powerSource.batPercentRemaining;
  return v;
}

export interface BridgeOptions {
  /** Directory of the matter.js storage (fabric, endpoint numbers). */
  storagePath: string;
  /** Name of the node in the storage. */
  storeId?: string;
  /** UDP port of Matter (default 5541; the Matter controller on the Pi uses 5540). */
  port: number;
  passcode: number;
  discriminator: number;
  /** mDNS network interface, e.g. eth0.60; all interfaces when not set. */
  netInterface?: string;
  /** Name of the bridge in Apple Home. */
  name?: string;
  serialNumber: string;
  /** BasicInformation.uniqueId: random, made once and kept in the data directory. */
  uniqueId: string;
  vendorId?: number;
  productId?: number;
}

export interface BridgedEndpoint {
  fn: BridgedFunction;
  endpoint: Endpoint;
  values: Values;
  reachable: boolean;
  /** Last error of a DDSR read or call. */
  error?: string;
  updated?: string;
}

export class MatterBridge {
  server!: ServerNode;
  private aggregator!: Endpoint;
  readonly endpoints = new Map<string, BridgedEndpoint>();
  private readonly options: BridgeOptions;
  private readonly sink: CommandSink;

  constructor(options: BridgeOptions, sink: CommandSink) {
    this.options = options;
    this.sink = sink;
  }

  /** Creates the node. Add the first endpoints before start(), so they are in the first announcement. */
  async create(): Promise<void> {
    const o = this.options;
    const environment = new Environment(o.storeId ?? 'ddsr-bridge', Environment.default);
    environment.vars.set('storage.path', o.storagePath);
    if (o.netInterface) environment.vars.set('mdns.networkInterface', o.netInterface);
    const name = truncateUtf8(o.name ?? 'DDSR Bridge', 32);
    this.server = await ServerNode.create({
      id: o.storeId ?? 'ddsr-bridge',
      environment,
      network: { port: o.port },
      commissioning: { passcode: o.passcode, discriminator: o.discriminator },
      productDescription: { name, deviceType: AggregatorEndpoint.deviceType },
      basicInformation: {
        vendorName: 'DDSR', vendorId: VendorId(o.vendorId ?? 0xfff1), nodeLabel: name,
        productName: 'DDSR Matter Bridge', productLabel: 'Matter Bridge', productId: o.productId ?? 0x8000,
        serialNumber: o.serialNumber, uniqueId: o.uniqueId, hardwareVersion: 1, softwareVersion: 1,
      },
    });
    this.aggregator = new Endpoint(AggregatorEndpoint, { id: 'aggregator' });
    await this.server.add(this.aggregator);
  }

  async start(): Promise<void> {
    await this.server.start();
  }

  /** Adds the endpoint of a function, or updates its name. Works before and after start(). */
  async ensure(fn: BridgedFunction): Promise<BridgedEndpoint> {
    const known = this.endpoints.get(fn.key);
    if (known) {
      if (known.fn.name !== fn.name) {
        await known.endpoint.set({ bridgedDeviceBasicInformation: { nodeLabel: fn.name } } as any);
      }
      known.fn = fn;
      sinks.set(known.endpoint, { fn, sink: this.sink });
      return known;
    }
    const type = endpointType(fn) as any;
    const options: Record<string, unknown> = {
      id: fn.key,
      bridgedDeviceBasicInformation: {
        nodeLabel: fn.name, productName: `Bridged ${fn.type}`, productLabel: fn.name,
        vendorName: 'DDSR', serialNumber: fn.serialNumber, uniqueId: fn.uniqueId, reachable: true,
      },
    };
    if (fn.batteryContract) {
      options.powerSource = {
        status: PowerSource.PowerSourceStatus.Active, order: 0, description: 'Battery',
        batChargeLevel: PowerSource.BatChargeLevel.Ok, batReplacementNeeded: false,
        batReplaceability: PowerSource.BatReplaceability.Unspecified, batPercentRemaining: null, endpointList: [],
      };
    }
    const endpoint = new Endpoint(type, options as any);
    sinks.set(endpoint, { fn, sink: this.sink });
    await this.aggregator.add(endpoint);
    const entry: BridgedEndpoint = { fn, endpoint, values: {}, reachable: true };
    this.endpoints.set(fn.key, entry);
    return entry;
  }

  /** Writes values from DDSR to the Matter attributes. */
  /**
   * Writes attribute values of a device mapping (behavior id -> attribute -> value, e.g.
   * { onOff: { onOff: true } }); clusters the endpoint does not have are left out.
   */
  async applyPatch(key: string, patch: Record<string, Record<string, unknown>>): Promise<void> {
    const entry = this.endpoints.get(key);
    if (!entry) return;
    const known: Record<string, Record<string, unknown>> = {};
    for (const [behavior, values] of Object.entries(patch)) if ((entry.endpoint.behaviors.supported as any)[behavior]) known[behavior] = { ...values };
    // the charge level follows the percentage (the bridge rule of version 1)
    const b = known.powerSource?.batPercentRemaining;
    if (typeof b === 'number' && known.powerSource.batChargeLevel === undefined) {
      known.powerSource.batChargeLevel = b < 20 ? PowerSource.BatChargeLevel.Critical : b < 40 ? PowerSource.BatChargeLevel.Warning : PowerSource.BatChargeLevel.Ok;
    }
    Object.assign(entry.values, valuesOfPatch(known));
    entry.updated = new Date().toISOString();
    if (Object.keys(known).length) await entry.endpoint.set(known as any);
  }

  async apply(key: string, values: Values): Promise<void> {
    const entry = this.endpoints.get(key);
    if (!entry) return;
    Object.assign(entry.values, values);
    entry.updated = new Date().toISOString();
    const attrs = attributes(entry.fn, values);
    if (Object.keys(attrs).length) await entry.endpoint.set(attrs as any);
  }

  async setReachable(key: string, reachable: boolean, error?: string): Promise<void> {
    const entry = this.endpoints.get(key);
    if (!entry) return;
    entry.error = error;
    if (entry.reachable === reachable) return;
    entry.reachable = reachable;
    await entry.endpoint.set({ bridgedDeviceBasicInformation: { reachable } } as any);
  }

  /** Commissioning state for the status page. */
  pairing(): { commissioned: boolean; windowOpen: boolean; fabrics: { label: string; vendorId: number }[]; manualPairingCode: string; qrPairingCode: string } {
    const state = this.server.state as any;
    const codes = state.commissioning.pairingCodes;
    let windowOpen = false;
    try { windowOpen = this.server.env.get(DeviceCommissioner).windowStatus !== 0; } catch { /* not started */ }
    const fabrics = ((state.operationalCredentials?.fabrics ?? []) as any[]).map((f) => ({ label: String(f.label ?? ''), vendorId: Number(f.vendorId) }));
    return {
      commissioned: !!state.commissioning.commissioned, windowOpen: windowOpen || !state.commissioning.commissioned,
      fabrics, manualPairingCode: codes.manualPairingCode, qrPairingCode: codes.qrPairingCode,
    };
  }

  /** Opens a basic commissioning window (same pairing code) for one more controller (multi-admin). */
  async openCommissioningWindow(seconds = 900): Promise<void> {
    const { Seconds } = await import('@matter/main');
    await this.server.env.get(DeviceCommissioner).allowBasicCommissioning({ timeout: Seconds(seconds) } as any);
  }

  async close(): Promise<void> {
    await this.server?.close();
  }
}
