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
];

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
const words = s => fold(s).replace(/[^a-z0-9ñ ]/g, ' ').split(/\s+/).filter(w => w.length > 2 && !STOP.has(w));

// Constant-time comparison so the key can't be guessed byte by byte from response times.
function sameKey(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !b) return false;
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  let d = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) d |= (x[i] || 0) ^ (y[i] || 0);
  return d === 0;
}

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
    const open = url.pathname === '/api/pair/claim'; // the only call without the key: trading a 6-digit code for it
    if (!open && !sameKey(requestKey(req), env.BRAIN_KEY)) return json({ error: 'unauthorized' }, 401);
    return env.BRAIN.get(env.BRAIN.idFromName('main')).fetch(req);
  },
};

export class Brain extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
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
      if (path === '/api/ws') return this.openSocket(req, device);
      if (path !== '/api/pair/claim') this.seen(device);
      const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {};
      switch (path) {
        case '/api/sync':
          if (req.method === 'GET') return json(this.changes(Number(url.searchParams.get('since') || 0)));
          return json(this.push(body.changes || {}, device));
        case '/api/ask': return json(await this.ask(body, device));
        case '/api/log': return json(this.log(body, device));
        case '/api/messages': return json({ messages: this.recent(Math.min(200, Number(url.searchParams.get('limit') || 50))) });
        case '/api/say': return json(this.say(body, device));
        case '/api/pair/new': return json(this.pairNew());
        case '/api/pair/claim': return json(...this.pairClaim(body));
        case '/api/stats': return json(this.stats());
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
    this.broadcast({ type: 'say', text, to: String(body.to || 'echo'), from: device });
    return { ok: true, devices: this.ctx.getWebSockets().length };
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

  /** The memories worth putting in front of the model for this question: word overlap first, then importance and recency. */
  relevantMemories(text, max = 14) {
    const q = new Set(words(text));
    const rows = this.sql.exec(`SELECT text, kind, importance, updated FROM memories WHERE deleted = 0 ORDER BY importance DESC, updated DESC LIMIT 2000`).toArray();
    const now = Date.now();
    return rows.map(r => {
      const w = words(r.text), hits = w.filter(x => q.has(x) || [...q].some(y => y.length > 4 && x.startsWith(y.slice(0, 5)))).length;
      const age = (now - r.updated) / 86400000;
      return { r, score: hits * 3 + r.importance + (r.kind === 'pref' ? 1 : 0) + Math.max(0, 1 - age / 30) * .5 };
    }).sort((a, b) => b.score - a.score).slice(0, max).map(x => x.r.text);
  }

  async ask(body, device) {
    const text = String(body.text || '').trim().slice(0, 2000);
    if (!text) throw Object.assign(new Error('text required'), { status: 400 });
    if (!this.env.GEMINI_KEY) throw Object.assign(new Error('GEMINI_KEY secret missing'), { status: 503 });
    const s = this.settingsMap(), tz = s.tz || TZ_DEFAULT, now = new Date();
    const when = now.toLocaleString('es-PE', { timeZone: tz, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    const city = s.city && s.city.name ? `${s.city.name}${s.city.country ? ', ' + s.city.country : ''}` : 'Perú';
    const mems = this.relevantMemories(text);
    const tasks = this.sql.exec(`SELECT text FROM tasks WHERE deleted = 0 AND done = 0 ORDER BY coalesce(due, 9e15), created LIMIT 8`).toArray().map(r => r.text);
    const soon = this.sql.exec(`SELECT kind, at, label FROM schedule WHERE deleted = 0 AND at > ? ORDER BY at LIMIT 5`, now.getTime()).toArray()
      .map(r => `${r.label} (${new Date(r.at).toLocaleString('es-PE', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit' })})`);
    const sys = [
      `Eres Jarvis, el asistente personal de tu dueño, con algo de humor. Vives en la nube y hablas con él desde su Echo Show, su PC o su celular (ahora: ${device}).`,
      `Ahora es ${when}, en ${city}.`,
      'Responde en español, en 1 a 3 frases cortas y claras para leer en voz alta. Sin markdown, sin listas, sin enlaces, sin emojis. Si no sabes algo actual, dilo.',
      mems.length ? `Lo que sabes de él (úsalo solo si viene al caso): ${mems.join(' | ')}` : '',
      tasks.length ? `Sus pendientes: ${tasks.join('; ')}.` : '',
      soon.length ? `Próximo en su agenda: ${soon.join('; ')}.` : '',
      typeof s.persona === 'string' ? s.persona : '',
    ].filter(Boolean).join('\n');
    // the shared conversation: last turns from any device, within the last 2 hours
    const hist = this.sql.exec(`SELECT role, text FROM messages WHERE at > ? ORDER BY id DESC LIMIT 12`, now.getTime() - 2 * 3600e3).toArray().reverse()
      .map(m => ({ role: m.role === 'jarvis' ? 'model' : 'user', parts: [{ text: m.text }] }));
    const answer = await this.gemini(sys, [...hist, { role: 'user', parts: [{ text }] }]);
    this.addMessage('user', text, device);
    this.addMessage('jarvis', answer.text, device, answer.model);
    this.broadcast({ type: 'messages', from: device });
    return { reply: answer.text, brain: 'gemini', model: answer.model, web: answer.web, chips: answer.chips };
  }

  /** Google's Gemini. Search grounding needs billing on the key: on "no quota" it answers without search for a day. */
  async gemini(sys, contents) {
    let search = !(Number(this.getMeta('noSearchUntil') || 0) > Date.now()), lastErr = 'no model answered';
    for (const model of MODELS) {
      for (const useSearch of search ? [true, false] : [false]) {
        const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 12000);
        try {
          const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
            method: 'POST', signal: ctl.signal,
            headers: { 'x-goog-api-key': this.env.GEMINI_KEY, 'Content-Type': 'application/json' },
            body: JSON.stringify({ systemInstruction: { parts: [{ text: sys }] }, contents, ...(useSearch ? { tools: [{ google_search: {} }] } : {}) }),
          });
          if (r.status === 429 && useSearch) { this.setMeta('noSearchUntil', String(Date.now() + 24 * 3600e3)); search = false; continue; }
          if (!r.ok) { lastErr = `${model} ${r.status}`; break; }
          const j = await r.json(), c = j.candidates && j.candidates[0];
          const text = ((c && c.content && c.content.parts) || []).map(p => p.text || '').join('').replace(/[*#_`]/g, '').replace(/\s+/g, ' ').trim();
          if (!text) { lastErr = `${model} empty`; break; }
          const g = c.groundingMetadata;
          return { text, model, web: !!(g && g.groundingChunks && g.groundingChunks.length), chips: (g && g.searchEntryPoint && g.searchEntryPoint.renderedContent) || '' };
        } catch (e) { lastErr = `${model} ${e.name === 'AbortError' ? 'timeout' : e.message}`; break; }
        finally { clearTimeout(timer); }
      }
    }
    throw Object.assign(new Error(lastErr), { status: 502 });
  }

  /* ---------------- pairing a new device ---------------- */

  /** A 6-digit code, valid 5 minutes, that a new phone or PC trades for the key (typed once, never shown in full). */
  pairNew() {
    const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0');
    this.setMeta('pair', JSON.stringify({ code, until: Date.now() + 5 * 60000, tries: 0 }));
    return { code, expiresIn: 300 };
  }

  pairClaim(body) {
    let p; try { p = JSON.parse(this.getMeta('pair') || 'null'); } catch { p = null; }
    if (!p || Date.now() > p.until) return [{ error: 'no hay código activo; pide uno nuevo' }, 400];
    if (String(body.code || '').trim() !== p.code) {
      p.tries++;
      this.setMeta('pair', p.tries >= 5 ? 'null' : JSON.stringify(p)); // 5 wrong tries kill the code
      return [{ error: 'código incorrecto' }, 403];
    }
    this.setMeta('pair', 'null');
    this.broadcast({ type: 'paired', device: String(body.device || 'nuevo').slice(0, 40) });
    return [{ key: this.env.BRAIN_KEY }, 200];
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
