// Jarvis's brain on Cloudflare.
//
// One Worker (auth, CORS, static web app) in front of ONE Durable Object, "Brain", that holds:
//  - the memory: SQLite inside the Durable Object (same machine as the logic: queries take microseconds,
//    no network hop like D1). One object per user, so more users later = more objects, no redesign.
//  - the live link to every device (Echo, PC, phone): WebSockets with hibernation (idle sockets cost nothing).
//
// Sync model (offline-friendly, last write wins):
//  - synced tables share: id TEXT (made by the client, so it can create rows offline), updated (ms, client
//    clock), v (global version, assigned here), deleted (tombstone, so other devices learn about deletions).
//  - a device asks "changes since version N" and pushes full rows; the newer `updated` wins.
//  - every accepted change is broadcast to the other devices at once.
//  - a `data` JSON column on each table carries new fields without migrations.

import { DurableObject } from 'cloudflare:workers';
import * as webpush from './push.js';
import { eventsBetween, parts, zoned } from './ics.js';

const TZ_DEFAULT = 'America/Lima';
const MODELS = ['gemini-flash-lite-latest', 'gemini-3.1-flash-lite']; // fastest first; the second if the first is down
const PAGE = 1000;                                                   // rows per table per sync response

// Synced tables: column -> [type, default]. Types: s string, i integer, n number, b boolean (0/1), j JSON text.
const TABLES = {
  tasks:    { text: ['s', ''], done: ['b', 0], due: ['i', null], list: ['s', 'inbox'], created: ['i', null], data: ['j', null] },
  memories: { text: ['s', ''], kind: ['s', 'fact'], tags: ['s', null], importance: ['n', 0.5], source: ['s', null], created: ['i', null], data: ['j', null] },
  schedule: { kind: ['s', 'reminder'], at: ['i', 0], label: ['s', ''], created: ['i', null], data: ['j', null] },
  settings: { value: ['j', null] }, // id = setting name (city, home, persona, tz...)
};

// Schema migrations, applied once each, in order (meta.schema = how many have run). Never edit a shipped one: append.
const MIGRATIONS = [
  [
    `CREATE TABLE meta (k TEXT PRIMARY KEY, val TEXT)`,
    `CREATE TABLE tasks (id TEXT PRIMARY KEY, text TEXT NOT NULL DEFAULT '', done INTEGER NOT NULL DEFAULT 0, due INTEGER,
       list TEXT NOT NULL DEFAULT 'inbox', created INTEGER, data TEXT, updated INTEGER NOT NULL, v INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0)`,
    `CREATE INDEX tasks_v ON tasks(v)`,
    `CREATE INDEX tasks_open ON tasks(deleted, done, due)`,
    `CREATE TABLE memories (id TEXT PRIMARY KEY, text TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT 'fact', tags TEXT,
       importance REAL NOT NULL DEFAULT 0.5, source TEXT, created INTEGER, data TEXT, updated INTEGER NOT NULL, v INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0)`,
    `CREATE INDEX memories_v ON memories(v)`,
    `CREATE INDEX memories_rank ON memories(deleted, importance, updated)`,
    `CREATE TABLE schedule (id TEXT PRIMARY KEY, kind TEXT NOT NULL DEFAULT 'reminder', at INTEGER NOT NULL DEFAULT 0, label TEXT NOT NULL DEFAULT '',
       created INTEGER, data TEXT, updated INTEGER NOT NULL, v INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0)`,
    `CREATE INDEX schedule_v ON schedule(v)`,
    `CREATE INDEX schedule_at ON schedule(deleted, at)`,
    `CREATE TABLE settings (id TEXT PRIMARY KEY, value TEXT, updated INTEGER NOT NULL, v INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0)`,
    `CREATE INDEX settings_v ON settings(v)`,
    `CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, role TEXT NOT NULL, text TEXT NOT NULL, device TEXT, brain TEXT,
       at INTEGER NOT NULL, data TEXT)`,
    `CREATE INDEX messages_at ON messages(at)`,
    `CREATE TABLE devices (id TEXT PRIMARY KEY, kind TEXT, last_seen INTEGER NOT NULL, data TEXT)`,
    `INSERT INTO meta (k, val) VALUES ('v', '0')`,
  ],
  [ // 2: what you do on the PC (one row per stretch of time in one window), for "¿qué hice hoy?"
    `CREATE TABLE activity (id INTEGER PRIMARY KEY AUTOINCREMENT, device TEXT NOT NULL, app TEXT NOT NULL, title TEXT,
       project TEXT, start INTEGER NOT NULL, end INTEGER NOT NULL, secs INTEGER NOT NULL, data TEXT)`,
    `CREATE INDEX activity_start ON activity(start)`,
    `CREATE INDEX activity_project ON activity(project, start)`,
  ],
  [ // 3: focus sessions (the PC's focus timer), for the dashboard and "¿cuántas sesiones de enfoque hice?"
    `CREATE TABLE focus (id INTEGER PRIMARY KEY AUTOINCREMENT, device TEXT, label TEXT, project TEXT, start INTEGER NOT NULL, end INTEGER NOT NULL,
       planned INTEGER, completed INTEGER NOT NULL DEFAULT 0)`,
    `CREATE INDEX focus_start ON focus(start)`,
  ],
  [ // 4: electricity per device and day (Wh), for "¿cuánto gasté de luz?"
    `CREATE TABLE energy (device TEXT NOT NULL, day TEXT NOT NULL, wh REAL NOT NULL DEFAULT 0, PRIMARY KEY (device, day))`,
  ],
  [ // 5: each memory's meaning as a vector (Gemini embeddings), so "¿qué bebida me gusta?" finds "le gusta el café"
    `CREATE TABLE emb (id TEXT PRIMARY KEY, updated INTEGER NOT NULL, vec BLOB NOT NULL)`,
  ],
  [ // 6: one key per paired device (only its sha256 is kept), so a lost phone is cut off without touching the others
    `CREATE TABLE keys (id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, device TEXT, created INTEGER NOT NULL, last_used INTEGER, revoked INTEGER NOT NULL DEFAULT 0)`,
  ],
  [ // 7: phones that receive notifications (Web Push subscriptions)
    `CREATE TABLE push (endpoint TEXT PRIMARY KEY, device TEXT, keys TEXT NOT NULL, created INTEGER NOT NULL, last_ok INTEGER)`,
  ],
  [ // 8: his documents (sent by the PC): one row per file, its text in passages with their meaning vectors
    `CREATE TABLE docs (path TEXT PRIMARY KEY, name TEXT NOT NULL, folder TEXT, mtime INTEGER NOT NULL, size INTEGER, pages INTEGER, chunks INTEGER NOT NULL DEFAULT 0, device TEXT, updated INTEGER NOT NULL)`,
    `CREATE TABLE doc_chunks (id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, page INTEGER, text TEXT NOT NULL, vec BLOB)`,
    `CREATE INDEX doc_chunks_path ON doc_chunks(path)`,
  ],
];
const PUSH_SUBJECT = 'https://jarvis-brain.jorgelvl133.workers.dev'; // who sends (VAPID); never the user's email
// deeper thinking (analysis, plans, images, voice) at low thinking effort: ~5 s. Measured Dec 2026: 3.5-flash ~30 s, flash-latest often 503.
const MODELS_SMART = ['gemini-3-flash-preview', 'gemini-flash-lite-latest'];
const MODELS_BRIEF = [...MODELS_SMART, 'gemini-3.1-flash-lite']; // the daily reports: every model before the plain fallback
const THINK_LOW = new Set(['gemini-3-flash-preview']);
// what kind of time each app / window is (title beats app: YouTube in Chrome is leisure). User overrides: setting "categories".
const CATEGORIES = [
  ['ocio', /youtube|netflix|twitch|tiktok|instagram|facebook|prime video|disney|steam|epic games|riot|valorant|league of|minecraft|roblox|\bgame\b|juego/i],
  ['comunicación', /whatsapp|gmail|outlook|correo|teams|zoom|meet\b|telegram|slack|discord/i],
  ['trabajo', /autocad|revit|sketchup|lumion|enscape|twinmotion|rhino|archicad|3ds max|blender|word|excel|powerpoint|acrobat|\.pdf|\.docx?|vs code|visual studio|terminal|powershell|consola|claude|chatgpt|gemini|notion|obsidian|photoshop|illustrator|indesign|cura|prusaslicer|bambu|orcaslicer|tesis|\.dwg|\.rvt|\.skp/i],
  ['navegación', /chrome|edge|firefox|brave|opera|explorador/i],
];
// Lima residential tariff (BT5B, 31-140 kWh block): Pluz Nov 2026 63.18 ctm/kWh + 18% IGV. Editable: setting "tariff" {perKwh}.
const TARIFF_DEFAULT = { perKwh: 0.75, currency: 'S/', note: 'BT5B Lima, con IGV' };
const AGENT_STEPS = 20;     // tool rounds per question, at most (the PC chains several: look, click, type, check)
// a reply that says it already did something ("he creado", "listo, lo moví") — for catching made-up actions
const CLAIMS_ACTION = /\b(he|ya|acabo de)\s+(\S+\s+)?\S+(ado|ido|ierto|echo|esto|ito|uelto)\b|^\s*(listo|hecho)\b|\b(lo|la|los|las) (mov[ií]|cre[eé]|orden[eé]|abr[ií]|guard[eé]|borr[eé]|cerr[eé]|puse|agregu[eé])(?![a-záéíóú])/i;
const EMBED = 'gemini-embedding-001', EMBED_DIMS = 256;
const DOC_EMBED_DAY = 600; // of the 1000 free embeddings a day: the other 400 keep memory and document search working for questions
const SESSION_MS = 5 * 60000; // an agent conversation waiting for a device's tool results expires after this

const CORS = {
  'Access-Control-Allow-Origin': '*', // auth is a bearer key, never cookies, so any origin is fine (the Echo page is file://)
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Device',
  'Access-Control-Max-Age': '86400',
};
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS } });
const fold = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const STOP = new Set(('el la los las un una unos unas de del en mi mis tu tus que y o a al se es son esta estan donde como cuando ' +
  'por para con sin sobre muy mas pero ya lo le les me te nos fue ser tiene tengo hay eso esto esa este').split(' '));
// questions worth the slower, deeper model: analysis, plans, advice, writing, long asks
const smart = t => t.length > 220 || /analiz|planif|plan de|estrateg|compar|por qu[eé]|expl[ií]ca|resum|eficien|productiv|consej|recomiend|redact|escr[ií]be|c[oó]digo|calcul|organiza|prioriz|mejorar/i.test(t);
// names and numbers in a sentence (capitalized words after the first, digits), folded like words()
const names_ = s => String(s).split(/\s+/).slice(1).filter(x => /^[A-ZÁÉÍÓÚÑ]|\d/.test(x)).flatMap(words);
const words = s => fold(s).replace(/[^a-z0-9ñ ]/g, ' ').split(/\s+/).filter(w => w.length > 2 && !STOP.has(w));

// Constant-time comparison so the key can't be guessed byte by byte from response times.
function sameKey(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !b) return false;
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  let d = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) d |= (x[i] || 0) ^ (y[i] || 0);
  return d === 0;
}

const b64url = b => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function sha256hex(s) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  return [...d].map(x => x.toString(16).padStart(2, '0')).join('');
}
// what a backup holds (emb, the meaning vectors, is rebuilt from the memories)
const EXPORT_TABLES = [...Object.keys(TABLES), 'messages', 'devices', 'activity', 'focus', 'energy', 'meta', 'keys', 'push'];

// The key travels as "Authorization: Bearer <key>", or for WebSockets (browsers can't set headers) as the second
// subprotocol: new WebSocket(url, ['jarvis', key]).
function requestKey(req) {
  const h = req.headers.get('Authorization') || '';
  if (h.startsWith('Bearer ')) return h.slice(7).trim();
  const p = (req.headers.get('Sec-WebSocket-Protocol') || '').split(',').map(s => s.trim());
  return p[0] === 'jarvis' ? p[1] || '' : '';
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(req); // the PC/phone web app
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (url.pathname === '/api/health') return json({ ok: true, name: 'jarvis-brain' });
    // the master key is checked here; a paired device's own key is checked by the Brain (it has the list). Overwrites any client value.
    const k = requestKey(req), master = sameKey(k, env.BRAIN_KEY);
    if (!master && !k.startsWith('jd_') && url.pathname !== '/api/pair/claim') return json({ error: 'unauthorized' }, 401);
    const h = new Headers(req.headers);
    h.set('X-Jarvis-Auth', master ? 'master' : 'device');
    return env.BRAIN.get(env.BRAIN.idFromName('main')).fetch(new Request(req, { headers: h }));
  },
};

