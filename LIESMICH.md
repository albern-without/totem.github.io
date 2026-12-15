# Totem Board

Starten (im Terminal):

    cd ~/Desktop/Claudius/totem-board
    python3 server.py

Dann im Browser öffnen: http://localhost:4321

## Ordner

    dateien/bilder/       alle Bilder (png, jpg, gif, webp, …)
    dateien/pdf/          PDFs – auf dem Board mit Cover-Bild (erste Seite)
    dateien/txt/          jede Textbox als .txt-Datei (Name = erste Wörter)
    dateien/<typ>/        jedes weitere Format bekommt automatisch einen Ordner
                          mit seiner Endung: docx/, mp4/, zip/, …
    dateien/_papierkorb/  vom Board gelöschte Dateien
    board.json            das Board selbst (Positionen, Texte)

- Datei aufs Board ziehen oder mit Cmd+V einfügen → landet im passenden Ordner
  und auf dem Board.
- Text einfügen → weiße Textbox im DIN-Format (16 px). Was nicht reinpasst,
  zeigt sie beim Anklicken.
- Textbox auf dem Board ändern → .txt wird überschrieben; .txt im Ordner ändern
  → Textbox ändert sich. Eine .txt in `dateien/txt` legen → neue Textbox.
- Neues Material wird zufällig verteilt, Überlappung höchstens 40 %.
- Datei in einen Ordner unter `dateien/` legen → erscheint nach 1–2 Sekunden auf
  dem Board. Dort löschen → verschwindet vom Board.
- Auf dem Board löschen → wandert in `_papierkorb`, Cmd+Z holt es zurück.
- Doppelklick auf eine Datei öffnet sie, auf eine Textbox: bearbeiten.

## Ansehen, Schreiben, Sortieren

- Klick auf ein Bild → großes Ansichtsfenster mit schwarzem Rand. Darunter
  Hashtags tippen (`#blume #rot`). Sie werden in die Bilddatei geschrieben:
  XMP-Schlagwörter (JPEG/PNG) und macOS-Finder-Tags.
- Klick auf eine Textbox → groß im DIN-Format, dort direkt bearbeiten. Klick daneben
  → zurück und speichern. Text markieren + Cmd+B → Überschrift (in der .txt: `# Titel`).
- Auf dem Board lostippen → leere DIN-Seite; Klick daneben → neue Textbox (.txt).
- `+` oben rechts → Liste aller Hashtags (`−` schließt sie) (aus Bildern und #wörtern in Texten).
  Hashtag anklicken → Material mit dem Hashtag in die Mitte, der Rest an den Rand.
  Nochmal anklicken → alles zurück. „★ Favoriten“ in derselben Liste sortiert nach Favoriten.

- Bilder erscheinen auf dem Board als Schwarz/Weiß-Halbton (Schwellenwert-Bitmap)
  und überlagern sich (multipliziert). Maus darüber oder Klick → Originalbild.
  Der Kreis-Knopf oben rechts schaltet die Überlagerung an/aus.

## Bedienung

- Leere Fläche ziehen oder Mausrad: verschieben · Cmd + Mausrad / Pinch: zoomen
- Umschalt + 1: alles zeigen · Entf: Auswahl löschen · Cmd+Z: rückgängig
- ?: alle Tastenkürzel

## PDFs

- Klick auf ein PDF → Ansicht zum Scrollen. Darunter: Hashtags tippen (werden als
  Finder-Tags an die Datei geschrieben und erscheinen in der +-Liste) und „herunterladen“.
- Unter jeder Textseite ebenfalls ein Hashtag-Feld (Finder-Tags an der .txt-Datei).
- Das Board läuft nur auf diesem Mac. Für andere Geräte im Netz: `HOST=0.0.0.0 python3 server.py`.
- Die PDF-Anzeige (pdf.js) wird beim Öffnen aus dem Internet geladen.

## Online über GitHub Pages

Die Seite läuft auch ohne Python-Server auf `https://<name>.github.io/<repo>/`.
Dort übernimmt `public/github.js` die Arbeit des Servers und speichert direkt ins Repository
(gleiche Ordner: `dateien/bilder`, `dateien/pdf`, `dateien/txt`, `dateien/<endung>`, Papierkorb, `board.json`).

Einrichten (einmalig):
1. Repository auf GitHub → Settings → Pages → „Deploy from a branch“, Branch `main`, Ordner `/ (root)`.
2. Token anlegen: GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens →
   „Only select repositories“ = dieses Repo, Permissions → Contents: **Read and write**.
3. Seite öffnen, etwas einfügen → die Seite fragt einmal nach dem Token (bleibt nur in diesem Browser).

- Ohne Token: nur ansehen. Mit Token: Einfügen, Texte, Hashtags, Löschen → je ein Commit.
- Hashtags: bei JPEG/PNG in der Bilddatei (XMP), bei PDFs/Texten in `board.json`.
- PDF-Cover werden beim Hochladen im Browser erzeugt.
- Bilder per Link aus dem Netz klappen nur, wenn die Website das erlaubt – sonst Bild speichern und hineinziehen.
- Lokal weiterarbeiten: vorher `git pull`, danach `git add -A && git commit -m … && git push`.
