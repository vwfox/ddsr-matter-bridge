/**
 * Dry run: reads the catalog of a broker (read only, nothing is registered, no
 * device is switched, no Matter node is started) and prints which devices the
 * bridge would bridge, as which Matter device type, and which it would skip, with the reason.
 *
 *   BRIDGE_BROKER=http://192.168.60.106:8887/ddsr/rest [BRIDGE_CONFIG=file] npm run dry-run [-- --state]
 *
 * --state also reads getState of the bridged contracts (HTTP GET only).
 * --table uses only the fixed table of version 1 (no profiles).
 * The profiles need the payload models of the runtimes: GET /models?nsURI=... (read only).
 */
import { fetchCatalog } from './catalog.ts';
import { loadConfig } from './config.ts';
import { readContract, readState, unwrapState } from './ddsr.ts';
import { stateOf } from './cwm/mapping-model.ts';
import { plan } from './mapping.ts';
import { BUILTIN_PROFILES, ProfileSet } from './profiles.ts';

const broker = process.env.BRIDGE_BROKER;
if (!broker) { console.error('BRIDGE_BROKER is not set'); process.exit(2); }
const config = loadConfig(process.env.BRIDGE_CONFIG);
const devices = await fetchCatalog(broker);
const useProfiles = !process.argv.includes('--table');
const profiles = useProfiles ? new ProfileSet({
  dirs: [BUILTIN_PROFILES, ...(process.env.BRIDGE_PROFILES ? [process.env.BRIDGE_PROFILES] : [])],
  modelDir: process.env.BRIDGE_MODELS, broker, log: (l) => console.log(l),
}) : undefined;
if (profiles) await profiles.update(devices);
const result = plan(devices, config, profiles?.mappings);
const withState = process.argv.includes('--state');
console.log(`broker ${broker}: ${devices.length} implementations\n`);
console.log(`BRIDGED (${result.bridged.length} Matter devices):`);
for (const f of result.bridged) {
  let state = '';
  if (withState) {
    const device = devices.find((d) => d.id === f.deviceId)!;
    const values = {};
    for (const c of [f.contract, f.levelContract, f.batteryContract].filter(Boolean) as string[]) {
      try {
        Object.assign(values, f.mapping ? stateOf(f.mapping, c, unwrapState(await readState(device, c))) : await readContract(device, c));
      } catch (e) { state = ` read error: ${(e as Error).message}`; }
    }
    state ||= ` state ${JSON.stringify(values)}`;
  }
  console.log(`  ${f.deviceId.padEnd(34)} ${f.type.padEnd(11)} "${f.name}"  [${[f.contract, f.levelContract, f.batteryContract].filter(Boolean).join(', ')}] (${f.source})${state}`);
}
if (result.fallback.length) console.log(`\nFIXED TABLE (fallback, no profile maps them): ${result.fallback.join(', ')}`);
console.log(`\nSKIPPED (${result.skipped.length}):`);
for (const s of result.skipped) console.log(`  ${s.id.padEnd(34)} "${s.name}": ${s.reason}`);
