'use strict';

// atcf.mjs, the parser behind /api/storms. The rows are real ones, from NHC's
// best track and forecast files for AL102026, fetched on 28 November 2026,
// cut to the columns the parser reads. Expected values were read off the rows.
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const test = require('node:test');

const atcf = import(pathToFileURL(path.join(__dirname, '..', 'atcf.mjs')).href);
const utc = (y, m, d, h) => Date.UTC(y, m - 1, d, h);

// Best track: two rows from before the storm had a name, then two fixes of two rows each.
const BTK = `
AL, 10, 2026101818,   , BEST,   0, 310N,  714W,  40, 1010, EX,  34, NEQ,  300,    0,  120,  200, 1013,  200, 150,   0,   0,   L,   0,    ,   0,   0, GENESIS026,  ,  0,    ,    0,    0,    0,    0, genesis-num, 026,
AL, 10, 2026101918,   , BEST,   0, 338N,  706W,  45, 1002, EX,  34, NEQ,  400,    0,  200,  300, 1013,  210, 120,   0,   0,   L,   0,    ,   0,   0,     INVEST, M,  0,    ,    0,    0,    0,    0, genesis-num, 026,
AL, 10, 2026102212,   , BEST,   0, 389N,  680W,  55,  988, SS,  34, NEQ,  360,  110,  170,  240, 1012,  270,  60,  65,   0,   L,   0,    ,   0,   0,  JOSEPHINE, M, 12, NEQ,  300,  240,  540,  240, genesis-num, 026,
AL, 10, 2026102212,   , BEST,   0, 389N,  680W,  55,  988, SS,  50, NEQ,    0,    0,    0,  110, 1012,  270,  60,  65,   0,   L,   0,    ,   0,   0,  JOSEPHINE, M, 12, NEQ,  300,  240,  540,  240, genesis-num, 026,
AL, 10, 2026102218,   , BEST,   0, 395N,  668W,  55,  988, SS,  34, NEQ,  360,  110,  170,  240, 1012,  270,  60,  65,   0,   L,   0,    ,   0,   0,  JOSEPHINE, M, 12, NEQ,  270,  240,  500,  240, genesis-num, 026,
AL, 10, 2026102218,   , BEST,   0, 395N,  668W,  55,  988, SS,  50, NEQ,    0,    0,  100,  110, 1012,  270,  60,  65,   0,   L,   0,    ,   0,   0,  JOSEPHINE, M, 12, NEQ,  270,  240,  500,  240, genesis-num, 026,
`;

// Forecasts: the official one (OFCL) at 12Z and 18Z, the GFS (AVNO) at 06Z and 12Z.
const ADECK = `
AL, 10, 2026102212, 03, OFCL,   0, 389N,  680W,  55,    0, SS,  34, NEQ,  360,  110,  170,  240,    0,    0,   0,  65,   0
AL, 10, 2026102212, 03, OFCL,   0, 389N,  680W,  55,    0, SS,  50, NEQ,    0,    0,    0,  110,    0,    0,   0,  65,   0
AL, 10, 2026102212, 03, OFCL,   3, 392N,  673W,  55,    0, SS,  34, NEQ,  360,  110,  170,  240,    0,    0,   0,  65,   0
AL, 10, 2026102212, 03, OFCL,  12, 405N,  646W,  65,    0, EX,  34, NEQ,  360,  130,  180,  240,    0,    0,   0,  80,   0
AL, 10, 2026102218, 03, OFCL,   0, 395N,  668W,  55,    0, SS,  34, NEQ,  360,  110,  170,  240,    0,    0,   0,  65,   0,    ,   0, JLB,  55,  11
AL, 10, 2026102218, 03, OFCL,   0, 395N,  668W,  55,    0, SS,  50, NEQ,    0,    0,  100,  110,    0,    0,   0,  65,   0,    ,   0, JLB,  55,  11
AL, 10, 2026102218, 03, OFCL,   3, 400N,  658W,  55,  988, LO,  34, NEQ,  360,  110,  170,  240,    0,    0,   0,  65,   0,    ,   0, JLB,  55,  15
AL, 10, 2026102218, 03, OFCL,   3, 400N,  658W,  55,  988, LO,  50, NEQ,    0,    0,  100,  110,    0,    0,   0,  65,   0,    ,   0, JLB,  55,  15
AL, 10, 2026102218, 03, OFCL,  12, 413N,  627W,  65,    0, EX,  34, NEQ,  360,  130,  180,  240,    0,    0,   0,  80,   0,    ,   0, JLB,  60,  18
AL, 10, 2026102218, 03, OFCL,  12, 413N,  627W,  65,    0, EX,  50, NEQ,    0,   60,   90,  110,    0,    0,   0,  80,   0,    ,   0, JLB,  60,  18
AL, 10, 2026102218, 03, OFCL,  12, 413N,  627W,  65,    0, EX,  64, NEQ,    0,    0,   60,   60,    0,    0,   0,  80,   0,    ,   0, JLB,  60,  18
AL, 10, 2026102206, 03, AVNO,   0, 381N,  693W,  52,  987, XX,  34, NEQ,  131,  106,  132,  175, 1011,  242,  37,   0,   0
AL, 10, 2026102206, 03, AVNO,  12, 396N,  665W,  53,  985, XX,  34, NEQ,  129,  116,  169,  164, 1009,  315,  34,   0,   0
AL, 10, 2026102212, 03, AVNO,   0, 388N,  682W,  49,  985, XX,  34, NEQ,  161,  111,  135,  169, 1009,  225,  41,   0,   0
AL, 10, 2026102212, 03, AVNO,   6, 396N,  668W,  50,  984, XX,  34, NEQ,  126,  115,  168,  169, 1012,  545,  33,   0,   0
AL, 10, 2026102212, 03, AVNO,   6, 396N,  668W,  50,  984, XX,  50, NEQ,    0,    0,   33,    0, 1012,  545,  33,   0,   0
AL, 10, 2026102212, 03, AVNO,  12, 401N,  650W,  59,  986, XX,  34, NEQ,  194,  136,  171,  187, 1010,  458,  36,   0,   0
`;

