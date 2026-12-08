#!/usr/bin/env node
/**
 * ATMOS//NET — local weather console server.
 *
 * Serves the static portal and acts as a caching proxy for every upstream
 * feed. Proxying buys us three things the browser can't do alone: no CORS
 * problems, a shared cache so a page reload doesn't re-hammer the APIs, and
 * one place to degrade gracefully when a single upstream is down.
 */
import http from 'node:http';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { parseBtk, parseADeck, thinPoints, STORM_ID, stormNumber } from './atcf.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, 'public');
const CACHE_DIR = path.join(__dirname, '.cache');
const PORT = Number(process.env.ATMOS_PORT || process.env.PORT || 7777);
/*
 * Dual-stack by default. MagicDNS publishes both an A and an AAAA record for
 * a tailnet node, and clients that prefer IPv6 (iOS in particular) will try
 * the AAAA first — binding 0.0.0.0 makes the portal silently unreachable from
 * exactly the devices most likely to open it remotely. '::' listens on both
 * families on Linux. Set ATMOS_HOST=127.0.0.1 to make it local-only.
 */
const HOST = process.env.ATMOS_HOST || '::';
const UA = 'ATMOS-NET/1.0 (+https://github.com/ShaKy8/atmos-net)';

/*
 * Where the console starts. Defaults to New York City; override with
 * ATMOS_HOME_NAME, ATMOS_HOME_ADMIN1, ATMOS_HOME_COUNTRY, ATMOS_HOME_LAT,
 * ATMOS_HOME_LON and ATMOS_HOME_TZ (an IANA zone). Search still reaches
 * anywhere on Earth; this is only the starting point.
 */
const envNum = (k, lo, hi) => {
  const v = Number(process.env[k]);
  return process.env[k] && Number.isFinite(v) && v >= lo && v <= hi ? v : null;
};
const customHome = !!(process.env.ATMOS_HOME_NAME || process.env.ATMOS_HOME_LAT || process.env.ATMOS_HOME_LON);
const HOME = customHome ? {
  name: process.env.ATMOS_HOME_NAME || 'Home',
  admin1: process.env.ATMOS_HOME_ADMIN1 || '',
  country_code: process.env.ATMOS_HOME_COUNTRY || '',
  latitude: envNum('ATMOS_HOME_LAT', -90, 90) ?? 40.7128,
  longitude: envNum('ATMOS_HOME_LON', -180, 180) ?? -74.006,
  // Left to Open-Meteo's timezone=auto when not given.
  ...(process.env.ATMOS_HOME_TZ ? { timezone: process.env.ATMOS_HOME_TZ } : {}),
} : {
  name: 'New York',
  admin1: 'New York',
  country_code: 'US',
  latitude: 40.7128,
  longitude: -74.006,
  timezone: 'America/New_York',
};

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;

/* ------------------------------------------------------------------ cache */

const mem = new Map();

function memGet(key) {
  const hit = mem.get(key);
  if (!hit) return null;
  if (Date.now() > hit.exp) { mem.delete(key); return null; }
  return hit.data;
}
/*
 * A hard cap, not just an expiry sweep. The old sweep only removed expired
 * entries, so a run of requests for distinct coordinates grew the map until
 * a small (512 MB) instance ran out of memory and the visitors it was serving
 * got errors: a few hundred requests per instance. A Map iterates in insertion
 * order and memSet re-inserts, so the cap evicts the least recently written.
 */
const MEM_MAX = 200;
function memSet(key, data, ttl) {
  mem.delete(key);
  mem.set(key, { data, exp: Date.now() + ttl });
  while (mem.size > MEM_MAX) mem.delete(mem.keys().next().value);
}

const diskPath = (key) => path.join(CACHE_DIR, key.replace(/[^a-z0-9._-]/gi, '_') + '.json');

async function diskGet(key, ttl) {
  try {
    const p = diskPath(key);
    const st = await fs.stat(p);
    if (Date.now() - st.mtimeMs > ttl) return null;
    return JSON.parse(await fs.readFile(p, 'utf8'));
  } catch { return null; }
}
async function diskSet(key, data) {
  try {
    await fs.mkdir(CACHE_DIR, { recursive: true });
    await fs.writeFile(diskPath(key), JSON.stringify(data));
  } catch { /* cache writes are best-effort */ }
}

/** How long a live-aircraft feed gets before the next one is tried. */
const FEED_TIMEOUT_MS = 4000;

/**
 * What any other upstream gets. Without a limit one hung host held a
 * hosted instance for the whole 25 s (a timeout, route
 * unknown because nothing logged it). The 31-year archive is a ~400 KB
 * body and gets longer; a request past SLOW_MS is logged by route.
 */
const UPSTREAM_TIMEOUT_MS = 8000;
const ARCHIVE_TIMEOUT_MS = 20000;
const SLOW_MS = 5000;
const AIR_TIMEOUT_MS = 4000;
/**
 * What /api/observations gets to walk outward through the nearest stations,
 * in all. Each request used to carry its own 8 s, so a weather.gov that
 * accepted connections and never answered cost five stations at 8 s each:
 * 40 s for one panel. No walk in 14 days of the service log passed SLOW_MS,
 * so one ordinary deadline is room enough.
 */
const STATION_WALK_MS = 8000;
/**
 * The longest /api/geocode query that is sent on. The memory cache keys on
 * the query text, so nothing bounded how long a key a caller could mint; the
 * longest place names run to about 85 letters. It bounds the size of a key,
 * not how many there are: 200 different lookups still turn the cache over.
 */
const GEOCODE_MAX = 100;
const AIR_FAILURE_MS = 60_000;

/**
 * Parse an upstream JSON body, and when it is not JSON say what it was. A
 * 200 whose body begins "Unexpected" once became "/api/here -> 502:
 * Unexpected token 'U'" with nothing to say who sent it or what it said.
 */
class NotJSON extends Error {}
async function jsonBody(res, url) {
  const body = await res.text();
  try { return JSON.parse(body); }
  catch { throw new NotJSON(`not JSON (${res.status}) :: ${url.slice(0, 120)} :: ${JSON.stringify(body.slice(0, 100))}`); }
}

/**
 * Fetch JSON with layered caching. `disk: true` survives restarts, which is
 * what we want for the 31-year climate archive (expensive, changes yearly).
 */
async function cachedJSON(key, ttl, url, { disk = false, text = false, mem: keep = true, timeout = UPSTREAM_TIMEOUT_MS } = {}) {
  const hit = memGet(key);
  if (hit) return hit;
  if (disk) {
    const d = await diskGet(key, ttl);
    if (d) { if (keep) memSet(key, d, Math.min(ttl, HOUR)); return d; }
  }
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: text ? 'text/plain' : 'application/json' },
    ...(timeout ? { signal: AbortSignal.timeout(timeout) } : {}),
  });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} :: ${url.slice(0, 120)}`);
  const data = text ? await res.text() : await jsonBody(res, url);
  if (keep) memSet(key, data, ttl);
  if (disk) await diskSet(key, data);
  return data;
}

/*
 * `?fresh=1` on any API call drops the short-lived live feeds (forecast,
 * alerts, station observations) so the next fetch goes upstream. Used by
 * `atmos-wallpaper --force`. These routes are unauthenticated and reachable
 * from the tailnet, so a purge is honoured at most once a minute: anyone can
 * ask, but nobody can use it to hammer Open-Meteo or NWS.
 */
const FRESH_PREFIXES = ['fc_', 'al_', 'obs_', 'obsl_', 'obsr_'];
const FRESH_MIN_GAP = MIN;
let lastFreshPurge = 0;

function purgeLiveFeeds() {
  const now = Date.now();
  if (now - lastFreshPurge < FRESH_MIN_GAP) return false;
  lastFreshPurge = now;
  for (const k of mem.keys()) if (FRESH_PREFIXES.some((p) => k.startsWith(p))) mem.delete(k);
  return true;
}

/**
 * Wrap a fetch so one dead upstream degrades a panel instead of the page.
 * The failure is logged by name: a bundle that lost its forecast to the
 * deadline answered 200 and left no trace of which source it was.
 */
async function soft(label, fn) {
  try { return { ok: true, data: await fn() }; }
  catch (err) {
    console.warn(`[soft] ${label}: ${err.name || 'Error'}${err.message ? ` ${String(err.message).slice(0, 120)}` : ''}`);
    return { ok: false, error: String(err.message || err), label };
  }
}

/**
 * NWS alerts for a point. api.weather.gov covers the US only and answers 400
 * for anywhere else (Vancouver, say), which is "no alerts here", not a
 * failure: left to soft() it logged a [soft] line on every such bundle.
 * Only 400 is read that way; a 5xx or a timeout is still a failed source.
 */
async function alertsAt(key, lat, lon) {
  try {
    return await cachedJSON(`al_${key}`, 2 * MIN,
      `https://api.weather.gov/alerts/active?point=${lat.toFixed(4)},${lon.toFixed(4)}`);
  } catch (err) {
    if (/^400 /.test(err.message)) return { features: [] };
    throw err;
  }
}

