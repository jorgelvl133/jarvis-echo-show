// Jarvis for the PC. A floating face (always at hand), a glass chat panel (Ctrl+Shift+Space), voice (Ctrl+Shift+J),
// tools to act on the PC (tools.js), activity tracking (tracker.js) and a live link to the cloud brain.
// The brain key lives only here, encrypted with Windows' own protection (safeStorage); the windows never see it.
const { app, BrowserWindow, Tray, Menu, globalShortcut, ipcMain, screen, dialog, safeStorage, session, nativeImage, Notification, shell } = require('electron');
const path = require('path'), fs = require('fs'), os = require('os');
const tools = require('./tools');
const { Tracker } = require('./tracker');

const BRAIN = 'https://jarvis-brain.jorgelvl133.workers.dev';
const DEVICE = 'pc-' + os.hostname().toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 20);
const HOTKEY = 'CommandOrControl+Shift+Space', VOICEKEY = 'CommandOrControl+Shift+J';

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }
app.setAppUserModelId('com.jarvis.desktop');

const userFile = n => path.join(app.getPath('userData'), n);
const settings = Object.assign({ bubble: true, paused: false, autostart: true, exclude: ['keepass', 'bitwarden', '1password', 'banco', 'bcp', 'interbank'], bubblePos: null },
  readJSON(userFile('settings.json')));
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
    if (r.status === 401) { KEY = ''; try { fs.unlinkSync(userFile('key.bin')); } catch {} send('state', state()); throw new Error('Este equipo ya no está vinculado'); }
    if (!r.ok) throw new Error(j.error || 'cerebro ' + r.status);
    return j;
  } finally { clearTimeout(t); }
}

/* ---------- windows ---------- */
let bubble, panel, tray;
const send = (ch, data) => { for (const w of [bubble, panel]) if (w && !w.isDestroyed()) w.webContents.send(ch, data); };
const state = () => ({ paired: !!KEY, paused: settings.paused, device: DEVICE, live, hotkey: 'Ctrl+Shift+Espacio', voicekey: 'Ctrl+Shift+J' });

function createBubble() {
  const wa = screen.getPrimaryDisplay().workArea, size = 132;
  const pos = settings.bubblePos || { x: wa.x + wa.width - size - 24, y: wa.y + wa.height - size - 24 };
  bubble = new BrowserWindow({ width: size, height: size, x: pos.x, y: pos.y, frame: false, transparent: true, resizable: false, skipTaskbar: true,
    alwaysOnTop: true, hasShadow: false, focusable: false, show: false, webPreferences: { preload: path.join(__dirname, 'preload.js') } });
  bubble.setAlwaysOnTop(true, 'floating');
  bubble.loadFile(path.join(__dirname, 'renderer', 'bubble.html'));
  bubble.once('ready-to-show', () => { if (settings.bubble) bubble.showInactive(); });
}

