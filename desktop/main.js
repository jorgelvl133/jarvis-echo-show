// Jarvis for the PC. A floating face (always at hand), a glass chat panel (Ctrl+Shift+Space), voice (Ctrl+Shift+J),
// tools to act on the PC (tools.js), activity tracking (tracker.js) and a live link to the cloud brain.
// The brain key lives only here, encrypted with Windows' own protection (safeStorage); the windows never see it.
const { app, BrowserWindow, Tray, Menu, globalShortcut, ipcMain, screen, dialog, safeStorage, session, nativeImage, Notification, shell, powerMonitor } = require('electron');
const path = require('path'), fs = require('fs'), os = require('os');
const tools = require('./tools');
const { Tracker } = require('./tracker');
const { EnergyMeter } = require('./energy');
const organizer = require('./organizer');
const backup = require('./backup');
const actlog = require('./actlog');
const docs = require('./docs');

const BRAIN = 'https://jarvis-brain.jorgelvl133.workers.dev';
const DEVICE = 'pc-' + os.hostname().toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 20);
const HOTKEY = 'CommandOrControl+Shift+Space', VOICEKEY = 'CommandOrControl+Shift+J', DASHKEY = 'CommandOrControl+Shift+D';

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }
app.setAppUserModelId('com.jarvis.desktop');

const userFile = n => path.join(app.getPath('userData'), n);
const settings = Object.assign({ bubble: true, paused: false, autostart: true, exclude: ['keepass', 'bitwarden', '1password', 'banco', 'bcp', 'interbank'], bubblePos: null },
  readJSON(userFile('settings.json')));
const log = actlog.create(userFile('registro')); // what Jarvis did here, in the userData folder (registro)
function readJSON(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return {}; } }
function saveSettings() { fs.mkdirSync(app.getPath('userData'), { recursive: true }); fs.writeFileSync(userFile('settings.json'), JSON.stringify(settings, null, 2)); }

/* ---------- the brain key (encrypted at rest) ---------- */
let KEY = '';
function loadKey() {
  try { const b = fs.readFileSync(userFile('key.bin')); KEY = safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(b) : b.toString(); } catch { KEY = ''; }
}
function storeKey(k) {
  KEY = k; fs.mkdirSync(app.getPath('userData'), { recursive: true });
  fs.writeFileSync(userFile('key.bin'), safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(k) : Buffer.from(k));
}
async function claim(code) {
  const r = await fetch(BRAIN + '/api/pair/claim', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: String(code).trim(), device: DEVICE }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.key) throw new Error(j.error || 'no se pudo vincular');
  storeKey(j.key); onPaired();
}

