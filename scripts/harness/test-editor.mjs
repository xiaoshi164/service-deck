import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { build } from 'vite';

test('Editor preserves in-flight edits and other tabs, and Git details are clickable', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'servicedeck-editor-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  process.env.SERVICEDECK_DATA_DIR = dir;
  process.env.SERVICEDECK_PORT = '0';
  const { findLocalBrowserExecutable } = await import('../../dist-server/server/browserRunner.js');
  const browser = findLocalBrowserExecutable();
  if (!browser) return t.skip('Set SERVICEDECK_BROWSER_PATH to run the editor test');

  await build({
    configFile: false,
    logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"' },
    build: {
      outDir: dir,
      emptyOutDir: false,
      copyPublicDir: false,
      lib: {
        entry: 'scripts/harness/editor-fixture.jsx',
        name: 'EditorTest',
        formats: ['iife'],
        fileName: () => 'editor.js',
      },
    },
  });
  const css = fs.readdirSync('dist/assets').find(name => /^index-.*\.css$/.test(name));
  assert.ok(css, 'Build the web app before running the editor test');
  fs.copyFileSync(path.join('dist/assets', css), path.join(dir, 'editor.css'));
  const page = path.join(dir, 'index.html');
  fs.writeFileSync(page, `<meta charset="utf-8"><link rel="stylesheet" href="editor.css">
    <div id="root" style="height:540px;width:1100px"></div>
    <output id="result">pending</output><script src="editor.js"></script>`);
  const html = execFileSync(browser, [
    '--headless', '--no-first-run', '--disable-background-networking', '--disable-gpu',
    '--window-size=1200,800', '--user-data-dir=' + path.join(dir, 'profile'),
    '--virtual-time-budget=6000', '--dump-dom', pathToFileURL(page).href,
  ], { windowsHide: true, timeout: 30000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(html.match(/<output id="result">([^<]*)<\/output>/)?.[1], 'pass');
});
