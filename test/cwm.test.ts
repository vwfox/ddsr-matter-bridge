// The CWM mapping: Ecore -> CWM import, resource.matter, validator (M0 to M8), export to
// CWM transformation maps, state and commands through the mapping, plan with profiles.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { EResourceSetImpl, type EObject } from '@emfts/core';
import { readCatalog } from '../src/catalog.ts';
import { parseConfig } from '../src/config.ts';
import { importEcore, loadEcore, TAG_ECORE_URI } from '../src/cwm/ecore-import.ts';
import { exportMapping } from '../src/cwm/export.ts';
import { choose, commandCall, convert, evaluate, MappingModel, readProfiles, stateOf, type ProfileText } from '../src/cwm/mapping-model.ts';
import { matterResource } from '../src/cwm/matter-resource.ts';
import { get, kindOf, list, metamodel, nameOf, tagOf } from '../src/cwm/model.ts';
import { lineage } from '../src/cwm/validator.ts';
import { plan } from '../src/mapping.ts';
import { BUILTIN_PROFILES } from '../src/profiles.ts';
import { FakeDdsr, FIXTURE_MODELS, fixtures } from './fake-ddsr.ts';

metamodel();

const SMALL = `<?xml version="1.0" encoding="UTF-8"?>
<ecore:EPackage xmi:version="2.0" xmlns:xmi="http://www.omg.org/XMI" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
    xmlns:ecore="http://www.eclipse.org/emf/2002/Ecore" name="garden" nsURI="urn:test:garden" nsPrefix="garden">
  <eClassifiers xsi:type="ecore:EClass" name="Thing" abstract="true">
    <eStructuralFeatures xsi:type="ecore:EAttribute" name="name" lowerBound="1" eType="ecore:EDataType http://www.eclipse.org/emf/2002/Ecore#//EString"/>
  </eClassifiers>
  <eClassifiers xsi:type="ecore:EClass" name="Garden" eSuperTypes="#//Thing">
    <eStructuralFeatures xsi:type="ecore:EReference" name="beds" upperBound="-1" eType="#//Bed" containment="true" eOpposite="#//Bed/garden"/>
    <eStructuralFeatures xsi:type="ecore:EReference" name="favourite" eType="#//Bed">
      <eAnnotations source="http://schema.omg.org/spec/MOF/2.0/emof.xml">
        <details key="Property.oppositeRoleName" value="favouriteOf"/>
      </eAnnotations>
    </eStructuralFeatures>
    <eOperations name="water" eType="ecore:EDataType http://www.eclipse.org/emf/2002/Ecore#//EBoolean">
      <eParameters name="litres" eType="ecore:EDataType http://www.eclipse.org/emf/2002/Ecore#//EDouble"/>
      <eParameters name="soil" eType="#//Soil"/>
    </eOperations>
  </eClassifiers>
  <eClassifiers xsi:type="ecore:EClass" name="Bed" eSuperTypes="#//Thing">
    <eStructuralFeatures xsi:type="ecore:EAttribute" name="soil" eType="#//Soil"/>
    <eStructuralFeatures xsi:type="ecore:EAttribute" name="moisture" upperBound="-1" eType="#//Percent"/>
    <eStructuralFeatures xsi:type="ecore:EReference" name="garden" eType="#//Garden" eOpposite="#//Garden/beds"/>
  </eClassifiers>
  <eClassifiers xsi:type="ecore:EEnum" name="Soil">
    <eLiterals name="sand"/>
    <eLiterals name="clay" value="1"/>
  </eClassifiers>
  <eClassifiers xsi:type="ecore:EDataType" name="Percent" instanceClassName="double"/>
</ecore:EPackage>
`;

