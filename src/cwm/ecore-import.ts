/**
 * Ecore -> CWM: imports an EPackage (the payload model of a DDSR contract, as the
 * broker gives it at GET /models?nsURI=...) as a CWM class model. It is the opposite
 * direction of CwmToEcore (org.eclipse.daanse.cwm emf/ecore) and follows its rules:
 *
 *   EPackage      -> core::Package (nested packages: ownedElement)
 *   EClass        -> core::Class (isAbstract); each super type -> relationships::Generalization
 *   EAttribute    -> core::Attribute (type: the data type, multiplicity, changeability, ordering)
 *   EReference    -> relationships::Association with two AssociationEnds: the end named as the
 *                    reference (navigable, its type the target class, its multiplicity), and the
 *                    other end (typed by the owner class; navigable only with an eOpposite; named
 *                    as the eOpposite, else as the EMOF annotation Property.oppositeRoleName, else
 *                    <owner>_<reference>). A containment makes the other end the composite
 *                    (aggregation describes the classifier at its end, OMG CWM 1.1, 4.5.1).
 *                    An eOpposite pair becomes one association.
 *   EDataType     -> core::DataType; EEnum -> datatypes::Enumeration with EnumerationLiterals
 *   Ecore types   -> core::DataTypes of a typemapping::TypeSystem "ecore" (EString, EInt, ...),
 *                    shared by all imports in one resource set (resource ecore-types.xmi)
 *   EOperation    -> behavioral::Operation (a feature of the class) with behavioral::Parameters
 *                    (kind in) and a return parameter (kind return)
 *
 * Every CWM element gets an xmi:id (the qualified name: <nsPrefix>.<Class>.<feature>,
 * operations <nsPrefix>.<Class>.<operation>()) so that mapping files can refer to it,
 * a tagged value daanse.ecore.uri with the URI of its Ecore source (the counterpart of
 * the annotation http://daanse.eclipse.org/cwm/Element of CwmToEcore), and an entry in
 * the trace (CWM element <-> Ecore element).
 */
import type { EClass, EClassifier, EObject, EPackage, ResourceSet } from '@emfts/core';
import { add, get, list, make, newResource, set, tag } from './model.ts';

/** Tag of every imported element: the URI of the Ecore element it comes from. */
export const TAG_ECORE_URI = 'daanse.ecore.uri';
const EMOF = 'http://schema.omg.org/spec/MOF/2.0/emof.xml';
const ECORE_NS = 'http://www.eclipse.org/emf/2002/Ecore';
export const ECORE_TYPES_URI = 'ecore-types.xmi';

export interface ImportNote { level: 'error' | 'warning' | 'info'; code: string; path: string; message: string }

export interface ImportResult {
  /** The resource that holds the CWM package (URI contract-<nsPrefix>.xmi). */
  resource: any;
  package: EObject;
  /** CWM element -> Ecore element. */
  toEcore: Map<EObject, EObject>;
  /** Ecore element -> CWM element (for a reference: its association end). */
  toCwm: Map<EObject, EObject>;
  notes: ImportNote[];
}

/** The URI of the resource an EPackage is imported into. */
export const contractResourceUri = (prefix: string): string => `contract-${prefix}.xmi`;

const ename = (o: any): string => String(o?.getName?.() ?? '');

/** The ecore TypeSystem of a resource set: one DataType per Ecore data type, made on demand. */
function ecoreTypes(rs: ResourceSet): { resource: any; system: EObject; type(name: string): EObject } {
  let resource = (rs.getResources() as any).toArray().find((r: any) => String(r.getURI()) === ECORE_TYPES_URI);
  if (!resource) {
    resource = newResource(rs, ECORE_TYPES_URI);
    const system = make('typemapping', 'TypeSystem', { name: 'ecore', version: '2.0' });
    tag(system, TAG_ECORE_URI, ECORE_NS);
    resource.getContents().add(system);
    resource.setID(system, 'ecore');
  }
  const system = resource.getContents().get(0) as EObject;
  return {
    resource, system,
    type(name: string) {
      const known = list(system, 'ownedElement').find((e) => get(e, 'name') === name);
      if (known) return known;
      const dt = make('core', 'DataType', { name });
      tag(dt, TAG_ECORE_URI, `${ECORE_NS}#//${name}`);
      add(system, 'ownedElement', dt);
      resource.setID(dt, `ecore.${name}`);
      return dt;
    },
  };
}

function multiplicity(lower: number, upper: number): EObject {
  const m = make('core', 'Multiplicity');
  add(m, 'range', make('core', 'MultiplicityRange', { lower, upper }));
  return m;
}

