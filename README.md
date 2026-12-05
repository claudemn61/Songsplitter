# Songsplitter

PWA, die eine lange MP3-Datei (Album, Mitschnitt, Plattenaufnahme) **verlustfrei** in Einzelstücke teilt
und mit Tags versieht. Läuft komplett im Browser – auch in Safari auf dem iPhone, auch offline.
Die Dateien verlassen das Gerät nicht.

Gedacht für Aufnahmen, die du rechtmässig besitzt (gekaufte Alben, selbst gerippte CDs, eigene Aufnahmen).

## Funktionen

- **Verlustfreies Schneiden** an MP3-Frame-Grenzen, ohne Neukodierung (Genauigkeit ~26 ms).
- **Schnittpunkte** wahlweise über
  - automatische **Stille-Erkennung** (Schwelle, Mindestpause, Mindestlänge einstellbar),
  - **Zeitmarken** als Text, z. B. eine kopierte Trackliste (`3:45 Titel`, `[1:02:03] Künstler - Titel`, `1. Titel (12:30)`),
  - **Cue-Datei** (inkl. Album, Künstler, Genre, Jahr),
  - Tippen in die **Wellenform** (rastet auf die leiseste Stelle in der Nähe ein). Die Wellenform ist **zoombar**:
    zwei Finger spreizen/zusammenziehen, mit einem Finger wischen; am Mac Trackpad-Pinch und seitliches Wischen;
    dazu Knöpfe −/+/Ganz und eine Zeitachse.
- **Metadaten & Cover automatisch** aus [MusicBrainz](https://musicbrainz.org) und dem Cover Art Archive:
  Nach dem Laden wird automatisch gesucht (Begriffe aus den Tags oder dem Dateinamen «Künstler - Album.mp3»);
  eine eindeutig passende Ausgabe wird direkt übernommen, sonst passende Ausgabe antippen → Albumkünstler, Album, Jahr, Genre, alle Titel (inkl. Gastkünstler)
  und Cover werden eingesetzt. Stimmt die Anzahl der Stücke nicht, werden die Schnitte aus den Tracklängen
  berechnet und auf die nächste Pause eingerastet. Übertragen werden nur die Suchbegriffe, nie die Audiodatei.
- **Offizielle Tracklängen** aus MusicBrainz, ersatzweise aus Wikipedia (englisch, dann deutsch; Vorlage
  «Track listing» oder nummerierte Titelliste). Sie haben Vorrang vor erkannten Pausen: Stimmen die Pausen mit
  den Längen überein, bleiben sie; sonst wird nach den Längen geschnitten und auf die nächste Pause eingerastet.
  Von Hand gesetzte Schnitte werden nicht überschrieben.
- **Einzeltitel taggen** (zweiter Modus): mehrere fertige MP3s auswählen; Album-Angaben werden aus den
  vorhandenen Tags übernommen, dann automatisch in MusicBrainz/Wikipedia gesucht. Die Titel werden den Dateien
  **zuerst über den Titel** (Dateiname/Tag, tolerant bei Schreibweisen) und **dann über die Länge** (±3 s) zugeordnet;
  Dateien ohne Treffer behalten ihren Titel. Die Suchfelder füllen sich selbst aus den Stücken (Albumkünstler, häufigster
  Künstler, gemeinsamer Dateinamen-Anfang «Künstler - …»); fehlt der Albumname, wird das Album **über die Titel**
  gesucht (Veröffentlichung mit den meisten gefundenen Titeln zuerst) – das klappt auch bei falscher Reihenfolge oder wenn nur ein Teil
  des Albums vorliegt (Tracknummern dann wie auf dem Album, z. B. 7/12). Der Ton bleibt unverändert, nur die
  Tags werden ersetzt. Reihenfolge lässt sich mit ↑/↓ anpassen.
- **Vorhören** jedes Stücks genau so, wie es geschnitten wird.
- **Tags (ID3v2.3)**: Titel, Künstler, Albumkünstler, Album, Genre, Jahr, Kommentar, Tracknummer (n/gesamt), Cover.
  Vorhandene Tags und Cover der Quelldatei werden übernommen. Bei VBR-Dateien bekommt jedes Stück einen
  eigenen Xing-Header, damit die Dauer korrekt angezeigt wird.
- **Ausgabe als Ordner**:
  - iPhone/iPad: «Teilen» → «In Dateien sichern» → Ordner wählen, oder
  - ZIP mit Ordner `Albumkünstler - Album/01 - Titel.mp3 …` (in der Dateien-App per Tippen entpacken),
  - Desktop-Chrome/Edge: direkt «In Ordner speichern».
  - Mac-Safari: ZIP laden – Safari entpackt sie automatisch in «Downloads». (Das Teilen-Menü wird auf dem
    Desktop nicht angeboten: «Kopieren» verdoppelt dort bei mehreren Dateien die letzte.)

Keine externen Bibliotheken: MP3-Parser, ID3-Writer und ZIP-Writer sind in `js/` selbst implementiert.

## Hosting (z. B. GitHub Pages)

Es ist eine rein statische Seite ohne Build-Schritt. Bei GitHub Pages «Deploy from a branch» mit dem
Repo-Wurzelverzeichnis wählen. Danach auf dem iPhone in Safari öffnen → Teilen → «Zum Home-Bildschirm».

Lokal testen: `python3 -m http.server` im Repo und `http://localhost:8000` öffnen
(Service Worker und Module brauchen http, nicht `file://`).

Nach Änderungen `VERSION` in `sw.js` erhöhen, damit installierte Apps den neuen Stand laden.

## Grenzen

- Nur MP3 (MPEG-1/2/2.5, Layer I–III). Andere Formate vorher z. B. mit einem Konverter umwandeln.
- Die ganze Datei wird in den Speicher geladen. Auf dem iPhone sind einige hundert MB in der Regel kein Problem;
  bei sehr grossen Dateien kann Safari abbrechen.
- Wegen des MP3-Bit-Reservoirs kann der allererste Frame eines Stücks (~26 ms) leicht unsauber dekodiert werden.
  An Pausen geschnitten ist das unhörbar.
- In die Apple-Musik-App gelangen MP3s auf dem iPhone nicht direkt aus der Dateien-App, sondern über die
  Synchronisation mit Mac/PC (Finder bzw. Apple-Geräte-App) oder über einen anderen Player, der die Dateien-App liest.

## Aufbau

| Datei | Inhalt |
|---|---|
| `index.html`, `style.css` | Oberfläche |
| `js/app.js` | App-Logik |
| `js/mp3.js` | Frame-Analyse, Schneiden, Xing-Header |
| `js/id3.js` | ID3v2 lesen/schreiben |
| `js/levels.js` | Pegelverlauf (häppchenweise dekodiert) und Stille-Erkennung |
| `js/tracklist.js` | Zeitmarken- und Cue-Parser |
| `js/zip.js` | ZIP-Writer |
| `js/musicbrainz.js` | Suche in MusicBrainz, Cover aus dem Cover Art Archive |
| `js/wikipedia.js` | Tracklisten mit Längen aus Wikipedia |
| `sw.js`, `manifest.webmanifest` | PWA / Offline |