/**
 * Air quality for a bundle. It is the least important source and the bundle
 * waits for its slowest, so it gets half the usual deadline, and a failure is
 * remembered for a minute: during a slow spell at Open-Meteo (October 18,
 * 2026, three bundles at 8 s each) every request paid the full wait again,
 * because nothing caches an error.
 */
async function airFor(key, lat, lon) {
  const failed = memGet(`aqfail_${key}`);
  if (failed) throw new Error(`air quality failed a moment ago: ${failed.why}`);
  try {
    return await cachedJSON(`aq_${key}`, 20 * MIN, airURL(lat, lon), { timeout: AIR_TIMEOUT_MS });
  } catch (err) {
    memSet(`aqfail_${key}`, { why: String(err.name || 'Error') }, AIR_FAILURE_MS);
    throw err;
  }
}

/**
 * One adsbdb lookup. It answers 404 for an aircraft or callsign it does not
 * know, which is the ordinary case for a private plane, not a failed source:
 * left to soft() it logged a [soft] line for every such tap. The empty
 * result has the shape of a real answer with nothing in it, so the route
 * reads it the way it reads a miss. Anything but 404 still fails.
 */
async function adsbdb(key, ttl, url) {
  try {
    return await cachedJSON(key, ttl, url);
  } catch (err) {
    if (/^404 /.test(err.message)) return { response: null };
    throw err;
  }
}

/* ---------------------------------------------------------------- upstream */

const om = (host, params) => {
  const u = new URL(`https://${host}`);
  for (const [k, v] of Object.entries(params)) if (v != null) u.searchParams.set(k, v);
  return u.toString();
};

const IMPERIAL = {
  temperature_unit: 'fahrenheit',
  wind_speed_unit: 'mph',
  precipitation_unit: 'inch',
  timezone: 'auto',
};

const HOURLY = [
  'temperature_2m', 'relative_humidity_2m', 'dew_point_2m', 'apparent_temperature',
  'precipitation_probability', 'precipitation', 'rain', 'showers', 'snowfall', 'snow_depth',
  'weather_code', 'pressure_msl', 'surface_pressure', 'cloud_cover', 'cloud_cover_low',
  'cloud_cover_mid', 'cloud_cover_high', 'visibility', 'vapour_pressure_deficit',
  'wind_speed_10m', 'wind_direction_10m', 'wind_gusts_10m', 'uv_index', 'uv_index_clear_sky',
  'is_day', 'sunshine_duration', 'cape', 'lifted_index', 'convective_inhibition',
  'freezing_level_height', 'boundary_layer_height', 'wet_bulb_temperature_2m',
  'soil_temperature_0cm', 'soil_moisture_0_to_1cm', 'et0_fao_evapotranspiration',
].join(',');

const DAILY = [
  'weather_code', 'temperature_2m_max', 'temperature_2m_min', 'apparent_temperature_max',
  'apparent_temperature_min', 'sunrise', 'sunset', 'daylight_duration', 'sunshine_duration',
  'uv_index_max', 'precipitation_sum', 'rain_sum', 'showers_sum', 'snowfall_sum',
  'precipitation_hours', 'precipitation_probability_max', 'wind_speed_10m_max',
  'wind_gusts_10m_max', 'wind_direction_10m_dominant', 'shortwave_radiation_sum',
  'et0_fao_evapotranspiration',
].join(',');

const CURRENT = [
  'temperature_2m', 'relative_humidity_2m', 'apparent_temperature', 'is_day', 'precipitation',
  'rain', 'showers', 'snowfall', 'weather_code', 'cloud_cover', 'pressure_msl',
  'surface_pressure', 'wind_speed_10m', 'wind_direction_10m', 'wind_gusts_10m',
].join(',');

// 15-minute resolution is only modelled where HRRR / ICON-D2 reach, which
// covers North America and central Europe. Elsewhere the arrays still come
// back full. Measured at Sydney on 28 November 2026: none of these six fields
// had a null in 1,728 slots, and precipitation came as four equal slots to
// the hour. (This comment used to say "null-filled".) So the hourly fallback
// in the nowcast, the HUD and the notifier is for a reply that has no
// 15-minute block to read.
const MIN15 = ['precipitation', 'weather_code', 'cape', 'visibility', 'wind_gusts_10m', 'is_day'].join(',');

const AQ_VARS = [
  'us_aqi', 'pm10', 'pm2_5', 'carbon_monoxide', 'nitrogen_dioxide', 'sulphur_dioxide',
  'ozone', 'aerosol_optical_depth', 'dust', 'uv_index', 'alder_pollen', 'birch_pollen',
  'grass_pollen', 'mugwort_pollen', 'olive_pollen', 'ragweed_pollen',
].join(',');

function forecastURL(lat, lon) {
  return om('api.open-meteo.com/v1/forecast', {
    latitude: lat, longitude: lon,
    current: CURRENT, minutely_15: MIN15, hourly: HOURLY, daily: DAILY,
    ...IMPERIAL, past_days: 2, forecast_days: 16,
  });
}

function airURL(lat, lon) {
  return om('air-quality-api.open-meteo.com/v1/air-quality', {
    latitude: lat, longitude: lon,
    current: AQ_VARS, hourly: AQ_VARS,
    timezone: 'auto', past_days: 1, forecast_days: 5,
  });
}

function modelsURL(lat, lon) {
  return om('api.open-meteo.com/v1/forecast', {
    latitude: lat, longitude: lon,
    hourly: 'temperature_2m,precipitation,cloud_cover',
    models: 'gfs_seamless,ecmwf_ifs025,icon_seamless,gem_seamless,meteofrance_seamless',
    ...IMPERIAL, forecast_days: 10,
  });
}

function climateURL(lat, lon) {
  const end = new Date(Date.now() - 6 * DAY).toISOString().slice(0, 10); // archive lags ~5d
  return om('archive-api.open-meteo.com/v1/archive', {
    latitude: lat, longitude: lon,
    start_date: '1994-01-01', end_date: end,
    daily: 'temperature_2m_max,temperature_2m_min,temperature_2m_mean,precipitation_sum',
    ...IMPERIAL,
  });
}

/** lat/lon from the query, finite and on the globe, or a 400. */
function point(q) {
  // Number(null) and Number('') are 0, so a missing parameter read as the
  // equator or the meridian; require both to be there. /api/bundle,
  // /api/observations and /api/aircraft once checked with Number() alone:
  // a request with no parameters answered 200 for 0,0, having asked the
  // upstreams (the volunteer aircraft feeds among them) about a place
  // nobody named.
  if ([q.get('lat'), q.get('lon')].some((v) => v == null || !v.trim())) throw new HttpError(400, 'lat/lon required');
  const lat = Number(q.get('lat')), lon = Number(q.get('lon'));
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    throw new HttpError(400, 'lat/lon required');
  }
  return { lat, lon };
}

/*
 * /api/elsewhere's model calls, budgeted per hour per running copy. Both
 * caches key on the exact query, so every distinct query was a paid call and
 * nothing bounded how many a script could make. Normal use is ~46 a day; the
 * page keeps its rules sentence when this says no. With the function's
 * reserved concurrency (scripts/api-throttle.sh) the worst case is copies x
 * this per hour. The Anthropic Console spend limit is the hard backstop.
 */
const MODEL_CALLS_PER_HOUR = 10;
let modelBudget = { hour: 0, used: 0 };
function spendModelCall() {
  const h = Math.floor(Date.now() / HOUR);
  if (modelBudget.hour !== h) modelBudget = { hour: h, used: 0 };
  return modelBudget.used++ < MODEL_CALLS_PER_HOUR;
}

/* ---------------------------------------------------------------- handlers */

async function bundleFor(lat, lon) {
  const key = `${lat.toFixed(3)},${lon.toFixed(3)}`;
  const [forecast, air, alerts, space] = await Promise.all([
    soft('forecast', () => cachedJSON(`fc_${key}`, 5 * MIN, forecastURL(lat, lon))),
    soft('air', () => airFor(key, lat, lon)),
    soft('alerts', () => alertsAt(key, lat, lon)),
    soft('space', () => spaceWeather()),
  ]);
  return { key, lat, lon, fetched: Date.now(), forecast, air, alerts, space };
}

