#!/usr/bin/env node
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUTPUT_DIR = path.join(ROOT, 'output');
const CACHE_DIR = path.join(ROOT, 'scripts', 'caches');
const SEEN_PATH = path.join(CACHE_DIR, 'seen_global.json');
const GEO_PATH = path.join(CACHE_DIR, 'geocode_cache.json');
const STORAGE_STATE = path.join(ROOT, 'storageState.json');

const args = process.argv.slice(2);
const keepGeocode = args.includes('--keep-geocode');
const keepSession = args.includes('--keep-session'); // default already keeps, flag retained for clarity

const requireInsideRoot = (targetPath) => {
  const rel = path.relative(ROOT, targetPath);
  if (rel.startsWith('..') || path.isAbsolute(rel) && !targetPath.startsWith(ROOT)) {
    throw new Error(`Refusing to operate outside project root: ${targetPath}`);
  }
};

const ensureDir = (dir) => fs.mkdirSync(dir, { recursive: true });

const deleteAllFiles = (dir) => {
  if (!fs.existsSync(dir)) return 0;
  let count = 0;
  for (const entry of fs.readdirSync(dir)) {
    const full = path.join(dir, entry);
    requireInsideRoot(full);
    const stat = fs.lstatSync(full);
    if (stat.isDirectory()) {
      count += deleteAllFiles(full);
      fs.rmdirSync(full, { recursive: true });
    } else {
      fs.unlinkSync(full);
      count += 1;
    }
  }
  return count;
};

const writeJson = (p, obj) => {
  ensureDir(path.dirname(p));
  fs.writeFileSync(p, JSON.stringify(obj, null, 2), 'utf8');
};

function main() {
  requireInsideRoot(OUTPUT_DIR);
  requireInsideRoot(CACHE_DIR);

  ensureDir(OUTPUT_DIR);
  ensureDir(CACHE_DIR);

  const deleted = deleteAllFiles(OUTPUT_DIR);

  let resetSeen = false;
  let resetGeocode = false;

  writeJson(SEEN_PATH, { references: {} });
  resetSeen = true;

  if (!keepGeocode) {
    writeJson(GEO_PATH, {});
    resetGeocode = true;
  } else if (!fs.existsSync(GEO_PATH)) {
    writeJson(GEO_PATH, {});
  }

  // Ensure storageState.json kept (noop)
  if (!keepSession && !fs.existsSync(STORAGE_STATE)) {
    // nothing to do, but ensure path is inside root
    requireInsideRoot(STORAGE_STATE);
  }

  const summary = {
    deleted_files_count: deleted,
    reset_seen_global: resetSeen,
    reset_geocode_cache: resetGeocode,
    kept_storage_state: fs.existsSync(STORAGE_STATE),
  };
  console.log(JSON.stringify(summary, null, 2));
}

main();
