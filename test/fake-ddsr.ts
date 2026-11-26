/**
 * A fake DDSR for the tests: one HTTP server that is the broker (catalog, registry
 * events) and the runtimes of the devices (getState, on, off, moveToLevel,
 * stateChanges as SSE). All devices are in memory; no real device is touched.
 *
 * The catalog document has the form of the Pi broker catalog (RemoteServiceRegistry
 * with the contracts in "catalog", one ServiceProvider per implementation, REST
 * flavors whose operationFlavors refer to the contract operations).
 */
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

/** The payload models of the fake runtimes (test fixtures written for the bridge), by nsURI. */
export const FIXTURE_MODELS: Record<string, string> = {
  'urn:zigbee-model:core:1.0': new URL('./fixtures/models/zigbee.ecore', import.meta.url).pathname,
  'urn:shelly-model:core:1.0': new URL('./fixtures/models/shelly.ecore', import.meta.url).pathname,
};
const MODEL_OF: Partial<Record<Family, string>> = { zigbee: 'urn:zigbee-model:core:1.0', shelly: 'urn:shelly-model:core:1.0' };

export type Family = 'zigbee' | 'shelly' | 'matter' | 'victron';

export interface FakeDevice {
  id: string;
  name: string;
  family: Family;
  contracts: string[];
  tags?: string[];
  properties?: Record<string, string>;
  /** The state as the runtime has it (Zigbee/Shelly: the inner "state" object; Matter: per cluster). */
  state: Record<string, any>;
  /** When true, every call answers HTTP 503. */
  failing?: boolean;
}

interface OpDef { name: string; method: string; path: string; delivery?: string; params?: [string, string][] }

