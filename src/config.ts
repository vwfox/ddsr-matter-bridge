/**
 * The configuration file of the bridge (JSON). All keys are optional:
 *
 *   {
 *     "includeMatter": false,              // bridge devices of the own Matter fabric (ids "matter:...") too
 *     "include": ["zigbee:*", "tag:flur"], // when set: bridge only devices that match one entry
 *     "exclude": ["shelly:*"],             // never bridge devices that match one entry
 *     "devices": {                         // per implementation id
 *       "zigbee:0x60b647fffef8449f": { "name": "Lampe Flur", "type": "light" },
 *       "shelly:shelly1-40F5201D4930": { "exclude": true },
 *       "matter:3/1": { "include": true }  // include wins over all rules, also over includeMatter
 *     },
 *     "pollMs": 5000                       // read interval for devices without stateChanges
 *   }
 *
 * An entry of include or exclude is an id pattern ("*" matches any text) or
 * "tag:<path>": a device matches when one of its tags is the path or starts with "<path>/".
 */
import { existsSync, readFileSync } from 'node:fs';
import type { DdsrDevice } from './catalog.ts';

/** The device types the bridge can make; "type" in the configuration selects one of them. */
export type DeviceType = 'plug' | 'light' | 'dimmable' | 'temperature' | 'humidity' | 'contact' | 'occupancy' | 'illuminance';
export const DEVICE_TYPES: DeviceType[] = ['plug', 'light', 'dimmable', 'temperature', 'humidity', 'contact', 'occupancy', 'illuminance'];

export interface DeviceConfig {
  name?: string;
  /** Device type of an on/off device: plug, light or dimmable (dimmable needs a level contract). */
  type?: 'plug' | 'light' | 'dimmable';
  include?: boolean;
  exclude?: boolean;
}

export interface BridgeConfig {
  includeMatter: boolean;
  include?: string[];
  exclude: string[];
  devices: Record<string, DeviceConfig>;
  pollMs: number;
}

export const DEFAULT_CONFIG: BridgeConfig = { includeMatter: false, exclude: [], devices: {}, pollMs: 5000 };

const strings = (value: unknown, key: string): string[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) throw new Error(`"${key}" must be a list of texts`);
  return value as string[];
};

/** Checks and completes a configuration object; throws with the key that is wrong. */
export function parseConfig(raw: unknown): BridgeConfig {
  if (raw === undefined || raw === null) return structuredClone(DEFAULT_CONFIG);
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('the configuration must be a JSON object');
  const r = raw as Record<string, unknown>;
  const devices: Record<string, DeviceConfig> = {};
  if (r.devices !== undefined) {
    if (typeof r.devices !== 'object' || r.devices === null || Array.isArray(r.devices)) throw new Error('"devices" must be an object');
    for (const [id, value] of Object.entries(r.devices as Record<string, unknown>)) {
      if (typeof value !== 'object' || value === null) throw new Error(`"devices.${id}" must be an object`);
      const d = value as Record<string, unknown>;
      if (d.type !== undefined && !['plug', 'light', 'dimmable'].includes(d.type as string)) {
        throw new Error(`"devices.${id}.type" must be plug, light or dimmable`);
      }
      if (d.name !== undefined && typeof d.name !== 'string') throw new Error(`"devices.${id}.name" must be a text`);
      devices[id] = {
        name: d.name as string | undefined, type: d.type as DeviceConfig['type'],
        include: d.include === true, exclude: d.exclude === true,
      };
    }
  }
  const pollMs = r.pollMs === undefined ? DEFAULT_CONFIG.pollMs : Number(r.pollMs);
  if (!Number.isFinite(pollMs) || pollMs < 500) throw new Error('"pollMs" must be a number of 500 or more');
  return {
    includeMatter: r.includeMatter === true,
    include: r.include === undefined ? undefined : strings(r.include, 'include'),
    exclude: strings(r.exclude, 'exclude'),
    devices,
    pollMs,
  };
}

/** Reads the configuration file; a file that does not exist gives the default configuration. */
export function loadConfig(file: string | undefined): BridgeConfig {
  if (!file || !existsSync(file)) return structuredClone(DEFAULT_CONFIG);
  try {
    return parseConfig(JSON.parse(readFileSync(file, 'utf8')));
  } catch (error) {
    throw new Error(`configuration ${file}: ${(error as Error).message}`);
  }
}

const glob = (pattern: string): RegExp =>
  new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);

/** True when the device matches the rule entry (id pattern or "tag:<path>"). */
export function matchesRule(device: DdsrDevice, rule: string): boolean {
  if (rule.startsWith('tag:')) {
    const path = rule.slice(4).replace(/\/+$/, '');
    return device.tags.some((t) => t === path || t.startsWith(`${path}/`));
  }
  return glob(rule).test(device.id);
}
