# Bambu-MCP selbst hosten (Docker + Cloudflare)

Damit steuert Claude den Bambu Lab P2S als Connector, auch in der Handy-App: Status, Kamera, slicen, drucken, pausieren, abbrechen.

```
Claude → Cloudflare Access (Login) → cloudflared → Gateway → bambu-printer-mcp → Drucker
```

- Es wird **kein Port** am Router oder Host geöffnet. `cloudflared` baut die Verbindung nach außen auf.
- Das Gateway prüft bei jeder Anfrage das von Cloudflare signierte Token. Ohne diese Konfiguration startet es nicht.
- Freigegeben ist nur eine feste Auswahl an Tools und Parametern. Druckeradresse und Zugangscode kann ein Aufrufer nie angeben.

## Voraussetzungen

- Ein Rechner mit x86-64, Docker und Compose im selben Netz wie der Drucker. Bambu Studio gibt es für Linux nicht als ARM-Version, ein Raspberry Pi scheidet deshalb aus.
- Etwa 3 GB Platz für das Image, zum Slicen mindestens 4 GB RAM.
- Eine Domain, die bei Cloudflare liegt.
- Am Drucker: LAN-Zugangscode, Seriennummer und feste IP-Adresse, LAN-Only- und Entwicklermodus wie bisher.

## Einrichtung

Reihenfolge einhalten: Die Adresse wird erst veröffentlicht, wenn der Login davor steht.
Die Menünamen stammen aus der Cloudflare-Dokumentation und können sich ändern.

### 1. Tunnel anlegen

Im Cloudflare-Dashboard **Networking → Tunnels → Create a tunnel**. Aus dem angezeigten Installationsbefehl nur das Token kopieren (`TUNNEL_TOKEN`), nichts installieren. Noch **keine** Route anlegen.

### 2. Login mit Cloudflare Access

1. **Zero Trust → Access controls → Applications → Create new application → Self-hosted and private**.
2. Öffentlichen Hostnamen eintragen, z. B. `drucker.example.com`.
3. Eine Policy mit **Allow** anlegen, die nur die eigene E-Mail-Adresse zulässt.
4. Speichern, dann die Anwendung bearbeiten und unter **Advanced settings** **Managed OAuth** einschalten. Bei den erlaubten Redirect-URIs eintragen:
   `https://claude.ai/api/mcp/auth_callback`
5. Unter **Additional settings** das **Application Audience (AUD) Tag** kopieren (`CF_ACCESS_AUD`).

`CF_ACCESS_TEAM_DOMAIN` ist die eigene Team-Adresse `<team>.cloudflareaccess.com`.

### 3. Starten

```bash
git clone -b p2s-anpassungen https://github.com/joberthel/bambu-printer-mcp.git
cd bambu-printer-mcp/docker
cp .env.example .env && chmod 600 .env   # ausfüllen
docker compose up -d --build
docker compose logs -f
```

Das Gateway meldet `listening on 0.0.0.0:3000`, `cloudflared` meldet registrierte Verbindungen.

### 4. Adresse veröffentlichen

Im Tunnel unter **Routes → Add route → Published application** denselben Hostnamen eintragen, als Service-URL `http://gateway:3000`.

Prüfen, dass der Login greift. Hier darf **nicht** `200` stehen:

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://drucker.example.com/mcp
```

### 5. In Claude hinzufügen

Auf claude.ai im Browser unter den Connectors einen eigenen Connector mit `https://drucker.example.com/mcp` anlegen, OAuth mit automatischer Registrierung wählen und anmelden. Danach steht er auch in der Handy-App bereit.

## Benutzung

Modelle kommen auf vier Wegen auf den Server:

- **Selbst ablegen:** STL- und 3MF-Dateien in `docker/models/` (oder `MODELS_PATH`).
- **Aus dem Internet:** `search_models`, `get_model` und `download_model`, siehe unten.
- **Von Claude konstruiert:** `create_model` baut aus OpenSCAD-Code eine STL.
- **Von Claude hochgeladen:** `upload_model` für kleine Dateien, weil der Inhalt durch den Chat läuft.