const SEVERITY_RANK = { extreme: 4, severe: 3, moderate: 2, minor: 1 };

/*
 * Rain thresholds match scripts/atmos-notify so the HUD and the notifications
 * never disagree: a slot is wet at >= 0.002, heavy above 0.08, and onsets are
 * only reported within the hour.
 *
 * So does the gap rule, which activity.js shares too: in the 15-minute series
 * a dry slot between two wet ones counts as wet. Open-Meteo's US 15-minute
 * precipitation has been seen with the slot on the hour at 0 through steady
 * rain (Portland, Chicago, Buffalo, Boston, as late as 1.7 h before the fetch;
 * not yet caught at the live slot). Read alone, that slot says "dry now, rain
 * in 13 minutes" once an hour. An onset or an ending has a dry neighbour, so
 * neither is moved. The hourly fallback is left alone: a dry hour between two
 * wet ones is a dry hour.
 */
function hudSummary(bundle) {
  const now = Date.now();
  const out = { fetched: bundle.fetched, alert: null, rain: null, isDay: null,
                sunrise: null, sunset: null, nextSunrise: null, aqi: null,
                // Which sources answered. `alert`, `rain` and `aqi` are null both
                // when there is nothing and when the source could not be asked,
                // so an NWS outage during a warning read as all clear. Added
                // beside the fields the scripts and the HUD parse, not in their place.
                ok: { alerts: bundle.alerts.ok, forecast: bundle.forecast.ok, air: bundle.air.ok } };

  if (bundle.alerts.ok) {
    let best = null;
    for (const f of bundle.alerts.data.features || []) {
      const p = f.properties || {};
      const rank = SEVERITY_RANK[String(p.severity || '').toLowerCase()] || 0;
      if (!best || rank > best.rank) best = { rank, p };
    }
    if (best) {
      const ends = Date.parse(best.p.ends || best.p.expires || '');
      out.alert = { event: best.p.event || 'Weather alert', severity: String(best.p.severity || 'Unknown'),
                    ends: Number.isFinite(ends) ? ends : null };
    }
  }

  if (bundle.forecast.ok) {
    const d = bundle.forecast.data;
    const off = (d.utc_offset_seconds || 0) * 1000;
    const local = (s) => Date.parse(s + 'Z') - off;

    if (d.current) out.isDay = d.current.is_day === 1;

    const daily = d.daily;
    if (daily && daily.sunrise) {
      const today = new Date(now + off).toISOString().slice(0, 10);
      const i = daily.time.indexOf(today);
      if (i >= 0) {
        out.sunrise = local(daily.sunrise[i]);
        out.sunset = local(daily.sunset[i]);
        if (i + 1 < daily.sunrise.length) out.nextSunrise = local(daily.sunrise[i + 1]);
      }
    }

    const b = d.minutely_15 && d.minutely_15.precipitation ? d.minutely_15 : d.hourly;
    if (b && b.time && b.precipitation) {
      const WET = 0.002, HEAVY = 0.08;
      let idx = 0, bestGap = Infinity;
      for (let i = 0; i < b.time.length; i++) {
        const gap = Math.abs(local(b.time[i]) - now);
        if (gap < bestGap) { bestGap = gap; idx = i; }
      }
      const amount = (i) => b.precipitation[i] || 0;
      // The slot's own amount, or for a gap the wetter of its two neighbours.
      const gap = b === d.minutely_15 && amount(idx) < WET && amount(idx - 1) >= WET && amount(idx + 1) >= WET;
      const nowAmount = gap ? Math.max(amount(idx - 1), amount(idx + 1)) : amount(idx);
      if (nowAmount >= WET) {
        out.rain = { raining: true, minutes: 0, heavy: nowAmount > HEAVY };
      } else {
        for (let i = idx; i < b.time.length; i++) {
          const dt = local(b.time[i]) - now;
          if (dt > HOUR) break;
          if (amount(i) >= WET) {
            out.rain = { raining: false, minutes: Math.max(0, Math.round(dt / MIN)), heavy: amount(i) > HEAVY };
            break;
          }
        }
      }
    }
  }

  if (bundle.air.ok && bundle.air.data.current) out.aqi = bundle.air.data.current.us_aqi ?? null;
  return out;
}

/* ============================================================== STORMS
 *
 * Live tropical cyclones, from NHC. The browser cannot ask NHC itself
 * (connect-src 'self'), and four feeds have to be read and combined:
 *
 *   CurrentStorms.json   which storms are active right now (often none)
 *   b-deck               each one's best track so far, with wind radii
 *   a-deck               NHC's official forecast (OFCL) and five models' runs
 *                        (AVNO EMXI HFSA HFSB CTCX), parsed here: the file is
 *                        ~800 KB gzipped and holds every model's every run
 *   ArcGIS cone          the forecast cone, as GeoJSON polygons
 *
 * This is life-safety data, so the failure modes are chosen on purpose:
 *   - The route takes NO input. Nothing a caller sends reaches an upstream
 *     URL, and every id that does is checked against a pattern first, so a
 *     public route cannot be steered at NHC or made to fetch anything else.
 *   - Whether anything is active is the one fact that must never be guessed.
 *     If CurrentStorms.json cannot be read the route THROWS (502, never
 *     cached), so "could not check" can never look like "no storms".
 *   - One missing part (no forecast yet, no cone) does not drop the storm:
 *     it is answered with that part marked in `parts` as 'none' (not there)
 *     or 'fail' (could not be read), and a response with a failed part is
 *     cached for seconds, not minutes.
 */
const NHC_CURRENT = 'https://www.nhc.noaa.gov/CurrentStorms.json';
const NHC_BTK = 'https://ftp.nhc.noaa.gov/atcf/btk/';
const NHC_ADECK = 'https://ftp.nhc.noaa.gov/atcf/aid_public/';
const NHC_ARCGIS = 'https://mapservices.weather.noaa.gov/tropical/rest/services/tropical/NHC_tropical_weather/MapServer';
const STORMS_MAX = 5;
const BEST_FIXES_MAX = 120;
const ADECK_GZ_MAX = 3 * 1024 * 1024;
const ADECK_RAW_MAX = 25 * 1024 * 1024;
const CONE_MAX_BYTES = 200 * 1024;

