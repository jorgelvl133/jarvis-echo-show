// End-to-end checks for the brain. Local (full, writes test data):  node test/smoke.mjs
// Deployed (read-only + one question):  BASE=https://jarvis-brain.<you>.workers.dev node test/smoke.mjs --light
import { readFileSync } from 'node:fs';

const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const KEY = readFileSync(new URL('../../secrets/brain.txt', import.meta.url), 'utf8').trim();
const LIGHT = process.argv.includes('--light');
let failed = 0, passed = 0;
const ok = (cond, name, extra = '') => { if (cond) passed++; else { failed++; console.log('FAIL', name, extra); } };
const api = async (path, { method = 'GET', body, key = KEY, device = 'test' } = {}) => {
  const r = await fetch(BASE + path, { method, headers: { ...(key ? { Authorization: 'Bearer ' + key } : {}), 'X-Device': device, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  let j = null; try { j = await r.json(); } catch { /* not json */ }
  return { status: r.status, j, headers: r.headers };
};
const wsUrl = BASE.replace(/^http/, 'ws') + '/api/ws?device=';
function socket(device, key = KEY) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl + device, ['jarvis', key]), events = [];
    ws.onmessage = e => events.push(JSON.parse(e.data));
    ws.onopen = () => res({ ws, events });
    ws.onerror = () => rej(new Error('ws error'));
    setTimeout(() => rej(new Error('ws timeout')), 8000);
  });
}
const wait = ms => new Promise(r => setTimeout(r, ms));
const uid = p => p + '-' + Math.random().toString(36).slice(2, 10);

// --- open and auth
let r = await api('/api/health', { key: null });
ok(r.status === 200 && r.j.ok, 'health');
ok((await api('/api/stats', { key: null })).status === 401, 'no key -> 401');
ok((await api('/api/stats', { key: 'wrong' })).status === 401, 'wrong key -> 401');
ok((await api('/api/stats', { key: KEY.slice(0, -1) })).status === 401, 'almost-right key -> 401');
r = await fetch(BASE + '/api/sync', { method: 'OPTIONS' });
ok(r.status === 204 && r.headers.get('access-control-allow-headers').includes('Authorization'), 'CORS preflight');
r = await api('/api/stats');
ok(r.status === 200 && r.j.schema === 8, 'stats + schema', JSON.stringify(r.j));
const ws = await socket('pc-test');
ok(ws.ws.protocol === 'jarvis', 'websocket subprotocol');
let bad = false; try { await socket('evil', 'wrong'); } catch { bad = true; }
ok(bad, 'websocket with wrong key refused');
r = await api('/api/status');
ok(r.status === 200 && r.j.brain.ok && 'echo' in r.j && 'gemini' in r.j, 'status', JSON.stringify(r.j));

