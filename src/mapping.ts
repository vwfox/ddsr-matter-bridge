/**
 * The mapping from DDSR devices to bridged Matter devices. Pure functions, no I/O:
 *
 * - plan(): which DDSR implementation becomes which bridged Matter device (one or
 *   more "functions" per implementation: an actuator and/or sensors), and which
 *   implementations the bridge skips, with the reason;
 * - extract(): the getState answer of one contract -> the values the bridge shows
 *   in Matter (Matter units: level 1..254, temperature 0.01 °C, ...);
 * - the DDSR operations for the Matter commands (on, off, level).
 *
 * The contracts come from the catalog of the Pi broker (2026-11): Zigbee runtime
 * (zigbee.*), Shelly runtime (shelly.*), Matter runtime (matter.<Cluster>),
 * Victron runtime (victron.*), powerline bridge (powerline.*).
 */
import { createHash } from 'node:crypto';
import type { DdsrDevice } from './catalog.ts';
import { matchesRule, type BridgeConfig, type DeviceType } from './config.ts';
import { choose, type CompiledDeviceMapping } from './cwm/mapping-model.ts';

/** Contracts with on/off: the operations on and off and a getState. */
export const ONOFF = ['zigbee.OnOff', 'shelly.Switch', 'matter.OnOff'];
/** Contracts with a level (dimming). */
export const LEVEL = ['zigbee.Level', 'matter.LevelControl'];
/** Contracts that tell that an on/off device is a light. */
export const LIGHT_HINT = ['zigbee.ColorTemperature', 'zigbee.Color', 'shelly.ColorLight', 'matter.ColorControl'];
export const TEMPERATURE = ['zigbee.Temperature', 'matter.TemperatureMeasurement'];
export const HUMIDITY = ['zigbee.Humidity', 'matter.RelativeHumidityMeasurement', 'matter.WaterContentMeasurement'];
export const CONTACT = ['zigbee.IasZone', 'matter.BooleanState'];
export const OCCUPANCY = ['zigbee.Occupancy', 'matter.OccupancySensing'];
export const ILLUMINANCE = ['zigbee.Illuminance', 'matter.IlluminanceMeasurement'];
export const BATTERY = ['zigbee.Battery', 'matter.PowerSource'];

const SENSORS: [DeviceType, string[]][] = [
  ['temperature', TEMPERATURE], ['humidity', HUMIDITY], ['contact', CONTACT], ['occupancy', OCCUPANCY], ['illuminance', ILLUMINANCE],
];

const LABEL: Record<DeviceType, string> = {
  plug: 'Plug', light: 'Light', dimmable: 'Light', temperature: 'Temperature', humidity: 'Humidity',
  contact: 'Contact', occupancy: 'Motion', illuminance: 'Light level',
};

/** One bridged Matter device (one endpoint below the aggregator). */
export interface BridgedFunction {
  /** Endpoint id in matter.js: stable, made from the implementation id (and the sensor type). */
  key: string;
  /** BridgedDeviceBasicInformation.uniqueId: stable, 32 characters. */
  uniqueId: string;
  /** BridgedDeviceBasicInformation.serialNumber: the implementation id (and sensor type), at most 32 bytes. */
  serialNumber: string;
  deviceId: string;
  type: DeviceType;
  name: string;
  /** The contract that gives the value (sensor) or the on/off state (actuator). */
  contract: string;
  /** The level contract of a dimmable light. */
  levelContract?: string;
  /** The battery contract of the device, when it has one. */
  batteryContract?: string;
  /** The device mapping (from a profile) the function comes from; unset: the fixed table (fallback). */
  mapping?: CompiledDeviceMapping;
  /** Where the function comes from: "profile <file>/<mapping>" or "fixed table". */
  source: string;
}

export interface SkippedDevice {
  id: string;
  name: string;
  contracts: string[];
  reason: string;
}

export interface Plan {
  bridged: BridgedFunction[];
  skipped: SkippedDevice[];
  /** Ids of the devices that no profile maps and the fixed table bridges (fallback). */
  fallback: string[];
}

const first = (device: DdsrDevice, family: string[]): string | undefined => family.find((c) => device.contracts.includes(c));

/** Truncates a text to a number of UTF-8 bytes (Matter strings have a byte limit). */
export function truncateUtf8(text: string, bytes: number): string {
  let out = '';
  for (const ch of text) {
    if (Buffer.byteLength(out + ch) > bytes) break;
    out += ch;
  }
  return out;
}