/** The scalars of one CurrentStorms.json entry that pass their checks, or null for a non-cyclone. */
function shapeStorm(e) {
  const id = String((e && e.id) ?? '').toLowerCase();
  if (!STORM_ID.test(id) || stormNumber(id) >= 90) return null;
  const n = (v, lo, hi) => { const x = Number(v); return v != null && v !== '' && Number.isFinite(x) && x >= lo && x <= hi ? x : null; };
  const adv = (e && e.publicAdvisory) || {};
  const updated = Date.parse(e.lastUpdate);
  return {
    id,
    bin: /^(AT|EP|CP)\d$/.test(String(e.binNumber ?? '')) ? e.binNumber : null,
    name: /^[A-Za-z0-9 .'-]{1,40}$/.test(String(e.name ?? '')) ? String(e.name) : '',
    classification: /^[A-Z]{2,4}$/.test(String(e.classification ?? '')) ? e.classification : null,
    windKt: n(e.intensity, 0, 250),
    presMb: n(e.pressure, 800, 1100),
    lat: n(e.latitudeNumeric, -90, 90),
    lon: n(e.longitudeNumeric, -180, 180),
    moveDir: n(e.movementDir, 0, 360),
    moveKt: n(e.movementSpeed, 0, 100),
    updated: Number.isFinite(updated) ? new Date(updated).toISOString() : null,
    advisory: {
      num: /^[0-9A-Za-z]{1,6}$/.test(String(adv.advNum ?? '')) ? adv.advNum : null,
      // Only NHC's own pages: this is rendered as a link.
      url: typeof adv.url === 'string' && adv.url.length < 200 && adv.url.startsWith('https://www.nhc.noaa.gov/') ? adv.url : null,
    },
  };
}

async function stormBest(id) {
  let text;
  try { text = await cachedJSON(`st_btk_${id}`, 10 * MIN, `${NHC_BTK}b${id}.dat`, { text: true }); }
  catch (err) {
    // NHC lists a storm minutes before it publishes its files: a 404 is "not there yet", not a failed read.
    if (/^404 /.test(err.message)) return [];
    throw err;
  }
  return parseBtk(text).fixes.slice(-BEST_FIXES_MAX).map((f) => ({
    t: f.t, lat: f.lat, lon: f.lon, wind: f.wind, pres: f.pres, status: f.status, r: f.r || null,
  }));
}

/**
 * The model guidance drawn beside the official forecast, in the order shown.
 * Each is one model's own run: AVNO is the GFS, EMXI the ECMWF, HFSA and HFSB
 * the two HAFS runs, CTCX the Navy's COAMPS-TC.
 */
const STORM_MODELS = ['AVNO', 'EMXI', 'HFSA', 'HFSB', 'CTCX'];

/**
 * NHC's official forecast and the model guidance for a storm, from one read of
 * the a-deck: { forecast, models }. `forecast` is { cycle, points } or null
 * when NHC has none yet; `models` maps a model name to { cycle, points } for
 * each of STORM_MODELS that has a run (each at its own latest cycle, which can
 * be older than the official forecast's), thinned to every 12 h out to 120 h
 * and cut to what a line needs: no pressure, status or radii.
 */
async function stormForecast(id) {
  const key = `st_fc_${id}`;
  const hit = memGet(key);
  if (hit) return hit.v;
  const res = await fetch(`${NHC_ADECK}a${id}.dat.gz`, {
    headers: { 'User-Agent': UA },
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });
  // Not memoised: the file appears minutes after NHC lists the storm, and the next read should find it.
  if (res.status === 404) return { forecast: null, models: {} };
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} :: a-deck ${id}`);
  if (Number(res.headers.get('content-length')) > ADECK_GZ_MAX) throw new Error(`a-deck ${id} is too large`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > ADECK_GZ_MAX) throw new Error(`a-deck ${id} is too large`);
  // Served as a file, so the bytes are gzip; if a proxy already inflated them, they are text.
  const raw = buf[0] === 0x1f && buf[1] === 0x8b ? zlib.gunzipSync(buf, { maxOutputLength: ADECK_RAW_MAX }) : buf;
  const found = parseADeck(raw.toString('latin1'), ['OFCL', ...STORM_MODELS]);
  const { OFCL } = found;
  const models = {};
  for (const name of STORM_MODELS) {
    const run = found[name];
    if (!run) continue;
    const points = thinPoints(run.points).map((p) => ({ tau: p.tau, t: p.t, lat: p.lat, lon: p.lon, wind: p.wind }));
    if (points.length > 1) models[name] = { cycle: new Date(run.cycle).toISOString(), points };
  }
  const v = {
    forecast: OFCL ? {
      cycle: new Date(OFCL.cycle).toISOString(),
      points: OFCL.points.map((p) => ({ tau: p.tau, t: p.t, lat: p.lat, lon: p.lon, wind: p.wind, pres: p.pres, status: p.status, r: p.r || null })),
    } : null,
    models,
  };
  memSet(key, { v }, 10 * MIN);
  return v;
}

/** The forecast cone for a bin number ('AT1', 'EP2'...), as GeoJSON, or null when there is none. */
async function stormCone(bin) {
  let layers = memGet('st_layers');
  if (!layers) {
    const svc = await cachedJSON('st_svc', 6 * HOUR, `${NHC_ARCGIS}?f=json`, { mem: false });
    layers = Object.fromEntries((Array.isArray(svc && svc.layers) ? svc.layers : [])
      .filter((l) => Number.isInteger(l.id) && typeof l.name === 'string').map((l) => [l.name, l.id]));
    memSet('st_layers', layers, 6 * HOUR);
  }
  const id = layers[`${bin} Forecast Cone`];
  if (!Number.isInteger(id)) throw new Error(`no cone layer for ${bin}`);
  const gj = await cachedJSON(`st_cone_${bin}`, 5 * MIN,
    `${NHC_ARCGIS}/${id}/query?where=1%3D1&outFields=*&geometryPrecision=2&f=geojson`);
  const features = (Array.isArray(gj && gj.features) ? gj.features : [])
    .filter((f) => f && f.geometry && /^(Multi)?Polygon$/.test(f.geometry.type) && Array.isArray(f.geometry.coordinates))
    .slice(0, 4)
    .map((f) => ({ type: 'Feature', properties: {}, geometry: { type: f.geometry.type, coordinates: f.geometry.coordinates } }));
  if (!features.length) return null;
  const out = { type: 'FeatureCollection', features };
  if (JSON.stringify(out).length > CONE_MAX_BYTES) throw new Error(`cone for ${bin} is too large`);
  return out;
}

/** { body, partial }: partial when any part of any storm could not be read. */
async function stormsPayload() {
  const hit = memGet('storms_payload');
  if (hit) return hit;
  const cur = await cachedJSON('st_cur', 3 * MIN, NHC_CURRENT);
  if (!cur || !Array.isArray(cur.activeStorms)) throw new Error('CurrentStorms.json has no activeStorms list');
  const active = cur.activeStorms.map(shapeStorm).filter(Boolean);
  const storms = await Promise.all(active.slice(0, STORMS_MAX).map(async (s) => {
    const [best, fcst, cone] = await Promise.all([
      soft(`storm best ${s.id}`, () => stormBest(s.id)),
      soft(`storm fcst ${s.id}`, () => stormForecast(s.id)),
      s.bin ? soft(`storm cone ${s.id}`, () => stormCone(s.bin)) : { ok: true, data: null },
    ]);
    const part = (r) => (!r.ok ? 'fail' : r.data == null || (Array.isArray(r.data) && !r.data.length) ? 'none' : 'ok');
    const fc = fcst.ok ? fcst.data : null;
    const models = fc ? fc.models : {};
    return {
      ...s,
      best: best.ok ? best.data : [],
      forecast: fc ? fc.forecast : null,
      models,
      cone: cone.ok ? cone.data : null,
      // One read of the a-deck gives both: if it failed, both did.
      parts: { best: part(best), forecast: !fcst.ok ? 'fail' : fc.forecast ? 'ok' : 'none', models: !fcst.ok ? 'fail' : Object.keys(models).length ? 'ok' : 'none', cone: part(cone) },
    };
  }));
  const out = {
    body: { source: 'NHC', checked: new Date().toISOString(), activeCount: active.length, storms },
    partial: storms.some((s) => Object.values(s.parts).includes('fail')),
  };
  memSet('storms_payload', out, out.partial ? 30_000 : 3 * MIN);
  return out;
}

/* ============================================================ /STORMS */

const routes = {

  async '/api/config'() {
    return { home: HOME, port: PORT, started: START, version: '1.0.0' };
  },

  /** Everything the console needs for one location, in one round trip. */
  async '/api/bundle'(q) {
    const { lat, lon } = point(q);
    return bundleFor(lat, lon);
  },

  /**
   * A few hundred bytes for a desktop HUD: the most severe active
   * alert, rain starting or ongoing, day/night and sun times, AQI. The bundle
   * is ~1.7k fifteen-minute slots per series, which is too much for a QML
   * client to parse every few minutes; this reduces it server-side from the
   * same cache. Defaults to home when lat and lon are both omitted; if either
   * is sent, both must be a real point (point(q)): this route once checked with
   * Number() alone, so `?lat=&lon=` was read as 0,0 and `lat=500` passed, and
   * the four upstreams were asked about a place nobody named. `ok` says which
   * of the three sources answered: a null field with its source down means
   * "could not check", not "none".
   */
  async '/api/hud'(q) {
    const { lat, lon } = q.has('lat') || q.has('lon') ? point(q) : { lat: HOME.latitude, lon: HOME.longitude };
    return hudSummary(await bundleFor(lat, lon));
  },

  async '/api/models'(q) {
    const { lat, lon } = point(q);
    return cachedJSON(`md_${lat.toFixed(2)},${lon.toFixed(2)}`, 30 * MIN, modelsURL(lat, lon));
  },

  /**
   * 31 years of daily observations, reduced server-side to day-of-year
   * normals and records so the browser never sees 11k rows.
   */
  async '/api/climate'(q) {
    const { lat, lon } = point(q);
    const key = `cl_${lat.toFixed(2)},${lon.toFixed(2)}`;
    const hit = memGet(key + '_reduced');
    if (hit) return hit;
    const raw = await cachedJSON(key, 30 * DAY, climateURL(lat, lon), { disk: true, mem: false, timeout: ARCHIVE_TIMEOUT_MS });
    const reduced = reduceClimate(raw);
    memSet(key + '_reduced', reduced, 12 * HOUR);
    return reduced;
  },

  async '/api/geocode'(q) {
    const name = (q.get('q') || '').trim();
    // Too short to search, or longer than any place name: "none" either way,
    // answered here. Not a 400: the page shows any rejection as "search
    // unavailable", and that would be false.
    if (name.length < 2 || name.length > GEOCODE_MAX) return { results: [] };
    return cachedJSON(`gc_${name.toLowerCase()}`, DAY,
      om('geocoding-api.open-meteo.com/v1/search', { name, count: 8, language: 'en', format: 'json' }));
  },

  async '/api/reverse'(q) {
    // Open-Meteo has no reverse geocoder; BigDataCloud's is free and keyless.
    const { lat, lon } = point(q);
    return cachedJSON(`rv_${lat.toFixed(3)},${lon.toFixed(3)}`, DAY,
      `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${lat}&longitude=${lon}&localityLanguage=en`);
  },


  /**
   * Pollen. Open-Meteo's pollen model is CAMS Europe, so it returns nulls
   * across the Americas; for US points we fall back to pollen.com's public
   * ZIP endpoint (which needs a Referer to answer).
   */
  async '/api/pollen'(q) {
    let zip = q.get('zip');
    // It goes into pollen.com's URL path, so five digits and nothing else.
    if (zip != null && !/^\d{5}$/.test(zip)) throw new HttpError(400, 'zip');
    if (!zip) {
      const { lat, lon } = point(q);
      const rev = await soft('rev', () => cachedJSON(`rv_${lat.toFixed(3)},${lon.toFixed(3)}`, DAY,
        `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${lat}&longitude=${lon}&localityLanguage=en`));
      zip = rev.ok ? rev.data.postcode : null;
      if (rev.ok && rev.data.countryCode !== 'US') return { source: 'none', reason: 'outside US coverage' };
    }
    // Whichever source set it, only five digits go into pollen.com's URL path.
    if (!/^\d{5}$/.test(zip)) return { source: 'none', reason: 'no postal code for this point' };
    const zip5 = zip;
    const key = `pl_${zip5}`;
    const hit = memGet(key);
    if (hit) return hit;

    const grab = async (kind) => {
      const res = await fetch(`https://www.pollen.com/api/forecast/${kind}/pollen/${zip5}`, {
        headers: {
          Referer: `https://www.pollen.com/forecast/${kind}/pollen/${zip5}`,
          'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64)',
        },
        // Not through cachedJSON, so it needs its own: a hung pollen.com
        // would otherwise hold a hosted instance until the platform's limit.
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`pollen.com ${res.status}`);
      return res.json();
    };
    const [cur, ext] = await Promise.all([soft('cur', () => grab('current')), soft('ext', () => grab('extended'))]);
    if (!cur.ok) return { source: 'none', reason: cur.error };

    const periods = cur.data?.Location?.periods || [];
    const today = periods.find((p) => p.Type === 'Today') || periods[1] || periods[0];
    const out = {
      source: 'pollen.com',
      zip: zip5,
      place: cur.data?.Location?.DisplayLocation,
      index: today?.Index ?? null,
      yesterday: periods.find((p) => p.Type === 'Yesterday')?.Index ?? null,
      tomorrow: periods.find((p) => p.Type === 'Tomorrow')?.Index ?? null,
      triggers: (today?.Triggers || []).map((t) => ({ name: t.Name, type: t.PlantType, genus: t.Genus })),
      forecast: ext.ok ? (ext.data?.Location?.periods || []).map((p) => ({ date: p.Period, index: p.Index })) : [],
    };
    memSet(key, out, 3 * HOUR);
    return out;
  },


  /**
   * Nearest real thermometer.
   *
   * Everything else this server returns is model output — including
   * Open-Meteo's "current" block, which is just the current step of its
   * 15-minute forecast, not a measurement. NWS publishes actual station
   * observations, so the console can show what the air is really doing
   * next to what the model thinks.
   */
  async '/api/observations'(q) {
    const { lat, lon } = point(q);
    const key = `obs_${lat.toFixed(3)},${lon.toFixed(3)}`;
    const hit = memGet(key);
    if (hit) return hit;

    // The station list for a point is stable; the observations are not.
    // weather.gov answers 404 for a point outside the US and has answered 403 to
    // a cloud-hosted address now and then; neither is a fault of ours, so both read as
    // "no station here" rather than a 502. Anything else still throws.
    let stations;
    try {
      stations = await cachedJSON(`stn_${lat.toFixed(3)},${lon.toFixed(3)}`, 7 * DAY,
        `https://api.weather.gov/points/${lat.toFixed(4)},${lon.toFixed(4)}/stations`, { disk: true });
    } catch (err) {
      if (/^40[34] /.test(err.message)) return { station: null, reason: 'weather.gov has no station list for this point' };
      throw err;
    }

    const near = (stations.features || [])
      .map((f) => ({
        id: f.properties?.stationIdentifier,
        name: f.properties?.name,
        lon: f.geometry?.coordinates?.[0],
        lat: f.geometry?.coordinates?.[1],
      }))
      .filter((s) => s.id && Number.isFinite(s.lat))
      .map((s) => ({ ...s, distanceMi: haversineMi(lat, lon, s.lat, s.lon) }))
      .sort((a, b) => a.distanceMi - b.distanceMi)
      .slice(0, 5);

    // Walk outward until a station actually reports a temperature. The nearest
    // one frequently returns null on /latest, so fall back to its recent list
    // before giving up on it.
    //
    // The whole walk shares one deadline (STATION_WALK_MS). Each request gets
    // the time that is left, never 0: cachedJSON reads a timeout of 0 as "no
    // limit". One hung request spends the budget, so later stations go
    // untried, and that is reported below as a failure, not as "none".
    const deadline = Date.now() + STATION_WALK_MS;
    const left = () => Math.max(1, deadline - Date.now());
    for (const st of near) {
      if (Date.now() >= deadline) break;
      const reading = await soft('obs', async () => {
        const latest = await cachedJSON(`obsl_${st.id}`, 5 * MIN,
          `https://api.weather.gov/stations/${st.id}/observations/latest`, { timeout: left() });
        if (latest?.properties?.temperature?.value != null) return latest.properties;
        const recent = await cachedJSON(`obsr_${st.id}`, 5 * MIN,
          `https://api.weather.gov/stations/${st.id}/observations?limit=3`, { timeout: left() });
        return (recent.features || [])
          .map((f) => f.properties)
          .find((pr) => pr?.temperature?.value != null) || null;
      });
      if (!reading.ok || !reading.data) continue;

      const pr = reading.data;
      const out = {
        station: st.id,
        name: st.name,
        distanceMi: +st.distanceMi.toFixed(1),
        time: pr.timestamp,
        tempF: cToF(pr.temperature?.value),
        dewpointF: cToF(pr.dewpoint?.value),
        humidity: pr.relativeHumidity?.value == null ? null : Math.round(pr.relativeHumidity.value),
        windMph: pr.windSpeed?.value == null ? null : +(pr.windSpeed.value * 0.621371).toFixed(1),
        description: pr.textDescription || null,
      };
      memSet(key, out, 5 * MIN);
      return out;
    }
    // Out of time is "could not check": a 502, so the page keeps the reading
    // it has. A walk that ran out of stations instead still says "none", and
    // that includes stations that failed at once (a 404, a 503) and were
    // skipped, as before: about two a day in the service log, and throwing on
    // each would blank the panel that often.
    if (Date.now() >= deadline) throw new Error(`weather.gov stations did not answer within ${STATION_WALK_MS / 1000} s`);
    return { station: null, reason: 'no nearby station is reporting a temperature' };
  },

  async '/api/radar'() {
    return cachedJSON('radar_index', 2 * MIN, 'https://api.rainviewer.com/public/weather-maps.json');
  },

  async '/api/space'() { return spaceWeather(); },

  async '/api/aurora'() {
    // ~900 KB of 1-degree grid; downsampled here to keep the wire light.
    const key = 'ovation_reduced';
    const hit = memGet(key);
    if (hit) return hit;
    const raw = await cachedJSON('ovation_raw', 10 * MIN, 'https://services.swpc.noaa.gov/json/ovation_aurora_latest.json');
    const out = { observed: raw['Observation Time'], forecast: raw['Forecast Time'], cells: [] };
    for (const [lon, lat, val] of raw.coordinates) {
      if (val >= 3 && Math.abs(lat) > 35) out.cells.push([lon > 180 ? lon - 360 : lon, lat, val]);
    }
    memSet(key, out, 10 * MIN);
    return out;
  },

  /*
   * Live tropical cyclones (see STORMS above): none, most of the year. No
   * input; a failure to ask NHC at all is a 502 so it can never read as
   * "no storms". The edge keeps it three minutes and never serves it stale:
   * this is the one answer here where an hour-old copy could mislead.
   */
  async '/api/storms'() {
    return (await stormsPayload()).body;
  },

  /*
   * Aircraft overhead.
   *
   * Two volunteer-run feeds, tried in order -- both are readsb-shaped, so the
   * second is a drop-in when the first is unreachable. Positions cache for ten
   * seconds and the key is snapped to a tenth of a degree, so the site makes
   * one upstream call per ten seconds per neighbourhood however many people
   * are watching. That restraint is for their sake more than ours: these are
   * hobbyists' receivers and nobody is being paid for them.
   *
   * Only the fields the map draws are passed on. The raw feed is 52KB for a
   * hundred aircraft; this is a fraction of that, which matters on a phone.
   */
  /**
   * ELSEWHERE's sentence, written by a model.
   *
   * The rules already produce a serviceable sentence with no key at all
   * (`lib/elsewhere.js` `verdict()`), and that is what the page shows until
   * and unless this answers. This route is the upgrade, never the source of
   * truth: every failure path returns `{ text: null }` and the page keeps
   * what it had.
   *
   * THIS ENDPOINT SITS IN FRONT OF AN API KEY ON A PUBLIC URL, so nothing the
   * caller sends reaches the model as text. The facts are parsed, type-checked
   * and re-rendered into a prompt this file writes; a place name is the only
   * string that survives, and it survives only if it looks like a place name
   * and is under 40 characters. Without that, the route is a free LLM with
   * somebody else's credit card attached.
   */
  async '/api/elsewhere'(q) {
    const raw = q.get('q') || '';
    // A whole prompt cannot hide in 1.5KB of base64 once the fields below
    // have been enforced, but the cap keeps the parse cheap regardless.
    if (raw.length > 1500) throw new HttpError(400, 'too much');

    let input;
    try { input = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')); }
    catch { throw new HttpError(400, 'bad q'); }

    // Letters, spaces and the punctuation that actually appears in place
    // names. Anything else is not a place and is not going anywhere near a
    // prompt.
    const NAME = /^[\p{L}\p{M}0-9 .,'&()\/-]{1,40}$/u;
    const name = (v) => (typeof v === 'string' && NAME.test(v.trim()) ? v.trim() : null);
    const int = (v, lo, hi) => {
      const n = Math.round(Number(v));
      return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : null;
    };
    const SKY = ['clear', 'some cloud', 'cloudy', 'overcast', 'raining', 'drizzling',
      'blowing hard'];
    const sky = (v) => (SKY.includes(v) ? v : null);

    const here = name(input?.here);
    if (!here) throw new HttpError(400, 'here');
    const rows = (Array.isArray(input?.rows) ? input.rows : []).slice(0, 8)
      .map((r) => ({
        name: name(r?.name),
        delta: int(r?.delta, -150, 150),
        sky: sky(r?.sky),
        better: r?.better === true,
        night: r?.night === true,
      }))
      .filter((r) => r.name && r.delta !== null);
    if (!rows.length) throw new HttpError(400, 'rows');

    /*
     * Counted here, from the rows that survived validation, and never taken
     * from the caller. Asked to count for itself the model said "one other
     * place beats here" about a list where exactly one place did — a claim
     * the data contradicts, which is the only kind of wrong that matters.
     */
    const facts = {
      here: { name: here, sky: sky(input?.hereSky), score: int(input?.hereScore, 0, 100) },
      betterCount: rows.filter((r) => r.better).length,
      places: rows,
    };

    const key = process.env.ANTHROPIC_API_KEY;
    // No key configured is the normal state of this site, not an error: the
    // page has a sentence already and simply keeps it.
    if (!key) return { text: null, why: 'no key' };

    // A hash of ALL the facts. The key was the first 90 characters of their
    // base64, which is about as far as "here", so every visitor in one city
    // with the same sky got the same cached sentence, quoting another
    // visitor's places and temperatures.
    const cacheKey = 'ew_' + createHash('sha256').update(JSON.stringify(facts)).digest('base64url');
    const hit = memGet(cacheKey);
    if (hit) return hit;
    if (!spendModelCall()) return { text: null, why: 'budget' };

    const system = [
      'You write one sentence for a weather console, answering "is it nicer somewhere else right now?"',
      '',
      'The console has a house voice. Real lines from it:',
      '  "It is raining now and should ease within 12 minutes."',
      '  "Very dry air, dew point 34 degrees. Expect static and chapped lips."',
      '',
      'Declarative, present tense, no evaluative adjectives, figures stated plainly.',
      '',
      'Rules:',
      '- ONE sentence, under 25 words.',
      '- Use ONLY the figures given. Never invent a place, a temperature or a condition.',
      '- Lead with the best place that beats here, and name here too so the comparison is explicit.',
      '- betterCount is exactly how many places beat here. Never state a number that',
      '  disagrees with it, and never imply another place beats here when it is 1.',
      '- If nothing beats here, say that plainly and name here.',
      '- Degrees are relative to here and already signed by the words warmer/colder.',
      '- Never use: perfect, ideal, stunning, beautiful, gorgeous, paradise, escape, "worth it".',
      'No exclamation marks.',
      '- Return the sentence and nothing else.',
    ].join('\n');

    // A slow sentence is worse than a deterministic one, so this gets four
    // seconds and then the page keeps what it had.
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 4000);
    try {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        signal: ac.signal,
        headers: {
          'content-type': 'application/json',
          'anthropic-version': '2023-06-01',
          'x-api-key': key,
        },
        body: JSON.stringify({
          model: 'claude-sonnet-5',
          max_tokens: 120,
          system,
          messages: [{ role: 'user', content: JSON.stringify(facts) }],
        }),
      });
      if (!res.ok) return { text: null, why: `upstream ${res.status}` };
      const j = await res.json();
      // One line per model call, carrying the token counts the API returned,
      // so scripts/spend-check.mjs can price the month from the logs with a
      // CloudWatch Insights query and no Admin key. The local server just
      // prints it.
      console.log(JSON.stringify({
        metric: 'anthropic', model: 'claude-sonnet-5',
        input_tokens: j.usage?.input_tokens ?? null,
        output_tokens: j.usage?.output_tokens ?? null,
      }));
      const text = (j.content || []).filter((b) => b.type === 'text')
        .map((b) => b.text).join('').trim();
      // A model that ignores "one sentence" is a model that ignored the rest
      // of the brief too; the rules sentence is better than a paragraph here.
      if (!text || text.length > 240) return { text: null, why: 'unusable' };
      const out = { text, model: 'claude-sonnet-5' };
      memSet(cacheKey, out, 30 * 60e3);
      return out;
    } catch (e) {
      return { text: null, why: e.name === 'AbortError' ? 'timeout' : 'error' };
    } finally {
      clearTimeout(timer);
    }
  },

  async '/api/aircraft'(q) {
    const { lat, lon } = point(q);
    // A whole number, because it goes into the cache key: `dist=40.0001`,
    // `40.0002`... each made its own key and its own pair of requests to the
    // volunteer feeds, past the ten-second cache that exists to spare them.
    const nm = Math.round(Math.max(5, Math.min(120, Number(q.get('dist')) || 40)));
    const key = `ac_${lat.toFixed(1)}_${lon.toFixed(1)}_${nm}`;
    const hit = memGet(key);
    if (hit) return hit;

    const feeds = [
      ['adsb.lol', `https://api.adsb.lol/v2/lat/${lat}/lon/${lon}/dist/${nm}`],
      ['adsb.fi', `https://opendata.adsb.fi/api/v2/lat/${lat}/lon/${lon}/dist/${nm}`],
    ];
    /*
     * Both feeds are asked at once and the first good answer wins. adsb.lol
     * names the list `ac`, adsb.fi `aircraft`; the records inside are the same.
     * Asking in turn made a dead host cost its whole timeout on every edge
     * miss: adsb.lol hung once, and each miss took ~11 s, then 4 s, then 2 s
     * with the timeout shortened. The price is two upstream requests per miss
     * instead of one - still one pair per ten seconds per neighbourhood.
     */
    const attempts = feeds.map(async ([host, url]) => {
      const r = await soft('feed', () => cachedJSON(`${key}_${host}`, 10_000, url, { timeout: FEED_TIMEOUT_MS }));
      const ac = r.ok ? (r.data?.ac ?? r.data?.aircraft) : null;
      if (!Array.isArray(ac)) throw new Error(`${host}: no aircraft list`);
      return { list: ac, source: host };
    });
    const won = await Promise.any(attempts).catch(() => null);
    if (!won) return { source: null, at: Date.now(), centre: [lat, lon], radiusNm: nm, aircraft: [] };
    const { list, source } = won;

    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const aircraft = list
      .filter((a) => Number.isFinite(a.lat) && Number.isFinite(a.lon))
      .map((a) => ({
        hex: a.hex || null,
        cs: (a.flight || '').trim() || null,
        reg: a.r || null,
        type: a.t || null,
        lat: a.lat,
        lon: a.lon,
        // alt_baro carries the string "ground" for anything not airborne.
        alt: a.alt_baro === 'ground' ? 0 : num(a.alt_baro),
        gnd: a.alt_baro === 'ground',
        gs: num(a.gs),              // knots
        trk: num(a.track),          // degrees true
        vs: num(a.baro_rate),       // feet per minute
        dst: num(a.dst),            // nautical miles from the query point
        age: num(a.seen),           // seconds since its last message
      }))
      .sort((x, y) => (x.dst ?? 1e9) - (y.dst ?? 1e9));

    const out = { source, at: Date.now(), centre: [lat, lon], radiusNm: nm, aircraft };
    memSet(key, out, 10_000);
    return out;
  },

  /*
   * One aircraft, looked up only when somebody taps it. Enriching all hundred
   * on every refresh would be a hundred requests every ten seconds against a
   * free service, which is how you get blocked and deserve to be.
   *
   * Routes are keyed by callsign, and airlines reuse callsigns across days, so
   * this is usually right and occasionally a stale pairing. The view says
   * "usually" rather than pretending otherwise.
   */
  async '/api/flight'(q) {
    const cs = (q.get('cs') || '').trim().toUpperCase().slice(0, 12);
    const hex = (q.get('hex') || '').trim().toLowerCase().slice(0, 8);
    const okCs = /^[A-Z0-9]{2,12}$/.test(cs), okHex = /^[0-9a-f]{6,8}$/.test(hex);
    if (!okCs && !okHex) {
      const e = new Error('cs or hex is required'); e.status = 400; throw e;
    }
    const [route, frame] = await Promise.all([
      okCs ? soft('route', () => adsbdb(`fr_${cs}`, HOUR,
        `https://api.adsbdb.com/v0/callsign/${cs}`)) : { ok: false },
      okHex ? soft('frame', () => adsbdb(`af_${hex}`, DAY,
        `https://api.adsbdb.com/v0/aircraft/${hex}`)) : { ok: false },
    ]);
    const fr = route.ok ? route.data?.response?.flightroute : null;
    const af = frame.ok ? frame.data?.response?.aircraft : null;
    const place = (x) => (x ? {
      iata: x.iata_code || null,
      name: x.name || null,
      city: x.municipality || null,
      country: x.country_name || null,
    } : null);
    return {
      callsign: fr?.callsign || cs || null,
      airline: fr?.airline?.name || null,
      origin: place(fr?.origin),
      destination: place(fr?.destination),
      aircraft: af ? {
        type: af.type || null,
        icao: af.icao_type || null,
        manufacturer: af.manufacturer || null,
        owner: af.registered_owner || null,
        country: af.registered_owner_country_name || null,
      } : null,
    };
  },

  /*
   * The position only. A CelesTrak TLE used to ride along; nothing read it
   * (both views use `pos`), and its timeouts held this route for the full
   * 8 s deadline (October 18, 2026). Production's satellites panel gets its
   * elements from a snapshot of our own, which is how CelesTrak asks to be used.
   */
  async '/api/iss'() {
    const pos = await soft('pos', () => cachedJSON('iss_pos', 10_000, 'https://api.wheretheiss.at/v1/satellites/25544'));
    return { pos };
  },
};

