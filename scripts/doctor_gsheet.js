#!/usr/bin/env node
const fs = require('fs');
const path = require('path');

const {
  CREDENTIALS_PATH,
  SPREADSHEET_ID,
  MASTER_TAB,
  ARCHIVE_TAB,
  assertCredentialsFile,
  createSheetsClient,
  getSheetMetadata,
  getSheetId,
  normalizeGoogleError,
} = require('./gsheet_common');

async function main() {
  const credentialsPath = assertCredentialsFile();
  let serviceAccountEmail = null;
  try {
    const raw = JSON.parse(fs.readFileSync(credentialsPath, 'utf8'));
    serviceAccountEmail = raw.client_email || null;
  } catch (error) {
    throw new Error(`Failed to read credentials.json: ${error.message}`);
  }

  const { sheets, spreadsheetId } = await createSheetsClient();
  const metadata = await getSheetMetadata(sheets, spreadsheetId);
  getSheetId(metadata, MASTER_TAB);
  getSheetId(metadata, ARCHIVE_TAB);

  const result = {
    ok: true,
    credentials_path: path.relative(process.cwd(), CREDENTIALS_PATH) || 'credentials.json',
    spreadsheet_id: SPREADSHEET_ID,
    connected_spreadsheet_id: metadata.spreadsheetId,
    service_account_email: serviceAccountEmail,
    required_tabs: [MASTER_TAB, ARCHIVE_TAB],
    tabs_found: metadata.titles || [],
  };

  console.log('[OK] credentials.json loaded');
  console.log(`[OK] Google Sheets API access verified for spreadsheet ${SPREADSHEET_ID}`);
  console.log(`[OK] Required tabs found: ${MASTER_TAB}, ${ARCHIVE_TAB}`);
  console.log(JSON.stringify(result, null, 2));
  return result;
}

if (require.main === module) {
  main().catch((error) => {
    console.error(normalizeGoogleError(error, 'doctor:gsheet failed'));
    process.exit(1);
  });
}

module.exports = { main };
