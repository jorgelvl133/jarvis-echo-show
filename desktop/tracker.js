// What you're doing on the PC: the window in front every 3 s (program + title, never what you type or see),
// grouped into stretches per program/project, sent to the brain every minute. Pausable; some apps never recorded.
const { spawn } = require('child_process');

const PS = String.raw`
$ProgressPreference='SilentlyContinue'
Add-Type @"
using System; using System.Runtime.InteropServices; using System.Text;
public static class JW {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [StructLayout(LayoutKind.Sequential)] public struct LII { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LII i);
  public static uint Idle() { var i = new LII(); i.cbSize = (uint)Marshal.SizeOf(i); GetLastInputInfo(ref i); return (uint)Environment.TickCount - i.dwTime; }
}
"@
while ($true) {
  $h = [JW]::GetForegroundWindow(); $sb = New-Object System.Text.StringBuilder 512; [void][JW]::GetWindowText($h, $sb, 512)
  $procId = [uint32]0; [void][JW]::GetWindowThreadProcessId($h, [ref]$procId)
  $name = ''; $desc = ''
  try { $p = Get-Process -Id $procId -ErrorAction Stop; $name = $p.ProcessName; $desc = $p.MainModule.FileVersionInfo.FileDescription } catch {}
  [Console]::Out.WriteLine((@{ t = $sb.ToString(); p = $name; d = $desc; i = [JW]::Idle() } | ConvertTo-Json -Compress))
  [Console]::Out.Flush()
  Start-Sleep -Seconds 3
}`;

// process name -> how you'd call the program
const NAMES = { acad: 'AutoCAD', revit: 'Revit', sketchup: 'SketchUp', chrome: 'Chrome', msedge: 'Edge', firefox: 'Firefox', brave: 'Brave',
  code: 'VS Code', claude: 'Claude', windowsterminal: 'Terminal', powershell: 'PowerShell', cmd: 'Consola', explorer: 'Explorador',
  winword: 'Word', excel: 'Excel', powerpnt: 'PowerPoint', acrobat: 'Acrobat', acrord32: 'Acrobat', spotify: 'Spotify', discord: 'Discord',
  whatsapp: 'WhatsApp', steam: 'Steam', obs64: 'OBS', photoshop: 'Photoshop', illustrator: 'Illustrator', blender: 'Blender', lumion: 'Lumion',
  enscape: 'Enscape', 'twinmotion': 'Twinmotion', ultimaker: 'Cura', 'ultimaker-cura': 'Cura', prusaslicer: 'PrusaSlicer', 'bambu studio': 'Bambu Studio',
  bambustudio: 'Bambu Studio', orcaslicer: 'OrcaSlicer', notion: 'Notion', obsidian: 'Obsidian', jarvis: null, electron: null };
const FILE = /([^\\/:*?"<>|\[\]]+\.(?:dwg|dxf|rvt|rfa|rte|skp|ifc|pln|3dm|max|blend|docx?|xlsx?|pptx?|pdf|psd|ai|indd|stl|3mf|obj|gcode|step|stp|txt|md))\b/i;

/** The file / project a window title is about: "Autodesk AutoCAD 2025 - [Plano-01.dwg]" -> "Plano-01.dwg". */
function project(app, title) {
  const f = title.match(FILE);
  if (f) return f[1].split(/\s[-–—|]\s/).pop().replace(/^\*+|\*+$/g, '').trim(); // drop "Program - " prefixes and the unsaved "*"
  if (app === 'VS Code') { const parts = title.split(/\s[—-]\s/); if (parts.length >= 3) return parts[parts.length - 2].trim(); }
  return null;
}

class Tracker {
  constructor({ send, exclude = [] }) {
    this.send = send; this.exclude = exclude.map(s => s.toLowerCase());
    this.cur = null; this.queue = []; this.paused = false; this.now = null; this.proc = null; this.buf = '';
  }
  start() {
    if (this.proc) return;
    const enc = Buffer.from(PS, 'utf16le').toString('base64');
    this.proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc], { windowsHide: true });
    this.proc.stdout.on('data', d => { this.buf += d; let i; while ((i = this.buf.indexOf('\n')) >= 0) { const line = this.buf.slice(0, i).trim(); this.buf = this.buf.slice(i + 1); if (line) this.sample(line); } });
    this.proc.on('exit', () => { this.proc = null; if (!this.stopped) setTimeout(() => this.start(), 5000); }); // keep it alive
    this.timer = setInterval(() => this.flush(), 60000);
  }
  stop() { this.stopped = true; this.close(Date.now()); this.flush(); if (this.proc) this.proc.kill(); clearInterval(this.timer); }
  setPaused(p) { this.paused = p; if (p) { this.close(Date.now()); this.now = null; } }

  sample(line) {
    let s; try { s = JSON.parse(line); } catch { return; }
    const t = Date.now(), pname = String(s.p || '').toLowerCase();
    if (this.paused || !pname || NAMES[pname] === null) return; // Jarvis's own windows don't count
    if (s.i > 5 * 60000) { this.close(t - s.i); this.now = null; return; } // away: the stretch ended when input stopped
    const app = NAMES[pname] || s.d || s.p;
    let title = String(s.t || '');
    const hidden = this.exclude.some(x => pname.includes(x) || fold(app).includes(x)) || /inprivate|incógnito|incognito|private browsing/i.test(title);
    if (hidden) title = '';
    const proj = hidden ? null : project(app, title);
    this.now = { app, title: title.slice(0, 200), project: proj };
    const c = this.cur;
    if (c && c.app === app && c.project === proj) { c.end = t; c.title = title || c.title; return; }
    this.close(t);
    this.cur = { app, title, project: proj, start: t, end: t };
  }
  close(t) {
    const c = this.cur; this.cur = null;
    if (!c) return;
    c.end = Math.max(c.start, Math.min(t, c.end + 3500));
    if (c.end - c.start >= 5000) this.queue.push({ ...c, title: c.title.slice(0, 300) });
  }
  async flush() {
    // the current stretch is sent as finished up to now; it continues as a new row (keeps rows small and the summary fresh)
    if (this.cur && Date.now() - this.cur.start > 50000) { const { app, title, project } = this.cur; this.close(Date.now()); this.cur = { app, title, project, start: Date.now(), end: Date.now() }; }
    if (!this.queue.length && !this.now) return;
    const sessions = this.queue.splice(0, 500);
    try { await this.send({ sessions, now: this.now }); }
    catch { this.queue.unshift(...sessions); if (this.queue.length > 3000) this.queue.length = 3000; } // offline: retry later
  }
}
const fold = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
module.exports = { Tracker, project };
