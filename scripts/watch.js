const path = require('path');
const { spawn } = require('child_process');

const INTERVAL_MINUTES = Number(process.env.SCRAPE_INTERVAL_MINUTES || 15);
const INTERVAL_MS = Math.max(1, INTERVAL_MINUTES) * 60 * 1000;
const ROOT = path.resolve(__dirname, '..');

const log = (level, message) => {
  const stamp = new Date().toISOString();
  console.log(`[${level.toUpperCase()}] ${stamp} ${message}`);
};

async function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runOnce() {
  return new Promise((resolve) => {
    const child = spawn('node', [path.join(ROOT, 'scripts', 'pipeline.js')], {
      stdio: 'inherit',
      cwd: ROOT,
      env: process.env,
    });

    child.on('exit', (code) => {
      resolve(code);
    });
  });
}

async function watchLoop() {
  log('info', `Starting watch mode. Interval: ${INTERVAL_MINUTES} minute(s). Ctrl+C to stop.`);
  while (true) {
    try {
      const code = await runOnce();
      if (code && code !== 0) {
        log('warn', `scrape exited with code ${code}`);
      }
    } catch (err) {
      log('error', `Watch loop encountered error: ${err.message}`);
    }
    await delay(INTERVAL_MS);
  }
}

watchLoop();
