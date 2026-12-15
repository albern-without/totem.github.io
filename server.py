#!/usr/bin/env python3
"""Totem Board – lokaler Server.

Startet das Board unter http://localhost:4321 und hält es mit dem Ordner
`dateien/` synchron:

  dateien/
    bilder/        <- alle Bilder (png, jpg, gif, webp, …)
    pdf/           <- PDFs (auf dem Board mit Cover-Bild)
    txt/           <- eingefügte Texte als .txt (Board und Datei bleiben gleich)
    <typ>/         <- jedes weitere Format bekommt automatisch einen Ordner
                      mit seiner Dateiendung: docx/, mp4/, zip/, …
    _papierkorb/   <- vom Board gelöschte Dateien (Rückgängig holt sie zurück)
    .vorschau/     <- erzeugte PDF-Cover (Zwischenspeicher)
  board.json       <- Positionen und Texte des Boards
Nur Python-Standardbibliothek, keine Installation nötig.
"""
import json
import html
import mimetypes
import plistlib
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.parse
import urllib.request
import zlib
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
PUBLIC = ROOT / "public"
DATEIEN = ROOT / "dateien"
TRASH = DATEIEN / "_papierkorb"
THUMBS = DATEIEN / ".vorschau"
BOARD = ROOT / "board.json"
PORT = int(os.environ.get("PORT", "4321"))
HOST = os.environ.get("HOST", "127.0.0.1")   # nur dieser Mac; HOST=0.0.0.0 öffnet das Board fürs Netzwerk
MAX_BYTES = 500 * 1024 * 1024

