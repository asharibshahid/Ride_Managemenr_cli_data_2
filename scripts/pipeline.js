// IMPORTANT: load/validate env at the top of the process
const { ensure } = require('./_env');
ensure();

require('dotenv').config({ path: require('path').resolve(__dirname, '..', '.env') });
const { spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const { markSeen } = require('./enrich_osrm');

const OUTPUT_DIR = path.resolve(__dirname, '..', 'output');
const LOG_PATH = path.join(OUTPUT_DIR, 'scrape.log');
const PIPELINE_LOCK_PATH = path.join(OUTPUT_DIR, '.pipeline.lock');
const PIPELINE_LOCK_STALE_MS = 2 * 60 * 60 * 1000; // 2 hours

const pad2 = (n) => String(n).padStart(2, '0');

const ensureOutputDir = () => fs.mkdirSync(OUTPUT_DIR, { recursive: true });

const appendLogLine = (line) => {
  ensureOutputDir();
  fs.appendFileSync(LOG_PATH, `${line}\n`, 'utf8');
};

const acquirePipelineLock = () => {
  ensureOutputDir();
  if (fs.existsSync(PIPELINE_LOCK_PATH)) {
    const stats = fs.statSync(PIPELINE_LOCK_PATH);
    const age = Date.now() - stats.mtimeMs;
    if (age > PIPELINE_LOCK_STALE_MS) {
      fs.unlinkSync(PIPELINE_LOCK_PATH);
    } else {
      appendLogLine(`${new Date().toISOString()} | pipeline=skip | reason=pipeline_lock_active`);
      console.log('Pipeline lock active; skipping.');
      return false;
    }
  }
  const payload = {
    pid: process.pid,
    started_at_utc: new Date().toISOString(),
    cwd: process.cwd(),
  };
  fs.writeFileSync(PIPELINE_LOCK_PATH, JSON.stringify(payload));
  return true;
};

const releasePipelineLock = () => {
  try {
    if (fs.existsSync(PIPELINE_LOCK_PATH)) {
      fs.unlinkSync(PIPELINE_LOCK_PATH);
    }
  } catch {
    // noop
  }
};

const parseLastJson = (text) => {
  if (!text) return null;
  const lines = text.trim().split(/\r?\n/).reverse();
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      return JSON.parse(trimmed);
    } catch {
      /* continue */
    }
  }
  return null;
};

const run = (cmd, args, opts = {}) => {
  const proc = spawnSync(cmd, args, {
    stdio: ['inherit', 'pipe', 'pipe'],
    encoding: 'utf-8',
    ...opts,
  });
  return { code: proc.status, stdout: proc.stdout || '', stderr: proc.stderr || '' };
};

