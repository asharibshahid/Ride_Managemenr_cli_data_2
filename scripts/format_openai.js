const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

const { ensure } = require('./_env');
ensure();

const OUTPUT_DIR = path.resolve(__dirname, '..', 'output');
const LOG_PATH = path.join(OUTPUT_DIR, 'scrape.log');
const OPENAI_API_KEY = process.env.OPENAI_API_KEY || process.env.OPENAI_APIKEY;
const OPENAI_BASE_URL = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-4o-mini';
const OPENAI_TIMEOUT_MS = Number(process.env.OPENAI_TIMEOUT_MS || 120000);
const OPENAI_MAX_RETRIES = Number(process.env.OPENAI_RETRIES || 3);
const OPENAI_BATCH_SIZE = Number(process.env.OPENAI_BATCH_SIZE || 10);

const pad2 = (n) => String(n).padStart(2, '0');
const formattedFilename = () => path.join(OUTPUT_DIR, 'formatted_rows_latest.json');

const ensureOutputDir = () => {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
};

const appendLogLine = (line) => {
  ensureOutputDir();
  fs.appendFileSync(LOG_PATH, `${line}\n`, 'utf8');
};

const findLatestEnriched = () => {
  const p = path.join(OUTPUT_DIR, 'enriched_new_latest.json');
  return fs.existsSync(p) ? p : null;
};