test('a best track folds the radii rows of one time into one fix, and takes the last real name', async () => {
  const { parseBtk } = await atcf;
  const { name, fixes } = parseBtk(BTK);
  assert.equal(name, 'JOSEPHINE');
  assert.deepEqual(fixes.map((f) => f.t), [utc(2026, 10, 18, 18), utc(2026, 10, 19, 18), utc(2026, 10, 22, 12), utc(2026, 10, 22, 18)]);
  assert.deepEqual(fixes[3], {
    t: utc(2026, 10, 22, 18), lat: 39.5, lon: -66.8, wind: 55, pres: 988, status: 'SS',
    r: { 34: [360, 110, 170, 240], 50: [0, 0, 100, 110] },
  });
  assert.deepEqual(fixes[2].r, { 34: [360, 110, 170, 240], 50: [0, 0, 0, 110] });
  assert.deepEqual(fixes[0], { t: utc(2026, 10, 18, 18), lat: 31, lon: -71.4, wind: 40, pres: 1010, status: 'EX', r: { 34: [300, 0, 120, 200] } });

  // GENESIS026 and INVEST are placeholders, not names.
  assert.equal(parseBtk(BTK.trim().split('\n').slice(0, 2).join('\n')).name, '');
  // A file given out of order still comes back oldest first.
  assert.deepEqual(parseBtk(BTK.trim().split('\n').reverse().join('\n')).fixes.map((f) => f.t), fixes.map((f) => f.t));
});

test('a forecast file gives each technique its own newest cycle', async () => {
  const { parseADeck } = await atcf;
  const found = parseADeck(ADECK, ['OFCL', 'AVNO', 'EMXI']);
  assert.deepEqual(Object.keys(found).sort(), ['AVNO', 'OFCL'], 'EMXI has no row, so it is absent rather than empty');

  // The official forecast is a cycle ahead of the model, and each keeps its own.
  assert.equal(found.OFCL.cycle, utc(2026, 10, 22, 18));
  assert.equal(found.AVNO.cycle, utc(2026, 10, 22, 12));
  assert.deepEqual(found.OFCL.points.map((p) => p.tau), [0, 3, 12]);
  assert.deepEqual(found.AVNO.points.map((p) => p.tau), [0, 6, 12]);

  // A pressure of 0 is "not given"; the hour-ahead becomes a time; three radii rows make one point.
  assert.deepEqual(found.OFCL.points[0], {
    tau: 0, t: utc(2026, 10, 22, 18), lat: 39.5, lon: -66.8, wind: 55, pres: null, status: 'SS',
    r: { 34: [360, 110, 170, 240], 50: [0, 0, 100, 110] },
  });
  assert.equal(found.OFCL.points[1].pres, 988); assert.equal(found.OFCL.points[1].status, 'LO');
  assert.deepEqual(found.OFCL.points[2], {
    tau: 12, t: utc(2026, 10, 23, 6), lat: 41.3, lon: -62.7, wind: 65, pres: null, status: 'EX',
    r: { 34: [360, 130, 180, 240], 50: [0, 60, 90, 110], 64: [0, 0, 60, 60] },
  });
  assert.deepEqual(found.AVNO.points[0], { tau: 0, t: utc(2026, 10, 22, 12), lat: 38.8, lon: -68.2, wind: 49, pres: 985, status: 'XX', r: { 34: [161, 111, 135, 169] } });

  assert.deepEqual(Object.keys(parseADeck(ADECK)), ['OFCL'], 'only the official forecast unless more are asked for');
});

