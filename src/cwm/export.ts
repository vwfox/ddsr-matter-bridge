/**
 * Exports a device mapping (mapping.matter) as plain CWM transformation metadata, in
 * the way Transformations.export of mapping.sensinact does it, so that lineage and
 * documentation tools that read CWM transformation maps see the bridge mappings too:
 *
 * - state direction (DDSR -> Matter): a TransformationMap "<mapping>-state" (source and
 *   target DataObjectSets: the source classes, the device type), a ClassifierMap per
 *   ClusterMapping (source: the contract class and the owners of the path features;
 *   target: the cluster), a FeatureMap per AttributeMapping that reads a path (source: the
 *   path features; target: the attribute), a ClassifierFeatureMap per literal;
 * - command direction (Matter -> DDSR): a TransformationMap "<mapping>-commands" with a
 *   ClassifierMap per cluster that maps commands (source: the cluster; target: the
 *   contract class) and a FeatureMap per CommandMapping (source: the Matter command;
 *   target: the DDSR operation);
 * - a TransformationTask per direction; the command task is the inverseTask of the state
 *   task (and the state task its originalTask);
 * - a TransformationUse (kind "matter") names the device mapping as the model that
 *   performs both maps;
 * - every function is the text of the value source and its conversions in the language
 *   daanse.matter; what a map does is said by a Description (type documentation) that
 *   the map owns. functionDescription is the empty string.
 */
import type { EObject, ResourceSet } from '@emfts/core';
import { add, get, kindOf, list, make, nameOf, newResource, owner } from './model.ts';

export const FUNCTION_LANGUAGE = 'daanse.matter';

/** The text of a value source: path steps with dots, [index] or [filter] at the many step, ?? fallback, 'literal', field(name). */
export function render(v: EObject | undefined): string {
  if (!v) return '';
  if (kindOf(v) === 'LiteralSource') return `'${String(get(v, 'literal') ?? '')}'`;
  if (kindOf(v) === 'ParameterSource') return `field(${nameOf(get(v, 'field'))})`;
  const steps = list(v, 'path');
  const filter = get(v, 'filter');
  const index = get(v, 'index');
  let text = steps.map((s) => {
    const range = list(get(s, 'multiplicity'), 'range')[0];
    const upper = range ? Number(get(range, 'upper')) : 1;
    const many = upper === -1 || upper > 1;
    return nameOf(s) + (many ? (filter ? `[${String(get(filter, 'body'))}]` : index !== undefined && index !== null ? `[${index}]` : '') : '');
  }).join('.');
  if (get(v, 'fallback')) text += ` ?? ${render(get(v, 'fallback'))}`;
  return text;
}

/** The text of the conversions: " | *100 round [0,10000]", " | not", " | luxToMatter". */
export function renderConversions(o: EObject): string {
  return list(o, 'conversion').map((c) => {
    switch (kindOf(c)) {
      case 'LinearConversion': {
        const parts: string[] = [];
        const f = get(c, 'factor'), off = get(c, 'offset');
        if (f !== undefined && Number(f) !== 1) parts.push(`*${f}`);
        if (off !== undefined && Number(off) !== 0) parts.push(`+${off}`);
        if (get(c, 'round') === true) parts.push('round');
        const min = get(c, 'minimum'), max = get(c, 'maximum');
        if (min !== undefined || max !== undefined) parts.push(`[${min ?? ''},${max ?? ''}]`);
        return ` | ${parts.join(' ') || 'identity'}`;
      }
      case 'NegateConversion': return ' | not';
      case 'FunctionConversion': return ` | ${String(get(c, 'function'))}`;
      default: return ` | typemapping ${nameOf(get(c, 'typeMapping'))}`;
    }
  }).join('');
}

const procedure = (body: string) => make('core', 'ProcedureExpression', { language: FUNCTION_LANGUAGE, body });

function describe(element: EObject, name: string, text: string): EObject {
  return make('businessinformation', 'Description', {
    name: `${name}_documentation_en`, type: 'documentation', language: 'en', body: text, modelElement: [element],
  });
}

export interface ExportResult { resource: any; stateMap: EObject; commandMap: EObject; stateTask: EObject; commandTask: EObject }

