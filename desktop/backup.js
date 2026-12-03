// Copies of the brain on this PC's own disk (Cloudflare keeps the data, but a copy at home survives anything).
//   E:\Jarvis\Respaldos\mes-actual\jarvis-YYYY-MM-DD.json.gz   one a day, this month only
//   E:\Jarvis\Respaldos\permanente\jarvis-YYYY-MM-esencial.json.gz   small, kept forever: what matters of each month
// When the month changes, last month's dailies become its essentials file and are deleted (only after today's copy is safe).
// No E: drive: Documents\Jarvis\Respaldos, and the app says so. Restore: brain/tools/restore.mjs <file>.
const fs = require('fs'), path = require('path'), zlib = require('zlib'), os = require('os');

const two = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
const DAILY = /^jarvis-(\d{4}-\d{2})-\d{2}\.json\.gz$/;

function rootDir(drive = 'E:\\') {
  if (fs.existsSync(drive)) return { dir: path.join(drive, 'Jarvis', 'Respaldos'), fallback: false };
  return { dir: path.join(os.homedir(), 'Documents', 'Jarvis', 'Respaldos'), fallback: true };
}

function writeGz(file, obj) { // via a temp file: a crash never leaves half a backup with the real name
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, zlib.gzipSync(JSON.stringify(obj)));
  fs.renameSync(tmp, file);
  return fs.statSync(file).size;
}
const readGz = file => JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString('utf8'));

/** What's worth keeping forever: memories, tasks, settings, schedule, focus, electricity, and the PC time added up per day and app. */
function essentials(dump) {
  const t = dump.tables || {}, sum = {};
  for (const a of t.activity || []) {
    const k = [ymd(new Date(a.start)), a.app, a.project || ''].join('\u0000');
    sum[k] = (sum[k] || 0) + (a.secs || 0);
  }
  return {
    app: 'jarvis-brain', essentials: true, schema: dump.schema, exported: dump.exported,
    tables: { tasks: t.tasks || [], memories: t.memories || [], settings: t.settings || [], schedule: t.schedule || [],
              focus: t.focus || [], energy: t.energy || [], meta: (t.meta || []).filter(m => m.k === 'calendarUrl') },
    activityByDay: Object.entries(sum).map(([k, secs]) => { const [day, app, project] = k.split('\u0000'); return { day, app, project, secs }; }),
  };
}

/** Today's copy (once a day), then last months' dailies folded into their essentials. exportAll: () => the brain's /api/export. */
async function run({ exportAll, now = new Date(), drive }) {
  const { dir, fallback } = rootDir(drive), cur = path.join(dir, 'mes-actual'), perm = path.join(dir, 'permanente');
  fs.mkdirSync(cur, { recursive: true }); fs.mkdirSync(perm, { recursive: true });
  const name = `jarvis-${ymd(now)}.json.gz`, file = path.join(cur, name);
  let bytes = null;
  if (!fs.existsSync(file)) {
    const dump = await exportAll();
    if (!dump || dump.app !== 'jarvis-brain' || !dump.tables) throw new Error('el cerebro no devolvió un respaldo válido');
    bytes = writeGz(file, dump);
  }
  const month = ymd(now).slice(0, 7), old = {}, folded = [];
  for (const f of fs.readdirSync(cur).sort()) {
    const m = DAILY.exec(f);
    if (m && m[1] !== month) (old[m[1]] = old[m[1]] || []).push(f);
  }
  for (const [m, files] of Object.entries(old)) {
    const ess = path.join(perm, `jarvis-${m}-esencial.json.gz`);
    if (!fs.existsSync(ess)) writeGz(ess, essentials(readGz(path.join(cur, files[files.length - 1])))); // the month's last copy has it all
    for (const f of files) fs.unlinkSync(path.join(cur, f));
    folded.push(m);
  }
  for (const f of fs.readdirSync(cur)) if (f.endsWith('.tmp')) fs.unlinkSync(path.join(cur, f)); // leftovers of a crash
  return { file, made: bytes !== null, bytes: bytes ?? fs.statSync(file).size, fallback, folded, dir };
}

module.exports = { run, essentials, rootDir };
