const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

// Paths and endpoints
const OUTPUT_DIR = path.resolve(__dirname, '..', 'output');
const CACHE_DIR = path.resolve(__dirname, 'caches');
const GEOCODE_CACHE_PATH = path.join(CACHE_DIR, 'geocode_cache.json');
const SEEN_GLOBAL_PATH = path.join(CACHE_DIR, 'seen_global.json');
const LOG_PATH = path.join(OUTPUT_DIR, 'scrape.log');
const OSRM_BASE = process.env.OSRM_BASE || 'https://router.project-osrm.org';
const NOMINATIM_BASE =
  process.env.NOMINATIM_BASE || 'https://nominatim.openstreetmap.org/search';

// Tunables
const GEOCODE_THROTTLE_MS = 1_000; // 1 request per second
const REQUEST_TIMEOUT_MS = 30_000;

const log = (level, message) => {
  const stamp = new Date().toISOString();
  console.log(`[${level.toUpperCase()}] ${stamp} ${message}`);
};

const ensureDirs = () => {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  fs.mkdirSync(CACHE_DIR, { recursive: true });
};

const safeJsonWrite = (filePath, data) => {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
};

const loadJson = (filePath, fallback) => {
  try {
    if (!fs.existsSync(filePath)) {
      safeJsonWrite(filePath, fallback);
      return fallback;
    }
    const raw = fs.readFileSync(filePath, 'utf-8');
    return JSON.parse(raw);
  } catch (err) {
    log('warn', `Failed to read ${filePath}; resetting. ${err.message}`);
    safeJsonWrite(filePath, fallback);
    return fallback;
  }
};
const saveJson = safeJsonWrite;

const pad2 = (n) => String(n).padStart(2, '0');

const enrichedFilename = () => path.join(OUTPUT_DIR, 'enriched_new_latest.json');

const findLatestRawFile = () => {
  const p = path.join(OUTPUT_DIR, 'raw_cards_latest.json');
  return fs.existsSync(p) ? p : null;
};

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

const fetchJson = async (url, label) => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'User-Agent': 'ots-enrich-script/1.0 (+https://suppliers.ots-system.net/)' },
      signal: controller.signal,
    });
    const body = await res.text();
    let json;
    try {
      json = body ? JSON.parse(body) : {};
    } catch (err) {
      throw new Error(`${label} invalid JSON (status ${res.status}): ${body.slice(0, 200)}`);
    }
    if (!res.ok) {
      throw new Error(`${label} HTTP ${res.status}: ${body.slice(0, 200)}`);
    }
    return { json, status: res.status, body };
  } catch (err) {
    throw new Error(`${label} fetch failed: ${err.message}`);
  } finally {
    clearTimeout(timeout);
  }
};

let lastGeocodeTs = 0;
const geocode = async (query, cache) => {
  if (!query) return null;
  if (cache[query]) return { ...cache[query], cached: true };

  const now = Date.now();
  const wait = lastGeocodeTs + GEOCODE_THROTTLE_MS - now;
  if (wait > 0) {
    await sleep(wait);
  }
  lastGeocodeTs = Date.now();

  const url = `${NOMINATIM_BASE}?q=${encodeURIComponent(query)}&format=json&limit=1`;
  try {
    const { json } = await fetchJson(url, 'Geocode');
    if (!Array.isArray(json) || json.length === 0) return null;
    const best = json[0];
    const result = {
      lat: Number(best.lat),
      lon: Number(best.lon),
      display_name: best.display_name,
    };
    cache[query] = result;
    return { ...result, cached: false };
  } catch (err) {
    log('warn', `Geocode failed for "${query}": ${err.message}`);
    return null;
  }
};

const OSRM_BACKOFF_MS = [250, 500, 1000];
const osrmRoute = async (from, to) => {
  const url = `${OSRM_BASE}/route/v1/driving/${from.lon},${from.lat};${to.lon},${to.lat}?overview=false`;
  for (let i = 0; i < OSRM_BACKOFF_MS.length; i += 1) {
    const attempt = i + 1;
    try {
      const { json, body } = await fetchJson(url, 'OSRM');
      if (!json || json.code !== 'Ok' || !json.routes || !json.routes[0]) {
        throw new Error(`OSRM error code=${json && json.code ? json.code : 'unknown'} body=${String(body).slice(0, 200)}`);
      }
      const route = json.routes[0];
      return {
        distance_meters: route.distance,
        duration_seconds: route.duration,
      };
    } catch (err) {
      const backoff = OSRM_BACKOFF_MS[i];
      log('warn', `OSRM attempt ${attempt} failed: ${err.message}${backoff ? `; retrying in ${backoff}ms` : ''} (url=${url})`);
      if (!backoff) throw err;
      await sleep(backoff);
    }
  }
  throw new Error('OSRM attempts exhausted');
};

