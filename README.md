# DDSR Matter Bridge

Eine Matter-Bridge, die DDSR-Geräte (Zigbee, Shelly, …) in Apple Home (und jedem anderen
Matter-Controller) sichtbar und schaltbar macht.

- **Ein** Matter-Knoten (`ServerNode`, Gerätetyp *Aggregator*) mit **einem gebrückten Endpunkt pro
  DDSR-Funktion** (`BridgedDeviceBasicInformation` + Gerätetyp, z. B. *Dimmable Light*).
- Die Bridge ist reiner DDSR-**Consumer**: Sie liest den Katalog des Brokers, ruft Operationen der
  Implementierungen auf und liest deren Zustand. Sie **registriert nichts** beim Broker.
- Apple Home koppelt die Bridge **einmal** (QR-Code / Kopplungscode) und sieht alle Geräte darunter.
  Neue DDSR-Geräte erscheinen zur Laufzeit als neue Zubehöre, ohne neue Kopplung.

```
Apple Home ──Matter (UDP 5541, mDNS)──► DDSR Matter Bridge ──HTTP──► DDSR-Broker (Katalog, Events)
                                               │
                                               └──HTTP (getState, on/off, moveToLevel, stateChanges)──► Zigbee-/Shelly-/Matter-Runtime
```

## Was wird gebrückt

Die Zuordnung ergibt sich aus den Contracts einer DDSR-Implementierung (Stand Pi-Broker 2026-11):

| DDSR-Contract(s)                                                    | Matter-Gerätetyp                        | Matter-Attribut / Befehl |
|---------------------------------------------------------------------|-----------------------------------------|--------------------------|
| `zigbee.OnOff` / `shelly.Switch` / `matter.OnOff`                   | *On/Off Plug-in Unit* (Steckdose/Relais) | `OnOff` ⇄ `on` / `off` / `getState.state` bzw. `onOff` |
| … zusätzlich `zigbee.ColorTemperature`, `zigbee.Color`, `shelly.ColorLight` | *On/Off Light*                  | wie oben |
| … zusätzlich `zigbee.Level` / `matter.LevelControl`                 | *Dimmable Light*                         | `LevelControl.currentLevel` ⇄ `moveToLevel {level, transition: 0}` / `brightness` (1…254) |
| `zigbee.Temperature` / `matter.TemperatureMeasurement`              | *Temperature Sensor*                     | `measuredValue` (0,01 °C) |
| `zigbee.Humidity` / `matter.RelativeHumidityMeasurement`, `matter.WaterContentMeasurement` | *Humidity Sensor* | `measuredValue` (0,01 %) |
| `zigbee.IasZone` / `matter.BooleanState`                            | *Contact Sensor*                         | `BooleanState.stateValue` = `!alarm` (true = geschlossen) |
| `zigbee.Occupancy` / `matter.OccupancySensing`                      | *Occupancy Sensor* (PIR)                 | `occupancy.occupied` |
| `zigbee.Illuminance` / `matter.IlluminanceMeasurement`              | *Light Sensor*                           | `measuredValue` = 10000·log10(lx)+1 |
| `zigbee.Battery` / `matter.PowerSource` (zusätzlich)                | Cluster *Power Source* (Batterie) am selben Endpunkt | `batPercentRemaining` (= 2 · Prozent) |

- Ein Gerät mit mehreren Sensoren (z. B. Temperatur + Feuchte) wird zu mehreren Zubehören
  („<Name> Temperature“, „<Name> Humidity“).
- Ein Schaltgerät ohne Hinweis auf Licht wird *Steckdose*. Mit `"type": "light"` in der Konfiguration
  zeigt Apple Home es als Lampe (z. B. ein Shelly 1, der eine Deckenlampe schaltet).
