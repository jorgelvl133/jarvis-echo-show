// What Jarvis can do on this PC. Each tool has a declaration (what the model sees) and a run() (what the PC does).
// The model decides; risky things (running a command, closing windows) ask you first through ctx.confirm().
const { shell, clipboard, Notification, desktopCapturer, screen } = require('electron');
const { execFile } = require('child_process');
const fs = require('fs'), path = require('path'), os = require('os');

/** Run a PowerShell script (passed encoded: works from inside the packaged app, no temp files). */
function ps(script, timeout = 20000) {
  return new Promise(resolve => {
    const enc = Buffer.from('$ProgressPreference="SilentlyContinue";[Console]::OutputEncoding=[Text.Encoding]::UTF8;' + script, 'utf16le').toString('base64');
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc],
      { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) =>
        resolve({ ok: !err, out: String(stdout || '').trim(), err: String(stderr || (err && err.message) || '').trim() }));
  });
}
const q = s => "'" + String(s).replace(/'/g, "''") + "'"; // a PowerShell single-quoted string

// Start-menu shortcuts: how "abre revit" finds the program.
function shortcuts() {
  const roots = [path.join(process.env.ProgramData || 'C:\\ProgramData', 'Microsoft\\Windows\\Start Menu\\Programs'),
                 path.join(process.env.APPDATA || '', 'Microsoft\\Windows\\Start Menu\\Programs'), path.join(os.homedir(), 'Desktop')];
  const out = [];
  const walk = (d, depth) => { let list = []; try { list = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of list) { const p = path.join(d, e.name);
      if (e.isDirectory() && depth < 4) walk(p, depth + 1);
      else if (/\.(lnk|url|appref-ms)$/i.test(e.name) && !/uninstall|desinstalar|readme|help|ayuda/i.test(e.name)) out.push({ name: e.name.replace(/\.(lnk|url|appref-ms)$/i, ''), path: p }); } };
  roots.forEach(r => walk(r, 0));
  return out;
}
let appsCache = null, appsAt = 0;
async function startApps() { // every app in the Start menu, Store apps included (cached 10 min: the query takes ~1 s)
  if (appsCache && Date.now() - appsAt < 600000) return appsCache;
  const r = await ps('Get-StartApps | Select-Object Name, AppID | ConvertTo-Json -Compress');
  try { const j = JSON.parse(r.out || '[]'); appsCache = Array.isArray(j) ? j : [j]; appsAt = Date.now(); } catch { appsCache = []; }
  return appsCache;
}
const fold = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const KNOWN = { escritorio: 'Desktop', desktop: 'Desktop', documentos: 'Documents', descargas: 'Downloads', downloads: 'Downloads', imagenes: 'Pictures', videos: 'Videos', musica: 'Music' };
const { fixHome } = require('./organizer');
function resolvePath(p) {
  let s = fixHome(String(p || '').trim().replace(/^["']|["']$/g, ''));
  const k = KNOWN[fold(s)]; if (k) return path.join(os.homedir(), k);
  if (s.startsWith('~')) s = path.join(os.homedir(), s.slice(1));
  return s;
}
const MEDIA_KEYS = { mute: 173, volume_down: 174, volume_up: 175, next: 176, previous: 177, play_pause: 179 };

const TOOLS = {
  open_app: {
    description: 'Abre un programa instalado por su nombre (AutoCAD, Revit, SketchUp, Chrome, Spotify, Claude, VS Code, Word, la impresora 3D...).',
    parameters: { type: 'object', properties: { name: { type: 'string', description: 'Nombre del programa' } }, required: ['name'] },
    async run({ name }) {
      const n = fold(name), list = shortcuts();
      const hit = list.find(s => fold(s.name) === n) || list.find(s => fold(s.name).startsWith(n)) || list.find(s => fold(s.name).includes(n))
        || list.find(s => n.split(/\s+/).every(w => fold(s.name).includes(w)));
      if (hit) { const e = await shell.openPath(hit.path); return e ? { ok: false, error: e } : { ok: true, abierto: hit.name }; }
      // Store apps (Spotify, Claude, WhatsApp...) and others without a classic shortcut: Windows' own app list
      const apps = await startApps(), match = apps.find(a => fold(a.Name) === n) || apps.find(a => fold(a.Name).startsWith(n)) || apps.find(a => fold(a.Name).includes(n));
      if (match) { execFile('explorer.exe', ['shell:AppsFolder\\' + match.AppID]); return { ok: true, abierto: match.Name }; }
      return { ok: false, error: `No encontré «${name}» instalado`, parecidos: apps.filter(a => fold(a.Name).includes(n.slice(0, 4))).slice(0, 5).map(a => a.Name) };
    },
  },
  open_path: {
    description: 'Abre un archivo o carpeta con su programa (ruta completa, o: escritorio, documentos, descargas).',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    async run({ path: p }) { const r = resolvePath(p); if (!fs.existsSync(r)) return { ok: false, error: 'No existe: ' + r }; const e = await shell.openPath(r); return e ? { ok: false, error: e } : { ok: true, abierto: r }; },
  },
  open_url: {
    description: 'Abre una página web en el navegador.',
    parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
    async run({ url }) { const u = /^https?:\/\//i.test(url) ? url : 'https://' + url; await shell.openExternal(u); return { ok: true, abierto: u }; },
  },
  search_files: {
    description: 'Busca archivos en la PC por nombre (índice de Windows), los más recientes primero. ext opcional: dwg, rvt, skp, pdf, docx, stl, 3mf, gcode...',
    parameters: { type: 'object', properties: { query: { type: 'string', description: 'Parte del nombre; vacío = los últimos modificados' }, ext: { type: 'string' }, limit: { type: 'integer' } } },
    async run({ query = '', ext = '', limit = 15 }, ctx = {}) {
      const conds = [`SCOPE='file:${os.homedir().replace(/\\/g, '/')}'`, "System.ItemType <> 'Directory'"];
      if (query) conds.push(`System.FileName LIKE '%${String(query).replace(/'/g, "''").replace(/[%_\[\]]/g, '')}%'`);
      if (ext) conds.push(`System.FileExtension = '.${String(ext).replace(/[^a-z0-9]/gi, '')}'`);
      const sql = `SELECT TOP ${Math.min(50, Math.max(1, limit | 0))} System.ItemPathDisplay, System.DateModified, System.Size FROM SystemIndex WHERE ${conds.join(' AND ')} ORDER BY System.DateModified DESC`;
      const r = await ps(`$c=New-Object -ComObject ADODB.Connection;$c.Open("Provider=Search.CollatorDSO;Extended Properties='Application=Windows';");$rs=$c.Execute(${q(sql)});$o=@();while(-not $rs.EOF){$o+=[pscustomobject]@{ruta=$rs.Fields.Item(0).Value;modificado=([datetime]$rs.Fields.Item(1).Value).ToString('yyyy-MM-dd HH:mm');kb=[math]::Round($rs.Fields.Item(2).Value/1KB)};$rs.MoveNext()};$o|ConvertTo-Json -Compress`);
      if (!r.ok) return { ok: false, error: r.err.slice(0, 300) };
      let rows = []; try { rows = JSON.parse(r.out || '[]'); } catch { /* none */ }
      rows = Array.isArray(rows) ? rows : [rows];
      // the index only covers the user folder: also look in his document folders (other drives, like E:)
      const more = ctx.docFolders ? require('./docs').findByName(ctx.docFolders(), query, ext, limit).filter(x => !rows.some(r => r.ruta === x.ruta)) : [];
      return { ok: true, archivos: [...rows, ...more].slice(0, Math.max(limit, 15)) };
    },
  },
  screenshot: {
    description: 'Mira la pantalla del usuario (captura). Úsala cuando pregunte por algo que está viendo: un error, una ventana, un plano.',
    parameters: { type: 'object', properties: {} },
    async run() {
      const d = screen.getPrimaryDisplay(), scale = shotScale = Math.min(1, 1600 / d.size.width);
      const [src] = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: Math.round(d.size.width * scale), height: Math.round(d.size.height * scale) } });
      if (!src) return { ok: false, error: 'no pude capturar la pantalla' };
      return { ok: true, nota: 'captura adjunta', _image: src.thumbnail.toJPEG(72).toString('base64') };
    },
  },
  media: {
    description: 'Controla música y volumen: play_pause, next, previous, volume_up, volume_down, mute. steps = cuántas veces (volumen).',
    parameters: { type: 'object', properties: { action: { type: 'string', enum: Object.keys(MEDIA_KEYS) }, steps: { type: 'integer' } }, required: ['action'] },
    async run({ action, steps = 1 }) {
      const k = MEDIA_KEYS[action]; if (!k) return { ok: false, error: 'acción desconocida' };
      const n = /volume/.test(action) ? Math.min(50, Math.max(1, steps | 0)) : 1;
      await ps(`$w=New-Object -ComObject WScript.Shell;1..${n}|%{$w.SendKeys([char]${k});Start-Sleep -Milliseconds 30}`);
      return { ok: true };
    },
  },
  list_windows: {
    description: 'Lista las ventanas abiertas (programa y título).',
    parameters: { type: 'object', properties: {} },
    async run() {
      const r = await ps(`Get-Process | ?{$_.MainWindowTitle} | select @{n='programa';e={$_.ProcessName}},@{n='titulo';e={$_.MainWindowTitle}} | ConvertTo-Json -Compress`);
      let rows = []; try { rows = JSON.parse(r.out || '[]'); } catch { /* none */ }
      return { ok: r.ok, ventanas: Array.isArray(rows) ? rows : [rows] };
    },
  },
  focus_window: {
    description: 'Trae al frente una ventana cuyo título contenga el texto dado.',
    parameters: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
    async run({ title }) { const r = await ps(`$p=Get-Process|?{$_.MainWindowTitle -like ('*'+${q(title)}+'*')}|select -First 1;if($p){(New-Object -ComObject WScript.Shell).AppActivate($p.Id)|Out-Null;$p.MainWindowTitle}`); return r.out ? { ok: true, ventana: r.out } : { ok: false, error: 'no encontré esa ventana' }; },
  },
  close_window: {
    description: 'Cierra (como el botón X, sin forzar) las ventanas cuyo título contenga el texto. Pide confirmación al usuario.',
    parameters: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
    async run({ title }, ctx) {
      const list = (await ps(`Get-Process|?{$_.MainWindowTitle -like ('*'+${q(title)}+'*')}|%{$_.MainWindowTitle}`)).out.split(/\r?\n/).filter(Boolean);
      if (!list.length) return { ok: false, error: 'no hay ventanas con ese título' };
      if (!await ctx.confirm('Cerrar ventanas', list.join('\n'))) return { ok: false, error: 'el usuario no lo autorizó' };
      await ps(`Get-Process|?{$_.MainWindowTitle -like ('*'+${q(title)}+'*')}|%{[void]$_.CloseMainWindow()}`);
      return { ok: true, cerradas: list };
    },
  },
  clipboard_read: { description: 'Lee el texto copiado en el portapapeles.', parameters: { type: 'object', properties: {} }, async run() { return { ok: true, texto: clipboard.readText().slice(0, 8000) }; } },
  clipboard_write: {
    description: 'Copia un texto al portapapeles (para que el usuario lo pegue).',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    async run({ text }) { clipboard.writeText(String(text)); return { ok: true }; },
  },
  lock_pc: { description: 'Bloquea la PC.', parameters: { type: 'object', properties: {} }, async run() { execFile('rundll32.exe', ['user32.dll,LockWorkStation']); return { ok: true }; } },
  notify: {
    description: 'Muestra una notificación de Windows.',
    parameters: { type: 'object', properties: { title: { type: 'string' }, body: { type: 'string' } }, required: ['body'] },
    async run({ title = 'Jarvis', body }) { new Notification({ title, body }).show(); return { ok: true }; },
  },
  system_info: {
    description: 'Estado de la PC: CPU, memoria, disco libre, batería, tiempo encendida.',
    parameters: { type: 'object', properties: {} },
    async run() {
      const r = await ps(`$d=Get-PSDrive C;$b=Get-CimInstance Win32_Battery -EA 0;[pscustomobject]@{discoLibreGB=[math]::Round($d.Free/1GB,1);discoTotalGB=[math]::Round(($d.Used+$d.Free)/1GB,1);bateria=$b.EstimatedChargeRemaining;cpu=(Get-CimInstance Win32_Processor|Measure-Object -Property LoadPercentage -Average).Average}|ConvertTo-Json -Compress`);
      let x = {}; try { x = JSON.parse(r.out); } catch { /* keep empty */ }
      return { ok: true, ...x, memoriaLibreGB: +(os.freemem() / 1073741824).toFixed(1), memoriaTotalGB: +(os.totalmem() / 1073741824).toFixed(1), encendidaHoras: +(os.uptime() / 3600).toFixed(1) };
    },
  },
  run_command: {
    description: 'Ejecuta un comando de PowerShell en la PC. SIEMPRE pide confirmación al usuario mostrando el comando. Úsalo para lo que las otras herramientas no cubren.',
    parameters: { type: 'object', properties: { command: { type: 'string' }, reason: { type: 'string', description: 'Para qué, en una frase' } }, required: ['command', 'reason'] },
    async run({ command, reason }, ctx) {
      if (!await ctx.confirm('Ejecutar un comando', `${reason}\n\n${command}`)) return { ok: false, error: 'el usuario no lo autorizó' };
      const r = await ps(command, 60000);
      return { ok: r.ok, salida: r.out.slice(0, 6000), error: r.err.slice(0, 1500) };
    },
  },
  // the shared brain: the same tasks / reminders / memory as the Echo and the phone
  add_task: {
    description: 'Agrega una tarea a su lista (la ve en el Echo y el celular).',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    async run({ text }, ctx) { await ctx.sync('tasks', { id: ctx.id('task'), text, done: false, created: Date.now() }); return { ok: true }; },
  },
  remember: {
    description: 'Guarda un dato sobre él para recordarlo siempre (gustos, datos, decisiones).',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    async run({ text }, ctx) { await ctx.sync('memories', { id: ctx.id('mem'), text, kind: 'fact', importance: 0.7, source: ctx.device, created: Date.now() }); return { ok: true }; },
  },
  create_reminder: {
    description: 'Crea un recordatorio o alarma; suena en el Echo. Da minutes (desde ahora) o at (fecha-hora ISO local).',
    parameters: { type: 'object', properties: { label: { type: 'string' }, minutes: { type: 'number' }, at: { type: 'string' }, kind: { type: 'string', enum: ['reminder', 'alarm'] } }, required: ['label'] },
    async run({ label, minutes, at, kind = 'reminder' }, ctx) {
      const when = minutes ? Date.now() + minutes * 60000 : Date.parse(at);
      if (!(when > Date.now())) return { ok: false, error: 'la hora debe ser futura' };
      await ctx.sync('schedule', { id: ctx.id('rem'), kind, at: when, label, created: Date.now() });
      return { ok: true, cuando: new Date(when).toLocaleString('es-PE') };
    },
  },
  say_on_echo: {
    description: 'Hace que el Echo Show de su casa diga algo en voz alta.',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    async run({ text }, ctx) { const r = await ctx.api('/api/say', { text, to: 'echo' }); return { ok: true, dispositivos: r.devices }; },
  },
  activity_report: {
    description: 'Cuánto tiempo usó cada programa y proyecto: today, yesterday o week.',
    parameters: { type: 'object', properties: { range: { type: 'string', enum: ['today', 'yesterday', 'week'] } } },
    async run({ range = 'today' }, ctx) {
      const d = new Date(); d.setHours(0, 0, 0, 0); const day = d.getTime();
      const [from, to] = range === 'yesterday' ? [day - 86400e3, day] : range === 'week' ? [day - 6 * 86400e3, Date.now()] : [day, Date.now()];
      return ctx.api(`/api/activity/summary?from=${from}&to=${to}`);
    },
  },
};

/** Power. Shutdown/restart go through Windows' own 30 s countdown (shutdown /a, or "cancel", stops it). */
async function power(action, delay = 30) {
  const msg = 'Jarvis: ' + (action === 'restart' ? 'reiniciando' : 'apagando') + ' la PC. Di "cancela" o abre Jarvis para detenerlo.';
  if (action === 'shutdown' || action === 'restart') {
    const r = await new Promise(res => execFile('shutdown.exe', [action === 'restart' ? '/r' : '/s', '/t', String(delay), '/c', msg], { windowsHide: true }, e => res(!e)));
    return { ok: r, inSeconds: delay, cancel: 'power cancel' };
  }
  if (action === 'cancel') return { ok: await new Promise(res => execFile('shutdown.exe', ['/a'], { windowsHide: true }, e => res(!e))) };
  if (action === 'lock') { execFile('rundll32.exe', ['user32.dll,LockWorkStation']); return { ok: true }; }
  if (action === 'sleep') { // after a moment, so the answer gets out first
    setTimeout(() => ps('Add-Type -AssemblyName System.Windows.Forms;[System.Windows.Forms.Application]::SetSuspendState([System.Windows.Forms.PowerState]::Suspend,$false,$false)'), 4000);
    return { ok: true, inSeconds: 4 };
  }
  return { error: 'acción desconocida' };
}
TOOLS.power = {
  description: 'Apaga (shutdown), reinicia (restart), suspende (sleep) o bloquea (lock) la PC, o cancela (cancel) un apagado pendiente. Apagar y reiniciar esperan 30 s y se pueden cancelar.',
  parameters: { type: 'object', properties: { action: { type: 'string', enum: ['shutdown', 'restart', 'sleep', 'lock', 'cancel'] } }, required: ['action'] },
  run: ({ action }) => power(action),
};
TOOLS.get_analytics = {
  description: 'Su analítica de productividad y luz: horas de trabajo/ocio por día, eficiencia (% del tiempo en trabajo), bloques de enfoque, racha, mejor hora, apps y proyectos con metas, tareas, y energía de la PC y el Echo en kWh y soles (estimada). days: 1 a 30.',
  parameters: { type: 'object', properties: { days: { type: 'integer' } } },
  async run({ days = 7 }, ctx) {
    const a = await ctx.api('/api/analytics?days=' + Math.min(30, Math.max(1, days | 0 || 7))), h = x => Math.round(x / 360) / 10;
    return { hoy: { ...a.today, total_h: h(a.today.total), work_h: h(a.today.work) }, semana_eficiencia: a.weekEfficiency, racha_dias: a.streak, mejor_hora: a.bestHour,
      dias: a.daily.map(d => ({ fecha: d.date, trabajo_h: h(d.trabajo), ocio_h: h(d.ocio), comunicacion_h: h(d['comunicación']), eficiencia: d.efficiency })),
      apps: a.apps.slice(0, 8).map(x => ({ app: x.app, h: h(x.secs), tipo: x.cat })), proyectos: a.projects.slice(0, 8).map(p => ({ proyecto: p.project, h: h(p.secs), meta_h: p.goal ? h(p.goal) : null })),
      metas: a.goals, enfoque_reciente: a.focus.slice(0, 5),
      energia_estimada: { tarifa: a.energy.tariff, hoy: a.energy.today, mes: a.energy.month, ahora: a.energy.live.map(x => ({ equipo: x.kind, watts: x.watts })) }, tareas_abiertas: a.openTasks.slice(0, 10).map(t => t.text) };
  },
};
TOOLS.set_goal = {
  description: 'Fija una meta: horas de trabajo al día (daily_work_hours) y/o horas totales para un proyecto (project + project_hours). Usa el nombre del proyecto tal como sale en la analítica.',
  parameters: { type: 'object', properties: { daily_work_hours: { type: 'number' }, project: { type: 'string' }, project_hours: { type: 'number' } } },
  async run(a, ctx) {
    const goals = (await ctx.api('/api/analytics?days=1')).goals || {};
    if (a.daily_work_hours > 0) goals.dailyWorkHours = Math.min(16, a.daily_work_hours);
    if (a.project && a.project_hours > 0) (goals.projects = goals.projects || {})[a.project] = a.project_hours;
    await ctx.sync('settings', { id: 'goals', value: goals });
    return { ok: true, goals };
  },
};
TOOLS.start_focus = {
  description: 'Inicia un bloque de enfoque (pomodoro) en la PC: minutes (por defecto 25) y label (en qué). Al terminar, avisa y lo registra en su analítica. action stop lo detiene.',
  parameters: { type: 'object', properties: { minutes: { type: 'integer' }, label: { type: 'string' }, action: { type: 'string', enum: ['start', 'stop'] } } },
  run: (a, ctx) => a.action === 'stop' ? ctx.focus.stop() : ctx.focus.start(Math.min(180, Math.max(1, a.minutes | 0 || 25)), a.label || ''),
};

/* ---------------- more hands on the PC: files, keyboard, mouse, windows, settings ---------------- */
let shotScale = 1; // the last screenshot's scale, so mouse clicks use its pixel coordinates
const exists = p => fs.existsSync(p);
TOOLS.list_folder = {
  description: 'Lista lo que hay en una carpeta (ruta completa, o: escritorio, documentos, descargas, imágenes...). Carpetas primero, luego archivos con tamaño y fecha.',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  async run({ path: p }) {
    const d = resolvePath(p); let list;
    try { list = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return { ok: false, error: e.code === 'ENOENT' ? 'No existe: ' + d : e.message }; }
    const rows = list.filter(e => !/^(desktop\.ini|thumbs\.db)$/i.test(e.name)).slice(0, 300).map(e => {
      let st = null; try { st = fs.statSync(path.join(d, e.name)); } catch { /* locked */ }
      return { nombre: e.name, carpeta: e.isDirectory(), kb: st && !e.isDirectory() ? Math.round(st.size / 1024) : undefined, modificado: st ? new Date(st.mtimeMs).toISOString().slice(0, 16).replace('T', ' ') : undefined };
    }).sort((a, b) => (b.carpeta - a.carpeta) || a.nombre.localeCompare(b.nombre));
    return { ok: true, carpeta: d, total: list.length, elementos: rows };
  },
};
TOOLS.read_file = {
  description: 'Lee un archivo de texto (txt, md, csv, json, código, logs...). Para PDF/Word ábrelo con open_path o mira la pantalla.',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  async run({ path: p }) {
    const f = resolvePath(p); let b;
    try { b = fs.readFileSync(f); } catch (e) { return { ok: false, error: e.code === 'ENOENT' ? 'No existe: ' + f : e.message }; }
    if (b.subarray(0, 4000).includes(0)) return { ok: false, error: 'No es texto (archivo binario)' };
    const t = b.toString('utf8'); return { ok: true, texto: t.slice(0, 30000), cortado: t.length > 30000 };
  },
};
TOOLS.write_file = {
  description: 'Crea o escribe un archivo de texto (notas, listas, scripts, csv). append=true agrega al final. Reemplazar uno existente pide confirmación.',
  parameters: { type: 'object', properties: { path: { type: 'string' }, text: { type: 'string' }, append: { type: 'boolean' } }, required: ['path', 'text'] },
  async run({ path: p, text, append = false }, ctx) {
    const f = resolvePath(p);
    if (exists(f) && !append && !await ctx.confirm('Reemplazar un archivo', f)) return { ok: false, error: 'el usuario no lo autorizó' };
    fs.mkdirSync(path.dirname(f), { recursive: true });
    (append ? fs.appendFileSync : fs.writeFileSync)(f, String(text)); return { ok: true, archivo: f };
  },
};
TOOLS.move_files = {
  description: 'Mueve, renombra o copia archivos o carpetas. items: [{from, to}] (to puede ser una carpeta). Nunca sobrescribe: si el nombre existe, agrega (2).',
  parameters: { type: 'object', properties: { items: { type: 'array', items: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } }, required: ['from', 'to'] } }, copy: { type: 'boolean' } }, required: ['items'] },
  async run({ items = [], copy = false }) {
    const done = [], errors = [];
    for (const it of items.slice(0, 200)) {
      const src = resolvePath(it.from); let dst = resolvePath(it.to);
      try {
        if (!exists(src)) throw new Error('no existe');
        if (exists(dst) && fs.statSync(dst).isDirectory()) dst = path.join(dst, path.basename(src));
        else if (/[\\/]$/.test(it.to)) { fs.mkdirSync(dst, { recursive: true }); dst = path.join(dst, path.basename(src)); }
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        const ext = path.extname(dst), base = dst.slice(0, dst.length - ext.length); let n = 1; while (exists(dst)) dst = `${base} (${++n})${ext}`;
        if (copy) fs.cpSync(src, dst, { recursive: true, errorOnExist: true });
        else { try { fs.renameSync(src, dst); } catch (e) { if (e.code !== 'EXDEV') throw e; fs.cpSync(src, dst, { recursive: true, errorOnExist: true }); fs.rmSync(src, { recursive: true }); } }
        done.push({ de: src, a: dst });
      } catch (e) { errors.push({ archivo: src, error: e.code || e.message }); }
    }
    return { ok: !errors.length, [copy ? 'copiados' : 'movidos']: done, errores: errors };
  },
};
TOOLS.delete_files = {
  description: 'Manda archivos o carpetas a la Papelera de reciclaje (se pueden recuperar). Pide confirmación mostrando la lista.',
  parameters: { type: 'object', properties: { paths: { type: 'array', items: { type: 'string' } } }, required: ['paths'] },
  async run({ paths = [] }, ctx) {
    const list = paths.slice(0, 200).map(resolvePath).filter(exists);
    if (!list.length) return { ok: false, error: 'no encontré esos archivos' };
    if (!await ctx.confirm(`Mandar ${list.length} a la Papelera`, list.join('\n'))) return { ok: false, error: 'el usuario no lo autorizó' };
    const errors = []; for (const f of list) await shell.trashItem(f).catch(e => errors.push({ archivo: f, error: e.message }));
    return { ok: !errors.length, enPapelera: list.length - errors.length, errores: errors };
  },
};
TOOLS.make_folder = {
  description: 'Crea una carpeta (y las que falten en la ruta).',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  async run({ path: p }) { const d = resolvePath(p); fs.mkdirSync(d, { recursive: true }); return { ok: true, carpeta: d }; },
};

