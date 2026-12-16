// Five-field cron expressions: minute hour day-of-month month day-of-week.
// Supported: *, lists (1,15), ranges (1-5), steps (*/10, 0-30/10), month names (jan-dec) and weekday
// names (sun-sat; 0 and 7 are both Sunday). Not supported: seconds, @reboot and other @ words, L, W, #, ?.
// Times are wall-clock times in the computer's time zone (or the zone given to `next`):
// a time that does not exist because the clocks jumped forward is skipped, and a time that
// happens twice because the clocks went back runs once, at its first occurrence.

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const FIELDS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12, names: MONTHS, base: 1 },
  { name: 'day of week', min: 0, max: 7, names: WEEKDAYS, base: 0 }
];

const LONG = { month: ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'],
  'day of week': ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] };

function value(text, field) {
  if (/^\d+$/.test(text)) return Number(text);
  const lower = text.toLowerCase();
  const index = field.names ? Math.max(field.names.indexOf(lower), LONG[field.name].indexOf(lower)) : -1;
  if (index < 0) throw new Error('"' + text + '" is not a valid ' + field.name + (field.names ? '. Use a number or a name such as ' + field.names[1] + '.' : '.'));
  return index + field.base;
}

function parseField(text, field) {
  const set = new Set();
  for (const part of text.split(',')) {
    if (!part) throw new Error('The ' + field.name + ' field has an empty item.');
    const [range, step, extra] = part.split('/');
    if (extra !== undefined || step === '' || (step !== undefined && !/^\d+$/.test(step))) {
      throw new Error('"' + part + '" is not a valid ' + field.name + ' item. A step is written */5 or 10-30/5 with a whole number after the slash.');
    }
    const by = step === undefined ? 1 : Number(step);
    if (by < 1) throw new Error('A step in the ' + field.name + ' field must be at least 1.');
    let from, to;
    if (range === '*') { from = field.min; to = field.name === 'day of week' ? 6 : field.max; }
    else if (range.includes('-')) {
      const [a, b, more] = range.split('-');
      if (more !== undefined || !a || !b) throw new Error('"' + range + '" is not a valid range in the ' + field.name + ' field.');
      from = value(a, field); to = value(b, field);
    } else {
      from = value(range, field);
      if (step !== undefined) throw new Error('A step needs * or a range before it, for example */' + step + ' or ' + range + '-' + field.max + '/' + step + '.');
      to = from;
    }
    for (const n of [from, to]) {
      if (n < field.min || n > field.max) throw new Error(n + ' is outside the ' + field.name + ' field, which runs from ' + field.min + ' to ' + (field.max) + '.');
    }
    if (from > to) throw new Error('The range ' + range + ' in the ' + field.name + ' field goes backwards.');
    for (let n = from; n <= to; n += by) set.add(field.name === 'day of week' && n === 7 ? 0 : n);
  }
  return set;
}

// Returns { minutes, hours, days, months, weekdays, anyDay, anyWeekday } or throws an Error that says what is wrong.
export function parseCron(text) {
  if (typeof text !== 'string') throw new Error('Write a cron expression with five fields, for example 30 9 * * 1-5.');
  const trimmed = text.trim();
  if (trimmed.startsWith('@')) throw new Error('Words such as ' + trimmed.split(/\s+/)[0] + ' are not supported. Use five fields, for example 0 9 * * *.');
  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) throw new Error('A cron expression has five fields (minute hour day-of-month month day-of-week) but this has ' + (trimmed ? parts.length : 0) + '. Example: 30 9 * * 1-5.');
  const [minutes, hours, days, months, weekdays] = parts.map((part, index) => parseField(part, FIELDS[index]));
  return { minutes: [...minutes].sort((a, b) => a - b), hours: [...hours].sort((a, b) => a - b), days, months, weekdays,
    anyDay: parts[2].startsWith('*'), anyWeekday: parts[4].startsWith('*') };
}

const formats = new Map();
function partsOf(epoch, timeZone) {
  const key = timeZone || '';
  if (!formats.has(key)) formats.set(key, new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }));
  const out = {};
  for (const { type, value: v } of formats.get(key).formatToParts(epoch)) out[type] = Number(v);
  return out;
}
const offsetAt = (epoch, timeZone) => {
  const p = partsOf(epoch, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(epoch / 1000) * 1000;
};

// The first moment at which the wall clock in `timeZone` reads this time, or null if it never does.
function resolveLocal(y, m, d, h, min, timeZone) {
  const wall = Date.UTC(y, m, d, h, min);
  const found = [];
  for (const around of [-1, 1]) {
    const candidate = wall - offsetAt(wall + around * 86400000, timeZone);
    const p = partsOf(candidate, timeZone);
    if (p.year === y && p.month === m + 1 && p.day === d && p.hour === h && p.minute === min && !found.includes(candidate)) found.push(candidate);
  }
  return found.length ? Math.min(...found) : null;
}

function dayMatches(cron, date) {   // date is a UTC midnight standing for a calendar day
  if (!cron.months.has(date.getUTCMonth() + 1)) return false;
  const dom = cron.days.has(date.getUTCDate()), dow = cron.weekdays.has(date.getUTCDay());
  // As in classic cron: when both day fields are restricted, either one matching is enough.
  return cron.anyDay || cron.anyWeekday ? dom && dow : dom || dow;
}

// The first run strictly after `after` (milliseconds), or null if the expression never matches (such as 0 0 31 2 *).
export function nextCron(expression, after, { timeZone } = {}) {
  const cron = typeof expression === 'string' ? parseCron(expression) : expression;
  const start = partsOf(after, timeZone);
  let day = Date.UTC(start.year, start.month - 1, start.day);
  for (let i = 0; i < 366 * 9; i++, day += 86400000) {
    const date = new Date(day);
    if (!dayMatches(cron, date)) continue;
    for (const h of cron.hours) {
      for (const min of cron.minutes) {
        const at = resolveLocal(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), h, min, timeZone);
        if (at !== null && at > after) return at;
      }
    }
  }
  return null;
}

export function nextCronRuns(expression, after, count, options) {
  const out = [];
  for (let at = after; out.length < count;) {
    at = nextCron(expression, at, options);
    if (at === null) break;
    out.push(at);
  }
  return out;
}