# Feste Sammelordner. Alles andere landet in einem Ordner mit der Dateiendung.
KATEGORIEN = {
    "bilder": {".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".avif", ".bmp"},
}
INTERN = {"_papierkorb", ".vorschau"}
MIME_EXT = {
    "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp",
    "image/svg+xml": ".svg", "image/avif": ".avif", "image/bmp": ".bmp", "application/pdf": ".pdf",
}

for k in KATEGORIEN:
    (DATEIEN / k).mkdir(parents=True, exist_ok=True)
TRASH.mkdir(parents=True, exist_ok=True)
THUMBS.mkdir(parents=True, exist_ok=True)
(DATEIEN / "pdf").mkdir(exist_ok=True)
(DATEIEN / "txt").mkdir(exist_ok=True)


def version():
    """Ändert sich mit jeder neuen Board-Version – veraltete Tabs laden dann neu, statt alten Stand zu speichern."""
    return str(int((PUBLIC / "index.html").stat().st_mtime))


def kategorie_fuer(ext):
    """Ordnername für eine Dateiendung: bilder/ oder die Endung selbst (pdf/, docx/, …)."""
    ext = ext.lower()
    for k, exts in KATEGORIEN.items():
        if ext in exts:
            return k
    typ = re.sub(r"[^a-z0-9]+", "", ext.lstrip("."))[:12]
    return typ or "sonstige"


def sauberer_name(name, ext):
    stem = Path(name or "").stem
    stem = re.sub(r"[^\w\-. ]+", "", stem, flags=re.UNICODE).strip(" .-") or time.strftime("datei-%Y%m%d-%H%M%S")
    return stem[:80] + ext.lower()


def freier_pfad(ordner, dateiname):
    p = ordner / dateiname
    i = 2
    while p.exists():
        p = ordner / f"{Path(dateiname).stem}-{i}{Path(dateiname).suffix}"
        i += 1
    return p


def sicherer_pfad(rel):
    """dateien/<kategorie>/<datei> – nichts außerhalb von dateien/ zulassen."""
    p = (DATEIEN / rel).resolve()
    if DATEIEN.resolve() not in p.parents:
        raise ValueError("ungültiger Pfad")
    return p


def speichern(daten, name, mime):
    ext = Path(name or "").suffix.lower()
    if not re.fullmatch(r"\.[a-z0-9]{1,12}", ext):
        ext = MIME_EXT.get((mime or "").split(";")[0].strip().lower()) or mimetypes.guess_extension((mime or "").split(";")[0].strip()) or ""
    k = kategorie_fuer(ext)
    (DATEIEN / k).mkdir(parents=True, exist_ok=True)
    ziel = freier_pfad(DATEIEN / k, sauberer_name(name, ext))
    ziel.write_bytes(daten)
    return f"{k}/{ziel.name}"


def art(name):
    ext = Path(name).suffix.lower()
    if ext in KATEGORIEN["bilder"]:
        return "bild"
    if ext == ".pdf":
        return "pdf"
    if ext == ".txt":
        return "text"
    return "datei"


def dateiliste():
    out = []
    for ordner in sorted(DATEIEN.iterdir()):
        if not ordner.is_dir() or ordner.name in INTERN or ordner.name.startswith("."):
            continue
        for f in sorted(ordner.iterdir()):
            if f.is_file() and not f.name.startswith("."):
                e = {"path": f"{ordner.name}/{f.name}", "art": art(f.name), "mtime": f.stat().st_mtime}
                if e["art"] == "text" and f.stat().st_size < 1_000_000:
                    e["text"] = f.read_text("utf-8", errors="replace")
                out.append(e)
    return out


def pdf_cover(rel):
    """Erste PDF-Seite als PNG (macOS sips), zwischengespeichert in .vorschau/."""
    src = sicherer_pfad(rel)
    if not src.is_file():
        return None
    ziel = THUMBS / (rel.replace("/", "__") + ".png")
    if not ziel.exists() or ziel.stat().st_mtime < src.stat().st_mtime:
        r = subprocess.run(["sips", "-s", "format", "png", "-Z", "1200", str(src), "--out", str(ziel)],
                           capture_output=True, timeout=60)
        if r.returncode != 0 or not ziel.exists():
            return None
    return ziel


# ---------- Hashtags in Datei-Metadaten ----------
# JPEG/PNG: XMP dc:subject (lesen Lightroom, Bridge, Fotos, Spotlight)
# alle Dateien zusätzlich: macOS-Finder-Tags (im Finder sichtbar und suchbar)
XMP_NS = b"http://ns.adobe.com/xap/1.0/\x00"
DC = "http://purl.org/dc/elements/1.1/"
FINDER = "com.apple.metadata:_kMDItemUserTags"


def _subject(tags):
    if not tags:
        return ""
    return "<dc:subject><rdf:Bag>" + "".join(f"<rdf:li>{html.escape(t)}</rdf:li>" for t in tags) + "</rdf:Bag></dc:subject>"


def xmp_neu(tags):
    return ('<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/">'
            '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
            f'<rdf:Description rdf:about="" xmlns:dc="{DC}">{_subject(tags)}</rdf:Description>'
            '</rdf:RDF></x:xmpmeta><?xpacket end="w"?>')


def xmp_mischen(alt, tags):
    """Vorhandenes XMP behalten, nur dc:subject ersetzen."""
    if not alt:
        return xmp_neu(tags)
    s = re.sub(r"<dc:subject\b.*?</dc:subject>|<dc:subject\s*/>", "", alt, flags=re.S)
    m = re.search(r"<rdf:Description\b[^>]*?(/?)>", s)
    if not m:
        return xmp_neu(tags)
    selbst = bool(m.group(1))
    tag = m.group(0)[:-2] + ">" if selbst else m.group(0)
    if "xmlns:dc=" not in s:
        tag = tag[:-1] + f' xmlns:dc="{DC}">'
    return s[:m.start()] + tag + _subject(tags) + ("</rdf:Description>" if selbst else "") + s[m.end():]


def xmp_tags(xmp):
    m = re.search(r"<dc:subject\b.*?</dc:subject>", xmp or "", flags=re.S)
    return [html.unescape(t).strip() for t in re.findall(r"<rdf:li[^>]*>(.*?)</rdf:li>", m.group(0), flags=re.S)] if m else []


def jpeg_xmp(data, tags=None):
    """Ohne tags: XMP lesen. Mit tags: neue Bytes mit geschriebenem XMP."""
    if data[:2] != b"\xff\xd8":
        raise ValueError("kein JPEG")
    i, segs, alt = 2, [], None
    while i + 4 <= len(data) and data[i] == 0xFF:
        while data[i + 1] == 0xFF:
            i += 1
        marker = data[i + 1]
        if marker == 0xDA:
            break
        n = int.from_bytes(data[i + 2:i + 4], "big")
        seg = data[i:i + 2 + n]
        if marker == 0xE1 and seg[4:4 + len(XMP_NS)] == XMP_NS:
            alt = seg[4 + len(XMP_NS):].decode("utf-8", "replace")
        else:
            segs.append((marker, seg))
        i += 2 + n
    if tags is None:
        return alt
    payload = XMP_NS + xmp_mischen(alt, tags).encode("utf-8")
    if len(payload) + 2 > 65535:
        raise ValueError("Metadaten zu groß")
    neu = b"\xff\xe1" + (len(payload) + 2).to_bytes(2, "big") + payload
    k = 0
    while k < len(segs) and segs[k][0] in (0xE0, 0xE1):
        k += 1
    return b"\xff\xd8" + b"".join(x for _, x in segs[:k]) + neu + b"".join(x for _, x in segs[k:]) + data[i:]


def png_xmp(data, tags=None):
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("kein PNG")
    key = b"XML:com.adobe.xmp\x00"
    i, chunks, alt = 8, [], None
    while i + 8 <= len(data):
        n = int.from_bytes(data[i:i + 4], "big")
        typ, body, voll = data[i + 4:i + 8], data[i + 8:i + 8 + n], data[i:i + 12 + n]
        i += 12 + n
        if typ == b"iTXt" and body.startswith(key):
            rest = body[len(key):]
            cf, rest = rest[0], rest[2:]
            _, _, rest = rest.partition(b"\x00")
            _, _, txt = rest.partition(b"\x00")
            alt = (zlib.decompress(txt) if cf else txt).decode("utf-8", "replace")
            continue
        chunks.append(voll)
    if tags is None:
        return alt
    body = key + b"\x00\x00\x00\x00" + xmp_mischen(alt, tags).encode("utf-8")
    neu = len(body).to_bytes(4, "big") + b"iTXt" + body + zlib.crc32(b"iTXt" + body).to_bytes(4, "big")
    return data[:8] + chunks[0] + neu + b"".join(chunks[1:])


def finder_tags_lesen(p):
    r = subprocess.run(["xattr", "-px", FINDER, str(p)], capture_output=True, text=True)
    if r.returncode != 0:
        return []
    try:
        return [t.split("\n")[0] for t in plistlib.loads(bytes.fromhex("".join(r.stdout.split())))]
    except Exception:
        return []


def finder_tags_schreiben(p, tags):
    if tags:
        hexwert = plistlib.dumps(list(tags), fmt=plistlib.FMT_BINARY).hex()
        subprocess.run(["xattr", "-wx", FINDER, hexwert, str(p)], capture_output=True)
    else:
        subprocess.run(["xattr", "-d", FINDER, str(p)], capture_output=True)


def tags_lesen(p):
    tags, ext = [], p.suffix.lower()
    try:
        if ext in (".jpg", ".jpeg"):
            tags = xmp_tags(jpeg_xmp(p.read_bytes()))
        elif ext == ".png":
            tags = xmp_tags(png_xmp(p.read_bytes()))
    except Exception:
        pass
    for t in finder_tags_lesen(p):
        if t not in tags:
            tags.append(t)
    return tags


def tags_schreiben(p, tags):
    ext = p.suffix.lower()
    if ext in (".jpg", ".jpeg", ".png"):
        neu = (jpeg_xmp if ext != ".png" else png_xmp)(p.read_bytes(), tags)
        tmp = p.with_name(p.name + ".tmp")
        tmp.write_bytes(neu)
        tmp.replace(p)
    finder_tags_schreiben(p, tags)


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(PUBLIC), **kw)

    def log_message(self, fmt, *args):
        if "/api/files" not in (self.path or ""):
            sys.stderr.write("%s\n" % (fmt % args))

    # ---------- helpers ----------
    def send_json(self, obj, status=200):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("X-Version", version())
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n > MAX_BYTES:
            raise ValueError("Datei ist zu groß (max. 500 MB)")
        return self.rfile.read(n)

    # ---------- GET ----------
    def do_GET(self):
        url = urllib.parse.urlparse(self.path)
        if url.path == "/api/board":
            if BOARD.exists():
                return self.send_json(json.loads(BOARD.read_text("utf-8")))
            return self.send_json(None)
        if url.path == "/api/files":
            return self.send_json(dateiliste())
        if url.path.startswith("/api/tags/"):
            try:
                p = sicherer_pfad(urllib.parse.unquote(url.path[len("/api/tags/"):]))
            except ValueError:
                return self.send_error(403)
            return self.send_json({"tags": tags_lesen(p) if p.is_file() else []})
        if url.path.startswith("/api/cover/"):
            try:
                p = pdf_cover(urllib.parse.unquote(url.path[len("/api/cover/"):]))
            except (ValueError, subprocess.SubprocessError):
                p = None
            if not p:
                return self.send_error(404)
            data = p.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "image/png")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            self.wfile.write(data)
            return
        if url.path.startswith("/dateien/"):
            try:
                p = sicherer_pfad(urllib.parse.unquote(url.path[len("/dateien/"):]))
            except ValueError:
                return self.send_error(403)
            if not p.is_file():
                return self.send_error(404)
            data = p.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", mimetypes.guess_type(p.name)[0] or "application/octet-stream")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            self.wfile.write(data)
            return
        return super().do_GET()

    # ---------- POST / PUT ----------
    def do_PUT(self):
        if self.path == "/api/board":
            if self.headers.get("X-Version") != version():
                return self.send_json({"error": "veraltete Board-Version – bitte neu laden"}, 409)
            try:
                d = json.loads(self.body())
                tmp = BOARD.with_suffix(".tmp")
                tmp.write_text(json.dumps(d, ensure_ascii=False), "utf-8")
                tmp.replace(BOARD)
                return self.send_json({"ok": True})
            except Exception as e:
                return self.send_json({"error": str(e)}, 400)
        self.send_error(404)

    def do_POST(self):
        path = urllib.parse.urlparse(self.path).path
        try:
            if path == "/api/upload":
                name = urllib.parse.unquote(self.headers.get("X-Filename") or "")
                rel = speichern(self.body(), name, self.headers.get("Content-Type"))
                return self.send_json({"path": rel})

            if path == "/api/text":  # neuer Text -> txt/<erste Wörter>.txt
                text = json.loads(self.body()).get("text", "")
                name = " ".join(re.findall(r"\w+", text, flags=re.UNICODE)[:6]) or "text"
                return self.send_json({"path": speichern(text.encode("utf-8"), name[:60] + ".txt", "text/plain")})

            if path == "/api/text/save":  # Text auf dem Board geändert -> Datei überschreiben
                d = json.loads(self.body())
                p = sicherer_pfad(d.get("path", ""))
                if p.suffix.lower() != ".txt" or TRASH in p.parents:
                    raise ValueError("keine Textdatei")
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text(d.get("text", ""), "utf-8")
                return self.send_json({"ok": True})

            if path == "/api/tags":  # Hashtags -> Metadaten der Datei
                d = json.loads(self.body())
                p = sicherer_pfad(d.get("path", ""))
                if not p.is_file():
                    raise ValueError("Datei nicht gefunden")
                tags = [str(t).strip()[:80] for t in d.get("tags", []) if str(t).strip()][:50]
                tags_schreiben(p, tags)
                return self.send_json({"tags": tags})

            if path == "/api/fetch":
                src = json.loads(self.body()).get("url", "")
                if not re.match(r"^https?://", src, re.I):
                    raise ValueError("Nur http(s)-Links")
                req = urllib.request.Request(src, headers={"User-Agent": "Mozilla/5.0 (TotemBoard)", "Accept": "image/*,*/*;q=0.5"})
                with urllib.request.urlopen(req, timeout=20) as r:
                    mime = r.headers.get("Content-Type", "")
                    if not (mime.lower().startswith("image/") or "pdf" in mime.lower()):
                        raise ValueError("Der Link zeigt auf kein Bild und kein PDF")
                    data = r.read(MAX_BYTES + 1)
                    if len(data) > MAX_BYTES:
                        raise ValueError("Datei ist zu groß (max. 500 MB)")
                name = Path(urllib.parse.unquote(urllib.parse.urlparse(src).path)).name
                return self.send_json({"path": speichern(data, name, mime)})

            if path == "/api/trash":  # Datei vom Board gelöscht -> Papierkorb
                for rel in json.loads(self.body()).get("paths", []):
                    p = sicherer_pfad(rel)
                    if p.is_file() and TRASH not in p.parents:
                        ziel = TRASH / rel.replace("/", "__")
                        if ziel.exists():
                            ziel.unlink()
                        shutil.move(str(p), ziel)
                return self.send_json({"ok": True})

            if path == "/api/restore":  # Rückgängig -> aus dem Papierkorb zurück
                for rel in json.loads(self.body()).get("paths", []):
                    p = sicherer_pfad(rel)
                    t = TRASH / rel.replace("/", "__")
                    if t.is_file() and not p.exists():
                        p.parent.mkdir(parents=True, exist_ok=True)
                        shutil.move(str(t), p)
                return self.send_json({"ok": True})
        except Exception as e:
            return self.send_json({"error": str(e)}, 400)
        self.send_error(404)


if __name__ == "__main__":
    srv = ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"Totem Board läuft auf http://localhost:{PORT}")
    if HOST != "127.0.0.1":
        try:
            lan = subprocess.run(["ipconfig", "getifaddr", "en0"], capture_output=True, text=True, timeout=3).stdout.strip()
            if lan:
                print(f"Im Netzwerk erreichbar unter http://{lan}:{PORT}")
        except (OSError, subprocess.SubprocessError):
            pass
    print(f"Dateien-Ordner: {DATEIEN}")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