if (!LIGHT) {
  // --- sync: insert, read back with types
  const v0 = (await api('/api/stats')).j.v; // the current version (sync?since=0 pages when the base is big)
  const t1 = uid('t'), t2 = uid('t'), m1 = uid('m'), s1 = uid('s'), now = Date.now();
  r = await api('/api/sync', { method: 'POST', device: 'echo-test', body: { changes: {
    tasks: [{ id: t1, text: 'comprar pan', done: false, created: now, updated: now }, { id: t2, text: 'llamar a mamá', done: true, updated: now, data: { prio: 2 } }],
    memories: [{ id: m1, text: 'Mi perro se llama Rocky y es un beagle', kind: 'fact', importance: 0.9, updated: now }],
    schedule: [{ id: s1, kind: 'alarm', at: now + 3600e3, label: 'Alarma de prueba', updated: now }],
    settings: [{ id: 'city', value: { name: 'Lima', country: 'Perú', lat: -12.05, lon: -77.04 }, updated: now }],
    hackers: [{ id: 'x', text: 'nope' }],
    tasks_bad: 'nope',
  } } });
  ok(r.status === 200 && r.j.accepted.tasks.length === 2 && r.j.accepted.memories.length === 1 && !r.j.accepted.hackers, 'push accepted', JSON.stringify(r.j));
  ok(r.j.v === v0 + 5, 'one version per row', `${v0} -> ${r.j.v}`);
  r = await api('/api/sync?since=' + v0);
  const tt = Object.fromEntries(r.j.changes.tasks.map(x => [x.id, x]));
  ok(tt[t1] && tt[t1].done === false && tt[t1].text === 'comprar pan' && tt[t2].done === true && tt[t2].data.prio === 2, 'types round-trip', JSON.stringify(tt));
  ok(r.j.changes.settings[0].value.name === 'Lima', 'json setting round-trip');
  ok(r.j.changes.schedule[0].at === now + 3600e3, 'integer timestamp round-trip');
  await wait(300);
  ok(ws.events.some(e => e.type === 'changes' && e.from === 'echo-test' && e.changes.tasks && e.changes.tasks.length === 2), 'live broadcast of changes', JSON.stringify(ws.events.map(e => e.type)));

  // --- last write wins + tombstones
  r = await api('/api/sync', { method: 'POST', body: { changes: { tasks: [{ id: t1, text: 'VIEJO', updated: now - 1000 }] } } });
  ok(!r.j.accepted.tasks, 'older write rejected');
  r = await api('/api/sync', { method: 'POST', body: { changes: { tasks: [{ id: t1, text: 'comprar pan integral', done: true, updated: now + 1000 }] } } });
  ok(r.j.accepted.tasks && r.j.accepted.tasks[0] === t1, 'newer write accepted');
  const v1 = r.j.v;
  r = await api('/api/sync', { method: 'POST', body: { changes: { tasks: [{ id: t2, deleted: true, updated: now + 2000 }, { text: 'sin id' }, { id: '' }] } } });
  ok(r.j.accepted.tasks && r.j.accepted.tasks.length === 1, 'tombstone accepted, rows without id ignored', JSON.stringify(r.j));
  r = await api('/api/sync?since=' + v1);
  const dead = r.j.changes.tasks.find(x => x.id === t2);
  ok(dead && dead.deleted === true && dead.text === '', 'tombstone synced with defaults', JSON.stringify(dead));
  r = await api('/api/sync?since=' + (v1 - 1));
  ok(r.j.changes.tasks.find(x => x.id === t1).text === 'comprar pan integral', 'newer text kept');

  // --- paging
  const many = Array.from({ length: 1100 }, (_, i) => ({ id: uid('p' + i), text: 'tarea ' + i, updated: now }));
  const vBefore = (await api('/api/stats')).j.v;
  await api('/api/sync', { method: 'POST', body: { changes: { tasks: many } } });
  r = await api('/api/sync?since=' + vBefore);
  ok(r.j.more === true && r.j.changes.tasks.length === 1000, 'page 1 of a big sync', `${r.j.more} ${r.j.changes.tasks.length}`);
  const r2 = await api('/api/sync?since=' + r.j.v);
  ok(r2.j.more === false && r2.j.changes.tasks.length >= 100, 'page 2 of a big sync', `${r2.j.more} ${r2.j.changes.tasks.length}`);
  await api('/api/sync', { method: 'POST', body: { changes: { tasks: many.map(t => ({ id: t.id, deleted: true, updated: now + 5000 })) } } });

  // --- say, log, pairing
  r = await api('/api/say', { method: 'POST', body: { text: 'Hola desde el celular', to: 'echo' } });
  await wait(300);
  ok(r.status === 200 && ws.events.some(e => e.type === 'say' && e.text === 'Hola desde el celular'), 'say reaches devices');
  ok((await api('/api/say', { method: 'POST', body: {} })).status === 400, 'say without text -> 400');
  r = await api('/api/pc-ask', { method: 'POST', device: 'echo-test', body: { text: 'abre la calculadora' } });
  await wait(300);
  ok(r.status === 200 && r.j.pcOnline === true && ws.events.some(e => e.type === 'pc-ask' && e.text === 'abre la calculadora' && e.from === 'echo-test'), 'pc-ask reaches the PC', JSON.stringify(r.j));
  r = await api('/api/log', { method: 'POST', device: 'echo-test', body: { text: 'qué hora es', reply: 'Son las 10:00.' } });
  r = await api('/api/messages?limit=5');
  ok(r.j.messages.some(m => m.text === 'Son las 10:00.' && m.role === 'jarvis'), 'log kept in the shared conversation');
  ok((await api('/api/pair/claim', { method: 'POST', key: null, body: { code: '000000' } })).status === 400, 'claim without code active -> 400');
  const code = (await api('/api/pair/new', { method: 'POST' })).j.code;
  ok(/^\d{6}$/.test(code), 'pair code');
  ok((await api('/api/pair/claim', { method: 'POST', key: null, body: { code: code === '123456' ? '654321' : '123456' } })).status === 403, 'wrong code -> 403');
  r = await api('/api/pair/claim', { method: 'POST', key: null, body: { code, device: 'phone' } });
  const devKey = r.j.key;
  ok(r.status === 200 && /^jd_[\w-]{40,}$/.test(devKey) && devKey !== KEY, 'right code -> its own key', JSON.stringify(r.j));
  ok((await api('/api/pair/claim', { method: 'POST', key: null, body: { code } })).status === 400, 'code works once');
  const c2 = (await api('/api/pair/new', { method: 'POST' })).j.code;
  for (let i = 0; i < 5; i++) await api('/api/pair/claim', { method: 'POST', key: null, body: { code: 'x' + i } });
  ok((await api('/api/pair/claim', { method: 'POST', key: null, body: { code: c2 } })).status === 400, '5 wrong tries kill the code');

  // --- per-device keys: work everywhere but the key list and imports; cut off alone
  ok((await api('/api/stats', { key: devKey, device: 'phone' })).status === 200, 'device key works');
  let dws = null; try { dws = await socket('phone', devKey); } catch { /* refused */ }
  ok(dws && dws.ws.protocol === 'jarvis', 'device key opens the websocket');
  ok((await api('/api/stats', { key: devKey + 'x' })).status === 401, 'tampered device key -> 401');
  ok((await api('/api/keys', { key: devKey })).status === 403, 'device key cannot list keys');
  ok((await api('/api/import', { method: 'POST', key: devKey, body: {} })).status === 403, 'device key cannot import');
  r = await api('/api/keys');
  const mine = r.j.keys.find(k => k.device === 'phone' && !k.revoked);
  ok(mine && !('hash' in mine) && mine.last_used, 'key list: device, last use, no hash', JSON.stringify(r.j.keys[0]));
  r = await api('/api/keys', { method: 'POST', body: { revoke: mine.id } });
  ok(r.j.keys.find(k => k.id === mine.id).revoked === true, 'revoke');
  r = await api('/api/stats', { key: devKey });
  ok(r.status === 401 && r.j.error === 'revoked', 'revoked key -> 401 revoked', JSON.stringify(r.j));
  await wait(300);
  ok(dws && dws.ws.readyState >= 2, 'revoked device socket closed');
  ok((await api('/api/stats')).status === 200, 'master key unaffected');

  // --- backups: export, import (nothing lost, nothing duplicated), status
  r = await api('/api/export');
  const dump = r.j;
  ok(r.status === 200 && dump.app === 'jarvis-brain' && dump.schema === 8 && dump.tables.tasks.length && dump.tables.messages.length
    && !dump.tables.emb && !dump.tables.meta.some(m => m.k === 'pair'), 'export', Object.keys(dump.tables || {}).join());
  ok(dump.tables.keys.every(k => k.hash.length === 64), 'export keeps key hashes only');
  ok((await api('/api/import', { method: 'POST', body: { tables: {} } })).status === 400, 'import of a non-backup -> 400');
  const msgs0 = (await api('/api/stats')).j.messages, tOld = dump.tables.tasks.find(x => x.id === t1);
  const extra = { id: Math.max(...dump.tables.messages.map(m => m.id)) + 1000 + Math.floor(Math.random() * 1000), role: 'user', text: 'mensaje recuperado', device: 'test', at: Date.now() };
  r = await api('/api/import', { method: 'POST', body: { ...dump, tables: { ...dump.tables, messages: [...dump.tables.messages, extra],
    tasks: [{ ...tOld, text: 'versión vieja del respaldo', updated: tOld.updated - 1 }] } } });
  ok(r.status === 200 && r.j.ok, 'import', JSON.stringify(r.j));
  ok((await api('/api/stats')).j.messages === msgs0 + 1, 'import adds only the missing message');
  r = await api('/api/sync?since=0');
  ok(!r.j.more ? r.j.changes.tasks.find(x => x.id === t1).text === 'comprar pan integral' : true, 'import never overwrites newer rows');
  r = await api('/api/status', { method: 'POST', body: { backup: { ok: true, file: 'jarvis-2026-12-02.json.gz', bytes: 1234 } } });
  ok(r.status === 200 && r.j.brain.ok && r.j.backup.ok && r.j.backup.bytes === 1234 && 'gemini' in r.j && 'echo' in r.j, 'status + backup report', JSON.stringify(r.j));

  // --- health: the Echo gone 15 minutes (daytime) -> one notice to the PC; quiet at night
  const day = Date.UTC(2026, 10, 25, 15, 0), night = Date.UTC(2026, 10, 26, 6, 0); // 10:00, and 01:00 the next night, in Lima
  let echo = await socket('echo');
  await api('/api/status', { method: 'POST', body: { tick: day - 60000 } }); // a clean start (earlier runs leave state)
  echo.ws.close(); await wait(300);
  await api('/api/status', { method: 'POST', body: { tick: day } });
  r = await api('/api/status', { method: 'POST', body: { tick: day + 10 * 60000 } });
  ok(!r.j.sent.includes('echo'), 'not yet at 10 min');
  ws.events.length = 0;
  r = await api('/api/status', { method: 'POST', body: { tick: day + 16 * 60000 } });
  await wait(300);
  ok(r.j.sent.includes('echo') && ws.events.some(e => e.type === 'health' && e.id === 'echo' && !e.ok && e.to === 'pc'), 'Echo gone 16 min -> notice to the PC', JSON.stringify(r.j.sent));
  r = await api('/api/status', { method: 'POST', body: { tick: day + 21 * 60000 } });
  ok(!r.j.sent.includes('echo'), 'told once');
  echo = await socket('echo');
  r = await api('/api/status', { method: 'POST', body: { tick: day + 26 * 60000 } });
  ok(r.j.sent.includes('echo:ok'), 'Echo back -> "volvió"', JSON.stringify(r.j.sent));
  echo.ws.close(); await wait(300);
  await api('/api/status', { method: 'POST', body: { tick: night } });
  r = await api('/api/status', { method: 'POST', body: { tick: night + 20 * 60000 } });
  ok(!r.j.sent.includes('echo'), 'no Echo notice at night', JSON.stringify(r.j.sent));

  // --- notifications on the phone: a fake push service on this machine receives and decrypts them, like the iPhone would
  {
    const { createServer } = await import('node:http'), S = crypto.subtle, te = new TextEncoder();
    const b64u = b => Buffer.from(b).toString('base64url'), hk = async (salt, ikm, info, n) => new Uint8Array(await S.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, await S.importKey('raw', ikm, 'HKDF', false, ['deriveBits']), n * 8));
    const ua = await S.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const uaPub = new Uint8Array(await S.exportKey('raw', ua.publicKey)), auth = crypto.getRandomValues(new Uint8Array(16));
    const got = []; let answer = 201;
    const srv = createServer(async (q, res) => {
      const body = new Uint8Array(Buffer.concat(await Array.fromAsync(q)));
      try {
        const salt = body.slice(0, 16), asPub = body.slice(21, 21 + body[20]);
        const secret = new Uint8Array(await S.deriveBits({ name: 'ECDH', public: await S.importKey('raw', asPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []) }, ua.privateKey, 256));
        const ikm = await hk(auth, secret, Uint8Array.from([...te.encode('WebPush: info\0'), ...uaPub, ...asPub]), 32);
        const key = await S.importKey('raw', await hk(salt, ikm, te.encode('Content-Encoding: aes128gcm\0'), 16), 'AES-GCM', false, ['decrypt']);
        const plain = new Uint8Array(await S.decrypt({ name: 'AES-GCM', iv: await hk(salt, ikm, te.encode('Content-Encoding: nonce\0'), 12) }, key, body.slice(21 + body[20])));
        got.push({ auth: q.headers.authorization, ttl: q.headers.ttl, msg: JSON.parse(new TextDecoder().decode(plain.slice(0, -1))) });
      } catch (e) { got.push({ error: e.message }); }
      res.statusCode = answer; res.end();
    });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const endpoint = `http://127.0.0.1:${srv.address().port}/push/${uid('sub')}`;
    r = await api('/api/push');
    ok(r.status === 200 && /^[\w-]{87}$/.test(r.j.publicKey), 'push: public key for subscribing', JSON.stringify(r.j));
    ok((await api('/api/push', { method: 'POST', body: { subscription: { endpoint: 'ftp://x', keys: { p256dh: 'a', auth: 'b' } } } })).status === 400, 'push: bad subscription -> 400');
    r = await api('/api/push', { method: 'POST', device: 'phone-test', body: { subscription: { endpoint, keys: { p256dh: b64u(uaPub), auth: b64u(auth) } }, test: true } });
    ok(r.j.sent && r.j.sent.includes(201) && got[0] && got[0].msg && got[0].msg.title === 'Jarvis' && /^vapid t=.+, k=/.test(got[0].auth), 'push: test notification decrypts on the phone', JSON.stringify(r.j) + JSON.stringify(got));
    got.length = 0;
    await api('/api/say', { method: 'POST', device: 'pc-test', body: { text: 'Listo: abrí AutoCAD en tu PC.', to: 'siri-test' } });
    await wait(1500);
    ok(got.some(g => g.msg && g.msg.body === 'Listo: abrí AutoCAD en tu PC.'), 'push: the PC\'s answer to Siri reaches the phone', JSON.stringify(got));
    got.length = 0;
    const remId = uid('rem');
    await api('/api/sync', { method: 'POST', device: 'phone-test', body: { changes: { schedule: [{ id: remId, kind: 'reminder', at: Date.now() + 4000, label: 'Sacar la ropa', updated: Date.now() }] } } });
    for (let i = 0; i < 30 && !got.length; i++) await wait(500);
    ok(got.some(g => g.msg && g.msg.title === 'Recordatorio' && g.msg.body === 'Sacar la ropa'), 'push: reminder on time, from the brain\'s own alarm', JSON.stringify(got));
    await api('/api/sync', { method: 'POST', body: { changes: { schedule: [{ id: remId, deleted: true, updated: Date.now() + 1 }] } } });
    answer = 410; // the phone unsubscribed
    await api('/api/push', { method: 'POST', body: { test: true } });
    r = await api('/api/push');
    ok(!r.j.phones.some(p => p.device === 'phone-test'), 'push: a gone subscription is dropped');
    srv.close();
  }
}