- **Nicht gebrückt** (mit Grund auf der Statusseite und im Dry-Run):

  | Was | Warum |
  |-----|-------|
  | `victron.*` (Netz, Wechselrichter, Batterie, Energiesystem) | Apple Home hat keine Anzeige für Leistung/Energie. Version 1 brückt sie nicht. |
  | `matter.ElectricalPowerMeasurement`, `…EnergyMeasurement`, `PowerTopology`, `shelly.PowerMeter`, `zigbee.ElectricityMeter` | dito |
  | `powerline.*` | Netzwerkadapter, dafür gibt es keinen Matter-Gerätetyp. |
  | `zigbee.ActionSource`, `matter.Switch` (Taster, Fernbedienungen) | Sie senden nur Ereignisse und haben keinen Zustand. Offener Punkt: Matter *Generic Switch*. |
  | `zigbee.Network`, Broker-Dienste (`Broker*`, `Tags`) | keine Geräte |
  | **Geräte der eigenen Matter-Fabric** (`matter:*`) | **Standardmäßig ausgeschlossen.** Apple Home kann sie direkt per Multi-Admin aufnehmen (Matter-Runtime: `POST /nodes/<node>/commissioning-window` bzw. in der App „Teilen“). Über die Bridge gäbe es sie doppelt. Mit `"includeMatter": true` (oder pro Gerät `"include": true`) werden sie trotzdem gebrückt. |

### Was die Bridge am Pi-Broker heute brücken würde (Dry-Run, 2026-11-26, nur gelesen)

| DDSR-Id | Typ | Name in Apple Home (ohne Konfiguration) |
|---------|-----|------|
| `shelly:shelly1-8CAAB54B4F98` | Steckdose | Kizi |
| `shelly:shelly1-40F5201D4930` | Steckdose | buero |
| `shelly:shellyrgbw2-AFA3AD` | Lampe (an/aus) | ShellyRGBW2Color A3AD |
| `zigbee:0xd44867fffeb45b9b` | Kontaktsensor + Batterie | PARASOLL Door/Window Sensor 5b9b |
| `zigbee:0x60b647fffef8449f` | dimmbare Lampe | TRADFRI bulb E14 WS globe 4 449f |
| `zigbee:0x000b57fffec6c6bf` | dimmbare Lampe | TRADFRI bulb E27 W opal 100 c6bf |
| `zigbee:0x000b57fffe900c0d` | dimmbare Lampe | TRADFRI bulb E14 W op/ch 40 0c0d |
| `zigbee:0x000b57fffe140309` | dimmbare Lampe | TRADFRI bulb E27 opal 1000l 0309 |
| `zigbee:0x60b647fffe262d31` | dimmbare Lampe | TRADFRI bulb E14 WS globe 4 2d31 |

Übersprungen: 6 Powerline, 4 Victron, 24 Matter-Endpunkte (eigene Fabric), 3 Zigbee-Taster,
Zigbee-Netzwerk, 5 Broker-Dienste. Namen sind auf 32 Byte gekürzt (Matter-Grenze) –
bessere Namen über `devices.<id>.name` in der Konfiguration. Aktuell ausgeben: `npm run dry-run` (siehe unten).

## Mapping-Profile (CWM-Stil)

Seit dem zweiten Stand kommt die Zuordnung nicht mehr aus einer festen Tabelle im Code, sondern aus
**Mapping-Profilen**: XMI-Dateien nach dem Metamodell `mapping.matter` (Vorbild `mapping.sensinact` aus
`org.eclipse.daanse.cwm`). Details, Beispiel-XMI und Anleitung: **[docs/mapping.md](docs/mapping.md)**.

- Mitgeliefert in `profiles/`: `zigbee-lights.xmi`, `zigbee-sensors.xmi`, `shelly.xmi` (bilden genau
  die Tabelle oben ab).
- Eigene Profile nach `<BRIDGE_DATA>/profiles/` (oder `BRIDGE_PROFILES`); gleichnamige Dateien ersetzen
  die mitgelieferten. Die Pro-Gerät-Konfiguration (`name`, `type`, `include`, `exclude`) gilt weiterhin
  und hat Vorrang.
- Die Payload-Modelle (Ecore) der Runtimes holt die Bridge beim Broker (`GET /models?nsURI=…`, nur
  für Contracts, die ein Profil nennt) und importiert sie nach CWM. Alternativ: `*.ecore` in
  `<BRIDGE_DATA>/models/` (oder `BRIDGE_MODELS`).
- Der Validator (Regeln M0–M8) prüft jedes Profil beim Start; fehlerhafte DeviceMappings werden nicht
  benutzt, die Befunde stehen im Log und auf der Statusseite.
- **Rückfall:** Ein Gerät ohne passendes gültiges Profil wird mit der festen Tabelle der Version 1
  gebrückt (Log: `mapping: no profile maps …: fixed table (fallback)`). Heute nur `matter:*` mit
  `includeMatter`. `BRIDGE_MAPPING=table` schaltet die Profile ab.