/** The name of a device: configuration, else a name that is not the bare id, else model or product, else the id. */
export function deviceName(device: DdsrDevice, config: BridgeConfig): string {
  const configured = config.devices[device.id]?.name;
  if (configured) return configured;
  const tail = device.id.split(':').pop() ?? device.id;
  if (device.name && device.name !== tail && device.name !== device.id) return device.name;
  const p = device.properties;
  const model = p['matter.productName'] ?? p['zigbee.modelId'] ?? p['zigbee.model'] ?? p['shelly.model'];
  // the model and the last 4 characters of the id, so that devices of the same model differ
  if (model) return `${truncateUtf8(model, 27).trimEnd()} ${tail.slice(-4)}`;
  return device.name || tail;
}

/** matter.js endpoint id: letters, digits, "_" and "-" only. */
export const endpointKey = (id: string, suffix = ''): string => `${id}${suffix ? `-${suffix}` : ''}`.replace(/[^A-Za-z0-9_-]/g, '_');

/** BridgedDeviceBasicInformation.uniqueId: a hash of the id (32 hex characters, stable across restarts). */
export function uniqueIdOf(id: string, suffix = ''): string {
  return createHash('sha256').update(suffix ? `${id}#${suffix}` : id).digest('hex').slice(0, 32);
}

/** Why a device without a supported contract is not bridged. */
function skipReason(device: DdsrDevice): string {
  const c = device.contracts;
  const has = (prefix: string) => c.some((x) => x.startsWith(prefix));
  if (c.some((x) => /^Broker|^Tags$/.test(x))) return 'broker service, no device';
  if (has('victron.')) return 'energy values (Victron): Apple Home has no display for power and energy; not bridged in version 1';
  if (has('powerline.')) return 'network adapter: Matter has no device type for it';
  if (c.includes('zigbee.Network')) return 'Zigbee network service, no device';
  if (c.includes('zigbee.ActionSource') || c.includes('matter.Switch')) {
    return 'button or remote: it sends events and has no state; not bridged in version 1 (open point: Matter GenericSwitch)';
  }
  if (c.some((x) => /ElectricalPower|ElectricalEnergy|PowerTopology|ElectricityMeter|PowerMeter/.test(x))) {
    return 'power and energy values: Apple Home has no display for them; not bridged in version 1';
  }
  return `no contract that the mapping supports (${c.join(', ') || 'none'})`;
}

/** The functions (bridged Matter devices) of one DDSR device; empty when the mapping supports none. */
export function functionsOf(device: DdsrDevice, config: BridgeConfig): BridgedFunction[] {
  const override = config.devices[device.id]?.type;
  const name = deviceName(device, config);
  const batteryContract = first(device, BATTERY);
  const out: BridgedFunction[] = [];
  const onOff = first(device, ONOFF);
  const level = first(device, LEVEL);
  if (onOff) {
    let type: DeviceType = level ? 'dimmable' : first(device, LIGHT_HINT) ? 'light' : 'plug';
    if (override === 'plug' || override === 'light') type = override;
    if (override === 'dimmable' && level) type = 'dimmable';
    out.push({
      key: endpointKey(device.id), uniqueId: uniqueIdOf(device.id), serialNumber: truncateUtf8(device.id, 32), deviceId: device.id, type, name, contract: onOff,
      levelContract: type === 'dimmable' ? level : undefined, batteryContract, source: 'fixed table',
    });
  }
  const sensors = SENSORS.map(([type, family]) => ({ type, contract: first(device, family) }))
    .filter((s): s is { type: DeviceType; contract: string } => !!s.contract);
  for (const { type, contract } of sensors) {
    out.push({
      key: endpointKey(device.id, type), uniqueId: uniqueIdOf(device.id, type), serialNumber: truncateUtf8(`${device.id}#${type}`, 32), deviceId: device.id, type, name, contract, batteryContract, source: 'fixed table',
    });
  }
  if (out.length > 1) for (const f of out) f.name = `${name} ${LABEL[f.type]}`;
  for (const f of out) f.name = truncateUtf8(f.name, 32);
  return out;
}

/**
 * The functions of one DDSR device from the device mappings of the profiles: of each
 * exclusive group the mapping with the highest priority, and every mapping without a
 * group (cwm/mapping-model.ts choose). The configuration type (plug, light, dimmable)
 * changes the device type of an on/off mapping; plug and light drop LevelControl.
 */