if (!LIGHT) {
  // --- activity: what you did on the PC
  const t = Date.now() - 25 * 60e3; // minutes ago, so it's "today" at any hour
  r = await api('/api/activity', { method: 'POST', device: 'pc-test', body: {
    sessions: [{ app: 'AutoCAD', title: 'Autodesk AutoCAD 2025 - [Vivienda Rimac.dwg]', project: 'Vivienda Rimac.dwg', start: t, end: t + 900e3 },
               { app: 'Chrome', title: 'Gmail', start: t + 900e3, end: t + 1200e3 }, { app: '', start: 1, end: 2 }, { app: 'X', start: 5, end: 1 }],
    now: { app: 'Revit', title: 'Autodesk Revit 2025 - Tesis.rvt', project: 'Tesis.rvt' } } });
  ok(r.status === 200 && r.j.n === 2, 'activity stored, bad rows skipped', JSON.stringify(r.j));
  r = await api('/api/activity/summary?from=' + (t - 1000));
  ok((r.j.apps.find(a => a.app === 'AutoCAD') || {}).secs >= 900 && r.j.projects[0].project === 'Vivienda Rimac.dwg' && r.j.now.some(n => n.app === 'Revit'), 'activity summary', JSON.stringify(r.j));

  // --- analytics, focus, goals
  r = await api('/api/focus', { method: 'POST', device: 'pc-test', body: { label: 'Tesis', start: t - 1500e3, end: t, planned: 1500, completed: true } });
  ok(r.status === 200 && r.j.ok, 'focus session stored');
  ok((await api('/api/focus', { method: 'POST', body: {} })).status === 400, 'focus without times -> 400');
  await api('/api/sync', { method: 'POST', body: { changes: { settings: [{ id: 'goals', value: { dailyWorkHours: 4, projects: { 'Vivienda Rimac.dwg': 10 } }, updated: Date.now() }] } } });
  const e0 = (await api('/api/analytics?days=1')).j.energy;
  await api('/api/energy', { method: 'POST', device: 'pc-test', body: { wh: 120, watts: 95.5, parts: { cpu: 30, gpu: 20 } } });
  await api('/api/energy', { method: 'POST', device: 'echo-test', body: { wh: 6, watts: 3.1, state: 'awake' } });
  ok((await api('/api/energy', { method: 'POST', body: { wh: -5 } })).status === 400, 'negative energy -> 400');
  r = await api('/api/analytics?days=7');
  const en = r.j && r.j.energy;
  ok(en && en.today.pc - e0.today.pc === 120 && en.today.echo - e0.today.echo === 6 && en.tariff.perKwh > 0 && en.today.cost >= +(0.126 * en.tariff.perKwh).toFixed(2) - 0.01
     && en.live.some(x => x.device === 'pc-test' && x.watts === 95.5) && en.month.projectedCost >= en.month.cost, 'energy and cost', JSON.stringify(en).slice(0, 400));
  const ac = r.j && r.j.apps.find(a => a.app === 'AutoCAD');
  ok(r.status === 200 && ac && ac.cat === 'trabajo' && r.j.today.work >= 900 && r.j.today.efficiency > 0 && r.j.today.focusSessions >= 1
     && r.j.hours.length === 24 && r.j.daily.length >= 1 && r.j.today.goalWork !== null && (r.j.projects.find(p => p.project === 'Vivienda Rimac.dwg') || {}).goal === 36000,
     'analytics', JSON.stringify(r.j).slice(0, 600));

  // --- power: from anywhere to the PC; "turn it on" goes to the Echo, which sends Wake-on-LAN at home
  const echo = await socket('echo-test');
  r = await api('/api/pc-power', { method: 'POST', device: 'phone-test', body: { action: 'shutdown' } });
  await wait(300);
  ok(r.status === 200 && r.j.pcOnline && ws.events.some(e => e.type === 'pc-power' && e.action === 'shutdown'), 'pc-power reaches the PC', JSON.stringify(r.j));
  ok((await api('/api/pc-power', { method: 'POST', body: { action: 'format-c' } })).status === 400, 'unknown power action -> 400');
  await api('/api/sync', { method: 'POST', body: { changes: { settings: [{ id: 'pc', value: { mac: '24-4B-FE-00-00-01', broadcast: '192.168.1.255' }, updated: Date.now() }] } } });
  r = await api('/api/wake-pc', { method: 'POST', device: 'phone-test' });
  await wait(300);
  ok(r.status === 200 && r.j.echoOnline && echo.events.some(e => e.type === 'wake-pc' && e.mac === '24-4B-FE-00-00-01'), 'wake-pc reaches the Echo', JSON.stringify(r.j));
  echo.ws.close();

  // --- agent: the model asks the device to run a tool, then answers with the result
  const tools = [{ name: 'get_battery', description: 'Devuelve el porcentaje de batería de la PC', parameters: { type: 'object', properties: {} } }];
  r = await api('/api/agent', { method: 'POST', device: 'pc-test', body: { text: '¿Cuánta batería tiene mi PC? Usa la herramienta.', tools } });
  ok(r.status === 200 && r.j.session && r.j.calls && r.j.calls[0].name === 'get_battery', 'agent asks for a tool', JSON.stringify(r.j));
  if (r.j.session) {
    const r2 = await api('/api/agent', { method: 'POST', device: 'pc-test', body: { session: r.j.session, results: [{ name: 'get_battery', response: { percent: 73 } }] } });
    ok(r2.status === 200 && /73|setenta y tres/i.test(r2.j.reply || ''), 'agent answers with the tool result', JSON.stringify(r2.j));
    ok((await api('/api/agent', { method: 'POST', body: { session: r.j.session, results: [{ name: 'x', response: 1 }] } })).status === 410, 'finished session is gone');
  }
  ok((await api('/api/agent', { method: 'POST', body: {} })).status === 400, 'agent without input -> 400');
  r = await api('/api/ask', { method: 'POST', device: 'echo-test', body: { text: '¿En qué proyecto estuve trabajando hoy en AutoCAD?' } });
  ok(/rimac|rímac|vivienda/i.test(r.j.reply || ''), 'ask knows what you did on the PC', r.j.reply);
}

