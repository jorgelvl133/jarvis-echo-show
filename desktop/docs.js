// Your documents, readable by Jarvis: the text of PDF / Word / PowerPoint / Excel / txt files in the folders you chose,
// cut into passages and sent to the brain (which finds them by meaning). Only new or changed files are read again;
// the brain's own list is the source of truth, so nothing is kept here.
const fs = require('fs'), path = require('path'), zlib = require('zlib');

const EXT = new Set(['.pdf', '.docx', '.pptx', '.xlsx', '.txt', '.md']);
const MAX_FILE = 80 * 1024 * 1024;  // bigger files are skipped (scans, image-heavy plans)
const MAX_TEXT = 600000;            // characters per file, about 150k tokens; the rest of a huge book is left out
const CHUNK = 1200, OVERLAP = 150;  // passage size in characters
// never read (names or folders): money, IDs, visas, health, passwords
const PRIVATE = /ds-?160|ds-?2019|c[eé]dula|\bvisa\b|certificado de (salud|notas)|antecedentes|comprobante de matr[ií]cula|banco|bcp|interbank|bbva|scotiabank|estado de cuenta|voucher|contrase[nñ]a|password|clave|keepass|bitwarden|1password|\bdni\b|pasaporte|boleta de pago|planilla|tarjeta/i;
const SKIP_DIRS = /^(node_modules|\.git|\$recycle\.bin|system volume information|appdata|steamlibrary|steamapps)$/i;

/** Every readable document under the folders: [{path, name, mtime, size}]. */
function scan(folders, exclude = []) {
  const out = [], ex = exclude.map(s => String(s).toLowerCase()).filter(Boolean);
  const bad = p => PRIVATE.test(p) || ex.some(s => p.toLowerCase().includes(s));
  const walk = (dir, depth) => {
    if (depth > 12 || bad(dir)) return;
    let list; try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const d of list) {
      const p = path.join(dir, d.name);
      if (d.isDirectory()) { if (!SKIP_DIRS.test(d.name)) walk(p, depth + 1); continue; }
      if (!d.isFile() || !EXT.has(path.extname(d.name).toLowerCase()) || d.name.startsWith('~$') || bad(d.name)) continue;
      try { const st = fs.statSync(p); if (st.size > 0 && st.size <= MAX_FILE) out.push({ path: p, name: d.name, mtime: Math.floor(st.mtimeMs), size: st.size }); } catch {}
    }
  };
  for (const f of folders) walk(f, 0);
  return out;
}

/* ---------- reading ---------- */

/** The files inside a zip (docx/pptx/xlsx are zips) whose names pass `want`: {name: Buffer}. */
function unzip(buf, want) {
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error('zip dañado');
  const out = {}; let p = buf.readUInt32LE(e + 16);
  for (let n = buf.readUInt16LE(e + 10); n > 0; n--) {
    const method = buf.readUInt16LE(p + 10), size = buf.readUInt32LE(p + 20), nameLen = buf.readUInt16LE(p + 28);
    const extra = buf.readUInt16LE(p + 30), comment = buf.readUInt16LE(p + 32), local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    if (want(name)) {
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28), raw = buf.subarray(start, start + size);
      out[name] = method === 8 ? zlib.inflateRawSync(raw) : raw;
    }
    p += 46 + nameLen + extra + comment;
  }
  return out;
}
const unxml = s => s.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&amp;/g, '&');
/** The text runs of an Office XML part, one line per paragraph. */
const runs = (xml, para, run) => xml.split(para).map(p => (p.match(run) || []).map(unxml).join('')).filter(s => s.trim()).join('\n');
const byNumber = (a, b) => (+(a.match(/(\d+)\.xml$/) || [])[1] || 0) - (+(b.match(/(\d+)\.xml$/) || [])[1] || 0);

let pdfjs;
/** Pages of text: [{page, text}] (a page number only for PDF and slides). */
async function extract(file) {
  const ext = path.extname(file).toLowerCase(), buf = fs.readFileSync(file);
  if (ext === '.txt' || ext === '.md') return [{ page: 0, text: buf.toString('utf8') }];
  if (ext === '.docx') {
    const z = unzip(buf, n => n === 'word/document.xml');
    return [{ page: 0, text: runs(z['word/document.xml'].toString('utf8'), /<\/w:p>/, /<w:t[^>]*>[^<]*<\/w:t>/g) }];
  }
  if (ext === '.pptx') {
    const z = unzip(buf, n => /^ppt\/slides\/slide\d+\.xml$/.test(n));
    return Object.keys(z).sort(byNumber).map((n, i) => ({ page: i + 1, text: runs(z[n].toString('utf8'), /<\/a:p>/, /<a:t>[^<]*<\/a:t>/g) }));
  }
  if (ext === '.xlsx') {
    const z = unzip(buf, n => n === 'xl/sharedStrings.xml' || n === 'xl/workbook.xml');
    const sheets = ((z['xl/workbook.xml'] || '').toString().match(/<sheet [^>]*name="[^"]*"/g) || []).map(s => 'Hoja: ' + unxml(s.match(/name="([^"]*)"/)[1]));
    return [{ page: 0, text: sheets.join('\n') + '\n' + runs((z['xl/sharedStrings.xml'] || '').toString('utf8'), /<\/si>/, /<t[^>]*>[^<]*<\/t>/g) }];
  }
  if (ext === '.pdf') {
    pdfjs ||= await import('pdfjs-dist/legacy/build/pdf.mjs');
    const task = pdfjs.getDocument({ data: new Uint8Array(buf), isEvalSupported: false, useSystemFonts: true, verbosity: 0 }), doc = await task.promise;
    const pages = []; let total = 0;
    try {
      for (let i = 1; i <= doc.numPages && total < MAX_TEXT; i++) {
        const c = await (await doc.getPage(i)).getTextContent();
        const text = c.items.map(t => t.str + (t.hasEOL ? '\n' : '')).join('');
        pages.push({ page: i, text }); total += text.length;
      }
    } finally { await task.destroy(); }
    return pages;
  }
  return [];
}

