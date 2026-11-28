'use strict';

// The pure functions of server.mjs: the Host check, the HUD summary and the
// climate reduction. server.mjs starts listening when it is imported, so they
// are cut out of its source by text and run on their own, the way
// weather-reliability cuts onKey out of main.js.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const net = require('node:net');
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

/* ------------------------------------------------------------- Host check */

const hostAllowed = vm.runInNewContext(cut('function hostAllowed(header, names) {') + '\nhostAllowed', { net });
// Made-up names: what the server would hold for a machine called skybox.
const NAMES = new Set(['localhost', 'skybox', 'skybox.local', 'skybox.tailnet.example']);

test('the Host check answers localhost, any IP address and the machine\'s own names', () => {
  for (const host of [undefined, '', 'localhost', 'localhost:7777', 'LOCALHOST:7777', 'localhost.:7777',
    '127.0.0.1', '127.0.0.1:7777', '192.0.2.10:7777', '198.51.100.7:7777', '[::1]', '[::1]:7777', '[2001:db8::9]:7777',
    'skybox', 'skybox:7777', 'skybox.local:7777', 'Skybox.Tailnet.EXAMPLE:7777', 'skybox.tailnet.example.:7777']) {
    assert.equal(hostAllowed(host, NAMES), true, `should answer Host: ${host}`);
  }
});

test('the Host check refuses every other name, which is what a rebinding page arrives with', () => {
  for (const host of ['evil.example', 'evil.example:7777', 'localhost.evil.example', '127.0.0.1.evil.example:7777',
    'skybox.evil.example', 'notskybox', '127.1', '2130706433', '0x7f000001', 'a b', 'localhost:7777/x', 'user@localhost',
    'localhost:', 'localhost:999999', '[::1', '[evil.example]', '[::1]x', 'localhost,evil.example']) {
    assert.equal(hostAllowed(host, NAMES), false, `should refuse Host: ${host}`);
  }
});

/* ------------------------------------------------------------ HUD summary */

const SEVERITY_RANK = source.match(/^const SEVERITY_RANK = .*;$/m);
assert.ok(SEVERITY_RANK, 'extract SEVERITY_RANK from server.mjs');
const hudSummary = vm.runInNewContext(
  SEVERITY_RANK[0] + '\n' + cut('function hudSummary(bundle) {') + '\nhudSummary', { Date, MIN: 60_000, HOUR: 3_600_000 });

const down = { ok: false, error: 'timeout' };
const hudBundle = (parts) => ({ fetched: 1, forecast: down, air: down, alerts: down, ...parts });
const warning = { properties: { event: 'Flood Warning', severity: 'Severe' } };

test('/api/hud says which sources answered, so "could not check" is not "nothing"', () => {
  const none = hudSummary(hudBundle({ alerts: { ok: true, data: { features: [] } } }));
  const failed = hudSummary(hudBundle({}));
  const some = hudSummary(hudBundle({ alerts: { ok: true, data: { features: [warning] } }, air: { ok: true, data: { current: { us_aqi: 42 } } } }));

  // No alert and no answer both leave `alert` null; `ok.alerts` is what tells them apart.
  assert.equal(none.alert, null); assert.equal(none.ok.alerts, true);
  assert.equal(failed.alert, null); assert.equal(failed.ok.alerts, false);
  assert.equal(some.alert.event, 'Flood Warning'); assert.equal(some.ok.alerts, true);
  assert.equal(JSON.stringify(some.ok), JSON.stringify({ alerts: true, forecast: false, air: true }));
  assert.equal(some.aqi, 42);

  // Added beside the fields the scripts and the desktop HUD already parse, not in place of them.
  assert.deepEqual(Object.keys(failed).filter((k) => k !== 'ok'),
    ['fetched', 'alert', 'rain', 'isDay', 'sunrise', 'sunset', 'nextSunrise', 'aqi']);
});

/* ------------------------------------------------- HUD rain, around a gap */

// A clock for the sliced function: `Date.now()` is fixed, everything else is the real Date.
const NOON = Date.parse('2026-10-09T12:02:00Z');
class FixedDate extends Date { static now() { return NOON; } }
const hudAtNoon = vm.runInNewContext(
  SEVERITY_RANK[0] + '\n' + cut('function hudSummary(bundle) {') + '\nhudSummary', { Date: FixedDate, MIN: 60_000, HOUR: 3_600_000 });
/** The HUD's rain for a series starting at 11:30 UTC, `step` minutes apart. */
function hudRain(block, step, precipitation) {
  const time = precipitation.map((_, i) => new Date(Date.parse('2026-10-09T11:30:00Z') + i * step * 60_000).toISOString().slice(0, 16));
  const data = { utc_offset_seconds: 0, [block]: { time, precipitation } };
  const { rain } = hudAtNoon(hudBundle({ forecast: { ok: true, data } }));
  return rain && { raining: rain.raining, minutes: rain.minutes, heavy: rain.heavy };
}

test('/api/hud: a dry 15-minute slot between two wet ones is rain, not "rain starting soon"', () => {
  // Slots at 11:30 11:45 12:00 12:15 12:30; it is 12:02, so 12:00 is the nearest.
  // Open-Meteo's US 15-minute series has been seen with the slot on the hour
  // at 0 in steady rain; read alone it said "dry now, rain in 13 minutes".
  assert.deepEqual(hudRain('minutely_15', 15, [0.03, 0.03, 0, 0.09, 0.03]), { raining: true, minutes: 0, heavy: true });
  assert.deepEqual(hudRain('minutely_15', 15, [0.03, 0.03, 0, 0.03, 0.03]), { raining: true, minutes: 0, heavy: false });
  // An onset and an ending both have a dry neighbour, so they stay what they are.
  assert.deepEqual(hudRain('minutely_15', 15, [0, 0, 0, 0.03, 0.03]), { raining: false, minutes: 13, heavy: false });
  assert.equal(hudRain('minutely_15', 15, [0.03, 0.03, 0, 0, 0]), null);
});

test('/api/hud: in the hourly fallback a dry hour between two wet ones is a dry hour', () => {
  // Hours at 11:30 12:30 13:30... are not what the API sends; use whole hours from 11:00.
  const time = ['2026-10-09T11:00', '2026-10-09T12:00', '2026-10-09T13:00'];
  const data = { utc_offset_seconds: 0, hourly: { time, precipitation: [0.03, 0, 0.03] } };
  const { rain } = hudAtNoon(hudBundle({ forecast: { ok: true, data } }));
  assert.deepEqual({ ...rain }, { raining: false, minutes: 58, heavy: false });
});