// keys by name -> Windows virtual-key codes
const VK = { ctrl: 0x11, control: 0x11, shift: 0x10, alt: 0x12, win: 0x5B, windows: 0x5B, enter: 0x0D, intro: 0x0D, tab: 0x09, esc: 0x1B, escape: 0x1B, space: 0x20, espacio: 0x20,
  backspace: 0x08, delete: 0x2E, supr: 0x2E, up: 0x26, down: 0x28, left: 0x25, right: 0x27, home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22, insert: 0x2D, printscreen: 0x2C };
for (let i = 1; i <= 12; i++) VK['f' + i] = 0x6F + i;
function vk(k) { k = fold(k).trim(); if (VK[k] != null) return VK[k]; if (/^[a-z0-9]$/.test(k)) return k.toUpperCase().charCodeAt(0); throw new Error('tecla desconocida: ' + k); }
const USER32 = `Add-Type -Name U -Namespace W -MemberDefinition '[DllImport("user32.dll")] public static extern void keybd_event(byte k,byte s,uint f,UIntPtr e);[DllImport("user32.dll")] public static extern bool SetCursorPos(int x,int y);[DllImport("user32.dll")] public static extern void mouse_event(uint f,int x,int y,int d,UIntPtr e);[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h,int c);[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();';`;
/** "ctrl+shift+s, enter" -> presses each combo in order. */
async function pressKeys(keys) {
  const combos = String(keys).split(/\s*,\s*/).filter(Boolean).slice(0, 30).map(c => c.split('+').map(vk));
  const script = combos.map(c => c.map(k => `[W.U]::keybd_event(${k},0,0,[UIntPtr]::Zero);`).join('') + [...c].reverse().map(k => `[W.U]::keybd_event(${k},0,2,[UIntPtr]::Zero);`).join('') + 'Start-Sleep -Milliseconds 60;').join('');
  return ps(USER32 + script);
}
TOOLS.press_keys = {
  description: 'Presiona teclas o atajos en la ventana activa: "ctrl+s", "alt+tab", "win+d", "enter", "ctrl+shift+esc", varios separados por coma ("ctrl+a, delete").',
  parameters: { type: 'object', properties: { keys: { type: 'string' } }, required: ['keys'] },
  async run({ keys }) { const r = await pressKeys(keys); return r.ok ? { ok: true } : { ok: false, error: r.err.slice(0, 300) }; },
};
TOOLS.type_text = {
  description: 'Escribe un texto en la ventana activa, donde esté el cursor (pega el texto; respeta tildes y saltos de línea). enter=true presiona Enter al final.',
  parameters: { type: 'object', properties: { text: { type: 'string' }, enter: { type: 'boolean' } }, required: ['text'] },
  async run({ text, enter = false }) {
    const before = clipboard.readText(); clipboard.writeText(String(text));
    await pressKeys('ctrl+v' + (enter ? ', enter' : ''));
    setTimeout(() => clipboard.writeText(before), 800); // give the app time to paste, then put your clipboard back
    return { ok: true };
  },
};
TOOLS.mouse = {
  description: 'Mueve o hace clic con el mouse. x, y en píxeles de la ÚLTIMA captura (screenshot): mira la pantalla primero. action: click, double_click, right_click, move, scroll (amount + arriba, - abajo).',
  parameters: { type: 'object', properties: { action: { type: 'string', enum: ['click', 'double_click', 'right_click', 'move', 'scroll'] }, x: { type: 'number' }, y: { type: 'number' }, amount: { type: 'integer' } }, required: ['action'] },
  async run({ action, x, y, amount = -3 }) {
    const d = screen.getPrimaryDisplay(); let move = '';
    if (Number.isFinite(x) && Number.isFinite(y)) {
      const dip = { x: d.bounds.x + x / shotScale, y: d.bounds.y + y / shotScale };
      const p = screen.dipToScreenPoint ? screen.dipToScreenPoint(dip) : dip;
      move = `[W.U]::SetCursorPos(${Math.round(p.x)},${Math.round(p.y)})|Out-Null;Start-Sleep -Milliseconds 40;`;
    } else if (action !== 'scroll') return { ok: false, error: 'faltan x, y (de la captura)' };
    const click = (dn, up) => `[W.U]::mouse_event(${dn},0,0,0,[UIntPtr]::Zero);[W.U]::mouse_event(${up},0,0,0,[UIntPtr]::Zero);`;
    const act = { click: click(2, 4), double_click: click(2, 4) + 'Start-Sleep -Milliseconds 80;' + click(2, 4), right_click: click(8, 16), move: '',
      scroll: `[W.U]::mouse_event(0x800,0,0,${Math.max(-20, Math.min(20, amount | 0)) * 120},[UIntPtr]::Zero);` }[action];
    const r = await ps(USER32 + '[W.U]::SetProcessDPIAware()|Out-Null;' + move + act);
    return r.ok ? { ok: true } : { ok: false, error: r.err.slice(0, 300) };
  },
};
TOOLS.window = {
  description: 'Minimiza, maximiza o restaura una ventana (por parte de su título; sin título = la ventana activa), o show_desktop para minimizar todo.',
  parameters: { type: 'object', properties: { action: { type: 'string', enum: ['minimize', 'maximize', 'restore', 'show_desktop'] }, title: { type: 'string' } }, required: ['action'] },
  async run({ action, title }) {
    if (action === 'show_desktop') { await pressKeys('win+d'); return { ok: true }; }
    const cmd = { minimize: 6, maximize: 3, restore: 9 }[action];
    const h = title ? `(Get-Process|?{$_.MainWindowTitle -like ('*'+${q(title)}+'*')}|select -First 1).MainWindowHandle` : '[W.U]::GetForegroundWindow()';
    const r = await ps(USER32 + `$h=${h};if($h){[W.U]::ShowWindow($h,${cmd})|Out-Null;'ok'}`);
    return r.out === 'ok' ? { ok: true } : { ok: false, error: 'no encontré esa ventana' };
  },
};
TOOLS.set_volume = {
  description: 'Pone el volumen de la PC en un nivel exacto, 0 a 100.',
  parameters: { type: 'object', properties: { level: { type: 'integer' } }, required: ['level'] },
  async run({ level }) {
    const n = Math.round(Math.max(0, Math.min(100, level | 0)) / 2); // each key press is 2%
    await ps(`$w=New-Object -ComObject WScript.Shell;1..50|%{$w.SendKeys([char]174)};${n ? `1..${n}|%{$w.SendKeys([char]175)}` : ''}`);
    return { ok: true, volumen: n * 2 };
  },
};
TOOLS.open_settings = {
  description: 'Abre una página de Configuración de Windows: display, sound, bluetooth, network-wifi, windowsupdate, appsfeatures, defaultapps, personalization, nightlight, powersleep, storagesense, printers, mousetouchpad, dateandtime, privacy...',
  parameters: { type: 'object', properties: { page: { type: 'string' } }, required: ['page'] },
  async run({ page }) { const p = String(page).replace(/^ms-settings:/, '').replace(/[^a-z0-9-]/gi, ''); await shell.openExternal('ms-settings:' + p); return { ok: true, pagina: p }; },
};
TOOLS.kill_process = {
  description: 'Fuerza el cierre de un programa colgado por nombre de proceso (chrome, acad, revit...). Pide confirmación.',
  parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
  async run({ name }, ctx) {
    const n = String(name).replace(/\.exe$/i, '');
    const list = (await ps(`Get-Process -Name ${q(n + '*')} -EA 0|%{"$($_.ProcessName) ($($_.Id)) $($_.MainWindowTitle)"}`)).out.split(/\r?\n/).filter(Boolean);
    if (!list.length) return { ok: false, error: 'no hay procesos con ese nombre' };
    if (!await ctx.confirm('Forzar el cierre (se pierde lo no guardado)', list.join('\n'))) return { ok: false, error: 'el usuario no lo autorizó' };
    const r = await ps(`Get-Process -Name ${q(n + '*')} -EA 0|Stop-Process -Force`); return { ok: r.ok, cerrados: list.length };
  },
};
TOOLS.web_search = {
  description: 'Busca en internet información actual (noticias, precios, horarios, documentación, cómo hacer algo) y devuelve un resumen.',
  parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  async run({ query }, ctx) { return ctx.api('/api/search', { q: query }); },
};
// the file organizer lives in main.js (it owns the settings); ctx.organizer is its API
TOOLS.organize_files = {
  description: 'Ordenador automático de archivos. action: list (ver reglas y cada cuántos días corre), run (ordenar ahora), preview (qué movería), undo (deshacer el último orden), add_rule (match: extensiones "pdf, docx" o patrón "factura*"; from: carpetas origen; to: carpeta destino), remove_rule (index desde 0), set_days (every_days).',
  parameters: { type: 'object', properties: { action: { type: 'string', enum: ['list', 'run', 'preview', 'undo', 'add_rule', 'remove_rule', 'set_days'] },
    match: { type: 'string' }, from: { type: 'array', items: { type: 'string' } }, to: { type: 'string' }, index: { type: 'integer' }, every_days: { type: 'number' } }, required: ['action'] },
  run: (a, ctx) => ctx.organizer(a),
};

