/**
 * The DDSR catalog as the bridge sees it: GET <broker>/catalog/ gives the registry
 * (RemoteServiceRegistry) as XMI. This module loads it with EMFTs and the services
 * model, and makes one DdsrDevice for each ServiceImplementation: its id, name,
 * contracts, tags, properties and the REST calls of its operations.
 *
 * Taken from ddsr-flow packages/catalog (catalog.ts, operations.ts, services.ts).
 * The bridge is a consumer only: it reads the catalog and calls operations, it
 * registers nothing.
 */
import {
  EPackageRegistry, EResourceSetImpl, registerEcorePackage, URI, XMIResourceFactory,
  type EObject, type EPackage, type ResourceSet,
} from '@emfts/core';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const SERVICES_NS = 'http://eclipse.org/fennec/services/1.0';
export const CATALOG_PATH = '/catalog/';

/** One REST call of an operation of an implementation. */
export interface DdsrOperation {
  contract: string;
  operation: string;
  /** HTTP method (GET, POST, ...). */
  method: string;
  /** host + basePath + path. */
  url: string;
  /** Delivery of the return value: VALUE, PROMISE, STREAM, BROADCAST. */
  delivery: string;
  inputs: { name: string; kind: 'number' | 'boolean' | 'string' | 'object'; optional: boolean }[];
  /** The audience a caller's token must carry (BearerTokenScheme of the flavor), behind the portal's gateway. */
  audience?: string;
}

/** One DDSR implementation, the unit the bridge maps to Matter. */
export interface DdsrDevice {
  id: string;
  name: string;
  description?: string;
  provider?: string;
  contracts: string[];
  tags: string[];
  properties: Record<string, string>;
  operations: DdsrOperation[];
  /** The payload models (nsURI) each contract pins (ServiceInterface.models), by contract name. */
  models: Record<string, string[]>;
}

const xmi = new XMIResourceFactory();

function get(object: EObject | null | undefined, name: string): any {
  if (!object) return undefined;
  const feature = object.eClass().getEStructuralFeature(name);
  return feature ? object.eGet(feature) : undefined;
}

function all<T = EObject>(object: EObject | null | undefined, name: string): T[] {
  const value = get(object, name);
  if (!value) return [];
  if (Array.isArray(value)) return value;
  if (typeof value.toArray === 'function') return value.toArray();
  return Array.from(value as Iterable<T>);
}

function text(value: any): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return value.getName?.() ?? value.getLiteral?.() ?? String(value);
  return String(value);
}

const className = (object: EObject | null | undefined): string => object?.eClass().getName() ?? '';

/**
 * Runs a load and counts the warnings of EMFTs for references it cannot resolve
 * (payload models of the runtimes that this process does not have). They stay proxies.
 */
function quietUnresolved<T>(load: () => T): T {
  const warn = console.warn;
  console.warn = (...args: unknown[]) => {
    if (typeof args[0] === 'string' && args[0].startsWith('[XMLHandler] Forward ref UNRESOLVED')) return;
    warn.apply(console, args);
  };
  try { return load(); } finally { console.warn = warn; }
}

function loadXmi(resourceSet: ResourceSet, uri: string, document: string) {
  const resource = xmi.createResource(URI.createURI(uri)) as any;
  resourceSet.getResources().add(resource);
  quietUnresolved(() => resource.loadFromString(document));
  return resource;
}

let services: EPackage | undefined;

/** The services EPackage (model/services.ecore), loaded and registered once. */
export function servicesPackage(modelDir = new URL('../model', import.meta.url).pathname): EPackage {
  if (services) return services;
  const registered = EPackageRegistry.INSTANCE.getEPackage(SERVICES_NS);
  if (registered) return (services = registered);
  registerEcorePackage();
  const resource = loadXmi(new EResourceSetImpl(), 'services.ecore', readFileSync(join(modelDir, 'services.ecore'), 'utf8'));
  const pkg = resource.getContents().get(0) as EPackage;
  if (pkg.getNsURI() !== SERVICES_NS) throw new Error(`services.ecore declares ${pkg.getNsURI()}, expected ${SERVICES_NS}`);
  EPackageRegistry.INSTANCE.set(SERVICES_NS, pkg);
  return (services = pkg);
}

const NUMERIC = /Int|Long|Short|Double|Float|Byte|Decimal|Number/;

