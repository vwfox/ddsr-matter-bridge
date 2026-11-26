/**
 * The CWM metamodel in EMFTs: loads the CWM Ecores (model/cwm, copied from
 * org.eclipse.daanse.cwm), resource.sensinact and mapping.sensinact (model/daanse,
 * for the ValueSource classes) and the new resource.matter and mapping.matter
 * (model/matter) as dynamic packages, and gives small helpers to make, read and
 * write CWM objects without generated classes.
 *
 * EMFTs does not keep the opposite of a reference (e.g. Feature.owner of
 * Classifier.feature) and does not replace proxies in lists. So: the owner of an
 * element is its container (owner()), and every read of a reference resolves proxies
 * through the resource set of the object (get(), list()).
 */
import {
  EcoreUtil, EPackageRegistry, EResourceSetImpl, registerEcorePackage, URI, XMIResourceFactory,
  type EClass, type EObject, type EPackage, type ResourceSet,
} from '@emfts/core';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const NS = {
  core: 'http://www.omg.org/spec/CWM/1.1/objectmodel/core',
  relationships: 'http://www.omg.org/spec/CWM/1.1/objectmodel/relationships',
  behavioral: 'http://www.omg.org/spec/CWM/1.1/objectmodel/behavioral',
  datatypes: 'http://www.omg.org/spec/CWM/1.1/foundation/datatypes',
  typemapping: 'http://www.omg.org/spec/CWM/1.1/foundation/typemapping',
  expressions: 'http://www.omg.org/spec/CWM/1.1/foundation/expressions',
  businessinformation: 'http://www.omg.org/spec/CWM/1.1/foundation/businessinformation',
  softwaredeployment: 'http://www.omg.org/spec/CWM/1.1/foundation/softwaredeployment',
  transformation: 'http://www.omg.org/spec/CWM/1.1/analysis/transformation',
  sensinact: 'https://www.daanse.org/spec/org.eclipse.daanse.cwm.model.daanse.resource.sensinact',
  sensinactmapping: 'https://www.daanse.org/spec/org.eclipse.daanse.cwm.model.daanse.mapping.sensinact',
  matter: 'https://www.daanse.org/spec/org.eclipse.daanse.cwm.model.daanse.resource.matter',
  mattermapping: 'https://www.daanse.org/spec/org.eclipse.daanse.cwm.model.daanse.mapping.matter',
} as const;

export type Pkg = keyof typeof NS;

/** Ecore files in load order (a package after the packages it refers to). */
const FILES: [Pkg, string][] = [
  ['core', 'cwm/core.ecore'], ['relationships', 'cwm/relationships.ecore'], ['behavioral', 'cwm/behavioral.ecore'],
  ['datatypes', 'cwm/datatypes.ecore'], ['typemapping', 'cwm/typemapping.ecore'], ['expressions', 'cwm/expressions.ecore'],
  ['businessinformation', 'cwm/businessinformation.ecore'], ['softwaredeployment', 'cwm/softwaredeployment.ecore'],
  ['transformation', 'cwm/transformation.ecore'], ['sensinact', 'daanse/sensinact.ecore'],
  ['sensinactmapping', 'daanse/sensinactmapping.ecore'], ['matter', 'matter/resource.matter.ecore'],
  ['mattermapping', 'matter/mapping.matter.ecore'],
];

export const xmi = new XMIResourceFactory();
const packages = new Map<Pkg, EPackage>();

/** Runs a load; the EMFTs warnings for unresolved references go to the list (or are dropped). */
export function quiet<T>(load: () => T, unresolved?: string[]): T {
  const warn = console.warn;
  console.warn = (...args: unknown[]) => {
    const text = String(args[0]);
    if (text.startsWith('[XMLHandler] Forward ref UNRESOLVED')) { unresolved?.push(text); return; }
    warn.apply(console, args);
  };
  try { return load(); } finally { console.warn = warn; }
}

/** Loads all metamodel packages once and registers them by nsURI. */
export function metamodel(modelDir = new URL('../../model', import.meta.url).pathname): Map<Pkg, EPackage> {
  if (packages.size) return packages;
  registerEcorePackage();
  for (const [key, file] of FILES) {
    const known = EPackageRegistry.INSTANCE.getEPackage(NS[key]);
    if (known) { packages.set(key, known); continue; }
    const rs = new EResourceSetImpl();
    const resource = xmi.createResource(URI.createURI(file.split('/').pop()!)) as any;
    rs.getResources().add(resource);
    quiet(() => resource.loadFromString(readFileSync(join(modelDir, file), 'utf8')));
    const pkg = resource.getContents().get(0) as EPackage;
    if (pkg.getNsURI() !== NS[key]) throw new Error(`${file} declares ${pkg.getNsURI()}, expected ${NS[key]}`);
    EPackageRegistry.INSTANCE.set(NS[key], pkg);
    packages.set(key, pkg);
  }
  return packages;
}

export function eClass(pkg: Pkg, name: string): EClass {
  const c = metamodel().get(pkg)!.getEClassifier(name) as EClass | null;
  if (!c) throw new Error(`${pkg} has no class ${name}`);
  return c;
}

