const fs = require('fs');
const path = require('path');
const { google } = require('googleapis');

const ROOT = path.resolve(__dirname, '..');
const CREDENTIALS_PATH = path.join(ROOT, 'credentials.json');
const SHEETS_SCOPE = 'https://www.googleapis.com/auth/spreadsheets';

const SPREADSHEET_ID = '1KhiPDOL_sRZLH-vXwFrhRn8siS5iQU7As9G7y3GXI4g';
const MASTER_TAB = 'Master';
const ARCHIVE_TAB = 'Archive';

const MASTER_HEADERS = [
  'Refer',
  'Day & Date',
  'Starting',
  'Pickup',
  'Drop Off',
  'Distance',
  'Fare',
  'Required Vehicle',
  'Expires',
  'Expires UTC',
];

const ARCHIVE_HEADERS = [...MASTER_HEADERS, 'archived_at'];

const MONTHS = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11,
};

const EXPIRES_PATTERNS = [
  // Expires on 11:18 am, Sat 21st Feb 2026 (GMT)
  {
    re: /Expires on\s+(\d{1,2}):(\d{2})\s*(am|pm)\s*,\s*(?:[A-Za-z]{3,9}\s+)?(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\s+(\d{4})\s*\((GMT|BST)\)/i,
    parse(match) {
      return {
        day: Number(match[4]),
        monthName: match[5],
        year: Number(match[6]),
        hour: Number(match[1]),
        minute: Number(match[2]),
        ampm: match[3],
        tz: match[7],
      };
    },
  },
  // Expires on Mon 16th Feb 2026 22:00 (GMT)
  {
    re: /Expires on\s+(?:[A-Za-z]{3,9}\s+)?(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\s+(\d{4})\s+(\d{1,2}):(\d{2})\s*(am|pm)?\s*\((GMT|BST)\)/i,
    parse(match) {
      return {
        day: Number(match[1]),
        monthName: match[2],
        year: Number(match[3]),
        hour: Number(match[4]),
        minute: Number(match[5]),
        ampm: match[6] || '',
        tz: match[7],
      };
    },
  },
  // Sat 21st Feb 2026 11:18 GMT
  {
    re: /(?:[A-Za-z]{3,9})\s+(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\s+(\d{4})\s+(\d{1,2}):(\d{2})\s*(am|pm)?\s*\(?(GMT|BST)\)?/i,
    parse(match) {
      return {
        day: Number(match[1]),
        monthName: match[2],
        year: Number(match[3]),
        hour: Number(match[4]),
        minute: Number(match[5]),
        ampm: match[6] || '',
        tz: match[7],
      };
    },
  },
];

const normalizeRef = (value) => (value === null || value === undefined ? '' : String(value).trim());
const toCellValue = (value) => (value === null || value === undefined ? '' : value);

const isBlankValue = (value) => value === null || value === undefined || String(value).trim() === '';

const isBlankRow = (row, width) => {
  const safeRow = Array.isArray(row) ? row : [];
  for (let idx = 0; idx < width; idx += 1) {
    if (!isBlankValue(safeRow[idx])) {
      return false;
    }
  }
  return true;
};

const columnLetter = (index1Based) => {
  let n = Number(index1Based);
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out || 'A';
};

const quoteSheetName = (sheetName) => `'${String(sheetName).replace(/'/g, "''")}'`;

const getLastUsedRow = (values, width) => {
  const rows = Array.isArray(values) ? values : [];
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (!isBlankRow(rows[i], width)) {
      return i + 1;
    }
  }
  return 0;
};

const findFirstTrulyEmptyRow = (values, width) => {
  const rows = Array.isArray(values) ? values : [];
  for (let i = 1; i < rows.length; i += 1) {
    if (isBlankRow(rows[i], width)) {
      return i + 1;
    }
  }
  const lastUsed = getLastUsedRow(rows, width);
  return Math.max(2, lastUsed + 1);
};

const findRowAfterLastUsed = (values, width) => {
  const lastUsed = getLastUsedRow(values, width);
  return Math.max(2, lastUsed + 1);
};

const buildRange = (tab, startCol, endCol, startRow, endRow) =>
  `${quoteSheetName(tab)}!${startCol}${startRow}:${endCol}${endRow}`;

const assertCredentialsFile = () => {
  if (!fs.existsSync(CREDENTIALS_PATH)) {
    throw new Error(
      `Missing credentials.json at ${CREDENTIALS_PATH}. ` +
        'Place your Google service account key file at repo root.'
    );
  }
  return CREDENTIALS_PATH;
};

const createSheetsClient = async () => {
  const credentialsPath = assertCredentialsFile();
  const auth = new google.auth.GoogleAuth({
    keyFile: credentialsPath,
    scopes: [SHEETS_SCOPE],
  });
  const sheets = google.sheets({ version: 'v4', auth });
  return { sheets, spreadsheetId: SPREADSHEET_ID, credentialsPath };
};

const getSheetMetadata = async (sheets, spreadsheetId) => {
  const res = await sheets.spreadsheets.get({
    spreadsheetId,
    fields: 'spreadsheetId,sheets(properties(sheetId,title))',
  });
  const sheetIdByTitle = {};
  const titles = [];
  for (const sheet of res.data.sheets || []) {
    const title = sheet?.properties?.title;
    const sheetId = sheet?.properties?.sheetId;
    if (typeof title === 'string') {
      titles.push(title);
      if (typeof sheetId === 'number') {
        sheetIdByTitle[title] = sheetId;
      }
    }
  }
  return {
    spreadsheetId: res.data.spreadsheetId,
    titles,
    sheetIdByTitle,
  };
};

const getSheetId = (metadata, tabName) => {
  const id = metadata?.sheetIdByTitle?.[tabName];
  if (typeof id !== 'number') {
    const available = (metadata?.titles || []).join(', ') || '(none)';
    throw new Error(`Sheet tab "${tabName}" not found. Available tabs: ${available}`);
  }
  return id;
};

const readRows = async (sheets, spreadsheetId, tab, columnRange) => {
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: `${quoteSheetName(tab)}!${columnRange}`,
  });
  return Array.isArray(res.data.values) ? res.data.values : [];
};

