/**
 * Assembles the bridge: identity (data directory), DDSR catalog, Matter node,
 * runtime and status page. main.ts and the tests use it.
 */
import { randomBytes, randomInt } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { join } from 'node:path';
import { MatterBridge } from './bridge.ts';
import type { BridgeConfig } from './config.ts';
import type { PortalFetch } from './portal.ts';
import { DdsrCatalog, type Log } from './ddsr.ts';
import { BUILTIN_PROFILES, ProfileSet } from './profiles.ts';
import { BridgeRuntime } from './runtime.ts';
import { startStatusServer } from './status.ts';

/** The identity of the bridge: made once, kept in <data>/bridge.json, so the pairing code stays the same. */
export interface Identity {
  passcode: number;
  discriminator: number;
  serialNumber: string;
  uniqueId: string;
}

/** Passcodes that the Matter specification does not allow. */
const INVALID_PASSCODES = new Set([0, 11111111, 22222222, 33333333, 44444444, 55555555, 66666666, 77777777, 88888888, 99999999, 12345678, 87654321]);

export function newIdentity(): Identity {
  let passcode = 0;
  while (INVALID_PASSCODES.has(passcode)) passcode = randomInt(1, 99999999);
  return {
    passcode, discriminator: randomInt(0, 4096),
    serialNumber: `ddsr-bridge-${randomBytes(4).toString('hex')}`, uniqueId: randomBytes(16).toString('hex'),
  };
}

export function loadIdentity(dataDir: string): Identity {
  const file = join(dataDir, 'bridge.json');
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8')) as Identity;
  mkdirSync(dataDir, { recursive: true });
  const identity = newIdentity();
  writeFileSync(file, JSON.stringify(identity, null, 1) + '\n', { mode: 0o600 });
  return identity;
}

export interface AppOptions {
  broker: string;
  dataDir: string;
  config: BridgeConfig;
  matterPort: number;
  /** Port of the status page; 0: no status page. */
  httpPort: number;
  netInterface?: string;
  name?: string;
  identity?: Identity;
  /** Listen to the registry events of the broker (default true). */
  events?: boolean;
  catalogMs?: number;
  /** More profile directories after the built-in profiles/ (a file of the same name replaces a built-in one). */
  profileDirs?: string[];
  /** Directory with payload models (*.ecore) used before the broker is asked. */
  modelDir?: string;
  /** Use the mapping profiles (default true); false: only the fixed table. */
  profiles?: boolean;
  fetcher?: typeof fetch;
  /** In the portal: tokens for the broker and for the applications whose devices the bridge calls; replaces fetcher. */
  portal?: PortalFetch;
  log?: Log;
}

export interface App {
  bridge: MatterBridge;
  runtime: BridgeRuntime;
  catalog: DdsrCatalog;
  http?: Server;
  identity: Identity;
  close(): Promise<void>;
}

export async function startApp(o: AppOptions): Promise<App> {
  const log = o.log ?? ((line: string) => console.log(line));
  const identity = o.identity ?? loadIdentity(o.dataDir);
  o = o.portal ? { ...o, fetcher: o.portal.fetch } : o;
  const catalog = new DdsrCatalog({ broker: o.broker, events: o.events, catalogMs: o.catalogMs, fetcher: o.fetcher, log });
  // before the runtime's listener: the audiences of the devices are known when it reads them
  if (o.portal) { const portal = o.portal; catalog.onChange((devices) => portal.learn(devices)); }
  let runtime: BridgeRuntime | undefined;
  const bridge = new MatterBridge({
    storagePath: join(o.dataDir, 'matter'), port: o.matterPort, passcode: identity.passcode, discriminator: identity.discriminator,
    netInterface: o.netInterface, name: o.name, serialNumber: identity.serialNumber, uniqueId: identity.uniqueId,
  }, (fn, command) => runtime!.command(fn, command));
  const profiles = o.profiles === false ? undefined : new ProfileSet({
    dirs: [BUILTIN_PROFILES, ...(o.profileDirs ?? [])], modelDir: o.modelDir, broker: o.broker, fetcher: o.fetcher, log,
  });
  runtime = new BridgeRuntime({ bridge, catalog, config: o.config, profiles, fetcher: o.fetcher, log });
  await bridge.create();
  // endpoints first, then the node goes online with all of them
  await runtime.start();
  await bridge.start();
  const http = o.httpPort ? await startStatusServer(o.httpPort, bridge, runtime, catalog, o.broker, log) : undefined;
  return {
    bridge, runtime, catalog, http, identity,
    close: async () => {
      runtime!.close();
      await new Promise<void>((resolve) => (http ? http.close(() => resolve()) : resolve()));
      http?.closeAllConnections?.();
      await bridge.close();
    },
  };
}
