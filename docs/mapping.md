# Modellbasiertes Mapping DDSR → Matter (CWM-Stil)

Die feste Zuordnungstabelle der Version 1 (`src/mapping.ts`) ist durch **Mapping-Profile** ersetzt:
XMI-Dateien nach dem neuen Metamodell `mapping.matter`, gebaut wie `mapping.sensinact` aus
`org.eclipse.daanse.cwm`. Die feste Tabelle bleibt nur als **Rückfall** (siehe unten).

## Überblick

```
DDSR-Broker                      Bridge (eine EMFTs-ResourceSet)                       matter.js
────────────                     ──────────────────────────────────────                ─────────
GET /models?nsURI=urn:zigbee…  ─► Ecore ─(Ecore→CWM-Import)─► contract-zigbee.xmi ◄──┐
GET /models?nsURI=urn:shelly…  ─► Ecore ─(Ecore→CWM-Import)─► contract-shelly.xmi ◄──┤  hrefs
                                 @matter/model ─────────────► resource-matter.xmi ◄──┤
profiles/*.xmi, <data>/profiles ─────────────────────────────► profile-*.xmi ───────┘
                                        │ Validator M0–M8
                                        ▼
                                 kompilierte DeviceMappings ──► Endpunkte, Attribute, Befehle
                                        │
                                        └──► Export: CWM TransformationMap / TransformationTask
```

### Metamodelle

| Paket | Inhalt |
|-------|--------|
| CWM `core`, `relationships`, `behavioral`, `datatypes`, `typemapping`, `expressions`, `transformation`, … | unverändert aus `org.eclipse.daanse.cwm` (Commit 6344838), siehe `model/README.md` |
| `mapping.sensinact` | wiederverwendet: `ValueSource`, `PathSource` (Pfad mit `index`, `filter`, `fallback`), `LiteralSource` |
| **`resource.matter`** (neu, `model/matter/resource.matter.ecore`) | `DeviceType` (core::Class, `deviceTypeId`, `requiredCluster`), `Cluster` (core::Class, `clusterId`), `Attribute` (core::Attribute, `attributeId`, `writable`, Tagged Value `unit`), `Command` (behavioral::Operation, `commandId`; Felder = behavioral::Parameter) |
| **`mapping.matter`** (neu, `model/matter/mapping.matter.ecore`) | siehe nächste Tabelle |

`mapping.matter`:

| Klasse | Basis | Bedeutung |
|--------|-------|-----------|
| `DeviceMapping` | core::Namespace | `deviceType` → resource.matter DeviceType, `sourceClass` → CWM-Klassen der Contract-Modelle, `selection`, `priority`, `exclusiveGroup`, `endpointSuffix`, `label`; besitzt `ClusterMapping`s |
| `Selection` | core::Element | `requiredContract*` (alle), `anyContract*` (mind. einer), `absentContract*` (keiner), `tag*`, `idPattern` |
| `ClusterMapping` | core::Namespace | `cluster` → Cluster, `contract` (DDSR-Contract-Name), `sourceClass` (Klasse des getState-Ergebnisses), `optional`; besitzt `AttributeMapping`s und `CommandMapping`s |
| `AttributeMapping` | core::ModelElement | `attribute` → Matter-Attribut, `value` (ValueSource aus mapping.sensinact), `conversion*` |
| `CommandMapping` | core::ModelElement | `command` → Matter-Befehl, `operation` → behavioral::Operation des Contract-Modells, `argument*` |
| `ArgumentMapping` | core::ModelElement | `parameter` → Parameter der DDSR-Operation, `value`, `conversion*` |
| `ParameterSource` | sensinact ValueSource | ein Feld des Matter-Befehls (`field` → behavioral::Parameter) |
| `LinearConversion` | Conversion | `factor`, `offset`, `round`, `minimum`, `maximum` |
| `NegateConversion` | Conversion | boolesches Nicht |
| `FunctionConversion` | Conversion | `luxToMatter`, `matterToLux`, `boolean`, `occupancyBitmap` |
| `TypeMappingConversion` | Conversion | verweist auf eine `typemapping::TypeMapping` (Quelltyp → Zieltyp) |

