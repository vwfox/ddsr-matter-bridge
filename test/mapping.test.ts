// Discovery and mapping: catalog document -> devices -> plan (bridged and skipped), rules, values.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildRequest, readCatalog } from '../src/catalog.ts';
import { parseConfig } from '../src/config.ts';
import { registryEvent } from '../src/ddsr.ts';
import { extract, luxToMatter, plan, uniqueIdOf } from '../src/mapping.ts';
import { FakeDdsr, fixtures } from './fake-ddsr.ts';

function catalogOf(...devices: ReturnType<(typeof fixtures)[keyof typeof fixtures]>[]) {
  const fake = new FakeDdsr();
  fake.port = 9; // only the document is used
  for (const d of devices) fake.add(d, false);
  return readCatalog(fake.catalog());
}

const all = () => catalogOf(
  fixtures.zigbeeLight(), fixtures.zigbeeContact(), fixtures.zigbeeClimate(), fixtures.zigbeeRemote(),
  fixtures.shellyRelay(), fixtures.matterPlug(), fixtures.victron(),
);

test('the catalog gives the devices with contracts, tags, properties and REST calls', () => {
  const devices = all();
  assert.equal(devices.length, 7);
  const light = devices.find((d) => d.id === 'zigbee:0x00000000000000a1')!;
  assert.deepEqual(light.contracts, ['zigbee.OnOff', 'zigbee.Level', 'zigbee.ColorTemperature', 'zigbee.Identify']);
  assert.deepEqual(light.tags, ['flur']);
  assert.equal(light.properties['zigbee.modelId'], 'TRADFRI bulb E14 WS globe 470lm');
  const on = light.operations.find((o) => o.contract === 'zigbee.OnOff' && o.operation === 'on')!;
  assert.equal(on.method, 'POST');
  assert.match(on.url, /\/devices\/0x00000000000000a1\/on$/);
  const level = light.operations.find((o) => o.operation === 'moveToLevel')!;
  const req = buildRequest(level, { level: 100, transition: 0 });
  assert.deepEqual(JSON.parse(String(req.init.body)), { level: 100, transition: 0 });
  const plug = devices.find((d) => d.id === 'matter:77/1')!;
  assert.equal(plug.operations.find((o) => o.operation === 'stateChanges')!.delivery, 'BROADCAST');
});

test('default plan: supported devices are bridged, the others are skipped with a reason', () => {
  const p = plan(all(), parseConfig({}));
  const types = Object.fromEntries(p.bridged.map((f) => [f.key, f.type]));
  assert.deepEqual(types, {
    'zigbee_0x00000000000000a1': 'dimmable',
    'zigbee_0x00000000000000c1-contact': 'contact',
    'zigbee_0x00000000000000t1-temperature': 'temperature',
    'zigbee_0x00000000000000t1-humidity': 'humidity',
    'shelly_shelly1-FAKE01': 'plug',
  });
  const light = p.bridged.find((f) => f.type === 'dimmable')!;
  assert.equal(light.levelContract, 'zigbee.Level');
  assert.equal(light.name, 'TRADFRI bulb E14 WS globe 4 00a1');
  assert.equal(p.bridged.find((f) => f.type === 'contact')!.batteryContract, 'zigbee.Battery');
  assert.equal(p.bridged.find((f) => f.type === 'temperature')!.name, 'Klima Bad Temperature');
  const reasons = Object.fromEntries(p.skipped.map((s) => [s.id, s.reason]));
  assert.match(reasons['matter:77/1'], /own Matter fabric/);
  assert.match(reasons['victron:fake:grid-30'], /Apple Home has no display/);
  assert.match(reasons['zigbee:0x00000000000000r1'], /button or remote/);
});

test('unique ids are stable and differ per sensor type', () => {
  const a = plan(all(), parseConfig({})).bridged;
  const b = plan(all().reverse(), parseConfig({})).bridged;
  for (const f of a) assert.equal(b.find((x) => x.key === f.key)!.uniqueId, f.uniqueId);
  assert.equal(uniqueIdOf('zigbee:1').length, 32);
  assert.notEqual(uniqueIdOf('zigbee:1', 'temperature'), uniqueIdOf('zigbee:1', 'humidity'));
});

test('includeMatter bridges the devices of the own Matter fabric', () => {
  const p = plan(all(), parseConfig({ includeMatter: true }));
  const plug = p.bridged.find((f) => f.deviceId === 'matter:77/1')!;
  assert.equal(plug.type, 'plug');
  assert.equal(plug.contract, 'matter.OnOff');
});

