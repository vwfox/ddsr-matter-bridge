/**
 * Writes the CWM transformation maps of the mapping profiles (cwm/export.ts) and the
 * imported contract models (Ecore -> CWM) as XMI files into a directory. Read only
 * towards the broker (GET /catalog, GET /models).
 *
 *   BRIDGE_BROKER=http://pi:8887/ddsr/rest npm run export -- <out dir>
 *   BRIDGE_MODELS=<dir with *.ecore> npm run export -- <out dir>        (no broker)
 *
 * The output is for tools that read CWM; do not commit output made from the emf.matter models.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fetchCatalog } from './catalog.ts';
import { exportMapping } from './cwm/export.ts';
import { MappingModel, readProfiles } from './cwm/mapping-model.ts';
import { fetchModel } from './catalog.ts';
import { BUILTIN_PROFILES } from './profiles.ts';
import { readdirSync, readFileSync, existsSync } from 'node:fs';

const out = process.argv[2];
if (!out) { console.error('usage: npm run export -- <out dir>'); process.exit(2); }
const broker = process.env.BRIDGE_BROKER;
const profiles = readProfiles([BUILTIN_PROFILES, ...(process.env.BRIDGE_PROFILES ? [process.env.BRIDGE_PROFILES] : [])]);
const model = new MappingModel();
const modelDir = process.env.BRIDGE_MODELS;
if (modelDir && existsSync(modelDir)) {
  for (const f of readdirSync(modelDir).filter((x) => x.endsWith('.ecore'))) await model.addContractModel(readFileSync(join(modelDir, f), 'utf8'), f);
} else if (broker) {
  const wanted = new Set<string>();
  for (const p of profiles) for (const m of p.text.matchAll(/<(?:requiredContract|anyContract)>([^<]+)</g)) wanted.add(m[1]);
  const ns = new Set<string>();
  for (const d of await fetchCatalog(broker)) for (const c of d.contracts) if (wanted.has(c)) for (const n of d.models[c] ?? []) ns.add(n);
  for (const n of ns) { const text = await fetchModel(broker, n); if (text) await model.addContractModel(text, n.replace(/\W+/g, '_')); }
} else {
  console.error('set BRIDGE_BROKER or BRIDGE_MODELS'); process.exit(2);
}
const report = model.load(profiles);
for (const f of report.findings) console.log(`${f.level} ${f.rule}: ${f.message}`);
mkdirSync(out, { recursive: true });
for (const [prefix, resource] of model.contracts) writeFileSync(join(out, `contract-${prefix}.xmi`), resource.saveToString());
for (const m of model.deviceMappings()) {
  if (report.rejected.includes(String(m.eGet(m.eClass().getEStructuralFeature('name')!)))) continue;
  const { resource } = exportMapping(m, model.rs);
  writeFileSync(join(out, String(resource.getURI())), resource.saveToString());
}
console.log(`written to ${out}: ${model.contracts.size} contract models, ${report.mappings.length} transformation exports`);