/** Imports an EPackage into a new resource of the resource set. */
export function importEcore(ePackage: EPackage, rs: ResourceSet): ImportResult {
  const prefix = ePackage.getNsPrefix() || ePackage.getName() || 'model';
  const nsURI = ePackage.getNsURI() ?? '';
  const resource = newResource(rs, contractResourceUri(prefix));
  const types = ecoreTypes(rs);
  const toEcore = new Map<EObject, EObject>();
  const toCwm = new Map<EObject, EObject>();
  const notes: ImportNote[] = [];
  const record = (cwm: EObject, ecore: EObject, id: string, uri: string) => {
    toEcore.set(cwm, ecore);
    toCwm.set(ecore, cwm);
    resource.setID(cwm, id);
    tag(cwm, TAG_ECORE_URI, uri);
  };

  const root = make('core', 'Package', { name: ePackage.getName() });
  resource.getContents().add(root);
  record(root, ePackage as unknown as EObject, prefix, nsURI);

  const classifiers = new Map<EClassifier, EObject>();
  const all: { pkg: EPackage; cwm: EObject; path: string }[] = [];
  // packages and classifiers first, so that every type is there before the features refer to it
  const walk = (pkg: EPackage, cwm: EObject, path: string, fragment: string) => {
    all.push({ pkg, cwm, path });
    for (const c of (pkg.getEClassifiers() as any).toArray() as EClassifier[]) {
      const kind = (c as any).eClass().getName();
      const id = `${path}.${ename(c)}`;
      const uri = `${nsURI}#${fragment}/${ename(c)}`;
      let element: EObject;
      if (kind === 'EClass') {
        element = make('core', 'Class', { name: ename(c), isAbstract: !!(c as EClass).isAbstract() });
      } else if (kind === 'EEnum') {
        element = make('datatypes', 'Enumeration', { name: ename(c) });
        for (const l of (c as any).getELiterals().toArray()) {
          const literal = make('datatypes', 'EnumerationLiteral', { name: ename(l) });
          set(literal, 'value', make('core', 'Expression', { body: String(l.getValue()), language: 'Ecore' }));
          add(element, 'literal', literal);
          record(literal, l, `${id}.${ename(l)}`, `${uri}/${ename(l)}`);
        }
      } else {
        element = make('core', 'DataType', { name: ename(c) });
      }
      add(cwm, 'ownedElement', element);
      record(element, c as unknown as EObject, id, uri);
      classifiers.set(c, element);
    }
    for (const sub of (pkg.getESubpackages() as any).toArray() as EPackage[]) {
      const p = make('core', 'Package', { name: sub.getName() });
      add(cwm, 'ownedElement', p);
      record(p, sub as unknown as EObject, `${path}.${sub.getName()}`, `${nsURI}#${fragment}/${sub.getName()}`);
      walk(sub, p, `${path}.${sub.getName()}`, `${fragment}/${sub.getName()}`);
    }
  };
  walk(ePackage, root, prefix, '/');

  /** The CWM classifier for an Ecore type: imported, an Ecore data type, or undefined (noted). */
  const typeOf = (t: any, where: string): EObject | undefined => {
    if (!t) return undefined;
    const own = classifiers.get(t);
    if (own) return own;
    const owner = t.getEPackage?.();
    if (owner?.getNsURI?.() === ECORE_NS || (!owner && /^E[A-Z]/.test(ename(t)))) return types.type(ename(t));
    if (t.eClass?.().getName() !== 'EClass') return types.type(ename(t) || 'EJavaObject');
    notes.push({ level: 'warning', code: 'EXTERNAL', path: where, message: `type ${ename(t)} of ${owner?.getNsURI?.() ?? 'an unknown package'} is not imported` });
    return undefined;
  };

  const imported = new Set<EObject>();
  for (const [c, cls] of classifiers) {
    if ((c as any).eClass().getName() !== 'EClass') continue;
    const ec = c as EClass;
    const id = String((cls as any).eResource().getID(cls));
    const uri = `${nsURI}#//${ename(c)}`;
    const pkgOfClass = cls.eContainer() as EObject;
    for (const sup of (ec.getESuperTypes() as any).toArray() as EClass[]) {
      const parent = typeOf(sup, id);
      if (!parent) continue;
      const g = make('relationships', 'Generalization', { name: `${ename(c)}->${ename(sup)}`, child: cls, parent });
      add(pkgOfClass, 'ownedElement', g);
      resource.setID(g, `${id}^${ename(sup)}`);
    }
    for (const f of (ec.getEStructuralFeatures() as any).toArray() as any[]) {
      const where = `${id}.${ename(f)}`;
      const lower = Number(f.getLowerBound?.() ?? 0);
      const upper = Number(f.getUpperBound?.() ?? 1);
      const common = {
        name: ename(f), multiplicity: multiplicity(lower, upper),
        changeability: f.isChangeable?.() === false ? 'ck_frozen' : 'ck_changeable',
        ordering: upper !== 1 && f.isOrdered?.() !== false ? 'ok_ordered' : 'ok_unordered',
      };
      if (f.eClass().getName() === 'EAttribute') {
        const a = make('core', 'Attribute', { ...common, type: typeOf(f.getEType(), where) });
        add(cls, 'feature', a);
        record(a, f, where, `${uri}/${ename(f)}`);
        continue;
      }
      if (imported.has(f)) continue;
      const target = typeOf(f.getEType(), where);
      if (!target) continue;
      const opposite = f.getEOpposite?.();
      const hidden = opposite ? undefined : emofOpposite(f);
      const association = make('relationships', 'Association', { name: `${ename(c)}_${ename(f)}` });
      add(pkgOfClass, 'ownedElement', association);
      resource.setID(association, `${where}#association`);
      const end = make('relationships', 'AssociationEnd', {
        ...common, type: target, isNavigable: true, aggregation: 'ak_none',
      });
      const otherName = opposite ? ename(opposite) : hidden ?? `${ename(c)}_${ename(f)}`;
      const other = make('relationships', 'AssociationEnd', {
        name: otherName, type: cls, isNavigable: !!opposite,
        aggregation: f.isContainment?.() ? 'ak_composite' : 'ak_none',
        multiplicity: opposite ? multiplicity(Number(opposite.getLowerBound()), Number(opposite.getUpperBound())) : multiplicity(0, f.isContainment?.() ? 1 : -1),
      });
      add(association, 'feature', end, other);
      record(end, f, where, `${uri}/${ename(f)}`);
      if (opposite) {
        imported.add(opposite);
        const oc = String((target as any).eResource()?.getID(target) ?? ename(f.getEType()));
        record(other, opposite, `${oc}.${ename(opposite)}`, `${nsURI}#//${ename(f.getEType())}/${ename(opposite)}`);
      } else {
        resource.setID(other, `${where}~opposite`);
        tag(other, 'Property.oppositeRoleName', otherName);
      }
    }
    for (const op of (ec.getEOperations() as any).toArray() as any[]) {
      const where = `${id}.${ename(op)}()`;
      const o = make('behavioral', 'Operation', { name: ename(op), isQuery: false, isAbstract: false });
      add(cls, 'feature', o);
      record(o, op, where, `${uri}/${ename(op)}`);
      for (const p of op.getEParameters().toArray() as any[]) {
        const param = make('behavioral', 'Parameter', { name: ename(p), kind: 'pdk_in', type: typeOf(p.getEType(), `${where}.${ename(p)}`) });
        add(o, 'parameter', param);
        record(param, p, `${where}.${ename(p)}`, `${uri}/${ename(op)}/${ename(p)}`);
      }
      if (op.getEType()) {
        const ret = make('behavioral', 'Parameter', { name: 'return', kind: 'pdk_return', type: typeOf(op.getEType(), `${where}.return`) });
        add(o, 'parameter', ret);
        resource.setID(ret, `${where}.return`);
      }
    }
  }
  return { resource, package: root, toEcore, toCwm, notes };
}