test('Ecore -> CWM: packages, classes, generalizations, attributes, associations, data types, operations, trace', async () => {
  const rs = new EResourceSetImpl() as any;
  const ePackage = await loadEcore(SMALL, rs, 'garden.ecore');
  const r = importEcore(ePackage, rs);
  assert.deepEqual(r.notes, []);
  assert.equal(kindOf(r.package), 'Package');
  assert.equal(tagOf(r.package, TAG_ECORE_URI), 'urn:test:garden');
  const byId = (id: string) => r.resource.getEObject(id) as EObject;
  const garden = byId('garden.Garden');
  const thing = byId('garden.Thing');
  const bed = byId('garden.Bed');
  assert.equal(kindOf(garden), 'Class');
  assert.equal(get(thing, 'isAbstract'), true);
  assert.deepEqual(lineage(garden).map(nameOf), ['Garden', 'Thing']);
  // attribute with an Ecore data type and a multiplicity
  const name = byId('garden.Thing.name');
  assert.equal(kindOf(name), 'Attribute');
  assert.equal(nameOf(get(name, 'type')), 'EString');
  assert.equal(get(list(get(name, 'multiplicity'), 'range')[0], 'lower'), 1);
  // enumeration and own data type
  const soil = byId('garden.Soil');
  assert.equal(kindOf(soil), 'Enumeration');
  assert.deepEqual(list(soil, 'literal').map(nameOf), ['sand', 'clay']);
  assert.equal(get(byId('garden.Bed.soil'), 'type'), soil);
  assert.equal(kindOf(byId('garden.Percent')), 'DataType');
  assert.equal(get(list(get(byId('garden.Bed.moisture'), 'multiplicity'), 'range')[0], 'upper'), -1);
  // eOpposite pair: one association, both ends navigable, the container end composite
  const beds = byId('garden.Garden.beds');
  const back = byId('garden.Bed.garden');
  assert.equal(kindOf(beds), 'AssociationEnd');
  assert.equal(beds.eContainer(), back.eContainer());
  assert.equal(kindOf(beds.eContainer()), 'Association');
  assert.equal(get(beds, 'type'), bed);
  assert.equal(get(back, 'type'), garden);
  assert.equal(get(beds, 'isNavigable'), true);
  assert.equal(get(back, 'isNavigable'), true);
  assert.equal(String((get(back, 'aggregation') as any)?.getName?.() ?? get(back, 'aggregation')), 'ak_composite');
  // a reference without eOpposite: the hidden end has the EMOF name and is not navigable
  const fav = byId('garden.Garden.favourite');
  const hidden = list(fav.eContainer(), 'feature').find((f) => f !== fav)!;
  assert.equal(nameOf(hidden), 'favouriteOf');
  assert.equal(get(hidden, 'isNavigable'), false);
  // operation with parameters and a return parameter
  const water = byId('garden.Garden.water()');
  assert.equal(kindOf(water), 'Operation');
  assert.deepEqual(list(water, 'parameter').map((p) => `${nameOf(p)}:${nameOf(get(p, 'type'))}`), ['litres:EDouble', 'soil:Soil', 'return:EBoolean']);
  // trace and the tagged value back to the Ecore URI
  assert.equal(r.toEcore.get(garden), (ePackage.getEClassifier('Garden') as unknown as EObject));
  assert.equal(r.toCwm.get(ePackage.getEClassifier('Garden') as unknown as EObject), garden);
  assert.equal(tagOf(beds, TAG_ECORE_URI), 'urn:test:garden#//Garden/beds');
  // the imported model can be written as XMI (references into ecore-types.xmi as href)
  assert.match(r.resource.saveToString(), /href="ecore-types\.xmi#ecore\.EString"/);
});

test('resource.matter is built from matter.js: clusters, attributes with units, commands with fields, device types', () => {
  const rs = new EResourceSetImpl() as any;
  const r = matterResource(rs);
  const on = r.getEObject('matter.OnOff.on()');
  assert.equal(kindOf(on), 'Command');
  assert.equal(get(on, 'commandId'), 1);
  assert.deepEqual(list(r.getEObject('matter.LevelControl.moveToLevelWithOnOff()'), 'parameter').map(nameOf), ['level', 'transitionTime', 'optionsMask', 'optionsOverride']);
  assert.equal(tagOf(r.getEObject('matter.TemperatureMeasurement.measuredValue'), 'unit'), '0.01 Cel');
  assert.deepEqual(list(r.getEObject('matter.device.DimmableLight'), 'requiredCluster').map(nameOf).filter((n) => ['OnOff', 'LevelControl'].includes(n)), ['OnOff', 'LevelControl']);
  assert.equal(get(r.getEObject('matter.device.ContactSensor'), 'deviceTypeId'), 0x15);
});

async function model(): Promise<MappingModel> {
  const mm = new MappingModel();
  for (const file of Object.values(FIXTURE_MODELS)) await mm.addContractModel(readFileSync(file, 'utf8'));
  return mm;
}

test('validator: the built-in profiles are valid with the fixture models', async () => {
  const mm = await model();
  const report = mm.load(readProfiles([BUILTIN_PROFILES]));
  assert.deepEqual(report.findings.filter((f) => f.level === 'error'), []);
  assert.deepEqual(report.rejected, []);
  assert.deepEqual(report.mappings.map((m) => m.name).sort(), [
    'shelly-rgbw-light', 'shelly-switch', 'zigbee-contact', 'zigbee-dimmable-light', 'zigbee-humidity',
    'zigbee-illuminance', 'zigbee-occupancy', 'zigbee-onoff-light', 'zigbee-plug', 'zigbee-temperature',
  ]);
});

