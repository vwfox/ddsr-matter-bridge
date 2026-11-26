/**
 * The mapping profiles at run time: reads the profile files (built-in profiles/ and the
 * profile directory of the configuration), gets the payload models of the DDSR contracts
 * the profiles select on (from the broker, GET /models?nsURI=..., or from a local model
 * directory), imports them Ecore -> CWM, validates and compiles the device mappings
 * (cwm/mapping-model.ts). The bridge evaluates the compiled mappings.
 *
 * The models are loaded again when the catalog names a payload model that was not there
 * before (a new runtime). Models of contracts no profile selects on are not fetched (so the
 * Matter cluster models of the Matter runtime are never loaded).
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DdsrDevice } from './catalog.ts';
import { fetchModel } from './catalog.ts';
import { MappingModel, profileContracts, readProfiles, type LoadReport, type ProfileText } from './cwm/mapping-model.ts';
import type { Log } from './ddsr.ts';

export const BUILTIN_PROFILES = new URL('../profiles', import.meta.url).pathname;

export interface ProfileOptions {
  /** Profile directories, in order; a file of a later directory replaces one of the same name. */
  dirs: string[];
  /** Directory with payload models (*.ecore) that are used before the broker is asked. */
  modelDir?: string;
  broker?: string;
  fetcher?: typeof fetch;
  log?: Log;
}

export class ProfileSet {
  report?: LoadReport;
  private readonly profiles: ProfileText[];
  private readonly options: ProfileOptions;
  private loadedModels = new Set<string>();
  private local = new Map<string, string>();

  constructor(options: ProfileOptions) {
    this.options = options;
    this.profiles = readProfiles(options.dirs);
    if (options.modelDir && existsSync(options.modelDir)) {
      for (const f of readdirSync(options.modelDir).filter((x) => x.endsWith('.ecore'))) {
        const text = readFileSync(join(options.modelDir, f), 'utf8');
        const ns = /\snsURI="([^"]+)"/.exec(text)?.[1];
        if (ns) this.local.set(ns, text);
      }
    }
  }

  get mappings() { return this.report?.mappings ?? []; }
  get profileNames(): string[] { return this.profiles.map((p) => p.name); }

  /** The payload models (nsURI) the devices pin for the contracts the profiles select on. */
  neededModels(devices: DdsrDevice[]): Set<string> {
    const contracts = profileContracts(this.profiles);
    const out = new Set<string>();
    for (const d of devices) for (const c of d.contracts) if (contracts.has(c)) for (const m of d.models?.[c] ?? []) out.add(m);
    for (const ns of this.local.keys()) out.add(ns);
    return out;
  }

  /** Builds the mapping model when the needed models changed; gives true when it was built. */
  async update(devices: DdsrDevice[]): Promise<boolean> {
    const needed = this.neededModels(devices);
    if (this.report && [...needed].every((m) => this.loadedModels.has(m))) return false;
    const log = this.options.log ?? (() => {});
    const model = new MappingModel();
    const loaded = new Set<string>();
    for (const ns of needed) {
      try {
        const text = this.local.get(ns) ?? (this.options.broker ? await fetchModel(this.options.broker, ns, this.options.fetcher) : undefined);
        if (!text) { log(`mapping: payload model ${ns} not available`); continue; }
        await model.addContractModel(text, ns.replace(/[^A-Za-z0-9]+/g, '_'));
        loaded.add(ns);
      } catch (error) {
        log(`mapping: payload model ${ns}: ${(error as Error).message}`);
      }
    }
    this.report = model.load(this.profiles);
    this.loadedModels = new Set([...needed]);
    const errors = this.report.findings.filter((f) => f.level === 'error');
    log(`mapping: ${this.report.mappings.length} device mappings from ${this.profiles.length} profiles (${[...loaded].join(', ') || 'no payload models'})`
      + (this.report.rejected.length ? `; rejected: ${this.report.rejected.join(', ')}` : ''));
    for (const f of this.report.findings) log(`mapping ${f.level} ${f.rule}: ${f.message}`);
    if (errors.length && !this.report.mappings.length) log('mapping: no valid device mapping, every device uses the fixed table (fallback)');
    return true;
  }
}