- `npm run export -- <verzeichnis>` schreibt die Profile als CWM-TransformationMaps (Zustand und
  Befehle als inverse Tasks) und die importierten Contract-Modelle als XMI.

## Lokal starten

Voraussetzungen: Node 22 (`--experimental-strip-types`), `~/dev2/EMFTs/emfts` gebaut (`dist/`).

```sh
cd ~/dev2/ddsr-matter-bridge
npm install
# nur lesen: was würde gebrückt? (--state liest zusätzlich getState, nur HTTP GET)
BRIDGE_BROKER=http://192.168.60.106:8887/ddsr/rest npm run dry-run -- --state
# starten
BRIDGE_BROKER=http://192.168.60.106:8887/ddsr/rest BRIDGE_DATA=./data npm start
```

Dann die Statusseite öffnen: <http://localhost:18990/>. Sie zeigt

- den QR-Code und den 11-stelligen Kopplungscode (nur solange die Bridge nicht gekoppelt ist oder ein
  Kopplungsfenster offen ist),
- die gebrückten Geräte mit Zustand und Erreichbarkeit,
- die übersprungenen Geräte mit Grund,
- den Knopf **„Open commissioning window (15 min)“** für einen zweiten Controller (Multi-Admin,
  z. B. Home Assistant oder ein zweites Apple-Home-Zuhause). Es gilt derselbe Kopplungscode.

Achtung: Läuft die Bridge, kann Apple Home die gebrückten Geräte **wirklich schalten**. Wer nur
schauen will, nimmt `npm run dry-run`.

### Umgebungsvariablen

Kein Name beginnt mit `MATTER_`: matter.js liest jede `MATTER_*`-Variable in seine Konfiguration.

| Variable | Bedeutung | Standard |
|----------|-----------|----------|
| `BRIDGE_BROKER` | REST-Wurzel des DDSR-Brokers (Pflicht) | – |
| `BRIDGE_DATA` | Datenverzeichnis: Matter-Speicher (Fabric), `bridge.json` (Kopplungscode, Seriennummer), `config.json` | `./data` |
| `BRIDGE_CONFIG` | Konfigurationsdatei | `<BRIDGE_DATA>/config.json` |
| `BRIDGE_MATTER_PORT` | UDP-Port für Matter (5540 nutzt der Matter-Controller auf dem Pi) | `5541` |
| `BRIDGE_HTTP_PORT` | Port der Statusseite | `18990` |
| `BRIDGE_NET_IF` | Netzwerkschnittstelle für mDNS, z. B. `eth0.60` | alle |
| `BRIDGE_NAME` | Name der Bridge in Apple Home | `DDSR Bridge` |
| `BRIDGE_EVENTS` | Registry-Events des Brokers (SSE `/events/`) hören | `true` |
| `BRIDGE_CATALOG_MS` | Katalog zusätzlich periodisch lesen (ms) | `60000` |
| `BRIDGE_PROFILES` | eigene Mapping-Profile (`*.xmi`) | `<BRIDGE_DATA>/profiles` |
| `BRIDGE_MODELS` | Payload-Modelle (`*.ecore`), vor dem Broker gefragt | `<BRIDGE_DATA>/models` |
| `BRIDGE_MAPPING` | `profiles` oder `table` (nur feste Tabelle) | `profiles` |
| `BRIDGE_LOG_LEVEL` | matter.js-Loglevel | `notice` |

Das Datenverzeichnis **nicht löschen**: Darin liegt die Fabric. Ohne sie muss Apple Home die Bridge
neu koppeln (vorher in der Home-App entfernen).

## Konfiguration (`config.json`)

Alle Schlüssel sind optional (Beispiel: `config/config.example.json`).

```json
{
  "includeMatter": false,
  "include": ["zigbee:*", "tag:flur"],
  "exclude": ["shelly:shellyrgbw2-*", "tag:outdoor"],
  "devices": {
    "zigbee:0x60b647fffef8449f": { "name": "Lampe Flur" },
    "shelly:shelly1-40F5201D4930": { "name": "Büro", "type": "light" },
    "zigbee:0xd44867fffeb45b9b": { "exclude": true },
    "matter:3/1": { "include": true }
  },
  "pollMs": 5000
}
```