export class Brain extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.vecs = null;          // memory id -> {updated, v: Float32Array}, loaded on first use
    this.sessions = new Map(); // agent conversations waiting for a device's tool results (in memory: they last minutes)
    ctx.blockConcurrencyWhile(async () => this.migrate());
  }

  migrate() {
    let done = 0;
    try { done = Number(this.getMeta('schema') || 0); } catch { done = 0; } // no meta table yet: a brand-new brain
    for (; done < MIGRATIONS.length; done++) {
      for (const stmt of MIGRATIONS[done]) this.sql.exec(stmt);
      this.setMeta('schema', String(done + 1));
    }
  }

  getMeta(k) { const r = this.sql.exec(`SELECT val FROM meta WHERE k = ?`, k).toArray()[0]; return r ? r.val : null; }
  setMeta(k, val) { this.sql.exec(`INSERT INTO meta (k, val) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET val = excluded.val`, k, val); }
  version() { return Number(this.getMeta('v') || 0); }
  nextV() { const v = this.version() + 1; this.setMeta('v', String(v)); return v; }

  async fetch(req) {
    const url = new URL(req.url), path = url.pathname, device = (req.headers.get('X-Device') || url.searchParams.get('device') || 'web').slice(0, 40);
    try {
      const master = req.headers.get('X-Jarvis-Auth') === 'master';
      if (!master && path !== '/api/pair/claim') { // the only call without a key: trading a 6-digit code for one
        const bad = await this.checkKey(requestKey(req));
        if (bad) return json({ error: bad }, 401);
        if (['/api/keys', '/api/import'].includes(path)) return json({ error: 'solo con la clave principal' }, 403);
      }
      if (path === '/api/ws') return this.openSocket(req, device);
      if (path !== '/api/pair/claim') this.seen(device);
      this.ensureAlarm();
      const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {};
      switch (path) {
        case '/api/sync':
          if (req.method === 'GET') return json(this.changes(Number(url.searchParams.get('since') || 0)));
          return json(this.push(body.changes || {}, device));
        case '/api/ask': return json(await this.ask(body, device));
        case '/api/search': return json(await this.search(body));
        case '/api/agent': return json(await this.agent(body, device));
        case '/api/activity': return json(this.addActivity(body, device));
        case '/api/activity/summary': return json(this.activitySummary(Number(url.searchParams.get('from') || 0), Number(url.searchParams.get('to') || 0)));
        case '/api/log': return json(this.log(body, device));
        case '/api/messages': return json({ messages: this.recent(Math.min(200, Number(url.searchParams.get('limit') || 50))) });
        case '/api/say': return json(this.say(body, device));
        case '/api/pc-ask': return json(this.pcAsk(body, device));
        case '/api/pc-power': return json(this.pcPower(body, device));
        case '/api/wake-pc': return json(this.wakePc(device));
        case '/api/analytics': return json(this.analytics(Number(url.searchParams.get('days') || 7)));
        case '/api/insights': return json(await this.insights(url.searchParams.get('fresh') === '1'));
        case '/api/focus': return json(this.addFocus(body, device));
        case '/api/energy': return json(this.addEnergy(body, device));
        case '/api/pair/new': return json(this.pairNew());
        case '/api/pair/claim': return json(...(await this.pairClaim(body)));
        case '/api/stats': return json(this.stats());
        case '/api/brief': return json(await this.brief(body, device));
        case '/api/calendar': return json(await this.calendarApi(req.method, body, Number(url.searchParams.get('days') || 1)));
        case '/api/weather': return json({ weather: await this.weather() });
        case '/api/nudges': return json(await this.nudgeTick(Number(body.at) || Date.now(), { dry: body.dry !== false }));
        case '/api/keys': return json(this.keysApi(req.method, body));
        case '/api/push': return json(await this.pushApi(req.method, body, device));
        case '/api/docs': return json(this.docsApi(req.method, body, device));
        case '/api/export': return json(this.exportAll());
        case '/api/import': return json(this.importAll(body));
        case '/api/status':
          if (req.method === 'POST' && body.backup) {
            const b = body.backup;
            this.setMeta('backup', JSON.stringify({ ok: !!b.ok, file: String(b.file || '').slice(0, 200), bytes: Number(b.bytes) || 0,
              error: b.error ? String(b.error).slice(0, 300) : null, device, at: Date.now() }));
          }
          if (req.method === 'POST' && body.tick) return json(this.healthTick(Number(body.tick))); // tests: the 5-minute check, at a given time
          return json(this.status());
      }
      return json({ error: 'not found' }, 404);
    } catch (e) {
      console.error(path, e && e.stack || e);
      return json({ error: e.message || String(e) }, e.status || 500);
    }
  }

  seen(device) {
    this.sql.exec(`INSERT INTO devices (id, kind, last_seen) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET last_seen = excluded.last_seen`,
      device, device.split('-')[0], Date.now());
  }

  /* ---------------- sync ---------------- */

  /** Every row changed after version `since`, table by table. `more`: some table had more than PAGE: ask again from `v`. */
  changes(since) {
    const out = {}; let more = false, upTo = this.version();
    for (const t of Object.keys(TABLES)) {
      const rows = this.sql.exec(`SELECT * FROM ${t} WHERE v > ? ORDER BY v LIMIT ?`, since, PAGE + 1).toArray();
      if (rows.length > PAGE) { more = true; rows.length = PAGE; upTo = Math.min(upTo, rows[PAGE - 1].v); }
      out[t] = rows.map(r => this.decode(t, r));
    }
    if (more) for (const t of Object.keys(out)) out[t] = out[t].filter(r => r.v <= upTo); // a consistent cut
    return { v: upTo, more, changes: out };
  }

  decode(t, r) {
    const o = { ...r, deleted: !!r.deleted };
    for (const [c, [type]] of Object.entries(TABLES[t])) {
      if (type === 'j' && typeof o[c] === 'string') { try { o[c] = JSON.parse(o[c]); } catch { /* keep the text */ } }
      if (type === 'b') o[c] = !!o[c];
    }
    return o;
  }

  /** Apply rows pushed by a device (last write wins on `updated`), broadcast what was accepted. */
  push(changes, device) {
    const accepted = {};
    for (const [t, rows] of Object.entries(changes)) {
      if (!TABLES[t] || !Array.isArray(rows)) continue;
      for (const r of rows.slice(0, 5000)) {
        const row = this.upsert(t, r);
        if (row) (accepted[t] = accepted[t] || []).push(row);
      }
    }
    const v = this.version();
    if (Object.keys(accepted).length) this.broadcast({ type: 'changes', v, changes: accepted, from: device });
    const soon = (accepted.schedule || []).filter(r => !r.deleted && ['reminder', 'timer'].includes(r.kind) && r.at > Date.now()).map(r => r.at);
    if (soon.length) this.armAt(Math.min(...soon)); // the phone gets it right on time
    return { v, accepted: Object.fromEntries(Object.entries(accepted).map(([t, rows]) => [t, rows.map(r => r.id)])) };
  }

  upsert(t, r) {
    if (!r || typeof r.id !== 'string' || !r.id || r.id.length > 120) return null;
    const updated = Number.isFinite(Number(r.updated)) && Number(r.updated) > 0 ? Math.floor(Number(r.updated)) : Date.now();
    const cur = this.sql.exec(`SELECT updated FROM ${t} WHERE id = ?`, r.id).toArray()[0];
    if (cur && cur.updated > updated) return null; // this server has a newer version of the row
    const cols = Object.keys(TABLES[t]);
    const vals = cols.map(c => cell(TABLES[t][c], r[c]));
    const v = this.nextV(), deleted = r.deleted ? 1 : 0;
    this.sql.exec(
      `INSERT INTO ${t} (id, ${cols.join(', ')}, updated, v, deleted) VALUES (?, ${cols.map(() => '?').join(', ')}, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET ${cols.map(c => `${c} = excluded.${c}`).join(', ')}, updated = excluded.updated, v = excluded.v, deleted = excluded.deleted`,
      r.id, ...vals, updated, v, deleted);
    return this.decode(t, this.sql.exec(`SELECT * FROM ${t} WHERE id = ?`, r.id).toArray()[0]);
  }

  /* ---------------- live link ---------------- */

  openSocket(req, device) {
    if (req.headers.get('Upgrade') !== 'websocket') return json({ error: 'expected a websocket' }, 426);
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [device]); // hibernation: idle connections don't keep the object awake
    this.seen(device);
    return new Response(null, { status: 101, webSocket: client, headers: { 'Sec-WebSocket-Protocol': 'jarvis' } });
  }

  webSocketMessage(ws, msg) {
    let m; try { m = JSON.parse(msg); } catch { return; }
    if (m && m.type === 'ping') ws.send(JSON.stringify({ type: 'pong', v: this.version(), t: Date.now() }));
  }

  webSocketClose(ws, code) { try { ws.close(code, 'bye'); } catch { /* already closed */ } }

  broadcast(event) {
    const s = JSON.stringify(event);
    for (const ws of this.ctx.getWebSockets()) { try { ws.send(s); } catch { /* gone */ } }
  }

  /** Make a device say something out loud: "send to the Echo" from the phone. */
  say(body, device) {
    const text = String(body.text || '').trim().slice(0, 1000);
    if (!text) throw Object.assign(new Error('text required'), { status: 400 });
    const to = String(body.to || 'echo');
    this.broadcast({ type: 'say', text, to, from: device });
    if (/^(phone|siri|all)/.test(to)) this.notify({ title: 'Jarvis', body: text }); // e.g. the PC's answer to something asked from the phone or Siri
    return { ok: true, devices: this.ctx.getWebSockets().length };
  }

  /** "Jarvis, abre AutoCAD en la PC" said to the Echo: the PC app runs it with its tools and answers back with /api/say. */
  pcAsk(body, device) {
    const text = String(body.text || '').trim().slice(0, 2000);
    if (!text) throw Object.assign(new Error('text required'), { status: 400 });
    const pcs = this.ctx.getWebSockets().filter(ws => this.ctx.getTags(ws).some(t => t.startsWith('pc-')));
    for (const ws of pcs) { try { ws.send(JSON.stringify({ type: 'pc-ask', text, from: device })); } catch { /* gone */ } }
    return { ok: true, pcOnline: pcs.length > 0 };
  }

  later(p) { this.ctx.waitUntil(p.catch(e => console.error('later', e && e.message))); }

  socketsWhere(pred) { return this.ctx.getWebSockets().filter(ws => this.ctx.getTags(ws).some(pred)); }

  /** Shut down / restart / sleep / lock the PC from anywhere: the PC app does it (with a short countdown you can cancel). */
  pcPower(body, device) {
    const action = String(body.action || '');
    if (!['shutdown', 'restart', 'sleep', 'lock', 'cancel'].includes(action)) throw Object.assign(new Error('action: shutdown|restart|sleep|lock|cancel'), { status: 400 });
    const pcs = this.socketsWhere(t => t.startsWith('pc-'));
    for (const ws of pcs) { try { ws.send(JSON.stringify({ type: 'pc-power', action, from: device })); } catch { /* gone */ } }
    return { ok: true, pcOnline: pcs.length > 0 };
  }

  /** Turn the PC on: the Echo (same home network) sends it a Wake-on-LAN packet. The PC app keeps setting "pc" (MAC, IP) up to date. */
  wakePc(device) {
    const pc = this.settingsMap().pc;
    if (!pc || !pc.mac) throw Object.assign(new Error('la PC todavía no registró su tarjeta de red'), { status: 409 });
    const echos = this.socketsWhere(t => t.startsWith('echo'));
    for (const ws of echos) { try { ws.send(JSON.stringify({ type: 'wake-pc', mac: pc.mac, broadcast: pc.broadcast || '255.255.255.255', ip: pc.ip || null, from: device })); } catch { /* gone */ } }
    const pcOnline = this.socketsWhere(t => t.startsWith('pc-')).length > 0;
    return { ok: true, echoOnline: echos.length > 0, pcOnline };
  }

  /** A device reports the energy it used since its last report (Wh) and what it draws now (W). */
  addEnergy(body, device) {
    const wh = Number(body.wh), at = Number(body.at) || Date.now();
    if (!(wh >= 0 && wh < 5000)) throw Object.assign(new Error('wh: 0..5000'), { status: 400 });
    const tz = this.settingsMap().tz || TZ_DEFAULT;
    const day = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
    if (wh > 0) this.sql.exec(`INSERT INTO energy (device, day, wh) VALUES (?, ?, ?) ON CONFLICT(device, day) DO UPDATE SET wh = wh + excluded.wh`, device, day, wh);
    if (Number.isFinite(Number(body.watts))) this.setMeta('watts:' + device, JSON.stringify({ watts: Math.round(Number(body.watts) * 10) / 10, parts: body.parts || null, state: body.state ? String(body.state).slice(0, 20) : null, at: Date.now() }));
    return { ok: true, day };
  }

  /** Energy and its cost: today, this month (and where it's heading), per day and per device, plus what each draws now. */
  energy(tz, days) {
    const s = this.settingsMap(), tariff = { ...TARIFF_DEFAULT, ...(s.tariff || {}) };
    const fmt = t => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(t);
    const today = fmt(Date.now()), month = today.slice(0, 7), from = fmt(Date.now() - (days - 1) * 86400e3);
    const rows = this.sql.exec(`SELECT device, day, wh FROM energy WHERE day >= ? OR day >= ? ORDER BY day`, from, month + '-01').toArray();
    const kind = d => d.startsWith('echo') ? 'echo' : d.startsWith('pc') ? 'pc' : 'otro';
    const cost = wh => Math.round(wh / 1000 * tariff.perKwh * 100) / 100;
    const daily = {}, todayBy = { pc: 0, echo: 0, otro: 0 }; let monthWh = 0;
    for (const r of rows) {
      if (r.day >= from) { const d = daily[r.day] ||= { date: r.day, pc: 0, echo: 0, otro: 0 }; d[kind(r.device)] += r.wh; }
      if (r.day.startsWith(month)) monthWh += r.wh;
      if (r.day === today) todayBy[kind(r.device)] += r.wh;
    }
    const dayOfMonth = Number(today.slice(8)), daysInMonth = new Date(Number(today.slice(0, 4)), Number(today.slice(5, 7)), 0).getDate();
    const live = this.sql.exec(`SELECT k, val FROM meta WHERE k LIKE 'watts:%'`).toArray().map(r => { try { return { device: r.k.slice(6), kind: kind(r.k.slice(6)), ...JSON.parse(r.val) }; } catch { return null; } })
      .filter(x => x && Date.now() - x.at < 15 * 60000);
    const todayWh = todayBy.pc + todayBy.echo + todayBy.otro;
    return { tariff, today: { wh: Math.round(todayWh), cost: cost(todayWh), pc: Math.round(todayBy.pc), echo: Math.round(todayBy.echo) },
      month: { wh: Math.round(monthWh), cost: cost(monthWh), projectedCost: cost(monthWh / Math.max(1, dayOfMonth) * daysInMonth), days: dayOfMonth, daysInMonth },
      daily: Object.values(daily).map(d => ({ ...d, cost: cost(d.pc + d.echo + d.otro) })), live };
  }

  addFocus(body, device) {
    const start = Math.floor(Number(body.start)), end = Math.floor(Number(body.end));
    if (!(start > 0 && end >= start)) throw Object.assign(new Error('start/end required'), { status: 400 });
    this.sql.exec(`INSERT INTO focus (device, label, project, start, end, planned, completed) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      device, body.label ? String(body.label).slice(0, 120) : null, body.project ? String(body.project).slice(0, 200) : null, start, end,
      Number(body.planned) || null, body.completed ? 1 : 0);
    this.broadcast({ type: 'analytics', from: device });
    return { ok: true };
  }

  /* ---------------- analytics: where your time goes ---------------- */

  category(app, title, overrides) {
    const s = `${app} ${title || ''}`;
    for (const [re, cat] of overrides) if (re.test(s)) return cat;
    for (const [cat, re] of CATEGORIES) if (re.test(s)) return cat;
    return 'otros';
  }

  /** Days, apps, projects, categories, efficiency, focus blocks, streak, best hours, goals: everything the dashboard shows. */
  analytics(days) {
    days = Math.min(90, Math.max(1, days | 0));
    const s = this.settingsMap(), tz = s.tz || TZ_DEFAULT, now = Date.now(), today0 = startOfDay(tz), from = today0 - (days - 1) * 86400e3;
    const overrides = Object.entries(s.categories || {}).map(([k, cat]) => { try { return [new RegExp(k, 'i'), cat]; } catch { return null; } }).filter(Boolean);
    const rows = this.sql.exec(`SELECT app, title, project, start, end, secs FROM activity WHERE start >= ? ORDER BY start`, from - 86400e3 * 30).toArray(); // 30 days more, for the streak
    const dayOf = t => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(t);
    const hourOf = t => Number(new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: '2-digit', hour12: false }).format(t)) % 24;
    const dayMap = {}, apps = {}, projects = {}, hours = Array(24).fill(0), todayCat = {};
    let workBlocks = [], cur = null;
    const today = dayOf(now);
    for (const r of rows) {
      const cat = this.category(r.app, r.title, overrides), d = dayOf(r.start);
      const day = dayMap[d] ||= { date: d, total: 0, trabajo: 0, ocio: 0, 'comunicación': 0, 'navegación': 0, otros: 0 };
      day.total += r.secs; day[cat] += r.secs;
      if (r.start < from) continue; // the extra month only counts for the streak
      (apps[r.app] ||= { app: r.app, secs: 0, cat }).secs += r.secs;
      if (r.project) { const p = projects[r.project] ||= { project: r.project, app: r.app, secs: 0, last: 0, days: new Set() }; p.secs += r.secs; p.last = Math.max(p.last, r.end); p.days.add(d); }
      if (cat === 'trabajo') hours[hourOf(r.start)] += r.secs;
      if (d === today) {
        todayCat[cat] = (todayCat[cat] || 0) + r.secs;
        // focus blocks: work stretches joined across gaps under 3 minutes, 25 minutes or more
        if (cat === 'trabajo') { if (cur && r.start - cur.end < 180e3) cur.end = Math.max(cur.end, r.end); else { if (cur) workBlocks.push(cur); cur = { start: r.start, end: r.end }; } }
      }
    }
    if (cur) workBlocks.push(cur);
    const blocks = workBlocks.filter(b => b.end - b.start >= 25 * 60e3);
    const list = Object.values(dayMap).sort((a, b) => a.date < b.date ? -1 : 1);
    let streak = 0;
    for (let i = 0; i < 120; i++) { const d = dayOf(today0 - i * 86400e3), x = dayMap[d]; if (x && x.trabajo >= 3600) streak++; else if (i > 0) break; }
    const t = list.find(x => x.date === today) || { total: 0, trabajo: 0 };
    const eff = x => x.total ? Math.round(x.trabajo / x.total * 100) : 0;
    const goals = s.goals || {};
    const focus = this.sql.exec(`SELECT label, project, start, end, planned, completed FROM focus WHERE start >= ? ORDER BY start DESC LIMIT 50`, from).toArray();
    const tasks = this.sql.exec(`SELECT count(*) AS open FROM tasks WHERE deleted = 0 AND done = 0`).one().open;
    const openTasks = this.sql.exec(`SELECT id, text, done, due, list, created, data FROM tasks WHERE deleted = 0 AND done = 0 ORDER BY coalesce(due, 9e15), created DESC LIMIT 40`).toArray().map(r => this.decode('tasks', r));
    const doneToday = this.sql.exec(`SELECT count(*) AS n FROM tasks WHERE deleted = 0 AND done = 1 AND updated >= ?`, today0).one().n;
    return {
      tz, days, from, today: {
        date: today, total: t.total, work: t.trabajo, efficiency: eff(t), categories: todayCat,
        focusBlocks: blocks.length, longestFocus: blocks.reduce((m, b) => Math.max(m, Math.round((b.end - b.start) / 1000)), 0),
        focusSessions: focus.filter(f => f.start >= today0).length, tasksDone: doneToday, tasksOpen: tasks,
        goalWork: goals.dailyWorkHours ? Math.min(100, Math.round(t.trabajo / (goals.dailyWorkHours * 3600) * 100)) : null,
      },
      daily: list.filter(x => x.date >= dayOf(from)).map(x => ({ ...x, efficiency: eff(x) })),
      apps: Object.values(apps).sort((a, b) => b.secs - a.secs).slice(0, 12),
      projects: Object.values(projects).sort((a, b) => b.secs - a.secs).slice(0, 12).map(p => ({ ...p, days: p.days.size,
        goal: goals.projects && goals.projects[p.project] ? goals.projects[p.project] * 3600 : null })),
      hours, bestHour: hours.indexOf(Math.max(...hours)), streak, focus: focus.slice(0, 20), goals, openTasks,
      energy: this.energy(tz, days),
      weekEfficiency: eff(list.filter(x => x.date >= dayOf(today0 - 6 * 86400e3)).reduce((a, x) => ({ total: a.total + x.total, trabajo: a.trabajo + x.trabajo }), { total: 0, trabajo: 0 })),
    };
  }

  /** 3-5 short, concrete observations about your week, by Jarvis (cached 30 minutes). */
  async insights(fresh) {
    const cached = JSON.parse(this.getMeta('insights') || 'null');
    if (!fresh && cached && Date.now() - cached.at < 30 * 60000) return cached;
    const a = this.analytics(7), h = x => Math.round(x / 360) / 10;
    const facts = {
      hoy: { horas_trabajo: h(a.today.work), horas_total: h(a.today.total), eficiencia: a.today.efficiency, bloques_enfoque: a.today.focusBlocks, tareas_hechas: a.today.tasksDone, tareas_pendientes: a.today.tasksOpen },
      semana: a.daily.map(d => ({ dia: d.date, trabajo_h: h(d.trabajo), ocio_h: h(d.ocio), eficiencia: d.efficiency })),
      proyectos: a.projects.slice(0, 6).map(p => ({ nombre: p.project, horas: h(p.secs), dias: p.days, meta_h: p.goal ? h(p.goal) : null })),
      apps: a.apps.slice(0, 6).map(x => ({ app: x.app, horas: h(x.secs), tipo: x.cat })), mejor_hora: a.bestHour, racha_dias: a.streak, metas: a.goals,
    };
    const out = await this.gemini('Eres Jarvis, su asistente. Con estos datos de uso de su PC, escribe de 3 a 5 observaciones cortas, concretas y útiles en español (cada una un elemento de lines, sin numerar ni markdown), hablándole de tú: patrones, logros, riesgos y una sugerencia accionable. Usa números. Si hay pocos datos, dilo.',
      [{ role: 'user', parts: [{ text: JSON.stringify(facts) }] }], [], MODELS_SMART,
      { responseMimeType: 'application/json', responseSchema: { type: 'object', properties: { lines: { type: 'array', items: { type: 'string' } } }, required: ['lines'] } });
    let lines; try { lines = JSON.parse(out.text).lines || []; } catch { lines = [out.text]; }
    const res = { at: Date.now(), lines: lines.map(s => String(s).replace(/^\s*\d+[.)]\s*/, '').trim()).filter(Boolean).slice(0, 5) };
    this.setMeta('insights', JSON.stringify(res));
    return res;
  }

  /* ---------------- learning: Jarvis remembers what matters without being told ---------------- */

  async learn(text, reply, device) {
    if (!text || text.length < 14 || /^[🎤🖼]/.test(text)) return;
    const out = await this.gemini('Del mensaje del usuario, extrae datos DURADEROS sobre él que convenga recordar (gustos, datos personales no sensibles, proyectos, metas, personas, rutinas, decisiones). Nada de contraseñas, claves, números de tarjeta ni datos de salud. Nada que sea pasajero (lo que hace en este momento, el clima). Si no hay nada, devuelve facts vacío. Escríbelos en tercera persona, cortos.',
      [{ role: 'user', parts: [{ text: `Usuario: ${text}\nJarvis: ${reply}` }] }], [], MODELS, { responseMimeType: 'application/json', responseSchema: { type: 'object', properties: { facts: { type: 'array', items: { type: 'string' } } }, required: ['facts'] } });
    let facts = []; try { facts = JSON.parse(out.text).facts || []; } catch { return; }
    const known = this.sql.exec(`SELECT text FROM memories WHERE deleted = 0 ORDER BY updated DESC LIMIT 1500`).toArray().map(r => new Set(words(r.text)));
    const added = [];
    for (const f of facts.slice(0, 3)) {
      const w = new Set(words(f)); if (w.size < 2) continue;
      // already knows it: mostly the same words AND every name/number in it ("Lucía" vs "Pedro" is a new fact)
      const names = names_(f);
      if (known.some(k => [...w].filter(x => k.has(x)).length / w.size > .6 && names.every(n => k.has(n)))) continue;
      const row = this.upsert('memories', { id: 'auto-' + crypto.randomUUID(), text: String(f).slice(0, 300), kind: 'fact', importance: .5, source: 'auto:' + device, created: Date.now(), updated: Date.now() });
      if (row) { added.push(row); known.push(w); }
    }
    if (added.length) this.broadcast({ type: 'changes', v: this.version(), changes: { memories: added }, from: 'brain' });
  }

  /* ---------------- conversation ---------------- */

  addMessage(role, text, device, brain) {
    this.sql.exec(`INSERT INTO messages (role, text, device, brain, at) VALUES (?, ?, ?, ?, ?)`, role, text, device, brain || null, Date.now());
    const last = this.sql.exec(`SELECT max(id) AS m FROM messages`).one().m;
    if (last % 500 === 0) this.sql.exec(`DELETE FROM messages WHERE id <= ?`, last - 20000); // keep the last 20k
  }

  recent(n) {
    return this.sql.exec(`SELECT id, role, text, device, brain, at FROM messages ORDER BY id DESC LIMIT ?`, n).toArray().reverse();
  }

  /** Something a device answered by itself (a timer, the weather...): kept so every device shares one conversation. */
  log(body, device) {
    const text = String(body.text || '').trim().slice(0, 2000), reply = String(body.reply || '').trim().slice(0, 4000);
    if (text) this.addMessage('user', text, device);
    if (reply) this.addMessage('jarvis', reply, device, body.brain || 'local');
    if (text || reply) this.broadcast({ type: 'messages', from: device });
    return { ok: true };
  }

  settingsMap() {
    const m = {};
    for (const r of this.sql.exec(`SELECT id, value FROM settings WHERE deleted = 0`).toArray()) { try { m[r.id] = JSON.parse(r.value); } catch { m[r.id] = r.value; } }
    return m;
  }

  /** Texts -> unit vectors of their meaning (one batch call). null if Gemini doesn't answer in time. */
  async embed(texts, task) {
    if (!texts.length || !this.env.GEMINI_KEY) return null;
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), task === 'RETRIEVAL_QUERY' ? 2500 : 15000);
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${EMBED}:batchEmbedContents`, { method: 'POST', signal: ctl.signal,
        headers: { 'x-goog-api-key': this.env.GEMINI_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ requests: texts.map(text => ({ model: 'models/' + EMBED, content: { parts: [{ text: String(text).slice(0, 2000) }] }, taskType: task, outputDimensionality: EMBED_DIMS })) }) });
      this.embedStatus = r.status;
      if (!r.ok) { console.warn("embed", r.status, (await r.text()).slice(0, 300)); return null; }
      return ((await r.json()).embeddings || []).map(e => { const v = Float32Array.from(e.values || []), n = Math.hypot(...v) || 1; return v.map(x => x / n); });
    } catch { this.embedStatus = 0; return null; } finally { clearTimeout(t); }
  }

  /** Vectors for memories that have none (or changed since): up to 100 per call, after answering. */
  async embedMissing() {
    if (this.embedding) return; this.embedding = true;
    try {
      const rows = this.sql.exec(`SELECT m.id, m.text, m.updated FROM memories m LEFT JOIN emb e ON e.id = m.id WHERE m.deleted = 0 AND (e.id IS NULL OR e.updated <> m.updated) LIMIT 100`).toArray();
      const vs = rows.length ? await this.embed(rows.map(r => r.text), 'RETRIEVAL_DOCUMENT') : null;
      if (!vs || vs.length !== rows.length) return;
      this.loadVecs();
      rows.forEach((r, i) => {
        this.sql.exec(`INSERT INTO emb (id, updated, vec) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET updated = excluded.updated, vec = excluded.vec`, r.id, r.updated, vs[i].buffer);
        this.vecs.set(r.id, { updated: r.updated, v: vs[i] });
      });
    } finally { this.embedding = false; }
  }
  loadVecs() {
    if (!this.vecs) this.vecs = new Map(this.sql.exec(`SELECT id, updated, vec FROM emb`).toArray().map(r => [r.id, { updated: r.updated, v: new Float32Array(r.vec) }]));
    return this.vecs;
  }

  /** The memories worth putting in front of the model for this question: closest in meaning (embeddings), plus shared
   *  words, importance and recency. Without embeddings (Gemini slow or down) it falls back to words alone. */
  async relevantMemories(text, max = 16) {
    const q = new Set(words(text));
    const rows = this.sql.exec(`SELECT id, text, kind, importance, updated FROM memories WHERE deleted = 0 ORDER BY importance DESC, updated DESC LIMIT 2000`).toArray();
    if (!rows.length) return [];
    const qv = text && text.length > 3 ? (await this.embed([text], 'RETRIEVAL_QUERY') || [])[0] : null, vecs = qv ? this.loadVecs() : null;
    const now = Date.now();
    this.later(this.embedMissing());
    return rows.map(r => {
      const w = words(r.text), hits = w.filter(x => q.has(x) || [...q].some(y => y.length > 4 && x.startsWith(y.slice(0, 5)))).length;
      const age = (now - r.updated) / 86400000, e = vecs && vecs.get(r.id);
      let cos = 0; if (e) for (let i = 0; i < qv.length; i++) cos += qv[i] * e.v[i];
      // cosine ~0.45 unrelated .. ~0.8 same topic: only the part above 0.5 counts
      return { r, score: Math.max(0, cos - .5) * 20 + hits * 2 + r.importance + (r.kind === 'pref' ? 1 : 0) + Math.max(0, 1 - age / 30) * .5 };
    }).sort((a, b) => b.score - a.score).slice(0, max).map(x => x.r.text);
  }

  /** A quick web search for a device's tool (the PC's web_search): a short summary, not added to the conversation. */
  async search(body) {
    const q = String(body.q || '').trim().slice(0, 500);
    if (!q) throw Object.assign(new Error('q required'), { status: 400 });
    const tz = this.settingsMap().tz || TZ_DEFAULT, when = new Date().toLocaleString('es-PE', { timeZone: tz });
    const out = await this.gemini(`Busca en internet y responde en español con los datos concretos (cifras, fechas, nombres, pasos) en máximo 8 frases. Hoy es ${when}. Si no encuentras algo actual, dilo.`,
      [{ role: 'user', parts: [{ text: q }] }], [], MODELS);
    return { ok: true, resumen: out.text, conInternet: out.web };
  }

  /** Everything Jarvis should know before answering: time, place, memories, tasks, agenda, what you're doing on the PC. */
  async systemPrompt(text, device, extra = '') {
    const s = this.settingsMap(), tz = s.tz || TZ_DEFAULT, now = new Date();
    const when = now.toLocaleString('es-PE', { timeZone: tz, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    const city = s.city && s.city.name ? `${s.city.name}${s.city.country ? ', ' + s.city.country : ''}` : 'Perú';
    const mems = await this.relevantMemories(text);
    const tasks = this.sql.exec(`SELECT text FROM tasks WHERE deleted = 0 AND done = 0 ORDER BY coalesce(due, 9e15), created LIMIT 8`).toArray().map(r => r.text);
    const day0 = startOfDay(tz), cal = await this.calendar(day0, day0 + 2 * 86400e3, { cached: true });
    const soon = this.sql.exec(`SELECT kind, at, label FROM schedule WHERE deleted = 0 AND at > ? ORDER BY at LIMIT 5`, now.getTime()).toArray()
      .map(r => `${r.label} (${new Date(r.at).toLocaleString('es-PE', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit' })})`);
    return [
      `Eres Jarvis, el asistente personal de tu dueño, con algo de humor. Vives en la nube y hablas con él desde su Echo Show, su PC o su celular (ahora: ${device}).`,
      `Ahora es ${when}, en ${city}.`,
      'Responde en español, en 1 a 3 frases cortas y claras para leer en voz alta. Sin markdown, sin listas, sin enlaces, sin emojis. Si no sabes algo actual, dilo.',
      mems.length ? `Lo que sabes de él (úsalo solo si viene al caso): ${mems.join(' | ')}` : '',
      tasks.length ? `Sus pendientes: ${tasks.join('; ')}.` : '',
      soon.length ? `Próximo en su agenda: ${soon.join('; ')}.` : '',
      cal && cal.length ? 'Su Google Calendar (hoy y mañana): ' + cal.slice(0, 12).map(e => `${e.title} (${new Date(e.start).toLocaleString('es-PE', { timeZone: tz, weekday: 'short', ...(!e.allDay && { hour: 'numeric', minute: '2-digit' }) })}${e.location ? ', ' + e.location : ''})`).join('; ') + '.' : '',
      this.activityLine(tz),
      this.statsLine(),
      this.docsLine(),
      typeof s.persona === 'string' ? s.persona : '',
      extra,
    ].filter(Boolean).join('\n');
  }

  /** The shared conversation: the last turns from any device, within the last 3 hours. */
  history() {
    return this.sql.exec(`SELECT role, text FROM messages WHERE at > ? ORDER BY id DESC LIMIT 20`, Date.now() - 3 * 3600e3).toArray().reverse()
      .map(m => ({ role: m.role === 'jarvis' ? 'model' : 'user', parts: [{ text: m.text }] }));
  }

  /** A question from the phone, Siri or the web. Jarvis can also act from here (BRAIN_TOOLS: tasks, alarms that ring on the
   *  Echo, memory, the Echo's voice, the PC): no device has to run anything. */
  async ask(body, device) {
    const text = String(body.text || '').trim().slice(0, 2000);
    if (!text) throw Object.assign(new Error('text required'), { status: 400 });
    const tz = this.settingsMap().tz || TZ_DEFAULT, L = local(Date.now(), tz), two = n => String(n).padStart(2, '0');
    const sys = await this.systemPrompt(text, device, `Fecha y hora local exacta: ${L.date}T${two(L.hour)}:${two(L.minute)}. Puedes actuar con tus herramientas (tareas, alarmas y recordatorios que suenan en el Echo, recordar, hablar por el Echo, su PC): úsalas cuando te pida hacer algo, y nunca digas que lo hiciste sin usarlas.`);
    const contents = [...this.history(), { role: 'user', parts: [{ text }] }], models = smart(text) ? MODELS_SMART : MODELS, did = [];
    let answer;
    for (let step = 0; step < 5; step++) {
      answer = await this.gemini(sys, contents, BRAIN_TOOLS, models);
      // "listo, te lo anoté" without calling a tool is a made-up action (the fast model does it): ask again, obliged to use one
      if (!answer.calls.length && !did.length && CLAIMS_ACTION.test(answer.text)) answer = await this.gemini(sys, contents, BRAIN_TOOLS, models, null, 'ANY').catch(() => answer);
      if (!answer.calls.length) break;
      contents.push(answer.content);
      const parts = [];
      for (const c of answer.calls.slice(0, 5)) {
        const res = await this.brainTool(c, device).catch(e => ({ ok: false, error: e.message }));
        did.push(c.name);
        parts.push({ functionResponse: { name: c.name, response: toolResponse(res) } });
      }
      contents.push({ role: 'user', parts });
    }
    if (!answer.text) answer.text = did.length ? 'Listo.' : 'No supe qué responder.';
    this.addMessage('user', text, device);
    this.addMessage('jarvis', answer.text, device, answer.model);
    this.broadcast({ type: 'messages', from: device });
    this.later(this.learn(text, answer.text, device));
    return { reply: answer.text, brain: 'gemini', model: answer.model, web: answer.web, chips: answer.chips, did };
  }

  /** Runs one of BRAIN_TOOLS. Rows go through push(), so every device (the Echo rings the alarms) gets them live. */
  async brainTool({ name, args = {} }, device) {
    const tz = this.settingsMap().tz || TZ_DEFAULT, now = Date.now(), text = String(args.text || '').trim().slice(0, 300);
    const echoOn = () => this.socketsWhere(t => t === 'echo').length > 0;
    const closest = (table, where) => { // the row whose words best match `text` (half of them at least)
      const q = new Set(words(text)); let best = null, score = 0;
      for (const r of this.sql.exec(`SELECT * FROM ${table} WHERE deleted = 0 ${where}`).toArray()) {
        const n = words(r.text ?? r.label).filter(x => q.has(x)).length / Math.max(1, q.size);
        if (n > score) { score = n; best = r; }
      }
      return score >= .5 ? best : null;
    };
    switch (name) {
      case 'add_task':
        if (!text) return { ok: false, error: 'falta el texto' };
        this.push({ tasks: [{ id: 'brain-' + crypto.randomUUID(), text, done: false, list: 'inbox', created: now, updated: now }] }, device);
        return { ok: true };
      case 'complete_task': {
        const r = closest('tasks', 'AND done = 0');
        if (!r) return { ok: false, error: 'no encontré esa tarea entre las pendientes' };
        this.push({ tasks: [{ ...this.decode('tasks', r), done: true, updated: now }] }, device);
        return { ok: true, tarea: r.text };
      }
      case 'schedule': {
        const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})/.exec(String(args.at || ''));
        const at = Number(args.minutes) > 0 ? now + Number(args.minutes) * 60000 : m ? zoned(+m[1], +m[2], +m[3], +m[4], +m[5], 0, tz) : 0;
        if (!(at > now)) return { ok: false, error: 'esa hora no es válida o ya pasó' };
        const kind = ['alarm', 'reminder', 'timer'].includes(args.kind) ? args.kind : 'reminder';
        this.push({ schedule: [{ id: 'brain-' + crypto.randomUUID(), kind, at, label: String(args.label || text || 'Recordatorio').slice(0, 120), created: now, updated: now }] }, device);
        return { ok: true, suena: `${local(at, tz).date} ${clock(at, tz)}`, echoConectado: echoOn() };
      }
      case 'cancel_schedule': {
        const r = text ? closest('schedule', `AND at > ${now}`) : this.sql.exec(`SELECT * FROM schedule WHERE deleted = 0 AND at > ? ORDER BY at LIMIT 1`, now).toArray()[0];
        if (!r) return { ok: false, error: 'no encontré esa alarma o recordatorio' };
        this.push({ schedule: [{ id: r.id, deleted: true, updated: now }] }, device);
        return { ok: true, borrado: `${r.label} (${clock(r.at, tz)})` };
      }
      case 'remember':
        if (!text) return { ok: false, error: 'falta el dato' };
        this.push({ memories: [{ id: 'mem-' + crypto.randomUUID(), text, kind: 'fact', importance: .7, source: device, created: now, updated: now }] }, device);
        return { ok: true };
      case 'say_on_echo':
        if (!text) return { ok: false, error: 'falta el texto' };
        this.say({ text, to: 'echo' }, device);
        return { ok: true, echoConectado: echoOn() };
      case 'pc_power': {
        const action = String(args.action || '');
        if (action === 'on') return this.wakePc(device);
        return this.pcPower({ action }, device);
      }
      case 'ask_pc': return { ...this.pcAsk({ text: args.request }, device), nota: 'la PC responderá por su cuenta cuando termine' };
      case 'weather': return { clima: await this.weather() };
      case 'search_docs': return this.searchDocs(args);
    }
    return { ok: false, error: 'herramienta desconocida: ' + name };
  }

  /* ---------------- documents: his files' text, found by meaning ---------------- */

  docCount() { return this.sql.exec(`SELECT count(*) AS n FROM docs`).one().n; }
  docsLine() {
    const n = this.docCount();
    return n ? `Tienes leídos ${n} documentos suyos (universidad, normativas, planos): si pregunta algo que podría estar en ellos, usa search_docs.` : '';
  }

  /** GET: the file list (the PC compares it with its disk). POST {path, name, mtime, chunks:[{page, text}]} replaces a
   *  file's passages; POST {path, deleted:true} forgets it. Meaning vectors are made afterwards (embedDocs). */
  docsApi(method, body, device) {
    if (method === 'GET') {
      const files = this.sql.exec(`SELECT path, name, folder, mtime, pages, chunks, updated FROM docs ORDER BY name`).toArray();
      const c = this.sql.exec(`SELECT count(*) AS n, coalesce(sum(vec IS NULL), 0) AS todo FROM doc_chunks`).one();
      return { files, chunks: c.n, pending: c.todo };
    }
    const path = String(body.path || '').slice(0, 600);
    if (!path) throw Object.assign(new Error('path required'), { status: 400 });
    this.sql.exec(`DELETE FROM doc_chunks WHERE path = ?`, path);
    this.docVecs = null;
    if (body.deleted) { this.sql.exec(`DELETE FROM docs WHERE path = ?`, path); return { ok: true }; }
    const chunks = (Array.isArray(body.chunks) ? body.chunks : []).slice(0, 3000)
      .map(c => ({ page: Math.floor(Number(c && c.page)) || 0, text: String((c && c.text) || '').slice(0, 3000) })).filter(c => c.text.trim());
    for (const c of chunks) this.sql.exec(`INSERT INTO doc_chunks (path, page, text) VALUES (?, ?, ?)`, path, c.page, c.text);
    this.sql.exec(`INSERT INTO docs (path, name, folder, mtime, size, pages, chunks, device, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET name = excluded.name, folder = excluded.folder, mtime = excluded.mtime, size = excluded.size,
      pages = excluded.pages, chunks = excluded.chunks, device = excluded.device, updated = excluded.updated`,
      path, String(body.name || path.split(/[\\/]/).pop()).slice(0, 300), String(body.folder || '').slice(0, 600), Math.floor(Number(body.mtime)) || 0,
      Math.floor(Number(body.size)) || 0, Math.floor(Number(body.pages)) || 0, chunks.length, device, Date.now());
    this.later(this.embedDocs());
    return { ok: true, chunks: chunks.length };
  }

  /** Meaning vectors for passages that have none, 50 per call. The free tier allows 1000 embeddings a day (each passage
   *  counts, reset at midnight in California): documents take at most DOC_EMBED_DAY, the rest stays for questions. */
  async embedDocs() {
    if (this.docEmbedding) return; this.docEmbedding = true;
    try {
      for (let round = 0; round < 40; round++) {
        const day = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' }), [d, n] = String(this.getMeta('docEmb') || '').split('|');
        const used = d === day ? Number(n) || 0 : 0, room = Math.min(50, DOC_EMBED_DAY - used);
        if (room <= 0) { this.docsWait = 0; return; } // the rest tomorrow (the 5-minute alarm looks again)
        const rows = this.sql.exec(`SELECT c.id, c.text, d.name FROM doc_chunks c JOIN docs d ON d.path = c.path WHERE c.vec IS NULL LIMIT ?`, room).toArray();
        if (!rows.length) { this.docsWait = 0; return; }
        const vs = await this.embed(rows.map(r => r.name + '\n' + r.text), 'RETRIEVAL_DOCUMENT');
        // over a quota (429): the 5-minute alarm tries again; a timeout or hiccup: again in a minute
        if (!vs || vs.length !== rows.length) { this.docsWait = this.embedStatus === 429 ? 0 : Date.now(); if (this.docsWait) this.armAt(Date.now() + 70000); return; }
        rows.forEach((r, i) => this.sql.exec(`UPDATE doc_chunks SET vec = ? WHERE id = ?`, vs[i].buffer, r.id));
        this.setMeta('docEmb', `${day}|${used + rows.length}`);
        this.docVecs = null;
      }
    } finally { this.docEmbedding = false; }
  }

  /** The passages closest to the question (meaning, plus shared words), each with its file and page. */
  async searchDocs(args = {}) {
    const q = String(args.query || args.text || '').trim().slice(0, 500), file = fold(args.archivo || '').trim();
    if (!q) return { ok: false, error: 'falta qué buscar' };
    if (!this.docCount()) return { ok: false, error: 'todavía no hay documentos leídos: la PC los manda cuando está prendida' };
    const qv = (await this.embed([q], 'RETRIEVAL_QUERY') || [])[0], qw = words(q), score = new Map();
    if (qv) {
      this.docVecs ||= this.sql.exec(`SELECT c.id, d.name, c.vec FROM doc_chunks c JOIN docs d ON d.path = c.path WHERE c.vec IS NOT NULL`).toArray()
        .map(r => ({ id: r.id, name: fold(r.name), v: new Float32Array(r.vec) }));
      const near = this.docVecs.filter(x => !file || x.name.includes(file)).map(x => { let c = 0; for (let i = 0; i < qv.length; i++) c += qv[i] * x.v[i]; return [x.id, c]; });
      for (const [id, c] of near.sort((a, b) => b[1] - a[1]).slice(0, 24)) score.set(id, c * 10);
    }
    // shared words: the way in when Gemini is slow, and for exact names or codes ("IS.010", "A-03")
    for (const w of [...qw].sort((a, b) => b.length - a.length).slice(0, 3).map(w => w.slice(0, 5))) // a stem: LIKE ignores accents only in ASCII ("dotac" finds "dotación")
      for (const r of this.sql.exec(`SELECT c.id FROM doc_chunks c JOIN docs d ON d.path = c.path WHERE (c.text LIKE ? OR d.name LIKE ?) AND d.name LIKE ? LIMIT 40`, `%${w}%`, `%${w}%`, `%${file}%`).toArray())
        if (!score.has(r.id)) score.set(r.id, 0);
    if (!score.size) return { ok: true, pasajes: [], nota: 'no encontré nada parecido en sus documentos' };
    const ids = [...score.keys()];
    const rows = this.sql.exec(`SELECT c.id, c.page, c.text, d.name, d.folder FROM doc_chunks c JOIN docs d ON d.path = c.path WHERE c.id IN (${ids.map(() => '?').join(',')})`, ...ids).toArray();
    const ranked = rows.map(r => { const t = fold(r.name + ' ' + r.text); return { r, s: score.get(r.id) + qw.filter(w => t.includes(w)).length * .6 }; })
      .sort((a, b) => b.s - a.s).slice(0, 6);
    const pending = this.sql.exec(`SELECT count(*) AS n FROM doc_chunks WHERE vec IS NULL`).one().n;
    return { ok: true, pasajes: ranked.map(({ r }) => ({ archivo: r.name, carpeta: r.folder, ...(r.page && { pagina: r.page }), texto: r.text })),
             ...(pending && { nota: `todavía estoy leyendo ${pending} pasajes; la búsqueda mejora en unos minutos` }) };
  }

  /* ---------------- agent: Jarvis acting on a device ---------------- */
  // The device sends the question plus the tools it can run (function declarations). When the model wants a tool,
  // this returns {session, calls}; the device runs them and posts {session, results}; repeat until {reply}.
  // Images (a screenshot) and audio (a voice message) can come with the question or with a tool result.

  async agent(body, device) {
    const now = Date.now();
    for (const [id, x] of this.sessions) if (now - x.at > SESSION_MS) this.sessions.delete(id);
    let s;
    if (body.session) {
      s = this.sessions.get(String(body.session));
      if (!s) throw Object.assign(new Error('session expired'), { status: 410 });
      const parts = s.pending || []; s.pending = null; // search_docs answers already found here
      for (const r of (Array.isArray(body.results) ? body.results : []).slice(0, 10)) {
        parts.push({ functionResponse: { name: String(r.name || ''), response: toolResponse(r && r.response) } });
        if (r && r.image) parts.push({ inlineData: { mimeType: r.imageType || 'image/jpeg', data: String(r.image) } });
      }
      if (!parts.length) throw Object.assign(new Error('results required'), { status: 400 });
      s.contents.push({ role: 'user', parts });
    } else {
      const text = String(body.text || '').trim().slice(0, 4000);
      const parts = [];
      if (text) parts.push({ text });
      if (body.image) parts.push({ inlineData: { mimeType: body.imageType || 'image/jpeg', data: String(body.image) } });
      if (body.audio) parts.push({ inlineData: { mimeType: body.audioType || 'audio/wav', data: String(body.audio) } });
      if (!parts.length) throw Object.assign(new Error('text, image or audio required'), { status: 400 });
      const tools = Array.isArray(body.tools) ? body.tools.slice(0, 64) : [];
      if (tools.length && this.docCount() && !tools.some(t => t && t.name === SEARCH_DOCS.name)) tools.push(SEARCH_DOCS); // his documents, from any device
      s = { id: crypto.randomUUID(), text: text || (body.audio ? '🎤 (mensaje de voz)' : '🖼️ (imagen)'), tools, steps: 0,
            // on the PC the model plans multi-step work (look, click, type, check): the thinking model, with the fast one as fallback
            models: body.image || body.audio || smart(text) || (device.startsWith('pc') && tools.length) ? MODELS_SMART : MODELS,
            sys: await this.systemPrompt(text, device, AGENT_RULES + (body.context ? '\nSu equipo: ' + String(body.context).slice(0, 600) : '')), contents: [...this.history(), { role: 'user', parts }] };
      this.sessions.set(s.id, s);
    }
    s.at = now;
    if (++s.steps > AGENT_STEPS) { this.sessions.delete(s.id); return this.finish(s, device, { text: 'Me enredé con tantos pasos. Pídemelo de otra forma, más concreto.', model: 'local' }); }
    let out = await this.gemini(s.sys, s.contents, s.tools, s.models);
    // "Listo, he creado la regla" without having called any tool is a made-up action (seen with the fast fallback model):
    // ask again, this time obliged to use a tool
    if (!out.calls.length && s.steps === 1 && s.tools.length && CLAIMS_ACTION.test(out.text)) {
      console.warn('agent: claimed an action without a tool, retrying', out.model, out.text.slice(0, 120));
      out = await this.gemini(s.sys, s.contents, s.tools, s.models, null, 'ANY').catch(() => out);
    }
    // search_docs runs here in the brain; only the device's own tools go back to the device
    for (let i = 0; i < 3 && out.calls.some(c => c.name === SEARCH_DOCS.name); i++) {
      s.contents.push(out.content);
      const mine = [];
      for (const c of out.calls.filter(c => c.name === SEARCH_DOCS.name)) mine.push({ functionResponse: { name: c.name, response: toolResponse(await this.searchDocs(c.args)) } });
      const rest = out.calls.filter(c => c.name !== SEARCH_DOCS.name);
      if (rest.length) { s.pending = mine; return { session: s.id, calls: rest }; }
      s.contents.push({ role: 'user', parts: mine });
      out = await this.gemini(s.sys, s.contents, s.tools, s.models);
    }
    if (out.calls.length) { s.contents.push(out.content); return { session: s.id, calls: out.calls }; }
    this.sessions.delete(s.id);
    return this.finish(s, device, out);
  }

  finish(s, device, out) {
    this.addMessage('user', s.text, device);
    this.addMessage('jarvis', out.text, device, out.model);
    this.broadcast({ type: 'messages', from: device });
    this.later(this.learn(s.text, out.text, device));
    return { reply: out.text, model: out.model, steps: s.steps };
  }

  /* ---------------- activity: what you do on the PC ---------------- */

  addActivity(body, device) {
    let n = 0;
    for (const r of (Array.isArray(body.sessions) ? body.sessions : []).slice(0, 1000)) {
      const start = Math.floor(Number(r.start)), end = Math.floor(Number(r.end));
      if (!(start > 0 && end >= start) || !r.app) continue;
      this.sql.exec(`INSERT INTO activity (device, app, title, project, start, end, secs) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        device, String(r.app).slice(0, 80), r.title ? String(r.title).slice(0, 300) : null, r.project ? String(r.project).slice(0, 200) : null,
        start, end, Math.max(1, Math.round((end - start) / 1000)));
      n++;
    }
    if (body.now && typeof body.now === 'object') this.setMeta('now:' + device, JSON.stringify({ app: String(body.now.app || '').slice(0, 80), title: String(body.now.title || '').slice(0, 300), project: body.now.project || null, idle: Math.max(0, Number(body.now.idle) || 0), at: Date.now() }));
    if (n) this.sql.exec(`DELETE FROM activity WHERE start < ?`, Date.now() - 400 * 86400e3); // keep about a year
    return { ok: true, n };
  }

  /** Time per app and per project between from and to (default: today in the user's time zone), plus what's open now. */
  activitySummary(from, to) {
    const tz = this.settingsMap().tz || TZ_DEFAULT;
    from = from || startOfDay(tz); to = to || Date.now();
    const apps = this.sql.exec(`SELECT app, sum(secs) AS secs FROM activity WHERE start >= ? AND start < ? GROUP BY app ORDER BY secs DESC LIMIT 15`, from, to).toArray();
    const projects = this.sql.exec(`SELECT project, app, sum(secs) AS secs FROM activity WHERE start >= ? AND start < ? AND project IS NOT NULL GROUP BY project, app ORDER BY secs DESC LIMIT 15`, from, to).toArray();
    const span = this.sql.exec(`SELECT min(start) AS first, max(end) AS last, sum(secs) AS total FROM activity WHERE start >= ? AND start < ?`, from, to).one();
    const now = this.sql.exec(`SELECT k, val FROM meta WHERE k LIKE 'now:%'`).toArray().map(r => { try { return { device: r.k.slice(4), ...JSON.parse(r.val) }; } catch { return null; } }).filter(Boolean);
    return { from, to, total: span.total || 0, first: span.first, last: span.last, apps, projects, now };
  }

  /** One line of analytics for the model: efficiency, streak, goals, focus (cached a minute: it runs on every question). */
  statsLine() {
    if (this._stats && Date.now() - this._stats.at < 60000) return this._stats.line;
    let line = '';
    try {
      const a = this.analytics(7), h = x => (x / 3600).toFixed(1);
      line = `Su productividad: hoy ${h(a.today.work)} h de trabajo de ${h(a.today.total)} h en la PC (eficiencia ${a.today.efficiency}%, semana ${a.weekEfficiency}%), ` +
        `${a.today.focusBlocks} bloques de enfoque, racha de ${a.streak} días con 1 h o más de trabajo, mejor hora ${a.bestHour}:00` +
        (a.goals.dailyWorkHours ? `, meta diaria ${a.goals.dailyWorkHours} h (${a.today.goalWork}%)` : '') + '. Úsalo si pregunta por su tiempo, progreso o eficiencia.';
      if (!a.today.total && !a.daily.length) line = '';
      const e = a.energy, kwh = x => (x / 1000).toFixed(2);
      if (e.month.wh) line += ` Luz (estimada, ${e.tariff.currency} ${e.tariff.perKwh}/kWh): hoy ${kwh(e.today.wh)} kWh = ${e.tariff.currency} ${e.today.cost.toFixed(2)} (PC ${kwh(e.today.pc)} kWh, Echo ${kwh(e.today.echo)} kWh); ` +
        `este mes ${kwh(e.month.wh)} kWh = ${e.tariff.currency} ${e.month.cost.toFixed(2)}, va para ${e.tariff.currency} ${e.month.projectedCost.toFixed(2)} al mes` +
        (e.live.length ? '; ahora consumen ' + e.live.map(x => `${x.kind === 'pc' ? 'la PC' : 'el Echo'} ${x.watts} W`).join(', ') : '') + '.';
    } catch (e) { console.error('stats', e.message); }
    this._stats = { at: Date.now(), line };
    return line;
  }

  activityLine(tz) {
    const a = this.activitySummary(startOfDay(tz), Date.now());
    const parts = [];
    if (a.total) parts.push(`Hoy en la PC (${dur(a.total)} en total): ` + a.apps.slice(0, 6).map(x => `${x.app} ${dur(x.secs)}`).join(', ') +
      (a.projects.length ? '. Proyectos: ' + a.projects.slice(0, 6).map(x => `${x.project} (${x.app}) ${dur(x.secs)}`).join(', ') : '') + '.');
    const live = a.now.filter(n => Date.now() - n.at < 5 * 60000);
    if (live.length) parts.push('Ahora mismo en la PC: ' + live.map(n => `${n.app}${n.title ? ' — ' + n.title : ''}`).join('; ') + '.');
    return parts.join(' ');
  }

  /** Google's Gemini. With `tools` (function declarations) it may ask for tool calls instead of answering. Search
   *  grounding needs billing on the key: on "no quota" it answers without search for a day. */
  async gemini(sys, contents, tools = [], models = MODELS, gen = null, toolMode = null) {
    if (!this.env.GEMINI_KEY) throw Object.assign(new Error('GEMINI_KEY secret missing'), { status: 503 });
    let search = !tools.length && !gen && !(Number(this.getMeta('noSearchUntil') || 0) > Date.now()), lastErr = 'no model answered';
    for (const model of models) {
      // a thinking model that just said "busy" (503) or timed out is skipped for 5 minutes: no 12 s wait on every question
      if (model !== models[models.length - 1] && (this.downUntil || {})[model] > Date.now()) continue;
      for (const useSearch of search ? [true, false] : [false]) {
        const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), model !== models[models.length - 1] && THINK_LOW.has(model) ? 12000 : 25000); // a slow smart model falls back to the fast one
        try {
          const req = { systemInstruction: { parts: [{ text: sys }] }, contents };
          if (gen || THINK_LOW.has(model)) req.generationConfig = { ...gen, ...(THINK_LOW.has(model) && { thinkingConfig: { thinkingLevel: 'low' } }) };
          if (tools.length) req.tools = [{ functionDeclarations: tools }];
          if (tools.length && toolMode) req.toolConfig = { functionCallingConfig: { mode: toolMode } };
          else if (useSearch) req.tools = [{ google_search: {} }];
          const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
            method: 'POST', signal: ctl.signal,
            headers: { 'x-goog-api-key': this.env.GEMINI_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify(req),
          });
          if (r.status === 429 && useSearch) { this.setMeta('noSearchUntil', String(Date.now() + 24 * 3600e3)); search = false; continue; }
          if (!r.ok) { lastErr = `${model} ${r.status} ${(await r.text()).slice(0, 200)}`; console.warn('gemini', lastErr); if (r.status === 503 || r.status === 429) (this.downUntil ||= {})[model] = Date.now() + 5 * 60000; break; }
          const j = await r.json(), c = j.candidates && j.candidates[0], parts = (c && c.content && c.content.parts) || [];
          const calls = parts.filter(p => p.functionCall).map(p => ({ name: p.functionCall.name, args: p.functionCall.args || {}, id: p.functionCall.id }));
          const text = parts.map(p => p.text || '').join('').replace(/[*#_`]/g, '').replace(/\s+/g, ' ').trim();
          if (!text && !calls.length) { lastErr = `${model} empty (${c && c.finishReason})`; break; }
          const g = c.groundingMetadata;
          if (this.getMeta('gemini:failSince')) this.setMeta('gemini:failSince', '');
          this.setMeta('gemini:ok', String(Date.now()));
          return { text, calls, content: c.content, model,
                   web: !!(g && g.groundingChunks && g.groundingChunks.length), chips: (g && g.searchEntryPoint && g.searchEntryPoint.renderedContent) || '' };
        } catch (e) { lastErr = `${model} ${e.name === 'AbortError' ? 'timeout' : e.message}`; console.warn('gemini', lastErr); if (e.name === 'AbortError') (this.downUntil ||= {})[model] = Date.now() + 5 * 60000; break; }
        finally { clearTimeout(timer); }
      }
    }
    if (!this.getMeta('gemini:failSince')) this.setMeta('gemini:failSince', String(Date.now()));
    this.setMeta('gemini:err', lastErr.slice(0, 300));
    throw Object.assign(new Error(lastErr), { status: 502 });
  }

  /* ---------------- the day: morning brief, nudges, night close ---------------- */

  /** Weather in the user's city (Open-Meteo, no key), cached 30 minutes: now, today and tomorrow. */
  async weather() {
    if (this.wx && Date.now() - this.wx.at < 30 * 60000) return this.wx.w;
    const c = this.settingsMap().city || {}, lat = Number(c.lat ?? -12.0464), lon = Number(c.lon ?? -77.0428);
    try {
      const r = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,weather_code` +
        '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=2', { signal: AbortSignal.timeout(5000) });
      if (!r.ok) return null;
      const j = await r.json(), d = j.daily;
      const day = i => ({ cielo: sky(d.weather_code[i]), max: Math.round(d.temperature_2m_max[i]), min: Math.round(d.temperature_2m_min[i]), lluvia: d.precipitation_probability_max[i] });
      const w = { ciudad: c.name || 'Lima', ahora: { temp: Math.round(j.current.temperature_2m), cielo: sky(j.current.weather_code) }, hoy: day(0), manana: day(1) };
      this.wx = { at: Date.now(), w };
      return w;
    } catch (e) { console.warn('weather', e.message); return null; }
  }

  /** Google Calendar events in [from, to) from the secret iCal address (cached 15 minutes). null if not connected.
   *  cached: never wait for the download (answers from the last copy and refreshes it in the background). */
  async calendar(from, to, { cached = false } = {}) {
    const url = this.getMeta('calendarUrl');
    if (!url) return null;
    if (!(this.ics && Date.now() - this.ics.at < 15 * 60000)) {
      const get = fetch(url, { signal: AbortSignal.timeout(8000) }).then(async r => {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        this.ics = { at: Date.now(), text: (await r.text()).slice(0, 4e6) };
      });
      if (cached) this.later(get); else await get.catch(e => console.warn('calendar', e.message));
    }
    return this.ics ? eventsBetween(this.ics.text, from, to, this.settingsMap().tz || TZ_DEFAULT) : null;
  }

  /** POST {url}: connect (or, empty, disconnect) the calendar. GET: the next `days` days of events. */
  async calendarApi(method, body, days) {
    if (method === 'POST') {
      const url = String(body.url || '').trim().replace(/^webcal:/i, 'https:');
      // plain http only for the local test server
      if (url && !/^https:\/\/\S+$/.test(url) && !/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url)) throw Object.assign(new Error('url: la dirección secreta en formato iCal (https://...)'), { status: 400 });
      if (url) {
        const r = await fetch(url, { signal: AbortSignal.timeout(8000) }).catch(() => null), text = r && r.ok ? await r.text() : '';
        if (!text.includes('BEGIN:VCALENDAR')) throw Object.assign(new Error('esa dirección no devolvió un calendario'), { status: 400 });
        this.ics = { at: Date.now(), text: text.slice(0, 4e6) };
      } else this.ics = null;
      this.setMeta('calendarUrl', url);
    }
    const from = startOfDay(this.settingsMap().tz || TZ_DEFAULT);
    const events = await this.calendar(from, from + Math.min(31, Math.max(1, days)) * 86400e3);
    return { connected: !!this.getMeta('calendarUrl'), events: events || [] };
  }

  /** The morning report or the end-of-day close, to be read aloud. The device says the greeting and the time first,
   *  while this is being written. {kind: 'morning'|'night', fresh}. */
  async brief(body, device) {
    const kind = body.kind === 'night' ? 'night' : 'morning';
    const prev = JSON.parse(this.getMeta('brief:' + kind) || 'null');
    if (!body.fresh && prev && Date.now() - prev.at < 10 * 60000) return { ...prev, cached: true }; // Echo and PC asking at once
    const s = this.settingsMap(), tz = s.tz || TZ_DEFAULT, now = Date.now(), L = local(now, tz), today0 = startOfDay(tz);
    const a = this.analytics(7), h = x => Math.round(x / 360) / 10, hm = t => clock(t, tz), goals = s.goals || {};
    const ev = e => ({ titulo: e.title, hora: e.allDay ? 'todo el día' : hm(e.start), lugar: e.location || undefined });
    const day = kind === 'night' ? today0 + 86400e3 : today0, events = (await this.calendar(day, day + 86400e3)) || [];
    const w = await this.weather(), yday = a.daily.find(d => d.date === local(today0 - 3600e3, tz).date);
    const due = t => t.due ? (t.due < today0 ? 'vencida' : t.due < today0 + 86400e3 ? 'hoy ' + hm(t.due) : new Date(t.due).toLocaleDateString('es-PE', { timeZone: tz, weekday: 'long', day: 'numeric' })) : undefined;
    const alarm = this.sql.exec(`SELECT label, at FROM schedule WHERE deleted = 0 AND kind = 'alarm' AND at > ? ORDER BY at LIMIT 1`, now).toArray()[0];
    const morning = JSON.parse(this.getMeta('brief:morning') || 'null');
    const facts = {
      dia: new Date(now).toLocaleDateString('es-PE', { timeZone: tz, weekday: 'long', day: 'numeric', month: 'long' }), domingo: L.dow === 0,
      clima: w && (kind === 'night' ? { manana: w.manana } : { ahora: w.ahora, hoy: w.hoy }),
      [kind === 'night' ? 'agenda_de_manana' : 'agenda_de_hoy']: events.map(ev),
      pendientes: a.openTasks.slice(0, 10).map(t => ({ tarea: t.text, vence: due(t) })),
      lo_que_recuerdas: await this.relevantMemories('planes, pendientes, metas y proyectos de hoy y de esta semana', 8),
      metas: { horas_de_trabajo_al_dia: goals.dailyWorkHours || null, proyectos_horas: goals.projects || null },
      racha_dias: a.streak, mejor_hora: a.bestHour,
      ...(kind === 'morning' ? {
        ayer: yday ? { horas_trabajo: h(yday.trabajo), horas_en_pc: h(yday.total), horas_ocio: h(yday.ocio), eficiencia: yday.efficiency } : 'sin datos',
      } : {
        hoy: { horas_trabajo: h(a.today.work), horas_en_pc: h(a.today.total), eficiencia: a.today.efficiency, bloques_de_enfoque: a.today.focusBlocks,
          sesiones_de_enfoque: a.today.focusSessions, tareas_hechas: a.today.tasksDone, avance_meta_pct: a.today.goalWork,
          proyectos: a.projects.filter(p => p.last >= today0).slice(0, 4).map(p => p.project) },
        lo_que_se_planteo_en_la_manana: morning && morning.date === L.date ? morning.text : null,
        alarma: alarm ? hm(alarm.at) : null,
      }),
    };
    const rules = kind === 'morning'
      ? (L.dow === 0
        ? 'Es domingo: haz una versión corta y tranquila. El clima en una frase, una frase tuya invitándolo a descansar y recargar, y solo lo imprescindible de la agenda si hay algo. Nada de metas de trabajo ni de cómo le fue ayer. Máximo 4 frases.'
        : 'En este orden: 1) el clima de hoy en una frase natural (temperatura, cielo y si conviene casaca o paraguas); 2) una frase corta con tu personalidad, ingeniosa y distinta cada día, nada cursi; 3) lo pendiente de hoy: la agenda con horas, las tareas que vencen o importan y lo que recuerdes que tenía planeado; 4) cómo le fue ayer en una frase con números; 5) la meta de hoy, concreta. Máximo 8 frases.')
      : 'En este orden: 1) cómo fue el día con números (horas de trabajo, eficiencia, enfoque, tareas hechas); 2) qué tanto se cumplieron las expectativas, comparando con su meta diaria y con lo que se planteó en la mañana: honesto pero amable, reconoce lo bueno y nombra lo que faltó; 3) lo primero de mañana (agenda, alarma y clima si importa); 4) una despedida corta con tu personalidad. Máximo 7 frases.';
    const sys = `Eres Jarvis, el asistente personal de tu dueño: ingenioso, cálido, con humor seco y elegante, directo. ${typeof s.persona === 'string' ? s.persona : ''}\n` +
      `Escribe ${kind === 'morning' ? 'el informe de la mañana' : 'el cierre del día'} que dirás en voz alta justo después de "${kind === 'morning' ? 'Buenos días, son las…' : 'Buenas noches.'}" (no saludes ni digas la hora). ` +
      `${rules} Háblale de tú, en español de Perú, frases cortas para escuchar, sin listas, sin markdown, sin emojis. Si falta un dato, sáltalo sin mencionarlo. Redondea los números.`;
    let text, model = 'local';
    try { const out = await this.gemini(sys, [{ role: 'user', parts: [{ text: JSON.stringify(facts) }] }], [], MODELS_BRIEF, {}); text = out.text; model = out.model; }
    catch (e) { console.warn('brief', e.message); text = briefFallback(kind, facts); }
    const res = { kind, text, model, date: L.date, at: Date.now() };
    this.setMeta('brief:' + kind, JSON.stringify(res));
    this.addMessage('jarvis', text, device, 'brief:' + kind);
    this.broadcast({ type: 'messages', from: device });
    return res;
  }

  /** Every 5 minutes: look at the day and, only if something is off, say so (one notice at a time). */
  async alarm() {
    try { await this.nudgeTick(); } catch (e) { console.error('nudge', e && e.stack || e); }
    try { this.healthTick(); } catch (e) { console.error('health', e && e.stack || e); }
    try { await this.remindTick(); } catch (e) { console.error('remind', e && e.stack || e); }
    try { await this.embedDocs(); } catch (e) { console.error('docs', e && e.stack || e); }
    await this.ctx.storage.setAlarm(this.nextWake());
  }
  ensureAlarm() {
    if (this.alarmOk) return;
    this.alarmOk = true;
    this.later(this.ctx.storage.getAlarm().then(t => t || this.ctx.storage.setAlarm(Date.now() + NUDGE_EVERY)));
  }

  /** The notices that apply right now. They speak up only when the day goes off track; a good day stays quiet.
   *  dry: list them without sending. Sent: one per run, to the PC if you're on it, else to the Echo. */
  async nudgeTick(now = Date.now(), { dry = false } = {}) {
    const s = this.settingsMap(), tz = s.tz || TZ_DEFAULT, L = local(now, tz), today0 = zoned(L.year, L.month, L.day, 0, 0, 0, tz);
    const min = L.hour * 60 + L.minute, weekend = L.dow === 0 || L.dow === 6, goals = s.goals || {}, hm = t => clock(t, tz);
    const pc = this.sql.exec(`SELECT val FROM meta WHERE k LIKE 'now:pc%'`).toArray().map(r => { try { return JSON.parse(r.val); } catch { return null; } })
      .filter(Boolean).sort((a, b) => b.at - a.at)[0];
    const pcOn = !!pc && now - pc.at < 3 * 60000, idle = pcOn ? Number(pc.idle) || 0 : Infinity, present = idle < 300;
    const ov = this.overrides(s), cat = r => r.cat ??= this.category(r.app, r.title, ov);
    const rows = this.sql.exec(`SELECT app, title, project, start, end, secs FROM activity WHERE start >= ? AND start < ? ORDER BY start`, today0 - 6 * 3600e3, now).toArray();
    const run = (pred, gap) => { // the stretch that reaches now: matching rows joined across gaps shorter than `gap` (wall clock, so overlaps don't add up)
      let edge = now, app = null;
      for (let i = rows.length - 1; i >= 0 && edge - rows[i].end <= gap && pred(rows[i]); i--) { edge = Math.min(edge, rows[i].start); app ||= rows[i].app; }
      return { span: now - edge, app };
    };
    const ocio = run(r => cat(r) === 'ocio', 3 * 60e3), use = run(() => true, 5 * 60e3);
    const work = rows.filter(r => r.start >= today0 && cat(r) === 'trabajo').reduce((n, r) => n + r.secs, 0);
    const mins = x => Math.round(x / 60), C = [];
    const add = (id, text, o = {}) => C.push({ id, text, to: o.to || (pcOn && present ? 'pc' : 'echo'), every: o.every ?? 'day', urgent: !!o.urgent });
    const quiet = min >= 23 * 60 || min < 7 * 60;
    let a = null; const A = () => a ||= this.analytics(14);

    for (const e of (await this.calendar(now, now + 21 * 60000, { cached: true })) || [])
      if (!e.allDay && e.start - now >= 9 * 60000) add('cal:' + e.uid + ':' + e.start, `En ${Math.round((e.start - now) / 60000)} minutos tienes ${e.title}${e.location ? ', en ' + e.location : ''}.`, { urgent: true });
    if (min >= 30 && min < 300 && pcOn && present) add('trasnoche', pick([`Ya son las ${hm(now)}. Lo que no termines hoy, mañana lo haces mejor y más rápido. ¿Guardamos y a dormir?`,
      `${hm(now)} de la madrugada. Tu yo de mañana te pide que cierres esto. ¿Lo dejamos aquí?`]), { to: 'pc', every: 45, urgent: true });
    if (!quiet) {
      if (ocio.span >= 1000 * (weekend ? 90 : 40) * 60 && min >= 8 * 60 && min < 20 * 60) add('ocio', pick([`Llevas ${mins(ocio.span / 1000)} minutos en ${ocio.app}. ¿Volvemos a lo tuyo? Los videos no se van a ir.`,
        `${mins(ocio.span / 1000)} minutos de ${ocio.app}. El descanso ya cumplió; ¿un bloque de 25 minutos y luego vuelves?`, `Aviso amistoso: ${mins(ocio.span / 1000)} minutos en ${ocio.app}. Lo que tenías pendiente sigue esperando.`]), { every: 60 });
      if (use.span >= 110 * 60e3 && pcOn && present) add('pausa', pick([`Llevas ${dur(use.span / 1000)} seguidas en la PC. Párate, estira la espalda y toma agua.`,
        `${dur(use.span / 1000)} sin despegarte de la pantalla. Cinco minutos de pausa y vuelves con la cabeza más clara.`]), { every: 120 });
      if (!weekend && min >= 630 && min < 690 && pcOn && present && work < 15 * 60) add('arranque', pick([`Son las ${hm(now)} y el trabajo todavía no arranca. ¿Empezamos por lo más fácil para calentar?`,
        `Ya son las ${hm(now)}. Elige una sola cosa para la próxima hora y te ayudo a no distraerte.`]));
      if (goals.dailyWorkHours && !weekend) {
        const pct = Math.round(work / (goals.dailyWorkHours * 3600) * 100);
        if (L.hour === 15 && pct < 35) add('meta15', `Son las 3 y vas en ${pct}% de tu meta de ${goals.dailyWorkHours} horas. Un buen bloque ahora y la salvamos.`);
        if (L.hour === 18 && pct < 65) add('meta18', `Vas en ${pct}% de la meta de hoy. Queda tiempo para un último empujón de una hora.`);
      }
      if (L.hour === 17) {
        const due = this.sql.exec(`SELECT text FROM tasks WHERE deleted = 0 AND done = 0 AND due >= ? AND due < ?`, today0, today0 + 86400e3).toArray().map(r => r.text);
        if (due.length) add('vencen', `Hoy vence${due.length > 1 ? 'n' : ''}: ${due.slice(0, 3).join('; ')}. Todavía estás a tiempo.`);
      }
      if (L.hour === 14 && L.minute < 40 && use.span >= 60 * 60e3) add('almuerzo', '¿Ya almorzaste? Llevas un buen rato pegado a la PC; come algo y vuelves.');
      if (L.hour >= 20 && work < 3600 && A().streak >= 2) add('racha', `Tu racha de ${A().streak} días con al menos una hora de trabajo está en riesgo: hoy llevas ${dur(work)}. Con una hora la salvas.`);
      if (!weekend && L.hour === A().bestHour && L.minute < 30 && pcOn && present && rows.length && cat(rows[rows.length - 1]) !== 'trabajo')
        add('mejorhora', `Son las ${L.hour}:00, tu hora más productiva. Buen momento para lo más difícil del día.`);
      if ((L.hour === 11 || L.hour === 16) && goals.projects) for (const p of Object.keys(goals.projects)) {
        const last = this.sql.exec(`SELECT max(end) AS t FROM activity WHERE project = ?`, p).one().t;
        if (last && now - last >= 3 * 86400e3) { add('proyecto:' + p, `${p} lleva ${Math.floor((now - last) / 86400e3)} días sin tocarse y tiene meta. ¿Le damos un rato hoy?`); break; }
      }
      if (L.dow === 0 && L.hour === 19) add('semana', `Domingo por la tarde: buen momento para revisar la semana. Llevas ${Math.round(A().daily.slice(-7).reduce((n, d) => n + d.trabajo, 0) / 3600)} horas de trabajo en 7 días. Pregúntame "¿cómo me fue esta semana?".`, { every: 'week' });
      if (pcOn && idle >= 45 * 60 && idle < 4 * 3600) add('pcidle', `La PC lleva ${mins(idle)} minutos sin uso y sigue prendida. Si quieres, dime "suspende la PC".`, { to: 'echo', every: 180 });
    }

    const last = Number(this.getMeta('nudge:last') || 0);
    const ready = C.filter(c => {
      const t = Number(this.getMeta('nudge:' + c.id) || 0);
      const cooled = !t || (c.every === 'day' ? local(t, tz).date !== L.date : c.every === 'week' ? now - t > 6 * 86400e3 : now - t >= c.every * 60000);
      return cooled && (c.urgent || now - last >= NUDGE_GAP);
    }).sort((x, y) => y.urgent - x.urgent);
    if (dry) return { dry: true, at: now, candidates: C, ready };
    const n = ready[0];
    if (!n) return { sent: null };
    this.setMeta('nudge:' + n.id, String(now));
    this.setMeta('nudge:last', String(now));
    this.addMessage('jarvis', n.text, 'brain', 'nudge');
    this.broadcast({ type: 'nudge', id: n.id, text: n.text, to: n.to, at: now });
    if (n.id.startsWith('cal:') && n.to !== 'pc') this.notify({ title: 'Agenda', body: n.text, tag: n.id }); // not at the PC: maybe not home either
    this.broadcast({ type: 'messages', from: 'brain' });
    return { sent: n };
  }

  overrides(s) { return Object.entries(s.categories || {}).map(([k, cat]) => { try { return [new RegExp(k, 'i'), cat]; } catch { return null; } }).filter(Boolean); }

  /* ---------------- pairing a new device ---------------- */

  /** A 6-digit code, valid 5 minutes, that a new phone or PC trades for the key (typed once, never shown in full). */
  pairNew() {
    const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0');
    this.setMeta('pair', JSON.stringify({ code, until: Date.now() + 5 * 60000, tries: 0 }));
    return { code, expiresIn: 300 };
  }

  async pairClaim(body) {
    let p; try { p = JSON.parse(this.getMeta('pair') || 'null'); } catch { p = null; }
    if (!p || Date.now() > p.until) return [{ error: 'no hay código activo; pide uno nuevo' }, 400];
    if (String(body.code || '').trim() !== p.code) {
      p.tries++;
      this.setMeta('pair', p.tries >= 5 ? 'null' : JSON.stringify(p)); // 5 wrong tries kill the code
      return [{ error: 'código incorrecto' }, 403];
    }
    this.setMeta('pair', 'null');
    const device = String(body.device || 'nuevo').slice(0, 40);
    // its own key, never expiring (no asking again after a reboot); only its hash is kept, and it can be cut off alone
    const key = 'jd_' + b64url(crypto.getRandomValues(new Uint8Array(32)));
    this.sql.exec(`INSERT INTO keys (id, hash, device, created) VALUES (?, ?, ?, ?)`, crypto.randomUUID().slice(0, 8), await sha256hex(key), device, Date.now());
    this.broadcast({ type: 'paired', device });
    return [{ key }, 200];
  }

  /** null if `key` is a paired device's live key, else why not ('revoked' tells the device to forget it and pair again). */
  async checkKey(key) {
    if (!key || !key.startsWith('jd_')) return 'unauthorized';
    const r = this.sql.exec(`SELECT id, revoked, last_used FROM keys WHERE hash = ?`, await sha256hex(key)).toArray()[0];
    if (!r) return 'unauthorized';
    if (r.revoked) return 'revoked';
    if (!r.last_used || Date.now() - r.last_used > 3600e3) this.sql.exec(`UPDATE keys SET last_used = ? WHERE id = ?`, Date.now(), r.id);
    return null;
  }

  /** GET: the paired devices' keys (never the keys themselves). POST {revoke: id}: cut one off now. */
  keysApi(method, body) {
    if (method === 'POST' && body.revoke) {
      const r = this.sql.exec(`SELECT device FROM keys WHERE id = ?`, String(body.revoke)).toArray()[0];
      if (!r) throw Object.assign(new Error('no existe esa clave'), { status: 404 });
      this.sql.exec(`UPDATE keys SET revoked = 1 WHERE id = ?`, String(body.revoke));
      for (const ws of this.socketsWhere(t => t === r.device)) { try { ws.close(4001, 'revoked'); } catch { /* gone */ } }
    }
    return { keys: this.sql.exec(`SELECT id, device, created, last_used, revoked FROM keys ORDER BY created DESC`).toArray().map(k => ({ ...k, revoked: !!k.revoked })) };
  }

  /* ---------------- backups: the PC keeps copies on its own disk ---------------- */

  /** Everything, for a backup file (the meaning vectors are left out: they're rebuilt from the memories). */
  exportAll() {
    const tables = {};
    for (const t of EXPORT_TABLES) tables[t] = this.sql.exec(`SELECT * FROM ${t}`).toArray();
    tables.meta = tables.meta.filter(r => r.k !== 'pair');
    return { app: 'jarvis-brain', schema: Number(this.getMeta('schema')), v: this.version(), exported: Date.now(), tables };
  }

  /** A backup file back in: synced rows by last-write-wins, logs only where missing, nothing ever deleted. */
  importAll(body) {
    const T = (body && body.tables) || {}, n = {};
    if (body.app !== 'jarvis-brain') throw Object.assign(new Error('no es un respaldo de Jarvis'), { status: 400 });
    for (const t of Object.keys(TABLES)) for (const r of T[t] || []) {
      const cur = r && this.sql.exec(`SELECT updated FROM ${t} WHERE id = ?`, String(r.id)).toArray()[0];
      if (cur && cur.updated >= Number(r.updated)) continue; // already here (a rewrite would make every device download it again)
      if (this.upsert(t, { ...r, deleted: !!r.deleted })) n[t] = (n[t] || 0) + 1;
    }
    for (const t of EXPORT_TABLES.filter(t => !TABLES[t])) {
      const have = new Set(this.sql.exec(`SELECT * FROM ${t} LIMIT 0`).columnNames);
      for (const r of T[t] || []) {
        if (t === 'meta' && ['v', 'schema', 'pair'].includes(r.k)) continue; // this brain's own counters stay
        const cols = Object.keys(r).filter(c => have.has(c));
        if (!cols.length) continue;
        const verb = t === 'energy' || t === 'devices' ? 'INSERT OR REPLACE' : 'INSERT OR IGNORE';
        n[t] = (n[t] || 0) + this.sql.exec(`${verb} INTO ${t} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, ...cols.map(c => r[c])).rowsWritten;
      }
    }
    this.vecs = null;
    this.broadcast({ type: 'changes', v: this.version(), changes: {}, from: 'import' });
    return { ok: true, imported: n };
  }

  /* ---------------- notifications on the phone (Web Push, see push.js) ---------------- */

  vapidKey() { try { return this.env.VAPID_JWK ? JSON.parse(this.env.VAPID_JWK) : null; } catch { return null; } }

  /** GET: the public key a phone subscribes with. POST {subscription} | {unsubscribe: endpoint} | {test: true}. */
  async pushApi(method, body, device) {
    const jwk = this.vapidKey();
    if (!jwk) throw Object.assign(new Error('falta la clave VAPID del cerebro'), { status: 503 });
    if (method === 'POST' && body.subscription) {
      const s = body.subscription, k = s.keys || {};
      let u; try { u = new URL(s.endpoint); } catch { u = null; }
      const local = u && u.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(u.hostname); // tests only
      if (!u || (u.protocol !== 'https:' && !local) || !k.p256dh || !k.auth || String(k.p256dh).length > 120 || String(k.auth).length > 40)
        throw Object.assign(new Error('suscripción inválida'), { status: 400 });
      this.sql.exec(`INSERT INTO push (endpoint, device, keys, created) VALUES (?, ?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET device = excluded.device, keys = excluded.keys`,
        u.href, device, JSON.stringify({ p256dh: k.p256dh, auth: k.auth }), Date.now());
    }
    if (method === 'POST' && body.unsubscribe) this.sql.exec(`DELETE FROM push WHERE endpoint = ?`, String(body.unsubscribe));
    let sent = null;
    if (method === 'POST' && body.test) sent = await this.pushAll({ title: 'Jarvis', body: 'Así te llegarán mis avisos cuando no estés en casa.', tag: 'test' });
    return { publicKey: webpush.publicKey(jwk), phones: this.sql.exec(`SELECT device, created, last_ok FROM push`).toArray(), sent };
  }

  /** A notification to every subscribed phone. Gone subscriptions (404/410) are dropped. Returns the push services' answers. */
  async pushAll(payload) {
    const jwk = this.vapidKey(), subs = this.sql.exec(`SELECT endpoint, keys FROM push`).toArray();
    if (!jwk || !subs.length) return [];
    return Promise.all(subs.map(async s => {
      const status = await webpush.send({ endpoint: s.endpoint, keys: JSON.parse(s.keys) }, { url: '/', ...payload }, jwk, PUSH_SUBJECT).catch(e => (console.warn('push', e.message), 0));
      if (status === 404 || status === 410) this.sql.exec(`DELETE FROM push WHERE endpoint = ?`, s.endpoint);
      else if (status >= 200 && status < 300) this.sql.exec(`UPDATE push SET last_ok = ? WHERE endpoint = ?`, Date.now(), s.endpoint);
      return status;
    }));
  }
  notify(payload) { this.later(this.pushAll(payload)); }

  /** Reminders and timers due now reach the phone too (the Echo rings them at home; this is for when you're out). */
  async remindTick(now = Date.now()) {
    const due = this.sql.exec(`SELECT id, kind, label, at FROM schedule WHERE deleted = 0 AND kind IN ('reminder', 'timer') AND at <= ? AND at > ?`, now + 15000, now - 10 * 60000).toArray()
      .filter(r => !this.getMeta('pushed:' + r.id));
    for (const r of due) {
      this.setMeta('pushed:' + r.id, String(now));
      await this.pushAll({ title: r.kind === 'timer' ? 'Temporizador' : 'Recordatorio', body: r.label || 'Es la hora', tag: 'sched-' + r.id });
    }
    this.sql.exec(`DELETE FROM meta WHERE k LIKE 'pushed:%' AND CAST(val AS INTEGER) < ?`, now - 2 * 86400e3);
    return due.length;
  }
  /** The next wake of the 5-minute check, earlier if a reminder is due before it. */
  nextWake(now = Date.now()) {
    const r = this.sql.exec(`SELECT min(at) AS t FROM schedule WHERE deleted = 0 AND kind IN ('reminder', 'timer') AND at > ?`, now + 15000).one().t;
    return Math.min(now + NUDGE_EVERY, r || Infinity, this.docsWait ? now + 70000 : Infinity); // documents waiting for the per-minute quota
  }
  armAt(t) { this.later(this.ctx.storage.getAlarm().then(cur => (!cur || t < cur) && this.ctx.storage.setAlarm(t))); }

  /* ---------------- health: is everything alive? ---------------- */

  status() {
    const now = Date.now(), last = id => (this.sql.exec(`SELECT last_seen FROM devices WHERE id = ?`, id).toArray()[0] || {}).last_seen || null;
    const meta = k => { try { return JSON.parse(this.getMeta(k) || 'null'); } catch { return null; } };
    const failSince = Number(this.getMeta('gemini:failSince') || 0);
    return {
      brain: { ok: true, v: this.version(), schema: Number(this.getMeta('schema')), bytes: this.ctx.storage.sql.databaseSize, at: now },
      echo: { online: this.socketsWhere(t => t === 'echo').length > 0, lastSeen: last('echo') },
      pcs: this.socketsWhere(t => t.startsWith('pc-')).map(ws => this.ctx.getTags(ws)[0]),
      gemini: { ok: !failSince, lastOk: Number(this.getMeta('gemini:ok') || 0) || null, failSince: failSince || null, error: failSince ? this.getMeta('gemini:err') : null },
      calendar: !!this.getMeta('calendarUrl'),
      backup: meta('backup'),
    };
  }

  /** Every 5 minutes: if the Echo dropped off or Gemini stopped answering, tell the PC (once, and again when it's back). */
  healthTick(now = Date.now()) {
    const s = this.status(), L = local(now, this.settingsMap().tz || TZ_DEFAULT), quiet = L.hour >= 23 || L.hour < 7, sent = [];
    s.sent = sent;
    const watch = (id, bad, after, text, back) => {
      const since = Number(this.getMeta('health:' + id) || 0), told = this.getMeta('health:' + id + ':told') === '1';
      if (!bad) {
        if (since) this.setMeta('health:' + id, '');
        if (told) { this.setMeta('health:' + id + ':told', ''); sent.push(id + ':ok'); this.broadcast({ type: 'health', id, ok: true, text: back, to: 'pc', at: now }); }
        return;
      }
      if (!since) return this.setMeta('health:' + id, String(now));
      if (!told && now - since >= after && !quiet) {
        this.setMeta('health:' + id + ':told', '1'); sent.push(id);
        const t = text(Math.round((now - since) / 60000));
        this.broadcast({ type: 'health', id, ok: false, text: t, to: 'pc', at: now });
        this.notify({ title: 'Jarvis: atención', body: t, tag: 'health-' + id });
      }
    };
    watch('echo', !s.echo.online, 15 * 60000, m => `El Echo lleva ${m} minutos desconectado de mi cerebro. Revisa que tenga luz y wifi.`, 'El Echo volvió a conectarse.');
    watch('gemini', !s.gemini.ok, 10 * 60000, m => `Gemini no responde hace ${m} minutos: respondo solo lo básico. (${s.gemini.error || ''})`.slice(0, 300), 'Gemini volvió a responder.');
    return s;
  }

  stats() {
    const n = t => this.sql.exec(`SELECT count(*) AS c FROM ${t} WHERE deleted = 0`).one().c;
    return {
      v: this.version(), schema: Number(this.getMeta('schema')), tasks: n('tasks'), memories: n('memories'), schedule: n('schedule'),
      messages: this.sql.exec(`SELECT count(*) AS c FROM messages`).one().c, sockets: this.ctx.getWebSockets().length,
      devices: this.sql.exec(`SELECT id, last_seen FROM devices ORDER BY last_seen DESC`).toArray(),
      bytes: this.ctx.storage.sql.databaseSize,
    };
  }
}

