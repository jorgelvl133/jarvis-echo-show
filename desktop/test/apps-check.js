// Which work apps "abre X" will find, and whether the AutoCAD file search works: npx electron test/apps-check.js
const { app } = require('electron');
const tools = require('../tools');
const fs = require('fs'), path = require('path');
const base = p => p.split(/[\\/]/).pop();
app.whenReady().then(async () => {
  const r = await tools.run('search_files', { ext: 'dwg', limit: 3 }, {});
  console.log('dwg:', r.ok, (r.archivos || []).map(a => base(a.ruta) + ' (' + a.modificado + ')').join(' | ') || r.error || 'none');
  const roots = [path.join(process.env.ProgramData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'), path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs')];
  const names = [];
  const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.lnk$/i.test(e.name)) names.push(e.name.replace(/\.lnk$/i, '')); } };
  roots.forEach(x => { try { walk(x); } catch { /* missing */ } });
  console.log('apps found:', names.length);
  console.log('match:', ['autocad', 'revit', 'sketchup', 'chrome', 'claude', 'spotify', 'bambu', 'cura', 'prusa', 'orca', 'creality'].map(n => n + '=' + (names.find(x => x.toLowerCase().includes(n)) || '-')).join(' | '));
  app.quit();
});
