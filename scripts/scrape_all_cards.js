const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');

// Tunables
const OTS_URL = 'https://suppliers.ots-system.net/';
const CARD_SELECTORS = [
  'div.collection.primary > div.clickable',
  'div.collection.primary div.clickable',
  'div.clickable',
  '[class*="clickable"]',
];

const NAV_TIMEOUT_MS = 90_000;
const LOCK_STALE_MS = 2 * 60 * 60 * 1000; // 2 hours
const ZERO_CARD_FAIL_AFTER = Number(process.env.ZERO_CARD_FAIL_AFTER || 3);
const HEADLESS = process.env.SCRAPE_HEADLESS === 'false' ? false : true;

// Paths
const OUTPUT_DIR = path.resolve(__dirname, '..', 'output');
const LOG_PATH = path.join(OUTPUT_DIR, 'scrape.log');
const STORAGE_PATH = path.resolve(__dirname, '..', 'storageState.json');
const LOCK_PATH = path.join(OUTPUT_DIR, '.scrape.lock');
const ZERO_STREAK_PATH = path.join(OUTPUT_DIR, 'zero_card_streak.json');
const SCREENSHOT_PATH = path.join(OUTPUT_DIR, 'debug_no_cards.png');
const ERROR_LATEST_SHOT = path.join(OUTPUT_DIR, 'error_latest.png');
const DEBUG_HTML_PATH = path.join(OUTPUT_DIR, 'debug_page.html');

// ---------- helpers ----------
const log = (level, message) => {
  const stamp = new Date().toISOString();
  console.log(`[${level.toUpperCase()}] ${stamp} ${message}`);
};

const ensureOutputDir = () => fs.mkdirSync(OUTPUT_DIR, { recursive: true });

const appendLogLine = (line) => {
  ensureOutputDir();
  fs.appendFileSync(LOG_PATH, `${line}\n`, 'utf8');
};

const normalize = (text) => String(text || '').replace(/\s+/g, ' ').trim();

const rawFilename = () => path.join(OUTPUT_DIR, 'raw_cards_latest.json');

// ---------- lock ----------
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
    if (fs.existsSync(LOCK_PATH)) fs.unlinkSync(LOCK_PATH);
  } catch (err) {
    log('warn', `Failed to release lock: ${err.message}`);
  }
};

// ---------- zero-card streak ----------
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
  ensureOutputDir();
  fs.writeFileSync(ZERO_STREAK_PATH, String(val));
};

const updateZeroCardStreak = async (sawZero) => {
  const current = readZeroStreak();
  const next = sawZero ? current + 1 : 0;
  writeZeroStreak(next);
  return next;
};

const shouldFailForZeroCards = async () => readZeroStreak() >= ZERO_CARD_FAIL_AFTER;

// ---------- selector pick ----------
async function pickCardSelector(page) {
  for (const sel of CARD_SELECTORS) {
    try {
      const n = await page.locator(sel).count();
      if (n > 0) return sel;
    } catch {}
  }
  return CARD_SELECTORS[0];
}

// ---------- parsing ----------
function parseCard(rawText) {
  const normalized = normalize(rawText);

  const referenceMatch = normalized.match(/\bOTS-[A-Za-z0-9-]+\b/);

  const startFlightMatch = normalized.match(/\b(Flight arriving[^|]+?)(?= From | Expires |$)/i);
  const startPickupMatch = normalized.match(/\b(Pick up at[^|]+?)(?= From | Expires |$)/i);

  const start_type = startFlightMatch ? 'flight_arriving' : startPickupMatch ? 'pick_up' : '';
  const start_time_text = startFlightMatch
    ? startFlightMatch[1].trim()
    : startPickupMatch
    ? startPickupMatch[1].trim()
    : '';

  const routeDetail = normalized.match(
    /\bFrom\s+(.+?)\s+to\s+(.+?)\s+by\s+(.+?)(?:\s+Expires|\s+Expires on|$)/i
  );
  const route_text = routeDetail ? `From ${routeDetail[1]} to ${routeDetail[2]} by ${routeDetail[3]}` : '';

  const pickup_text = routeDetail ? routeDetail[1].trim() : '';
  const dropoff_text = routeDetail ? routeDetail[2].trim() : '';
  const vehicle_text = routeDetail ? routeDetail[3].trim() : '';

  const expiresMatch =
    normalized.match(/\b(Expires on[^|]+?)(?=$|\s{2,}| Flight| Pick up| From )/i) ||
    normalized.match(/\b(Expires on[^|]+)$/i) ||
    normalized.match(/\b(Expires[^|]+)$/i);

  const expires_text = expiresMatch ? expiresMatch[1].trim() : '';

  return {
    reference: referenceMatch ? referenceMatch[0] : '',
    start_type,
    start_time_text,
    route_text,
    expires_text,
    vehicle_text,
    pickup_text,
    dropoff_text,
    scraped_at_utc: new Date().toISOString(),
    raw_text: normalized,
  };
}

