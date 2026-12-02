// Runs the harmless tools for real and prints a short report: npx electron test/tools-check.js
const { app } = require('electron');
const tools = require('../tools');
app.whenReady().then(async () => {
  const ctx = { confirm: async () => false, device: 'pc-test' };
  const out = {};
  const t = async (name, args) => { const t0 = Date.now(); const r = await tools.run(name, args, ctx); out[name] = { ms: Date.now() - t0, ok: r.ok, ...r }; };
  await t('search_files', { ext: 'dwg', limit: 3 });
  await t('search_files', { query: 'tesis', limit: 3 });
  await t('list_windows', {});
  await t('system_info', {});
  await t('screenshot', {});
  await t('run_command', { command: 'Get-Date', reason: 'prueba' }); // confirm() says no: must refuse
  await t('open_app', { name: 'zzzz programa que no existe' });
  out.screenshot.kb = out.screenshot._image ? Math.round(out.screenshot._image.length * .75 / 1024) : 0; delete out.screenshot._image;
  if (out.list_windows.ventanas) out.list_windows.ventanas = out.list_windows.ventanas.length + ' ventanas';
  for (const k of ['search_files']) if (out[k].archivos) out[k].archivos = out[k].archivos.map(a => a.ruta.replace(/^.*\\/, '…\\'));
  console.log(JSON.stringify({ declarations: tools.declarations.length, ...out }, null, 1));
  app.quit();
});