- `include`: wenn gesetzt, nur Geräte, die einen Eintrag treffen. `exclude`: diese nie.
  Ein Eintrag ist ein Id-Muster (`*` = beliebiger Text) oder `tag:<pfad>` (Tag gleich `<pfad>` oder darunter).
  Es zählen die Tags, die die Implementierung beim Registrieren angibt.
- `devices.<id>`: `name` (max. 32 Byte), `type` (`plug` | `light` | `dimmable`), `exclude`, `include`
  (`include` gewinnt gegen alle Regeln, auch gegen `includeMatter`).
- `pollMs`: Leseintervall für Geräte ohne `stateChanges` (Zigbee- und Shelly-Runtime). Geräte der
  Matter-Runtime melden Änderungen per `stateChanges` (SSE) sofort.
- Die Konfiguration wird beim Start gelesen (Änderung → Neustart).

Stabile Identität: Endpunkt-Id und `uniqueId` werden aus der DDSR-Implementierungs-Id gebildet. Nach
einem Neustart behalten die Geräte ihre Endpunktnummer, Apple Home behält Räume und Automationen.

## Verhalten

- **Apple Home → DDSR**: Ein Befehl (`On`, `Off`, `Toggle`, `MoveToLevel(WithOnOff)`) wird zuerst als
  DDSR-Aufruf an die Runtime geschickt (z. B. `POST …/devices/<ieee>/on`). Erst wenn der Aufruf
  gelingt, ändert die Bridge das Matter-Attribut. Schlägt er fehl, bekommt Apple Home `FAILURE`
  („Keine Antwort“), das Attribut bleibt. Danach liest die Bridge den Zustand neu.
- **DDSR → Apple Home**: Zustandsänderungen gehen in die Attribute (Polling oder `stateChanges`).
- **Gerät weg** (Registry-Event `UNREGISTERING`/`RETIRED` oder nicht mehr im Katalog, oder die Runtime
  antwortet nicht / meldet `online: false`): `BridgedDeviceBasicInformation.reachable = false`. Der
  Endpunkt bleibt bestehen. Kommt das Gerät zurück, wird es wieder erreichbar.
- **Neues Gerät** (Event `REGISTERED` oder neuer Katalog): Die Bridge fügt den Endpunkt zur Laufzeit
  hinzu; Apple Home zeigt es ohne neue Kopplung.

## In Apple Home koppeln

1. Bridge starten, Statusseite öffnen (QR-Code wird angezeigt).
2. iPhone: **Home-App → „+“ → „Gerät hinzufügen“**.
3. QR-Code von der Statusseite scannen – oder **„Weitere Optionen …“ → „Code eingeben“** und den
   11-stelligen Code eingeben.
4. Hinweis „Nicht zertifiziertes Gerät“ mit **„Trotzdem hinzufügen“** bestätigen (die Bridge nutzt die
   Test-Hersteller-Id `0xFFF1` von matter.js).
5. Räume zuordnen. Die Geräte erscheinen als einzelne Zubehöre unter der Bridge.

Für einen zweiten Controller: auf der Statusseite „Open commissioning window“ drücken, dann mit dem
dort angezeigten Code koppeln (oder in der Home-App bei der Bridge „Kopplungsmodus einschalten“).

## Netzwerk

- iPhone und **Home Hub** (HomePod / Apple TV) müssen die Bridge per **mDNS** (UDP 5353, Multicast)
  finden und per **IPv6** (Link-Local reicht) erreichen. Darum: Bridge-Host und iPhone/Home Hub im
  **selben Netzsegment** (gleiches VLAN/WLAN, kein mDNS über Router hinweg; Multicast-/IPv6-Filter im
  WLAN aus). Auf dem Pi liegt das Gerätenetz auf `eth0.60` → `BRIDGE_NET_IF=eth0.60`; das
  iPhone bzw. der Home Hub muss dann in diesem Segment sein oder ein mDNS-Reflektor muss helfen.
- Ports: UDP 5541 (Matter), UDP 5353 (mDNS), TCP 18990 (Statusseite, nur LAN).
- Ein **Home Hub wird empfohlen**: Er hält die Verbindung zur Bridge, führt Automationen aus und
  erlaubt Fernzugriff. Ohne Hub steuert nur das iPhone im selben Netz.
- Läuft die Bridge auf dem Laptop, sind die Geräte nur erreichbar, solange der Laptop läuft. Für den
  Dauerbetrieb: Pi.

## Auf den Pi bringen (später)