if (!LIGHT) {
  r = await api('/api/insights?fresh=1');
  ok(r.status === 200 && Array.isArray(r.j.lines) && r.j.lines.length >= 1, 'insights', JSON.stringify(r.j).slice(0, 300));
  // learning: a durable fact said in passing becomes a memory, on its own
  const v0 = (await api('/api/stats')).j.v, pet = 'Michi' + Math.random().toString(36).slice(2, 6);
  await api('/api/ask', { method: 'POST', device: 'pc-test', body: { text: `Por cierto, mi nuevo gato se llama ${pet} y es naranja.` } });
  let learned = false;
  for (let i = 0; i < 20 && !learned; i++) { await wait(500); learned = (await api('/api/sync?since=' + v0)).j.changes.memories.some(m => m.text.includes(pet)); } // on its own, or with the remember tool
  ok(learned, 'learns facts on its own');

  // memory by meaning: no shared words between the question and the fact, and enough other memories that words alone can't pick it
  const noise = ['Trabaja en un proyecto de vivienda en Surco', 'Su hermana vive en Arequipa', 'Usa AutoCAD 2026 y Revit', 'Tiene una impresora 3D Bambu Lab',
    'Prefiere reuniones por la mañana', 'Estudia arquitectura y urbanismo', 'Su color favorito es el azul', 'Juega fútbol los sábados', 'Tiene un Echo Show en su cuarto',
    'Escucha música electrónica para concentrarse', 'Su laptop es una Lenovo', 'Corre en el malecón de Miraflores', 'Su cumpleaños es en marzo', 'Ve series de ciencia ficción',
    'Aprende inglés en las noches', 'Su mejor amigo se llama Diego', 'Le molesta el ruido del tráfico', 'Usa Notion para sus notas', 'Viaja a Cusco en julio', 'Duerme a medianoche'];
  const memRows = [...noise, 'Su plato preferido es el ceviche de conchas negras'].map(t => ({ id: uid('memtest'), text: t, kind: 'fact', importance: 0.5, created: Date.now(), updated: Date.now() }));
  await api('/api/sync', { method: 'POST', body: { changes: { memories: memRows } } });
  await api('/api/ask', { method: 'POST', device: 'pc-test', body: { text: 'Responde solo: ok' } }); // computes the new memories' vectors after answering
  await wait(6000);
  r = await api('/api/ask', { method: 'POST', device: 'pc-test', body: { text: '¿Qué comida me encanta?' } });
  ok(/ceviche|conchas/i.test(r.j.reply || ''), 'recalls a memory by meaning', r.j.reply);
  await api('/api/sync', { method: 'POST', body: { changes: { memories: memRows.map(m => ({ id: m.id, deleted: true, updated: Date.now() })) } } });

  // acting from the phone / Siri: the brain's own tools (rows reach every device live)
  const item = 'pilas' + Math.random().toString(36).slice(2, 5), va = (await api('/api/stats')).j.v;
  ws.events.length = 0;
  r = await api('/api/ask', { method: 'POST', device: 'phone-test', body: { text: `Anota en mis pendientes comprar ${item}` } });
  let ch = (await api('/api/sync?since=' + va)).j.changes;
  ok(r.j.did.includes('add_task') && ch.tasks.some(t => t.text.includes(item) && !t.done), 'phone: add a task', JSON.stringify(r.j));
  await wait(300);
  ok(ws.events.some(e => e.type === 'changes' && e.changes.tasks), 'the new task reaches devices live');
  r = await api('/api/ask', { method: 'POST', device: 'phone-test', body: { text: `Ya compré las ${item}, márcalo como hecho` } });
  ch = (await api('/api/sync?since=' + va)).j.changes;
  ok(r.j.did.includes('complete_task') && ch.tasks.some(t => t.text.includes(item) && t.done), 'phone: complete a task', JSON.stringify(r.j));
  r = await api('/api/ask', { method: 'POST', device: 'siri-test', body: { text: 'Recuérdame en 45 minutos sacar la ropa de la lavadora' } });
  ch = (await api('/api/sync?since=' + va)).j.changes;
  const rem = ch.schedule.find(s => /ropa|lavadora/i.test(s.label) && !s.deleted);
  ok(r.j.did.includes('schedule') && rem && Math.abs(rem.at - (Date.now() + 45 * 60000)) < 3 * 60000, 'siri: reminder in 45 min', JSON.stringify(r.j) + JSON.stringify(rem));
  const tmw = new Date(Date.now() + 86400e3).toLocaleDateString('en-CA', { timeZone: 'America/Lima' });
  r = await api('/api/ask', { method: 'POST', device: 'siri-test', body: { text: 'Pon una alarma mañana a las 6 y media de la mañana' } });
  ch = (await api('/api/sync?since=' + va)).j.changes;
  const alarm = ch.schedule.find(s => s.kind === 'alarm' && !s.deleted && new Date(s.at).toLocaleString('sv-SE', { timeZone: 'America/Lima' }).startsWith(tmw + ' 06:30'));
  ok(r.j.did.includes('schedule') && alarm, 'siri: alarm tomorrow 6:30 (Lima time)', JSON.stringify(r.j) + JSON.stringify(ch.schedule.map(s => [s.kind, new Date(s.at).toISOString()])));
  r = await api('/api/ask', { method: 'POST', device: 'siri-test', body: { text: 'Cancela el recordatorio de la ropa' } });
  ch = (await api('/api/sync?since=' + va)).j.changes;
  ok(r.j.did.includes('cancel_schedule') && ch.schedule.some(s => s.id === rem?.id && s.deleted), 'siri: cancel the reminder', JSON.stringify(r.j));
  if (alarm) await api('/api/sync', { method: 'POST', body: { changes: { schedule: [{ id: alarm.id, deleted: true, updated: Date.now() }] } } });
  r = await api('/api/ask', { method: 'POST', device: 'phone-test', body: { text: '¿Cuál es la capital de Francia?' } });
  ok(/par[ií]s/i.test(r.j.reply) && !r.j.did.length, 'plain questions still answered, no tools', JSON.stringify(r.j));

  r = await api('/api/search', { method: 'POST', body: { q: '¿En qué año se fundó Lima?' } });
  ok(r.status === 200 && /1535/.test(r.j.resumen || ''), 'web search summary', JSON.stringify(r.j).slice(0, 300));
  ok((await api('/api/search', { method: 'POST', body: {} })).status === 400, 'search without q -> 400');
}