// What Jarvis can do by itself in the cloud (phone, Siri, web): see Brain.brainTool
const str = d => ({ type: 'string', description: d });
const SEARCH_DOCS = { name: 'search_docs', description: 'Busca en SUS documentos (los PDF, Word, Excel y PowerPoint de sus carpetas de la PC: trabajos de la universidad, normativas, planos, tesis). Úsalo cuando pregunte qué dice un documento suyo o por un dato que podría estar en sus archivos. Devuelve los pasajes más parecidos, con archivo y página: responde con eso y di de qué archivo sale.',
  parameters: { type: 'object', properties: { query: str('qué buscar, con sus palabras clave'), archivo: str('opcional: parte del nombre del archivo, si lo menciona') }, required: ['query'] } };
const BRAIN_TOOLS = [
  { name: 'add_task', description: 'Anota una tarea pendiente.', parameters: { type: 'object', properties: { text: str('la tarea') }, required: ['text'] } },
  { name: 'complete_task', description: 'Marca como hecha la tarea pendiente que más se parezca.', parameters: { type: 'object', properties: { text: str('la tarea, en sus palabras') }, required: ['text'] } },
  { name: 'schedule', description: 'Programa una alarma (despertar), un recordatorio o un temporizador. Suena en el Echo de su casa. Da la hora en `at` o, si dice "en X minutos", en `minutes`.',
    parameters: { type: 'object', properties: { kind: { type: 'string', enum: ['alarm', 'reminder', 'timer'] }, label: str('qué es, corto (ej. "Llamar a mamá")'),
      at: str('hora local AAAA-MM-DDTHH:MM'), minutes: { type: 'number', description: 'minutos desde ahora' } }, required: ['kind', 'label'] } },
  { name: 'cancel_schedule', description: 'Borra una alarma, recordatorio o temporizador próximo (el que más se parezca; sin texto, el más cercano).', parameters: { type: 'object', properties: { text: str('cuál') } } },
  { name: 'remember', description: 'Guarda un dato duradero que te pide recordar.', parameters: { type: 'object', properties: { text: str('el dato, en tercera persona') }, required: ['text'] } },
  { name: 'say_on_echo', description: 'Dice un texto en voz alta en el Echo de su casa (para avisar a quien esté ahí).', parameters: { type: 'object', properties: { text: str('lo que dirá') }, required: ['text'] } },
  { name: 'pc_power', description: 'Su PC: prender (on), apagar (shutdown), suspender (sleep), bloquear (lock), reiniciar (restart) o cancelar un apagado (cancel).',
    parameters: { type: 'object', properties: { action: { type: 'string', enum: ['on', 'shutdown', 'sleep', 'lock', 'restart', 'cancel'] } }, required: ['action'] } },
  { name: 'ask_pc', description: 'Pide a su PC que haga algo en ella (abrir un programa o archivo, buscar o mover archivos...). La PC lo hace y responde después.', parameters: { type: 'object', properties: { request: str('el pedido, completo') }, required: ['request'] } },
  { name: 'weather', description: 'El clima de su ciudad: ahora, hoy y mañana.' },
  SEARCH_DOCS,
];

