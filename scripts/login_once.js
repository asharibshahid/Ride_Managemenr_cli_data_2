const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
const readline = require('readline');

const PORTAL_URL = 'https://suppliers.ots-system.net/';
const STORAGE_PATH = path.resolve(__dirname, '..', 'storageState.json');
const NAV_TIMEOUT_MS = 45_000;
const POST_LOGIN_SETTLE_MS = 1_000;

const log = (level, message) => {
  const stamp = new Date().toISOString();
  console.log(`[${level.toUpperCase()}] ${stamp} ${message}`);
};

const waitForEnter = (promptMessage) =>
  new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    rl.question(promptMessage, () => {
      rl.close();
      resolve();
    });
  });

async function main() {
  log('info', 'Starting Playwright login helper (headed Chromium).');
  let browser;

  try {
    log('action', 'Launching Chromium...');
    browser = await chromium.launch({ headless: false });

    const context = await browser.newContext();
    const page = await context.newPage();
    page.setDefaultNavigationTimeout(NAV_TIMEOUT_MS);

    log('action', `Opening portal: ${PORTAL_URL}`);
    await page.goto(PORTAL_URL, { waitUntil: 'networkidle' });

    log(
      'action',
      'Please complete the login manually in the opened browser window.'
    );
    await waitForEnter(
      'Press Enter here after you are fully logged in and the portal is loaded: '
    );

    log('info', 'Waiting briefly to let any final requests finish...');
    await page.waitForTimeout(POST_LOGIN_SETTLE_MS);

    log('action', `Saving storage state to ${STORAGE_PATH}`);
    await context.storageState({ path: STORAGE_PATH });

    const stats = fs.statSync(STORAGE_PATH);
    log('success', `storageState.json saved (${stats.size} bytes).`);
  } catch (error) {
    log('error', `Login helper failed: ${error.message}`);
    if (error.stack) {
      console.error(error.stack);
    }
    process.exitCode = 1;
  } finally {
    if (browser) {
      log('info', 'Closing browser...');
      await browser.close();
    }
  }
}

main();