const monthMap = {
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

const weekdayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const monthShort = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const ordinal = (n) => {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return `${n}st`;
  if (mod10 === 2 && mod100 !== 12) return `${n}nd`;
  if (mod10 === 3 && mod100 !== 13) return `${n}rd`;
  return `${n}th`;
};

const to24Hour = (hour, ampm) => {
  let h = Number(hour);
  const marker = (ampm || '').toLowerCase();
  if (marker === 'pm' && h < 12) h += 12;
  if (marker === 'am' && h === 12) h = 0;
  return h;
};

const parseDateText = (text, kind) => {
  const startRegex =
    /(?:Flight arriving at|Pick up at)\s+(\d{1,2}):(\d{2})\s*(am|pm)?\s*,?\s*(?:[A-Za-z]{3,9}\s+)?(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\s+(\d{4})\s*\((GMT|BST)\)/i;
  const expRegex =
    /Expires on\s+(?:[A-Za-z]{3,9}\s+)?(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\s+(\d{4})\s+(\d{1,2}):(\d{2})\s*(am|pm)?\s*\((GMT|BST)\)/i;
  const regex = kind === 'start' ? startRegex : expRegex;
  const m = text.match(regex);
  if (!m) return null;

  let hour;
  let minute;
  let ampm;
  let day;
  let monthName;
  let year;
  let tz;
  if (kind === 'start') {
    [, hour, minute, ampm, day, monthName, year, tz] = m;
  } else {
    [, day, monthName, year, hour, minute, ampm, tz] = m;
  }
  const monthIdx = monthMap[monthName.toLowerCase()];
  if (monthIdx === undefined) return null;
  const h24 = to24Hour(hour, ampm);
  const offsetHours = tz.toUpperCase() === 'BST' ? 1 : 0;
  const localDate = new Date(Date.UTC(Number(year), monthIdx, Number(day), h24, Number(minute)));
  const utcDate = new Date(Date.UTC(Number(year), monthIdx, Number(day), h24 - offsetHours, Number(minute)));
  return { localDate, utcDate, tz: tz.toUpperCase() };
};

const formatDayDate = (localDate) => {
  const d = new Date(localDate);
  const weekday = weekdayNames[d.getUTCDay()];
  const day = ordinal(d.getUTCDate());
  const month = monthShort[d.getUTCMonth()];
  const year = d.getUTCFullYear();
  return `${weekday} ${day} ${month} ${year}`;
};

const formatTimeHHmm = (localDate) => {
  const d = new Date(localDate);
  const hh = pad2(d.getUTCHours());
  const mm = pad2(d.getUTCMinutes());
  return `${hh}:${mm}`;
};

const applyReplacements = (text) => {
  if (!text) return '';
  let out = String(text);
  out = out.replace(/Terminal\s*5/gi, 'T5');
  out = out.replace(/Terminal\s*4/gi, 'T4');
  out = out.replace(/Terminal\s*3/gi, 'T3');
  out = out.replace(/Terminal\s*2/gi, 'T2');
  out = out.replace(/Heathrow/gi, 'LHR');
  return out.trim();
};

const formatExpiresFromUtcIsoUk = (isoText) => {
  if (!isoText) return '';
  const utcDate = new Date(isoText);
  if (Number.isNaN(utcDate.getTime())) return '';

  const ukParts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZoneName: 'short',
  }).formatToParts(utcDate);

  const part = {};
  for (const p of ukParts) {
    if (p.type !== 'literal') part[p.type] = p.value;
  }

  const hour24 = Number(part.hour);
  let hour12 = hour24;
  let ampm = 'am';
  if (hour24 === 0) {
    hour12 = 12;
    ampm = 'am';
  } else if (hour24 === 12) {
    hour12 = 12;
    ampm = 'pm';
  } else if (hour24 > 12) {
    hour12 = hour24 - 12;
    ampm = 'pm';
  }

  const dayNum = Number(part.day);
  const tz = String(part.timeZoneName || 'GMT').toUpperCase().includes('BST') ? 'BST' : 'GMT';
  return `Expires on ${pad2(hour12)}:${part.minute} ${ampm}, ${part.weekday} ${ordinal(dayNum)} ${part.month} ${part.year} (${tz})`;
};

const makePrompt = (cards) => [
  {
    role: 'system',
    content: `You format transport job cards into rows for Excel.
Output STRICT JSON (array) only. Each row fields:
refer, day_date, start_time, pickup, drop_off, distance_miles, est_fare, required_vehicle, expires_text, expires_utc_iso.
Rules:
- Date format: "dddd do mmm yyyy" (e.g., Monday 1st Nov 2025)
- Start Time: 24-hour HH:mm
- Replace text: "Terminal 2/3/4/5" -> "T2/T3/T4/T5"; "Heathrow" -> "LHR"
- Remove duplicate refer; keep first.
- Sort ascending by date/time.
- If distance_miles or est_fare is null, estimate sensible numbers.
- Ensure numeric fields are numbers, not strings.
- Use provided expires_utc_iso if present; otherwise derive from expires_text.
- Keep required_vehicle as given.
- Keep display times in UK timezone (GMT/BST).`,
  },
  {
    role: 'user',
    content: JSON.stringify(cards),
  },
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function callOpenAI(messages) {
  if (!OPENAI_API_KEY) {
    throw new Error('OPENAI_API_KEY not set');
  }

  const payload = {
    model: OPENAI_MODEL,
    messages,
    temperature: 0.2,
    response_format: { type: 'json_object' },
  };

  const url = `${OPENAI_BASE_URL}/chat/completions`;
  let lastErr;
  const backoffs = [2000, 5000, 10000];
  for (let attempt = 1; attempt <= OPENAI_MAX_RETRIES; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), OPENAI_TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${OPENAI_API_KEY}`,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      const text = await response.text();
      if (!response.ok) {
        const err = new Error(`OpenAI request failed status=${response.status} ${text}`);
        err.retryable = response.status === 408 || response.status === 429 || response.status >= 500;
        throw err;
      }

      const data = JSON.parse(text);
      const content = data.choices?.[0]?.message?.content;
      if (!content) {
        throw new Error('OpenAI response missing content');
      }
      return JSON.parse(content);
    } catch (err) {
      lastErr = err;
      const retryable =
        err.retryable ||
        err.name === 'AbortError' ||
        (err.message && /ECONNRESET|ETIMEDOUT|abort/i.test(err.message));
      if (attempt >= OPENAI_MAX_RETRIES || !retryable) break;
      const backoff = backoffs[Math.min(attempt - 1, backoffs.length - 1)];
      await sleep(backoff);
    } finally {
      clearTimeout(timeout);
    }
  }
  throw lastErr;
}

const preprocessCards = (cards) => {
  const seen = new Set();
  const cleaned = [];
  for (const card of cards) {
    if (!card.reference || seen.has(card.reference)) continue;
    seen.add(card.reference);

    const startParsed = parseDateText(card.start_time_text || '', 'start');
    const expiresParsed = parseDateText(card.expires_text || '', 'expires');
    const expires_utc_iso = expiresParsed ? expiresParsed.utcDate.toISOString() : null;
    const day_date = startParsed ? formatDayDate(startParsed.localDate) : '';
    const start_time = startParsed ? formatTimeHHmm(startParsed.localDate) : '';
    const sortTs = startParsed ? startParsed.utcDate.getTime() : Number.MAX_SAFE_INTEGER;
    const expires_text = expires_utc_iso
      ? formatExpiresFromUtcIsoUk(expires_utc_iso)
      : (card.expires_text || '');

    cleaned.push({
      refer: card.reference,
      day_date,
      start_time,
      pickup: applyReplacements(card.pickup_text),
      drop_off: applyReplacements(card.dropoff_text),
      distance_miles: card.distance_miles ?? null,
      est_fare: card.est_fare ?? null,
      required_vehicle: card.vehicle_text || card.required_vehicle || '',
      expires_text,
      expires_utc_iso,
      _sort_ts: sortTs,
    });
  }
  cleaned.sort((a, b) => a._sort_ts - b._sort_ts);
  cleaned.forEach((r) => delete r._sort_ts);
  return cleaned;
};

const normalizeText = (value) => {
  if (value === null || value === undefined) return '';
  return String(value).trim();
};

const toNumberOrNull = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100) / 100;
};

const normalizeOutputRows = (rows, prepped) => {
  const preppedByRef = new Map();
  const preppedOrder = new Map();
  prepped.forEach((r, i) => {
    preppedByRef.set(r.refer, r);
    preppedOrder.set(r.refer, i);
  });

  const seen = new Set();
  const normalized = [];
  for (const row of rows || []) {
    const refer = normalizeText(row.refer || row.reference);
    if (!refer || seen.has(refer)) continue;
    seen.add(refer);

    const base = preppedByRef.get(refer) || {};
    const expires_utc_iso = normalizeText(row.expires_utc_iso || base.expires_utc_iso) || null;
    const expires_text =
      formatExpiresFromUtcIsoUk(expires_utc_iso) ||
      normalizeText(row.expires_text || base.expires_text);

    normalized.push({
      refer,
      day_date: normalizeText(base.day_date || row.day_date),
      start_time: normalizeText(base.start_time || row.start_time),
      pickup: applyReplacements(row.pickup || row.from || base.pickup || ''),
      drop_off: applyReplacements(row.drop_off || row.dropoff || row.to || base.drop_off || ''),
      distance_miles: toNumberOrNull(row.distance_miles ?? base.distance_miles),
      est_fare: toNumberOrNull(row.est_fare ?? base.est_fare),
      required_vehicle: normalizeText(row.required_vehicle || row.vehicle || base.required_vehicle),
      expires_text,
      expires_utc_iso,
    });
  }

  normalized.sort((a, b) => {
    const ai = preppedOrder.has(a.refer) ? preppedOrder.get(a.refer) : Number.MAX_SAFE_INTEGER;
    const bi = preppedOrder.has(b.refer) ? preppedOrder.get(b.refer) : Number.MAX_SAFE_INTEGER;
    return ai - bi;
  });

  return normalized;
};

async function main() {
  ensureOutputDir();
  const args = process.argv.slice(2);
  const inputArg = args[args.indexOf('--input') + 1];
  const outputArg = args[args.indexOf('--output') + 1];

  const inputPath = inputArg || findLatestEnriched();
  if (!inputPath) {
    console.error('No enriched file found. Provide --input path.');
    process.exitCode = 1;
    return;
  }
  if (!fs.existsSync(inputPath)) {
    console.error(`Input file not found: ${inputPath}`);
    process.exitCode = 1;
    return;
  }
  const outputPath = outputArg || formattedFilename();

  const enriched = JSON.parse(fs.readFileSync(inputPath, 'utf-8'));
  if (!Array.isArray(enriched)) {
    console.error('Input must be an array.');
    process.exitCode = 1;
    return;
  }

  const prepped = preprocessCards(enriched);
  if (prepped.length === 0) {
    fs.writeFileSync(outputPath, '[]', 'utf8');
    appendLogLine(
      `${new Date().toISOString()} | format_rows=0 | openai_calls=0 | errors=0 | output=${path.basename(
        outputPath
      )}`
    );
    console.log(`No rows to format. Wrote empty file ${outputPath}`);
    return;
  }

  const batches = [];
  for (let i = 0; i < prepped.length; i += OPENAI_BATCH_SIZE) {
    batches.push(prepped.slice(i, i + OPENAI_BATCH_SIZE));
  }

  let batchesSuccess = 0;
  let batchesFailed = 0;
  let fallbackRowsUsed = 0;
  const collected = [];

  for (const batch of batches) {
    let parsedRows = null;
    let ok = false;
    for (let attempt = 1; attempt <= OPENAI_MAX_RETRIES; attempt += 1) {
      try {
        const content = await callOpenAI(makePrompt(batch));
        const maybeArray = Array.isArray(content) ? content : content.rows || content.data || [];
        parsedRows = maybeArray;
        ok = true;
        break;
      } catch (err) {
        const retryable =
          err.retryable ||
          err.name === 'AbortError' ||
          (err.message && /429|5\d\d|abort|timeout/i.test(err.message));
        if (attempt >= OPENAI_MAX_RETRIES || !retryable) {
          break;
        }
        const backoff = [2000, 5000, 10000][Math.min(attempt - 1, 2)];
        await sleep(backoff);
      }
    }

    if (!ok || !parsedRows) {
      batchesFailed += 1;
      fallbackRowsUsed += batch.length;
      parsedRows = batch;
      console.warn('batch_failed_fallback_used');
    } else {
      batchesSuccess += 1;
    }
    collected.push(...parsedRows);
  }

  let rows = normalizeOutputRows(collected, prepped);
  if (rows.length === 0) {
    rows = prepped;
  }

  fs.writeFileSync(outputPath, JSON.stringify(rows, null, 2), 'utf8');
  appendLogLine(
    `${new Date().toISOString()} | format_rows=${rows.length} | openai_calls=${batches.length} | errors=0 | output=${path.basename(
      outputPath
    )}`
  );
  const summary = {
    openai_batches: batches.length,
    openai_batches_success: batchesSuccess,
    openai_batches_failed: batchesFailed,
    openai_rows_formatted: rows.length,
    fallback_rows_used: fallbackRowsUsed,
  };
  console.log(`Formatted ${rows.length} rows -> ${outputPath}`);
  console.log(JSON.stringify(summary, null, 2));
}

if (require.main === module) {
  main();
} else {
  module.exports = { preprocessCards };
}