async function main() {
  ensureOutputDir();
  if (!acquirePipelineLock()) {
    return;
  }

  let exitCode = 0;
  const summary = {
    started_at_utc: new Date().toISOString(),
    finished_at_utc: null,
    duration_seconds: null,
    scraped_total: 0,
    scrape_duplicates: 0,
    scraped_loaded_x_of_y: null,
    new_unseen: 0,
    geocode_new: 0,
    geocode_cached: 0,
    geocode_failed: 0,
    osrm_success: 0,
    osrm_failed: 0,
    openai_rows_formatted: 0,
    master_appended_rows: 0,
    master_skipped_existing: 0,
    archived_rows: 0,
    status: 'fail',
    error_message: null,
  };

  try {
    const rawPathFallback = () => {
      const p = path.join(OUTPUT_DIR, 'raw_cards_latest.json');
      return fs.existsSync(p) ? p : null;
    };
    let metricsFromScrape = {};

    // 1) scrape
    console.log('--- Step 1: scrape_all_cards ---');
    let res = run('node', [path.join(__dirname, 'scrape_all_cards.js')]);
    metricsFromScrape = parseLastJson(res.stdout) || {};
    if (res.code !== 0) {
      console.error(res.stderr);
      throw new Error(`SCRAPE_FAILED:${res.code}`);
    }
    summary.scraped_total = metricsFromScrape.cardsFound || metricsFromScrape.scraped_total || 0;
    summary.scrape_duplicates = metricsFromScrape.scrape_duplicates || metricsFromScrape.duplicates || 0;
    summary.scraped_loaded_x_of_y =
      metricsFromScrape.loadedStatus || metricsFromScrape.scraped_loaded_x_of_y || null;

    const rawPath = rawPathFallback();
    if (!rawPath) {
      console.error('No raw_cards file found after scrape.');
      throw new Error('NO_RAW_FILE');
    }
    if (!summary.scraped_total) {
      try {
        const rawCards = JSON.parse(fs.readFileSync(rawPath, 'utf-8'));
        summary.scraped_total = Array.isArray(rawCards) ? rawCards.length : 0;
      } catch {
        summary.scraped_total = 0;
      }
    }

    // 2) enrich
    console.log('--- Step 2: enrich_osrm ---');
    res = run('node', [path.join(__dirname, 'enrich_osrm.js'), '--input', rawPath, '--output', path.join(OUTPUT_DIR, 'enriched_new_latest.json')]);
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.code !== 0) {
      console.error(res.stderr);
      throw new Error(`ENRICH_FAILED:${res.code}`);
    }

    const enrichedPath = path.join(OUTPUT_DIR, 'enriched_new_latest.json');
    const enriched = JSON.parse(fs.readFileSync(enrichedPath, 'utf-8'));
    const enrichMetrics = parseLastJson(res.stdout) || {};
    const newCount = enriched.length;
    console.log(`Enriched new jobs: ${newCount}`);
    const computedEnrich = {
      new_unseen: newCount,
      geocode_failed: enriched.filter((c) => c.geocode_failed).length,
      osrm_success: enriched.filter((c) => c.distance_source === 'osrm').length,
      osrm_failed: enriched.filter((c) => c.distance_source && c.distance_source.startsWith('missing')).length,
    };
    summary.new_unseen = enrichMetrics.new_unseen ?? computedEnrich.new_unseen;
    summary.geocode_new = enrichMetrics.geocode_new ?? 0;
    summary.geocode_failed = enrichMetrics.geocode_failed ?? computedEnrich.geocode_failed;
    const cachedFallback =
      enriched.length - summary.geocode_failed - summary.geocode_new >= 0
        ? enriched.length - summary.geocode_failed - summary.geocode_new
        : 0;
    summary.geocode_cached = enrichMetrics.geocode_cached ?? cachedFallback;
    summary.osrm_success = enrichMetrics.osrm_success ?? computedEnrich.osrm_success;
    summary.osrm_failed = enrichMetrics.osrm_failed ?? computedEnrich.osrm_failed;

    // 3) if no new jobs, cleanup expired and exit success
    console.log('--- Step 3: zero-new shortcut ---');
    const cleanupScript = path.join(__dirname, 'cleanup_expired_gsheet.js');
    if (newCount === 0) {
      const cleanRes = run('node', [cleanupScript]);
      if (cleanRes.stdout) process.stdout.write(cleanRes.stdout);
      let archivedCount = 0;
      const cleanMetrics = parseLastJson(cleanRes.stdout) || {};
      archivedCount = cleanMetrics.archived_rows || 0;
      summary.archived_rows = archivedCount;
      if (cleanRes.code !== 0) {
        console.error(cleanRes.stderr);
        throw new Error(`CLEANUP_FAILED:${cleanRes.code}`);
      }
      appendLogLine(
        `${new Date().toISOString()} | pipeline=ok | raw=${rawPath} | new=0 | formatted=0 | appended=0 | archived=${archivedCount} | errors=0`
      );
      console.log('No new jobs; cleanup done.');
      summary.scraped_total =
        summary.scraped_total ||
        metricsFromScrape.cardsFound ||
        metricsFromScrape.scraped_total ||
        0;
      summary.scraped_loaded_x_of_y =
        summary.scraped_loaded_x_of_y ||
        metricsFromScrape.loadedStatus ||
        metricsFromScrape.scraped_loaded_x_of_y ||
        null;
      summary.status = 'success';
      return;
    }

    // 4) format via OpenAI
    console.log('--- Step 4: format_openai ---');
    const formattedPath = path.join(OUTPUT_DIR, 'formatted_rows_latest.json');
    res = run('node', [
      path.join(__dirname, 'format_openai.js'),
      '--input',
      enrichedPath,
      '--output',
      formattedPath,
    ]);
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.code !== 0) {
      console.error(res.stderr);
      throw new Error(`FORMAT_FAILED:${res.code}`);
    }
    const formatted = JSON.parse(fs.readFileSync(formattedPath, 'utf-8'));
    const fmtMetrics = parseLastJson(res.stdout) || {};
    summary.openai_rows_formatted = fmtMetrics.openai_rows_formatted ?? formatted.length;

    // 5) append to master
    console.log('--- Step 5: append_to_master ---');
    const appendScript = path.join(__dirname, 'append_to_gsheet.js');
    const appendRes = run('node', [appendScript, formattedPath]);
    if (appendRes.stdout) process.stdout.write(appendRes.stdout);
    if (appendRes.code !== 0) {
      console.error(appendRes.stderr);
      throw new Error(`APPEND_FAILED:${appendRes.code}`);
    }
    let appendedCount = 0;
    let totalRows = 0;
    const appendMetrics = parseLastJson(appendRes.stdout) || {};
    appendedCount = appendMetrics.appended_rows || 0;
    totalRows = appendMetrics.total_rows_after || appendMetrics.total_rows || 0;
    summary.master_appended_rows = appendedCount;
    summary.master_skipped_existing = appendMetrics.skipped_existing || 0;

    if (appendedCount > 0 && totalRows <= 1) {
      throw new Error('MASTER_EMPTY');
    }

    // 6) mark seen now that append succeeded
    const refs = formatted.map((r) => r.refer).filter(Boolean);
    markSeen(refs);

    // 7) cleanup expired
    console.log('--- Step 6: cleanup_expired ---');
    const cleanRes = run('node', [cleanupScript]);
    if (cleanRes.stdout) process.stdout.write(cleanRes.stdout);
    let archivedCount = 0;
    const cleanMetrics = parseLastJson(cleanRes.stdout) || {};
    archivedCount = cleanMetrics.archived_rows || 0;
    summary.archived_rows = archivedCount;
    if (cleanRes.code !== 0) {
      console.error(cleanRes.stderr);
      throw new Error(`CLEANUP_FAILED:${cleanRes.code}`);
    }

    summary.scraped_total =
      summary.scraped_total ||
      metricsFromScrape.cardsFound ||
      metricsFromScrape.scraped_total ||
      0;
    summary.scraped_loaded_x_of_y =
      summary.scraped_loaded_x_of_y ||
      metricsFromScrape.loadedStatus ||
      metricsFromScrape.scraped_loaded_x_of_y ||
      null;
    summary.status = 'success';

    appendLogLine(
      `${new Date().toISOString()} | pipeline=ok | raw=${path.basename(
        rawPath
      )} | new=${newCount} | formatted=${formatted.length} | appended=${appendedCount} | archived=${archivedCount} | errors=0`
    );

    console.log('Pipeline completed successfully.');
  } catch (err) {
    exitCode = exitCode || 1;
    summary.status = 'fail';
    summary.error_message = err?.message || String(err);
  } finally {
    summary.finished_at_utc = new Date().toISOString();
    summary.duration_seconds =
      (new Date(summary.finished_at_utc).getTime() - new Date(summary.started_at_utc).getTime()) /
      1000;
    try {
      fs.writeFileSync(path.join(OUTPUT_DIR, 'run_summary.json'), JSON.stringify(summary, null, 2));
      fs.appendFileSync(path.join(OUTPUT_DIR, 'run.log'), `${JSON.stringify(summary)}\n`, 'utf8');
    } catch (err) {
      console.error(`Failed to write run summary: ${err.message}`);
    }
    releasePipelineLock();
    process.exit(exitCode);
  }
}

main().catch((err) => {
  console.error(err);
  appendLogLine(`${new Date().toISOString()} | pipeline=fail | step=unknown | errors=${err.message}`);
  process.exit(1);
});