function operationsOf(implementation: EObject): DdsrOperation[] {
  return all(implementation, 'flavors').flatMap((flavor) => {
    if (className(flavor) !== 'RestFlavor') return [];
    const base = `${get(flavor, 'host') ?? ''}${get(flavor, 'basePath') ?? ''}`;
    const bearer = all(flavor, 'securitySchemes').find((s) => className(s) === 'BearerTokenScheme');
    const audience = bearer ? all<string>(bearer, 'audiences').map(String)[0] : undefined;
    return all(flavor, 'operationFlavors').map((binding): DdsrOperation => {
      const operation = get(binding, 'operation') as EObject | undefined;
      const bindingName: string = get(binding, 'name') ?? '';
      const operationName: string = get(operation, 'name') ?? bindingName.split('.').pop() ?? '';
      const owner = operation?.eContainer() as EObject | undefined;
      // The binding name is "<contract>.<operation>"; the zigbee runtime refers several getState
      // bindings to one operation, so the binding name decides the contract.
      const fromBinding = bindingName.includes('.') ? bindingName.slice(0, bindingName.lastIndexOf('.')) : '';
      const parameters = all(operation, 'parameters')
        .map((p, position) => ({ p, position, index: Number(get(p, 'index') ?? 0) }))
        .sort((a, b) => a.index - b.index || a.position - b.position).map(({ p }) => p);
      return {
        contract: fromBinding || (get(owner, 'name') as string | undefined) || '',
        operation: fromBinding ? bindingName.slice(bindingName.lastIndexOf('.') + 1) : operationName,
        method: (text(get(binding, 'method')) || 'POST').toUpperCase(),
        url: base + (get(binding, 'path') ?? ''),
        delivery: text(get(get(operation, 'returnValue'), 'delivery')) || 'VALUE',
        inputs: parameters.map((p) => {
          const eType = get(p, 'eType') as EObject | undefined;
          const type: string = get(eType, 'name') ?? get(p, 'type') ?? 'EString';
          const kind = className(eType) === 'EClass' ? 'object' : /Boolean/.test(type) ? 'boolean' : NUMERIC.test(type) ? 'number' : 'string';
          return { name: get(p, 'name') ?? '', kind, optional: get(p, 'optional') === true };
        }),
        ...(audience ? { audience } : {}),
      };
    });
  });
}

function deviceOf(implementation: EObject): DdsrDevice {
  const container = implementation.eContainer() as EObject | undefined;
  const properties: Record<string, string> = {};
  for (const p of all(implementation, 'properties')) {
    const name = get(p, 'name');
    const value = get(p, 'value');
    if (name && value !== undefined && value !== null) properties[name] = String(value);
  }
  return {
    id: String(get(implementation, 'implementationId') || get(implementation, 'name') || ''),
    name: String(get(implementation, 'name') ?? ''),
    description: get(implementation, 'description') ?? undefined,
    provider: className(container) === 'ServiceProvider' ? get(container, 'name') : undefined,
    contracts: [...new Set(all(implementation, 'serviceInterfaces').map((c) => String(get(c, 'name') ?? '')).filter(Boolean))],
    tags: all<string>(implementation, 'tags').map(String),
    properties,
    operations: operationsOf(implementation),
    models: Object.fromEntries(all(implementation, 'serviceInterfaces').map((c) => [
      String(get(c, 'name') ?? ''), all(c, 'models').map((m) => String(get(m, 'nsURI') ?? '')).filter(Boolean),
    ])),
  };
}

/**
 * The devices of a catalog document. An id can be in the registry more than once
 * (a runtime that registered again under a second provider): the entries are merged,
 * the name that is not the bare device id wins.
 */