const ensureHeaderRow = async (
  sheets,
  spreadsheetId,
  tab,
  expectedHeaders,
  options = {}
) => {
  const dryRun = options.dryRun === true;
  const endCol = columnLetter(expectedHeaders.length);
  const range = `${quoteSheetName(tab)}!A1:${endCol}1`;
  const res = await sheets.spreadsheets.values.get({ spreadsheetId, range });
  const current = Array.isArray(res.data.values) && Array.isArray(res.data.values[0]) ? res.data.values[0] : [];
  const normalizedCurrent = current.map((v) => String(v));
  const normalizedExpected = expectedHeaders.map((v) => String(v));
  let mismatch = normalizedCurrent.length < normalizedExpected.length;
  if (!mismatch) {
    for (let i = 0; i < normalizedExpected.length; i += 1) {
      if ((normalizedCurrent[i] || '') !== normalizedExpected[i]) {
        mismatch = true;
        break;
      }
    }
  }
  if (mismatch && !dryRun) {
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range,
      valueInputOption: 'RAW',
      requestBody: {
        values: [normalizedExpected],
      },
    });
  }
  return {
    header_mismatch: mismatch,
    header_written: mismatch && !dryRun,
  };
};

const to24Hour = (hour, ampm) => {
  const h = Number(hour);
  if (!Number.isFinite(h)) return NaN;
  const marker = String(ampm || '').toLowerCase();
  if (!marker) return h;
  if (marker === 'pm' && h < 12) return h + 12;
  if (marker === 'am' && h === 12) return 0;
  return h;
};

const parseUtcIsoToDate = (value) => {
  if (value === null || value === undefined) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  const hasZone = /(?:Z|[+-]\d{2}:\d{2})$/i.test(raw);
  const normalized = hasZone ? raw : `${raw}Z`;
  const dt = new Date(normalized);
  if (Number.isNaN(dt.getTime())) {
    return null;
  }
  return dt;
};

const parseUkExpiresTextToUtcDate = (text) => {
  if (!text) return null;
  const value = String(text).trim();
  if (!value) return null;

  for (const item of EXPIRES_PATTERNS) {
    const match = value.match(item.re);
    if (!match) continue;
    const parsed = item.parse(match);
    const monthIndex = MONTHS[String(parsed.monthName || '').toLowerCase()];
    if (monthIndex === undefined) return null;

    const hour24 = to24Hour(parsed.hour, parsed.ampm);
    if (!Number.isFinite(hour24)) return null;
    const offsetHours = String(parsed.tz || '').toUpperCase() === 'BST' ? 1 : 0;

    const utcMs = Date.UTC(
      Number(parsed.year),
      monthIndex,
      Number(parsed.day),
      Number(hour24) - offsetHours,
      Number(parsed.minute),
      0,
      0
    );
    const dt = new Date(utcMs);
    if (!Number.isNaN(dt.getTime())) {
      return dt;
    }
  }

  return null;
};

const resolveExpiresUtcIso = (expiresUtcValue, expiresText) => {
  const fromIso = parseUtcIsoToDate(expiresUtcValue);
  if (fromIso) return fromIso.toISOString();
  const fromText = parseUkExpiresTextToUtcDate(expiresText);
  if (fromText) return fromText.toISOString();
  return '';
};

const normalizeGoogleError = (error, context = 'Google Sheets error') => {
  const status =
    error?.code ||
    error?.response?.status ||
    error?.status ||
    error?.response?.data?.error?.code ||
    '';
  const message =
    error?.response?.data?.error?.message ||
    (Array.isArray(error?.errors) && error.errors[0]?.message) ||
    error?.message ||
    String(error);
  return `${context}${status ? ` (status=${status})` : ''}: ${message}`;
};

module.exports = {
  ROOT,
  CREDENTIALS_PATH,
  SHEETS_SCOPE,
  SPREADSHEET_ID,
  MASTER_TAB,
  ARCHIVE_TAB,
  MASTER_HEADERS,
  ARCHIVE_HEADERS,
  normalizeRef,
  toCellValue,
  isBlankRow,
  columnLetter,
  quoteSheetName,
  buildRange,
  getLastUsedRow,
  findFirstTrulyEmptyRow,
  findRowAfterLastUsed,
  assertCredentialsFile,
  createSheetsClient,
  getSheetMetadata,
  getSheetId,
  readRows,
  ensureHeaderRow,
  parseUtcIsoToDate,
  parseUkExpiresTextToUtcDate,
  resolveExpiresUtcIso,
  normalizeGoogleError,
};
