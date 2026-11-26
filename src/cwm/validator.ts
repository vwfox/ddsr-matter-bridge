/**
 * MatterMappingValidator: the rules of mapping.matter, in the style of
 * SensinactMappingModelValidator (S1 to S8 of mapping.sensinact):
 *
 * - M0 references: every reference resolves (device type, cluster, attribute, command,
 *   operation, parameter, path step); a profile file can be read.
 * - M1 completeness: a device mapping names a device type the bridge can serve, a source
 *   class and a selection with at least one required contract; every application cluster
 *   the device type requires (not Descriptor, Identify, Groups, ScenesManagement) has a
 *   non-optional ClusterMapping; a ClusterMapping names cluster, contract and source class;
 *   an AttributeMapping maps an attribute of its cluster, once, and has a value.
 * - M2 paths: the first step is a feature of the source class of the ClusterMapping (an
 *   attribute of it or of an ancestor, or a navigable association end seen from it), every
 *   further step a feature of the type of the step before; a step that holds many values
 *   needs an index or a filter; a filter is "path=literal"; an index is not negative.
 * - M3 types: the value of a path fits the type of the attribute, or a conversion is given;
 *   a literal can be read as the type.
 * - M4 commands: the command is a command of the cluster; the operation is an operation of
 *   the source class (or an ancestor); every parameter (kind in) of the operation has
 *   exactly one ArgumentMapping; a ParameterSource names a field of the command.
 * - M5 units: an attribute with a unit (tagged value "unit", e.g. 0.01 Cel) read along a path
 *   has a LinearConversion or a FunctionConversion.
 * - M6 actuator commands: a mapped OnOff cluster maps the commands on and off; a mapped
 *   LevelControl maps moveToLevel and moveToLevelWithOnOff (an error when neither, a
 *   warning when one is missing).
 * - M7 names: device mapping names are unique; mappings that can give bridged devices of
 *   one implementation together (not in the same exclusive group) have other endpoint suffixes.
 * - M8 (warning) selection: the contract of a non-optional ClusterMapping is a required
 *   contract of the selection (else the mapping can select an implementation without it).
 */
import type { EObject } from '@emfts/core';
import { DEVICE_KINDS, isManyFeature, walk } from './mapping-model.ts';
import { TAG_UNIT, UTILITY_CLUSTERS } from './matter-resource.ts';
import { get, isProxy, kindOf, list, nameOf, owner, tagOf } from './model.ts';

export interface Finding {
  rule: string;
  level: 'error' | 'warning';
  /** The name of the device mapping the finding is about. */
  mapping?: string;
  element: string;
  message: string;
}

/** The Ecore data types that fit a Matter data type without a conversion. */
const FITS: Record<string, RegExp> = {
  EBoolean: /^bool$/, EBooleanObject: /^bool$/,
  EInt: /^(u?int(8|16|32|64)|enum\d+|level)$/, EIntegerObject: /^(u?int(8|16|32|64)|enum\d+)$/,
  ELong: /^(u?int(8|16|32|64))$/, EShort: /^(u?int(8|16|32|64))$/, EByte: /^(u?int(8|16|32|64))$/,
  EString: /^(string|char_string)$/,
};

/** The element and the parents of a class (Generalization child -> parent), nearest first. */
export function lineage(cls: EObject | undefined): EObject[] {
  const out: EObject[] = [];
  const visit = (c: EObject | undefined) => {
    if (!c || out.includes(c)) return;
    out.push(c);
    const root = (() => { let r: EObject = c; while (r.eContainer()) r = r.eContainer() as EObject; return r; })();
    for (const e of walk(root)) if (kindOf(e) === 'Generalization' && get(e, 'child') === c) visit(get(e, 'parent'));
  };
  visit(cls);
  return out;
}

/** The class a feature is a step from: the owner of an attribute, the type of the other end of an association end. */
export function holder(f: EObject): EObject | undefined {
  if (kindOf(f) === 'AssociationEnd') {
    const others = list(owner(f), 'feature').filter((x) => x !== f && kindOf(x) === 'AssociationEnd');
    return others.length === 1 ? get(others[0], 'type') : undefined;
  }
  return owner(f);
}

