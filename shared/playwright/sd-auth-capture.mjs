import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { chromium } from '@playwright/test';

const cfgRaw = process.env.SERVICEDECK_CAPTURE_CFG;
if (!cfgRaw) {
  process.stderr.write('Missing SERVICEDECK_CAPTURE_CFG\n');
  process.exit(2);
}
const cfg = JSON.parse(cfgRaw);

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

const browser = await chromium.launch({
  headless: false,
  executablePath: cfg.browserExe,
  args: ['--no-first-run', '--no-default-browser-check'],
});

const ctxOpts = { viewport: { width: 1280, height: 820 } };
if (cfg.outFile && fs.existsSync(cfg.outFile)) {
  try {
    ctxOpts.storageState = cfg.outFile;
  } catch {
    // start clean if existing file is corrupted
  }
}

const context = await browser.newContext(ctxOpts);
const page = await context.newPage();

let finished = false;
async function cleanup(code = 0) {
  if (finished) return;
  finished = true;
  try {
    await browser.close();
  } catch {
    // ignore
  }
  process.exit(code);
}

browser.on('disconnected', () => {
  if (!finished) {
    emit({ event: 'closed' });
    finished = true;
    process.exit(0);
  }
});

try {
  await page.goto(cfg.targetUrl, { waitUntil: 'domcontentloaded', timeout: 25000 });
} catch {
  // allow manual navigation even if initial page load is slow
}

emit({ event: 'ready', url: page.url() });

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const cmd = String(line || '').trim().toUpperCase();
  if (cmd === 'SAVE') {
    try {
      fs.mkdirSync(path.dirname(cfg.outFile), { recursive: true });
      await context.storageState({ path: cfg.outFile });
      const raw = fs.readFileSync(cfg.outFile, 'utf-8');
      const parsed = JSON.parse(raw);
      emit({
        event: 'saved',
        cookies: Array.isArray(parsed.cookies) ? parsed.cookies.length : 0,
        origins: Array.isArray(parsed.origins) ? parsed.origins.length : 0,
        bytes: Buffer.byteLength(raw, 'utf-8'),
      });
      await cleanup(0);
    } catch (err) {
      emit({ event: 'error', message: err instanceof Error ? err.message : String(err) });
      await cleanup(1);
    }
  } else if (cmd === 'CANCEL') {
    emit({ event: 'cancelled' });
    await cleanup(0);
  }
});