export function functionsFromProfiles(device: DdsrDevice, config: BridgeConfig, mappings: CompiledDeviceMapping[]): BridgedFunction[] {
  const override = config.devices[device.id]?.type;
  const name = deviceName(device, config);
  const out: BridgedFunction[] = [];
  const labels: string[] = [];
  for (const chosen of choose(mappings, device)) {
    let kind = chosen.kind as DeviceType;
    let clusters = chosen.clusters.filter((c) => !c.optional || device.contracts.includes(c.contract));
    const hasLevel = clusters.some((c) => c.cluster === 'LevelControl');
    if (override && ['plug', 'light', 'dimmable'].includes(kind)) {
      kind = override === 'dimmable' ? (hasLevel ? 'dimmable' : kind) : override;
      if (kind !== 'dimmable') clusters = clusters.filter((c) => c.cluster !== 'LevelControl');
    }
    const main = clusters.find((c) => !c.optional);
    if (!main) continue;
    const suffix = chosen.suffix ?? '';
    out.push({
      key: endpointKey(device.id, suffix), uniqueId: uniqueIdOf(device.id, suffix),
      serialNumber: truncateUtf8(suffix ? `${device.id}#${suffix}` : device.id, 32),
      deviceId: device.id, type: kind, name, contract: main.contract,
      levelContract: clusters.find((c) => c.cluster === 'LevelControl')?.contract,
      batteryContract: clusters.find((c) => c.cluster === 'PowerSource')?.contract,
      mapping: { ...chosen, kind: kind as CompiledDeviceMapping['kind'], clusters }, source: `profile ${chosen.profile}/${chosen.name}`,
    });
    labels.push(chosen.label ?? LABEL[kind]);
  }
  if (out.length > 1) out.forEach((f, i) => { f.name = `${name} ${labels[i]}`; });
  for (const f of out) f.name = truncateUtf8(f.name, 32);
  return out;
}

/** True for a device of the own Matter fabric (registered by the Matter runtime). */
export const isOwnMatter = (device: DdsrDevice): boolean =>
  device.id.startsWith('matter:') || device.properties['matter.nodeId'] !== undefined;

/**
 * Decides for every device of the catalog: bridged (with its functions) or skipped (with
 * the reason). With device mappings (profiles) a device gets the functions of the mappings
 * that select it; a device that no mapping selects gets the fixed table of this module as
 * fallback (listed in Plan.fallback). Without mappings (undefined) every device uses the fixed table.
 */
export function plan(devices: DdsrDevice[], config: BridgeConfig, mappings?: CompiledDeviceMapping[]): Plan {
  const bridged: BridgedFunction[] = [];
  const skipped: SkippedDevice[] = [];
  const fallback: string[] = [];
  for (const device of devices) {
    const own = config.devices[device.id];
    const skip = (reason: string) => skipped.push({ id: device.id, name: deviceName(device, config), contracts: device.contracts, reason });
    if (own?.exclude) { skip('excluded in the configuration (devices)'); continue; }
    if (!own?.include) {
      if (isOwnMatter(device) && !config.includeMatter) {
        skip('device of the own Matter fabric: add it in Apple Home directly (multi-admin, "share"); set includeMatter to bridge it');
        continue;
      }
      if (config.include && !config.include.some((r) => matchesRule(device, r))) { skip('not in the include list'); continue; }
      const rule = config.exclude.find((r) => matchesRule(device, r));
      if (rule) { skip(`excluded by the rule "${rule}"`); continue; }
    }
    let functions = mappings ? functionsFromProfiles(device, config, mappings) : [];
    if (!functions.length) {
      functions = functionsOf(device, config);
      if (functions.length && mappings) fallback.push(device.id);
    }
    if (!functions.length) { skip(skipReason(device)); continue; }
    bridged.push(...functions);
  }
  return { bridged, skipped, fallback };
}

/** The values the bridge shows in Matter, in Matter units. */
export interface Values {
  onOff?: boolean;
  /** LevelControl.currentLevel, 1..254. */
  level?: number;
  /** TemperatureMeasurement.measuredValue, 0.01 °C. */
  temperature?: number | null;
  /** RelativeHumidityMeasurement.measuredValue, 0.01 %. */
  humidity?: number | null;
  /** BooleanState.stateValue: true = contact (closed). */
  contact?: boolean;
  occupied?: boolean;
  /** IlluminanceMeasurement.measuredValue: 10000 * log10(lux) + 1. */
  illuminance?: number | null;
  /** PowerSource.batPercentRemaining, 0..200 (half percent). */
  battery?: number;
  /** The device says that it is reachable (false: it does not answer its runtime). */
  online?: boolean;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined);