const AGENT_RULES = [
  'Estás en su PC y tienes control total de ella con tus herramientas: programas, archivos y carpetas (listar, leer, escribir, mover, papelera), ventanas,',
  'teclado (atajos y escribir texto), mouse (clic donde veas en la captura), volumen, configuración de Windows, internet (web_search), su ordenador automático de archivos',
  'y comandos de PowerShell para lo demás. Haz lo que pida sin preguntar si es inofensivo; las herramientas ya piden confirmación para lo riesgoso.',
  'Para tareas de varios pasos: piensa el plan, ejecútalo paso a paso y comprueba el resultado (para cosas en pantalla, toma un screenshot después de actuar).',
  'Si una herramienta falla, prueba otra vía antes de rendirte (por ejemplo: si open_app no encuentra el programa, búscalo con search_files o run_command).',
  'Para usar el mouse, primero mira la pantalla con screenshot y usa las coordenadas de esa imagen. Prefiere atajos de teclado cuando existan.',
  'Si pregunta por algo que está en su pantalla ("este error", "lo que estoy viendo"), usa screenshot. Si te manda una nota de voz, responde a lo que dice.',
  'Si te pide ordenar archivos de forma recurrente ("los PDF de descargas siempre a tal carpeta"), crea una regla con organize_files.',
  'Nunca digas que hiciste algo si no llamaste a la herramienta para hacerlo en este pedido: si te piden una acción, primero llama la herramienta.',
  'Después de actuar, di en una frase lo que hiciste. En la PC puedes extenderte hasta 5 frases si hace falta.',
].join(' ');

