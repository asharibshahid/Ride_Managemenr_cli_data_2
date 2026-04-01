#!/usr/bin/env node
const fs = require('fs');
const path = require('path');

const {
  MASTER_TAB,
  MASTER_HEADERS,
  createSheetsClient,
  getSheetMetadata,
  getSheetId,
  ensureHeaderRow,
  readRows,
  findFirstTrulyEmptyRow,
  getLastUsedRow,
  findRowAfterLastUsed,
  buildRange,
  normalizeRef,
  toCellValue,
  resolveExpiresUtcIso,
  normalizeGoogleError,
} = require('./gsheet_common');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_INPUT = path.join(ROOT, 'output', 'formatted_rows_latest.json');
const MASTER_WIDTH = MASTER_HEADERS.length;

const isDryRunEnabled = (value) => {
  if (typeof value === 'boolean') return value;
  return process.env.DRY_RUN === '1';
};

const pickFirstDefined = (source, keys, fallback = '') => {
  if (!source || typeof source !== 'object') return fallback;
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(source, key)) {
      const value = source[key];
      if (value !== undefined && value !== null) {
        return value;
      }
    }
  }
  return fallback;
};

const mapToMasterRow = (row) => {
  const refer = normalizeRef(pickFirstDefined(row, ['refer']));
  const expiresText = toCellValue(pickFirstDefined(row, ['expires_text', 'expires'], ''));
  const expiresUtcRaw = pickFirstDefined(row, ['expires_utc_iso', 'expires_utc'], '');
  const expiresUtcIso = resolveExpiresUtcIso(expiresUtcRaw, expiresText);

  return [
    refer,
    toCellValue(pickFirstDefined(row, ['day_date'], '')),
    toCellValue(pickFirstDefined(row, ['start_time'], '')),
    toCellValue(pickFirstDefined(row, ['pickup'], '')),
    toCellValue(pickFirstDefined(row, ['drop_off'], '')),
    toCellValue(pickFirstDefined(row, ['distance_miles', 'distance'], '')),
    toCellValue(pickFirstDefined(row, ['est_fare', 'fare'], '')),
    toCellValue(pickFirstDefined(row, ['required_vehicle'], '')),
    expiresText,
    toCellValue(expiresUtcIso),
  ];
};

const loadInputRows = (inputPath) => {
  if (!fs.existsSync(inputPath)) {
    throw new Error(`Input not found: ${inputPath}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
  } catch (error) {
    throw new Error(`Failed to parse JSON input ${inputPath}: ${error.message}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`Input JSON must be an array: ${inputPath}`);
  }
  return parsed;
};

async function main(options = {}) {
  const dryRun = isDryRunEnabled(options.dryRun);
  const inputPath = path.resolve(options.inputPath || DEFAULT_INPUT);

  const rows = loadInputRows(inputPath);
  const { sheets, spreadsheetId } = await createSheetsClient();
  const metadata = await getSheetMetadata(sheets, spreadsheetId);
  getSheetId(metadata, MASTER_TAB);

  await ensureHeaderRow(sheets, spreadsheetId, MASTER_TAB, MASTER_HEADERS, { dryRun });
  const masterValues = await readRows(sheets, spreadsheetId, MASTER_TAB, 'A:J');

  const existingRefs = new Set();
  for (let i = 1; i < masterValues.length; i += 1) {
    const refer = normalizeRef(masterValues[i]?.[0]);
    if (refer) existingRefs.add(refer);
  }

  const toInsert = [];
  let skippedExisting = 0;
  for (const row of rows) {
    const refer = normalizeRef(row?.refer);
    if (!refer) {
      continue;
    }
    if (existingRefs.has(refer)) {
      skippedExisting += 1;
      continue;
    }
    const mapped = mapToMasterRow(row);
    toInsert.push(mapped);
    existingRefs.add(refer);
  }

  const totalRowsBefore = Math.max(1, getLastUsedRow(masterValues, MASTER_WIDTH));
  let firstInsertRow = null;
  let lastInsertRow = null;

  if (toInsert.length > 0) {
    // Preserve append-at-bottom semantics even if there are accidental interior gaps.
    firstInsertRow = Math.max(
      findFirstTrulyEmptyRow(masterValues, MASTER_WIDTH),
      findRowAfterLastUsed(masterValues, MASTER_WIDTH)
    );
    lastInsertRow = firstInsertRow + toInsert.length - 1;
    if (!dryRun) {
      const range = buildRange(MASTER_TAB, 'A', 'J', firstInsertRow, lastInsertRow);
      await sheets.spreadsheets.values.update({
        spreadsheetId,
        range,
        valueInputOption: 'RAW',
        requestBody: { values: toInsert },
      });
    }
  }

  const totalRowsAfter =
    toInsert.length === 0 ? totalRowsBefore : Math.max(totalRowsBefore, lastInsertRow);

  return {
    appended_rows: toInsert.length,
    skipped_existing: skippedExisting,
    total_rows_before: totalRowsBefore,
    total_rows_after: totalRowsAfter,
    first_insert_row: firstInsertRow,
    last_insert_row: lastInsertRow,
    sheet_used: 'GoogleSheet:Master',
  };
}

if (require.main === module) {
  const inputPath = process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_INPUT;
  main({ inputPath })
    .then((metrics) => {
      console.log(JSON.stringify(metrics));
    })
    .catch((error) => {
      console.error(normalizeGoogleError(error, 'append_to_gsheet failed'));
      process.exit(1);
    });
}

module.exports = { main };