/** Pages -> passages of about CHUNK characters, cut at a paragraph or sentence, each with the page it starts on. */
function chunk(pages) {
  const out = []; let cur = '', page = 0, total = 0;
  const flush = () => { const t = cur.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim(); if (t.length > 40) out.push({ page, text: t }); cur = ''; };
  for (const p of pages) {
    let rest = p.text.replace(/\r/g, '');
    if (total + rest.length > MAX_TEXT) rest = rest.slice(0, Math.max(0, MAX_TEXT - total));
    total += rest.length;
    while (rest) {
      if (!cur) page = p.page;
      const room = CHUNK - cur.length;
      if (rest.length <= room) { cur += rest + '\n'; rest = ''; break; }
      // the last paragraph or sentence end that fits, else a hard cut
      const piece = rest.slice(0, room), cut = Math.max(piece.lastIndexOf('\n\n'), piece.lastIndexOf('. '), piece.lastIndexOf('\n'));
      const at = cut > room * .5 ? cut + 1 : room;
      cur += rest.slice(0, at); rest = rest.slice(at);
      const tail = cur.slice(-OVERLAP); flush(); cur = rest ? tail : ''; if (cur) page = p.page;
    }
  }
  flush();
  return out;
}

/** Bring the brain's copy up to date: send new/changed files, drop the ones that are gone.
 *  api(path, body) talks to the brain; onProgress({done, total, file}) for the dashboard. Returns a summary. */
async function sync({ folders, exclude, api, onProgress = () => {}, shouldStop = () => false }) {
  const local = scan(folders, exclude), remote = new Map(((await api('/api/docs')).files || []).map(f => [f.path, f]));
  const todo = local.filter(f => { const r = remote.get(f.path); return !r || r.mtime !== f.mtime; });
  const gone = [...remote.keys()].filter(p => !local.some(f => f.path === p));
  const res = { files: local.length, sent: 0, chunks: 0, noText: [], errors: [], removed: 0 };
  for (const p of gone) { await api('/api/docs', { path: p, deleted: true }); res.removed++; }
  for (let i = 0; i < todo.length && !shouldStop(); i++) {
    const f = todo[i]; onProgress({ done: i, total: todo.length, file: f.name });
    try {
      const pages = await extract(f.path), chunks = chunk(pages);
      // a scanned PDF has pages but almost no text: remembered as such so it isn't read again until it changes
      if (!chunks.length) res.noText.push(f.name);
      await api('/api/docs', { path: f.path, name: f.name, folder: path.dirname(f.path), mtime: f.mtime, size: f.size, pages: pages.length, chunks });
      res.sent++; res.chunks += chunks.length;
    } catch (e) { res.errors.push(`${f.name}: ${e.message}`.slice(0, 160)); }
  }
  onProgress({ done: todo.length, total: todo.length, file: '' });
  return res;
}

const fold = s => String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
/** Files of any type whose name contains query (accents ignored), newest first: for opening a plan by voice in folders
 *  Windows doesn't index (another drive). [{ruta, modificado, kb}] */
function findByName(folders, query, ext = '', limit = 15) {
  const q = fold(query), e = ext ? '.' + fold(ext).replace(/^\./, '') : '', out = [];
  const walk = (dir, depth) => {
    if (depth > 12) return;
    let list; try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const d of list) {
      const p = path.join(dir, d.name);
      if (d.isDirectory()) { if (!SKIP_DIRS.test(d.name)) walk(p, depth + 1); continue; }
      const n = fold(d.name);
      if ((!q || n.includes(q)) && (!e || n.endsWith(e))) try { const st = fs.statSync(p); out.push({ ruta: p, t: st.mtimeMs, kb: Math.round(st.size / 1024) }); } catch {}
    }
  };
  for (const f of folders) walk(f, 0);
  return out.sort((a, b) => b.t - a.t).slice(0, limit).map(x => ({ ruta: x.ruta, modificado: new Date(x.t).toISOString().slice(0, 16).replace('T', ' '), kb: x.kb }));
}

module.exports = { scan, extract, chunk, unzip, sync, findByName, PRIVATE };
