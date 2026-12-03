// Put a backup back into the brain:  node tools/restore.mjs "E:\Jarvis\Respaldos\mes-actual\jarvis-2026-12-02.json.gz"
// Adds what's missing and keeps whatever is newer in the brain: nothing is deleted or overwritten with older data.
// Works with daily copies and with the permanent "esencial" ones. BASE=http://127.0.0.1:8787 to try it on the local brain.
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

const file = process.argv[2];
if (!file) { console.error('uso: node tools/restore.mjs <respaldo.json.gz>'); process.exit(1); }
const BASE = process.env.BASE || 'https://jarvis-brain.jorgelvl133.workers.dev';
const KEY = readFileSync(new URL('../../secrets/brain.txt', import.meta.url), 'utf8').trim();
const raw = readFileSync(file), dump = JSON.parse((file.endsWith('.gz') ? gunzipSync(raw) : raw).toString('utf8'));
const rows = Object.entries(dump.tables || {}).map(([t, r]) => `${t} ${r.length}`).join(', ');
console.log(`respaldo del ${new Date(dump.exported).toLocaleString('es-PE')}: ${rows}`);
const r = await fetch(BASE + '/api/import', { method: 'POST', body: JSON.stringify(dump),
  headers: { Authorization: 'Bearer ' + KEY, 'X-Device': 'restore', 'Content-Type': 'application/json' } });
console.log(r.status, JSON.stringify(await r.json().catch(() => ({}))));
process.exit(r.ok ? 0 : 1);