const BROKEN: ProfileText = {
  name: 'broken.xmi',
  text: `<?xml version="1.0" encoding="UTF-8"?>
<core:Package xmi:version="2.0" xmlns:xmi="http://www.omg.org/XMI" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
    xmlns:core="http://www.omg.org/spec/CWM/1.1/objectmodel/core"
    xmlns:mattermapping="https://www.daanse.org/spec/org.eclipse.daanse.cwm.model.daanse.mapping.matter"
    xmlns:sensinactmapping="https://www.daanse.org/spec/org.eclipse.daanse.cwm.model.daanse.mapping.sensinact" name="broken">
  <ownedElement xsi:type="mattermapping:DeviceMapping" name="bad-light" exclusiveGroup="actuator">
    <deviceType href="resource-matter.xmi#matter.device.DimmableLight"/>
    <sourceClass href="contract-zigbee.xmi#zigbee.OnOff"/>
    <selection><requiredContract>zigbee.OnOff</requiredContract></selection>
    <ownedElement xsi:type="mattermapping:ClusterMapping" name="onOff" contract="zigbee.OnOff">
      <cluster href="resource-matter.xmi#matter.OnOff"/>
      <sourceClass href="contract-zigbee.xmi#zigbee.OnOff"/>
      <ownedElement xsi:type="mattermapping:AttributeMapping" name="onOff">
        <attribute href="resource-matter.xmi#matter.OnOff.onOff"/>
        <value xsi:type="sensinactmapping:PathSource"><path xsi:type="core:Attribute" href="contract-zigbee.xmi#zigbee.Level.brightness"/></value>
      </ownedElement>
      <ownedElement xsi:type="mattermapping:CommandMapping" name="on">
        <command href="resource-matter.xmi#matter.OnOff.on()"/>
        <operation href="contract-zigbee.xmi#zigbee.Level.moveToLevel()"/>
      </ownedElement>
    </ownedElement>
    <ownedElement xsi:type="mattermapping:ClusterMapping" name="temp" contract="zigbee.Temperature">
      <cluster href="resource-matter.xmi#matter.TemperatureMeasurement"/>
      <sourceClass href="contract-zigbee.xmi#zigbee.Temperature"/>
      <ownedElement xsi:type="mattermapping:AttributeMapping" name="measuredValue">
        <attribute href="resource-matter.xmi#matter.TemperatureMeasurement.measuredValue"/>
        <value xsi:type="sensinactmapping:PathSource"><path xsi:type="core:Attribute" href="contract-zigbee.xmi#zigbee.Temperature.temperature"/></value>
      </ownedElement>
      <ownedElement xsi:type="mattermapping:AttributeMapping" name="gone">
        <attribute href="resource-matter.xmi#matter.TemperatureMeasurement.noSuchAttribute"/>
        <value xsi:type="sensinactmapping:LiteralSource" literal="1"/>
      </ownedElement>
    </ownedElement>
  </ownedElement>
  <ownedElement xsi:type="mattermapping:DeviceMapping" name="zigbee-plug" exclusiveGroup="other" endpointSuffix="">
    <deviceType href="resource-matter.xmi#matter.device.Fan"/>
    <sourceClass href="contract-zigbee.xmi#zigbee.OnOff"/>
    <selection><requiredContract>zigbee.OnOff</requiredContract></selection>
  </ownedElement>
</core:Package>
`,
};

test('validator: broken mappings give the findings of the rules and are not compiled', async () => {
  const mm = await model();
  const report = mm.load([...readProfiles([BUILTIN_PROFILES]), BROKEN]);
  const of = (mapping: string) => report.findings.filter((f) => f.mapping === mapping).map((f) => `${f.level} ${f.rule}`);
  const bad = of('bad-light');
  for (const expected of ['error M0', 'error M2', 'error M4', 'error M5', 'error M6', 'error M1', 'warning M8']) assert.ok(bad.includes(expected), `${expected} in ${bad.join(', ')}`);
  const messages = report.findings.map((f) => f.message).join('\n');
  assert.match(messages, /step 1 brightness is no feature of OnOff/);
  assert.match(messages, /parameter level of moveToLevel has 0 argument mappings/);
  assert.match(messages, /moveToLevel is no operation of OnOff/);
  assert.match(messages, /OnOff does not map the command off/);
  assert.match(messages, /requires the cluster LevelControl, which is not mapped/);
  assert.match(messages, /is in "0.01 Cel": a linear or function conversion is needed/);
  assert.match(messages, /2 device mappings are named zigbee-plug/);
  assert.match(messages, /cannot serve the device type Fan/);
  assert.ok(report.rejected.includes('bad-light'));
  assert.ok(!report.mappings.some((m) => m.name === 'bad-light' || m.name === 'zigbee-plug'));
});

