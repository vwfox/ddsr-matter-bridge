import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readCatalog } from '../src/catalog.ts';
import { readState } from '../src/ddsr.ts';
import { Bearer, PortalFetch, portalFromEnv } from '../src/portal.ts';
import { FakeDdsr } from './fake-ddsr.ts';

test('without DDSR_TOKEN_URI there is no portal access', () => {
  assert.equal(portalFromEnv({}), undefined);
});

test('the portal access reads its secret from the file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'portal-'));
  writeFileSync(join(dir, 'secret'), 'geheim\n');
  assert.deepEqual(portalFromEnv({ DDSR_TOKEN_URI: 'http://portal/token', DDSR_CLIENT_ID: 'app-matter-bridge', DDSR_SECRET_FILE: join(dir, 'secret') }),
    { tokenUri: 'http://portal/token', clientId: 'app-matter-bridge', secret: 'geheim' });
  assert.throws(() => portalFromEnv({ DDSR_TOKEN_URI: 'http://portal/token', DDSR_CLIENT_ID: 'x', DDSR_SECRET_FILE: join(dir, 'none') }), /no secret/);
});

/** A catalog in which the Victron runtime sits behind the portal's gateway: its flavor names the audience victron. */
function portalCatalog(): string {
  const fake = new FakeDdsr();
  fake.port = 1;
  fake.add({ id: 'victron:p:battery-1', name: 'Batterie', family: 'victron', contracts: ['victron.Battery'], state: {} }, false);
  fake.add({ id: 'zigbee:0x1', name: 'Lampe', family: 'zigbee', contracts: ['zigbee.OnOff'], state: {} }, false);
  return fake.catalog().replace(
    /(<flavors xsi:type="services:RestFlavor" name="rest" host="http:\/\/127\.0\.0\.1:1" basePath="\/devices\/p%3Abattery-1">)/,
    '$1\n        <securitySchemes xsi:type="services:BearerTokenScheme" name="portal" issuer="http://portal/realm" audiences="victron"/>');
}

test('the catalog gives each operation the audience its implementation names', () => {
  const devices = readCatalog(portalCatalog());
  const battery = devices.find((d) => d.id === 'victron:p:battery-1')!;
  assert.deepEqual(battery.operations.map((o) => o.audience), ['victron']);
  const lamp = devices.find((d) => d.id === 'zigbee:0x1')!;
  assert.ok(lamp.operations.every((o) => o.audience === undefined));
});

test('in the portal: the broker gets the broker token, a device the token for its application, others none', async () => {
  const calls: { url: string; auth?: string; body?: string }[] = [];
  const issued: string[] = [];
  let refuseOnce = true;
  const base = (async (url: string, init: any = {}) => {
    calls.push({ url, auth: init.headers?.authorization, body: init.body });
    if (url === 'http://portal/token') {
      const scope = new URLSearchParams(init.body).get('scope')!;
      issued.push(scope);
      return Response.json({ access_token: `${scope}-${issued.length}`, expires_in: 300 });
    }
    if (url.includes('battery-1') && refuseOnce) { refuseOnce = false; return new Response('expired', { status: 401 }); }
    return Response.json({ state: { soc: 80 } });
  }) as any;
  const portal = new PortalFetch('http://127.0.0.1:9/ddsr/rest', new Bearer({ tokenUri: 'http://portal/token', clientId: 'app-matter-bridge', secret: 'geheim' }, base), base);

  await portal.fetch('http://127.0.0.1:9/ddsr/rest/catalog/');
  assert.equal(calls.at(-1)!.auth, 'Bearer ddsr-broker-1');

  const devices = readCatalog(portalCatalog());
  portal.learn(devices);
  const battery = devices.find((d) => d.id === 'victron:p:battery-1')!;
  await readState(battery, 'victron.Battery', portal.fetch);
  const deviceCalls = calls.filter((c) => c.url.includes('battery-1'));
  assert.deepEqual(deviceCalls.map((c) => c.auth), ['Bearer victron-2', 'Bearer victron-3'], 'a 401 fetches a new token once');
  assert.deepEqual(issued, ['ddsr-broker', 'victron', 'victron']);

  const lamp = devices.find((d) => d.id === 'zigbee:0x1')!;
  await readState(lamp, 'zigbee.OnOff', portal.fetch);
  assert.equal(calls.at(-1)!.auth, undefined, 'a device outside the portal gets no token');
});
