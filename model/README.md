# Modelle

| Datei | Herkunft | Lizenz |
|-------|----------|--------|
| `cwm/core.ecore` | `org.eclipse.daanse.cwm` `model/cwm/objectmodel.core/model/core.ecore` | EPL-2.0 |
| `cwm/relationships.ecore` | `model/cwm/objectmodel.relationships/model/relationships.ecore` | EPL-2.0 |
| `cwm/behavioral.ecore` | `model/cwm/objectmodel.behavioral/model/behavioral.ecore` | EPL-2.0 |
| `cwm/datatypes.ecore` | `model/cwm/foundation.datatypes/model/datatypes.ecore` | EPL-2.0 |
| `cwm/typemapping.ecore` | `model/cwm/foundation.typemapping/model/typemapping.ecore` | EPL-2.0 |
| `cwm/expressions.ecore` | `model/cwm/foundation.expressions/model/expressions.ecore` | EPL-2.0 |
| `cwm/businessinformation.ecore` | `model/cwm/foundation.businessinformation/model/businessinformation.ecore` | EPL-2.0 |
| `cwm/softwaredeployment.ecore` | `model/cwm/foundation.softwaredeployment/model/softwaredeployment.ecore` | EPL-2.0 |
| `cwm/transformation.ecore` | `model/cwm/analysis.transformation/model/transformation.ecore` | EPL-2.0 |
| `daanse/sensinact.ecore` | `model/daanse/resource.sensinact/model/sensinact.ecore` | EPL-2.0 |
| `daanse/sensinactmapping.ecore` | `model/daanse/mapping.sensinact/model/sensinactmapping.ecore` | EPL-2.0 |
| `matter/resource.matter.ecore` | **neu** (dieses Projekt), Vorschlag für `model/daanse/resource.matter` | EPL-2.0 |
| `matter/mapping.matter.ecore` | **neu** (dieses Projekt), Vorschlag für `model/daanse/mapping.matter` | EPL-2.0 |
| `services.ecore` | DDSR `services.ecore` (wie `matter-model/model`) | EPL-2.0 |

Quelle der CWM-Dateien: `~/dev2/org.eclipse.daanse.cwm`, Commit `6344838`
(„emf/standard, resource.relational, units, spatial, notation, semantictype.xmla …“). Die Dateien
sind unverändert kopiert (EPL-Kopf erhalten). `softwaredeployment` und `businessinformation` werden
nur gebraucht, weil `transformation` (TransformationTask, Description) darauf verweist;
`resource.sensinact` nur, weil `mapping.sensinact` (ValueSource, PathSource, LiteralSource) darauf verweist.

**Nicht hier:** `clusters.ecore` und `types.ecore` (emf.matter) werden nie eingecheckt, auch nichts
daraus Abgeleitetes. Die Matter-Instanzen (`resource-matter.xmi`) baut die Bridge zur Laufzeit aus dem
Open-Source-Modell von matter.js (`@matter/model`) und schreibt sie nicht in Dateien.
