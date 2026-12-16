import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { nextCron, nextCronRuns, parseCron } from '../core/cron.mjs';

const iso = text => Date.parse(text);
const utc = { timeZone: 'UTC' };
const show = ms => new Date(ms).toISOString().replace('.000Z', 'Z');
// June 2026: the 1st is a Monday, the 5th a Friday.
const table = [
  ['* * * * *', '2026-06-01T00:00:30Z', '2026-06-01T00:01:00Z'],
  ['*/15 * * * *', '2026-06-01T10:07:00Z', '2026-06-01T10:15:00Z'],
  ['*/15 * * * *', '2026-06-01T10:45:00Z', '2026-06-01T11:00:00Z'],
  ['30 9 * * 1-5', '2026-06-05T09:30:00Z', '2026-06-08T09:30:00Z'],
  ['0 0 1 * *', '2026-01-31T12:00:00Z', '2026-02-01T00:00:00Z'],
  ['0 0 29 2 *', '2026-01-01T00:00:00Z', '2028-02-29T00:00:00Z'],
  ['0 9,17 * * *', '2026-06-01T09:00:00Z', '2026-06-01T17:00:00Z'],
  ['0-30/10 * * * *', '2026-06-01T10:30:00Z', '2026-06-01T11:00:00Z'],
  ['10-40/15 8 * * *', '2026-06-01T08:10:00Z', '2026-06-01T08:25:00Z'],
  ['0 12 * * 0', '2026-06-01T00:00:00Z', '2026-06-07T12:00:00Z'],
  ['0 12 * * 7', '2026-06-01T00:00:00Z', '2026-06-07T12:00:00Z'],
  // names, in any case, short or long
  ['0 8 * JAN-MAR mon', '2026-06-01T00:00:00Z', '2027-01-04T08:00:00Z'],
  ['0 8 * jul,sep tuesday', '2026-06-01T00:00:00Z', '2026-07-07T08:00:00Z'],
  ['0 0 * december *', '2026-06-01T00:00:00Z', '2026-12-01T00:00:00Z'],
  ['0 7 * * mon-fri', '2026-06-06T00:00:00Z', '2026-06-08T07:00:00Z'],
  // day of month and day of week together: either one matching is enough
  ['0 0 13 * 5', '2026-06-01T00:00:00Z', '2026-06-05T00:00:00Z'],
  ['0 0 13 * 5', '2026-06-06T00:00:00Z', '2026-06-12T00:00:00Z'],
  ['0 0 13 * 5', '2026-06-12T00:00:00Z', '2026-06-13T00:00:00Z'],
  // with * (or a step on *) in one of them, both must match
  ['0 0 */2 * 5', '2026-06-06T00:00:00Z', '2026-06-19T00:00:00Z'],
  ['0 0 13 * *', '2026-06-01T00:00:00Z', '2026-06-13T00:00:00Z']
];
for (const [expression, after, expected] of table) {
  test('cron ' + expression + ' after ' + after, () => assert.equal(show(nextCron(expression, iso(after), utc)), expected));
}

test('next is strictly after the given time, and lists run in order', () => {
  assert.equal(show(nextCron('0 9 * * *', iso('2026-06-01T09:00:00Z'), utc)), '2026-06-02T09:00:00Z');
  assert.deepEqual(nextCronRuns('0 9 * * mon', iso('2026-06-01T00:00:00Z'), 3, utc).map(show), ['2026-06-01T09:00:00Z', '2026-06-08T09:00:00Z', '2026-06-15T09:00:00Z']);
  assert.equal(nextCron('0 0 31 2 *', iso('2026-01-01T00:00:00Z'), utc), null, 'February 31st never comes');
});

test('invalid expressions are refused with a message that says what is wrong', () => {
  for (const [text, message] of [
    ['', /five fields.*has 0/], ['* * * *', /five fields.*has 4/], ['* * * * * *', /five fields.*has 6/],
    ['@reboot', /@reboot is not supported|are not supported/], ['@daily', /not supported/],
    ['60 * * * *', /60 is outside the minute field/], ['* 24 * * *', /24 is outside the hour field/], ['* * 0 * *', /0 is outside the day of month/],
    ['* * 32 * *', /32 is outside/], ['* * * 13 *', /13 is outside the month/], ['* * * * 8', /8 is outside the day of week/],
    ['a * * * *', /"a" is not a valid minute/], ['* * * foo *', /"foo" is not a valid month/], ['* * * * funday', /not a valid day of week/],
    ['*/0 * * * *', /step.*at least 1/], ['*/x * * * *', /not a valid minute item/], ['5/10 * * * *', /step needs/], ['5-1 * * * *', /backwards/],
    ['1,,2 * * * *', /empty item/], ['1-2-3 * * * *', /not a valid range/], ['? * * * *', /not a valid minute/], ['0 0 L * *', /not a valid day of month/],
    ['1 2 3 4 5 6', /five fields/], [null, /five fields/]
  ]) assert.throws(() => parseCron(text), message, String(text));
  assert.doesNotThrow(() => parseCron('  0   9  *  *  1-5  '), 'extra spaces are fine');
});