Warum `ValueSource` aus `mapping.sensinact` wiederverwendet wird: EMFTs lädt `sensinactmapping.ecore`
(mit `resource.sensinact`) ohne einen einzigen unaufgelösten Verweis, die Semantik (Pfad über
StructuralFeatures, Index/Filter am mehrwertigen Schritt, Fallback, Literal) passt genau. Neu ist nur
`ParameterSource` (Wert aus einem Befehlsfeld) – eine Unterklasse derselben `ValueSource`.

### Ecore → CWM-Import (`src/cwm/ecore-import.ts`)

Die Gegenrichtung zu `CwmToEcore` (emf/ecore):

| Ecore | CWM |
|-------|-----|
| EPackage (auch Unterpakete) | core::Package |
| EClass | core::Class (`isAbstract`), je Obertyp eine relationships::Generalization |
| EAttribute | core::Attribute (Typ, Multiplicity, Changeability, Ordering) |
| EReference | relationships::Association mit zwei AssociationEnds: Ende = Referenzname (navigierbar, Zieltyp); Gegenende = eOpposite, sonst EMOF `Property.oppositeRoleName`, sonst `<Klasse>_<Referenz>` (nicht navigierbar); Containment ⇒ Gegenende `ak_composite`; ein eOpposite-Paar = eine Association |
| EDataType / EEnum | core::DataType / datatypes::Enumeration (+ EnumerationLiteral) |
| Ecore-Basistypen | DataTypes einer typemapping::TypeSystem `ecore` (Ressource `ecore-types.xmi`) |
| EOperation | behavioral::Operation mit Parametern (`pdk_in`) und Rückgabe (`pdk_return`) |

Jedes Element bekommt eine `xmi:id` = qualifizierter Name (`zigbee.OnOff.state`,
Operationen `zigbee.Level.moveToLevel()`, Parameter `zigbee.Level.moveToLevel().level`), einen Tagged
Value `daanse.ecore.uri` mit der Ecore-URI (Gegenstück zur Annotation `…/cwm/Element` von
CwmToEcore) und einen Eintrag im Trace (CWM ↔ Ecore, beide Richtungen).

### resource.matter zur Laufzeit

`src/cwm/matter-resource.ts` baut aus dem Matter-Modell von matter.js (141 Cluster, 92 Gerätetypen,
ca. 0,2 s) die Ressource `resource-matter.xmi`. IDs: `matter.OnOff`, `matter.OnOff.onOff`,
`matter.LevelControl.moveToLevel()`, `matter.LevelControl.moveToLevel().level`,
`matter.device.DimmableLight`, `matter.type.uint8`. Skalierte Attribute tragen den Tagged Value
`unit` (z. B. `0.01 Cel`). Nichts davon wird in Dateien geschrieben; `clusters.ecore`/`types.ecore`
(emf.matter) werden nicht benutzt.

## Validator (`src/cwm/validator.ts`)

Wie S1–S8 von `SensinactMappingModelValidator`:

| Regel | Prüft |
|-------|-------|
| M0 | jeder Verweis löst auf (Gerätetyp, Cluster, Attribut, Befehl, Operation, Parameter, Pfadschritt); Profil lesbar |
| M1 | Gerätetyp, den die Bridge bedienen kann; Quellklasse; Selection mit Pflicht-Contract; jeder vom Gerätetyp geforderte Anwendungs-Cluster (nicht Descriptor/Identify/Groups/ScenesManagement) ist gemappt; Attribut gehört zum Cluster, höchstens einmal |
| M2 | Pfade: 1. Schritt ist Feature der Quellklasse (oder eines Vorfahren, oder navigierbares Assoziationsende), jeder weitere Schritt Feature des Typs davor; mehrwertiger Schritt braucht `index` oder `filter` (`pfad=literal`) |
| M3 | Typen: Pfadende passt zum Attributtyp (EBoolean→bool, EInt→uintN/intN, …) oder es gibt eine Konversion; Literal lesbar |
| M4 | Befehle: Befehl gehört zum Cluster; Operation gehört zur Quellklasse; jeder Eingangsparameter genau ein ArgumentMapping; ParameterSource nennt ein Feld des Befehls |
| M5 | Einheiten: Attribut mit `unit` aus einem Pfad braucht Linear- oder Funktionskonversion |
| M6 | OnOff mappt `on` und `off`; LevelControl mappt `moveToLevel`/`moveToLevelWithOnOff` (keins: Fehler, eins: Warnung) |
| M7 | Namen eindeutig; Mappings, die gemeinsam greifen können, haben verschiedene `endpointSuffix` |
| M8 | (Warnung) Contract eines nicht-optionalen ClusterMappings ist Pflicht-Contract der Selection |

