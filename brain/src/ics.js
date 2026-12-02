// Google Calendar's "secret address in iCal format": read-only, no OAuth. This turns the .ics text into the events
// that fall between two instants, repeating events included.
// shortcut: RRULE supports FREQ DAILY/WEEKLY/MONTHLY/YEARLY with INTERVAL, BYDAY (weekly), COUNT, UNTIL and EXDATE;
// rarer rules (BYSETPOS, "2nd Tuesday") show only their first date. Switch to the Calendar API (OAuth) if that matters.

const DAYS = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

/** Wall-clock parts of instant t in time zone tz. */
function parts(t, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(t).filter(x => x.type !== 'literal').map(x => [x.type, Number(x.value)]));
  return p;
}
/** The instant when the wall clock in tz shows y-m-d h:mi:s. */
function zoned(y, m, d, h, mi, s, tz) {
  let t = Date.UTC(y, m - 1, d, h, mi, s);
  for (let i = 0; i < 2; i++) { const p = parts(t, tz); t -= Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Date.UTC(y, m - 1, d, h, mi, s); }
  return t;
}
/** "20261203T090000Z" / "20261203T090000" (+TZID) / "20261203" (all day) -> {t, allDay}. */
function when(value, params, tz) {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(value.trim());
  if (!m) return null;
  const [, y, mo, d, h, mi, s, z] = m;
  if (h === undefined) return { t: zoned(+y, +mo, +d, 0, 0, 0, tz), allDay: true };
  if (z) return { t: Date.UTC(+y, +mo - 1, +d, +h, +mi, +s), allDay: false };
  return { t: zoned(+y, +mo, +d, +h, +mi, +s, params.TZID || tz), allDay: false };
}
const unescape = s => s.replace(/\\n/gi, ' ').replace(/\\([,;\\])/g, '$1').trim();

/** The VEVENTs of an .ics text: {uid, summary, location, start, end, allDay, rrule, exdates, recurrenceId}. */
function parseEvents(text, tz) {
  const lines = text.replace(/\r?\n[ \t]/g, '').split(/\r?\n/); // unfold long lines
  const out = []; let ev = null;
  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') { ev = { exdates: [] }; continue; }
    if (line === 'END:VEVENT') { if (ev && ev.start) out.push(ev); ev = null; continue; }
    if (!ev) continue;
    const i = line.indexOf(':'); if (i < 0) continue;
    const [name, ...ps] = line.slice(0, i).split(';'), value = line.slice(i + 1);
    const params = Object.fromEntries(ps.map(p => p.split('=')).map(([k, v]) => [k.toUpperCase(), (v || '').replace(/"/g, '')]));
    switch (name.toUpperCase()) {
      case 'UID': ev.uid = value; break;
      case 'SUMMARY': ev.summary = unescape(value); break;
      case 'LOCATION': ev.location = unescape(value); break;
      case 'STATUS': ev.status = value; break;
      case 'DTSTART': { const w = when(value, params, tz); if (w) { ev.start = w.t; ev.allDay = w.allDay; } break; }
      case 'DTEND': { const w = when(value, params, tz); if (w) ev.end = w.t; break; }
      case 'RRULE': ev.rrule = Object.fromEntries(value.split(';').map(p => p.split('='))); break;
      case 'EXDATE': for (const v of value.split(',')) { const w = when(v, params, tz); if (w) ev.exdates.push(w.t); } break;
      case 'RECURRENCE-ID': { const w = when(value, params, tz); if (w) ev.recurrenceId = w.t; break; }
    }
  }
  return out;
}

/** Events overlapping [from, to), sorted by start, each {uid, title, location, start, end, allDay}. */
function eventsBetween(text, from, to, tz = 'America/Lima') {
  const evs = parseEvents(text, tz).filter(e => e.status !== 'CANCELLED');
  const moved = new Set(evs.filter(e => e.recurrenceId).map(e => e.uid + '@' + e.recurrenceId)); // one occurrence edited
  const out = [];
  const push = (e, start) => {
    const dur = e.end ? e.end - e.start : e.allDay ? 86400e3 : 3600e3, end = start + dur;
    if (end > from && start < to && !e.exdates.includes(start) && (e.recurrenceId || !moved.has(e.uid + '@' + start)))
      out.push({ uid: e.uid, title: e.summary || '(sin título)', location: e.location || null, start, end, allDay: !!e.allDay });
  };
  for (const e of evs) {
    if (!e.rrule || e.recurrenceId) { push(e, e.start); continue; }
    const r = e.rrule, freq = r.FREQ, step = Math.max(1, Number(r.INTERVAL) || 1), count = Number(r.COUNT) || Infinity;
    const until = r.UNTIL ? (when(r.UNTIL, {}, tz) || { t: Infinity }).t : Infinity;
    const p0 = parts(e.start, tz), byday = freq === 'WEEKLY' && r.BYDAY ? r.BYDAY.split(',').map(d => DAYS[d.slice(-2)]).filter(d => d !== undefined) : null;
    let n = 0;
    for (let k = 0; k < 3000 && n < count; k++) {
      let starts;
      if (freq === 'DAILY') starts = [zoned(p0.year, p0.month, p0.day + k * step, p0.hour, p0.minute, p0.second, tz)];
      else if (freq === 'WEEKLY') {
        const dow0 = new Date(Date.UTC(p0.year, p0.month - 1, p0.day)).getUTCDay();
        starts = (byday || [dow0]).slice().sort((a, b) => ((a - dow0 + 7) % 7) - ((b - dow0 + 7) % 7))
          .map(d => zoned(p0.year, p0.month, p0.day + k * 7 * step + ((d - dow0 + 7) % 7), p0.hour, p0.minute, p0.second, tz));
      } else if (freq === 'MONTHLY') starts = [zoned(p0.year, p0.month + k * step, p0.day, p0.hour, p0.minute, p0.second, tz)];
      else if (freq === 'YEARLY') starts = [zoned(p0.year + k * step, p0.month, p0.day, p0.hour, p0.minute, p0.second, tz)];
      else { push(e, e.start); break; }
      let past = false;
      for (const s of starts) {
        if (s > until || n >= count) { past = true; break; }
        n++; if (s >= to) { past = true; break; }
        push(e, s);
      }
      if (past) break;
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

export { eventsBetween, parseEvents, parts, zoned };
