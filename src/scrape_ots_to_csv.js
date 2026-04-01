const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');

const OTS_URL = 'https://suppliers.ots-system.net/';
const OUTPUT_DIR = path.resolve(__dirname, '..', 'output');
const LOG_PATH = path.join(OUTPUT_DIR, 'scrape.log');
const NAV_TIMEOUT_MS = 45_000;
const SCROLL_ITERATIONS = 3;
const SCROLL_PAUSE_MS = 1_000;
const STORAGE_PATH = path.resolve(__dirname, '..', 'storageState.json');
const SCREENSHOT_PATH = path.join(OUTPUT_DIR, 'debug_no_cards.png');
const ERROR_SHOT_PREFIX = 'error_';
const LOCK_PATH = path.join(OUTPUT_DIR, '.scrape.lock');
const ZERO_STREAK_PATH = path.join(OUTPUT_DIR, 'zero_card_streak.json');
const LOCK_STALE_MS = 2 * 60 * 60 * 1000; // 2 hours
const MAX_RETRIES = 3;
const ZERO_CARD_FAIL_AFTER = Number(process.env.ZERO_CARD_FAIL_AFTER || 3);
const HEADLESS = process.env.SCRAPE_HEADLESS === 'false' ? false : true;

const log = (level, message) => {
  const stamp = new Date().toISOString();
  console.log(`[${level.toUpperCase()}] ${stamp} ${message}`);
};