Ein DeviceMapping mit Fehler wird **nicht** kompiliert; die Bridge loggt jeden Befund
(`mapping error M2: …`) und zeigt sie auf der Statusseite (`/api/status` → `mapping.findings`).

## Export nach CWM (`src/cwm/export.ts`, `npm run export -- <dir>`)

Wie `Transformations.export` von mapping.sensinact:

- **Zustand (DDSR → Matter):** `TransformationMap <mapping>-state` (Quelle/Ziel als DataObjectSets:
  Contract-Klassen bzw. Gerätetyp), je ClusterMapping eine `ClassifierMap` (Contract-Klasse → Cluster),
  je AttributeMapping eine `FeatureMap` (Pfad-Features → Attribut) bzw. `ClassifierFeatureMap` (Literal).
- **Befehle (Matter → DDSR):** `TransformationMap <mapping>-commands`, je CommandMapping eine
  `FeatureMap` (Matter-Befehl → DDSR-Operation), Funktion z. B.
  `moveToLevel(level := field(level), transition := '0')`.
- Zwei `TransformationTask`s; die Befehls-Task ist `inverseTask` der Zustands-Task (und diese ihr
  `originalTask`). Eine `TransformationUse` (kind `matter`) nennt das DeviceMapping.
- Funktionen in der Sprache `daanse.matter`, Beschreibungen als `Description` (type `documentation`).

## Beispiel: dimmbare Zigbee-Lampe (`profiles/zigbee-lights.xmi`, gekürzt)

```xml
<ownedElement xsi:type="mattermapping:DeviceMapping" name="zigbee-dimmable-light" priority="30" exclusiveGroup="actuator">
  <deviceType href="resource-matter.xmi#matter.device.DimmableLight"/>
  <sourceClass href="contract-zigbee.xmi#zigbee.OnOff"/>
  <sourceClass href="contract-zigbee.xmi#zigbee.Level"/>
  <selection>
    <requiredContract>zigbee.OnOff</requiredContract>
    <requiredContract>zigbee.Level</requiredContract>
  </selection>
  <ownedElement xsi:type="mattermapping:ClusterMapping" name="levelControl" contract="zigbee.Level">
    <cluster href="resource-matter.xmi#matter.LevelControl"/>
    <sourceClass href="contract-zigbee.xmi#zigbee.Level"/>
    <ownedElement xsi:type="mattermapping:AttributeMapping" name="currentLevel">
      <attribute href="resource-matter.xmi#matter.LevelControl.currentLevel"/>
      <value xsi:type="sensinactmapping:PathSource">
        <path xsi:type="core:Attribute" href="contract-zigbee.xmi#zigbee.Level.brightness"/>
      </value>
      <conversion xsi:type="mattermapping:LinearConversion" round="true" minimum="1" maximum="254"/>
    </ownedElement>
    <ownedElement xsi:type="mattermapping:CommandMapping" name="moveToLevel">
      <command href="resource-matter.xmi#matter.LevelControl.moveToLevel()"/>
      <operation href="contract-zigbee.xmi#zigbee.Level.moveToLevel()"/>
      <argument name="level">
        <parameter href="contract-zigbee.xmi#zigbee.Level.moveToLevel().level"/>
        <value xsi:type="mattermapping:ParameterSource"><field href="resource-matter.xmi#matter.LevelControl.moveToLevel().level"/></value>
      </argument>
      <argument name="transition">
        <parameter href="contract-zigbee.xmi#zigbee.Level.moveToLevel().transition"/>
        <value xsi:type="sensinactmapping:LiteralSource" literal="0"/>
      </argument>
    </ownedElement>
  </ownedElement>
  <!-- ClusterMapping onOff: onOff ← zigbee.OnOff.state, on → on(), off → off() -->
</ownedElement>
```

Mitgelieferte Profile (`profiles/`):