function createPanel() {
  panel = new BrowserWindow({ width: 440, height: 660, frame: false, show: false, skipTaskbar: false, resizable: true, minWidth: 360, minHeight: 420,
    backgroundColor: '#00000000', backgroundMaterial: 'acrylic', title: 'Jarvis', icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js') } });
  panel.loadFile(path.join(__dirname, 'renderer', 'panel.html'));
  panel.on('close', e => { if (!app.isQuitting) { e.preventDefault(); panel.hide(); } });
}

function placePanel() {
  const b = bubble.getBounds(), d = screen.getDisplayMatching(b).workArea, [w, h] = panel.getSize();
  const x = Math.min(Math.max(d.x + 8, b.x + b.width - w), d.x + d.width - w - 8);
  const y = b.y - h - 8 >= d.y ? b.y - h - 8 : Math.min(b.y + b.height + 8, d.y + d.height - h - 8);
  panel.setPosition(Math.round(x), Math.round(y));
}
function showPanel(focusInput = true) { if (!panel.isVisible()) placePanel(); panel.show(); panel.focus(); if (focusInput) send('focus-input'); }
function togglePanel() { if (panel.isVisible() && panel.isFocused()) panel.hide(); else showPanel(); }

function buildTray() {
  const img = nativeImage.createFromPath(path.join(__dirname, 'assets', 'tray.png'));
  tray = tray || new Tray(img);
  tray.setToolTip('Jarvis');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Hablar con Jarvis   (Ctrl+Shift+Espacio)', click: () => showPanel() },
    { label: 'Dictar a Jarvis   (Ctrl+Shift+J)', click: () => startVoice() },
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
const ctx = {
  device: DEVICE, api, id: newId,
  sync: (table, row) => api('/api/sync', { changes: { [table]: [{ ...row, updated: Date.now() }] } }),
  async confirm(title, detail) {
    if (panel.isVisible()) panel.focus();
    const r = await dialog.showMessageBox(panel.isVisible() ? panel : null, { type: 'question', buttons: ['Permitir', 'Cancelar'], defaultId: 1, cancelId: 1, title: 'Jarvis', message: title, detail, noLink: true });
    return r.response === 0;
  },
};
const LABELS = { open_app: 'Abriendo programa', open_path: 'Abriendo', open_url: 'Abriendo web', search_files: 'Buscando archivos', screenshot: 'Mirando tu pantalla',
  media: 'Música/volumen', list_windows: 'Revisando ventanas', focus_window: 'Cambiando de ventana', close_window: 'Cerrando ventanas', clipboard_read: 'Leyendo portapapeles',
  clipboard_write: 'Copiando', lock_pc: 'Bloqueando la PC', notify: 'Notificando', system_info: 'Revisando la PC', run_command: 'Comando', add_task: 'Anotando tarea',
  remember: 'Recordando', create_reminder: 'Creando recordatorio', say_on_echo: 'Hablando en el Echo', activity_report: 'Revisando tu actividad' };

let busy = false;
async function ask({ text = '', audio = null, withScreen = false }) {
  if (!KEY) throw new Error('Primero vincula este equipo');
  busy = true; send('mood', 'thinking');
  try {
    const body = { text, tools: tools.declarations };
    if (audio) { body.audio = audio; body.audioType = 'audio/wav'; }
    if (withScreen) { send('tool', { label: LABELS.screenshot }); const s = await tools.run('screenshot', {}, ctx); if (s._image) body.image = s._image; }
    let r = await api('/api/agent', body);
    while (r.calls) {
      const results = [];
      for (const c of r.calls) {
        send('tool', { name: c.name, label: LABELS[c.name] || c.name, args: c.args });
        console.log('TOOL ' + c.name + ' ' + JSON.stringify(c.args));
        const out = await tools.run(c.name, c.args, ctx);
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
function startVoice() { showPanel(false); send('voice-start'); }

/* ---------- live link to the brain ---------- */
let ws = null, live = false, wsTimer;
function connect() {
  if (!KEY) return;
  clearTimeout(wsTimer);
  try { ws = new WebSocket(BRAIN.replace(/^http/, 'ws') + '/api/ws?device=' + DEVICE, ['jarvis', KEY]); } catch { wsTimer = setTimeout(connect, 10000); return; }
  ws.onopen = () => { live = true; send('state', state()); };
  ws.onmessage = e => {
    let m; try { m = JSON.parse(e.data); } catch { return; }
    if (m.type === 'say' && m.from !== DEVICE && ['pc', 'all', DEVICE].includes(m.to)) { send('say', m.text); new Notification({ title: 'Jarvis', body: m.text }).show(); }
    else if (m.type === 'pc-ask' && m.from !== DEVICE) { // "Jarvis, abre AutoCAD en la PC" said to the Echo
      const to = String(m.from || '').startsWith('echo') ? 'echo' : m.from;
      send('tool', { label: 'Pedido desde el ' + (to === 'echo' ? 'Echo' : 'celular'), args: { name: m.text } });
      ask({ text: m.text }).then(r => api('/api/say', { text: r.reply, to }))
        .catch(e => api('/api/say', { text: 'Tu PC no pudo hacerlo: ' + e.message, to }).catch(() => {}));
    }
    else if (m.type === 'messages' && m.from !== DEVICE) send('history-changed');
  };
  ws.onclose = () => { live = false; send('state', state()); wsTimer = setTimeout(connect, 5000); };
  ws.onerror = () => {};
}
setInterval(() => { if (ws && ws.readyState === 1) ws.send('{"type":"ping"}'); }, 25000);

/* ---------- activity ---------- */
const tracker = new Tracker({ send: body => api('/api/activity', body), exclude: settings.exclude });
function onPaired() { send('state', state()); connect(); tracker.setPaused(settings.paused); tracker.start(); }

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
ipcMain.on('panel-hide', () => panel.hide());
ipcMain.on('mood', (_e, m) => send('mood', m)); // the panel tells the face it's listening / speaking

app.whenReady().then(() => {
  // the panel records your voice: allow the microphone for our own pages only
  session.defaultSession.setPermissionRequestHandler((wc, perm, cb) => cb(perm === 'media' && wc.getURL().startsWith('file://')));
  session.defaultSession.setPermissionCheckHandler((wc, perm) => perm === 'media');
  loadKey();
  createBubble(); createPanel(); buildTray(); applyAutostart();
  globalShortcut.register(HOTKEY, togglePanel);
  globalShortcut.register(VOICEKEY, startVoice);
  const pair = process.argv.find(a => a.startsWith('--pair='));
  if (pair && !KEY) claim(pair.slice(7)).catch(e => dialog.showErrorBox('Jarvis', 'No se pudo vincular: ' + e.message));
  if (KEY) onPaired();
  else panel.once('ready-to-show', () => showPanel());
  // test hook: jarvis.exe --ask="..." prints what Jarvis did and answered (used to check the agent without clicking)
  const testAsk = process.argv.find(a => a.startsWith('--ask='));
  if (testAsk) setTimeout(async () => {
    const t0 = Date.now();
    try { const r = await ask({ text: testAsk.slice(6), withScreen: process.argv.includes('--screen') }); console.log('ASK-RESULT ' + JSON.stringify({ ms: Date.now() - t0, reply: r.reply })); }
    catch (e) { console.log('ASK-RESULT ' + JSON.stringify({ error: e.message })); }
  }, 4000);
});
app.on('second-instance', () => showPanel());
app.on('will-quit', () => { globalShortcut.unregisterAll(); tracker.stop(); });
app.on('window-all-closed', () => { /* keep living in the tray */ });
