/* Totem Board – GitHub-Modus
   Auf <name>.github.io/<repo>/ gibt es keinen Python-Server. Diese Datei übernimmt dessen /api/...-Aufrufe
   im Browser und liest/schreibt direkt im GitHub-Repository (gleiche Ordner-Logik wie server.py):
   dateien/bilder, dateien/pdf, dateien/txt, dateien/<endung>, dateien/_papierkorb, dateien/.vorschau, board.json.
   Ansehen geht ohne Anmeldung. Zum Speichern fragt die Seite einmal nach einem GitHub-Token (bleibt nur in diesem Browser).
   Lokal (localhost) ist diese Datei wirkungslos. Zum Testen lokal: ?gh=besitzer/repo */
(() => {
  const q = new URLSearchParams(location.search).get('gh');
  const m = location.hostname.match(/^([^.]+)\.github\.io$/i);
  let owner, repo;
  if (q && q.includes('/')) [owner, repo] = q.split('/');
  else if (m) { owner = m[1]; repo = location.pathname.split('/').filter(Boolean)[0]; }
  if (!owner || !repo) return;

  const API = `https://api.github.com/repos/${owner}/${repo}`;
  const KEY = 'totem-gh-token';
  const BILD = /\.(png|jpe?g|gif|webp|svg|avif|bmp)$/i;
  const MIME_EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'image/svg+xml': '.svg',
    'image/avif': '.avif', 'image/bmp': '.bmp', 'application/pdf': '.pdf', 'text/plain': '.txt' };
  const realFetch = window.fetch.bind(window);

  let branch = 'main', head = null, etag = null, lastRefresh = 0, ready = null;
  let tree = new Map();            // 'dateien/bilder/x.jpg' -> blob-sha
  const firstSeen = new Map();     // Pfad -> Commit, in dem die Datei zuerst gesehen wurde (stabile Bild-URLs)
  const textCache = new Map();     // blob-sha -> Text
  const pending = new Map();       // Pfad -> {text} | {b64} | {sha} | null (löschen)
  let ver = 'gh', knownBoard = null, declined = false, chain = Promise.resolve(), boardTimer = 0;

  const token = () => localStorage.getItem(KEY) || '';
  const enc = p => p.split('/').map(encodeURIComponent).join('/');
  const raw = (sha, p) => `https://raw.githubusercontent.com/${owner}/${repo}/${sha}/${enc(p)}`;

  async function gh(path, opt = {}) {
    const h = { Accept: 'application/vnd.github+json', ...(opt.headers || {}) };
    if (token()) h.Authorization = 'Bearer ' + token();
    if (opt.body && typeof opt.body !== 'string') { opt.body = JSON.stringify(opt.body); h['Content-Type'] = 'application/json'; }
    const r = await realFetch(path.startsWith('http') ? path : API + path, { ...opt, headers: h, cache: 'no-store' });
    if (r.status === 304) return { notModified: true };
    if (r.status === 401) { localStorage.removeItem(KEY); declined = false; throw new Error('GitHub-Token ungültig – beim nächsten Einfügen neu eingeben'); }
    if (r.status === 403 && token() && /personal access token|not accessible/i.test((await r.clone().json().catch(() => ({}))).message || '')) {
      localStorage.removeItem(KEY); declined = false;   // Token ohne Schreibrecht: vergessen, beim nächsten Einfügen neu fragen
      throw new Error('Token darf nicht schreiben – neuen Token mit „Contents: Read and write“ für dieses Repo anlegen und beim nächsten Einfügen eingeben');
    }
    if (!r.ok) { const e = new Error(`GitHub: ${r.status} ${(await r.json().catch(() => ({}))).message || ''}`.trim()); e.status = r.status; throw e; }
    r.etag = r.headers.get('ETag');
    const j = await r.json(); Object.defineProperty(j, '_etag', { value: r.headers.get('ETag') }); return j;
  }

  /* ---------- Lesen ---------- */
  async function loadTree(sha) {
    const t = await gh(`/git/trees/${sha}?recursive=1`);
    tree = new Map(t.tree.filter(e => e.type === 'blob').map(e => [e.path, e.sha]));
    for (const p of tree.keys()) if (!firstSeen.has(p)) firstSeen.set(p, sha);
    head = sha;
    const b = tree.get('board.json') || null;
    if (knownBoard === null) knownBoard = b;
    else if (b !== knownBoard && !pending.has('board.json')) { knownBoard = b; ver = 'gh-' + Date.now(); }   // anderswo geändert -> Seite neu laden
  }
  async function refresh(force) {
    const gap = token() ? 4000 : 20000;
    if (!force && head && Date.now() - lastRefresh < gap) return;
    lastRefresh = Date.now();
    const r = await gh(`/git/ref/heads/${branch}`, { headers: etag ? { 'If-None-Match': etag } : {} });
    if (r.notModified) return;
    etag = r._etag;
    if (r.object.sha !== head) await loadTree(r.object.sha);
  }
  function init() {
    return ready ||= (async () => {
      try { const info = await gh(''); branch = info.default_branch || 'main'; } catch (e) { }
      await refresh(true);
    })();
  }

  /* ---------- Schreiben (ein Commit pro Vorgang) ---------- */
  async function ensureToken() {
    if (token()) return token();
    if (declined) throw new Error('Nur Ansicht – zum Speichern Seite neu laden und GitHub-Token eingeben');
    const t = (prompt('Zum Speichern ins GitHub-Repository einmalig einen GitHub-Token eingeben\n(Fine-grained Token, nur dieses Repository, Berechtigung „Contents: Read and write“).\nAbbrechen = nur ansehen.') || '').trim();
    if (!t) { declined = true; throw new Error('Nur Ansicht – nichts gespeichert'); }
    localStorage.setItem(KEY, t);
    try { const info = await gh(''); if (info.permissions && !info.permissions.push) throw new Error('Token hat keine Schreibrechte'); }
    catch (e) { localStorage.removeItem(KEY); throw e; }
    return t;
  }
  const b64 = buf => { const a = new Uint8Array(buf); let s = ''; for (let i = 0; i < a.length; i += 0x8000) s += String.fromCharCode.apply(null, a.subarray(i, i + 0x8000)); return btoa(s); };

  function commit(msg) { return chain = chain.then(() => flush(msg), () => flush(msg)); }
  async function flush(msg) {
    if (!pending.size) return;
    await ensureToken(); await init();
    const batch = new Map(pending);
    for (const [p, v] of batch) if (v && v.b64 && !v.sha) v.sha = (await gh('/git/blobs', { method: 'POST', body: { content: v.b64, encoding: 'base64' } })).sha;
    for (let attempt = 0; ; attempt++) {
      const ref = await gh(`/git/ref/heads/${branch}`), base = ref.object.sha;
      const baseTree = (await gh(`/git/commits/${base}`)).tree.sha;
      if (base !== head) await loadTree(base);
      const entries = [];
      for (const [p, v] of batch) {
        if (v === null) { if (tree.has(p)) entries.push({ path: p, mode: '100644', type: 'blob', sha: null }); }
        else if (v.sha) entries.push({ path: p, mode: '100644', type: 'blob', sha: v.sha });
        else entries.push({ path: p, mode: '100644', type: 'blob', content: v.text });
      }
      if (!entries.length) break;
      const t = await gh('/git/trees', { method: 'POST', body: { base_tree: baseTree, tree: entries } });
      const c = await gh('/git/commits', { method: 'POST', body: { message: msg, tree: t.sha, parents: [base] } });
      try { await gh(`/git/refs/heads/${branch}`, { method: 'PATCH', body: { sha: c.sha } }); }
      catch (e) { if (e.status === 422 && attempt < 3) continue; throw e; }
      for (const p of batch.keys()) if (pending.get(p) === batch.get(p)) pending.delete(p);
      await loadTree(c.sha); etag = null; knownBoard = tree.get('board.json') || null;
      for (const [p, v] of batch) if (v !== null) firstSeen.set(p, c.sha);
      break;
    }
  }

  /* ---------- Namen wie server.py ---------- */
  function kategorie(ext) { return BILD.test('x' + ext) ? 'bilder' : (ext.replace(/^\./, '').toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 12) || 'sonstige'); }
  function sauber(name, ext) {
    const base = String(name || '').split('/').pop(), stem = base.includes('.') ? base.slice(0, base.lastIndexOf('.')) : base;
    let s = stem.replace(/[^\p{L}\p{N}_\-. ]+/gu, '').replace(/^[ .-]+|[ .-]+$/g, '');
    if (!s) { const d = new Date(), z = n => String(n).padStart(2, '0'); s = `datei-${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`; }
    return s.slice(0, 80) + ext.toLowerCase();
  }
  const exists = p => (tree.has(p) && pending.get(p) !== null) || (pending.has(p) && pending.get(p) !== null);
  function frei(ordner, name) {
    const dot = name.lastIndexOf('.'), stem = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : '';
    let n = name, i = 2; while (exists(`dateien/${ordner}/${n}`)) n = `${stem}-${i++}${ext}`; return n;
  }
  function zielPfad(name, mime) {
    let ext = (String(name || '').match(/\.[A-Za-z0-9]{1,12}$/) || [''])[0].toLowerCase();
    if (!ext) ext = MIME_EXT[String(mime || '').split(';')[0].trim().toLowerCase()] || '';
    const k = kategorie(ext); return `${k}/${frei(k, sauber(name, ext))}`;
  }
  const coverPfad = rel => `dateien/.vorschau/${rel.replaceAll('/', '__')}.png`;
  const trashPfad = rel => `dateien/_papierkorb/${rel.replaceAll('/', '__')}`;

  /* PDF-Cover (erste Seite) im Browser rendern – ersetzt sips */
  async function pdfCover(buf) {
    const L = await import('https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.min.mjs');
    L.GlobalWorkerOptions.workerSrc = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs';
    const pg = await (await L.getDocument({ data: buf.slice(0) }).promise).getPage(1), v1 = pg.getViewport({ scale: 1 });
    const vp = pg.getViewport({ scale: 1200 / Math.max(v1.width, v1.height) }), c = document.createElement('canvas');
    c.width = Math.ceil(vp.width); c.height = Math.ceil(vp.height);
    const cx = c.getContext('2d'); cx.fillStyle = '#fff'; cx.fillRect(0, 0, c.width, c.height);
    await pg.render({ canvasContext: cx, viewport: vp }).promise;
    return new Promise(r => c.toBlob(b => b.arrayBuffer().then(r), 'image/png'));
  }

  /* ---------- Hashtags im Bild (XMP dc:subject), wie server.py ---------- */
  const DC = 'http://purl.org/dc/elements/1.1/', XMPNS = 'http://ns.adobe.com/xap/1.0/\0';
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const unesc = s => { const t = document.createElement('textarea'); t.innerHTML = s; return t.value; };
  const subject = tags => tags.length ? '<dc:subject><rdf:Bag>' + tags.map(t => `<rdf:li>${esc(t)}</rdf:li>`).join('') + '</rdf:Bag></dc:subject>' : '';
  const xmpNeu = tags => `<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:dc="${DC}">${subject(tags)}</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;
  function xmpMischen(alt, tags) {
    if (!alt) return xmpNeu(tags);
    const s = alt.replace(/<dc:subject\b[\s\S]*?<\/dc:subject>|<dc:subject\s*\/>/g, ''), mm = s.match(/<rdf:Description\b[^>]*?(\/?)>/);
    if (!mm) return xmpNeu(tags);
    const selbst = !!mm[1]; let tag = selbst ? mm[0].slice(0, -2) + '>' : mm[0];
    if (!s.includes('xmlns:dc=')) tag = tag.slice(0, -1) + ` xmlns:dc="${DC}">`;
    return s.slice(0, mm.index) + tag + subject(tags) + (selbst ? '</rdf:Description>' : '') + s.slice(mm.index + mm[0].length);
  }
  function xmpTags(x) { const mm = (x || '').match(/<dc:subject\b[\s\S]*?<\/dc:subject>/); return mm ? [...mm[0].matchAll(/<rdf:li[^>]*>([\s\S]*?)<\/rdf:li>/g)].map(a => unesc(a[1]).trim()) : []; }
  const te = new TextEncoder(), td = new TextDecoder();
  const cat = parts => { const n = parts.reduce((a, p) => a + p.length, 0), o = new Uint8Array(n); let i = 0; for (const p of parts) { o.set(p, i); i += p.length; } return o; };
  const u16 = n => new Uint8Array([n >> 8 & 255, n & 255]), u32 = n => new Uint8Array([n >>> 24 & 255, n >>> 16 & 255, n >>> 8 & 255, n & 255]);
  const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  const crc32 = a => { let c = 0xFFFFFFFF; for (const b of a) c = CRC[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
  function jpegXmp(d, tags) {
    if (d[0] !== 0xFF || d[1] !== 0xD8) throw new Error('kein JPEG');
    const ns = te.encode(XMPNS); let i = 2, segs = [], alt = null;
    while (i + 4 <= d.length && d[i] === 0xFF) {
      while (d[i + 1] === 0xFF) i++;
      const mk = d[i + 1]; if (mk === 0xDA) break;
      const n = d[i + 2] << 8 | d[i + 3], seg = d.subarray(i, i + 2 + n);
      if (mk === 0xE1 && ns.every((b, k) => seg[4 + k] === b)) alt = td.decode(seg.subarray(4 + ns.length)); else segs.push([mk, seg]);
      i += 2 + n;
    }
    if (!tags) return alt;
    const pl = cat([ns, te.encode(xmpMischen(alt, tags))]); if (pl.length + 2 > 65535) throw new Error('Metadaten zu groß');
    const neu = cat([new Uint8Array([0xFF, 0xE1]), u16(pl.length + 2), pl]);
    let k = 0; while (k < segs.length && (segs[k][0] === 0xE0 || segs[k][0] === 0xE1)) k++;
    return cat([new Uint8Array([0xFF, 0xD8]), ...segs.slice(0, k).map(s => s[1]), neu, ...segs.slice(k).map(s => s[1]), d.subarray(i)]);
  }
  async function pngXmp(d, tags) {
    const key = te.encode('XML:com.adobe.xmp\0'); let i = 8, chunks = [], alt = null;
    while (i + 8 <= d.length) {
      const n = (d[i] << 24 | d[i + 1] << 16 | d[i + 2] << 8 | d[i + 3]) >>> 0, typ = td.decode(d.subarray(i + 4, i + 8)), body = d.subarray(i + 8, i + 8 + n), voll = d.subarray(i, i + 12 + n);
      i += 12 + n;
      if (typ === 'iTXt' && key.every((b, k) => body[k] === b)) {
        let r = body.subarray(key.length); const cf = r[0]; r = r.subarray(2);
        r = r.subarray(r.indexOf(0) + 1); r = r.subarray(r.indexOf(0) + 1);
        if (cf) { const ds = new Blob([r]).stream().pipeThrough(new DecompressionStream('deflate')); r = new Uint8Array(await new Response(ds).arrayBuffer()); }
        alt = td.decode(r); continue;
      }
      chunks.push(voll);
    }
    if (!tags) return alt;
    const body = cat([key, new Uint8Array([0, 0, 0, 0]), te.encode(xmpMischen(alt, tags))]), it = cat([te.encode('iTXt'), body]);
    return cat([d.subarray(0, 8), chunks[0], u32(body.length), it, u32(crc32(it)), ...chunks.slice(1)]);
  }

  /* ---------- Board: Bild-Adressen umschreiben (lokal /dateien/… <-> GitHub) ---------- */
  const url = rel => { const p = 'dateien/' + rel; return raw(/\.txt$/i.test(rel) ? head : (firstSeen.get(p) || head), p); };
  /* Cover: aus dem Repo, sonst im Browser aus der ersten PDF-Seite erzeugen (und mit Token gleich ins Repo legen) */
  const covers = new Map();
  function cover(rel) {
    if (covers.has(rel)) return covers.get(rel) || '';
    if (tree.has(coverPfad(rel))) return raw(firstSeen.get(coverPfad(rel)) || head, coverPfad(rel));
    covers.set(rel, null);
    (async () => {
      const buf = await (await realFetch(raw(head, 'dateien/' + rel))).arrayBuffer(), png = await pdfCover(buf);
      const u = URL.createObjectURL(new Blob([png], { type: 'image/png' })); covers.set(rel, u);
      window.dispatchEvent(new CustomEvent('gh-cover', { detail: { rel, url: u } }));
      if (token()) { pending.set(coverPfad(rel), { b64: b64(png) }); commit('PDF-Cover erzeugt').catch(() => { }); }
    })().catch(e => { covers.delete(rel); console.warn('Cover', rel, e); });
    return '';
  }
  function boardIn(d) { for (const it of (d && d.items) || []) if (it.file && it.src) it.src = it.type === 'img' ? url(it.file) : cover(it.file); return d; }
  function boardOut(d) { for (const it of (d && d.items) || []) if (it.file && (it.src || (it.type === 'file' && /\.pdf$/i.test(it.file)))) it.src = (it.type === 'img' ? '/dateien/' : '/api/cover/') + enc(it.file); return d; }

  async function textOf(sha, p) { if (!textCache.has(sha)) textCache.set(sha, await (await realFetch(raw(head, p))).text()); return textCache.get(sha); }
  async function bytesOf(p) { return new Uint8Array(await (await realFetch(raw(head, p), { cache: 'no-store' })).arrayBuffer()); }

  /* ---------- die /api/… -Aufrufe ---------- */
  const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'Content-Type': 'application/json', 'X-Version': ver } });
  async function route(path, method, init) {
    await init_();
    const body = async () => JSON.parse(typeof init.body === 'string' ? init.body : await new Response(init.body).text());
    if (path === '/api/board' && method === 'GET') {
      if (!tree.has('board.json')) return json(null);
      return json(boardIn(await (await realFetch(raw(head, 'board.json'))).json()));
    }
    if (path === '/api/board' && method === 'PUT') {
      if (!token()) return json({ ok: true });                 // Besucher:innen: nur ansehen
      pending.set('board.json', { text: JSON.stringify(boardOut(JSON.parse(init.body))) });
      clearTimeout(boardTimer); boardTimer = setTimeout(() => commit('Board aktualisiert').catch(e => console.warn(e)), 2500);
      return json({ ok: true });
    }
    if (path === '/api/files') {
      await refresh().catch(() => { });
      const out = [];
      for (const [p, sha] of tree) {
        const t = p.split('/'); if (t.length !== 3 || t[0] !== 'dateien' || t[1].startsWith('.') || t[1] === '_papierkorb' || t[2].startsWith('.')) continue;
        if (pending.get(p) === null) continue;
        const rel = t[1] + '/' + t[2], art = BILD.test(rel) ? 'bild' : /\.pdf$/i.test(rel) ? 'pdf' : /\.txt$/i.test(rel) ? 'text' : 'datei', e = { path: rel, art };
        if (art === 'text') { const pv = pending.get(p); e.text = pv && pv.text != null ? pv.text : await textOf(sha, p).catch(() => ''); }
        out.push(e);
      }
      return json(out.sort((a, b) => a.path.localeCompare(b.path)));
    }
    if (path.startsWith('/api/tags/') && method === 'GET') {
      const rel = decodeURIComponent(path.slice(10));
      if (!/\.(jpe?g|png)$/i.test(rel) || !tree.has('dateien/' + rel)) return json({});
      try { const d = await bytesOf('dateien/' + rel); return json({ tags: xmpTags(/\.png$/i.test(rel) ? await pngXmp(d) : jpegXmp(d)) }); } catch (e) { return json({}); }
    }
    try {
      if (path === '/api/upload') {
        const name = decodeURIComponent((init.headers && (init.headers['X-Filename'] || init.headers.get?.('X-Filename'))) || '');
        const file = init.body, buf = await new Response(file).arrayBuffer(), rel = zielPfad(name || file.name, file.type);
        await ensureToken();
        pending.set('dateien/' + rel, { b64: b64(buf) });
        if (/\.pdf$/i.test(rel)) try { pending.set(coverPfad(rel), { b64: b64(await pdfCover(buf)) }); } catch (e) { }
        await commit(`${rel.split('/').pop()} hinzugefügt`); return json({ path: rel });
      }
      if (path === '/api/text') {
        const text = (await body()).text || '', w = (text.match(/[\p{L}\p{N}_]+/gu) || []).slice(0, 6).join(' ') || 'text';
        await ensureToken();
        const rel = zielPfad(w.slice(0, 60) + '.txt', 'text/plain'); pending.set('dateien/' + rel, { text });
        await commit(`${rel.split('/').pop()} angelegt`); return json({ path: rel });
      }
      if (path === '/api/text/save') {
        const d = await body(); if (!/\.txt$/i.test(d.path)) throw new Error('keine Textdatei');
        pending.set('dateien/' + d.path, { text: d.text || '' }); await commit(`${d.path.split('/').pop()} geändert`); return json({ ok: true });
      }
      if (path === '/api/tags') {
        const d = await body(), p = 'dateien/' + d.path, tags = (d.tags || []).map(t => String(t).trim().slice(0, 80)).filter(Boolean).slice(0, 50);
        if (/\.(jpe?g|png)$/i.test(d.path) && tree.has(p)) {
          const b = await bytesOf(p), neu = /\.png$/i.test(d.path) ? await pngXmp(b, tags) : jpegXmp(b, tags);
          pending.set(p, { b64: b64(neu) }); await commit(`Hashtags: ${d.path.split('/').pop()}`);
        }
        return json({ tags });   // PDFs/Texte: Hashtags stehen in board.json
      }
      if (path === '/api/trash' || path === '/api/restore') {
        for (const rel of (await body()).paths || []) {
          const a = 'dateien/' + rel, t = trashPfad(rel), [von, nach] = path === '/api/trash' ? [a, t] : [t, a];
          if (tree.has(von) && pending.get(von) !== null && !(path === '/api/restore' && exists(nach))) { pending.set(nach, { sha: tree.get(von) }); pending.set(von, null); }
        }
        if (pending.size) await commit(path === '/api/trash' ? 'In den Papierkorb' : 'Aus dem Papierkorb zurück');
        return json({ ok: true });
      }
      if (path === '/api/fetch') {
        const src = (await body()).url || ''; let r;
        try { r = await realFetch(src); } catch (e) { throw new Error('Die Website erlaubt das Laden nicht – Bild bitte speichern und hineinziehen'); }
        const mime = (r.headers.get('Content-Type') || '').toLowerCase();
        if (!mime.startsWith('image/') && !mime.includes('pdf')) throw new Error('Der Link zeigt auf kein Bild und kein PDF');
        const b = await r.blob(), name = decodeURIComponent(new URL(src).pathname.split('/').pop() || '');
        return route('/api/upload', 'POST', { headers: { 'X-Filename': encodeURIComponent(name) }, body: new File([b], name, { type: b.type }) });
      }
    } catch (e) { return json({ error: e.message }, 400); }
    return json({ error: 'unbekannt' }, 404);
  }
  const init_ = init;

  window.fetch = (input, opt = {}) => {
    const u = typeof input === 'string' ? input : input.url;
    if (u.startsWith('/api/')) return route(u.split('?')[0], (opt.method || 'GET').toUpperCase(), opt);
    return realFetch(input, opt);
  };
  window.GH = { owner, repo, url, cover, logout() { localStorage.removeItem(KEY); } };
})();