const rateByVehicle = (vehicle) => {
  const normalized = (vehicle || '').toLowerCase();
  if (normalized.includes('exec people carrier')) return 2.0;
  if (normalized.includes('8 seater')) return 1.75;
  if (normalized.includes('minibus')) return 1.75;
  if (normalized.includes('executive car')) return 1.5;
  if (normalized.includes('people carrier')) return 1.5;
  if (normalized.includes('estate')) return 1.35;
  if (normalized.includes('mpv')) return 1.55;
  return 1.25; // Saloon / default
};

const enrichJob = async (card, caches, counters) => {
  const pickupQuery = card.pickup_text || '';
  const dropoffQuery = card.dropoff_text || '';
  let pickupGeo = null;
  let dropoffGeo = null;
  let geocode_failed = false;

  pickupGeo = await geocode(pickupQuery, caches.geocodeCache);
  if (pickupGeo) {
    counters.geocodeHits += pickupGeo.cached ? 1 : 0;
    counters.geocodeNew += pickupGeo.cached ? 0 : 1;
  }

  dropoffGeo = await geocode(dropoffQuery, caches.geocodeCache);
  if (dropoffGeo) {
    counters.geocodeHits += dropoffGeo.cached ? 1 : 0;
    counters.geocodeNew += dropoffGeo.cached ? 0 : 1;
  }

  if (!pickupGeo || !dropoffGeo) {
    geocode_failed = true;
  }

  let distance_meters = null;
  let distance_miles = null;
  let duration_seconds = null;
  let travel_minutes = null;
  let est_fare = null;
  let distance_source = 'missing';
  let fare_source = null;

  if (!geocode_failed) {
    try {
      const route = await osrmRoute(pickupGeo, dropoffGeo);
      distance_meters = route.distance_meters;
      duration_seconds = route.duration_seconds;
      distance_miles = distance_meters / 1609.344;
      travel_minutes = Math.round(duration_seconds / 60);
      const rate = rateByVehicle(card.vehicle_text);
      est_fare = Math.round(distance_miles * rate * 100) / 100;
      distance_source = 'osrm';
      fare_source = 'formula';
      counters.osrmSuccess += 1;
    } catch (err) {
      counters.osrmFailed += 1;
      distance_source = 'missing_osrm';
      log('warn', `OSRM failed for ${card.reference || 'unknown'}: ${err.message}`);
    }
  }

  return {
    ...card,
    pickup_lat: pickupGeo ? pickupGeo.lat : null,
    pickup_lon: pickupGeo ? pickupGeo.lon : null,
    dropoff_lat: dropoffGeo ? dropoffGeo.lat : null,
    dropoff_lon: dropoffGeo ? dropoffGeo.lon : null,
    geocode_failed,
    distance_meters,
    distance_miles,
    duration_seconds,
    travel_minutes,
    est_fare,
    distance_source,
    fare_source,
  };
};

const loadSeenGlobal = () => {
  const fallback = { references: {} };
  let data = fallback;
  try {
    if (!fs.existsSync(SEEN_GLOBAL_PATH)) {
      saveJson(SEEN_GLOBAL_PATH, fallback);
      return fallback;
    }
    const raw = fs.readFileSync(SEEN_GLOBAL_PATH, 'utf-8');
    data = JSON.parse(raw);
  } catch (err) {
    log('warn', `seen_global.json invalid or unreadable; resetting. ${err.message}`);
    saveJson(SEEN_GLOBAL_PATH, fallback);
    data = fallback;
  }
  if (!data.references) data.references = {};
  return data;
};

const markSeen = (references) => {
  const seenGlobal = loadSeenGlobal();
  const now = new Date().toISOString();
  references.forEach((ref) => {
    if (!seenGlobal.references[ref]) {
      seenGlobal.references[ref] = { first_seen: now, last_seen: now };
    } else {
      seenGlobal.references[ref].last_seen = now;
    }
  });
  saveJson(SEEN_GLOBAL_PATH, seenGlobal);
};