export function readCatalog(document: string): DdsrDevice[] {
  servicesPackage();
  const resource = loadXmi(new EResourceSetImpl(), 'services:registry', document);
  const roots = resource.getContents().toArray() as EObject[];
  const registry = roots.find((root) => className(root) === 'RemoteServiceRegistry')
    ?? roots.find((root) => root.eClass().getEStructuralFeature('catalog'));
  if (!registry) throw new Error(`the catalog holds no registry (roots: ${roots.map(className).join(', ') || 'none'})`);
  const own = all(registry, 'implementations');
  const implementations = own.length ? own : all(registry, 'providers').flatMap((p) => all(p, 'implementations'));
  const byId = new Map<string, DdsrDevice>();
  for (const implementation of implementations) {
    const device = deviceOf(implementation);
    if (!device.id) continue;
    const before = byId.get(device.id);
    if (!before) { byId.set(device.id, device); continue; }
    const tail = device.id.split(':').pop() ?? device.id;
    if ((before.name === tail || !before.name) && device.name && device.name !== tail) before.name = device.name;
    for (const c of device.contracts) if (!before.contracts.includes(c)) before.contracts.push(c);
    for (const t of device.tags) if (!before.tags.includes(t)) before.tags.push(t);
    Object.assign(before.properties, { ...device.properties, ...before.properties });
    for (const [c, m] of Object.entries(device.models)) before.models[c] = [...new Set([...(before.models[c] ?? []), ...m])];
    const keys = new Set(before.operations.map((o) => `${o.contract}.${o.operation}`));
    before.operations.push(...device.operations.filter((o) => !keys.has(`${o.contract}.${o.operation}`)));
  }
  return [...byId.values()];
}

/** Reads the catalog of a broker (REST root, e.g. http://pi:8887/ddsr/rest). */
export async function fetchCatalog(broker: string, fetcher: typeof fetch = fetch, timeoutMs = 15000): Promise<DdsrDevice[]> {
  const url = `${broker.replace(/\/+$/, '')}${CATALOG_PATH}`;
  const response = await fetcher(url, { headers: { accept: 'application/xml' }, signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`GET ${url}: HTTP ${response.status}`);
  return readCatalog(await response.text());
}

/** Reads a payload model (Ecore XMI) of the broker: GET <broker>/models?nsURI=<nsURI>; undefined when the broker has none. */
export async function fetchModel(broker: string, nsURI: string, fetcher: typeof fetch = fetch, timeoutMs = 15000): Promise<string | undefined> {
  const url = `${broker.replace(/\/+$/, '')}/models?nsURI=${encodeURIComponent(nsURI)}`;
  const response = await fetcher(url, { headers: { accept: 'application/xml' }, signal: AbortSignal.timeout(timeoutMs) });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`GET ${url}: HTTP ${response.status}`);
  return response.text();
}

/** The operation contract.operation of a device, or undefined. */
export function operationOf(device: DdsrDevice, contract: string, operation: string): DdsrOperation | undefined {
  return device.operations.find((o) => o.contract === contract && o.operation === operation);
}

/**
 * Builds the HTTP request of an operation call. GET and DELETE put the arguments
 * in the query; other methods send JSON. A single modelled argument (EClass) is
 * the body itself, as ddsr-flow sends it (the Matter runtime expects the command
 * struct, not {request: {...}}).
 */
export function buildRequest(op: DdsrOperation, args: Record<string, unknown>): { url: string; init: RequestInit } {
  const values: Record<string, unknown> = {};
  for (const input of op.inputs) if (args[input.name] !== undefined) values[input.name] = args[input.name];
  let url = op.url.replace(/\{([^}]+)\}/g, (_m, name: string) => {
    const value = values[name];
    delete values[name];
    return encodeURIComponent(value === undefined ? '' : String(value));
  });
  if (op.method === 'GET' || op.method === 'DELETE') {
    const query = Object.entries(values).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
    if (query.length) url += (url.includes('?') ? '&' : '?') + query.join('&');
    return { url, init: { method: op.method, headers: { accept: 'application/json' } } };
  }
  const objects = op.inputs.filter((i) => i.kind === 'object');
  const body = objects.length === 1 && op.inputs.length === 1 ? (values[objects[0].name] ?? {}) : values;
  return { url, init: { method: op.method, headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) } };
}

/** Calls an operation and returns the parsed answer; throws on HTTP and network errors. */
export async function callOperation(op: DdsrOperation, args: Record<string, unknown>, fetcher: typeof fetch = fetch, timeoutMs = 8000): Promise<unknown> {
  const { url, init } = buildRequest(op, args);
  const response = await fetcher(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const raw = await response.text();
  if (!response.ok) throw new Error(`${init.method} ${url}: HTTP ${response.status} ${raw.slice(0, 200)}`);
  try { return raw ? JSON.parse(raw) : null; } catch { return raw; }
}