/** Writes the transformation metadata of a device mapping into a new resource export-<mapping>.xmi. */
export function exportMapping(mapping: EObject, rs: ResourceSet): ExportResult {
  const name = nameOf(mapping);
  const resource = newResource(rs, `export-${name}.xmi`);
  const root = make('core', 'Package', { name: `${name}-transformation` });
  resource.getContents().add(root);
  const deviceType = get(mapping, 'deviceType');
  const sources = list(mapping, 'sourceClass');
  const clusters = list(mapping, 'ownedElement').filter((e) => kindOf(e) === 'ClusterMapping');

  const stateMap = make('transformation', 'TransformationMap', {
    name: `${name}-state`, function: procedure(`device type ${nameOf(deviceType)}`), functionDescription: '', isPrimary: true,
  });
  add(root, 'ownedElement', stateMap);
  const descriptions: EObject[] = [describe(stateMap, `${name}-state`,
    `the state of DDSR implementations of ${sources.map(nameOf).join(', ')} becomes the state of a bridged Matter ${nameOf(deviceType)}`)];
  const dataObjectSet = (n: string, elements: EObject[]) => {
    const set = make('transformation', 'DataObjectSet', { name: n, element: elements });
    add(root, 'ownedElement', set);
    return set;
  };
  add(stateMap, 'source', dataObjectSet(`${name}-source`, sources));
  add(stateMap, 'target', dataObjectSet(`${name}-target`, deviceType ? [deviceType] : []));

  for (const cm of clusters) {
    const cluster = get(cm, 'cluster');
    const source = get(cm, 'sourceClass');
    const attributeMappings = list(cm, 'ownedElement').filter((e) => kindOf(e) === 'AttributeMapping');
    const owners = new Set<EObject>(source ? [source] : []);
    for (const am of attributeMappings) for (const s of list(get(am, 'value'), 'path')) { const o = owner(s); if (o) owners.add(o); }
    const classifierMap = make('transformation', 'ClassifierMap', {
      name: nameOf(cm), function: procedure(`contract ${String(get(cm, 'contract'))}${get(cm, 'optional') ? ' (optional)' : ''}`),
      functionDescription: '', source: [...owners], target: cluster ? [cluster] : [],
    });
    add(stateMap, 'ownedElement', classifierMap);
    descriptions.push(describe(classifierMap, `${name}.${nameOf(cm)}`, `the cluster ${nameOf(cluster)} reads getState of the contract ${String(get(cm, 'contract'))}`));
    for (const am of attributeMappings) {
      const value = get(am, 'value');
      const text = render(value) + renderConversions(am);
      const attribute = get(am, 'attribute');
      const steps = list(value, 'path');
      if (steps.length) {
        const fm = make('transformation', 'FeatureMap', { name: nameOf(am), function: procedure(text), functionDescription: '', source: steps, target: attribute ? [attribute] : [] });
        add(classifierMap, 'featureMap', fm);
        descriptions.push(describe(fm, `${name}.${nameOf(cm)}.${nameOf(am)}`, `the value of ${nameOf(attribute)} is ${text}`));
      } else {
        const cfm = make('transformation', 'ClassifierFeatureMap', {
          name: nameOf(am), function: procedure(text), functionDescription: '', classifierToFeature: true,
          classifier: source ? [source] : [], feature: attribute ? [attribute] : [],
        });
        add(classifierMap, 'cfMap', cfm);
        descriptions.push(describe(cfm, `${name}.${nameOf(cm)}.${nameOf(am)}`, `the value of ${nameOf(attribute)} is the literal ${text}`));
      }
    }
  }
  add(stateMap, 'ownedElement', ...descriptions);

  const commandMap = make('transformation', 'TransformationMap', {
    name: `${name}-commands`, function: procedure(`commands of ${nameOf(deviceType)}`), functionDescription: '', isPrimary: false,
  });
  add(root, 'ownedElement', commandMap);
  const commandDescriptions: EObject[] = [describe(commandMap, `${name}-commands`,
    `commands of a bridged Matter ${nameOf(deviceType)} become calls of DDSR operations`)];
  add(commandMap, 'source', dataObjectSet(`${name}-command-source`, deviceType ? [deviceType] : []));
  add(commandMap, 'target', dataObjectSet(`${name}-command-target`, sources));
  for (const cm of clusters) {
    const commandMappings = list(cm, 'ownedElement').filter((e) => kindOf(e) === 'CommandMapping');
    if (!commandMappings.length) continue;
    const cluster = get(cm, 'cluster');
    const source = get(cm, 'sourceClass');
    const classifierMap = make('transformation', 'ClassifierMap', {
      name: nameOf(cm), function: procedure(`contract ${String(get(cm, 'contract'))}`), functionDescription: '',
      source: cluster ? [cluster] : [], target: source ? [source] : [],
    });
    add(commandMap, 'ownedElement', classifierMap);
    for (const c of commandMappings) {
      const operation = get(c, 'operation');
      const args = list(c, 'argument').map((a) => `${nameOf(get(a, 'parameter'))} := ${render(get(a, 'value'))}${renderConversions(a)}`);
      const text = `${nameOf(operation)}(${args.join(', ')})`;
      const fm = make('transformation', 'FeatureMap', {
        name: nameOf(c), function: procedure(text), functionDescription: '',
        source: get(c, 'command') ? [get(c, 'command')] : [], target: operation ? [operation] : [],
      });
      add(classifierMap, 'featureMap', fm);
      commandDescriptions.push(describe(fm, `${name}.${nameOf(cm)}.${nameOf(c)}`, `the command ${nameOf(get(c, 'command'))} calls ${text}`));
    }
  }
  add(commandMap, 'ownedElement', ...commandDescriptions);

  const stateTask = make('transformation', 'TransformationTask', { name: `${name}-state-task`, transformation: [stateMap] });
  const commandTask = make('transformation', 'TransformationTask', { name: `${name}-command-task`, transformation: [commandMap] });
  add(root, 'ownedElement', stateTask, commandTask);
  // EMFTs keeps no opposites: both ends of inverseTask / originalTask are set here
  if (!list(stateTask, 'inverseTask').includes(commandTask)) add(stateTask, 'inverseTask', commandTask);
  if (!list(commandTask, 'originalTask').includes(stateTask)) add(commandTask, 'originalTask', stateTask);

  const use = make('transformation', 'TransformationUse', {
    name: `${name}-use`, kind: 'matter', type: 'matter device mapping', client: [stateMap, commandMap], supplier: [mapping],
  });
  add(root, 'ownedElement', use);
  return { resource, stateMap, commandMap, stateTask, commandTask };
}
