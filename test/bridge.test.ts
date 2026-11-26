/**
 * The whole bridge against the fake DDSR, with a matter.js controller in this test
 * process that commissions the bridge (as Apple Home would) and sends commands.
 * No real device is touched: all DDSR devices are in memory (fake-ddsr.ts).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { ClusterId, ControllerBehavior, Environment, Logger, Minutes, ServerNode, type ClientNode, type Endpoint } from '@matter/main';
import { startApp, type App } from '../src/app.ts';
import { parseConfig } from '../src/config.ts';
import { FakeDdsr, fixtures } from './fake-ddsr.ts';

Logger.level = 'error';

const ON_OFF = ClusterId(0x0006);
const LEVEL = ClusterId(0x0008);
const BRIDGED_INFO = ClusterId(0x0039);
const TEMPERATURE = ClusterId(0x0402);
const HUMIDITY = ClusterId(0x0405);
const BOOLEAN_STATE = ClusterId(0x0045);
const POWER_SOURCE = ClusterId(0x002f);
const DESCRIPTOR = ClusterId(0x001d);

const BRIDGE_PORT = 5641;
const CONTROLLER_PORT = 5642;
const HTTP_PORT = 18991;
const PASSCODE = 20202031;
const DISCRIMINATOR = 3131;

async function until<T>(what: string, check: () => T | undefined | false, ms = 15000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    let value: T | undefined | false;
    try { value = check(); } catch { value = undefined; }
    if (value !== undefined && value !== false) return value;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe('bridge with fake DDSR and a local matter.js controller', () => {
  const fake = new FakeDdsr();
  const dir = mkdtempSync(join(tmpdir(), 'ddsr-matter-bridge-test-'));
  const lines: string[] = [];
  let app: App;
  let controller: ServerNode;
  let peer: ClientNode;

  const endpointOf = (key: string): Endpoint => {
    const number = app.bridge.endpoints.get(key)!.endpoint.number;
    const found = [...(peer.endpoints as Iterable<Endpoint>)].find((e) => e.number === number);
    if (!found) throw new Error(`controller has no endpoint ${number} (${key})`);
    return found;
  };
  const stateOf = (key: string, cluster: ClusterId): any => {
    const ep = endpointOf(key);
    return ep.stateOf(ep.behaviors.forCluster(cluster)!.id);
  };
  const commandsOf = (key: string, cluster: ClusterId): any => {
    const ep = endpointOf(key);
    return ep.commandsOf(ep.behaviors.forCluster(cluster)!.id);
  };

  const LIGHT = 'zigbee_0x00000000000000a1';
  const CONTACT = 'zigbee_0x00000000000000c1-contact';
  const RELAY = 'shelly_shelly1-FAKE02';
  const MATTER_PLUG = 'matter_77_1';

  before(async () => {
    await fake.start();
    for (const d of [fixtures.zigbeeLight(), fixtures.zigbeeContact(), fixtures.shellyRelay(), fixtures.shellyRelay2(),
      fixtures.matterPlug(), fixtures.victron(), fixtures.zigbeeRemote()]) fake.add(d, false);
    app = await startApp({
      broker: fake.broker, dataDir: join(dir, 'bridge'),
      config: parseConfig({ exclude: ['tag:garten'], devices: { 'matter:77/1': { include: true } }, pollMs: 500 }),
      matterPort: BRIDGE_PORT, httpPort: HTTP_PORT, catalogMs: 60_000,
      identity: { passcode: PASSCODE, discriminator: DISCRIMINATOR, serialNumber: 'test-bridge', uniqueId: '0123456789abcdef0123456789abcdef' },
      log: (l) => lines.push(l),
    });
    const environment = new Environment('test-controller', Environment.default);
    environment.vars.set('storage.path', join(dir, 'controller'));
    controller = await ServerNode.create(ServerNode.RootEndpointWithoutGroupcast.with(ControllerBehavior), {
      environment, id: 'test-controller',
      network: { port: CONTROLLER_PORT, ble: false },
      basicInformation: { productName: 'test controller' },
      controller: { adminFabricLabel: 'test controller', ble: false },
      commissioning: { enabled: false },
    } as any);
    await controller.start();
  });

  after(async () => {
    await controller?.close().catch(() => {});
    await app?.close().catch(() => {});
    await fake.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it('discovery: the bridge has an endpoint for each supported device, the others are skipped', async () => {
    assert.deepEqual([...app.bridge.endpoints.keys()].sort(), [MATTER_PLUG, RELAY, LIGHT, CONTACT].sort());
    const skipped = Object.fromEntries(app.runtime.plan.skipped.map((s) => [s.id, s.reason]));
    assert.match(skipped['shelly:shelly1-FAKE01'], /rule "tag:garten"/);
    assert.match(skipped['victron:fake:grid-30'], /Apple Home/);
    assert.match(skipped['zigbee:0x00000000000000r1'], /button/);
    assert.ok(fake.eventListeners >= 1, 'the bridge listens to the registry events');
  });

  it('mapping: the profiles map the Zigbee and Shelly devices, the Matter plug uses the fixed table (fallback, logged)', () => {
    const source = (key: string) => app.bridge.endpoints.get(key)!.fn.source;
    assert.equal(source(LIGHT), 'profile zigbee-lights.xmi/zigbee-dimmable-light');
    assert.equal(source(CONTACT), 'profile zigbee-sensors.xmi/zigbee-contact');
    assert.equal(source(RELAY), 'profile shelly.xmi/shelly-switch');
    assert.equal(source(MATTER_PLUG), 'fixed table');
    assert.deepEqual(app.runtime.plan.fallback, ['matter:77/1']);
    assert.ok(lines.some((l) => l === 'mapping: no profile maps matter:77/1: fixed table (fallback)'), lines.join('\n'));
    assert.ok(fake.modelReads >= 2, 'the payload models come from the broker');
  });

  it('status page: pairing code and QR code while not commissioned', async () => {
    const s = await (await fetch(`http://127.0.0.1:${HTTP_PORT}/api/status`)).json() as any;
    assert.equal(s.commissioned, false);
    assert.match(s.pairing.manualPairingCode, /^\d{11}$/);
    assert.match(s.pairing.qrPairingCode, /^MT:/);
    assert.equal(s.bridged.length, 4);
    const qr = await fetch(`http://127.0.0.1:${HTTP_PORT}/qr.svg`);
    assert.equal(qr.status, 200);
    assert.match(await qr.text(), /^<svg/);
    const page = await (await fetch(`http://127.0.0.1:${HTTP_PORT}/`)).text();
    assert.match(page, /DDSR Matter Bridge/);
  });

  it('a local matter.js controller commissions the bridge', { timeout: 120_000 }, async () => {
    peer = await (controller as any).peers.commission({ passcode: PASSCODE, longDiscriminator: DISCRIMINATOR, timeout: Minutes(2) });
    assert.ok(peer.lifecycle.isCommissioned);
    await until('bridged endpoints on the controller', () => endpointOf(LIGHT) && endpointOf(RELAY) && endpointOf(CONTACT));
    assert.equal(app.bridge.pairing().commissioned, true);
    const s = await (await fetch(`http://127.0.0.1:${HTTP_PORT}/api/status`)).json() as any;
    assert.equal(s.commissioned, true);
    assert.equal(s.pairing, undefined, 'no pairing code after commissioning');
    const info = stateOf(LIGHT, BRIDGED_INFO);
    assert.equal(info.reachable, true);
    assert.equal(info.nodeLabel, 'TRADFRI bulb E14 WS globe 4 00a1');
    assert.equal(info.uniqueId.length, 32);
  });

  it('DDSR state goes to the Matter attributes (first read)', async () => {
    await until('light level 120', () => stateOf(LIGHT, LEVEL).currentLevel === 120);
    assert.equal(stateOf(LIGHT, ON_OFF).onOff, false);
    assert.equal(stateOf(RELAY, ON_OFF).onOff, true);
    await until('contact closed', () => stateOf(CONTACT, BOOLEAN_STATE).stateValue === true);
    await until('battery 80 %', () => stateOf(CONTACT, POWER_SOURCE).batPercentRemaining === 160);
  });

  it('command from Matter: OnOff.on -> DDSR call zigbee.OnOff.on', async () => {
    fake.calls.length = 0;
    await commandsOf(LIGHT, ON_OFF).on();
    assert.deepEqual(fake.calls.map((c) => [c.id, c.operation]), [['zigbee:0x00000000000000a1', 'on']]);
    assert.equal(fake.devices.get('zigbee:0x00000000000000a1')!.state.state, true);
    await until('light on in Matter', () => stateOf(LIGHT, ON_OFF).onOff === true);
  });

  it('command from Matter: LevelControl.moveToLevelWithOnOff -> DDSR call zigbee.Level.moveToLevel', async () => {
    fake.calls.length = 0;
    await commandsOf(LIGHT, LEVEL).moveToLevelWithOnOff({ level: 60, transitionTime: 0, optionsMask: {}, optionsOverride: {} });
    assert.deepEqual(fake.calls.map((c) => [c.operation, c.body]), [['moveToLevel', { level: 60, transition: 0 }]]);
    await until('level 60 in Matter', () => stateOf(LIGHT, LEVEL).currentLevel === 60);
  });

  it('command from Matter: OnOff.off on a Shelly relay, and toggle', async () => {
    fake.calls.length = 0;
    await commandsOf(RELAY, ON_OFF).off();
    await commandsOf(RELAY, ON_OFF).toggle();
    assert.deepEqual(fake.calls.map((c) => [c.id, c.operation]), [['shelly:shelly1-FAKE02', 'off'], ['shelly:shelly1-FAKE02', 'on']]);
    await until('relay on', () => stateOf(RELAY, ON_OFF).onOff === true);
  });

  it('a failed DDSR call gives FAILURE to the controller and the attribute stays', async () => {
    fake.devices.get('shelly:shelly1-FAKE02')!.failing = true;
    await assert.rejects(() => commandsOf(RELAY, ON_OFF).off());
    assert.equal(stateOf(RELAY, ON_OFF).onOff, true);
    fake.devices.get('shelly:shelly1-FAKE02')!.failing = false;
  });

  it('DDSR state change -> Matter attribute (polled runtime: Zigbee, Shelly)', async () => {
    fake.setState('zigbee:0x00000000000000c1', { alarm: true });
    fake.setState('shelly:shelly1-FAKE02', { state: false });
    await until('contact open', () => stateOf(CONTACT, BOOLEAN_STATE).stateValue === false);
    await until('relay off', () => stateOf(RELAY, ON_OFF).onOff === false);
  });

  it('DDSR state change -> Matter attribute (stateChanges over SSE: Matter runtime)', async () => {
    await until('matter plug read', () => app.bridge.endpoints.get(MATTER_PLUG)!.values.onOff === false);
    const t = Date.now();
    fake.setState('matter:77/1', { onOff: true }, 'OnOff');
    await until('matter plug on', () => stateOf(MATTER_PLUG, ON_OFF).onOff === true, 3000);
    lines.push(`stateChanges -> attribute in ${Date.now() - t} ms`);
  });

  it('a device that does not answer its runtime gets reachable = false, and true again', async () => {
    fake.devices.get('zigbee:0x00000000000000a1')!.failing = true;
    await until('light not reachable', () => stateOf(LIGHT, BRIDGED_INFO).reachable === false);
    fake.devices.get('zigbee:0x00000000000000a1')!.failing = false;
    await until('light reachable', () => stateOf(LIGHT, BRIDGED_INFO).reachable === true);
  });

  it('device gone (UNREGISTERING) -> reachable = false; back (REGISTERED) -> reachable = true', async () => {
    const relay = fake.devices.get('shelly:shelly1-FAKE02')!;
    fake.remove('shelly:shelly1-FAKE02');
    await until('relay not reachable', () => stateOf(RELAY, BRIDGED_INFO).reachable === false);
    assert.ok(app.bridge.endpoints.has(RELAY), 'the endpoint stays (Apple Home keeps room and automations)');
    await assert.rejects(() => commandsOf(RELAY, ON_OFF).on());
    fake.add(relay);
    await until('relay reachable again', () => stateOf(RELAY, BRIDGED_INFO).reachable === true);
  });

  it('new device at run time (REGISTERED) -> new endpoints while the bridge runs', async () => {
    fake.add(fixtures.zigbeeClimate());
    const key = 'zigbee_0x00000000000000t1-temperature';
    await until('bridge has the new endpoints', () => app.bridge.endpoints.has(key) && app.bridge.endpoints.has('zigbee_0x00000000000000t1-humidity'));
    const number = app.bridge.endpoints.get(key)!.endpoint.number;
    await until('aggregator parts list has the new endpoint', () => {
      const ep = [...(peer.endpoints as Iterable<Endpoint>)].find((e) => e.number === 1);
      return (ep!.stateOf(ep!.behaviors.forCluster(DESCRIPTOR)!.id) as any).partsList.includes(number);
    });
    await until('temperature on the controller', () => stateOf(key, TEMPERATURE).measuredValue === 2150, 20000);
    await until('humidity on the controller', () => stateOf('zigbee_0x00000000000000t1-humidity', HUMIDITY).measuredValue === 4820, 20000);
  });

  it('a second controller can get a commissioning window (multi-admin)', async () => {
    const r = await fetch(`http://127.0.0.1:${HTTP_PORT}/api/commissioning-window`, { method: 'POST' });
    assert.equal(r.status, 200, await r.clone().text());
    const s = await (await fetch(`http://127.0.0.1:${HTTP_PORT}/api/status`)).json() as any;
    assert.equal(s.commissioningOpen, true);
    assert.match(s.pairing.manualPairingCode, /^\d{11}$/);
  });
});