async function spaceWeather() {
  const hit = memGet('space_all');
  if (hit) return hit;
  const B = 'https://services.swpc.noaa.gov/';
  const [kpNow, kpFc, wind, mag, scales, alerts] = await Promise.all([
    soft('kp_now', () => cachedJSON('kp1m', 5 * MIN, B + 'json/planetary_k_index_1m.json')),
    soft('kp_fc', () => cachedJSON('kpfc', 30 * MIN, B + 'products/noaa-planetary-k-index-forecast.json')),
    soft('wind', () => cachedJSON('sw', 5 * MIN, B + 'products/summary/solar-wind-speed.json')),
    soft('mag', () => cachedJSON('mag', 5 * MIN, B + 'products/summary/solar-wind-mag-field.json')),
    soft('scales', () => cachedJSON('scales', 15 * MIN, B + 'products/noaa-scales.json')),
    soft('alerts', () => cachedJSON('spalerts', 15 * MIN, B + 'products/alerts.json')),
  ]);
  const out = { kpNow, kpFc, wind, mag, scales, alerts, fetched: Date.now() };
  memSet('space_all', out, 5 * MIN);
  return out;
}

/**
 * Collapse the daily archive into per-day-of-year statistics: mean high/low
 * (the "normal"), record high/low with the year they occurred, and mean
 * precipitation. Uses a +/-3 day window so a single freak day doesn't make
 * the normals jagged.
 *
 * The records do NOT use the window: a record belongs to its date. Taken
 * from the window, 313 of the 366 days in one 33-year archive showed a record
 * high set on another date, the worst of them 21 degrees above the highest
 * that date had ever reached.
 */