const csvEscape = (value) => {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (/[",\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
};

const ensureOutputDir = () => {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
};

const appendLogLine = (line) => {
  ensureOutputDir();
  fs.appendFileSync(LOG_PATH, `${line}\n`, 'utf8');
};

async function detectAuthExpiry(page) {
  try {
    const url = page.url();
    if (/login|signin/i.test(url)) return true;
    const hasPassword = await page.$('input[type="password"]');
    const hasLoginText = await page.$('text=/log ?in|sign ?in/i');
    return Boolean(hasPassword || hasLoginText);
  } catch (err) {
    log('warn', `Auth check failed: ${err.message}`);
    return false;
  }
}

const acquireLock = () => {
  ensureOutputDir();
  if (fs.existsSync(LOCK_PATH)) {
    const stats = fs.statSync(LOCK_PATH);
    const age = Date.now() - stats.mtimeMs;
    if (age > LOCK_STALE_MS) {
      log('warn', 'Stale lock detected; removing and continuing.');
      fs.unlinkSync(LOCK_PATH);
    } else {
      log('warn', 'Another scrape is running (lockfile present). Exiting.');
      appendLogLine(`${new Date().toISOString()} | lock=held | exit=skip`);
      process.exit(0);
    }
  }
  fs.writeFileSync(LOCK_PATH, String(process.pid));
};

const releaseLock = () => {
  try {
    if (fs.existsSync(LOCK_PATH)) {
      fs.unlinkSync(LOCK_PATH);
    }
  } catch (err) {
    log('warn', `Failed to release lock: ${err.message}`);
  }
};

const readZeroStreak = () => {
  try {
    if (!fs.existsSync(ZERO_STREAK_PATH)) return 0;
    const raw = fs.readFileSync(ZERO_STREAK_PATH, 'utf-8');
    return Number(raw) || 0;
  } catch {
    return 0;
  }
};

const writeZeroStreak = (val) => {
  fs.writeFileSync(ZERO_STREAK_PATH, String(val));
};

const updateZeroCardStreak = async (sawZero) => {
  const current = readZeroStreak();
  const next = sawZero ? current + 1 : 0;
  writeZeroStreak(next);
  return next;
};

const shouldFailForZeroCards = async () => {
  const streak = readZeroStreak();
  return streak >= ZERO_CARD_FAIL_AFTER;
};

const today = () => new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD in local time

const getDailyPaths = () => {
  const day = today();
  return {
    day,
    csvPath: path.join(OUTPUT_DIR, `ots_rides_${day}.csv`),
    seenPath: path.join(OUTPUT_DIR, `seen_${day}.json`),
  };
};

const loadSeenRefs = (seenPath) => {
  try {
    if (!fs.existsSync(seenPath)) return new Set();
    const raw = fs.readFileSync(seenPath, 'utf-8');
    const data = JSON.parse(raw);
    return new Set(Array.isArray(data) ? data : data.references || []);
  } catch (err) {
    log('warn', `Failed to load seen list, starting fresh: ${err.message}`);
    return new Set();
  }
};

const persistSeenRefs = (seenPath, set) => {
  const arr = Array.from(set);
  fs.writeFileSync(seenPath, JSON.stringify(arr, null, 2));
};

const appendRows = (csvPath, rows) => {
  const header = 'day,reference,pickup_time,from,to,expires,raw_text\n';
  const needsHeader = !fs.existsSync(csvPath);
  const content = rows
    .map((row) =>
      [
        csvEscape(row.day),
        csvEscape(row.reference),
        csvEscape(row.pickup_time),
        csvEscape(row.from),
        csvEscape(row.to),
        csvEscape(row.expires),
        csvEscape(row.raw_text),
      ].join(',')
    )
    .join('\n');
  fs.appendFileSync(csvPath, (needsHeader ? header : '') + content + '\n', 'utf8');
};

const normalize = (text) => text.replace(/\s+/g, ' ').trim();

function parseCardText(text) {
  const normalized = normalize(text);

  const referenceMatch = normalized.match(/\bOTS-[A-Za-z0-9-]+\b/);
  const pickupMatch = normalized.match(/Pick\s* ?up|Pickup/i)
    ? normalized.match(/Pick\s* ?up(?:\s*at)?\s*:? (.+?)(?: From| Expire|$)/i)
    : null;
  const routeMatch = normalized.match(/From\s+(.+?)\s+to\s+(.+?)(?:\s+Expire|\s+Pick|\s*$)/i);
  const expiresMatch = normalized.match(/Expire[s]?\s+on\s*:?\s*(.+?)(?:\s|$)/i);

  return {
    reference: referenceMatch ? referenceMatch[0].trim() : '',
    pickup_time: pickupMatch ? pickupMatch[1].trim() : '',
    from: routeMatch ? routeMatch[1].trim() : '',
    to: routeMatch ? routeMatch[2].trim() : '',
    expires: expiresMatch ? expiresMatch[1].trim() : '',
    raw_text: normalized,
  };
}

function runParseCardTests() {
  const samples = [
    {
      text: `Reference: OTS-12345
Pick up at 2024-12-10 09:30
From Denver, CO to Austin, TX
Expires on 2024-12-09 18:00`,
      expected: {
        reference: 'OTS-12345',
        pickup_time: '2024-12-10 09:30',
        from: 'Denver, CO',
        to: 'Austin, TX',
        expires: '2024-12-09 18:00',
      },
    },
    {
      text: `Reference: OTS-888
From NYC to Boston
Pick up at ASAP
Expires on Tonight`,
      expected: {
        reference: 'OTS-888',
        pickup_time: 'ASAP',
        from: 'NYC',
        to: 'Boston',
        expires: 'Tonight',
      },
    },
    {
      text: `Reference: OTS-777 From LA to SF Pick up at 10:00 Expires on 13:00`,
      expected: {
        reference: 'OTS-777',
        pickup_time: '10:00',
        from: 'LA',
        to: 'SF',
        expires: '13:00',
      },
    },
    {
      text: `Reference: OTS-999 Pickup ASAP From Paris to Lyon Expire on 18:00`,
      expected: {
        reference: 'OTS-999',
        pickup_time: 'ASAP',
        from: 'Paris',
        to: 'Lyon',
        expires: '18:00',
      },
    },
  ];

  const assertMatch = (actual, expected, label) => {
    if (label.endsWith('expires')) {
      const ok =
        (actual && expected && actual.startsWith(expected)) ||
        (actual && expected && expected.startsWith(actual));
      if (!ok) {
        throw new Error(
          `parseCardText ${label} mismatch: expected date "${expected}", got "${actual}"`
        );
      }
      return;
    }
    if (actual !== expected) {
      throw new Error(`parseCardText ${label} mismatch: expected "${expected}", got "${actual}"`);
    }
  };

  samples.forEach(({ text, expected }, idx) => {
    const parsed = parseCardText(text);
    assertMatch(parsed.reference, expected.reference, `#${idx} reference`);
    assertMatch(parsed.pickup_time, expected.pickup_time, `#${idx} pickup_time`);
    assertMatch(parsed.from, expected.from, `#${idx} from`);
    assertMatch(parsed.to, expected.to, `#${idx} to`);
    assertMatch(parsed.expires, expected.expires, `#${idx} expires`);
  });

  log('success', 'parseCardText tests passed.');
}

async function maybeClickRefresh(page) {
  const attempt = async () => {
    const button = await page.$('text=Refresh');
    if (button) {
      log('action', 'Clicking Refresh button...');
      await button.click();
      await page.waitForLoadState('networkidle', { timeout: NAV_TIMEOUT_MS });
    } else {
      log('info', 'No Refresh button found; continuing.');
    }
  };

  await withRetries('refresh', attempt);
}

async function scrollForMore(page) {
  for (let i = 0; i < SCROLL_ITERATIONS; i += 1) {
    await page.evaluate(() => window.scrollBy(0, document.body.scrollHeight));
    await page.waitForTimeout(SCROLL_PAUSE_MS);
  }
}

async function withRetries(label, fn) {
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      if (attempt === MAX_RETRIES) {
        throw err;
      }
      const delay = 1000 * attempt;
      log('warn', `${label} failed (attempt ${attempt}/${MAX_RETRIES}): ${err.message}. Retrying in ${delay}ms`);
      await new Promise((res) => setTimeout(res, delay));
    }
  }
}