| Datei | DeviceMappings |
|-------|----------------|
| `zigbee-lights.xmi` | `zigbee-dimmable-light` (OnOff+Level → DimmableLight, Prio 30), `zigbee-onoff-light` (OnOff + Farbe, ohne Level → OnOffLight, Prio 20), `zigbee-plug` (OnOff → OnOffPlugInUnit, Prio 10) |
| `shelly.xmi` | `shelly-switch` (shelly.Switch → OnOffPlugInUnit), `shelly-rgbw-light` (Switch + ColorLight → OnOffLight) |
| `zigbee-sensors.xmi` | `zigbee-temperature` (×100), `zigbee-humidity` (×100), `zigbee-contact` (IasZone.alarm negiert → BooleanState), `zigbee-occupancy`, `zigbee-illuminance` (luxToMatter); jeweils optional Batterie (zigbee.Battery ×2 → PowerSource) |

## Ein Profil für eine neue Runtime schreiben

1. **Payload-Modell prüfen:** Die Runtime muss ihre Contracts mit `models nsURI=…` registrieren und das
   Ecore beim Broker abgeben (`PUT /models`). Ansehen: `curl '<broker>/models?nsURI=<nsURI>'`.
   Die `xmi:id`s nach dem Import: `<nsPrefix>.<Klasse>.<Feature>`, Operationen `<nsPrefix>.<Klasse>.<op>()`,
   Parameter `…<op>().<param>`. Zum Nachsehen: `npm run export -- /tmp/x` schreibt `contract-<prefix>.xmi`.
2. **Contract ↔ Klasse:** Der Contract `<prefix>.<Klasse>` (z. B. `zigbee.Level`) liefert bei `getState`
   eine Instanz der Klasse. Zigbee/Shelly verpacken sie (`{model, capabilities, operations, state}`); die
   Bridge packt `state` aus, die Pfade beginnen an der Klasse.
3. **Matter-Seite wählen:** Gerätetyp (`matter.device.<Name>`), Cluster und Attribute mit dem
   matter.js-Property-Namen (`matter.OnOff.onOff`, `matter.TemperatureMeasurement.measuredValue`).
   Die Bridge kann heute: OnOffPlugInUnit, OnOffLight, DimmableLight, TemperatureSensor, HumiditySensor,
   ContactSensor, OccupancySensor, LightSensor (+ PowerSource als optionaler Cluster).
4. **XMI schreiben** (Vorlage: eine Datei in `profiles/`), Datei nach `<BRIDGE_DATA>/profiles/` legen.
   Gleichnamige Dateien ersetzen die mitgelieferten.
5. **Prüfen:** `BRIDGE_BROKER=… npm run dry-run` zeigt Befunde (`mapping error M…`) und je Gerät die
   Quelle (`profile <datei>/<mapping>` oder `fixed table`).

## Rückfall auf die feste Tabelle

- Ein Gerät, auf das **kein gültiges Profil** passt, wird mit der festen Tabelle der Version 1
  gebrückt; die Bridge loggt `mapping: no profile maps <ids>: fixed table (fallback)`, die Statusseite
  zeigt `fixed table` als Quelle.
- Heute betrifft das nur die Geräte der eigenen Matter-Fabric (`matter:*`, nur mit `includeMatter`):
  Profile für `matter.*`-Contracts bräuchten Klassen aus den emf.matter-Modellen; die werden bewusst
  nicht geladen und nichts daraus wird eingecheckt.
- Liefert der Broker keine Payload-Modelle (alter Broker), sind alle Profile ungültig (M0) und alles
  läuft über die Tabelle.
- `BRIDGE_MAPPING=table` schaltet die Profile ganz ab.

## Was später ins CWM-Projekt gehen kann

- `model/daanse/resource.matter`: `resource.matter.ecore` (+ README, Builder aus einer Matter-Modellquelle,
  Validator für DeviceType/Cluster wie P1–P3).
- `model/daanse/mapping.matter`: `mapping.matter.ecore`, Java-Validator M0–M8 (Vorbild:
  `SensinactMappingModelValidator`), `Transformations.export` für beide Richtungen.
- `emf/ecore`: **EcoreToCwm** als Gegenstück zu `CwmToEcore` (Regeln oben; Trace + `daanse.ecore.uri`).
  Offene Frage dort: Tagged Value vs. eigene Annotation für die Rückverfolgung.
- Offen: ob `ParameterSource` und die Conversions nach `mapping.sensinact`/ein gemeinsames
  `mapping.base` wandern, damit beide Mappings sie teilen.