// ---------- parse tests ----------
function runParseCardTests() {
  const samples = [
    {
      label: 'flight GMT',
      text: `Reference: OTS-AAA111
Flight arriving at 16:15 pm, Tue 17th Feb 2026 (GMT)
From Heathrow Terminal 5 to Oxford by Saloon Car
Expires on Mon 16th Feb 2026 22:00 (GMT)`,
      expectedRef: 'OTS-AAA111',
    },
    {
      label: 'pickup GMT',
      text: `Reference: OTS-BBB222
Pick up at 08:30 am, Tue 17th Feb 2026 (GMT)
From Brighton Station to Gatwick Airport by People Carrier
Expires on Mon 16th Feb 2026 21:00 (GMT)`,
      expectedRef: 'OTS-BBB222',
    },
    {
      label: 'flight BST',
      text: `Reference: OTS-CCC333
Flight arriving at 09:10 am, Wed 10th Jun 2026 (BST)
From LHR T3 to Reading by Estate
Expires on Tue 9th Jun 2026 20:30 (BST)`,
      expectedRef: 'OTS-CCC333',
    },
  ];

  for (const s of samples) {
    const p = parseCard(s.text);
    if (p.reference !== s.expectedRef) {
      throw new Error(`parseCard test failed (${s.label}): expected ${s.expectedRef} got ${p.reference}`);
    }
  }
  log('success', 'parseCard tests passed.');
}

// ---------- auth detection ----------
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

// ---------- refresh (safe locator) ----------
async function maybeClickRefresh(page) {
  const refresh = page.getByRole('button', { name: /refresh/i });
  const count = await refresh.count().catch(() => 0);
  if (!count) return;

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await refresh.first().waitFor({ state: 'visible', timeout: 5000 });
      log('action', `Clicking Refresh (attempt ${attempt})...`);
      await refresh.first().click({ timeout: 5000 });
      await page.waitForTimeout(700);
      return;
    } catch (err) {
      const msg = String(err?.message || err);
      if (/not attached|detached|Execution context was destroyed/i.test(msg)) {
        await page.waitForTimeout(250 * attempt);
        continue;
      }
      log('warn', `Refresh click failed (non-fatal): ${msg}`);
      return;
    }
  }
}

// ---------- status reader: "You have loaded X of Y" ----------
async function readLoadedXofY(page) {
  try {
    const loc = page.locator('text=/You have loaded/i').first();
    if ((await loc.count()) === 0) return null;
    const text = normalize(await loc.textContent());
    const m = text.match(/loaded\s+(\d+)\s+of\s+(\d+)/i);
    if (!m) return null;
    return { loaded: Number(m[1]), total: Number(m[2]), text };
  } catch {
    return null;
  }
}

// ---------- wheel scroll strategy (works for left panel virtual list) ----------
async function getScrollProbePoint(page, cardSelector) {
  const first = page.locator(cardSelector).first();
  await first.waitFor({ state: 'visible', timeout: 45_000 });
  const box = await first.boundingBox();
  if (!box) throw new Error('Could not get bounding box for first card');
  // point inside the card list panel
  return {
    x: box.x + Math.min(box.width / 2, 160),
    y: box.y + Math.min(box.height / 2, 40),
  };
}