function reduceClimate(raw) {
  const d = raw?.daily;
  if (!d?.time?.length) return { doy: [], years: 0 };
  const buckets = Array.from({ length: 366 }, () => ({ hi: [], lo: [], pr: [] }));

  for (let i = 0; i < d.time.length; i++) {
    const [y, m, day] = d.time[i].split('-').map(Number);
    const doy = dayOfYear(m, day);
    const hi = d.temperature_2m_max[i], lo = d.temperature_2m_min[i], pr = d.precipitation_sum[i];
    if (hi != null) buckets[doy].hi.push([hi, y]);
    if (lo != null) buckets[doy].lo.push([lo, y]);
    if (pr != null) buckets[doy].pr.push(pr);
  }

  const win = (idx, key) => {
    const out = [];
    for (let k = -3; k <= 3; k++) out.push(...buckets[(idx + k + 366) % 366][key]);
    return out;
  };

  const doy = buckets.map((own, i) => {
    const hi = win(i, 'hi'), lo = win(i, 'lo'), pr = win(i, 'pr');
    if (!hi.length) return null;
    // A date with no reading of its own (February 29 in a short archive) falls
    // back to the window rather than to null: `tmax >= null` is true, so a
    // null record would read as beaten by every forecast.
    const dayHi = own.hi.length ? own.hi : hi, dayLo = own.lo.length ? own.lo : lo;
    const maxHi = dayHi.reduce((a, b) => (b[0] > a[0] ? b : a));
    const minLo = dayLo.length ? dayLo.reduce((a, b) => (b[0] < a[0] ? b : a)) : [null, null];
    return {
      normalHigh: +(hi.reduce((s, v) => s + v[0], 0) / hi.length).toFixed(1),
      normalLow: lo.length ? +(lo.reduce((s, v) => s + v[0], 0) / lo.length).toFixed(1) : null,
      recordHigh: maxHi[0], recordHighYear: maxHi[1],
      recordLow: minLo[0], recordLowYear: minLo[1],
      meanPrecip: +(pr.reduce((s, v) => s + v, 0) / Math.max(1, pr.length)).toFixed(3),
      wetFrac: +(pr.filter((v) => v >= 0.01).length / Math.max(1, pr.length)).toFixed(3),
    };
  });

  // Annual mean-temperature series, for the warming-trend chart.
  const byYear = new Map();
  for (let i = 0; i < d.time.length; i++) {
    const y = +d.time[i].slice(0, 4);
    const mean = d.temperature_2m_mean?.[i];
    if (mean == null) continue;
    if (!byYear.has(y)) byYear.set(y, []);
    byYear.get(y).push(mean);
  }
  const annual = [...byYear.entries()]
    .filter(([, v]) => v.length > 300)
    .map(([y, v]) => ({ year: y, mean: +(v.reduce((s, x) => s + x, 0) / v.length).toFixed(2) }))
    .sort((a, b) => a.year - b.year);

  return {
    doy, annual,
    start: d.time[0], end: d.time.at(-1),
    years: new Set(d.time.map((t) => t.slice(0, 4))).size,
  };
}