const isStepFrom = (f: EObject, context: EObject | undefined): boolean =>
  !(kindOf(f) === 'AssociationEnd' && get(f, 'isNavigable') === false) && lineage(context).includes(holder(f) as EObject);

export function validate(mappings: EObject[]): Finding[] {
  const findings: Finding[] = [];
  const seen = new Map<string, number>();
  for (const m of mappings) seen.set(nameOf(m), (seen.get(nameOf(m)) ?? 0) + 1);
  for (const [n, count] of seen) if (count > 1) findings.push({ rule: 'M7', level: 'error', mapping: n, element: n, message: `${count} device mappings are named ${n}` });
  for (const m of mappings) findings.push(...validateMapping(m));
  // M7: suffixes of mappings that can apply together
  const bySuffix = new Map<string, EObject[]>();
  for (const m of mappings) {
    const s = String(get(m, 'endpointSuffix') ?? '');
    bySuffix.set(s, [...(bySuffix.get(s) ?? []), m]);
  }
  for (const [suffix, ms] of bySuffix) {
    for (let i = 0; i < ms.length; i++) for (let j = i + 1; j < ms.length; j++) {
      const a = ms[i], b = ms[j];
      const ga = get(a, 'exclusiveGroup'), gb = get(b, 'exclusiveGroup');
      if (ga && ga === gb) continue;
      if (!overlap(a, b)) continue;
      findings.push({
        rule: 'M7', level: 'error', mapping: nameOf(b), element: nameOf(b),
        message: `${nameOf(b)} and ${nameOf(a)} can both apply to one implementation and have the same endpoint suffix "${suffix}"`,
      });
    }
  }
  return findings;
}

/** True when two selections can accept the same implementation (no contract one requires the other excludes). */
function overlap(a: EObject, b: EObject): boolean {
  const sa = get(a, 'selection'), sb = get(b, 'selection');
  const req = (s: EObject) => list<string>(s, 'requiredContract').map(String);
  const abs = (s: EObject) => list<string>(s, 'absentContract').map(String);
  if (req(sa).some((c) => abs(sb).includes(c)) || req(sb).some((c) => abs(sa).includes(c))) return false;
  // sensors of different contracts can apply together; mappings with the same required contracts too
  return true;
}

