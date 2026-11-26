/**
 * resource.matter instances, built at run time from the Matter model of matter.js
 * (@matter/model, open source, Apache 2.0): every cluster with its attributes and
 * client-to-server commands (fields as parameters), every device type with its
 * required server clusters, and a TypeSystem "matter" with the data types.
 *
 * Nothing of this is written to a file: the resource lives in memory, under the URI
 * resource-matter.xmi, so that mapping files refer to its elements by xmi:id:
 *
 *   matter.OnOff                          cluster
 *   matter.OnOff.onOff                    attribute (the matter.js property name)
 *   matter.LevelControl.moveToLevel()     command
 *   matter.LevelControl.moveToLevel().level   command field
 *   matter.device.DimmableLight           device type
 *   matter.type.uint8                     data type
 *
 * The emf.matter models (clusters.ecore, types.ecore) are not used here.
 */
import type { EObject, ResourceSet } from '@emfts/core';
import { Matter } from '@matter/main/model';
import { add, get, list, make, newResource, tag } from './model.ts';

export const MATTER_RESOURCE_URI = 'resource-matter.xmi';
export const TAG_UNIT = 'unit';

/** Units of scaled attributes: a value needs a conversion when its source has another unit. */
const UNITS: Record<string, string> = {
  'TemperatureMeasurement.measuredValue': '0.01 Cel',
  'RelativeHumidityMeasurement.measuredValue': '0.01 %',
  'PowerSource.batPercentRemaining': '0.5 %',
  'IlluminanceMeasurement.measuredValue': '10000 log10(lx) + 1',
  'LevelControl.currentLevel': 'level 1..254',
};

/** Clusters that matter.js serves itself on every endpoint; a mapping does not need them. */
export const UTILITY_CLUSTERS = new Set(['Descriptor', 'Identify', 'Groups', 'ScenesManagement', 'BridgedDeviceBasicInformation', 'Binding', 'FixedLabel', 'UserLabel']);

const camel = (s: string): string => s.charAt(0).toLowerCase() + s.slice(1);
const prop = (m: any): string => String(m.propertyName ?? camel(m.name));

/** Adds the resource.matter resource to the resource set (once) and gives it. */
export function matterResource(rs: ResourceSet): any {
  const known = (rs.getResources() as any).toArray().find((r: any) => String(r.getURI()) === MATTER_RESOURCE_URI);
  if (known) return known;
  const resource = newResource(rs, MATTER_RESOURCE_URI);
  const root = make('core', 'Package', { name: 'matter' });
  resource.getContents().add(root);
  resource.setID(root, 'matter');
  tag(root, 'source', 'matter.js @matter/model (Matter specification data)');
  const types = make('typemapping', 'TypeSystem', { name: 'types', version: String((Matter as any).revision ?? '') });
  add(root, 'ownedElement', types);
  resource.setID(types, 'matter.type');
  const typeOf = (name: string): EObject => {
    const known = list(types, 'ownedElement').find((e) => get(e, 'name') === name);
    if (known) return known;
    const dt = make('core', 'DataType', { name });
    add(types, 'ownedElement', dt);
    resource.setID(dt, `matter.type.${name}`);
    return dt;
  };
  const clusters = new Map<string, EObject>();
  for (const c of Matter.clusters as any[]) {
    if (clusters.has(c.name)) continue;
    const cluster = make('matter', 'Cluster', { name: c.name, clusterId: Number(c.id ?? -1) });
    add(root, 'ownedElement', cluster);
    resource.setID(cluster, `matter.${c.name}`);
    clusters.set(c.name, cluster);
    for (const a of c.attributes as any[]) {
      if (Number(a.id) >= 0xfff8) continue; // global attributes (attribute list, feature map, ...)
      const name = prop(a);
      const attribute = make('matter', 'Attribute', {
        name, attributeId: Number(a.id), writable: String(a.access ?? '').includes('W'),
        type: typeOf(String(a.type ?? 'any')),
      });
      const unit = UNITS[`${c.name}.${name}`];
      if (unit) tag(attribute, TAG_UNIT, unit);
      add(cluster, 'feature', attribute);
      resource.setID(attribute, `matter.${c.name}.${name}`);
    }
    for (const cmd of (c.commands as any[]).filter((x) => x.direction === 'request')) {
      const name = prop(cmd);
      const command = make('matter', 'Command', { name, commandId: Number(cmd.id), isQuery: false, isAbstract: false });
      add(cluster, 'feature', command);
      resource.setID(command, `matter.${c.name}.${name}()`);
      // a command of the same structure as another one (MoveToLevelWithOnOff: MoveToLevel) has its fields there
      const fields: any[] = cmd.children?.length ? cmd.children : (c.commands as any[]).find((x) => x.name === cmd.type)?.children ?? [];
      for (const f of fields) {
        const field = make('behavioral', 'Parameter', { name: prop(f), kind: 'pdk_in', type: typeOf(String(f.type ?? 'any')) });
        add(command, 'parameter', field);
        resource.setID(field, `matter.${c.name}.${name}().${prop(f)}`);
      }
    }
  }
  for (const d of (Matter as any).deviceTypes as any[]) {
    const required = (d.requirements ?? d.children ?? [])
      .filter((r: any) => r.element === 'serverCluster' && String(r.conformance ?? '') === 'M')
      .map((r: any) => clusters.get(r.name)).filter(Boolean);
    const deviceType = make('matter', 'DeviceType', { name: d.name, deviceTypeId: Number(d.id ?? -1), requiredCluster: required });
    add(root, 'ownedElement', deviceType);
    resource.setID(deviceType, `matter.device.${d.name}`);
  }
  return resource;
}