test('exclude rules: id pattern and tag; per device exclude, include, name and type', () => {
  const config = parseConfig({
    exclude: ['zigbee:0x00000000000000t*', 'tag:garten'],
    devices: {
      'zigbee:0x00000000000000c1': { exclude: true },
      'zigbee:0x00000000000000a1': { name: 'Lampe Flur', type: 'light' },
      'matter:77/1': { include: true },
    },
  });
  const p = plan(all(), config);
  assert.deepEqual(p.bridged.map((f) => f.deviceId).sort(), ['matter:77/1', 'zigbee:0x00000000000000a1']);
  const light = p.bridged.find((f) => f.deviceId === 'zigbee:0x00000000000000a1')!;
  assert.equal(light.name, 'Lampe Flur');
  assert.equal(light.type, 'light');
  assert.equal(light.levelContract, undefined);
  const reasons = Object.fromEntries(p.skipped.map((s) => [s.id, s.reason]));
  assert.match(reasons['shelly:shelly1-FAKE01'], /rule "tag:garten"/);
  assert.match(reasons['zigbee:0x00000000000000t1'], /rule "zigbee:0x00000000000000t\*"/);
  assert.match(reasons['zigbee:0x00000000000000c1'], /excluded in the configuration/);
});

test('include list: only devices that match are bridged', () => {
  const p = plan(all(), parseConfig({ include: ['tag:flur', 'shelly:*'] }));
  assert.deepEqual(p.bridged.map((f) => f.deviceId).sort(), ['shelly:shelly1-FAKE01', 'zigbee:0x00000000000000a1']);
  assert.match(p.skipped.find((s) => s.id === 'zigbee:0x00000000000000c1')!.reason, /not in the include list/);
});

test('the configuration is checked', () => {
  assert.throws(() => parseConfig({ exclude: 'x' }), /"exclude" must be a list/);
  assert.throws(() => parseConfig({ devices: { a: { type: 'fan' } } }), /plug, light or dimmable/);
  assert.throws(() => parseConfig({ pollMs: 10 }), /pollMs/);
});

test('getState answers become Matter values', () => {
  const z = (state: object) => ({ model: 'X', capabilities: [], operations: [], state });
  assert.deepEqual(extract('zigbee.OnOff', z({ state: true })), { onOff: true });
  assert.deepEqual(extract('zigbee.Level', z({ brightness: 0 })), { level: 1 });
  assert.deepEqual(extract('zigbee.Level', z({ brightness: 254 })), { level: 254 });
  assert.deepEqual(extract('shelly.Switch', z({ state: false, online: true })), { onOff: false, online: true });
  assert.deepEqual(extract('shelly.Switch', z({ state: true, online: false })), { onOff: true, online: false });
  assert.deepEqual(extract('matter.OnOff', { onOff: true, online: true }), { onOff: true, online: true });
  assert.deepEqual(extract('zigbee.Temperature', z({ temperature: 21.57 })), { temperature: 2157 });
  assert.deepEqual(extract('matter.TemperatureMeasurement', { measuredValue: 2214, online: true }), { temperature: 2214, online: true });
  assert.deepEqual(extract('zigbee.Humidity', z({ humidity: 48.2 })), { humidity: 4820 });
  assert.deepEqual(extract('matter.WaterContentMeasurement', { measuredValue: 4149 }), { humidity: 4149 });
  assert.deepEqual(extract('zigbee.IasZone', z({ alarm: true })), { contact: false });
  assert.deepEqual(extract('zigbee.IasZone', z({ alarm: false })), { contact: true });
  assert.deepEqual(extract('zigbee.IasZone', z({})), {});
  assert.deepEqual(extract('zigbee.Occupancy', z({ occupancy: true })), { occupied: true });
  assert.deepEqual(extract('matter.OccupancySensing', { occupancy: { occupied: true } }), { occupied: true });
  assert.deepEqual(extract('zigbee.Battery', z({ batteryPercentage: 80 })), { battery: 160 });
  assert.equal(luxToMatter(1), 1);
  assert.equal(luxToMatter(1000), 30001);
  assert.equal(luxToMatter(0), 0);
});

test('registry events give type and implementation ids', () => {
  assert.deepEqual(
    registryEvent('<services:ServiceEvent type="UNREGISTERING"><reference><registration><implementation implementationId="zigbee:1"/></registration></reference></services:ServiceEvent>'),
    { type: 'UNREGISTERING', ids: ['zigbee:1'] },
  );
  assert.deepEqual(registryEvent('{"type":"REGISTERED","implementationId":"a"}'), { type: 'REGISTERED', ids: ['a'] });
});
