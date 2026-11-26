/**
 * Dry run: reads the catalog of a broker (read only, nothing is registered, no
 * device is switched, no Matter node is started) and prints which devices the
 * bridge would bridge, as which Matter device type, and which it would skip, with the reason.
 *
 *   BRIDGE_BROKER=http://192.168.60.106:8887/ddsr/rest [BRIDGE_CONFIG=file] npm run dry-run [-- --state]
 *
 * --state also reads getState of the bridged contracts (HTTP GET only).
 */
import { fetchCatalog } from './catalog.ts';
import { loadConfig } from './config.ts';
import { readContract } from './ddsr.ts';
import { plan } from './mapping.ts';

const broker = process.env.BRIDGE_BROKER;
if (!broker) { console.error('BRIDGE_BROKER is not set'); process.exit(2); }
const config = loadConfig(process.env.BRIDGE_CONFIG);
const devices = await fetchCatalog(broker);
const result = plan(devices, config);
const withState = process.argv.includes('--state');
console.log(`broker ${broker}: ${devices.length} implementations\n`);
console.log(`BRIDGED (${result.bridged.length} Matter devices):`);
for (const f of result.bridged) {
  let state = '';
  if (withState) {
    const device = devices.find((d) => d.id === f.deviceId)!;
    const values = {};
    for (const c of [f.contract, f.levelContract, f.batteryContract].filter(Boolean) as string[]) {
      try { Object.assign(values, await readContract(device, c)); } catch (e) { state = ` read error: ${(e as Error).message}`; }
    }
    state ||= ` state ${JSON.stringify(values)}`;
  }
  console.log(`  ${f.deviceId.padEnd(34)} ${f.type.padEnd(11)} "${f.name}"  [${[f.contract, f.levelContract, f.batteryContract].filter(Boolean).join(', ')}]${state}`);
}
console.log(`\nSKIPPED (${result.skipped.length}):`);
for (const s of result.skipped) console.log(`  ${s.id.padEnd(34)} "${s.name}": ${s.reason}`);
