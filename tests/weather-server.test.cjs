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

/* ------------------------------------------------------ routes, cut whole */

/** One route method of the `routes` object, from its first line to its closing brace. */
function cutRoute(name) {
  const head = `  async '${name}'(q) {`;
  const start = source.indexOf(head);
  const end = source.indexOf('\n  },\n', start);
  assert.ok(start >= 0 && end > start, `extract the ${name} route from server.mjs`);
  return `({\n${source.slice(start, end + 4)}\n})['${name}']`;
}
const VALIDATION = cut('class HttpError extends Error {') + cut('function point(q) {');
const query = (s) => new URLSearchParams(s);

test('/api/hud: no coordinates means home, and anything else must be a real point', async () => {
  const asked = [];
  const hud = vm.runInNewContext(VALIDATION + cutRoute('/api/hud'), {
    HOME: { latitude: 10, longitude: 20 }, Number,
    bundleFor: async (lat, lon) => { asked.push([lat, lon]); return { lat, lon }; },
    hudSummary: (bundle) => bundle,
  });
  await hud(query(''));
  await hud(query('lat=-33.5&lon=151.25'));
  assert.deepEqual(asked, [[10, 20], [-33.5, 151.25]]);

  // A blank value used to be read as 0, and 500 passed for a latitude: both
  // went to the four upstreams as a place nobody named.
  for (const bad of ['lat=&lon=', 'lat=500&lon=1', 'lat=1&lon=181', 'lat=abc&lon=1', 'lat=5', 'lon=5']) {
    await assert.rejects(hud(query(bad)), (err) => err.status === 400, `${bad} should be a 400`);
  }
  assert.equal(asked.length, 2, 'a refused request never reaches the upstreams');
});

/* ---------------------------------------------------- the station walk */

// Made-up stations, nearest first, around a made-up point.
const STATIONS = { features: ['KAAA', 'KBBB', 'KCCC', 'KDDD', 'KEEE'].map((id, i) => ({
  properties: { stationIdentifier: id, name: `Station ${id}` }, geometry: { coordinates: [-100 + 0.1 * (i + 1), 40] },
})) };
const WALK_MS = Number((source.match(/^const STATION_WALK_MS = (\d+);$/m) || [])[1] || 8000);

/** The real route with a clock the stubbed upstream advances. `answer(key, timeout)` returns a body, or throws to hang. */
function observations(answer) {
  const clock = { now: 1_000_000, timeouts: [] };
  const route = vm.runInNewContext(
    VALIDATION + cut('async function soft(label, fn) {') + cut('function haversineMi(lat1, lon1, lat2, lon2) {')
    + source.match(/^const cToF = .*;$/m)[0] + '\n' + cutRoute('/api/observations'), {
      Date: { now: () => clock.now }, Math, Number, console: { warn() {} },
      MIN: 60_000, DAY: 86_400_000, STATION_WALK_MS: WALK_MS, UPSTREAM_TIMEOUT_MS: 8000,
      memGet: () => null, memSet() {},
      cachedJSON: async (key, ttl, url, opts = {}) => {
        if (key.startsWith('stn_')) return STATIONS;
        clock.timeouts.push(opts.timeout);
        return answer(key, opts.timeout ?? 8000, clock);
      },
    });
  return { clock, run: () => route(query('lat=40&lon=-100')) };
}
const reading = (tempC) => ({ properties: { timestamp: '2026-10-09T12:00:00+00:00', temperature: { value: tempC } } });
const silent = (key) => (key.startsWith('obsl_') ? { properties: { temperature: { value: null } } } : { features: [] });

test('/api/observations: a hung weather.gov costs one deadline, and is a failure, not "no station"', async () => {
  // Each request waits out whatever timeout it was given, then fails.
  const hung = observations((key, timeout, clock) => { clock.now += timeout; throw new Error('The operation was aborted due to timeout'); });
  await assert.rejects(hung.run(), /did not answer/, 'out of time is "could not check"');
  assert.ok(hung.clock.now - 1_000_000 <= WALK_MS, `the walk took ${hung.clock.now - 1_000_000} ms of a ${WALK_MS} ms budget (five stations at 8 s each took 40 s)`);
  assert.ok(hung.clock.timeouts.length >= 1 && hung.clock.timeouts.every((t) => t > 0), `every request gets a real time limit: ${hung.clock.timeouts}`);
});