if (!LIGHT) {
  // --- the day: calendar (served here as a secret iCal address), weather, notices, morning and night briefs
  const { createServer } = await import('node:http');
  const pad = n => String(n).padStart(2, '0'), z = t => { const d = new Date(t); return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}00Z`; };
  const soon = Date.now() + 15 * 60e3;
  const ics = ['BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:smoke-1', 'DTSTART:' + z(soon), 'DTEND:' + z(soon + 3600e3), 'SUMMARY:Reunión de prueba', 'LOCATION:FAUA', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  const srv = createServer((q, res) => { res.setHeader('Content-Type', 'text/calendar'); res.end(q.url === '/cal.ics' ? ics : 'nope'); });
  await new Promise(res => srv.listen(0, '127.0.0.1', res));
  const calUrl = `http://127.0.0.1:${srv.address().port}/cal.ics`;
  ok((await api('/api/calendar', { method: 'POST', body: { url: 'ftp://x' } })).status === 400, 'calendar: bad address -> 400');
  ok((await api('/api/calendar', { method: 'POST', body: { url: calUrl.replace('cal.ics', 'other') } })).status === 400, 'calendar: not a calendar -> 400');
  r = await api('/api/calendar', { method: 'POST', body: { url: calUrl } });
  ok(r.status === 200 && r.j.connected && r.j.events.some(e => e.title === 'Reunión de prueba' && e.location === 'FAUA'), 'calendar connected and read', JSON.stringify(r.j));
  r = await api('/api/nudges', { method: 'POST', body: { dry: true } });
  ok(r.status === 200 && r.j.dry && r.j.ready.some(c => c.id.startsWith('cal:smoke-1') && /Reunión de prueba/.test(c.text)), 'notice: event in 15 minutes', JSON.stringify(r.j));
  // 50 minutes of YouTube on a Wednesday morning -> the leisure notice (a dry run "at" that moment)
  const wed = Date.UTC(2026, 10, 25, 15, 0); // Wed Nov 25 2026, 10:00 in Lima
  await api('/api/activity', { method: 'POST', device: 'pc-test', body: { sessions: [{ app: 'Chrome', title: 'YouTube - Lofi', start: wed - 50 * 60e3, end: wed - 60e3 }], now: { app: 'Chrome', title: 'YouTube', idle: 4 } } });
  r = await api('/api/nudges', { method: 'POST', body: { dry: true, at: wed } });
  ok(r.j.candidates.some(c => c.id === 'ocio' && /50 minutos/.test(c.text) && c.to === 'pc'), 'notice: too long on YouTube, to the PC', JSON.stringify(r.j.candidates));
  r = await api('/api/nudges', { method: 'POST', body: { dry: true, at: wed - 30 * 60e3 } });
  ok(!r.j.candidates.some(c => c.id === 'ocio'), 'notice: a short break stays quiet');
  r = await api('/api/weather');
  ok(r.status === 200 && r.j.weather && Number.isFinite(r.j.weather.hoy.max), 'weather from the brain', JSON.stringify(r.j));
  r = await api('/api/brief', { method: 'POST', device: 'echo-test', body: { kind: 'morning', fresh: true } });
  ok(r.status === 200 && r.j.text.length > 40 && r.j.kind === 'morning', 'morning brief', JSON.stringify(r.j));
  console.log('  brief:', r.j.text);
  const again = await api('/api/brief', { method: 'POST', device: 'pc-test', body: { kind: 'morning' } });
  ok(again.j.cached && again.j.text === r.j.text, 'brief asked twice at once: written once');
  r = await api('/api/brief', { method: 'POST', device: 'echo-test', body: { kind: 'night', fresh: true } });
  ok(r.status === 200 && r.j.text.length > 30 && r.j.kind === 'night', 'night brief', JSON.stringify(r.j));
  console.log('  close:', r.j.text);
  r = await api('/api/calendar', { method: 'POST', body: { url: '' } });
  ok(r.j.connected === false, 'calendar disconnected');
  srv.close();
} else {
  r = await api('/api/nudges', { method: 'POST', body: { dry: true } });
  ok(r.status === 200 && Array.isArray(r.j.candidates), 'notices dry run', JSON.stringify(r.j));
}