// his documents (docs.js, settings in main.js): which folders Jarvis reads; finding things in them is the brain's search_docs
TOOLS.my_documents = {
  description: 'Las carpetas de documentos que Jarvis lee (PDF, Word, Excel, PowerPoint) para responder sobre ellos desde la PC, el Echo o el celular. action: status (carpetas, cuántos archivos, cuáles no tienen texto), update (leer ahora lo nuevo), add_folder (folder), remove_folder (folder o index), exclude (word: no leer archivos o carpetas con esa palabra). Para buscar QUÉ dicen, usa search_docs.',
  parameters: { type: 'object', properties: { action: { type: 'string', enum: ['status', 'update', 'add_folder', 'remove_folder', 'exclude'] },
    folder: { type: 'string' }, index: { type: 'integer' }, word: { type: 'string' } }, required: ['action'] },
  run: (a, ctx) => ctx.docs(a),
};

// read-only PowerShell runs without asking; anything that changes the PC still asks
const READONLY = /^(get-|test-|measure-|select-|sort-|where-|format-|resolve-|find-|compare-|convertto-|out-string|group-object|ipconfig|systeminfo|whoami|hostname|nvidia-smi|tasklist|ping|\[environment\]::get|dir\b|ls\b|cat\b|type\b|echo\b)/i;
const readOnly = c => !/[>`]|\$\(|invoke-|iex\b|&|-(computername|session)\b|\b(remove|set|stop|start|new|clear|rename|move|copy|restart|disable|enable|format-volume)-/i.test(c)
  && c.split(/[;|]/).map(s => s.trim()).filter(Boolean).every(s => READONLY.test(s));
TOOLS.run_command.description = 'Ejecuta un comando de PowerShell en la PC para lo que las otras herramientas no cubren. Los de solo lectura (Get-*, Test-*, ipconfig...) corren directo; los que cambian algo piden confirmación mostrando el comando.';
TOOLS.run_command.run = async ({ command, reason }, ctx) => {
  if (!readOnly(command) && !await ctx.confirm('Ejecutar un comando', `${reason}\n\n${command}`)) return { ok: false, error: 'el usuario no lo autorizó' };
  const r = await ps(command, 60000);
  return { ok: r.ok, salida: r.out.slice(0, 6000), error: r.err.slice(0, 1500) };
};

const declarations = Object.entries(TOOLS).map(([name, t]) => ({ name, description: t.description, parameters: t.parameters }));
async function run(name, args, ctx) {
  const t = TOOLS[name];
  if (!t) return { ok: false, error: 'herramienta desconocida: ' + name };
  try { return await t.run(args || {}, ctx); } catch (e) { return { ok: false, error: e.message || String(e) }; }
}
module.exports = { declarations, run, ps, power, readOnly };