test('export: CWM transformation maps for both directions, the command task is the inverse task', async () => {
  const mm = await model();
  mm.load(readProfiles([BUILTIN_PROFILES]));
  const dm = mm.deviceMappings().find((m) => nameOf(m) === 'zigbee-dimmable-light')!;
  const ex = exportMapping(dm, mm.rs);
  assert.equal(kindOf(ex.stateMap), 'TransformationMap');
  const classifierMaps = list(ex.stateMap, 'ownedElement').filter((e) => kindOf(e) === 'ClassifierMap');
  assert.deepEqual(classifierMaps.map(nameOf), ['onOff', 'levelControl']);
  const level = list(classifierMaps[1], 'featureMap')[0];
  assert.equal(get(get(level, 'function'), 'body'), 'brightness | round [1,254]');
  assert.equal(nameOf(list(level, 'source')[0]), 'brightness');
  assert.equal(nameOf(list(level, 'target')[0]), 'currentLevel');
  const commands = list(ex.commandMap, 'ownedElement').filter((e) => kindOf(e) === 'ClassifierMap');
  const moveToLevel = list(commands[1], 'featureMap').find((f) => nameOf(f) === 'moveToLevel')!;
  assert.equal(get(get(moveToLevel, 'function'), 'body'), "moveToLevel(level := field(level), transition := '0')");
  assert.deepEqual(list(ex.stateTask, 'inverseTask'), [ex.commandTask]);
  assert.deepEqual(list(ex.commandTask, 'originalTask'), [ex.stateTask]);
  assert.ok(list(ex.stateMap, 'ownedElement').some((e) => kindOf(e) === 'Description'));
  const xml = ex.resource.saveToString();
  assert.match(xml, /xsi:type="transformation:TransformationUse"/);
  assert.match(xml, /href="resource-matter\.xmi#matter\.LevelControl\.currentLevel"/);
  assert.match(xml, /href="contract-zigbee\.xmi#zigbee\.Level\.moveToLevel\(\)"/);
});

test('state and commands through the mapping', async () => {
  const mm = await model();
  const { mappings } = mm.load(readProfiles([BUILTIN_PROFILES]));
  const m = (n: string) => mappings.find((x) => x.name === n)!;
  assert.deepEqual(stateOf(m('zigbee-dimmable-light'), 'zigbee.OnOff', { state: true, brightness: 0 }), { onOff: { onOff: true } });
  assert.deepEqual(stateOf(m('zigbee-dimmable-light'), 'zigbee.Level', { brightness: 0 }), { levelControl: { currentLevel: 1 } });
  assert.deepEqual(stateOf(m('zigbee-contact'), 'zigbee.IasZone', { alarm: true }), { booleanState: { stateValue: false } });
  assert.deepEqual(stateOf(m('zigbee-contact'), 'zigbee.Battery', { batteryPercentage: 80 }), { powerSource: { batPercentRemaining: 160 } });
  assert.deepEqual(stateOf(m('zigbee-temperature'), 'zigbee.Temperature', { temperature: 21.57 }), { temperatureMeasurement: { measuredValue: 2157 } });
  assert.deepEqual(stateOf(m('zigbee-humidity'), 'zigbee.Humidity', { humidity: 48.2 }), { relativeHumidityMeasurement: { measuredValue: 4820 } });
  assert.deepEqual(stateOf(m('zigbee-occupancy'), 'zigbee.Occupancy', { occupancy: true }), { occupancySensing: { occupancy: { occupied: true } } });
  assert.deepEqual(stateOf(m('zigbee-illuminance'), 'zigbee.Illuminance', { illuminance: 1000 }), { illuminanceMeasurement: { measuredValue: 30001 } });
  assert.deepEqual(stateOf(m('shelly-switch'), 'shelly.Switch', { state: false, online: true }), { onOff: { onOff: false } });
  assert.deepEqual(stateOf(m('zigbee-contact'), 'zigbee.IasZone', {}), {}, 'a value the runtime does not give is left out');
  assert.deepEqual(commandCall(m('zigbee-dimmable-light'), 'LevelControl', 'moveToLevel', { level: 77, transitionTime: 5 }),
    { contract: 'zigbee.Level', operation: 'moveToLevel', args: { level: 77, transition: 0 } });
  assert.deepEqual(commandCall(m('shelly-switch'), 'OnOff', 'off', {}), { contract: 'shelly.Switch', operation: 'off', args: {} });
  assert.equal(commandCall(m('shelly-switch'), 'OnOff', 'toggle', {}), undefined);
  // paths: index, filter and fallback (PathSource of mapping.sensinact)
  const ctx = { readings: [{ key: 'a', v: 1 }, { key: 'b', v: 2 }] };
  assert.equal(evaluate({ kind: 'path', steps: ['readings', 'v'], many: 0, index: 1 }, ctx), 2);
  assert.equal(evaluate({ kind: 'path', steps: ['readings', 'v'], many: 0, filter: { path: ['key'], literal: 'a' } }, ctx), 1);
  assert.equal(evaluate({ kind: 'path', steps: ['missing'], many: -1, fallback: { kind: 'literal', text: 'x' } }, ctx), 'x');
  assert.equal(convert(5, [{ kind: 'linear', factor: 2, offset: 1, round: true, max: 10 }]), 10);
  // selection: priority within the exclusive group
  const light = { id: 'z', contracts: ['zigbee.OnOff', 'zigbee.Level', 'zigbee.ColorTemperature'], tags: [] };
  assert.deepEqual(choose(mappings, light).map((x) => x.name), ['zigbee-dimmable-light']);
  assert.deepEqual(choose(mappings, { id: 'z', contracts: ['zigbee.OnOff', 'zigbee.ColorTemperature'], tags: [] }).map((x) => x.name), ['zigbee-onoff-light']);
  assert.deepEqual(choose(mappings, { id: 'z', contracts: ['zigbee.Temperature', 'zigbee.Humidity', 'zigbee.Battery'], tags: [] }).map((x) => x.name),
    ['zigbee-temperature', 'zigbee-humidity']);
});