/** The name of the hidden opposite of a reference (EMOF annotation), if any. */
function emofOpposite(f: any): string | undefined {
  const detail = (a: any, key: string): string | undefined => {
    const d = a.getDetails?.();
    const v = d?.getByKey?.(key) ?? d?.toMap?.().get(key);
    return v === undefined || v === null ? undefined : String(v);
  };
  for (const a of (f.getEAnnotations?.()?.toArray?.() ?? []) as any[]) {
    const source = String(a.getSource?.() ?? '');
    if (source === EMOF) {
      const v = detail(a, 'Property.oppositeRoleName');
      if (v) return v;
    }
    if (source === `${EMOF}#Property.oppositeRoleName`) {
      const v = detail(a, 'body');
      if (v) return v;
    }
  }
  return undefined;
}

/** Loads an Ecore document (text) into the resource set and gives its EPackage (registered by nsURI). */
export async function loadEcore(text: string, rs: ResourceSet, uri: string): Promise<EPackage> {
  const { EPackageRegistry } = await import('@emfts/core');
  const { quiet } = await import('./model.ts');
  const resource = newResource(rs, uri);
  quiet(() => resource.loadFromString(text));
  const pkg = resource.getContents().get(0) as EPackage;
  if (!pkg || (pkg as any).eClass().getName() !== 'EPackage') throw new Error(`${uri} holds no EPackage`);
  if (pkg.getNsURI() && !EPackageRegistry.INSTANCE.getEPackage(pkg.getNsURI()!)) EPackageRegistry.INSTANCE.set(pkg.getNsURI()!, pkg);
  return pkg;
}