/** Makes an instance of pkg::name and sets the values (lists are added, undefined is skipped). */
export function make(pkg: Pkg, name: string, values: Record<string, unknown> = {}): EObject {
  const o = metamodel().get(pkg)!.getEFactoryInstance().create(eClass(pkg, name));
  for (const [k, v] of Object.entries(values)) if (v !== undefined) set(o, k, v);
  return o;
}

function feature(o: EObject, name: string) {
  const f = o.eClass().getEStructuralFeature(name);
  if (!f) throw new Error(`${o.eClass().getName()} has no feature ${name}`);
  return f;
}

export function has(o: EObject, name: string): boolean {
  return !!o.eClass().getEStructuralFeature(name);
}

/** Sets a feature; for a many-valued feature the values are added. */
export function set(o: EObject, name: string, value: unknown): void {
  const f = feature(o, name);
  if (f.isMany()) {
    const l = o.eGet(f) as any;
    for (const v of (Array.isArray(value) ? value : [value])) l.add(v);
  } else if ((f.getEType() as any)?.eClass?.().getName() === 'EEnum') {
    const literal = (f.getEType() as any).getEEnumLiteral(value as string);
    if (!literal) throw new Error(`${name}: no literal ${String(value)}`);
    o.eSet(f, literal.getInstance?.() ?? literal);
  } else {
    o.eSet(f, value);
  }
}

export function add(o: EObject, name: string, ...values: EObject[]): void {
  const l = o.eGet(feature(o, name)) as any;
  for (const v of values) l.add(v);
}

function resolve(value: any, context: EObject): any {
  if (value && typeof value.eIsProxy === 'function' && value.eIsProxy()) {
    const rs = context.eResource()?.getResourceSet();
    // all resources of the bridge have flat names: the proxy URI is the resource URI as it is
    if (rs) return EcoreUtil.resolveWithResourceSet(value, rs as ResourceSet);
  }
  return value;
}

/** A single value (references resolved); undefined when the feature does not exist or is unset. */
export function get<T = any>(o: EObject | null | undefined, name: string): T | undefined {
  if (!o) return undefined;
  const f = o.eClass().getEStructuralFeature(name);
  if (!f) return undefined;
  if (f.isMany()) return list(o, name) as any;
  const v = o.eGet(f);
  return (v === null ? undefined : resolve(v, o)) as T;
}

export function isSet(o: EObject, name: string): boolean {
  const f = o.eClass().getEStructuralFeature(name);
  return !!f && o.eIsSet(f);
}

/** The values of a many-valued feature (references resolved). */
export function list<T = EObject>(o: EObject | null | undefined, name: string): T[] {
  if (!o) return [];
  const f = o.eClass().getEStructuralFeature(name);
  if (!f) return [];
  const v = o.eGet(f) as any;
  const arr: any[] = !v ? [] : Array.isArray(v) ? v : typeof v.toArray === 'function' ? v.toArray() : [...v];
  return arr.map((x) => resolve(x, o));
}

export const nameOf = (o: EObject | null | undefined): string => (o ? String(get(o, 'name') ?? '') : '');
export const kindOf = (o: EObject | null | undefined): string => o?.eClass().getName() ?? '';
export const isProxy = (o: any): boolean => !!o && typeof o.eIsProxy === 'function' && o.eIsProxy();

/** True when o is an instance of pkg::name or of a subclass. */
export function isA(o: EObject | null | undefined, pkg: Pkg, name: string): boolean {
  if (!o || isProxy(o)) return false;
  const c = eClass(pkg, name);
  return o.eClass() === c || (o.eClass().getEAllSuperTypes().toArray() as EClass[]).includes(c);
}

/** The owner of a feature or the namespace of an element: its container (see the header). */
export const owner = (o: EObject | null | undefined): EObject | undefined => (o?.eContainer() as EObject | null) ?? undefined;

/** The qualified name: the names of the containers and of the element, dot separated. */
export function pathOf(o: EObject): string {
  const names: string[] = [];
  for (let e: EObject | null = o; e; e = e.eContainer()) {
    const n = has(e, 'name') ? get(e, 'name') : undefined;
    if (n) names.unshift(String(n));
  }
  return names.join('.');
}

/** A new XMI resource in a resource set. */
export function newResource(rs: ResourceSet, uri: string): any {
  const r = xmi.createResource(URI.createURI(uri)) as any;
  rs.getResources().add(r);
  // EMFTs: adding to the list does not always set the back link the proxy resolution needs
  if (!r.getResourceSet?.()) r.setResourceSet?.(rs);
  return r;
}

/** A tagged value on a model element (CWM has no annotations; TaggedValue is its way). */
export function tag(o: EObject, key: string, value: string): void {
  add(o, 'taggedValue', make('core', 'TaggedValue', { tag: key, value }));
}

export function tagOf(o: EObject, key: string): string | undefined {
  return list(o, 'taggedValue').map((t) => [get(t, 'tag'), get(t, 'value')]).find(([k]) => k === key)?.[1];
}