async function getScrollableHandleAtPoint(page, x, y) {
  const handle = await page.evaluateHandle(
    ({ x, y }) => {
      const canScroll = (el) => {
        if (!el) return false;
        if (el.scrollHeight <= el.clientHeight) return false;
        const prev = el.scrollTop;
        el.scrollTop = prev + 1;
        const changed = el.scrollTop !== prev;
        el.scrollTop = prev;
        return changed;
      };

      let el = document.elementFromPoint(x, y);
      while (el) {
        if (canScroll(el)) return el;
        el = el.parentElement;
      }
      return document.scrollingElement || document.body;
    },
    { x, y }
  );

  const info = await handle.evaluate((el) => ({
    tag: el?.tagName || '',
    className: el?.className || '',
  }));

  return { handle, info };
}

async function harvestVisibleCards(page, cardSelector, refMap) {
  const handles = await page.$$(cardSelector);
  let added = 0;

  for (const h of handles) {
    const text = await h.innerText().catch(() => '');
    const parsed = parseCard(text);
    const ref = parsed.reference;
    if (!ref) continue;
    if (refMap.has(ref)) continue;
    refMap.set(ref, parsed);
    added += 1;
  }

  return added;
}

async function loadAllCards(page, cardSelector) {
  const probe = await getScrollProbePoint(page, cardSelector);
  const scrollable = await getScrollableHandleAtPoint(page, probe.x, probe.y);

  // reset to top to ensure we traverse from beginning
  await scrollable.handle.evaluate((el) => {
    el.scrollTop = 0;
    el.dispatchEvent(new Event('scroll', { bubbles: true }));
  });
  await page.waitForTimeout(500);

  const refMap = new Map();

  const maxLoops = 260;           // enough for 60+ items with small steps
  const noNewLimit = 18;          // stop if no new refs for long time
  const stagnantLimit = 12;       // stop if scrollTop doesn't change
  const wheelDelta = 900;

  let loops = 0;
  let noNew = 0;
  let stagnant = 0;
  let endReason = 'max_loops';

  let statusLast = await readLoadedXofY(page);
  let fullyLoaded = statusLast ? statusLast.loaded >= statusLast.total : false;

  let prevScrollTop = await scrollable.handle.evaluate((el) => el.scrollTop);

  for (loops = 0; loops < maxLoops; loops += 1) {
    const added = await harvestVisibleCards(page, cardSelector, refMap);
    noNew = added === 0 ? noNew + 1 : 0;

    const statusNow = await readLoadedXofY(page);
    if (statusNow) statusLast = statusNow;
    if (statusLast && statusLast.loaded >= statusLast.total) {
      fullyLoaded = true; // don’t break yet; still traverse a bit to harvest all refs
    }

    // scroll down (mouse wheel + direct scrollTop as fallback)
    await page.mouse.move(probe.x, probe.y);
    await page.mouse.wheel(0, wheelDelta);

    await scrollable.handle.evaluate((el, delta) => {
      el.scrollTop = Math.min(el.scrollTop + delta, el.scrollHeight);
      el.dispatchEvent(new Event('scroll', { bubbles: true }));
    }, wheelDelta);

    await page.waitForTimeout(650);

    const curScrollTop = await scrollable.handle.evaluate((el) => el.scrollTop);
    stagnant = curScrollTop === prevScrollTop ? stagnant + 1 : 0;
    prevScrollTop = curScrollTop;

    // periodic debug (every ~20 loops)
    if (loops % 20 === 0) {
      log(
        'info',
        `scroll loop=${loops} unique_refs=${refMap.size} loaded_of_total=${
          statusLast ? `${statusLast.loaded}/${statusLast.total}` : 'n/a'
        } noNew=${noNew} stagnant=${stagnant}`
      );
    }

    // stop conditions
    if (fullyLoaded && noNew >= 8) {
      endReason = 'fully_loaded_and_no_new_refs';
      break;
    }
    if (!fullyLoaded && noNew >= noNewLimit) {
      endReason = 'no_new_refs';
      break;
    }
    if (stagnant >= stagnantLimit) {
      endReason = 'scroll_stagnant';
      break;
    }
  }

  if (loops >= maxLoops) endReason = 'max_loops';

  return {
    cards: Array.from(refMap.values()),
    stats: {
      loops,
      end_reason: endReason,
      loaded_of_total: statusLast,
      selector_used: cardSelector,
      total_unique_refs: refMap.size,
      container_tag: scrollable.info.tag,
      container_class: scrollable.info.className,
    },
  };
}