/** The operations of the contracts, as the runtimes of the Pi register them. */
function operations(family: Family, contract: string): OpDef[] {
  const getState = (path = ''): OpDef => ({ name: 'getState', method: 'GET', path });
  if (family === 'matter') {
    const cluster = contract.replace(/^matter\./, '');
    const ops: OpDef[] = [getState(`/${cluster}`), { name: 'stateChanges', method: 'GET', path: `/${cluster}/stateChanges`, delivery: 'BROADCAST' }];
    if (cluster === 'OnOff') ops.unshift(...['off', 'on', 'toggle'].map((n) => ({ name: n, method: 'POST', path: `/${cluster}/${n}` })));
    return ops;
  }
  switch (contract) {
    case 'zigbee.OnOff': case 'shelly.Switch':
      return [...['on', 'off', 'toggle'].map((n) => ({ name: n, method: 'POST', path: `/${n}` })), getState()];
    case 'zigbee.Level':
      return [{ name: 'moveToLevel', method: 'POST', path: '/moveToLevel', params: [['level', 'EInt'], ['transition', 'EDouble']] }, getState()];
    default:
      return [getState()];
  }
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

export class FakeDdsr {
  readonly devices = new Map<string, FakeDevice>();
  /** Every operation call except getState and stateChanges: device id, operation, body. */
  readonly calls: { id: string; operation: string; body: any }[] = [];
  catalogReads = 0;
  /** The broker serves the payload models (GET /models?nsURI=...); false: HTTP 404 as an old broker. */
  serveModels = true;
  modelReads = 0;
  private server?: Server;
  private readonly eventClients = new Set<ServerResponse>();
  private readonly streams = new Set<{ id: string; cluster: string; res: ServerResponse }>();
  port = 0;

  get broker(): string { return `http://127.0.0.1:${this.port}/ddsr/rest`; }
  private get host(): string { return `http://127.0.0.1:${this.port}`; }

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.port = (this.server!.address() as any).port;
  }

  async stop(): Promise<void> {
    for (const r of this.eventClients) r.destroy();
    for (const s of this.streams) s.res.destroy();
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => this.server ? this.server.close(() => resolve()) : resolve());
  }

  add(device: FakeDevice, event = true): void {
    this.devices.set(device.id, device);
    if (event) this.event('REGISTERED', device);
  }

  remove(id: string, event = true): void {
    const device = this.devices.get(id);
    if (!device) return;
    if (event) this.event('UNREGISTERING', device);
    this.devices.delete(id);
  }

  /** Changes the state of a device as the device itself would (e.g. a press on the device). */
  setState(id: string, patch: Record<string, any>, cluster?: string): void {
    const d = this.devices.get(id)!;
    if (cluster) d.state[cluster] = { ...d.state[cluster], ...patch };
    else Object.assign(d.state, patch);
    this.pushState(id, cluster);
  }

  private pushState(id: string, cluster?: string): void {
    for (const s of this.streams) {
      if (s.id !== id || (cluster && s.cluster !== cluster)) continue;
      // the Matter runtime sends a CloudEvent with the state as XMI; the bridge only takes it as a trigger
      s.res.write(`event: value\ndata: {"specversion":"1.0","subject":"${id}","data":"<xmi/>"}\n\n`);
    }
  }

  /** Sends a registry event (as the broker: a ServiceEvent document) to every listener. */
  event(type: string, device: FakeDevice): void {
    const xml = `<?xml version="1.0" encoding="UTF-8"?><services:ServiceEvent xmlns:services="http://eclipse.org/fennec/services/1.0" type="${type}">`
      + `<reference><registration><implementation implementationId="${esc(device.id)}" name="${esc(device.name)}"/></registration></reference></services:ServiceEvent>`;
    for (const r of this.eventClients) r.write(`event: value\ndata: ${xml}\n\n`);
  }

  get eventListeners(): number { return this.eventClients.size; }

  private basePath(d: FakeDevice): string {
    if (d.family === 'matter') { const [node, ep] = d.id.replace(/^matter:/, '').split('/'); return `/nodes/${node}/${ep}`; }
    return `/devices/${encodeURIComponent(d.id.split(':').slice(1).join(':'))}`;
  }

  /** The catalog document: contracts in the registry, one provider per implementation. */
  catalog(): string {
    const contracts: { name: string; family: Family; ops: OpDef[] }[] = [];
    const index = (family: Family, name: string) => {
      let i = contracts.findIndex((c) => c.name === name);
      if (i < 0) { contracts.push({ name, family, ops: operations(family, name) }); i = contracts.length - 1; }
      return i;
    };
    const devices = [...this.devices.values()];
    for (const d of devices) for (const c of d.contracts) index(d.family, c);
    const catalogXml = contracts.map((c) => `    <catalog name="${c.name}" version="1.0.0">\n${c.ops.map((o) => {
      const params = (o.params ?? []).map(([n, t], i) => `<parameters name="${n}" index="${i}" type="${t}"/>`).join('');
      const ret = o.name === 'getState' ? `<returnValue name="state" type="State"/>`
        : o.delivery ? `<returnValue name="state" upperBound="-1" delivery="${o.delivery}"/>` : '';
      return `      <operations name="${o.name}">${params}${ret}</operations>`;
    }).join('\n')}${MODEL_OF[c.family] ? `\n      <models nsURI="${MODEL_OF[c.family]}" fingerprint="fp1:test"/>` : ''}\n    </catalog>`).join('\n');
    const providers = devices.map((d) => {
      const refs = d.contracts.map((c) => `/0/@catalog.${index(d.family, c)}`).join(' ');
      const flavors = d.contracts.flatMap((c) => {
        const ci = index(d.family, c);
        return contracts[ci].ops.map((o, oi) =>
          `        <operationFlavors xsi:type="services:RestOperationFlavor" name="${c}.${o.name}" operation="/0/@catalog.${ci}/@operations.${oi}" method="${o.method}" path="${o.path}"/>`);
      }).join('\n');
      const props = Object.entries(d.properties ?? {}).map(([k, v]) => `      <properties xsi:type="services:StringProperty" name="${esc(k)}" value="${esc(v)}"/>`).join('\n');
      const tags = (d.tags ?? []).map((t) => `      <tags>${esc(t)}</tags>`).join('\n');
      return `  <services:ServiceProvider name="${d.family}-runtime:${esc(d.id)}" version="1.0.0">
    <implementations name="${esc(d.name)}" version="1.0.0" implementationId="${esc(d.id)}" serviceInterfaces="${refs}">
      <flavors xsi:type="services:RestFlavor" name="rest" host="${this.host}" basePath="${this.basePath(d)}">
${flavors}
      </flavors>
${props}
${tags}
    </implementations>
  </services:ServiceProvider>`;
    }).join('\n');
    const implRefs = devices.map((_, i) => `/${i + 1}/@implementations.0`).join(' ');
    return `<?xml version="1.0" encoding="UTF-8"?>
<xmi:XMI xmi:version="2.0" xmlns:xmi="http://www.omg.org/XMI" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:ecore="http://www.eclipse.org/emf/2002/Ecore" xmlns:services="http://eclipse.org/fennec/services/1.0">
  <services:RemoteServiceRegistry name="fake-broker" kind="REMOTE"${devices.length ? ` implementations="${implRefs}"` : ''}>
${catalogXml}
  </services:RemoteServiceRegistry>
${providers}
</xmi:XMI>
`;
  }

  /** The getState answer of a device for one contract, in the form of its runtime. */
  private stateAnswer(d: FakeDevice, contract: string): unknown {
    if (d.family === 'matter') return { ...(d.state[contract.replace(/^matter\./, '')] ?? {}), online: true };
    return { model: 'FAKE', capabilities: d.contracts.map((c) => c.split('.')[1]), operations: [], state: { ...d.state } };
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://x');
    const path = url.pathname;
    const json = (code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString() || '{}') : {};

    if (path === '/ddsr/rest/catalog/' || path === '/ddsr/rest/catalog') {
      this.catalogReads++;
      res.writeHead(200, { 'content-type': 'application/xml' });
      res.end(this.catalog());
      return;
    }
    if (path === '/ddsr/rest/models' || path === '/ddsr/rest/models/') {
      const file = FIXTURE_MODELS[url.searchParams.get('nsURI') ?? ''];
      if (!this.serveModels || !file) { json(404, { error: 'no such model' }); return; }
      this.modelReads++;
      res.writeHead(200, { 'content-type': 'application/xml' });
      res.end(readFileSync(file, 'utf8'));
      return;
    }
    if (path === '/ddsr/rest/events/' || path === '/ddsr/rest/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(': connected\n\n');
      this.eventClients.add(res);
      res.on('close', () => this.eventClients.delete(res));
      return;
    }
    // a device operation: find the device by its base path
    const device = [...this.devices.values()].find((d) => path === this.basePath(d) || path.startsWith(`${this.basePath(d)}/`));
    if (!device) { json(404, { error: `no device at ${path}` }); return; }
    if (device.failing) { json(503, { error: 'device does not answer' }); return; }
    const rest = path.slice(this.basePath(device).length);
    if (device.family === 'matter') {
      const [, cluster, op] = rest.split('/');
      if (req.method === 'GET' && !op) { json(200, this.stateAnswer(device, `matter.${cluster}`)); return; }
      if (req.method === 'GET' && op === 'stateChanges') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: value\ndata: {"first":true}\n\n');
        const s = { id: device.id, cluster, res };
        this.streams.add(s);
        res.on('close', () => this.streams.delete(s));
        return;
      }
      if (req.method === 'POST' && cluster === 'OnOff') {
        this.calls.push({ id: device.id, operation: `${cluster}.${op}`, body });
        const now = device.state.OnOff?.onOff === true;
        const next = op === 'on' ? true : op === 'off' ? false : !now;
        device.state.OnOff = { ...device.state.OnOff, onOff: next };
        this.pushState(device.id, 'OnOff');
        json(200, { ok: true, state: device.state.OnOff });
        return;
      }
      json(404, { error: 'unknown operation' });
      return;
    }
    if (req.method === 'GET' && rest === '') {
      const contract = device.contracts[0];
      json(200, this.stateAnswer(device, contract));
      return;
    }
    if (req.method === 'POST') {
      const op = rest.slice(1);
      this.calls.push({ id: device.id, operation: op, body });
      if (op === 'on') device.state.state = true;
      else if (op === 'off') device.state.state = false;
      else if (op === 'toggle') device.state.state = !device.state.state;
      else if (op === 'moveToLevel') { device.state.brightness = Number(body.level); device.state.state = Number(body.level) > 0; }
      else { json(404, { error: `unknown operation ${op}` }); return; }
      json(200, { ok: true });
      return;
    }
    json(404, { error: 'not found' });
  }
}

