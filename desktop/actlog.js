// What Jarvis did on this PC: one JSON line per action in <dir>/YYYY-MM.jsonl. Never leaves the PC; months older than 3 are deleted.
const fs = require('fs'), path = require('path');

const MONTHS_KEPT = 3;
const month = d => d.toISOString().slice(0, 7);
// long texts (a file's content, what was typed) are cut: the log says what was done, not a copy of your data
const short = v => typeof v === 'string' ? (v.length > 200 ? v.slice(0, 200) + '…' : v)
  : Array.isArray(v) ? v.slice(0, 10).map(short) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, short(x)])) : v;

function create(dir) {
  return {
    /** e: {from, tool, args, ok, error} */
    add(e, now = new Date()) {
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.appendFileSync(path.join(dir, month(now) + '.jsonl'), JSON.stringify({ t: now.getTime(), ...e, args: short(e.args || {}) }) + '\n');
      } catch { /* a full disk must not stop Jarvis */ }
    },
    /** Newest first, from this month and the previous one. */
    recent(n = 100, now = new Date()) {
      const prev = new Date(now.getFullYear(), now.getMonth() - 1, 15), out = [];
      for (const m of [month(prev), month(now)]) {
        let txt = ''; try { txt = fs.readFileSync(path.join(dir, m + '.jsonl'), 'utf8'); } catch { continue; }
        for (const line of txt.split('\n')) { if (!line) continue; try { out.push(JSON.parse(line)); } catch { /* a line cut by a crash */ } }
      }
      return out.slice(-n).reverse();
    },
    prune(now = new Date()) {
      const oldest = month(new Date(now.getFullYear(), now.getMonth() - MONTHS_KEPT + 1, 15));
      let files = []; try { files = fs.readdirSync(dir); } catch { return; }
      for (const f of files) if (/^\d{4}-\d{2}\.jsonl$/.test(f) && f.slice(0, 7) < oldest) try { fs.unlinkSync(path.join(dir, f)); } catch {}
    },
    dir,
  };
}
module.exports = { create, short };
