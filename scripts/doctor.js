require('dotenv').config({ path: require('path').resolve(__dirname, '..', '.env') });
const fs = require('fs');
const path = require('path');
const OpenAI = require('openai');
const { ensure } = require('./_env');
const env = ensure(); // load/validate env first

const OUTPUT_DIR = path.resolve(__dirname, '..', 'output');
const CACHE_DIR = path.resolve(__dirname, 'caches');
const SEEN_GLOBAL_PATH = path.join(CACHE_DIR, 'seen_global.json');
const OSRM_BASE = process.env.OSRM_BASE || 'http://localhost:5000';
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || process.env.OPENAI_APIKEY;
const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-4o-mini';

let failures = 0;

const log = (ok, label, detail = '') => {
  const tag = ok ? 'OK' : 'FAIL';
  console.log(`[${tag}] ${label}${detail ? ` - ${detail}` : ''}`);
  if (!ok) failures += 1;
};

const ensureDir = (dir) => fs.mkdirSync(dir, { recursive: true });

const testEnv = () => {
  const hasKey = Boolean(OPENAI_API_KEY);
  log(hasKey, '.env / OPENAI_API_KEY', hasKey ? 'loaded' : 'missing');
};

const testOutputPerms = () => {
  try {
    ensureDir(OUTPUT_DIR);
    const tmp = path.join(OUTPUT_DIR, `.doctor_${Date.now()}.tmp`);
    fs.writeFileSync(tmp, 'ok', 'utf8');
    fs.unlinkSync(tmp);
    log(true, 'output dir', 'read/write ok');
  } catch (err) {
    log(false, 'output dir', err.message);
  }
};

const safeJsonWrite = (filePath, data) => {
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
};

const testSeenGlobal = () => {
  try {
    ensureDir(CACHE_DIR);
    let data;
    try {
      const raw = fs.readFileSync(SEEN_GLOBAL_PATH, 'utf8');
      data = JSON.parse(raw);
      if (!data.references) data.references = {};
    } catch {
      data = { references: {} };
    }
    safeJsonWrite(SEEN_GLOBAL_PATH, data);
    log(true, 'seen_global.json', 'read/write ok');
  } catch (err) {
    log(false, 'seen_global.json', err.message);
  }
};

const testOSRM = async () => {
  const url = `${OSRM_BASE}/route/v1/driving/-0.1278,51.5074;-0.1410,51.5014?overview=false`;
  try {
    const controller = new AbortController();
    const to = setTimeout(() => controller.abort(), 10_000);
    const res = await fetch(url, { signal: controller.signal });
    const body = await res.text();
    clearTimeout(to);
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${body.slice(0, 120)}`);
    const json = JSON.parse(body);
    if (json.code !== 'Ok') throw new Error(`OSRM code ${json.code}`);
    log(true, 'OSRM', 'reachable');
  } catch (err) {
    log(false, 'OSRM', err.message);
  }
};

const testOpenAI = async () => {
  if (!OPENAI_API_KEY) {
    log(false, 'OpenAI', 'OPENAI_API_KEY missing');
    return;
  }
  try {
    const client = new OpenAI({
      apiKey: OPENAI_API_KEY,
      baseURL: process.env.OPENAI_BASE_URL || undefined,
    });
    const resp = await client.models.list({ limit: 1 });
    const first = resp.data?.[0]?.id || 'ok';
    log(true, 'OpenAI', `models reachable (${first})`);
  } catch (err) {
    log(false, 'OpenAI', err.message);
  }
};

// Lightweight health checks (OSRM route + OpenAI models)
async function _checkServices() {
    const keyPrefix = (env.OPENAI_API_KEY || '').slice(0, 8);
    const osrmTestUrl = `${env.OSRM_BASE}/route/v1/driving/13.388860,52.517037;13.397634,52.529407?overview=false`;
    console.log('Doctor: checking OSRM and OpenAI connectivity...');

    // OSRM
    try {
        const res = await fetch(osrmTestUrl);
        if (res.ok) {
            const json = await res.json();
            if (json.routes && json.routes.length) {
                console.log(`OSRM: PASS (${env.OSRM_BASE})`);
            } else {
                console.log(`OSRM: FAIL (no routes) - endpoint: ${env.OSRM_BASE}`);
            }
        } else {
            console.log(`OSRM: FAIL status=${res.status} - endpoint: ${env.OSRM_BASE}`);
        }
    } catch (err) {
        console.log(`OSRM: ERROR - ${err.message} - endpoint: ${env.OSRM_BASE}`);
    }

    // OpenAI (lightweight models list)
    try {
        const openaiUrl = `${env.OPENAI_BASE_URL || 'https://api.openai.com/v1'}/models`;
        const res = await fetch(openaiUrl, {
            headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}` }
        });
        if (res.ok) {
            console.log(`OpenAI: PASS (key_prefix=${keyPrefix})`);
        } else if (res.status === 401) {
            console.log(`OpenAI: FAIL 401 Unauthorized (key_prefix=${keyPrefix}) - check key/project`);
        } else if (res.status === 429) {
            console.log(`OpenAI: FAIL 429 Rate limit / quota (key_prefix=${keyPrefix})`);
        } else {
            console.log(`OpenAI: FAIL status=${res.status} (key_prefix=${keyPrefix})`);
        }
    } catch (err) {
        console.log(`OpenAI: ERROR - ${err.message} (key_prefix=${keyPrefix})`);
    }
}

if (require.main === module) {
    // run doctor checks when executed directly
    (async () => {
        try {
            await _checkServices();
        } catch (err) {
            console.error('Doctor: unexpected error', err.message);
            process.exit(1);
        }
    })();
}

async function main() {
  testEnv();
  testOutputPerms();
  testSeenGlobal();
  await testOSRM();
  await testOpenAI();
  if (failures) {
    process.exitCode = 1;
    console.log(`Doctor finished with ${failures} issue(s).`);
  } else {
    console.log('Doctor finished: all checks passed.');
  }
}

main();
