#!/usr/bin/env node
const {
  MASTER_TAB,
  ARCHIVE_TAB,
  MASTER_HEADERS,
  ARCHIVE_HEADERS,
  createSheetsClient,
  getSheetMetadata,
  getSheetId,
  ensureHeaderRow,
  readRows,
  findRowAfterLastUsed,
  buildRange,
  toCellValue,
  isBlankRow,
  parseUtcIsoToDate,
  parseUkExpiresTextToUtcDate,
  normalizeGoogleError,
} = require('./gsheet_common');

const MASTER_WIDTH = MASTER_HEADERS.length;
const ARCHIVE_WIDTH = ARCHIVE_HEADERS.length;
const EXPIRE_GRACE_MS = 5 * 60 * 1000;

const isDryRunEnabled = (value) => {
  if (typeof value === 'boolean') return value;
  return process.env.DRY_RUN === '1';
};

const padRow = (row, width) => {
  const out = [];
  for (let i = 0; i < width; i += 1) {
    out.push(toCellValue(row?.[i] ?? ''));
  }
  return out;
};

const resolveExpiryDate = (row) => {
  const expiresUtcRaw = row?.[9];
  const fromUtc = parseUtcIsoToDate(expiresUtcRaw);
  if (fromUtc) return fromUtc;
  const expiresText = row?.[8];
  return parseUkExpiresTextToUtcDate(expiresText);
};

async function main(options = {}) {
  const dryRun = isDryRunEnabled(options.dryRun);
  const nowUtc = options.nowUtc ? new Date(options.nowUtc) : new Date();
  if (Number.isNaN(nowUtc.getTime())) {
    throw new Error(`Invalid nowUtc value: ${options.nowUtc}`);
  }
  const archivedAtIso = nowUtc.toISOString();

  const { sheets, spreadsheetId } = await createSheetsClient();
  const metadata = await getSheetMetadata(sheets, spreadsheetId);
  const masterSheetId = getSheetId(metadata, MASTER_TAB);
  getSheetId(metadata, ARCHIVE_TAB);

  await ensureHeaderRow(sheets, spreadsheetId, MASTER_TAB, MASTER_HEADERS, { dryRun });
  await ensureHeaderRow(sheets, spreadsheetId, ARCHIVE_TAB, ARCHIVE_HEADERS, { dryRun });

  const masterRows = await readRows(sheets, spreadsheetId, MASTER_TAB, 'A:J');
  const expiredEntries = [];

  for (let rowIdx = 1; rowIdx < masterRows.length; rowIdx += 1) {
    const row = masterRows[rowIdx] || [];
    if (isBlankRow(row, MASTER_WIDTH)) {
      continue;
    }
    const expiresUtc = resolveExpiryDate(row);
    if (!expiresUtc) {
      continue;
    }
    if (nowUtc.getTime() > expiresUtc.getTime() + EXPIRE_GRACE_MS) {
      expiredEntries.push({
        rowNumber: rowIdx + 1,
        archiveValues: [...padRow(row, MASTER_WIDTH), archivedAtIso],
      });
    }
  }

  if (expiredEntries.length > 0 && !dryRun) {
    const archiveRows = await readRows(sheets, spreadsheetId, ARCHIVE_TAB, 'A:K');
    const startRow = findRowAfterLastUsed(archiveRows, ARCHIVE_WIDTH);
    const endRow = startRow + expiredEntries.length - 1;
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: buildRange(ARCHIVE_TAB, 'A', 'K', startRow, endRow),
      valueInputOption: 'RAW',
      requestBody: {
        values: expiredEntries.map((entry) => entry.archiveValues),
      },
    });

    const requests = expiredEntries
      .slice()
      .sort((a, b) => b.rowNumber - a.rowNumber)
      .map((entry) => ({
        deleteDimension: {
          range: {
            sheetId: masterSheetId,
            dimension: 'ROWS',
            startIndex: entry.rowNumber - 1,
            endIndex: entry.rowNumber,
          },
        },
      }));

    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: { requests },
    });
  }

  return { archived_rows: expiredEntries.length };
}

if (require.main === module) {
  main()
    .then((metrics) => {
      console.log(JSON.stringify(metrics));
    })
    .catch((error) => {
      console.error(normalizeGoogleError(error, 'cleanup_expired_gsheet failed'));
      process.exit(1);
    });
}

module.exports = { main };
