// Keeps your folders tidy. A rule says which files (by type or name) go from which folders to where; Jarvis runs the
// rules every N days when the PC starts, or when you ask. Each run is logged so the last one can be undone.
const fs = require('fs'), path = require('path'), os = require('os');

const fold = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const KNOWN = { escritorio: 'Desktop', desktop: 'Desktop', documentos: 'Documents', documents: 'Documents', descargas: 'Downloads', downloads: 'Downloads',
  imagenes: 'Pictures', pictures: 'Pictures', videos: 'Videos', musica: 'Music', music: 'Music' };
/** C:\Users\User\Downloads (a user that isn't on this PC, as the model sometimes guesses) -> your own folder. */
function fixHome(s) {
  const m = /^[a-z]:[\\/]users[\\/]([^\\/]+)/i.exec(s);
  return m && !fs.existsSync(m[0]) ? path.join(os.homedir(), s.slice(m[0].length)) : s;
}
/** "Descargas", "~/x", "Documentos/PDFs" or a full path -> a full path. */
function resolveDir(p) {
  let s = fixHome(String(p || '').trim().replace(/^["']|["']$/g, ''));
  if (s.startsWith('~')) return path.join(os.homedir(), s.slice(1));
  const [head, ...rest] = s.split(/[\\/]/), k = KNOWN[fold(head)];
  return k ? path.join(os.homedir(), k, ...rest) : s;
}

// one-click rules for the dashboard
const PRESETS = [
  { name: 'Imágenes', match: 'jpg, jpeg, png, gif, webp, heic, bmp, svg', from: ['Descargas', 'Escritorio'], to: 'Imágenes/Ordenado' },
  { name: 'Documentos', match: 'pdf, doc, docx, xls, xlsx, ppt, pptx, txt, csv', from: ['Descargas', 'Escritorio'], to: 'Documentos/Ordenado' },
  { name: 'Planos', match: 'dwg, dxf, rvt, rfa, skp, 3dm, ifc', from: ['Descargas', 'Escritorio'], to: 'Documentos/Planos' },
  { name: 'Impresión 3D', match: 'stl, 3mf, gcode, obj, step, stp', from: ['Descargas'], to: 'Documentos/Impresión 3D' },
  { name: 'Instaladores', match: 'exe, msi, msix, appx', from: ['Descargas'], to: 'Descargas/Instaladores' },
  { name: 'Comprimidos', match: 'zip, rar, 7z, tar, gz', from: ['Descargas'], to: 'Descargas/Comprimidos' },
  { name: 'Videos y audio', match: 'mp4, mov, mkv, avi, mp3, wav, m4a', from: ['Descargas', 'Escritorio'], to: 'Videos/Ordenado' },
];

/** "pdf, docx" (extensions) or "factura*" / "*.dwg" (name patterns) -> a test on the file name. */
function matcher(match) {
  const parts = String(match || '').split(/[,;\s]+/).filter(Boolean);
  const tests = parts.map(p => {
    if (/[*?]/.test(p) && !/^\*\.[\w]+$/.test(p)) {
      const re = new RegExp('^' + p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
      return n => re.test(n);
    }
    const ext = '.' + p.replace(/^\*?\./, '').toLowerCase();
    return n => n.toLowerCase().endsWith(ext);
  });
  return n => tests.some(t => t(n));
}

const SKIP = /^(desktop\.ini|thumbs\.db|~\$.*|\..*)$|\.(crdownload|part|partial|tmp|download|opdownload)$/i;
const FRESH_MS = 10 * 60000; // a file touched in the last 10 minutes may still be downloading or open: next time

function uniqueName(dir, name) {
  const ext = path.extname(name), base = name.slice(0, name.length - ext.length);
  let n = 1, out = name;
  while (fs.existsSync(path.join(dir, out))) out = `${base} (${++n})${ext}`;
  return out;
}
function move(src, dst) {
  try { fs.renameSync(src, dst); }
  catch (e) { if (e.code !== 'EXDEV') throw e; fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL); fs.unlinkSync(src); } // another drive
}

/** Apply the rules. First matching rule wins per file. dryRun: only say what would move. */
function organize(rules, { dryRun = false, now = Date.now() } = {}) {
  const moved = [], errors = [], live = (rules || []).filter(r => r && r.on !== false && r.match && r.to);
  const byDir = new Map(); // source folder -> rules that read it, in order
  for (const r of live) for (const f of [].concat(r.from || ['Descargas'])) {
    const d = path.resolve(resolveDir(f)); if (!byDir.has(d)) byDir.set(d, []); byDir.get(d).push({ r, test: matcher(r.match), to: path.resolve(resolveDir(r.to)) });
  }
  for (const [dir, rs] of byDir) {
    let list = []; try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { errors.push({ dir, error: e.code || e.message }); continue; }
    for (const e of list) {
      if (!e.isFile() || SKIP.test(e.name)) continue;
      const hit = rs.find(x => x.test(e.name)); if (!hit || hit.to === dir) continue;
      const src = path.join(dir, e.name);
      try {
        if (now - fs.statSync(src).mtimeMs < FRESH_MS) continue;
        const dst = path.join(hit.to, dryRun ? e.name : (fs.mkdirSync(hit.to, { recursive: true }), uniqueName(hit.to, e.name)));
        if (!dryRun) move(src, dst);
        moved.push({ from: src, to: dst, rule: hit.r.name || hit.r.match });
      } catch (err) { errors.push({ file: src, error: err.code || err.message }); }
    }
  }
  return { moved, errors, at: now, dryRun };
}

/** Put back what a run moved (only where the original spot is still free). */
function undo(log) {
  let back = 0; const errors = [];
  for (const m of [...(log || [])].reverse()) {
    try { if (fs.existsSync(m.to) && !fs.existsSync(m.from)) { fs.mkdirSync(path.dirname(m.from), { recursive: true }); move(m.to, m.from); back++; } }
    catch (e) { errors.push({ file: m.to, error: e.code || e.message }); }
  }
  return { back, errors };
}

module.exports = { organize, undo, matcher, resolveDir, fixHome, PRESETS };

// self-check: node organizer.js
if (require.main === module) {
  const assert = require('assert'), t = fs.mkdtempSync(path.join(os.tmpdir(), 'org-')), dl = path.join(t, 'dl'), old = Date.now() - 3600e3;
  fs.mkdirSync(dl);
  for (const n of ['a.PDF', 'plano.dwg', 'factura-01.txt', 'x.crdownload', 'nuevo.pdf', 'foto.jpg']) fs.writeFileSync(path.join(dl, n), n);
  for (const n of ['a.PDF', 'plano.dwg', 'factura-01.txt', 'x.crdownload', 'foto.jpg']) fs.utimesSync(path.join(dl, n), old / 1000, old / 1000);
  fs.mkdirSync(path.join(t, 'pdf')); fs.writeFileSync(path.join(t, 'pdf', 'a.PDF'), 'ya había uno');
  const rules = [{ match: 'factura*', from: [dl], to: path.join(t, 'facturas') }, { match: 'pdf, *.dwg', from: [dl], to: path.join(t, 'pdf') }, { match: 'jpg', from: [dl], to: path.join(t, 'img'), on: false }];
  assert.strictEqual(organize(rules, { dryRun: true }).moved.length, 3);
  const r = organize(rules);
  assert.deepStrictEqual(r.moved.map(m => path.basename(m.to)).sort(), ['a (2).PDF', 'factura-01.txt', 'plano.dwg']); // name clash kept both; fresh, partial and disabled skipped
  assert.ok(fs.existsSync(path.join(dl, 'nuevo.pdf')) && fs.existsSync(path.join(dl, 'foto.jpg')));
  assert.strictEqual(undo(r.moved).back, 3);
  assert.ok(fs.existsSync(path.join(dl, 'a.PDF')) && fs.existsSync(path.join(t, 'pdf', 'a.PDF')));
  assert.ok(resolveDir('Descargas/Instaladores').endsWith(path.join('Downloads', 'Instaladores')));
  assert.strictEqual(resolveDir('C:\\Users\\NoSuchUser9\\Downloads'), path.join(os.homedir(), 'Downloads'));
  fs.rmSync(t, { recursive: true, force: true });
  console.log('organizer ok');
}