function validateMapping(m: EObject): Finding[] {
  const out: Finding[] = [];
  const name = nameOf(m) || '(unnamed)';
  const err = (rule: string, element: string, message: string) => out.push({ rule, level: 'error', mapping: name, element, message: `${name}: ${message}` });
  const warn = (rule: string, element: string, message: string) => out.push({ rule, level: 'warning', mapping: name, element, message: `${name}: ${message}` });
  const ref = (o: EObject, feature: string, what: string): EObject | undefined => {
    const v = get(o, feature);
    if (!v) { err('M1', what, `${what} is not set`); return undefined; }
    if (isProxy(v)) { err('M0', what, `${what} does not resolve (${String((v as any).eProxyURI?.() ?? '')})`); return undefined; }
    return v;
  };

  const deviceType = ref(m, 'deviceType', 'deviceType');
  if (deviceType && !DEVICE_KINDS[nameOf(deviceType)]) err('M1', 'deviceType', `the bridge cannot serve the device type ${nameOf(deviceType)}`);
  const sources = list(m, 'sourceClass');
  if (!sources.length) err('M1', 'sourceClass', 'names no source class');
  for (const s of sources) if (isProxy(s)) err('M0', 'sourceClass', `a source class does not resolve (${String((s as any).eProxyURI?.() ?? '')})`);
  const sel = get(m, 'selection');
  const required = list<string>(sel, 'requiredContract').map(String);
  if (!sel || !required.length) err('M1', 'selection', 'the selection names no required contract');

  const clusterMappings = list(m, 'ownedElement').filter((e) => kindOf(e) === 'ClusterMapping');
  const mappedClusters = new Set<string>();
  for (const cm of clusterMappings) {
    const cmName = `${name}.${nameOf(cm)}`;
    const cluster = ref(cm, 'cluster', `${cmName}.cluster`);
    const contract = String(get(cm, 'contract') ?? '');
    if (!contract) err('M1', cmName, `${nameOf(cm)} names no contract`);
    const source = ref(cm, 'sourceClass', `${cmName}.sourceClass`);
    const optional = get(cm, 'optional') === true;
    if (cluster && !optional) mappedClusters.add(nameOf(cluster));
    if (contract && !optional && !required.includes(contract)) {
      warn('M8', cmName, `the contract ${contract} of ${nameOf(cm)} is no required contract of the selection`);
    }
    const attributes = new Set<EObject>();
    for (const am of list(cm, 'ownedElement').filter((e) => kindOf(e) === 'AttributeMapping')) {
      const amName = `${cmName}.${nameOf(am)}`;
      const attribute = ref(am, 'attribute', `${amName}.attribute`);
      if (attribute && cluster && owner(attribute) !== cluster) err('M1', amName, `${nameOf(attribute)} is no attribute of ${nameOf(cluster)}`);
      if (attribute && attributes.has(attribute)) err('M1', amName, `maps ${nameOf(attribute)} twice`);
      if (attribute) attributes.add(attribute);
      const value = get(am, 'value');
      if (!value) { err('M1', amName, `${nameOf(am)} has no value`); continue; }
      const conversions = list(am, 'conversion');
      const endType = checkValue(value, source, amName, err, warn);
      if (attribute) {
        const target = nameOf(get(attribute, 'type'));
        if (kindOf(value) === 'PathSource' && endType && !conversions.length && !(FITS[endType]?.test(target))) {
          err('M3', amName, `the path gives ${endType}, ${nameOf(attribute)} is ${target}: a conversion is needed`);
        }
        if (kindOf(value) === 'LiteralSource' && /^(u?int\d+|bool)$/.test(target)) {
          const lit = String(get(value, 'literal') ?? '');
          if (target === 'bool' ? !/^(true|false)$/.test(lit) : !Number.isFinite(Number(lit))) err('M3', amName, `the literal '${lit}' is no ${target}`);
        }
        const unit = tagOf(attribute, TAG_UNIT);
        if (unit && kindOf(value) === 'PathSource' && !conversions.some((c) => /^(LinearConversion|FunctionConversion)$/.test(kindOf(c)))) {
          err('M5', amName, `${nameOf(attribute)} is in "${unit}": a linear or function conversion is needed`);
        }
      }
    }
    const commands = new Set<string>();
    for (const c of list(cm, 'ownedElement').filter((e) => kindOf(e) === 'CommandMapping')) {
      const cName = `${cmName}.${nameOf(c)}`;
      const command = ref(c, 'command', `${cName}.command`);
      const operation = ref(c, 'operation', `${cName}.operation`);
      if (command && cluster && owner(command) !== cluster) err('M4', cName, `${nameOf(command)} is no command of ${nameOf(cluster)}`);
      if (command) commands.add(nameOf(command));
      if (operation && source && !lineage(source).includes(owner(operation) as EObject)) {
        err('M4', cName, `${nameOf(operation)} is no operation of ${nameOf(source)} or its ancestors`);
      }
      const params = list(operation, 'parameter').filter((p) => !/^pdk_(return|out)$/.test(directionOf(p)));
      const args = list(c, 'argument');
      for (const p of params) {
        const n = args.filter((a) => get(a, 'parameter') === p).length;
        if (n !== 1) err('M4', cName, `parameter ${nameOf(p)} of ${nameOf(operation)} has ${n} argument mappings, needs exactly 1`);
      }
      for (const a of args) {
        const p = get(a, 'parameter');
        if (!p || isProxy(p)) { err('M0', cName, `argument ${nameOf(a)}: the parameter does not resolve`); continue; }
        if (!params.includes(p)) err('M4', cName, `argument ${nameOf(a)}: ${nameOf(p)} is no parameter of ${nameOf(operation)}`);
        const v = get(a, 'value');
        if (!v) { err('M1', cName, `argument ${nameOf(a)} has no value`); continue; }
        if (kindOf(v) === 'ParameterSource') {
          const f = get(v, 'field');
          if (!f || isProxy(f)) err('M0', cName, `argument ${nameOf(a)}: the field does not resolve`);
          else if (command && owner(f) !== command) err('M4', cName, `argument ${nameOf(a)}: ${nameOf(f)} is no field of ${nameOf(command)}`);
        }
      }
    }
    if (cluster && nameOf(cluster) === 'OnOff' && !optional) {
      for (const c of ['on', 'off']) if (!commands.has(c)) err('M6', cmName, `OnOff does not map the command ${c}`);
    }
    if (cluster && nameOf(cluster) === 'LevelControl' && !optional) {
      const has = ['moveToLevel', 'moveToLevelWithOnOff'].filter((c) => commands.has(c));
      if (!has.length) err('M6', cmName, 'LevelControl maps neither moveToLevel nor moveToLevelWithOnOff');
      else if (has.length === 1) warn('M6', cmName, `LevelControl maps only ${has[0]}`);
    }
  }
  if (deviceType) {
    for (const c of list(deviceType, 'requiredCluster')) {
      if (UTILITY_CLUSTERS.has(nameOf(c))) continue;
      if (!mappedClusters.has(nameOf(c))) err('M1', name, `the device type ${nameOf(deviceType)} requires the cluster ${nameOf(c)}, which is not mapped`);
    }
  }
  return out;
}