const cToF = (c) => (c == null ? null : +(c * 9 / 5 + 32).toFixed(1));

/** Great-circle distance in statute miles. */
function haversineMi(lat1, lon1, lat2, lon2) {
  const R = 3958.7613;
  const toR = Math.PI / 180;
  const dLat = (lat2 - lat1) * toR, dLon = (lon2 - lon1) * toR;
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1 * toR) * Math.cos(lat2 * toR) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

function dayOfYear(m, d) {
  const cum = [0, 31, 60, 91, 121, 152, 182, 213, 244, 274, 305, 335]; // leap-inclusive
  return cum[m - 1] + d - 1;
}

/* ------------------------------------------------------------------ server */

class HttpError extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}

const START = Date.now();

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp',
  '.woff2': 'font/woff2', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
};

/*
 * Which Host names this server answers to.
 *
 * There is no login, and no CORS header, so another site's page cannot read
 * these routes. But a page can point its OWN name at 127.0.0.1 or at a tailnet
 * address ("DNS rebinding"), and then the browser treats this server as that
 * page's own origin and hands it every answer, the home coordinates in
 * /api/config among them. Measured before this check: a request carrying
 * `Host: evil.example` got 200 and the coordinates.
 *
 * Such a request arrives carrying the page's name in Host, which is the one
 * thing it cannot fake. So a name is answered only when it is this machine's:
 * localhost, its hostname (and .local), its tailnet names, and whatever
 * ATMOS_ALLOWED_HOSTS adds (comma separated, for a reverse proxy or a second
 * name). An IP address is always answered: rebinding needs a name. So is a
 * request with no Host at all, which no browser sends.
 */
