'use strict';

// The three lib/util.js helpers most of the console prints through: escapeHtml
// (every upstream string that reaches innerHTML), fmt (every number, "--" for
// no data) and makeTimeFmt (which becomes store.fmt, every time on screen).
// weather-reliability runs state.js against a stub of util.js, so without this
// file nothing in the suite executes the real ones.
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const test = require('node:test');
const lib = (name) => import(pathToFileURL(path.join(__dirname, '..', 'public', 'js', 'lib', name)).href);

const MIN = 60000;
const HOUR = 3600000;
const NY = 'America/New_York';

// 2026-01-15 04:30:05 UTC. Still the evening of the 14th in New York and already
// the afternoon of the 15th in Tokyo, so one instant tells the zones apart in
// every field, the date included.
const T = Date.UTC(2026, 0, 15, 4, 30, 5);

// Measured on Node 26: U+0020 before AM/PM. CI runs Node 20 and 22, whose ICU
// was not checked, so any whitespace is accepted there. These tests are about
// the digits, not which space.
const sp = (s) => s.replace(/\s+/g, ' ');

test('escapeHtml escapes the five characters that can open markup or close an attribute', async () => {
  const { escapeHtml } = await lib('util.js');
  assert.equal(escapeHtml('<>&"\''), '&lt;&gt;&amp;&quot;&#39;');
  const out = escapeHtml('<img src=x onerror="a(\'b\')">');
  assert.equal(out, '&lt;img src=x onerror=&quot;a(&#39;b&#39;)&quot;&gt;');
  assert.ok(!/[<>"']/.test(out), 'nothing is left that could end a tag or either style of attribute value');
  assert.equal(escapeHtml('a &amp; b'), 'a &amp;amp; b', 'an ampersand is always escaped, so the text shows as it was sent');
  assert.equal(escapeHtml('72° · NNE'), '72° · NNE', 'ordinary text passes through');
});

test('escapeHtml prints nothing for null or undefined, and keeps zero and false', async () => {
  const { escapeHtml } = await lib('util.js');
  assert.deepEqual([null, undefined, 0, false, 12.5].map((v) => escapeHtml(v)), ['', '', '0', 'false', '12.5']);
});

test('every fmt formatter prints "--" for no data and a figure for zero', async () => {
  const { fmt } = await lib('util.js');
  for (const [name, f] of Object.entries(fmt)) {
    assert.equal(f(null), '--', `${name}(null)`);
    assert.equal(f(undefined), '--', `${name}(undefined)`);
    assert.notEqual(f(0), '--', `${name}(0) is a reading, not a gap`);
  }
});

test('fmt rounds to what the console shows, and converts pressure and distance from the store\'s units', async () => {
  const { fmt } = await lib('util.js');
  assert.deepEqual([71.5, -1.5, -0.4].map((v) => fmt.temp(v)), ['72°', '-1°', '0°'], 'a small negative is "0°", never "-0°"');
  assert.equal(fmt.tempP(71.26), '71.3°');
  assert.equal(fmt.pct(49.5), '50%');
  assert.equal(fmt.wind(12.6), '13');
  assert.equal(fmt.int(2.5), '3');
  assert.equal(fmt.pressure(1013.25), '29.92', 'hPa in, inHg out: one standard atmosphere');
  assert.deepEqual([1609.344, 8046.72].map((v) => fmt.miles(v)), ['1.0', '5.0'], 'metres in, miles out');
  assert.deepEqual([16093.44, 24140].map((v) => fmt.miles(v)), ['10+', '10+'], 'ten miles and beyond gets no figure');
});

test('fmt.inches keeps a trace apart from none', async () => {
  const { fmt } = await lib('util.js');
  assert.deepEqual([0, 0.004, 0.01, 1.234].map((v) => fmt.inches(v)), ['0.00', '<0.01', '0.01', '1.23']);
});

test('fmt.signed always carries a sign, and the minus is U+2212', async () => {
  const { fmt } = await lib('util.js');
  assert.deepEqual([fmt.signed(1.26), fmt.signed(0), fmt.signed(2, 0)], ['+1.3', '+0.0', '+2']);
  assert.deepEqual([fmt.signed(-1.26), fmt.signed(-2, 0)], ['−1.3', '−2'], 'a true minus, not a hyphen');
});

test('makeTimeFmt prints the location\'s zone, in every field', async () => {
  const { makeTimeFmt } = await lib('util.js');
  const read = (tz) => {
    const f = makeTimeFmt(tz);
    return [f.hm(T), f.hms(T), sp(f.hm12(T)), sp(f.hour(T)), f.weekday(T), f.monthDay(T), f.full(T), f.isoDate(T), f.hourOfDay(T)];
  };
  assert.deepEqual(read(NY), ['23:30', '23:30:05', '11:30 PM', '11 PM', 'Wed', 'Jan 14', 'Wednesday, January 14', '2026-01-14', 23.5]);
  assert.deepEqual(read('Asia/Tokyo'), ['13:30', '13:30:05', '1:30 PM', '1 PM', 'Thu', 'Jan 15', 'Thursday, January 15', '2026-01-15', 13.5]);
});

test('hourOfDay is a fraction of the local day, in a half-hour zone and at midnight', async () => {
  const { makeTimeFmt } = await lib('util.js');
  assert.equal(makeTimeFmt('Asia/Kolkata').hourOfDay(Date.UTC(2026, 0, 15, 4, 15)), 9.75, '04:15 UTC is 09:45 at +05:30');
  const ny = makeTimeFmt(NY), midnight = Date.UTC(2026, 0, 15, 5, 0);
  assert.equal(ny.hourOfDay(midnight), 0, 'midnight is 0, never 24');
  assert.deepEqual([ny.isoDate(midnight - MIN), ny.isoDate(midnight)], ['2026-01-14', '2026-01-15'], 'and the date turns with it');
});

test('hourOfDay reads an hour of 24 as 0', async () => {
  const { makeTimeFmt } = await lib('util.js');
  // hourOfDay takes the hour `% 24`. Measured on Node 26: local midnight comes
  // back as hour 0, so the test above passes with or without that guard. This
  // stand-in hands it the 24 the guard is written for.
  const proto = Intl.DateTimeFormat.prototype, real = proto.formatToParts;
  proto.formatToParts = () => [{ type: 'hour', value: '24' }, { type: 'literal', value: ':' }, { type: 'minute', value: '30' }];
  try {
    assert.equal(makeTimeFmt(NY).hourOfDay(T), 0.5);
  } finally {
    proto.formatToParts = real;
  }
});

test('makeTimeFmt follows the zone across both daylight-saving changes', async () => {
  const { makeTimeFmt } = await lib('util.js');
  const f = makeTimeFmt(NY);
  const spring = Date.UTC(2026, 2, 8, 7, 0);
  assert.deepEqual([f.hm(spring - MIN), f.hm(spring), f.hourOfDay(spring)], ['01:59', '03:00', 3], '02:00 does not exist on 8 March');
  const fall = Date.UTC(2026, 10, 1, 6, 30);
  assert.deepEqual([f.hm(fall - HOUR), f.hm(fall)], ['01:30', '01:30'], '01:30 happens twice on 1 November');
});

test('an unreadable time costs one cell: "--" from every formatter, NaN from hourOfDay, and no throw', async () => {
  const { makeTimeFmt } = await lib('util.js');
  const f = makeTimeFmt(NY);
  const bad = [null, undefined, NaN, '', 'not a date', new Date(NaN)];
  for (const [name, fn] of Object.entries(f)) {
    if (name === 'hourOfDay') continue;
    assert.deepEqual(bad.map((v) => fn(v)), bad.map(() => '--'), name);
  }
  assert.ok(bad.every((v) => Number.isNaN(f.hourOfDay(v))), 'hourOfDay');
});

test('makeTimeFmt reads epoch ms, a Date and an ISO string as one instant, and epoch 0 is a time', async () => {
  const { makeTimeFmt } = await lib('util.js');
  const f = makeTimeFmt(NY);
  assert.deepEqual([T, new Date(T), new Date(T).toISOString()].map((v) => f.hms(v)), ['23:30:05', '23:30:05', '23:30:05']);
  const kolkata = makeTimeFmt('Asia/Kolkata');
  assert.deepEqual([kolkata.isoDate(0), kolkata.hm(0)], ['1970-01-01', '05:30'], 'zero is a timestamp, not a missing one');
});