/** The direction of a parameter: pdk_in, pdk_out, pdk_inout, pdk_return. */
export function directionOf(p: EObject): string {
  const k: any = get(p, 'kind');
  if (k === undefined || k === null) return 'pdk_in';
  return typeof k === 'string' ? k : String(k.getName?.() ?? k.getLiteral?.() ?? k);
}

/** M2 for a value source and its fallbacks; gives the type name the path ends with. */
function checkValue(v: EObject, context: EObject | undefined, where: string,
  err: (r: string, e: string, m: string) => void, warn: (r: string, e: string, m: string) => void): string | undefined {
  if (kindOf(v) !== 'PathSource') return undefined;
  const steps = list(v, 'path');
  if (!steps.length) { err('M2', where, 'a path without a step'); return undefined; }
  let ctx = context;
  let manyAt = -1;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (isProxy(s)) { err('M0', where, `step ${i + 1} does not resolve (${String((s as any).eProxyURI?.() ?? '')})`); return undefined; }
    if (!isStepFrom(s, ctx)) { err('M2', where, `step ${i + 1} ${nameOf(s)} is no feature of ${nameOf(ctx)}`); return undefined; }
    if (isManyFeature(s) && manyAt < 0) manyAt = i;
    else if (isManyFeature(s)) err('M2', where, `the path crosses a second step that holds many values (${nameOf(s)})`);
    ctx = get(s, 'type');
  }
  const filter = get(v, 'filter');
  const index = get(v, 'index');
  if (manyAt >= 0 && !filter && (index === undefined || index === null)) err('M2', where, `step ${nameOf(steps[manyAt])} holds many values: an index or a filter is needed`);
  if (manyAt < 0 && (filter || (index !== undefined && index !== null && (v as any).eIsSet?.(v.eClass().getEStructuralFeature('index'))))) {
    err('M2', where, 'picks an element, but no step holds many values');
  }
  if (filter && !/^[A-Za-z_][\w.]*=.+$/.test(String(get(filter, 'body') ?? ''))) err('M2', where, "the filter is no 'path=literal'");
  if (typeof index === 'number' && index < 0) err('M2', where, 'the index is negative');
  const fallback = get(v, 'fallback');
  if (fallback) checkValue(fallback, context, `${where} (fallback)`, err, warn);
  return nameOf(ctx);
}