const OWN_NAMES = new Set();
const ownName = (n) => {
  const name = String(n ?? '').trim().toLowerCase().replace(/\.$/, '');
  if (name) OWN_NAMES.add(name);
};
['localhost', os.hostname(), `${os.hostname()}.local`, ...(process.env.ATMOS_ALLOWED_HOSTS || '').split(',')].forEach(ownName);

/**
 * Whether a raw Host header names this machine. It reads the header itself,
 * never the parsed URL: a request target such as `//localhost/api/config`
 * replaces the host when it is resolved against the base, so the URL would
 * say localhost whatever the header said.
 */
function hostAllowed(header, names) {
  if (header == null || header === '') return true;
  // A bracketed IPv6 address or a bare name, then an optional port, and nothing else.
  const m = /^(\[[0-9a-f:.]+\]|[a-z0-9._-]+)(:\d{1,5})?$/i.exec(String(header));
  if (!m) return false;
  const name = m[1].toLowerCase().replace(/\.$/, '');
  if (name.startsWith('[')) return net.isIPv6(name.slice(1, -1));
  return net.isIPv4(name) || names.has(name);
}

/*
 * The tailnet names come from `tailscale status`, which may not be up yet when
 * this starts at login. So they are read at start and again when a name is
 * turned away, at most once a minute and never with the blocking call: a
 * hostile page could otherwise stall every request for the 2 s it may take.
 * It never throws, because it is awaited above the route's try.
 */
let tailnetAsked = 0, tailnetAsking = null;
function learnTailnetNames() {
  if (tailnetAsking || Date.now() - tailnetAsked < MIN) return tailnetAsking;
  tailnetAsked = Date.now();
  tailnetAsking = new Promise((resolve) => {
    execFile('tailscale', ['status', '--json', '--peers=false'], { timeout: 2000 }, (err, stdout) => {
      try {
        const self = err ? null : JSON.parse(stdout)?.Self;
        if (self) [self.HostName, self.DNSName].forEach(ownName);
      } catch { /* not JSON: the other names still work */ }
      tailnetAsking = null;
      resolve();
    });
  });
  return tailnetAsking;
}

/** One line per refused name, and a cap so a page cannot fill the log with names. */
const refusedHosts = new Set();
function noteRefusedHost(header) {
  if (refusedHosts.size >= 20 || refusedHosts.has(header)) return;
  refusedHosts.add(header);
  console.warn(`[host] refused ${JSON.stringify(String(header).slice(0, 80))}: add the name to ATMOS_ALLOWED_HOSTS if it is yours`);
}

/** Say which route a slow request was: nothing else records it. */
function slowNote(route, t0) {
  const ms = Date.now() - t0;
  if (ms > SLOW_MS) console.warn(`[slow] ${route} ${ms} ms`);
}

const server = http.createServer(async (req, res) => {
  // Before anything else: a refused name gets no route, no file and no purge.
  const host = req.headers.host;
  if (!hostAllowed(host, OWN_NAMES)) {
    await learnTailnetNames();
    if (!hostAllowed(host, OWN_NAMES)) {
      noteRefusedHost(host);
      return send(res, 403, 'host not allowed', 'text/plain');
    }
  }

  /*
   * A request this cannot parse is answered 400, not left unanswered.
   *
   * Both lines throw on input any client can send: decodeURIComponent on a
   * percent escape it cannot decode (`/%E0%A4%A`, `/api/%zz`), new URL on a
   * target such as `//[` or a Host header such as `a b`. They ran above the
   * route's try, so the throw became an unhandled rejection and nothing was
   * ever sent: curl waited out its whole timeout, and a line in the log
   * (`[unhandled] URIError: URI malformed`) was the only trace.
   */
  let url, pathname;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return send(res, 400, 'bad request', 'text/plain');
  }

  if (routes[pathname]) {
    /*
     * Deliberately no Access-Control-Allow-Origin. The portal is served
     * same-origin by this very process, so no cross-origin client exists,
     * and these routes are unauthenticated and reachable from the tailnet.
     * A wildcard would let any page the user happens to open read them —
     * turning a blind request into readable home coordinates.
     */
    const t0 = Date.now();
    try {
      if (url.searchParams.get('fresh') === '1') purgeLiveFeeds();
      const body = await routes[pathname](url.searchParams);
      slowNote(pathname, t0);
      send(res, 200, JSON.stringify(body), 'application/json; charset=utf-8');
    } catch (err) {
      const status = err.status || 502;
      console.error(`[api] ${pathname} -> ${status}: ${err.message}`);
      slowNote(pathname, t0);
      send(res, status, JSON.stringify({ error: err.message }), 'application/json; charset=utf-8');
    }
    return;
  }

  /*
   * Static files, confined to PUBLIC.
   *
   * The containment check compares against PUBLIC + separator, not PUBLIC
   * alone: a bare prefix compare also accepts any sibling whose name merely
   * starts with "public", so a stray `public.bak` next to the web root would
   * silently become world-readable. Note that `..` does reach here — WHATWG
   * URL parsing normalises literal `..` segments away, but a percent-encoded
   * separator survives parsing and becomes a real one at decodeURIComponent.
   */
  let rel = pathname === '/' ? '/index.html' : pathname;
  const file = path.resolve(PUBLIC, '.' + rel);
  if (file !== PUBLIC && !file.startsWith(PUBLIC + path.sep)) {
    return send(res, 403, 'forbidden', 'text/plain');
  }

  try {
    const data = await fs.readFile(file);
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    // The portal is developed live; never let the browser cache app code.
    res.setHeader('Cache-Control', 'no-cache');
    send(res, 200, data, type);
  } catch {
    send(res, 404, 'not found', 'text/plain');
  }
});

function send(res, status, body, type) {
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

server.listen(PORT, HOST, () => {
  learnTailnetNames();
  console.log(`\n  ATMOS//NET online`);
  console.log(`  \x1b[36m→ http://localhost:${PORT}\x1b[0m`);

  const ts = tailscaleName();
  if (ts) console.log(`  \x1b[36m→ http://${ts}:${PORT}  (tailnet)\x1b[0m`);

  for (const [name, ips] of Object.entries(require_nets())) {
    for (const ip of ips) {
      const tag = ip.startsWith('100.') ? 'tailscale' : `LAN ${name}`;
      console.log(`  \x1b[2m→ http://${ip}:${PORT}  (${tag})\x1b[0m`);
    }
  }
  console.log(`  \x1b[2mhome: ${HOME.name}, ${HOME.admin1} (${HOME.latitude}, ${HOME.longitude})\x1b[0m\n`);
});

/** This node's short tailnet name, when Tailscale is up. */
function tailscaleName() {
  try {
    const cp = process.getBuiltinModule('node:child_process');
    const out = cp.execFileSync('tailscale', ['status', '--json'],
      { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] });
    return JSON.parse(out)?.Self?.HostName || null;
  } catch { return null; }
}

function require_nets() {
  try {
    const os = process.getBuiltinModule ? process.getBuiltinModule('node:os') : null;
    if (!os) return {};
    const out = {};
    for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
      const v4 = (addrs || []).filter((a) => a.family === 'IPv4' && !a.internal).map((a) => a.address);
      if (v4.length) out[name] = v4;
    }
    return out;
  } catch { return {}; }
}

process.on('unhandledRejection', (e) => console.error('[unhandled]', e));
