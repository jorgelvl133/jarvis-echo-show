// node test/ics.test.mjs — the calendar parser, without the Worker.
import assert from 'node:assert';
import { eventsBetween } from '../src/ics.js';

const ics = `BEGIN:VCALENDAR
BEGIN:VEVENT
UID:one
DTSTART:20261203T150000Z
DTEND:20261203T160000Z
SUMMARY:Revisión de tesis\\, con el asesor
LOCATION:FAUA
END:VEVENT
BEGIN:VEVENT
UID:weekly
DTSTART;TZID=America/Lima:20261102T090000
DTEND;TZID=America/Lima:20261102T103000
RRULE:FREQ=WEEKLY;BYDAY=MO,TH
EXDATE;TZID=America/Lima:20261210T090000
SUMMARY:Taller de diseño
END:VEVENT
BEGIN:VEVENT
UID:allday
DTSTART;VALUE=DATE:20261203
DTEND;VALUE=DATE:20261204
SUMMARY:Cumpleaños de Diego
END:VEVENT
BEGIN:VEVENT
UID:daily
DTSTART:20261201T120000Z
RRULE:FREQ=DAILY;COUNT=2
SUMMARY:Almuerzo
END:VEVENT
BEGIN:VEVENT
UID:gone
DTSTART:20261203T200000Z
STATUS:CANCELLED
SUMMARY:Cancelado
END:VEVENT
END:VCALENDAR`;

const lima = (y, m, d, h = 0) => Date.UTC(y, m - 1, d, h + 5); // Lima is UTC-5, no DST
// Thursday Dec 3 2026 in Lima
const thu = eventsBetween(ics, lima(2026, 12, 3), lima(2026, 12, 4));
assert.deepStrictEqual(thu.map(e => e.title), ['Cumpleaños de Diego', 'Taller de diseño', 'Revisión de tesis, con el asesor']);
assert.strictEqual(thu[1].start, lima(2026, 12, 3, 9));
assert.ok(thu[0].allDay && thu[2].location === 'FAUA');
// the exception date (Thu Dec 10) is skipped, Monday Dec 7 is there
const week2 = eventsBetween(ics, lima(2026, 12, 7), lima(2026, 12, 11)).map(e => e.title);
assert.deepStrictEqual(week2, ['Taller de diseño']);
// COUNT=2: Dec 1 and 2 only
assert.strictEqual(eventsBetween(ics, lima(2026, 12, 1), lima(2026, 12, 10)).filter(e => e.title === 'Almuerzo').length, 2);
console.log('ics ok');