test('/api/observations: the walk still reaches the first station that reports, and "none reporting" is still an answer', async () => {
  const third = observations((key, timeout, clock) => { clock.now += 300; return key === 'obsl_KCCC' ? reading(20) : silent(key); });
  const out = await third.run();
  assert.equal(out.station, 'KCCC'); assert.equal(out.tempF, 68); assert.equal(out.name, 'Station KCCC');

  const quiet = observations((key, timeout, clock) => { clock.now += 300; return silent(key); });
  assert.deepEqual({ ...(await quiet.run()) }, { station: null, reason: 'no nearby station is reporting a temperature' });

  // As it stands: a station that fails at once (a 404, a 503) is skipped, so five of
  // them also read "none". Only running out of time is reported as a failure.
  const refused = observations((key, timeout, clock) => { clock.now += 50; throw new Error('503 Service Unavailable'); });
  assert.deepEqual({ ...(await refused.run()) }, { station: null, reason: 'no nearby station is reporting a temperature' });
});

/* --------------------------------------- cache keys built from the caller */

test('/api/aircraft: the radius is a whole number, so a fraction cannot mint a new cache key', async () => {
  const mem = new Map(), asked = [];
  const aircraft = vm.runInNewContext(VALIDATION + cut('async function soft(label, fn) {') + cutRoute('/api/aircraft'), {
    Date, console: { warn() {} }, FEED_TIMEOUT_MS: 4000,
    memGet: (key) => mem.get(key) ?? null, memSet: (key, data) => { mem.set(key, data); },
    cachedJSON: async (key, ttl, url) => { asked.push(url); return { ac: [] }; },
  });
  const radius = async (dist) => (await aircraft(query(`lat=40&lon=-100${dist == null ? '' : `&dist=${dist}`}`))).radiusNm;

  // 39.8 and 40.2 once made two keys and two pairs of requests to the volunteer feeds.
  assert.equal(await radius('40.2'), 40); assert.equal(await radius('39.8'), 40); assert.equal(await radius('40'), 40);
  assert.equal(asked.length, 2, `one pair of feed requests for one radius, got ${asked.length}`);
  assert.ok(asked.every((url) => url.endsWith('/dist/40')), asked.join(' '));

  // Only the fraction changes: the limits and the default are what they were.
  assert.equal(await radius('0.4'), 5); assert.equal(await radius('4.6'), 5); assert.equal(await radius('59.6'), 60);
  assert.equal(await radius('1000'), 120); assert.equal(await radius('abc'), 40); assert.equal(await radius(null), 40);
});

test('/api/geocode: a query longer than any place name is answered "none" here, and never sent on', async () => {
  const asked = [];
  const max = Number((source.match(/^const GEOCODE_MAX = (\d+);$/m) || [])[1] || 100);
  const geocode = vm.runInNewContext(cutRoute('/api/geocode'), {
    DAY: 86_400_000, GEOCODE_MAX: max,
    om: (host, params) => `${host}?name=${params.name}`,
    cachedJSON: async (key, ttl, url) => { asked.push({ key, url }); return { results: [{ name: 'somewhere' }] }; },
  });
  const count = async (text) => (await geocode(query(`q=${encodeURIComponent(text)}`))).results.length;

  assert.equal(await count('a'), 0); assert.equal(await count('  Paris '), 1); assert.equal(await count('x'.repeat(max)), 1);
  assert.deepEqual(asked.map((a) => a.key), ['gc_paris', `gc_${'x'.repeat(max)}`]);
  // One past the cap: no key is minted from it and nothing reaches the geocoder.
  assert.equal(await count('x'.repeat(max + 1)), 0); assert.equal(await count('x'.repeat(5000)), 0);
  assert.equal(asked.length, 2);
});
