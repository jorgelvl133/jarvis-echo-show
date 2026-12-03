// node actlog.test.js — the action log on a throwaway folder: newest first, long texts cut, old months deleted.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const { create } = require('./actlog');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-log-'));
const log = create(dir);
const at = (y, m, d) => new Date(Date.UTC(y, m, d, 17));

log.add({ from: 'pc', tool: 'open_app', args: { name: 'AutoCAD' }, ok: true }, at(2026, 6, 10)); // July: will be pruned
log.add({ from: 'pc', tool: 'list_folder', args: { path: 'Descargas' }, ok: true }, at(2026, 10, 30));
log.add({ from: 'echo-show', tool: 'write_file', args: { path: 'nota.txt', text: 'x'.repeat(5000) }, ok: true }, at(2026, 11, 1));
log.add({ from: 'phone', tool: 'delete_files', args: { paths: ['a.txt'] }, ok: false, error: 'el usuario no lo autorizó' }, at(2026, 11, 2));

const r = log.recent(10, at(2026, 11, 2));
assert.deepStrictEqual(r.map(e => e.tool), ['delete_files', 'write_file', 'list_folder'], 'newest first, this month and the last');
assert.ok(r[1].args.text.length <= 201, 'file contents are not copied into the log');
assert.strictEqual(r[0].ok, false); assert.strictEqual(r[0].from, 'phone');

fs.appendFileSync(path.join(dir, '2026-12.jsonl'), '{"t":1,"tool":"cut'); // a line cut by a crash is skipped
assert.strictEqual(log.recent(10, at(2026, 11, 2)).length, 3);

log.prune(at(2026, 11, 2));
assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['2026-11.jsonl', '2026-12.jsonl'], 'only the last 3 months stay');
fs.rmSync(dir, { recursive: true });
console.log('actlog ok');