function catalogOf(...devices: ReturnType<(typeof fixtures)[keyof typeof fixtures]>[]) {
  const fake = new FakeDdsr();
  fake.port = 9;
  for (const d of devices) fake.add(d, false);
  return readCatalog(fake.catalog());
}

test('plan with profiles gives the same bridged devices as the fixed table; the rest uses the table as fallback', async () => {
  const mm = await model();
  const { mappings } = mm.load(readProfiles([BUILTIN_PROFILES]));
  const devices = catalogOf(fixtures.zigbeeLight(), fixtures.zigbeeContact(), fixtures.zigbeeClimate(), fixtures.zigbeeRemote(),
    fixtures.shellyRelay(), fixtures.shellyRelay2(), fixtures.matterPlug(), fixtures.victron());
  assert.deepEqual(devices.find((d) => d.id.startsWith('zigbee:'))!.models['zigbee.OnOff'], ['urn:zigbee-model:core:1.0']);
  for (const config of [parseConfig({ includeMatter: true }), parseConfig({ devices: { 'zigbee:0x00000000000000a1': { type: 'light', name: 'Flur' }, 'shelly:shelly1-FAKE02': { type: 'light' } } })]) {
    const table = plan(devices, config);
    const model = plan(devices, config, mappings);
    const view = (p: typeof table) => p.bridged.map((f) => [f.key, f.uniqueId, f.serialNumber, f.type, f.name, f.contract, f.levelContract, f.batteryContract]);
    assert.deepEqual(view(model), view(table));
    assert.deepEqual(model.skipped, table.skipped);
    for (const f of model.bridged) {
      if (f.deviceId === 'matter:77/1') assert.equal(f.source, 'fixed table');
      else assert.match(f.source, /^profile /);
    }
    assert.deepEqual(model.fallback, config.includeMatter ? ['matter:77/1'] : []);
  }
});

test('without payload models the profiles are rejected (M0) and the fixed table bridges every device', async () => {
  const mm = new MappingModel();
  const report = mm.load(readProfiles([BUILTIN_PROFILES]));
  assert.equal(report.mappings.length, 0);
  assert.ok(report.findings.some((f) => f.rule === 'M0'));
  const devices = catalogOf(fixtures.zigbeeLight(), fixtures.shellyRelay2());
  const p = plan(devices, parseConfig({}), report.mappings);
  assert.deepEqual(p.fallback, ['zigbee:0x00000000000000a1', 'shelly:shelly1-FAKE02']);
  assert.deepEqual(p.bridged.map((f) => f.source), ['fixed table', 'fixed table']);
});