```sh
deploy/deploy.sh pi@192.168.60.106   # Kontext kopieren, Image auf dem Pi bauen (armv7)
deploy/run.sh pi@192.168.60.106      # Container starten: --network host, Daten in /opt/ddsr-matter-bridge-data
```

`run.sh` setzt `BRIDGE_BROKER=http://127.0.0.1:8887/ddsr/rest`, `BRIDGE_NET_IF=eth0.60`, Port 5541 und
Statusseite 18990. Die Konfiguration kommt nach `/opt/ddsr-matter-bridge-data/config.json`.
Wurde die Bridge vorher auf dem Laptop gekoppelt: entweder das Datenverzeichnis mitnehmen (dann
nicht beide gleichzeitig laufen lassen!) oder in Apple Home entfernen und neu koppeln.

## Tests

```sh
npm test
```

- `test/mapping.test.ts`: Katalog lesen, Zuordnung (feste Tabelle), Regeln, Wertumrechnung, Registry-Events.
- `test/cwm.test.ts`: Ecore→CWM-Import, resource.matter aus matter.js, Validator (gültige und kaputte
  Profile), Export nach CWM, Zustand und Befehle über das Mapping, Plan mit Profilen = Plan mit Tabelle,
  Rückfall ohne Payload-Modelle. Payload-Modelle der Tests: eigene Fixtures in `test/fixtures/models/`.
- `test/bridge.test.ts`: ganze Bridge gegen ein **Fake-DDSR** (Broker + Runtimes im Speicher,
  `test/fake-ddsr.ts`) und ein **matter.js-Controller im Test**, der die Bridge lokal koppelt
  (wie Apple Home) und Befehle schickt: Befehl → DDSR-Aufruf, DDSR-Änderung → Attribut (Polling und
  SSE), Fehler → `FAILURE`, Gerät weg → `reachable = false`, neues Gerät zur Laufzeit, Multi-Admin-Fenster.
  Ports im Test: 5641/5642 (UDP), 18991 (HTTP). Kein echtes Gerät wird geschaltet.

## Offene Punkte

- **Taster/Fernbedienungen** (`zigbee.ActionSource`, `matter.Switch`): als Matter *Generic Switch*
  (Ereignisse `InitialPress`, `ShortRelease`, …) brücken.
- **Farbtemperatur / Farbe** (`zigbee.ColorTemperature`, `shelly.ColorLight`): Version 1 nur an/aus
  bzw. Helligkeit. Shelly RGBW2: Helligkeit über `gain` möglich.
- **LevelControl `move`/`step`/`stop`** laufen nur lokal in matter.js (Apple Home nutzt `MoveToLevel`).
- **Victron/Energie**: Apple Home zeigt das nicht; ggf. als *Electrical Sensor* für andere Controller.
- **Tags**: es zählen die Tags, die die Implementierung angibt, nicht die vom Tag-Dienst des Brokers
  vergebenen (`/tags/of`).
- **Registry-Events**: Format gegen den Fake getestet (ServiceEvent-XMI, `type` + `implementationId`);
  mit einem echten `UNREGISTERING` des Pi-Brokers noch nicht beobachtet. Rückfall: Katalog alle 60 s.
- **Entfernen**: verschwundene Geräte bleiben als „nicht erreichbar“ stehen; endgültig entfernen
  (Endpunkt löschen) gibt es noch nicht – in Apple Home von Hand löschen.
- **Shelly-Dubletten**: Der Pi-Broker hat jede Shelly-Implementierung zweimal (zwei Provider, gleiche Id);
  die Bridge führt sie zusammen.
- Zertifizierung/Hersteller-Id: Test-Vendor `0xFFF1` (Warnung in Apple Home).
- Auf dem Pi noch nicht gelaufen; mDNS-Erreichbarkeit vom iPhone ins VLAN 60 prüfen.
- **Mapping-Profile:** Profile für `matter.*`-Contracts fehlen absichtlich (bräuchten emf.matter-Klassen);
  `FunctionConversion` kennt nur eingebaute Funktionen; `TypeMappingConversion` wendet nur einfache
  Typumwandlungen an; die Profile werden nur beim Start/bei neuen Payload-Modellen geladen (Änderung →
  Neustart). Der Zigbee-/Shelly-Umschlag `{model, capabilities, operations, state}` ist eine Regel der
  Bridge, nicht im Modell beschrieben.