const bool = (v: unknown): boolean | undefined =>
  typeof v === 'boolean' ? v : v === 'ON' || v === 'on' || v === 'true' ? true : v === 'OFF' || v === 'off' || v === 'false' ? false : undefined;
const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, Math.round(v)));

/** Lux -> IlluminanceMeasurement.measuredValue. */
export const luxToMatter = (lux: number): number => (lux <= 0 ? 0 : clamp(10000 * Math.log10(lux) + 1, 1, 0xfffe));

/**
 * The values in the getState answer of one contract. The Zigbee and Shelly runtimes
 * answer {model, capabilities, operations, state: {...}}; the Matter runtime answers
 * the cluster state with "online".
 */
export function extract(contract: string, answer: unknown): Values {
  if (!isObject(answer)) return {};
  const s = isObject(answer.state) && ('capabilities' in answer || 'operations' in answer || 'model' in answer)
    ? answer.state as Record<string, unknown> : answer;
  const out: Values = {};
  const online = bool(s.online ?? answer.online);
  if (online !== undefined) out.online = online;
  if (s.available !== undefined && bool(s.available) === false) out.online = false;
  switch (contract) {
    case 'zigbee.OnOff': case 'shelly.Switch': {
      const v = bool(s.state ?? s.onOff ?? s.output); if (v !== undefined) out.onOff = v; break;
    }
    case 'matter.OnOff': { const v = bool(s.onOff); if (v !== undefined) out.onOff = v; break; }
    case 'zigbee.Level': { const v = num(s.brightness); if (v !== undefined) out.level = clamp(v, 1, 254); break; }
    case 'matter.LevelControl': { const v = num(s.currentLevel); if (v !== undefined) out.level = clamp(v, 1, 254); break; }
    case 'zigbee.Temperature': { const v = num(s.temperature); if (v !== undefined) out.temperature = Math.round(v * 100); break; }
    case 'matter.TemperatureMeasurement': { const v = num(s.measuredValue); out.temperature = v ?? null; break; }
    case 'zigbee.Humidity': { const v = num(s.humidity); if (v !== undefined) out.humidity = clamp(v * 100, 0, 10000); break; }
    case 'matter.RelativeHumidityMeasurement': case 'matter.WaterContentMeasurement': {
      const v = num(s.measuredValue); out.humidity = v === undefined ? null : clamp(v, 0, 10000); break;
    }
    case 'zigbee.IasZone': {
      // alarm = the zone is open (door or window open); "contact" (true = closed) when the runtime gives it
      const contact = bool(s.contact);
      const alarm = bool(s.alarm);
      if (contact !== undefined) out.contact = contact; else if (alarm !== undefined) out.contact = !alarm;
      break;
    }
    case 'matter.BooleanState': { const v = bool(s.stateValue); if (v !== undefined) out.contact = v; break; }
    case 'zigbee.Occupancy': { const v = bool(s.occupancy); if (v !== undefined) out.occupied = v; break; }
    case 'matter.OccupancySensing': {
      const o = s.occupancy;
      const v = isObject(o) ? bool(o.occupied) : num(o) !== undefined ? (num(o)! & 1) === 1 : undefined;
      if (v !== undefined) out.occupied = v; break;
    }
    case 'zigbee.Illuminance': {
      const v = num(s.illuminanceLux ?? s.illuminance_lux ?? s.illuminance); if (v !== undefined) out.illuminance = luxToMatter(v); break;
    }
    case 'matter.IlluminanceMeasurement': { const v = num(s.measuredValue); out.illuminance = v ?? null; break; }
    case 'zigbee.Battery': { const v = num(s.batteryPercentage ?? s.battery); if (v !== undefined) out.battery = clamp(v * 2, 0, 200); break; }
    case 'matter.PowerSource': { const v = num(s.batPercentRemaining); if (v !== undefined) out.battery = clamp(v, 0, 200); break; }
  }
  return out;
}

/** The DDSR operation and arguments that set the level of a dimmable device. */
export function levelCall(levelContract: string, level: number): { operation: string; args: Record<string, unknown> } {
  if (levelContract === 'matter.LevelControl') {
    return { operation: 'moveToLevelWithOnOff', args: { request: { level, transitionTime: 0, optionsMask: {}, optionsOverride: {} } } };
  }
  return { operation: 'moveToLevel', args: { level, transition: 0 } };
}