// Daylight saving. These pass an IANA zone to `next`, so they hold whatever zone the tests run in.
test('a time that does not exist because the clocks jumped forward is skipped', () => {
  const ny = { timeZone: 'America/New_York' };   // 2026-03-08 02:00 became 03:00
  assert.equal(show(nextCron('30 2 * * *', iso('2026-03-07T12:00:00Z'), ny)), '2026-03-09T06:30:00Z', 'no 02:30 on the 8th, so the next one is the 9th');
  assert.deepEqual(nextCronRuns('*/30 * * * *', iso('2026-03-08T06:45:00Z'), 3, ny).map(show), ['2026-03-08T07:00:00Z', '2026-03-08T07:30:00Z', '2026-03-08T08:00:00Z'], '01:45 EST, then 03:00 EDT');
  assert.equal(show(nextCron('0 3 * * *', iso('2026-03-07T12:00:00Z'), ny)), '2026-03-08T07:00:00Z', 'a time just after the gap still runs');
  const sydney = { timeZone: 'Australia/Sydney' };   // 2026-10-04 02:00 became 03:00
  assert.equal(show(nextCron('30 2 * * *', iso('2026-10-03T00:00:00Z'), sydney)), '2026-10-04T15:30:00Z', 'the 4th has no 02:30; 02:30 on the 5th (AEDT, UTC+11) is 15:30 UTC on the 4th');
});

test('a time that happens twice because the clocks went back runs once', () => {
  const ny = { timeZone: 'America/New_York' };   // 2026-11-01 02:00 EDT became 01:00 EST
  assert.equal(show(nextCron('30 1 * * *', iso('2026-11-01T04:00:00Z'), ny)), '2026-11-01T05:30:00Z', 'the first 01:30, in EDT');
  assert.equal(show(nextCron('30 1 * * *', iso('2026-11-01T05:30:00Z'), ny)), '2026-11-02T06:30:00Z', 'the second 01:30 (EST) is not a run');
  assert.equal(show(nextCron('30 1 * * *', iso('2026-11-01T05:45:00Z'), ny)), '2026-11-02T06:30:00Z', 'between the two 01:30s: still not a run');
  assert.deepEqual(nextCronRuns('0 * * * *', iso('2026-11-01T04:00:00Z'), 4, ny).map(show), ['2026-11-01T05:00:00Z', '2026-11-01T07:00:00Z', '2026-11-01T08:00:00Z', '2026-11-01T09:00:00Z'], 'one run for the repeated 01:00');
});

test('a zone with a half-hour offset and no daylight saving', () => {
  assert.equal(show(nextCron('0 9 * * *', iso('2026-06-01T00:00:00Z'), { timeZone: 'Asia/Kolkata' })), '2026-06-01T03:30:00Z');
});

// The default zone is the computer's. TZ is not honoured on Windows, so that case is skipped there.
test('without a zone given, the computer\'s time zone is used', { skip: process.platform === 'win32' && 'the TZ variable is not honoured on Windows, so a zone cannot be chosen for a child process' }, () => {
  const script = "import('./core/cron.mjs').then(m => console.log(new Date(m.nextCron('30 2 * * *', Date.UTC(2026, 2, 7, 12))).toISOString() + ' ' + new Date(m.nextCron('30 1 * * *', Date.UTC(2026, 10, 1, 5, 45))).toISOString()))";
  const run = TZ => spawnSync(process.execPath, ['-e', script], { cwd: new URL('..', import.meta.url), env: { ...process.env, TZ }, encoding: 'utf8' });
  const ny = run('America/New_York');
  assert.equal(ny.stdout.trim(), '2026-03-09T06:30:00.000Z 2026-11-02T06:30:00.000Z', ny.stderr);
  const tokyo = run('Asia/Tokyo');
  assert.equal(tokyo.stdout.trim(), '2026-03-07T17:30:00.000Z 2026-11-01T16:30:00.000Z', tokyo.stderr);
});
