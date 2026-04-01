#!/usr/bin/env node
const fs = require('fs');
const path = require('path');

const { main: appendToGsheet } = require('./append_to_gsheet');
const { main: cleanupExpiredGsheet } = require('./cleanup_expired_gsheet');

const ROOT = path.resolve(__dirname, '..');
const INPUT_PATH = path.join(ROOT, 'output', 'formatted_rows_latest.json');

const isDryRunEnabled = () => process.env.DRY_RUN === '1';

function readInputRows(inputPath) {
  if (!fs.existsSync(inputPath)) {
    throw new Error(`Missing input file: ${inputPath}`);
  }
  const raw = fs.readFileSync(inputPath, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Failed to parse ${inputPath}: ${error.message}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`${inputPath} must contain a JSON array`);
  }
  return parsed;
}

async function main() {
  const rows = readInputRows(INPUT_PATH);
  const dryRun = isDryRunEnabled();

  console.log(
    `[test] Input rows ready from ${path.relative(process.cwd(), INPUT_PATH)}: ${rows.length}`
  );
  if (dryRun) {
    console.log('[test] DRY_RUN=1 enabled. No rows will be written, archived, or deleted.');
  }

  const appendMetrics = await appendToGsheet({
    inputPath: INPUT_PATH,
    dryRun,
  });
  console.log(JSON.stringify({ step: 'append_to_gsheet', ...appendMetrics }));

  const cleanupMetrics = await cleanupExpiredGsheet({ dryRun });
  console.log(JSON.stringify({ step: 'cleanup_expired_gsheet', ...cleanupMetrics }));

  console.log('Google Sheets roundtrip test completed successfully.');
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[test] FAILED: ${error.message}`);
    process.exit(1);
  });
}

module.exports = { main };
