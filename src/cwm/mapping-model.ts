/**
 * The mapping model of the bridge: one EMFTs resource set that holds
 *
 *   resource-matter.xmi        resource.matter instances (built from matter.js, matter-resource.ts)
 *   ecore-types.xmi            the Ecore data types (TypeSystem "ecore")
 *   contract-<prefix>.xmi      the payload model of each DDSR runtime, imported Ecore -> CWM
 *   profile-<file>.xmi         the mapping profiles (mapping.matter DeviceMappings)
 *
 * load() validates the device mappings (validator.ts, rules M1 to M8) and compiles the
 * valid ones into plain objects (CompiledDeviceMapping) that the bridge evaluates at
 * run time: no EMF access on the hot path.
 */
import { EResourceSetImpl, type EObject, type EPackage, type ResourceSet } from '@emfts/core';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { importEcore, loadEcore, type ImportNote } from './ecore-import.ts';
import { matterResource, MATTER_RESOURCE_URI } from './matter-resource.ts';
import { get, isA, isProxy, isSet, kindOf, list, metamodel, nameOf, newResource, owner, quiet } from './model.ts';
import { validate, type Finding } from './validator.ts';

/** The bridge device kinds (bridge.ts endpointType) per Matter device type. */
export const DEVICE_KINDS: Record<string, 'plug' | 'light' | 'dimmable' | 'temperature' | 'humidity' | 'contact' | 'occupancy' | 'illuminance'> = {
  OnOffPlugInUnit: 'plug', OnOffLight: 'light', DimmableLight: 'dimmable', TemperatureSensor: 'temperature',
  HumiditySensor: 'humidity', ContactSensor: 'contact', OccupancySensor: 'occupancy', LightSensor: 'illuminance',
};

export type CompiledValue =
  | { kind: 'path'; steps: string[]; many: number; index?: number; filter?: { path: string[]; literal: string }; fallback?: CompiledValue; type?: string }
  | { kind: 'literal'; text: string }
  | { kind: 'field'; name: string };

export type CompiledConversion =
  | { kind: 'linear'; factor: number; offset: number; round: boolean; min?: number; max?: number }
  | { kind: 'negate' }
  | { kind: 'function'; name: string }
  | { kind: 'typemapping'; source: string; target: string };

export interface CompiledAttribute { attribute: string; type: string; value: CompiledValue; conversions: CompiledConversion[] }
export interface CompiledArgument { name: string; type: string; value: CompiledValue; conversions: CompiledConversion[] }
export interface CompiledCommand { command: string; operation: string; args: CompiledArgument[] }
export interface CompiledCluster {
  /** Matter cluster name, e.g. LevelControl; the matter.js behavior id is its camel case form. */
  cluster: string;
  contract: string;
  optional: boolean;
  attributes: CompiledAttribute[];
  commands: CompiledCommand[];
}
export interface CompiledSelection { required: string[]; any: string[]; absent: string[]; tags: string[]; idPattern?: string }
export interface CompiledDeviceMapping {
  name: string;
  profile: string;
  deviceType: string;
  kind: (typeof DEVICE_KINDS)[string];
  selection: CompiledSelection;
  priority: number;
  group?: string;
  suffix?: string;
  label?: string;
  clusters: CompiledCluster[];
}

export interface LoadReport {
  profiles: string[];
  mappings: CompiledDeviceMapping[];
  /** Findings of the validator and of the loads (unresolved references). */
  findings: Finding[];
  /** Device mappings that were not compiled (they have errors). */
  rejected: string[];
  importNotes: ImportNote[];
}

/** One profile file: its name and XMI text. */
export interface ProfileText { name: string; text: string }

/** The profile files of the directories; a file in a later directory replaces one of the same name. */
export function readProfiles(dirs: string[]): ProfileText[] {
  const byName = new Map<string, ProfileText>();
  for (const dir of dirs) {
    if (!dir || !existsSync(dir)) continue;
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.xmi')).sort()) byName.set(f, { name: f, text: readFileSync(join(dir, f), 'utf8') });
  }
  return [...byName.values()];
}

/** The contract names the profiles select on (so the bridge knows which payload models it needs). */
export function profileContracts(profiles: ProfileText[]): Set<string> {
  const out = new Set<string>();
  for (const p of profiles) for (const m of p.text.matchAll(/<(?:requiredContract|anyContract)>([^<]+)</g)) out.add(m[1].trim());
  return out;
}