Zum Beispiel:

> Slice den Halter in schwarzem PETG mit 4 Wänden und 25 % Gyroid und zeig mir die Vorschau.

| Tool | Zweck |
|---|---|
| `search_models`, `get_model`, `download_model` | Modelle im Internet suchen, ansehen, laden |
| `create_model`, `upload_model` | Modelle erzeugen oder hochladen, landen in `uploads/` |
| `list_models` | Dateien in `models/`, `uploads/` und fertige Slices in `sliced/` |
| `list_slice_settings` | Bambu-Studio-Einstellungen und Prozessprofile suchen |
| `slice_model` | Slicen mit beliebigen Prozess- und Filament-Einstellungen, Drehung, Skalierung. Liefert Zeit, Gewicht, G-Code-Vorschau und Stützprüfung |
| `inspect_print_file`, `print_3mf` | Prüfen und drucken |
| `get_printer_status`, `get_printer_filaments`, `camera_snapshot`, `list_printer_files` | Überwachen |
| `pause_print`, `resume_print`, `cancel_print`, `skip_objects`, `set_light` | Steuern |

Mit `ALLOW_PRINT=false` entfallen Modellsuche, Hochladen, Slicen und Drucken.

### Modellsuche

| Seite | Suchen und ansehen | Herunterladen |
|---|---|---|
| MakerWorld | immer | mit `MAKERWORLD_TOKEN` |
| Thingiverse | mit `THINGIVERSE_TOKEN` | mit `MODEL_BROWSER=1` |
| Printables | immer | mit `MODEL_BROWSER=1` (meist gesperrt), sonst selbst im Browser |

`MAKERWORLD_TOKEN` ist der Wert des Cookies `token` von `makerworld.com`: im Browser anmelden, Entwicklertools öffnen, unter Application bzw. Speicher → Cookies kopieren. Es ist so viel wert wie ein Passwort und läuft nach einigen Monaten ab. Es bleibt im Gateway, Claude und der Slicer sehen es nicht. MakerWorld bietet dafür keine offizielle Schnittstelle, sie kann sich also jederzeit ändern.

`THINGIVERSE_TOKEN` ist ein App-Token von <https://www.thingiverse.com/apps/create> (eine App anlegen, den „App Token" kopieren) und reicht für Suche und Detailansicht.

`MODEL_BROWSER=1` schaltet das mitgelieferte Chromium (Patchright) ein. Damit lädt `download_model` Dateien, die hinter einer „Bist du ein Mensch?"-Prüfung liegen — so, wie man sie selbst mit einem Klick herunterladen würde. Es ist für den eigenen, von mir angestoßenen Gebrauch gedacht, nicht zum Abgrasen ganzer Seiten. Thingiverse lädt damit zuverlässig (Gast-Download, bei Bedarf einmalig im Profil anmelden), Printables meist nicht — dort bleibt es beim Download im eigenen Browser. Das Chromium vergrößert das Image um einige hundert MB; ohne `MODEL_BROWSER` bleibt es ungenutzt. Das Browserprofil (eine etwaige Anmeldung) liegt im `state`-Volume und übersteht Neustarts.

## Gut zu wissen

- **Interner Speicher:** Mit `BAMBU_P2S_STORAGE=internal` druckt der P2S ohne USB-Stick. Alte Aufträge löscht das Gateway dort nicht.
- **Fortsetzen** geht nur bei Drucken, die über dieses Gateway gestartet wurden.
- **Bestätigungen:** `clear_hms_errors` ist nicht freigegeben. Fehlermeldungen am Drucker selbst quittieren.
- **Slicen** ist auf den P2S mit 0,4-mm-Düse und die Textured-PEI-Platte ausgelegt. Einstellungen, die G-Code einschleusen oder Programme starten (`*_gcode`, `post_process`), sind gesperrt.
- **Aktualisieren:** `git pull && docker compose up -d --build`. Neue Tools sieht Claude erst in einem neuen Chat, notfalls den Connector trennen und neu verbinden.
- **Zugang sperren:** Policy in Cloudflare entfernen oder `docker compose down`.