/** Devices like the ones on the Pi (ids made up). */
export const fixtures = {
  zigbeeLight: (): FakeDevice => ({
    id: 'zigbee:0x00000000000000a1', name: '0x00000000000000a1', family: 'zigbee',
    contracts: ['zigbee.OnOff', 'zigbee.Level', 'zigbee.ColorTemperature', 'zigbee.Identify'],
    properties: { 'zigbee.modelId': 'TRADFRI bulb E14 WS globe 470lm' }, tags: ['flur'],
    state: { state: false, brightness: 120, colorTemp: 370 },
  }),
  zigbeeContact: (): FakeDevice => ({
    id: 'zigbee:0x00000000000000c1', name: '0x00000000000000c1', family: 'zigbee',
    contracts: ['zigbee.Identify', 'zigbee.Battery', 'zigbee.IasZone'],
    properties: { 'zigbee.modelId': 'PARASOLL Door/Window Sensor' }, tags: ['outdoor', 'mail'],
    state: { alarm: false, tamper: false, batteryPercentage: 80 },
  }),
  zigbeeClimate: (): FakeDevice => ({
    id: 'zigbee:0x00000000000000t1', name: 'Klima Bad', family: 'zigbee',
    contracts: ['zigbee.Temperature', 'zigbee.Humidity', 'zigbee.Battery'],
    state: { temperature: 21.5, humidity: 48.2, batteryPercentage: 90 },
  }),
  zigbeeRemote: (): FakeDevice => ({
    id: 'zigbee:0x00000000000000r1', name: '0x00000000000000r1', family: 'zigbee',
    contracts: ['zigbee.Identify', 'zigbee.Battery', 'zigbee.ActionSource'], state: {},
  }),
  shellyRelay: (): FakeDevice => ({
    id: 'shelly:shelly1-FAKE01', name: 'garage', family: 'shelly', contracts: ['shelly.Switch', 'shelly.Input'],
    tags: ['garten/garage'], state: { state: false, input: false, online: true },
  }),
  shellyRelay2: (): FakeDevice => ({
    id: 'shelly:shelly1-FAKE02', name: 'keller', family: 'shelly', contracts: ['shelly.Switch', 'shelly.Input'],
    state: { state: true, input: false, online: true },
  }),
  matterPlug: (): FakeDevice => ({
    id: 'matter:77/1', name: 'FAKE Plug (77/1)', family: 'matter', contracts: ['matter.OnOff'],
    properties: { 'matter.nodeId': '77', 'matter.endpoint': '1' },
    state: { OnOff: { onOff: false, featureMap: 1 } },
  }),
  victron: (): FakeDevice => ({
    id: 'victron:fake:grid-30', name: 'Grid meter', family: 'victron', contracts: ['victron.GridMeter'], state: { power: 120 },
  }),
};