/** Midnight today in time zone tz, as epoch ms. */
function startOfDay(tz) {
  const now = new Date();
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(now).filter(x => x.type !== 'literal').map(x => [x.type, Number(x.value)]));
  return now.getTime() - (((p.hour % 24) * 60 + p.minute) * 60 + p.second) * 1000 - now.getMilliseconds();
}
const NUDGE_EVERY = 5 * 60000, NUDGE_GAP = 20 * 60000; // check the day every 5 min; at least 20 min between notices (the calendar skips the wait)
/** Wall clock in tz: {year, month, day, hour, minute, second, dow (0 = Sunday), date 'YYYY-MM-DD'}. */
function local(t, tz) {
  const p = parts(t, tz), two = n => String(n).padStart(2, '0');
  return { ...p, dow: new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay(), date: `${p.year}-${two(p.month)}-${two(p.day)}` };
}
const clock = (t, tz) => new Date(t).toLocaleTimeString('es-PE', { timeZone: tz, hour: 'numeric', minute: '2-digit' });
const pick = a => a[Math.floor(Math.random() * a.length)];
/** WMO weather code -> words. */
function sky(c) {
  return c === 0 ? 'despejado' : c <= 2 ? 'parcialmente nublado' : c === 3 ? 'nublado' : c <= 48 ? 'con neblina' : c <= 57 ? 'con llovizna'
    : c <= 67 ? 'con lluvia' : c <= 77 ? 'con nieve' : c <= 82 ? 'con chubascos' : 'con tormenta';
}
/** When Gemini doesn't answer: the same report, plainer. */
function briefFallback(kind, f) {
  const out = [], c = f.clima, ag = f.agenda_de_hoy || f.agenda_de_manana || [];
  if (kind === 'morning') {
    if (c) out.push(`Ahora hay ${c.ahora.temp} grados, ${c.ahora.cielo}; máxima de ${c.hoy.max}${c.hoy.lluvia >= 40 ? ', y puede llover' : ''}.`);
    out.push(f.domingo ? 'Es domingo: hoy toca descansar.' : 'A darle con todo.');
    if (ag.length) out.push('En tu agenda: ' + ag.slice(0, 3).map(e => `${e.titulo} a las ${e.hora}`).join(', ') + '.');
    if (!f.domingo && f.pendientes.length) out.push('Pendiente: ' + f.pendientes.slice(0, 3).map(t => t.tarea).join(', ') + '.');
    if (!f.domingo && f.ayer && f.ayer.horas_trabajo !== undefined) out.push(`Ayer trabajaste ${f.ayer.horas_trabajo} horas.`);
  } else {
    out.push(`Hoy trabajaste ${f.hoy.horas_trabajo} horas${f.hoy.avance_meta_pct != null ? `, ${f.hoy.avance_meta_pct}% de tu meta` : ''}, e hiciste ${f.hoy.tareas_hechas} tareas.`);
    if (ag.length) out.push(`Mañana: ${ag[0].titulo} a las ${ag[0].hora}.`);
    if (f.alarma) out.push(`Tu alarma suena a las ${f.alarma.replace(/\.$/, '')}.`);
    out.push('Que descanses.');
  }
  return out.join(' ');
}
const dur = s => s < 60 ? 'menos de 1 min' : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`;

/** A tool result for the model: an object (strings get wrapped); too long -> its text cut, still valid. */
function toolResponse(v) {
  const o = v && typeof v === 'object' && !Array.isArray(v) ? v : { result: v == null ? '' : v };
  const s = JSON.stringify(o);
  return s.length <= 30000 ? o : { result: s.slice(0, 30000), truncated: true };
}

/** Normalize a pushed value to its column type; missing -> the column default (so a tombstone needs only id). */
function cell([type, def], v) {
  if (v === undefined || v === null || v === '') return type === 'j' ? null : def;
  switch (type) {
    case 'b': return v ? 1 : 0;
    case 'i': { const n = Math.floor(Number(v)); return Number.isFinite(n) ? n : def; }
    case 'n': { const n = Number(v); return Number.isFinite(n) ? n : def; }
    case 'j': return typeof v === 'string' ? v.slice(0, 20000) : JSON.stringify(v).slice(0, 20000);
    default: return String(v).slice(0, 4000);
  }
}