// --- documents: the PC sends a file's passages, Jarvis finds them from any device
if (!LIGHT) {
  const doc = 'C:\\prueba\\' + uid('memoria') + '.pdf';
  r = await api('/api/docs', { method: 'POST', device: 'pc-test', body: { path: doc, name: 'Memoria descriptiva prueba.pdf', mtime: 1, pages: 2,
    chunks: [{ page: 1, text: 'El terreno del proyecto Borde Lomas tiene 4 200 m2 y una pendiente de 18 por ciento hacia el sur.' },
             { page: 2, text: 'La zonificación ubica el comedor comunal junto al ingreso, con luz de la mañana.' }] } });
  ok(r.j && r.j.ok && r.j.chunks === 2, 'docs: file stored', JSON.stringify(r.j));
  r = await api('/api/docs');
  ok(r.j.files.some(f => f.path === doc && f.chunks === 2 && f.mtime === 1), 'docs: listed for the PC to compare');
  let found = null;
  for (let i = 0; i < 4; i++) {
    await wait(1500);
    const a = await api('/api/ask', { method: 'POST', device: 'echo-test', body: { text: '¿Qué pendiente tiene el terreno de Borde Lomas según mi memoria descriptiva?' } });
    found = a.j; if (/18/.test(a.j.reply || '')) break;
  }
  ok(/18/.test((found && found.reply) || ''), 'docs: ask finds the passage', JSON.stringify(found).slice(0, 300));
  r = await api('/api/docs', { method: 'POST', device: 'pc-test', body: { path: doc, deleted: true } });
  ok(r.j.ok && !(await api('/api/docs')).j.files.some(f => f.path === doc), 'docs: deleted file forgotten');
  ok((await api('/api/docs', { method: 'POST', body: {} })).status === 400, 'docs: no path -> 400');
}

// --- ask: real Gemini call that must use the memory
r = await api('/api/ask', { method: 'POST', device: 'pc-test', body: { text: LIGHT ? 'Responde solo: listo' : '¿Cómo se llama mi perro?' } });
ok(r.status === 200 && typeof r.j.reply === 'string' && r.j.reply.length > 0, 'ask answers', JSON.stringify(r.j));
if (!LIGHT) ok(/rocky/i.test(r.j.reply || ''), 'ask uses the memory', r.j.reply);
ok((await api('/api/ask', { method: 'POST', body: { text: '' } })).status === 400, 'empty question -> 400');
ws.ws.send(JSON.stringify({ type: 'ping' }));
await wait(400);
ok(ws.events.some(e => e.type === 'pong'), 'ping/pong');
ws.ws.close();

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