async function api(p, body) {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 60000);
  try {
    const r = await fetch(BRAIN + p, { method: body ? 'POST' : 'GET', signal: ctl.signal, headers: { Authorization: 'Bearer ' + KEY, 'X-Device': DEVICE, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    // only a key the brain says was cut off is forgotten: a hiccup must never make you pair again
    if (r.status === 401 && j.error === 'revoked') { KEY = ''; try { fs.unlinkSync(userFile('key.bin')); } catch {} send('state', state()); throw new Error('Este equipo ya no está vinculado'); }
    if (r.status === 401) throw new Error('el cerebro no aceptó la clave');
    if (!r.ok) throw new Error(j.error || 'cerebro ' + r.status);
    return j;
  } finally { clearTimeout(t); }
}

/* ---------- windows ---------- */
let bubble, panel, tray, dash;
const send = (ch, data) => { for (const w of [bubble, panel, dash]) if (w && !w.isDestroyed()) w.webContents.send(ch, data); };
const state = () => ({ paired: !!KEY, paused: settings.paused, device: DEVICE, live, hotkey: 'Ctrl+Shift+Espacio', voicekey: 'Ctrl+Shift+J' });

function createBubble() {
  const wa = screen.getPrimaryDisplay().workArea, size = 132;
  if (settings.bubbleV !== 2) { settings.bubblePos = null; settings.bubbleV = 2; saveSettings(); } // v0.3: smaller face, back to the corner once
  const pos = settings.bubblePos || { x: wa.x + wa.width - size - 6, y: wa.y + wa.height - size - 6 };
  bubble = new BrowserWindow({ width: size, height: size, x: pos.x, y: pos.y, frame: false, transparent: true, resizable: false, skipTaskbar: true,
    alwaysOnTop: true, hasShadow: false, focusable: false, show: false, webPreferences: { preload: path.join(__dirname, 'preload.js') } });
  bubble.setAlwaysOnTop(true, 'floating');
  bubble.loadFile(path.join(__dirname, 'renderer', 'bubble.html'));
  bubble.once('ready-to-show', () => { if (settings.bubble) bubble.showInactive(); });
}

// The chat panel is made on first use and let go after 10 minutes hidden (~80 MB back); its history reloads from the brain.
let panelReady = null, panelIdle;
const panelOpen = () => panel && !panel.isDestroyed();
function createPanel() {
  panel = new BrowserWindow({ width: 440, height: 660, frame: false, show: false, skipTaskbar: false, resizable: true, minWidth: 360, minHeight: 420,
    backgroundColor: '#00000000', backgroundMaterial: 'acrylic', title: 'Jarvis', icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js') } });
  panelReady = new Promise(res => panel.webContents.once('did-finish-load', res));
  panel.loadFile(path.join(__dirname, 'renderer', 'panel.html'));
  panel.on('close', e => { if (!app.isQuitting) { e.preventDefault(); panel.hide(); } });
  panel.on('hide', () => { clearTimeout(panelIdle); panelIdle = setTimeout(() => { if (panelOpen() && !panel.isVisible() && !busy) panel.destroy(); }, 10 * 60000); });
  panel.on('show', () => clearTimeout(panelIdle));
  panel.on('closed', () => { panel = null; });
}
/** Run fn once the panel exists and its page is loaded. */
async function withPanel(fn) { if (!panelOpen()) createPanel(); await panelReady; if (panelOpen()) fn(); }

/** The dashboard: time, efficiency, projects, tasks, focus, insights and power, in a big glass window. */
function showDashboard() {
  if (dash && !dash.isDestroyed()) { if (dash.isMinimized()) dash.restore(); dash.show(); dash.focus(); return; }
  const wa = screen.getPrimaryDisplay().workArea;
  dash = new BrowserWindow({ width: Math.min(1280, wa.width - 80), height: Math.min(820, wa.height - 60), minWidth: 900, minHeight: 600, frame: false, show: false,
    backgroundColor: '#00000000', backgroundMaterial: 'acrylic', title: 'Jarvis · Panel', icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js') } });
  dash.loadFile(path.join(__dirname, 'renderer', 'dashboard.html'));
  dash.once('ready-to-show', () => dash.show());
  dash.on('closed', () => { dash = null; }); // closed, not hidden: it costs nothing while you don't look at it
}

function placePanel() {
  const b = bubble.getBounds(), d = screen.getDisplayMatching(b).workArea, [w, h] = panel.getSize();
  const x = Math.min(Math.max(d.x + 8, b.x + b.width - w), d.x + d.width - w - 8);
  const y = b.y - h - 8 >= d.y ? b.y - h - 8 : Math.min(b.y + b.height + 8, d.y + d.height - h - 8);
  panel.setPosition(Math.round(x), Math.round(y));
}
function showPanel(focusInput = true, then) {
  return withPanel(() => { if (!panel.isVisible()) placePanel(); panel.show(); panel.focus(); if (focusInput) send('focus-input'); if (then) then(); });
}
function togglePanel() { if (panelOpen() && panel.isVisible() && panel.isFocused()) panel.hide(); else showPanel(); }

function buildTray() {
  const img = nativeImage.createFromPath(path.join(__dirname, 'assets', 'tray.png'));
  tray = tray || new Tray(img);
  tray.setToolTip('Jarvis');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Hablar con Jarvis   (Ctrl+Shift+Espacio)', click: () => showPanel() },
    { label: 'Dictar a Jarvis   (Ctrl+Shift+J)', click: () => startVoice() },
    { label: 'Panel: tiempo, tareas y enfoque   (Ctrl+Shift+D)', click: () => showDashboard() },
    { type: 'separator' },
    { label: 'Bloquear', click: () => doPower('lock') },
    { label: 'Suspender', click: () => doPower('sleep') },
    { label: 'Reiniciar (30 s)', click: () => doPower('restart') },
    { label: 'Apagar (30 s)', click: () => doPower('shutdown') },
    { label: 'Cancelar apagado', click: () => doPower('cancel') },
    { type: 'separator' },
    { label: 'Cara flotante', type: 'checkbox', checked: settings.bubble, click: m => { settings.bubble = m.checked; saveSettings(); m.checked ? bubble.showInactive() : bubble.hide(); } },
    { label: 'Registrar mi actividad', type: 'checkbox', checked: !settings.paused, click: m => { settings.paused = !m.checked; saveSettings(); tracker.setPaused(settings.paused); send('state', state()); } },
    { label: 'Iniciar con Windows', type: 'checkbox', checked: settings.autostart, enabled: app.isPackaged, click: m => { settings.autostart = m.checked; saveSettings(); applyAutostart(); } },
    { label: 'Abrir Jarvis en la web', click: () => shell.openExternal(BRAIN) },
    { type: 'separator' },
    { label: 'Salir', click: () => { app.isQuitting = true; app.quit(); } },
  ]));
  tray.on('click', () => togglePanel());
}
function applyAutostart() { if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: settings.autostart, args: ['--hidden'] }); }

/* ---------- the agent: Jarvis acts on the PC ---------- */
const newId = p => p + '-' + require('crypto').randomUUID();
/* ---------- power and focus (shared by the tools, the dashboard, the tray and remote orders) ---------- */
let pendingPower = null;
async function doPower(action, from) {
  const r = await tools.power(action);
  log.add({ from: from || 'panel', tool: 'power', args: { action }, ok: r.ok !== false, error: r.error });
  pendingPower = action === 'shutdown' || action === 'restart' ? { action, at: Date.now() + 30000 } : action === 'cancel' ? null : pendingPower;
  const word = { shutdown: 'Apago la PC en 30 segundos', restart: 'Reinicio la PC en 30 segundos', sleep: 'Suspendo la PC', lock: 'PC bloqueada', cancel: 'Apagado cancelado' }[action] || 'Listo';
  send('power', { pending: pendingPower, action, word });
  if (from) new Notification({ title: 'Jarvis', body: word + ' (pedido desde ' + (from.startsWith('echo') ? 'el Echo' : from.startsWith('phone') ? 'el celular' : from) + ')' }).show();
  return { ...r, word };
}

let focus = null, focusTimer = null;
const focusState = () => focus ? { ...focus, left: Math.max(0, focus.end - Date.now()) } : null;
const focusApi = {
  start(minutes, label) {
    if (focus) this.stop(false);
    const now = Date.now(); focus = { label, start: now, end: now + minutes * 60000, planned: minutes * 60 };
    focusTimer = setTimeout(() => this.stop(true), minutes * 60000);
    send('focus', focusState()); send('mood', 'happy');
    return { ok: true, minutes, label, endsAt: new Date(focus.end).toLocaleTimeString('es-PE', { hour: '2-digit', minute: '2-digit' }) };
  },
  stop(completed = false) {
    if (!focus) return { ok: false, error: 'no hay enfoque en curso' };
    clearTimeout(focusTimer);
    const f = focus, end = Math.min(Date.now(), f.end); focus = null;
    send('focus', null);
    if (end - f.start > 60000) api('/api/focus', { label: f.label, start: f.start, end, planned: f.planned, completed }).catch(() => {});
    if (completed) { new Notification({ title: 'Jarvis', body: 'Terminó tu bloque de enfoque' + (f.label ? ' (' + f.label + ')' : '') + '. Tómate 5 minutos.' }).show(); send('mood', 'happy'); }
    return { ok: true, minutes: Math.round((end - f.start) / 60000), completed };
  },
};

/* ---------- the file organizer: your rules, every N days when the PC starts (and on demand) ---------- */
const org = () => (settings.organizer = Object.assign({ rules: [], everyDays: 2, lastRun: 0, lastLog: [], lastCount: 0 }, settings.organizer));
function orgState() { const o = org(); return { rules: o.rules, everyDays: o.everyDays, lastRun: o.lastRun, lastCount: o.lastCount, canUndo: o.lastLog.length > 0, presets: organizer.PRESETS }; }
function runOrganizer(auto) {
  const o = org(), r = organizer.organize(o.rules);
  if (auto) log.add({ from: 'automático', tool: 'organize_files', args: { action: 'run', movidos: r.moved.length }, ok: !r.errors.length });
  o.lastRun = Date.now();
  if (r.moved.length) { o.lastLog = r.moved; o.lastCount = r.moved.length; }
  saveSettings();
  if (r.moved.length || !auto) new Notification({ title: 'Jarvis', body: r.moved.length ? `Ordené ${r.moved.length} archivo${r.moved.length > 1 ? 's' : ''}. Desde el panel (Ctrl+Shift+D) puedes deshacerlo.` : 'Todo estaba en orden.' }).show();
  send('organizer', orgState());
  return { ok: true, movidos: r.moved.length, ejemplos: r.moved.slice(0, 15).map(m => path.basename(m.from) + ' -> ' + path.dirname(m.to)), errores: r.errors.slice(0, 5) };
}
function organizerDue() { const o = org(); if (o.rules.some(r => r.on !== false) && Date.now() - o.lastRun >= o.everyDays * 86400e3 - 3600e3) runOrganizer(true); }
/** One entry point for the dashboard and for Jarvis's organize_files tool. */
function organizerApi(a = {}) {
  const o = org();
  switch (a.action) {
    case 'run': return runOrganizer(false);
    case 'preview': { const r = organizer.organize(o.rules, { dryRun: true }); return { ok: true, moveria: r.moved.length, lista: r.moved.slice(0, 40).map(m => ({ archivo: path.basename(m.from), a: path.dirname(m.to), regla: m.rule })) }; }
    case 'undo': { const r = organizer.undo(o.lastLog); o.lastLog = []; o.lastCount = 0; saveSettings(); send('organizer', orgState()); return { ok: true, devueltos: r.back, errores: r.errors.slice(0, 5) }; }
    case 'add_rule': {
      if (!a.match || !a.to) return { ok: false, error: 'faltan match y to' };
      const rule = { match: String(a.match), from: (a.from && a.from.length ? a.from : ['Descargas']).map(String), to: String(a.to), on: true };
      if (a.name) rule.name = String(a.name);
      o.rules.push(rule); saveSettings(); send('organizer', orgState()); return { ok: true, regla: rule, total: o.rules.length };
    }
    case 'remove_rule': { const [x] = o.rules.splice(a.index | 0, 1); saveSettings(); send('organizer', orgState()); return x ? { ok: true, quitada: x } : { ok: false, error: 'no existe esa regla' }; }
    case 'set_days': o.everyDays = Math.min(30, Math.max(0.5, Number(a.every_days) || 2)); saveSettings(); send('organizer', orgState()); return { ok: true, cadaDias: o.everyDays };
    case 'save': o.rules = (Array.isArray(a.rules) ? a.rules : []).slice(0, 50).map(r => ({ name: r.name ? String(r.name) : undefined, match: String(r.match || ''), from: [].concat(r.from || []).map(String).filter(Boolean), to: String(r.to || ''), on: r.on !== false }));
      if (a.everyDays) o.everyDays = Math.min(30, Math.max(0.5, Number(a.everyDays))); saveSettings(); return orgState();
    default: return { ok: true, cadaDias: o.everyDays, ultimaVez: o.lastRun ? new Date(o.lastRun).toLocaleString('es-PE') : 'nunca', reglas: o.rules.map((r, i) => ({ index: i, ...r })) };
  }
}

/* ---------- your documents, readable by Jarvis from any device (docs.js); re-read every few hours, only what changed ---------- */
// the same object every time: a run in progress keeps a reference to it and saves into it at the end
const docsCfg = () => {
  const d = settings.docs ||= {};
  for (const [k, v] of Object.entries({ folders: [], exclude: ['notas txt', 'portable', 'crack'], everyHours: 6, last: 0, result: null })) if (d[k] === undefined) d[k] = v;
  return d;
};
let docsRun = null, docsProgress = null;
function docsState() { const d = docsCfg(); return { folders: d.folders, exclude: d.exclude, last: d.last, result: d.result, running: !!docsRun, progress: docsProgress }; }
function runDocs(auto) {
  if (docsRun) return docsRun;
  const d = docsCfg();
  docsRun = docs.sync({ folders: d.folders, exclude: d.exclude, api, onProgress: p => { docsProgress = p; send('docs', docsState()); } })
    .then(r => {
      d.last = Date.now(); d.result = { ...r, noText: r.noText.slice(0, 30), errors: r.errors.slice(0, 10) }; saveSettings();
      if (auto && (r.sent || r.removed)) log.add({ from: 'automático', tool: 'my_documents', args: { action: 'update', leidos: r.sent, quitados: r.removed }, ok: !r.errors.length });
      return r;
    })
    .finally(() => { docsRun = null; docsProgress = null; send('docs', docsState()); });
  send('docs', docsState());
  return docsRun;
}
function docsDue() { const d = docsCfg(); if (KEY && d.folders.length && Date.now() - d.last >= d.everyHours * 3600e3 - 600e3) runDocs(true).catch(e => console.warn('docs', e.message)); }
/** One entry point for the dashboard and for Jarvis's my_documents tool. */
async function docsApi(a = {}) {
  const d = docsCfg(), changed = () => { saveSettings(); send('docs', docsState()); };
  switch (a.action) {
    case 'update': { const r = await runDocs(false); return { ok: true, archivos: r.files, leidosAhora: r.sent, pasajes: r.chunks, quitados: r.removed, sinTexto: r.noText.slice(0, 10), errores: r.errors.slice(0, 5) }; }
    case 'add_folder': {
      const f = organizer.resolveDir(a.folder);
      try { if (!fs.statSync(f).isDirectory()) throw 0; } catch { return { ok: false, error: 'no existe esa carpeta: ' + f }; }
      if (!d.folders.some(x => x.toLowerCase() === f.toLowerCase())) d.folders.push(f);
      changed(); runDocs(false).catch(() => {}); return { ok: true, carpetas: d.folders, nota: 'la estoy leyendo ahora' };
    }
    case 'remove_folder': {
      const q = String(a.folder || '').toLowerCase(), i = Number.isInteger(a.index) ? a.index : d.folders.findIndex(x => x.toLowerCase().includes(q));
      if (!q && !Number.isInteger(a.index) || i < 0 || i >= d.folders.length) return { ok: false, error: 'no tengo esa carpeta', carpetas: d.folders };
      const [x] = d.folders.splice(i, 1); changed(); runDocs(false).catch(() => {}); return { ok: true, quitada: x, nota: 'olvido sus documentos' };
    }
    case 'exclude': if (a.word) d.exclude.push(String(a.word).toLowerCase()); changed(); runDocs(false).catch(() => {}); return { ok: true, excluir: d.exclude };
    case 'save':
      d.folders = [].concat(a.folders || d.folders).map(String).filter(Boolean).slice(0, 40);
      d.exclude = [].concat(a.exclude || d.exclude).map(s => String(s).trim().toLowerCase()).filter(Boolean).slice(0, 60);
      changed(); return docsState();
    default: {
      const b = await api('/api/docs').catch(() => null);
      return { ok: true, carpetas: d.folders, excluir: d.exclude, ultimaVez: d.last ? new Date(d.last).toLocaleString('es-PE') : 'nunca', leyendoAhora: !!docsRun,
        ...(b && { archivos: b.files.length, pasajes: b.chunks, pendientesDeVectorizar: b.pending, lista: b.files.slice(0, 60).map(f => f.name) }),
        sinTexto: (d.result && d.result.noText) || [] };
    }
  }
}

/* ---------- this PC's network card, so the Echo can wake it (Wake-on-LAN) ---------- */
function pickNic() {
  const all = Object.entries(os.networkInterfaces()).flatMap(([name, list]) => list.map(x => ({ name, ...x })))
    .filter(x => x.family === 'IPv4' && !x.internal && x.mac && x.mac !== '00:00:00:00:00:00' && !/vethernet|virtual|vmware|vbox|hyper-v|loopback|tailscale|zerotier|wsl/i.test(x.name));
  const nic = all.find(x => /ethernet/i.test(x.name)) || all[0];
  if (!nic) return null;
  const ip = nic.address.split('.').map(Number), mask = nic.netmask.split('.').map(Number);
  return { mac: nic.mac.toUpperCase().replace(/:/g, '-'), ip: nic.address, broadcast: ip.map((b, i) => (b | (~mask[i] & 255))).join('.'), wired: /ethernet/i.test(nic.name), name: os.hostname() };
}
function reportNetwork() {
  const value = pickNic();
  if (!value || JSON.stringify(value) === JSON.stringify(settings.lastNet)) return;
  ctx.sync('settings', { id: 'pc', value }).then(() => { settings.lastNet = value; saveSettings(); }).catch(() => {});
}

const ctx = {
  device: DEVICE, api, id: newId, focus: focusApi, organizer: organizerApi, docs: docsApi, docFolders: () => docsCfg().folders,
  sync: (table, row) => api('/api/sync', { changes: { [table]: [{ ...row, updated: Date.now() }] } }),
  async confirm(title, detail) {
    const shown = panelOpen() && panel.isVisible(); if (shown) panel.focus();
    const r = await dialog.showMessageBox(shown ? panel : null, { type: 'question', buttons: ['Permitir', 'Cancelar'], defaultId: 1, cancelId: 1, title: 'Jarvis', message: title, detail, noLink: true });
    return r.response === 0;
  },
};
const LABELS = { open_app: 'Abriendo programa', open_path: 'Abriendo', open_url: 'Abriendo web', search_files: 'Buscando archivos', screenshot: 'Mirando tu pantalla',
  media: 'Música/volumen', list_windows: 'Revisando ventanas', focus_window: 'Cambiando de ventana', close_window: 'Cerrando ventanas', clipboard_read: 'Leyendo portapapeles',
  clipboard_write: 'Copiando', lock_pc: 'Bloqueando la PC', notify: 'Notificando', system_info: 'Revisando la PC', run_command: 'Comando', add_task: 'Anotando tarea',
  remember: 'Recordando', create_reminder: 'Creando recordatorio', say_on_echo: 'Hablando en el Echo', activity_report: 'Revisando tu actividad',
  power: 'Energía de la PC', get_analytics: 'Revisando tu analítica', set_goal: 'Fijando meta', start_focus: 'Modo enfoque',
  list_folder: 'Revisando carpeta', read_file: 'Leyendo archivo', write_file: 'Escribiendo archivo', move_files: 'Moviendo archivos', delete_files: 'A la Papelera',
  make_folder: 'Creando carpeta', press_keys: 'Teclado', type_text: 'Escribiendo', mouse: 'Mouse', window: 'Ventana', set_volume: 'Volumen',
  open_settings: 'Configuración', kill_process: 'Cerrando programa', web_search: 'Buscando en internet', organize_files: 'Ordenando archivos',
  my_documents: 'Leyendo tus documentos' };

let busy = false;
async function ask({ text = '', audio = null, withScreen = false, from = 'pc' }) {
  if (!KEY) throw new Error('Primero vincula este equipo');
  busy = true; send('mood', 'thinking');
  try {
    const body = { text, tools: tools.declarations, context: `Windows, usuario ${os.userInfo().username}, carpeta personal ${os.homedir()} (Escritorio, Documentos, Descargas, Imágenes están ahí). Equipo ${os.hostname()}.` };
    if (audio) { body.audio = audio; body.audioType = 'audio/wav'; }
    if (withScreen) { send('tool', { label: LABELS.screenshot }); const s = await tools.run('screenshot', {}, ctx); if (s._image) body.image = s._image; log.add({ from, tool: 'screenshot', args: {}, ok: !!s._image }); }
    let r = await api('/api/agent', body);
    while (r.calls) {
      const results = [];
      for (const c of r.calls) {
        send('tool', { name: c.name, label: LABELS[c.name] || c.name, args: c.args });
        console.log('TOOL ' + c.name + ' ' + JSON.stringify(c.args));
        const out = await tools.run(c.name, c.args, ctx);
        log.add({ from, tool: c.name, args: c.args, ok: out.ok !== false, error: out.error ? String(out.error).slice(0, 200) : undefined });
        const image = out._image; delete out._image;
        results.push({ name: c.name, response: out, image });
      }
      r = await api('/api/agent', { session: r.session, results });
    }
    send('mood', 'happy'); setTimeout(() => !busy && send('mood', 'idle'), 1600);
    return { reply: r.reply || '' };
  } catch (e) { send('mood', 'confused'); setTimeout(() => !busy && send('mood', 'idle'), 2000); throw e; }
  finally { busy = false; }
}
function startVoice() { showPanel(false, () => send('voice-start')); }

/* ---------- live link to the brain ---------- */
let ws = null, live = false, wsTimer;
function connect() {
  if (!KEY) return;
  clearTimeout(wsTimer);
  try { ws = new WebSocket(BRAIN.replace(/^http/, 'ws') + '/api/ws?device=' + DEVICE, ['jarvis', KEY]); } catch { wsTimer = setTimeout(connect, 10000); return; }
  ws.onopen = () => {
    live = true; send('state', state());
    if (down.warned) new Notification({ title: 'Jarvis', body: 'Ya volví a conectarme con mi cerebro.' }).show();
    down.since = 0; down.warned = false;
  };
  ws.onmessage = e => {
    let m; try { m = JSON.parse(e.data); } catch { return; }
    if (m.type === 'say' && m.from !== DEVICE && ['pc', 'all', DEVICE].includes(m.to)) { withPanel(() => send('say', m.text)); new Notification({ title: 'Jarvis', body: m.text }).show(); }
    else if (m.type === 'pc-ask' && m.from !== DEVICE) { // "Jarvis, abre AutoCAD en la PC" said to the Echo
      const to = String(m.from || '').startsWith('echo') ? 'echo' : m.from;
      send('tool', { label: 'Pedido desde el ' + (to === 'echo' ? 'Echo' : 'celular'), args: { name: m.text } });
      ask({ text: m.text, from: m.from || 'otro equipo' }).then(r => api('/api/say', { text: r.reply, to }))
        .catch(e => api('/api/say', { text: 'Tu PC no pudo hacerlo: ' + e.message, to }).catch(() => {}));
    }
    else if (m.type === 'pc-power' && m.from !== DEVICE) { // "apaga la PC" from the Echo, the phone or the web
      const to = String(m.from || '').startsWith('echo') ? 'echo' : m.from;
      doPower(m.action, m.from || 'otro equipo').then(r => api('/api/say', { text: r.word + '.', to })).catch(() => {});
    }
    else if (m.type === 'nudge' && m.to === 'pc' && (!focus || String(m.id).startsWith('cal:'))) { // a notice from the brain; a focus block only lets the calendar through
      new Notification({ title: 'Jarvis', body: m.text }).show();
      send('mood', 'confused'); setTimeout(() => !busy && send('mood', 'idle'), 2500);
    }
    else if (m.type === 'health' && m.to === 'pc') { new Notification({ title: m.ok ? 'Jarvis' : 'Jarvis: atención', body: m.text }).show(); send('data-changed'); }
    else if (m.type === 'messages' && m.from !== DEVICE) send('history-changed');
    else if ((m.type === 'analytics' || m.type === 'changes') && m.from !== DEVICE) send('data-changed');
  };
  ws.onclose = () => { live = false; down.since ||= Date.now(); send('state', state()); wsTimer = setTimeout(connect, 5000); };
  ws.onerror = () => {};
}
setInterval(() => { if (ws && ws.readyState === 1) ws.send('{"type":"ping"}'); }, 25000);
// the brain out of reach for 3 minutes: say so once (and whether it's the internet), and again when it's back
const down = { since: 0, warned: false };
setInterval(async () => {
  if (!KEY || live || !down.since || down.warned || Date.now() - down.since < 3 * 60000) return;
  down.warned = true;
  const net = await fetch('https://www.google.com/generate_204', { signal: AbortSignal.timeout(5000) }).then(() => true, () => false);
  new Notification({ title: 'Jarvis: atención', body: net ? 'No puedo conectarme con mi cerebro (Cloudflare). Sigo intentando; el Echo puede estar sin respuestas.'
    : 'Esta PC se quedó sin internet: no llego a mi cerebro. Sigo intentando.' }).show();
}, 30000);

/* ---------- backups on this PC's disk (see backup.js) ---------- */
async function backupDue() {
  try {
    const r = await backup.run({ exportAll: () => api('/api/export') });
    if (!r.made && !r.folded.length) return;
    if (r.fallback) new Notification({ title: 'Jarvis', body: 'No encontré el disco E:, guardé el respaldo en ' + r.dir }).show();
    await api('/api/status', { backup: { ok: true, file: path.basename(r.file), bytes: r.bytes } }).catch(() => {});
  } catch (e) {
    console.warn('backup', e.message);
    // offline, the "no llego a mi cerebro" notice already said it
    if (live) new Notification({ title: 'Jarvis: atención', body: 'No pude hacer el respaldo de hoy: ' + e.message }).show();
    api('/api/status', { backup: { ok: false, error: e.message } }).catch(() => {});
  }
}

/* ---------- activity ---------- */
const tracker = new Tracker({ send: body => api('/api/activity', body.now ? { ...body, now: { ...body.now, idle: powerMonitor.getSystemIdleTime() } } : body), exclude: settings.exclude });
let meter = null;
function onPaired() {
  send('state', state()); connect(); tracker.setPaused(settings.paused); tracker.start(); reportNetwork(); setInterval(reportNetwork, 30 * 60000);
  setTimeout(backupDue, 120000); setInterval(backupDue, 6 * 3600e3); // once a day; checked every 6 h in case the PC stays on
  setTimeout(docsDue, 180000); setInterval(docsDue, 3600e3); // documents: 3 min after start, then whenever they're older than everyHours
  if (!meter) { meter = new EnergyMeter({ send: body => api('/api/energy', body), idleState: s => powerMonitor.getSystemIdleState(s), config: settings.energy || {} }); meter.start(); }
}

/* ---------- IPC from the windows ---------- */
ipcMain.handle('ask', (_e, a) => ask(a || {}));
ipcMain.handle('pair', (_e, code) => claim(code));
ipcMain.handle('state', () => state());
ipcMain.handle('history', () => api('/api/messages?limit=60'));
ipcMain.handle('cursor', () => { const c = screen.getCursorScreenPoint(), b = bubble.getBounds(); return { x: c.x - (b.x + b.width / 2), y: c.y - (b.y + b.height / 2) }; });
ipcMain.on('bubble-move', (_e, { dx, dy }) => { const [x, y] = bubble.getPosition(); bubble.setPosition(x + Math.round(dx), y + Math.round(dy)); });
ipcMain.on('bubble-moved', () => { const [x, y] = bubble.getPosition(); settings.bubblePos = { x, y }; saveSettings(); });
ipcMain.on('bubble-click', () => togglePanel());
ipcMain.on('bubble-menu', () => tray.popUpContextMenu());
ipcMain.on('panel-hide', () => { if (panelOpen()) panel.hide(); });
ipcMain.on('mood', (_e, m) => send('mood', m)); // the panel tells the face it's listening / speaking
// the dashboard reads the brain through here (only these calls: the page never sees the key)
const BRAIN_OK = /^\/api\/(analytics|insights|sync|focus|wake-pc|activity\/summary|status)(\?|$)/;
ipcMain.handle('brain', (_e, p, body) => { if (!BRAIN_OK.test(String(p))) throw new Error('no permitido'); return api(p, body); });
ipcMain.handle('power', (_e, a) => doPower(String(a)));
ipcMain.handle('focus', (_e, a) => a && a.action === 'start' ? focusApi.start(Math.min(180, Math.max(1, a.minutes | 0)), String(a.label || '')) : a && a.action === 'stop' ? focusApi.stop(false) : focusState());
ipcMain.on('open-dashboard', () => showDashboard());
ipcMain.handle('energy', () => meter ? meter.state() : null);
ipcMain.handle('actlog', () => log.recent(150).map(e => ({ ...e, label: LABELS[e.tool] || e.tool })));
ipcMain.on('actlog-open', () => { fs.mkdirSync(log.dir, { recursive: true }); shell.openPath(log.dir); });
ipcMain.handle('organizer', (_e, a) => a && a.action ? organizerApi(a) : orgState());
ipcMain.handle('docs', (_e, a) => a && a.action ? docsApi(a) : docsState());
ipcMain.handle('pick-folder', async () => { const r = await dialog.showOpenDialog(dash || null, { properties: ['openDirectory', 'createDirectory'], title: 'Elige la carpeta' }); return r.canceled ? null : r.filePaths[0]; });
ipcMain.on('dash-hide', () => dash && dash.close());
ipcMain.on('dash-min', () => dash && dash.minimize());
ipcMain.on('chat', (_e, text) => showPanel(false, () => send('chat', String(text)))); // "ask Jarvis about this" from the dashboard

app.whenReady().then(() => {
  log.prune();
  // the panel records your voice: allow the microphone for our own pages only
  session.defaultSession.setPermissionRequestHandler((wc, perm, cb) => cb(perm === 'media' && wc.getURL().startsWith('file://')));
  session.defaultSession.setPermissionCheckHandler((wc, perm) => perm === 'media');
  loadKey();
  createBubble(); buildTray(); applyAutostart();
  globalShortcut.register(HOTKEY, togglePanel);
  globalShortcut.register(VOICEKEY, startVoice);
  globalShortcut.register(DASHKEY, showDashboard);
  if (process.argv.includes('--dashboard')) showDashboard();
  setTimeout(organizerDue, 90000); setInterval(organizerDue, 3 * 3600e3); // tidy up a minute and a half after the PC starts
  powerMonitor.on('suspend', () => meter && meter.flush());
  powerMonitor.on('resume', () => { if (meter) meter.resume(); if (down.since) down.since = Date.now(); }); // asleep isn't "brain down"
  // test hook: --shot=file.png saves the dashboard as you'd see it
  const shot = process.argv.find(a => a.startsWith('--shot='));
  if (shot) { showDashboard(); setTimeout(async () => { if (process.argv.includes('--scroll')) { await dash.webContents.executeJavaScript("document.querySelector('main').scrollTop = 1e9"); await new Promise(r => setTimeout(r, 400)); }
    fs.writeFileSync(shot.slice(7), (await dash.webContents.capturePage()).toPNG()); console.log('SHOT-OK'); }, 9000); }
  const pair = process.argv.find(a => a.startsWith('--pair='));
  if (pair && !KEY) claim(pair.slice(7)).catch(e => dialog.showErrorBox('Jarvis', 'No se pudo vincular: ' + e.message));
  if (KEY) onPaired();
  else showPanel();
  // test hook: jarvis.exe --ask="..." prints what Jarvis did and answered (used to check the agent without clicking)
  const testAsk = process.argv.find(a => a.startsWith('--ask='));
  if (testAsk) setTimeout(async () => {
    const t0 = Date.now();
    try { const r = await ask({ text: testAsk.slice(6), withScreen: process.argv.includes('--screen') }); console.log('ASK-RESULT ' + JSON.stringify({ ms: Date.now() - t0, reply: r.reply })); }
    catch (e) { console.log('ASK-RESULT ' + JSON.stringify({ error: e.message })); }
  }, 4000);
});
app.on('second-instance', () => showPanel());
app.on('will-quit', () => { globalShortcut.unregisterAll(); tracker.stop(); if (meter) meter.stop(); });
app.on('window-all-closed', () => { /* keep living in the tray */ });