// ---------- main scrape ----------
async function scrape() {
  acquireLock();
  ensureOutputDir();

  try {
    runParseCardTests();
  } catch (err) {
    log('error', `parseCard tests failed: ${err.message}`);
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
    log('error', 'storageState.json not found. Run `npm run login` first.');
    process.exitCode = 1;
    releaseLock();
    return;
  }

  let browser;
  let cardsFound = 0;
  let newRawFileWritten = null;
  let errorMessage = '0';
  let loadedStatus = null;

  try {
    log('action', `Launching Chromium (headless=${HEADLESS})...`);
    browser = await chromium.launch({ headless: HEADLESS });
    const context = await browser.newContext({ storageState: STORAGE_PATH });
    const page = await context.newPage();
    page.setDefaultNavigationTimeout(NAV_TIMEOUT_MS);

    log('action', `Opening portal: ${OTS_URL}`);
    await page.goto(OTS_URL, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });

    // quick auth check
    if (await detectAuthExpiry(page)) throw new Error('SESSION_EXPIRED');

    // ensure we are on Quotation Requests tab
    const qrTab = page.getByText(/Quotation Requests/i).first();
    if ((await qrTab.count()) > 0) {
      try {
        await qrTab.click({ timeout: 7000 });
        await page.waitForTimeout(900);
      } catch (err) {
        log('warn', `Quotation Requests click failed: ${err.message}`);
      }
    }

    await maybeClickRefresh(page);

    if (await detectAuthExpiry(page)) throw new Error('SESSION_EXPIRED');

    const cardSelector = await pickCardSelector(page);
    await page.waitForSelector(cardSelector, { timeout: 45_000, state: 'visible' });

    // main full-load
    const loadResult = await loadAllCards(page, cardSelector);
    const cards = loadResult.cards;

    cardsFound = cards.length;
    loadedStatus = loadResult.stats.loaded_of_total;

    log(
      'info',
      `Load diagnostics: selector=${loadResult.stats.selector_used} loops=${loadResult.stats.loops} total_unique_refs=${cardsFound} end_reason=${loadResult.stats.end_reason} loaded_of_total=${
        loadedStatus ? `${loadedStatus.loaded}/${loadedStatus.total}` : 'n/a'
      } container=${loadResult.stats.container_tag}${loadResult.stats.container_class ? '.' + loadResult.stats.container_class : ''}`
    );

    // write output
    const rawPath = rawFilename();
    fs.writeFileSync(rawPath, JSON.stringify(cards, null, 2), 'utf8');
    newRawFileWritten = rawPath;
    log('success', `Wrote ${cards.length} cards to ${rawPath}`);

    if (cardsFound === 0) {
      await page.screenshot({ path: SCREENSHOT_PATH, fullPage: true });
      try {
        fs.writeFileSync(DEBUG_HTML_PATH, await page.content(), 'utf8');
      } catch {}
      await updateZeroCardStreak(true);

      const zeroFail = await shouldFailForZeroCards();
      errorMessage = zeroFail ? 'ZERO_CARDS_THRESHOLD' : '0';
      if (zeroFail) process.exitCode = 1;
    } else {
      await updateZeroCardStreak(false);
    }
  } catch (error) {
    errorMessage = error.message || 'UNKNOWN_ERROR';
    log('error', `Scraper failed: ${errorMessage}`);
    if (error.stack) console.error(error.stack);

    try {
      if (browser && browser.contexts().length) {
        const p = browser.contexts()[0].pages()[0];
        if (p) await p.screenshot({ path: ERROR_LATEST_SHOT, fullPage: true });
      }
    } catch {}

    process.exitCode = 1;
  } finally {
    if (browser) {
      try {
        await browser.close();
      } catch {}
    }

    appendLogLine(
      `${new Date().toISOString()} | cards_found=${cardsFound} | loaded=${
        loadedStatus ? `${loadedStatus.loaded}/${loadedStatus.total}` : 'n/a'
      } | raw=${newRawFileWritten || 'none'} | errors=${errorMessage}`
    );

    releaseLock();
  }

  // final JSON (pipeline reads stdout)
  console.log(
    JSON.stringify(
      {
        cardsFound,
        newRawFileWritten,
        loadedStatus,
        errors: errorMessage,
      },
      null,
      2
    )
  );
}

scrape();