test('rows the parser cannot use are dropped, not guessed at (these rows are made up)', async () => {
  const { parseBtk, parseADeck } = await atcf;
  const good = 'AL, 10, 2026102218, 03, OFCL,  12, 413N,  627W,  65,    0, EX,  34, NEQ,  360,  130,  180,  240';
  const bad = [
    'AL, 10, 2026102218, 03, OFCL,  24, 429N',                                                   // too short to be a row
    'AL, 10, 2026102218, 03, OFCL,  24, 999X,  627W,  65,    0, EX,  34, NEQ,  360,  130,  180,  240',   // not a latitude
    'AL, 10, 2026102218, 03, OFCL,  24, 950N,  627W,  65,    0, EX,  34, NEQ,  360,  130,  180,  240',   // 95 degrees north
    'AL, 10, 20261022,   03, OFCL,  24, 429N,  586W,  60,    0, EX,  34, NEQ,  390,  160,  190,  240',   // not a time
    'AL, 10, 2026102218, 03, OFCL, 241, 429N,  586W,  60,    0, EX,  34, NEQ,  390,  160,  190,  240',   // past ten days
    'AL, 10, 2026102218, 03, OFCL,  -6, 429N,  586W,  60,    0, EX,  34, NEQ,  390,  160,  190,  240',   // before the cycle
  ];
  assert.deepEqual(parseADeck([good, ...bad].join('\n')).OFCL.points.map((p) => p.tau), [12]);
  // A threshold that is not 34, 50 or 64, or a radius that is missing, adds no radii.
  const odd = parseADeck([good.replace(',  34, NEQ', ',  40, NEQ'), good.replace('OFCL,  12', 'OFCL,  24').replace('  360,  130', '     ,  130')].join('\n')).OFCL.points;
  assert.deepEqual(odd.map((p) => p.r), [undefined, undefined]);
  // A best track counts only BEST rows at hour zero.
  const notBest = 'AL, 10, 2026102218,   , CARQ,   0, 395N,  668W,  55,  988, SS,  34, NEQ,  360,  110,  170,  240';
  const ahead = 'AL, 10, 2026102218,   , BEST,  12, 395N,  668W,  55,  988, SS,  34, NEQ,  360,  110,  170,  240';
  assert.deepEqual(parseBtk([notBest, ahead].join('\n')), { name: '', fixes: [] });
  assert.deepEqual(parseBtk(''), { name: '', fixes: [] });
});

test('coordinates, times, storm ids and thinning', async () => {
  const { atcfCoord, atcfTime, STORM_ID, stormNumber, thinPoints, parseADeck } = await atcf;
  assert.equal(atcfCoord('195N'), 19.5); assert.equal(atcfCoord(' 1079W'), -107.9);
  assert.equal(atcfCoord('12S'), -1.2); assert.equal(atcfCoord('1800E'), 180);
  assert.ok(Number.isNaN(atcfCoord('19.5N'))); assert.ok(Number.isNaN(atcfCoord('')));
  assert.equal(atcfTime('2026102218'), utc(2026, 10, 22, 18)); assert.ok(Number.isNaN(atcfTime('20261022')));

  assert.ok(STORM_ID.test('al102026')); assert.ok(STORM_ID.test('cp012026'));
  for (const id of ['AL102026', 'wp102026', 'al1026', 'al102026.dat', '../al102026']) assert.equal(STORM_ID.test(id), false, id);
  assert.equal(stormNumber('al102026'), 10); assert.equal(stormNumber('ep902026'), 90); assert.equal(stormNumber('bogus'), null);

  // Every 12 hours out to 120: the 3-hour point goes, and the survivors are copies.
  const points = parseADeck(ADECK).OFCL.points;
  const thin = thinPoints(points);
  assert.deepEqual(thin.map((p) => p.tau), [0, 12]);
  assert.notEqual(thin[0], points[0]); assert.deepEqual(thin[0], points[0]);
  assert.deepEqual(thinPoints([{ tau: 132 }, { tau: 120 }, { tau: 0 }, null, { tau: 6.5 }]).map((p) => p.tau), [0, 120]);
  assert.deepEqual(thinPoints(null), []);
});
