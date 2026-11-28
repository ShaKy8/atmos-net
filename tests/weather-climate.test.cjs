'use strict';

// The climate reduction behind /api/climate. server.mjs starts listening when
// it is imported, so the two functions are cut out of its source by text and
// run on their own, the way weather-reliability cuts onKey out of main.js.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const source = fs.readFileSync(path.join(__dirname, '..', 'server.mjs'), 'utf8');
/** A top-level function, from its first line to the closing brace in column 0. */
function cut(head) {
  const start = source.indexOf(head);
  const end = source.indexOf('\n}\n', start);
  assert.ok(start >= 0 && end > start, `extract ${head} from server.mjs`);
  return source.slice(start, end + 3);
}
const reduceClimate = vm.runInNewContext(
  cut('function reduceClimate(raw) {') + cut('function dayOfYear(m, d) {') + '\nreduceClimate');

/** Three flat years (no leap year): 70 by day and 50 by night, except where `set` says. */
function archive(set) {
  const time = [], hi = [], lo = [], mean = [], pr = [];
  for (let t = Date.UTC(2001, 0, 1); t < Date.UTC(2004, 0, 1); t += 86400000) {
    const day = new Date(t).toISOString().slice(0, 10);
    time.push(day); hi.push(set.hi?.[day] ?? 70); lo.push(set.lo?.[day] ?? 50); mean.push(60); pr.push(0);
  }
  return { daily: { time, temperature_2m_max: hi, temperature_2m_min: lo, temperature_2m_mean: mean, precipitation_sum: pr } };
}

const JAN_10 = 9, JAN_11 = 10, FEB_29 = 59, JUL_5 = 186, JUL_6 = 187;   // leap-inclusive day of year

test('a record belongs to its own date; the normal is still smoothed over the week', () => {
  const { doy } = reduceClimate(archive({
    hi: { '2002-07-06': 110, '2003-07-05': 90 },
    lo: { '2001-01-10': 20 },
  }));

  // The freak July 6 once showed as the record for every day from July 3 to 9.
  assert.deepEqual([doy[JUL_6].recordHigh, doy[JUL_6].recordHighYear], [110, 2002]);
  assert.deepEqual([doy[JUL_5].recordHigh, doy[JUL_5].recordHighYear], [90, 2003]);
  assert.deepEqual([doy[JAN_10].recordLow, doy[JAN_10].recordLowYear], [20, 2001]);
  assert.equal(doy[JAN_11].recordLow, 50, 'the cold January 10 is not the record for January 11');

  // 21 readings in the week around July 5: nineteen at 70, one 90, one 110.
  assert.equal(doy[JUL_5].normalHigh, 72.9, 'the normal still averages the days either side');
});

test('a date with no reading of its own takes its record from the week, never null', () => {
  // No leap year in the archive, so February 29 has neighbours and no data.
  // A null record reads as beaten: `tmax >= null` is true for any forecast.
  const { doy } = reduceClimate(archive({ hi: { '2002-02-28': 85 }, lo: { '2003-03-01': 30 } }));
  assert.deepEqual([doy[FEB_29].recordHigh, doy[FEB_29].recordHighYear], [85, 2002]);
  assert.deepEqual([doy[FEB_29].recordLow, doy[FEB_29].recordLowYear], [30, 2003]);
});