/** The nsPrefixes of the contract resources the profiles refer to (contract-<prefix>.xmi). */
export function profilePrefixes(profiles: ProfileText[]): Set<string> {
  const out = new Set<string>();
  for (const p of profiles) for (const m of p.text.matchAll(/href="contract-([A-Za-z0-9_.-]+)\.xmi#/g)) out.add(m[1]);
  return out;
}

export class MappingModel {
  readonly rs: ResourceSet = new EResourceSetImpl() as unknown as ResourceSet;
  readonly contracts = new Map<string, any>();
  private readonly importNotes: ImportNote[] = [];

  constructor() {
    metamodel();
    matterResource(this.rs);
  }

  /** Imports the payload model (Ecore text) of a runtime as a CWM package; gives its nsPrefix. */
  async addContractModel(ecore: string, source = 'model'): Promise<string> {
    const pkg: EPackage = await loadEcore(ecore, this.rs, `ecore-${this.contracts.size}-${source}.ecore`);
    const prefix = pkg.getNsPrefix() || pkg.getName() || 'model';
    if (this.contracts.has(prefix)) return prefix;
    const r = importEcore(pkg, this.rs);
    this.contracts.set(prefix, r.resource);
    this.importNotes.push(...r.notes);
    return prefix;
  }

  /** Loads the profiles, validates every device mapping and compiles the valid ones. */
  load(profiles: ProfileText[]): LoadReport {
    const findings: Finding[] = [];
    const mappings: EObject[] = [];
    for (const p of profiles) {
      const unresolved: string[] = [];
      const resource = newResource(this.rs, `profile-${p.name}`);
      try {
        quiet(() => resource.loadFromString(p.text), unresolved);
      } catch (error) {
        findings.push({ rule: 'M0', level: 'error', element: p.name, message: `${p.name} cannot be read: ${(error as Error).message}` });
        continue;
      }
      for (const root of resource.getContents().toArray() as EObject[]) {
        for (const e of walk(root)) if (kindOf(e) === 'DeviceMapping') mappings.push(e);
      }
    }
    findings.push(...validate(mappings));
    const bad = new Set(findings.filter((f) => f.level === 'error').map((f) => f.mapping).filter(Boolean));
    const compiled = mappings.filter((m) => !bad.has(nameOf(m))).map((m) => compile(m));
    return {
      profiles: profiles.map((p) => p.name), mappings: compiled, findings,
      rejected: mappings.map(nameOf).filter((n) => bad.has(n)), importNotes: [...this.importNotes],
    };
  }

  /** The DeviceMapping objects of the loaded profiles (for export and tests). */
  deviceMappings(): EObject[] {
    return (this.rs.getResources() as any).toArray()
      .filter((r: any) => String(r.getURI()).startsWith('profile-'))
      .flatMap((r: any) => (r.getContents().toArray() as EObject[]).flatMap((root) => [...walk(root)]))
      .filter((e: EObject) => kindOf(e) === 'DeviceMapping');
  }
}

/** The element and every element it contains. */
export function* walk(o: EObject): Generator<EObject> {
  yield o;
  const c: any = o.eContents();
  const items: EObject[] = Array.isArray(c) ? c : typeof c?.toArray === 'function' ? c.toArray() : [...(c ?? [])];
  for (const x of items) yield* walk(x);
}

export const SUPPORTED_MATTER_RESOURCE = MATTER_RESOURCE_URI;

function compileValue(v: EObject | undefined): CompiledValue {
  if (!v) return { kind: 'literal', text: '' };
  if (kindOf(v) === 'LiteralSource') return { kind: 'literal', text: String(get(v, 'literal') ?? '') };
  if (kindOf(v) === 'ParameterSource') return { kind: 'field', name: nameOf(get(v, 'field')) };
  const steps = list(v, 'path');
  const many = steps.findIndex((s) => isManyFeature(s));
  const filter = get(v, 'filter');
  const body = filter ? String(get(filter, 'body') ?? '') : '';
  const eq = body.indexOf('=');
  return {
    kind: 'path', steps: steps.map(nameOf), many,
    index: isSet(v, 'index') ? Number(get(v, 'index')) : undefined,
    filter: filter && eq > 0 ? { path: body.slice(0, eq).trim().split('.'), literal: body.slice(eq + 1).trim() } : undefined,
    fallback: get(v, 'fallback') ? compileValue(get(v, 'fallback')) : undefined,
    type: steps.length ? nameOf(get(steps[steps.length - 1], 'type')) : undefined,
  };
}

/** The upper bound of a feature from its first multiplicity range (1 when none). */
export function upperOf(f: EObject): number {
  const range = list(get(f, 'multiplicity'), 'range')[0];
  return range ? Number(get(range, 'upper') ?? 1) : 1;
}
export const isManyFeature = (f: EObject): boolean => { const u = upperOf(f); return u === -1 || u > 1; };

function compileConversions(o: EObject): CompiledConversion[] {
  return list(o, 'conversion').map((c): CompiledConversion => {
    switch (kindOf(c)) {
      case 'LinearConversion': return {
        kind: 'linear', factor: isSet(c, 'factor') ? Number(get(c, 'factor')) : 1, offset: isSet(c, 'offset') ? Number(get(c, 'offset')) : 0,
        round: get(c, 'round') === true, min: isSet(c, 'minimum') ? Number(get(c, 'minimum')) : undefined,
        max: isSet(c, 'maximum') ? Number(get(c, 'maximum')) : undefined,
      };
      case 'NegateConversion': return { kind: 'negate' };
      case 'FunctionConversion': return { kind: 'function', name: String(get(c, 'function')) };
      default: {
        const tm = get(c, 'typeMapping');
        return { kind: 'typemapping', source: nameOf(get(tm, 'sourceType')), target: nameOf(get(tm, 'targetType')) };
      }
    }
  });
}

function compile(m: EObject): CompiledDeviceMapping {
  const sel = get(m, 'selection');
  const deviceType = nameOf(get(m, 'deviceType'));
  const profile = String(m.eResource()?.getURI() ?? '').replace(/^profile-/, '');
  return {
    name: nameOf(m), profile, deviceType, kind: DEVICE_KINDS[deviceType],
    selection: {
      required: list<string>(sel, 'requiredContract').map(String), any: list<string>(sel, 'anyContract').map(String),
      absent: list<string>(sel, 'absentContract').map(String), tags: list<string>(sel, 'tag').map(String),
      idPattern: get(sel, 'idPattern') ?? undefined,
    },
    priority: Number(get(m, 'priority') ?? 0),
    group: get(m, 'exclusiveGroup') || undefined,
    suffix: get(m, 'endpointSuffix') || undefined,
    label: get(m, 'label') || undefined,
    clusters: list(m, 'ownedElement').filter((e) => kindOf(e) === 'ClusterMapping').map((cm) => ({
      cluster: nameOf(get(cm, 'cluster')),
      contract: String(get(cm, 'contract') ?? ''),
      optional: get(cm, 'optional') === true,
      attributes: list(cm, 'ownedElement').filter((e) => kindOf(e) === 'AttributeMapping').map((am) => ({
        attribute: nameOf(get(am, 'attribute')), type: nameOf(get(get(am, 'attribute'), 'type')),
        value: compileValue(get(am, 'value')), conversions: compileConversions(am),
      })),
      commands: list(cm, 'ownedElement').filter((e) => kindOf(e) === 'CommandMapping').map((c) => ({
        command: nameOf(get(c, 'command')), operation: nameOf(get(c, 'operation')),
        args: list(c, 'argument').map((a) => ({
          name: nameOf(get(a, 'parameter')), type: nameOf(get(get(a, 'parameter'), 'type')),
          value: compileValue(get(a, 'value')), conversions: compileConversions(a),
        })),
      })),
    })),
  };
}

// ---- run time: selection and evaluation (no EMF) ----

const glob = (pattern: string): RegExp => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);

/** True when the selection accepts an implementation with these contracts, tags and id. */
export function selects(s: CompiledSelection, device: { id: string; contracts: string[]; tags: string[] }): boolean {
  const has = (c: string) => device.contracts.includes(c);
  if (!s.required.every(has)) return false;
  if (s.any.length && !s.any.some(has)) return false;
  if (s.absent.some(has)) return false;
  if (s.tags.length && !s.tags.some((t) => device.tags.some((x) => x === t || x.startsWith(`${t}/`)))) return false;
  if (s.idPattern && !glob(s.idPattern).test(device.id)) return false;
  return true;
}

/**
 * The device mappings for one implementation: of each exclusive group the one with
 * the highest priority (then the first by name), and every mapping without a group.
 */
export function choose(mappings: CompiledDeviceMapping[], device: { id: string; contracts: string[]; tags: string[] }): CompiledDeviceMapping[] {
  const fit = mappings.filter((m) => selects(m.selection, device));
  const best = new Map<string, CompiledDeviceMapping>();
  const out: CompiledDeviceMapping[] = [];
  for (const m of fit) {
    if (!m.group) { out.push(m); continue; }
    const b = best.get(m.group);
    if (!b || m.priority > b.priority || (m.priority === b.priority && m.name < b.name)) best.set(m.group, m);
  }
  return [...best.values(), ...out];
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Reads a value along the steps; at the many step the element is picked by filter or index. */
export function evaluate(v: CompiledValue, context: unknown, fields: Record<string, unknown> = {}): unknown {
  if (v.kind === 'literal') return v.text;
  if (v.kind === 'field') return fields[v.name];
  let cur: unknown = context;
  for (let i = 0; i < v.steps.length && cur !== undefined && cur !== null; i++) {
    cur = isObj(cur) ? cur[v.steps[i]] : undefined;
    if (i === v.many && Array.isArray(cur)) {
      if (v.filter) {
        const f = v.filter;
        cur = cur.find((e) => String(f.path.reduce<any>((x, k) => (isObj(x) ? x[k] : undefined), e)) === f.literal);
      } else if (v.index !== undefined) {
        cur = cur[v.index];
      }
    }
  }
  if ((cur === undefined || cur === null) && v.fallback) return evaluate(v.fallback, context, fields);
  return cur ?? undefined;
}

const toBool = (v: unknown): boolean => v === true || v === 1 || v === 'true' || v === 'ON' || v === 'on' || v === '1';

/** Applies the conversions in order. */
export function convert(value: unknown, conversions: CompiledConversion[]): unknown {
  let v = value;
  for (const c of conversions) {
    if (v === undefined || v === null) return v;
    switch (c.kind) {
      case 'linear': {
        let n = Number(v) * c.factor + c.offset;
        if (!Number.isFinite(n)) return undefined;
        if (c.round) n = Math.round(n);
        if (c.min !== undefined) n = Math.max(c.min, n);
        if (c.max !== undefined) n = Math.min(c.max, n);
        v = n;
        break;
      }
      case 'negate': v = !toBool(v); break;
      case 'function':
        if (c.name === 'luxToMatter') { const lux = Number(v); v = lux <= 0 ? 0 : Math.min(0xfffe, Math.max(1, Math.round(10000 * Math.log10(lux) + 1))); }
        else if (c.name === 'matterToLux') v = Math.round(10 ** ((Number(v) - 1) / 10000));
        else if (c.name === 'boolean') v = toBool(v);
        else if (c.name === 'occupancyBitmap') v = { occupied: toBool(v) };
        break;
      case 'typemapping':
        v = typed(v, c.target);
        break;
    }
  }
  return v;
}

/** Coerces a value to a type of the Matter or Ecore type system (bool, uint8, EInt, EDouble, ...). */
export function typed(v: unknown, type: string | undefined): unknown {
  if (v === undefined || v === null || !type) return v;
  if (/^(bool|EBoolean|EBooleanObject|Boolean)$/.test(type)) return typeof v === 'boolean' ? v : toBool(v);
  if (/^(u?int\d+|EInt|EIntegerObject|ELong|ELongObject|EShort|Integer|temperature|percent|percent100ths|level|enum\d+)$/.test(type)) {
    const n = typeof v === 'number' ? v : Number(v);
    return Number.isFinite(n) ? Math.round(n) : undefined;
  }
  if (/^(EDouble|EDoubleObject|EFloat|EFloatObject|single|double|Float)$/.test(type)) {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return v;
}

/**
 * The attribute values of the clusters that read the contract, from one getState
 * answer: { onOff: { onOff: true }, levelControl: { currentLevel: 120 } }.
 */
export function stateOf(mapping: CompiledDeviceMapping, contract: string, state: unknown): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const c of mapping.clusters) {
    if (c.contract !== contract) continue;
    for (const a of c.attributes) {
      const raw = evaluate(a.value, state);
      if (raw === undefined) continue;
      const v = a.conversions.length ? convert(raw, a.conversions) : raw;
      const value = isObj(v) ? v : typed(v, a.type);
      if (value === undefined) continue;
      const behavior = c.cluster.charAt(0).toLowerCase() + c.cluster.slice(1);
      (out[behavior] ??= {})[a.attribute] = value;
    }
  }
  return out;
}

/** The DDSR call of a Matter command: contract, operation and arguments; undefined when not mapped. */
export function commandCall(mapping: CompiledDeviceMapping, cluster: string, command: string, fields: Record<string, unknown>):
  { contract: string; operation: string; args: Record<string, unknown> } | undefined {
  for (const c of mapping.clusters) {
    if (c.cluster !== cluster) continue;
    const cmd = c.commands.find((x) => x.command === command);
    if (!cmd) continue;
    const args: Record<string, unknown> = {};
    for (const a of cmd.args) {
      const raw = evaluate(a.value, undefined, fields);
      args[a.name] = typed(a.conversions.length ? convert(raw, a.conversions) : raw, a.type);
    }
    return { contract: c.contract, operation: cmd.operation, args };
  }
  return undefined;
}

// for the validator
export { get, isA, isProxy, kindOf, list, nameOf, owner };