async function scrape() {
  acquireLock();
  ensureOutputDir();

  try {
    runParseCardTests();
  } catch (err) {
    log('error', `parseCardText tests failed: ${err.message}`);
    process.exitCode = 1;
    releaseLock();
    return;
  }

  if (process.env.PARSE_TEST_ONLY) {
    log('info', 'PARSE_TEST_ONLY set; skipping scrape after parse tests.');
    releaseLock();
    return;
  }

  if (!fs.existsSync(STORAGE_PATH)) {
    log(
      'error',
      'storageState.json not found. Run `npm run login` to create it before scraping.'
    );
    process.exitCode = 1;
    releaseLock();
    return;
  }

  const { day, csvPath, seenPath } = getDailyPaths();
  const seenRefs = loadSeenRefs(seenPath);
  const newRows = [];

  log(
    'info',
    'If card wording differs from "Pick up at", "From ... to ...", or "Expires on", update parseCardText regex patterns.'
  );

  let browser;
  let cardsFound = 0;
  let newRowsCount = 0;
  try {
    log('action', `Launching Chromium (headless=${HEADLESS}) with saved session...`);
    browser = await chromium.launch({ headless: HEADLESS });
    const context = await browser.newContext({ storageState: STORAGE_PATH });
    const page = await context.newPage();
    page.setDefaultNavigationTimeout(NAV_TIMEOUT_MS);

    const goToPortal = () => page.goto(OTS_URL, { waitUntil: 'networkidle' });
    log('action', `Opening portal: ${OTS_URL}`);
    await withRetries('navigation', goToPortal);

    const authExpired = await detectAuthExpiry(page);
    if (authExpired) {
      log('error', 'SESSION_EXPIRED: login page detected after navigation.');
      appendLogLine(`${new Date().toISOString()} | cards_found=0 | new_rows_added=0 | errors=SESSION_EXPIRED`);
      process.exitCode = 1;
      releaseLock();
      return;
    }

    await maybeClickRefresh(page);
    await scrollForMore(page);

    const cardHandles = await page.$$('div.collection.primary > div.clickable');
    cardsFound = cardHandles.length;
    log('info', `Found ${cardsFound} card elements.`);

    if (cardHandles.length === 0) {
      await page.screenshot({ path: SCREENSHOT_PATH, fullPage: true });
      log(
        'warn',
        `No cards detected. Screenshot saved to ${SCREENSHOT_PATH}. Check selectors or login state.`
      );
      await updateZeroCardStreak(true);
      const zeroFail = await shouldFailForZeroCards();
      appendLogLine(
        `${new Date().toISOString()} | cards_found=${cardsFound} | new_rows_added=${newRowsCount} | errors=${zeroFail ? 'ZERO_CARDS_THRESHOLD' : 0}`
      );
      if (zeroFail) {
        log('error', `Zero cards seen for ${ZERO_CARD_FAIL_AFTER} consecutive runs; exiting with error.`);
        process.exitCode = 1;
      } else {
        log('info', `Zero cards streak: ${readZeroStreak()} (threshold ${ZERO_CARD_FAIL_AFTER})`);
      }
      releaseLock();
      return;
    }

    for (const handle of cardHandles) {
      const text = await handle.innerText();
      const parsed = parseCardText(text);
      if (!parsed.reference) {
        log('warn', `Card missing reference; raw captured but not appended. Raw: ${parsed.raw_text}`);
        continue;
      }

      if (!parsed.pickup_time || !parsed.from || !parsed.to || !parsed.expires) {
        log(
          'warn',
          `Partial parse for reference ${parsed.reference}; fields may be blank. Raw: ${parsed.raw_text}`
        );
      }

      if (seenRefs.has(parsed.reference)) {
        continue; // already recorded today
      }

      seenRefs.add(parsed.reference);
      newRows.push({ day, ...parsed });
    }

    if (newRows.length === 0) {
      log('info', 'No new cards to append (all references already seen today).');
    } else {
      appendRows(csvPath, newRows);
      persistSeenRefs(seenPath, seenRefs);
      newRowsCount = newRows.length;
      log('success', `Appended ${newRowsCount} new rows to ${csvPath}`);
      await updateZeroCardStreak(false);
    }
  } catch (error) {
    log('error', `Scraper failed: ${error.message}`);
    if (error.stack) {
      console.error(error.stack);
    }
    try {
      if (browser && browser.contexts().length) {
        const page = browser.contexts()[0].pages()[0];
        if (page) {
          const ts = new Date().toISOString().replace(/[:.]/g, '-');
          const errShot = path.join(OUTPUT_DIR, `error_${ts}.png`);
          await page.screenshot({ path: errShot, fullPage: true });
          log('warn', `Saved error screenshot to ${errShot}`);
        }
      }
    } catch (shotErr) {
      log('warn', `Failed to capture error screenshot: ${shotErr.message}`);
    }
    process.exitCode = 1;
    appendLogLine(
      `${new Date().toISOString()} | cards_found=${cardsFound} | new_rows_added=${newRowsCount} | errors=${error.message}`
    );
    releaseLock();
    return;
  } finally {
    if (browser) {
      log('info', 'Closing browser...');
      await browser.close();
    }
  }

  appendLogLine(
    `${new Date().toISOString()} | cards_found=${cardsFound} | new_rows_added=${newRowsCount} | errors=0`
  );
  await updateZeroCardStreak(false);
  releaseLock();
}

scrape();
