/**
 * DDSR Matter bridge: shows DDSR devices as bridged Matter devices (e.g. in Apple Home).
 *
 * Environment (no name starts with MATTER_: matter.js reads every MATTER_* variable into its configuration):
 *   BRIDGE_BROKER       DDSR broker REST root (required), e.g. http://192.168.60.106:8887/ddsr/rest
 *   BRIDGE_DATA         data directory: Matter storage (fabric), bridge.json (pairing code)   default ./data
 *   BRIDGE_CONFIG       configuration file (JSON, see config.ts)                               default <BRIDGE_DATA>/config.json
 *   BRIDGE_MATTER_PORT  UDP port of Matter                                                      default 5541
 *   BRIDGE_HTTP_PORT    port of the status page                                                default 18990
 *   BRIDGE_NET_IF       mDNS network interface, e.g. eth0.60                                   default all interfaces
 *   BRIDGE_NAME         name of the bridge in Apple Home                                       default DDSR Bridge
 *   BRIDGE_EVENTS       listen to the registry events of the broker (true|false)               default true
 *   BRIDGE_CATALOG_MS   catalog read interval in ms                                            default 60000
 *   BRIDGE_PROFILES     directory of own mapping profiles (*.xmi), after the built-in ones     default <BRIDGE_DATA>/profiles
 *   BRIDGE_MODELS       directory of payload models (*.ecore) used before the broker is asked  default <BRIDGE_DATA>/models
 *   BRIDGE_MAPPING      profiles | table (table: only the fixed table of version 1)            default profiles
 *   BRIDGE_LOG_LEVEL    matter.js log level (debug, info, notice, warn, error)                 default notice
 *   DDSR_TOKEN_URI, DDSR_CLIENT_ID, DDSR_SECRET_FILE   in the portal: tokens of the application's own client, see portal.ts
 */
import { Logger } from '@matter/main';
import { join, resolve } from 'node:path';
import { startApp } from './app.ts';
import { loadConfig } from './config.ts';
import { Bearer, PortalFetch, portalFromEnv } from './portal.ts';

for (const key of Object.keys(process.env)) {
  if (key.startsWith('MATTER_')) console.warn(`environment ${key} is set: matter.js reads it into its configuration`);
}
const env = (key: string, fallback: string): string => process.env[key] || fallback;
const broker = process.env.BRIDGE_BROKER;
if (!broker) {
  console.error('BRIDGE_BROKER is not set (e.g. http://192.168.60.106:8887/ddsr/rest)');
  process.exit(2);
}
Logger.level = env('BRIDGE_LOG_LEVEL', 'notice');
const dataDir = resolve(env('BRIDGE_DATA', 'data'));
const configFile = env('BRIDGE_CONFIG', join(dataDir, 'config.json'));
const config = loadConfig(configFile);
const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
const access = portalFromEnv();
const portal = access ? new PortalFetch(broker, new Bearer(access)) : undefined;
if (access) log(`portal: calls the broker and the devices as client ${access.clientId}`);

const app = await startApp({
  broker, dataDir, config,
  matterPort: Number(env('BRIDGE_MATTER_PORT', '5541')),
  httpPort: Number(env('BRIDGE_HTTP_PORT', '18990')),
  netInterface: process.env.BRIDGE_NET_IF || undefined,
  name: env('BRIDGE_NAME', 'DDSR Bridge'),
  events: env('BRIDGE_EVENTS', 'true') !== 'false',
  catalogMs: Number(env('BRIDGE_CATALOG_MS', '60000')),
  profileDirs: [env('BRIDGE_PROFILES', join(dataDir, 'profiles'))],
  modelDir: env('BRIDGE_MODELS', join(dataDir, 'models')),
  profiles: env('BRIDGE_MAPPING', 'profiles') !== 'table',
  portal,
  log,
});
const p = app.bridge.pairing();
log(`bridge started: ${app.bridge.endpoints.size} bridged devices, ${app.runtime.plan.skipped.length} skipped; config ${configFile}`);
log(`status page: http://localhost:${env('BRIDGE_HTTP_PORT', '18990')}/`);
if (!p.commissioned) log(`not commissioned. Manual pairing code ${p.manualPairingCode}, QR ${p.qrPairingCode}`);

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  log('stopping');
  await app.close().catch((e) => log(`close: ${(e as Error).message}`));
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