const appendLogLine = (line) => {
  ensureDirs();
  fs.appendFileSync(LOG_PATH, `${line}\n`, 'utf8');
};

async function main() {
  ensureDirs();

  const args = process.argv.slice(2);
  const inputArgIndex = args.indexOf('--input');
  const outputArgIndex = args.indexOf('--output');

  let inputPath =
    inputArgIndex !== -1 && args[inputArgIndex + 1] ? args[inputArgIndex + 1] : null;
  if (!inputPath) {
    inputPath = findLatestRawFile();
  }
  if (!inputPath) {
    log('error', 'No input file provided and no raw_cards file found in output/.');
    appendLogLine(
      `${new Date().toISOString()} | raw=0 | new=0 | enriched=0 | errors=NO_INPUT_FILE`
    );
    process.exitCode = 1;
    return;
  }

  if (!fs.existsSync(inputPath)) {
    log('error', `Input file not found: ${inputPath}`);
    appendLogLine(
      `${new Date().toISOString()} | raw=0 | new=0 | enriched=0 | errors=INPUT_NOT_FOUND`
    );
    process.exitCode = 1;
    return;
  }

  const outputPath =
    outputArgIndex !== -1 && args[outputArgIndex + 1]
      ? args[outputArgIndex + 1]
      : enrichedFilename();

  log('info', `Input: ${inputPath}`);
  log('info', `Output: ${outputPath}`);

  const rawCards = loadJson(inputPath, []);
  if (!Array.isArray(rawCards)) {
    log('error', 'Input file is not an array.');
    appendLogLine(
      `${new Date().toISOString()} | raw=0 | new=0 | enriched=0 | errors=INVALID_INPUT_FORMAT`
    );
    process.exitCode = 1;
    return;
  }

  const seenGlobal = loadSeenGlobal();
  const geocodeCache = loadJson(GEOCODE_CACHE_PATH, {});

  const newCards = rawCards.filter(
    (c) => c.reference && !seenGlobal.references[c.reference]
  );

  log('info', `Raw cards: ${rawCards.length}; new unseen: ${newCards.length}`);

  const counters = {
    geocodeHits: 0,
    geocodeNew: 0,
    geocodeFailed: 0,
    osrmSuccess: 0,
    osrmFailed: 0,
  };

  const caches = { geocodeCache };
  const enriched = [];

  for (const card of newCards) {
    // eslint-disable-next-line no-await-in-loop
    const e = await enrichJob(card, caches, counters);
    if (e.geocode_failed) counters.geocodeFailed += 1;
    enriched.push(e);
  }

  saveJson(GEOCODE_CACHE_PATH, geocodeCache);
  saveJson(outputPath, enriched);

  appendLogLine(
    `${new Date().toISOString()} | raw=${rawCards.length} | new=${newCards.length} | enriched=${enriched.length} | geocode_hits=${counters.geocodeHits} | geocode_new=${counters.geocodeNew} | geocode_failed=${counters.geocodeFailed} | osrm_success=${counters.osrmSuccess} | osrm_failed=${counters.osrmFailed} | errors=0`
  );

  log(
    'success',
    `Enriched ${enriched.length} new cards. Geocode new=${counters.geocodeNew}, cached=${counters.geocodeHits}. OSRM success=${counters.osrmSuccess}, failed=${counters.osrmFailed}`
  );

  console.log(
    JSON.stringify(
      {
        new_unseen: newCards.length,
        geocode_new: counters.geocodeNew,
        geocode_cached: counters.geocodeHits,
        geocode_failed: counters.geocodeFailed,
        osrm_success: counters.osrmSuccess,
        osrm_failed: counters.osrmFailed,
        enriched_file: outputPath,
      },
      null,
      2
    )
  );
}

if (require.main === module) {
  main().catch((err) => {
    log('error', `Fatal: ${err.message}`);
    appendLogLine(
      `${new Date().toISOString()} | raw=0 | new=0 | enriched=0 | errors=${err.message}`
    );
    process.exitCode = 1;
  });
} else {
  module.exports = { markSeen, loadSeenGlobal };
}
