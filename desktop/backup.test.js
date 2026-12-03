// node backup.test.js — the backup's month roll on a throwaway folder (pretends it's the E: drive).
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), zlib = require('zlib');
const { run } = require('./backup');

(async () => {
  const drive = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-bk-'));
  const day = Date.UTC(2026, 10, 3, 15);
  const dump = n => ({ app: 'jarvis-brain', schema: 6, exported: n, tables: {
    tasks: [{ id: 't1', text: 'tesis' }], memories: [{ id: 'm1', text: 'le gusta el café' }], settings: [], schedule: [], focus: [], energy: [],
    messages: [{ id: 1, text: 'hola' }], meta: [{ k: 'calendarUrl', val: 'x' }, { k: 'nudge:last', val: '1' }],
    activity: [{ app: 'AutoCAD', project: 'Rimac', start: day, secs: 600 }, { app: 'AutoCAD', project: 'Rimac', start: day + 900e3, secs: 300 }] } });
  let calls = 0;
  const exportAll = async () => { calls++; return dump(calls); };
  const R = path.join(drive, 'Jarvis', 'Respaldos');

  for (const d of [3, 17, 30]) await run({ exportAll, now: new Date(2026, 10, d, 12), drive }); // three days of November
  let r = await run({ exportAll, now: new Date(2026, 10, 30, 20), drive });
  assert.strictEqual(r.made, false, 'once a day'); assert.strictEqual(calls, 3);
  assert.deepStrictEqual(fs.readdirSync(path.join(R, 'mes-actual')).length, 3);

  r = await run({ exportAll, now: new Date(2026, 11, 1, 9), drive }); // December 1st: November is folded
  assert.deepStrictEqual(r.folded, ['2026-11']);
  assert.deepStrictEqual(fs.readdirSync(path.join(R, 'mes-actual')), ['jarvis-2026-12-01.json.gz'], 'old dailies gone, today kept');
  const ess = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(R, 'permanente', 'jarvis-2026-11-esencial.json.gz'))));
  assert.strictEqual(ess.exported, 3, 'from the month\'s last copy');
  assert.strictEqual(ess.tables.memories[0].text, 'le gusta el café');
  assert.ok(!ess.tables.messages && !ess.tables.activity, 'small: no chat log, no raw activity');
  assert.deepStrictEqual(ess.tables.meta.map(m => m.k), ['calendarUrl']);
  assert.deepStrictEqual(ess.activityByDay, [{ day: '2026-11-03', app: 'AutoCAD', project: 'Rimac', secs: 900 }]);

  await assert.rejects(run({ exportAll: async () => ({ error: 'x' }), now: new Date(2026, 11, 2), drive }), /válido/, 'bad export refused');
  assert.ok(!fs.existsSync(path.join(R, 'mes-actual', 'jarvis-2026-12-02.json.gz')));
  fs.rmSync(drive, { recursive: true, force: true });
  console.log('backup ok');
})().catch(e => { console.error(e); process.exit(1); });
