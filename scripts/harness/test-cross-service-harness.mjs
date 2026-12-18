import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import {
  analyzeFrontendProject,
  buildEntryUrl,
  deduplicateCandidatePorts,
  joinServiceEntryUrl,
  normalizeBasePath,
} from '../../dist-server/server/frontendProjectAnalyzer.js';
import {
  detectLogLevel,
  extractStartupEndpointInfo,
  normalizeLoopbackEntryUrl,
  probeFrontendDevServerHttpReady,
} from '../../dist-server/server/readinessProbe.js';
import {
  resolveVerifiedFrontendStartUrl,
  verifyGroupScenarioSources,
} from '../../dist-server/server/scenarioSourceAudit.js';
import {
  buildCrossEndDiagnosisBundle,
  buildServiceRuntimeTruth,
  formatCrossEndDiagnosisForPrompt,
  synthesizeRootCauseFromBundle,
} from '../../dist-server/server/crossEndDiagnosis.js';
import {
  inspectProjectLaunchOptions,
  scanWorkspaceDirectory,
} from '../../dist-server/server/scanner.js';
import { ProcessManager } from '../../dist-server/server/processManager.js';
import { diagnoseLatestFailure } from '../../dist-server/shared/errorDiagnosis.js';
import { createMcpController, resolveServiceProbeUrl } from '../../dist-server/server/mcp.js';
import {
  findLocalBrowserExecutable,
  resolveTargetUrl,
} from '../../dist-server/server/browserRunner.js';
import { GroupScenarioRunner } from '../../dist-server/server/groupScenarioRunner.js';
import { createEmptyConfig } from '../../dist-server/server/storage.js';

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `servicedeck-${prefix}-`));
}

test('Problem 1: Static analysis detects Vue CLI serve script, framework ports, publicPath, and deduplicates conflicting ports', () => {
  const wsRoot = makeTempDir('p1-static');
  try {
    // Project A: Vue CLI with ONLY "serve" + "build" + "lint" (no "dev"), publicPath '/adsm_asp', devServer.port 8090
    const projA = path.join(wsRoot, 'adsm-asp-web');
    fs.mkdirSync(projA, { recursive: true });
    fs.writeFileSync(
      path.join(projA, 'package.json'),
      JSON.stringify({
        name: 'adsm-asp-web',
        scripts: {
          serve: 'vue-cli-service serve',
          build: 'vue-cli-service build',
          lint: 'vue-cli-service lint',
        },
        devDependencies: {
          '@vue/cli-service': '~5.0.8',
        },
      }),
      'utf-8'
    );
    fs.writeFileSync(
      path.join(projA, 'vue.config.js'),
      `
      // Commented out decoy config:
      // devServer: { port: 9999 }, publicPath: '/wrong_comment'
      const { defineConfig } = require('@vue/cli-service');
      module.exports = defineConfig({
        publicPath: '/adsm_asp',
        devServer: {
          host: '0.0.0.0',
          port: 8090,
        },
      });
      `,
      'utf-8'
    );

    const analyzedA = analyzeFrontendProject(projA);
    assert.equal(analyzedA.framework, 'vue-cli');
    assert.equal(analyzedA.chosenScript, 'serve');
    assert.equal(analyzedA.recommendedCommand, 'npm run serve');
    assert.equal(analyzedA.port, 8090);
    assert.equal(analyzedA.portExplicit, true);
    assert.equal(analyzedA.basePath, '/adsm_asp/');
    assert.equal(analyzedA.entryUrl, 'http://127.0.0.1:8090/adsm_asp/');

    const launchOptsA = inspectProjectLaunchOptions(projA);
    assert.ok(launchOptsA.length >= 1);
    assert.equal(launchOptsA[0].command, 'npm run serve');
    assert.match(launchOptsA[0].label, /推荐/);

    // Project B & C: Two Vue CLI projects with no explicit port -> default 8080 (NOT 5173), second auto-deduplicated to 8081
    const projB = path.join(wsRoot, 'vue-portal-b');
    fs.mkdirSync(projB, { recursive: true });
    fs.writeFileSync(
      path.join(projB, 'package.json'),
      JSON.stringify({
        name: 'vue-portal-b',
        scripts: { build: 'vue-cli-service build', serve: 'vue-cli-service serve' },
        devDependencies: { '@vue/cli-service': '^4.5.0' },
      }),
      'utf-8'
    );

    const projC = path.join(wsRoot, 'vue-portal-c');
    fs.mkdirSync(projC, { recursive: true });
    fs.writeFileSync(path.join(projC, 'yarn.lock'), '# yarn lockfile v1\n', 'utf-8');
    fs.writeFileSync(
      path.join(projC, 'package.json'),
      JSON.stringify({
        name: 'vue-portal-c',
        scripts: { test: 'jest', serve: 'vue-cli-service serve' },
        devDependencies: { '@vue/cli-service': '^4.5.0' },
      }),
      'utf-8'
    );
    fs.writeFileSync(
      path.join(projC, 'vue.config.js'),
      `module.exports = { publicPath: '/portal_c/' };`,
      'utf-8'
    );

    // Project D: Vite project with base '/ops' and server.port 5175
    const projD = path.join(wsRoot, 'vite-ops-d');
    fs.mkdirSync(projD, { recursive: true });
    fs.writeFileSync(path.join(projD, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf-8');
    fs.writeFileSync(
      path.join(projD, 'package.json'),
      JSON.stringify({
        name: 'vite-ops-d',
        scripts: { build: 'vite build', dev: 'vite' },
        devDependencies: { vite: '^6.0.0' },
      }),
      'utf-8'
    );
    fs.writeFileSync(
      path.join(projD, 'vite.config.ts'),
      `import { defineConfig } from 'vite';
       export default defineConfig({ base: '/ops', server: { port: 5175 } });`,
      'utf-8'
    );

    // Project E: Library with ONLY "build" and "lint" -> must NOT pick "build" or "dev"
    const projLib = path.join(wsRoot, 'shared-utils-lib');
    fs.mkdirSync(projLib, { recursive: true });
    fs.writeFileSync(
      path.join(projLib, 'package.json'),
      JSON.stringify({
        name: 'shared-utils-lib',
        scripts: { build: 'tsc', lint: 'eslint .' },
      }),
      'utf-8'
    );
    const analyzedLib = analyzeFrontendProject(projLib);
    assert.equal(analyzedLib.chosenScript, undefined);
    assert.equal(analyzedLib.recommendedCommand, undefined);

    const candidates = scanWorkspaceDirectory(wsRoot, []);
    const byName = Object.fromEntries(candidates.map((c) => [c.name, c]));
    assert.equal(byName['shared-utils-lib'], undefined, 'Non-runnable build-only library must not be added with a fake start script');

    assert.equal(byName['adsm-asp-web'].command, 'npm run serve');
    assert.equal(byName['adsm-asp-web'].port, 8090);
    assert.equal(byName['adsm-asp-web'].basePath, '/adsm_asp/');
    assert.equal(byName['adsm-asp-web'].entryUrl, 'http://127.0.0.1:8090/adsm_asp/');

    assert.equal(byName['vue-portal-b'].port, 8080);
    assert.equal(byName['vue-portal-c'].command, 'yarn serve');
    assert.equal(byName['vue-portal-c'].port, 8081);
    assert.ok(byName['vue-portal-c'].portConflictWarning, 'Duplicate default port 8080 should emit a conflict warning and shift to 8081');
    assert.equal(byName['vue-portal-c'].entryUrl, 'http://127.0.0.1:8081/portal_c/');

    assert.equal(byName['vite-ops-d'].command, 'pnpm dev');
    assert.equal(byName['vite-ops-d'].port, 5175);
    assert.equal(byName['vite-ops-d'].basePath, '/ops/');
    assert.equal(byName['vite-ops-d'].entryUrl, 'http://127.0.0.1:5175/ops/');

    // URL joining preserves publicPath without double-prefixing
    assert.equal(normalizeBasePath('/adsm_asp'), '/adsm_asp/');
    assert.equal(buildEntryUrl(5174, '/adsm_asp', '127.0.0.1'), 'http://127.0.0.1:5174/adsm_asp/');
    assert.equal(resolveTargetUrl('/', 'http://127.0.0.1:5174/adsm_asp/'), 'http://127.0.0.1:5174/adsm_asp/');
    assert.equal(resolveTargetUrl('/#/apply', 'http://127.0.0.1:5174/adsm_asp/'), 'http://127.0.0.1:5174/adsm_asp/#/apply');
    assert.equal(joinServiceEntryUrl('http://127.0.0.1:5174/adsm_asp/', '/adsm_asp/login'), 'http://127.0.0.1:5174/adsm_asp/login');
    assert.ok(deduplicateCandidatePorts);
  } finally {
    fs.rmSync(wsRoot, { recursive: true, force: true });
  }
});

test('Acceptance 1 (Problems 1+2+3): Vue CLI serve + publicPath /adsm_asp + occupied port shifts to port+1, rejects foreign PID, and waits for Webpack compile + HTTP probe', async () => {
  const projDir = makeTempDir('acc1-vue-webpack');
  const occupiedPort = await getFreePort();

  // Spawn an independent foreign child process holding occupiedPort so its PID is outside ServiceDeck's service tree
  const foreignScript = path.join(projDir, 'foreign-holder.cjs');
  fs.writeFileSync(
    foreignScript,
    `const http = require('node:http');
     const port = Number(process.argv[2]);
     const srv = http.createServer((_req, res) => {
       res.writeHead(200, { 'Content-Type': 'text/html' });
       res.end('<html><body>Foreign Service on ' + port + '</body></html>');
     });
     srv.listen(port, '127.0.0.1', () => {
       process.stdout.write('FOREIGN_LISTENING:' + port + '\\n');
     });
     setInterval(() => {}, 1000);`,
    'utf-8'
  );

  const foreignChild = spawn(process.execPath, [foreignScript, String(occupiedPort)], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Foreign server failed to listen in time')), 8000);
    foreignChild.stdout.on('data', (chunk) => {
      if (String(chunk).includes(`FOREIGN_LISTENING:${occupiedPort}`)) {
        clearTimeout(timer);
        resolve();
      }
    });
    foreignChild.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Foreign server exited prematurely with code ${code}`));
    });
  });

  // Fake Vue CLI / Webpack Dev Server:
  // 1) Detects occupiedPort is taken -> shifts to occupiedPort + 1 (or next free port)
  // 2) Immediately binds TCP socket & prints pre-compile "Project is running at ..."
  // 3) Holds /adsm_asp/ HTTP requests (or serves uncompiled <%= BASE_URL %> on /) for ~900ms while Webpack compiles
  // 4) After 900ms, finishes compilation, prints "Compiled successfully" + "App running at: - Local: http://localhost:<actual>/adsm_asp/", and serves compiled HTML
  const fakeVueCli = path.join(projDir, 'fake-vue-cli.cjs');
  fs.writeFileSync(
    fakeVueCli,
    `const http = require('node:http');
     const net = require('node:net');

     function findNextPort(startPort) {
       return new Promise((resolve) => {
         const probe = net.createServer();
         probe.once('error', () => resolve(findNextPort(startPort + 1)));
         probe.listen(startPort, '127.0.0.1', () => {
           const p = probe.address().port;
           probe.close(() => resolve(p));
         });
       });
     }

     (async () => {
       const configured = ${occupiedPort};
       const actual = await findNextPort(configured);
       let compiled = false;
       const pendingResponses = [];

       const rawUncompiledHtml = '<!DOCTYPE html><html><head><link rel="icon" href="<%= BASE_URL %>favicon.ico"><title><%= htmlWebpackPlugin.options.title %></title></head><body><div id="app"></div></body></html>';
       const compiledHtml = '<!DOCTYPE html><html><head><link rel="icon" href="/adsm_asp/favicon.ico"><title>ADSM ASP Ready</title></head><body><div id="app">Compiled Vue App</div><script src="/adsm_asp/js/app.js"></script></body></html>';

       const server = http.createServer((req, res) => {
         const u = req.url || '/';
         if (!u.startsWith('/adsm_asp')) {
           // Bare root fallback to uncompiled public/index.html
           res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
           res.end(rawUncompiledHtml);
           return;
         }
         if (!compiled) {
           // webpack-dev-server holds incoming requests while bundle is compiling
           pendingResponses.push(res);
           return;
         }
         res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
         res.end(compiledHtml);
       });

       server.listen(actual, '127.0.0.1', () => {
         console.error('Browserslist: browsers data (caniuse-lite) is 9 months old.');
         console.error('[hardsource:8f3e2a11] Using 96 MB of disk space.');
         console.error('[hardsource:8f3e2a11] Reading from cache 8f3e2a11...');
         console.log(' INFO  Starting development server...');
         console.log('Project is running at http://localhost:' + actual + '/');
         console.log('webpack output is served from /adsm_asp/');

         setTimeout(() => {
           compiled = true;
           console.log(' DONE  Compiled successfully in 920ms');
           console.log('');
           console.log('  App running at:');
           console.log('  - Local:   http://localhost:' + actual + '/adsm_asp/');
           while (pendingResponses.length > 0) {
             const r = pendingResponses.shift();
             if (!r.writableEnded) {
               r.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
               r.end(compiledHtml);
             }
           }
         }, 950);
       });
     })();`,
    'utf-8'
  );

  fs.writeFileSync(
    path.join(projDir, 'package.json'),
    JSON.stringify({
      name: 'adsm-asp-frontend',
      scripts: {
        serve: `node "${fakeVueCli}"`,
      },
      devDependencies: {
        '@vue/cli-service': '^5.0.0',
      },
    }),
    'utf-8'
  );
  fs.writeFileSync(
    path.join(projDir, 'vue.config.js'),
    `module.exports = {
       publicPath: '/adsm_asp',
       devServer: { port: ${occupiedPort} }
     };`,
    'utf-8'
  );

  const pm = new ProcessManager({
    onStatusChange() {},
    onLogsBatch() {},
    onLogsCleared() {},
  });

  try {
    // Step A: Static project analysis selects "npm run serve", occupiedPort, and '/adsm_asp/'
    const analyzed = analyzeFrontendProject(projDir);
    assert.equal(analyzed.chosenScript, 'serve');
    assert.equal(analyzed.recommendedCommand, 'npm run serve');
    assert.equal(analyzed.port, occupiedPort);
    assert.equal(analyzed.basePath, '/adsm_asp/');

    const svc = {
      id: 'svc-adsm-asp',
      name: 'adsm-asp-frontend',
      type: 'node',
      cwd: projDir,
      command: analyzed.recommendedCommand,
      port: analyzed.port,
      basePath: analyzed.basePath,
      springConfigFiles: [],
      discoveredEnvFiles: [],
      envGroupIds: [],
      vars: [],
      presets: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const cfg = { ...createEmptyConfig(), services: [svc] };

    await pm.startService(svc, cfg, { clearPreviousLogs: true });

    // Step B: At ~400ms, foreign process is listening on occupiedPort AND fake-vue-cli has bound shifted TCP port
    // pre-compilation. ServiceDeck MUST NOT falsely mark ready yet!
    await new Promise((r) => setTimeout(r, 400));
    const midRt = pm.getRuntime(svc.id);
    assert.equal(
      midRt.status,
      'starting',
      `Service must remain 'starting' while Webpack is still compiling (got ${midRt.status})`
    );

    // Step C: Wait for Webpack compilation + HTTP readiness probe on /adsm_asp/
    await pm.waitForServiceReady(svc.id, 15000);
    const finalRt = pm.getRuntime(svc.id);
    assert.equal(finalRt.status, 'running', `Expected running status, got ${JSON.stringify(finalRt)}`);
    assert.equal(finalRt.readiness?.status, 'ready');
    assert.equal(finalRt.readiness?.method, 'http');
    assert.equal(finalRt.configuredPort, occupiedPort);
    assert.ok(
      finalRt.actualPort && finalRt.actualPort !== occupiedPort,
      `Expected shifted actualPort != ${occupiedPort}, got ${finalRt.actualPort}`
    );
    assert.equal(finalRt.detectedPort, finalRt.actualPort);
    assert.equal(finalRt.portPidVerified, true);
    assert.equal(finalRt.entryUrl, `http://127.0.0.1:${finalRt.actualPort}/adsm_asp/`);
    assert.equal(
      resolveServiceProbeUrl(svc, finalRt.actualPort, '/', finalRt.entryUrl),
      `http://127.0.0.1:${finalRt.actualPort}/adsm_asp/`
    );

    // Also verify Browserslist & hardsource stderr emitted during startup produced 0 errors!
    assert.equal(finalRt.errorCount, 0, 'Benign Browserslist / hardsource stderr must not increment errorCount');

    // Direct check on probeFrontendDevServerHttpReady: bare root (uncompiled <%= BASE_URL %>) must fail, /adsm_asp/ must pass
    const bareRootProbe = await probeFrontendDevServerHttpReady(
      `http://127.0.0.1:${finalRt.actualPort}/`,
      2500
    );
    assert.equal(bareRootProbe.ready, false);
    assert.match(bareRootProbe.reason || '', /BASE_URL|未编译/);

    const validEntryProbe = await probeFrontendDevServerHttpReady(finalRt.entryUrl, 2500);
    assert.equal(validEntryProbe.ready, true);
    assert.equal(validEntryProbe.status, 200);
  } finally {
    await pm.stopAll().catch(() => {});
    pm.dispose();
    try {
      foreignChild.kill('SIGKILL');
    } catch {
      // ignore
    }
    fs.rmSync(projDir, { recursive: true, force: true });
  }
});

test('Acceptance 2 (Problem 4): Browserslist, HardSourceWebpackPlugin, and webpack.Progress stderr outputs are not counted as ERROR', async () => {
  const benignStderrCases = [
    {
      line: 'Browserslist: browsers data (caniuse-lite) is 10 months old. Please run:',
      expected: 'WARN',
    },
    {
      line: '  npx update-browserslist-db@latest',
      expected: 'WARN',
    },
    {
      line: '[hardsource:3d91f0c2] Writing new cache 3d91f0c2...',
      expected: 'INFO',
    },
    {
      line: '[hardsource:3d91f0c2] Using 152 MB of disk space.',
      expected: 'INFO',
    },
    {
      line: '[hardsource:3d91f0c2] Reading from cache 3d91f0c2...',
      expected: 'INFO',
    },
    {
      line: '<s> [webpack.Progress] 74% building 520/560 modules 40 active',
      expected: 'INFO',
    },
    {
      line: '(node:20480) [DEP0060] DeprecationWarning: The `util._extend` API is deprecated.',
      expected: 'WARN',
    },
  ];

  for (const c of benignStderrCases) {
    assert.equal(
      detectLogLevel(c.line, 'stderr'),
      c.expected,
      `Expected stderr line "${c.line}" to be ${c.expected}`
    );
  }

  // Genuine stderr failures must still be classified as ERROR
  for (const errLine of [
    'npm ERR! Missing script: "dev"',
    'Uncaught SyntaxError: Unexpected token \'<\'',
    'Error: listen EADDRINUSE: address already in use :::8080',
    'ERROR  Failed to compile with 2 errors',
    '[hardsource:3d91f0c2] Could not freeze module: Error: corrupt cache',
  ]) {
    assert.equal(detectLogLevel(errLine, 'stderr'), 'ERROR', `Expected "${errLine}" to be ERROR`);
  }

  // Verify ProcessManager + diagnoseLatestFailure + MCP diagnose_service end-to-end
  const pm = new ProcessManager({
    onStatusChange() {},
    onLogsBatch() {},
    onLogsCleared() {},
  });
  try {
    const svc = {
      id: 'svc-log-level',
      name: 'vue-webpack-web',
      type: 'node',
      cwd: process.cwd(),
      command: 'npm run serve',
      port: 8090,
      basePath: '/adsm_asp/',
      springConfigFiles: [],
      discoveredEnvFiles: [],
      envGroupIds: [],
      vars: [],
      presets: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    pm.runtimes.set(svc.id, {
      ...pm.getRuntime(svc.id),
      status: 'running',
      configuredPort: 8090,
      detectedPort: 8090,
    });
    for (const c of benignStderrCases) {
      pm.appendExternalLog(svc.id, c.line, 'stderr');
    }
    pm.appendExternalLog(svc.id, '  - Local:   http://localhost:8090/adsm_asp/', 'stdout');

    const rt = pm.getRuntime(svc.id);
    assert.equal(rt.errorCount, 0);
    assert.ok(rt.warnCount >= 2);

    const logs = pm.getLogs(svc.id);
    const diag = diagnoseLatestFailure(logs, svc, rt, { allowNonErrorStatus: true });
    assert.equal(diag, null, 'Benign stderr lines must not produce a false failure diagnosis');

    const cfg = {
      ...createEmptyConfig(),
      services: [svc],
      mcp: { enabled: true, mode: 'readonly', modeConfirmedByUser: true },
    };
    const mcp = createMcpController({
      getConfig: () => cfg,
      commitConfig: async (fn) => fn(cfg),
      pm,
      getPort: () => 19527,
      getAuthToken: () => 'test-token',
    });

    const req = {
      headers: {},
      body: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'diagnose_service', arguments: { service: svc.id } },
      },
    };
    let rpcPayload = null;
    const res = {
      setHeader() {},
      status() {
        return this;
      },
      json(obj) {
        rpcPayload = obj;
      },
      end() {},
    };
    await mcp.handlePost(req, res);
    const toolJson = JSON.parse(rpcPayload.result.content[0].text);
    assert.equal(toolJson.healthy, true);
    assert.equal(toolJson.errorCount, 0);
    assert.deepEqual(toolJson.recentErrorLogIds, []);
    assert.equal(toolJson.service.entryUrl, 'http://127.0.0.1:8090/adsm_asp/');
  } finally {
    pm.dispose();
  }
});

test('Problem 5: Bi-directional frontend-backend source audit flags missing frontend UI and verifies real Vue routes', () => {
  const wsRoot = makeTempDir('p5-audit');
  try {
    // Spring Boot backend with /api/v1/entryExternalCarApply and /api/v1/visitor/apply
    const backDir = path.join(wsRoot, 'park-backend');
    const ctrlDir = path.join(backDir, 'src', 'main', 'java', 'com', 'demo', 'controller');
    fs.mkdirSync(ctrlDir, { recursive: true });
    fs.writeFileSync(
      path.join(ctrlDir, 'ExternalCarController.java'),
      `package com.demo.controller;
       import org.springframework.web.bind.annotation.*;

       @RestController
       @RequestMapping("/api/v1")
       public class ExternalCarController {
           /** 外部车辆入场申请提交 */
           @PostMapping("/entryExternalCarApply")
           public Object applyExternalCar() { return null; }

           /** 访客预约记录查询 */
           @GetMapping("/visitor/list")
           public Object listVisitors() { return null; }
       }`,
      'utf-8'
    );

    // Vue 2 H5 frontend branch that ONLY implements /visitor/list (does NOT implement /entryExternalCarApply or 外部车辆)
    const frontDir = path.join(wsRoot, 'park-h5');
    fs.mkdirSync(path.join(frontDir, 'src', 'router'), { recursive: true });
    fs.mkdirSync(path.join(frontDir, 'src', 'api'), { recursive: true });
    fs.mkdirSync(path.join(frontDir, 'src', 'views'), { recursive: true });
    fs.writeFileSync(
      path.join(frontDir, 'package.json'),
      JSON.stringify({
        name: 'park-h5',
        scripts: { serve: 'vue-cli-service serve' },
        dependencies: { vue: '^2.7.0', 'vue-router': '^3.6.5' },
        devDependencies: { '@vue/cli-service': '^5.0.0' },
      }),
      'utf-8'
    );
    fs.writeFileSync(
      path.join(frontDir, 'src', 'router', 'index.js'),
      `import Vue from 'vue';
       import VueRouter from 'vue-router';
       Vue.use(VueRouter);
       const routes = [
         { path: '/login', name: 'Login', meta: { title: '用户登录' } },
         { path: '/visitor/list', name: 'VisitorList', meta: { title: '访客预约列表' } },
       ];
       export default new VueRouter({ routes });`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(frontDir, 'src', 'api', 'visitor.js'),
      `import axios from 'axios';
       export const fetchVisitorList = () => axios.get('/api/v1/visitor/list');`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(frontDir, 'src', 'views', 'VisitorList.vue'),
      `<template><div data-testid="visitor-list">访客预约列表</div></template>`,
      'utf-8'
    );

    const backendSvc = {
      id: 'svc-park-api',
      name: 'park-backend',
      type: 'spring',
      cwd: backDir,
      command: 'mvn spring-boot:run',
      port: 8080,
      springConfigFiles: [],
      discoveredEnvFiles: [],
      envGroupIds: [],
      vars: [],
      presets: [],
      createdAt: 1,
      updatedAt: 1,
    };
    const frontendSvc = {
      id: 'svc-park-h5',
      name: 'park-h5',
      type: 'node',
      cwd: frontDir,
      command: 'npm run serve',
      port: 8091,
      basePath: '/h5/',
      springConfigFiles: [],
      discoveredEnvFiles: [],
      envGroupIds: [],
      vars: [],
      presets: [],
      createdAt: 1,
      updatedAt: 1,
    };

    // Case 1: Backend has /api/v1/entryExternalCarApply, frontend branch lacks it -> must warn & suggest api_only
    const missingAudit = verifyGroupScenarioSources(
      '测试移动端外部车辆入场申请流程 (/api/v1/entryExternalCarApply)',
      [
        { svc: backendSvc, role: 'backend' },
        { svc: frontendSvc, role: 'h5' },
      ]
    );
    assert.equal(missingAudit.verification.status, 'frontend_missing_ui');
    assert.equal(missingAudit.verification.suggestApiOnlyFallback, true);
    assert.match(missingAudit.verification.warningMessage || '', /前端未找到对应页面\/接口调用/);
    assert.ok(
      missingAudit.verification.missingInFrontendEndpoints.some((e) =>
        e.includes('/api/v1/entryExternalCarApply')
      )
    );

    // Case 2: Add the route & API call to the frontend -> status becomes 'verified' with hash entry route '/#/external-car/apply'
    fs.writeFileSync(
      path.join(frontDir, 'src', 'router', 'index.js'),
      `import Vue from 'vue';
       import VueRouter from 'vue-router';
       Vue.use(VueRouter);
       const routes = [
         { path: '/login', name: 'Login', meta: { title: '用户登录' } },
         { path: '/visitor/list', name: 'VisitorList', meta: { title: '访客预约列表' } },
         { path: '/external-car/apply', name: 'ExternalCarApply', meta: { title: '外部车辆申请' } },
       ];
       export default new VueRouter({ routes });`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(frontDir, 'src', 'api', 'externalCar.js'),
      `import request from './request';
       export function submitExternalCar(data) {
         return request({ url: '/api/v1/entryExternalCarApply', method: 'post', data });
       }`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(frontDir, 'src', 'views', 'ExternalCarApply.vue'),
      `<template><div data-testid="external-car-form">外部车辆入场申请</div></template>`,
      'utf-8'
    );

    const verifiedAudit = verifyGroupScenarioSources(
      '测试移动端外部车辆入场申请流程 (/api/v1/entryExternalCarApply)',
      [
        { svc: backendSvc, role: 'backend' },
        { svc: frontendSvc, role: 'h5' },
      ]
    );
    assert.equal(verifiedAudit.verification.status, 'verified');
    assert.equal(verifiedAudit.verification.suggestApiOnlyFallback, false);
    assert.equal(verifiedAudit.recommendedStartServiceId, 'svc-park-h5');
    assert.equal(verifiedAudit.recommendedStartUrl, '/#/external-car/apply');

    const h5Scan = verifiedAudit.frontendScans.get('svc-park-h5');
    assert.equal(
      resolveVerifiedFrontendStartUrl('/non-existent-route', h5Scan, verifiedAudit.recommendedStartUrl),
      '/#/external-car/apply'
    );
  } finally {
    fs.rmSync(wsRoot, { recursive: true, force: true });
  }
});

test('Acceptance 3 (Problem 6): Wrong path returning uncompiled public/index.html produces Network 404/text-html details, HTML <head> digest, and pinpoints missing publicPath', async () => {
  // Part A: Deterministic unit verification of CrossEndDiagnosisBundle & root-cause synthesis
  const svc = {
    id: 'svc-adsm-fe',
    name: 'adsm-asp-web',
    type: 'node',
    cwd: process.cwd(),
    command: 'npm run serve',
    port: 5173,
    basePath: '/adsm_asp/',
    springConfigFiles: [],
    discoveredEnvFiles: [],
    envGroupIds: [],
    vars: [],
    presets: [],
    createdAt: 1,
    updatedAt: 1,
  };
  const rt = {
    serviceId: svc.id,
    status: 'running',
    pid: process.pid,
    configuredPort: 5173,
    actualPort: 5174,
    portPidVerified: true,
    detectedPort: 5174,
    entryUrl: 'http://127.0.0.1:5174/adsm_asp/',
    detectedUrls: ['http://127.0.0.1:5174/adsm_asp/'],
    startupKeyLines: [
      'DONE  Compiled successfully in 1420ms',
      '- Local:   http://localhost:5174/adsm_asp/',
    ],
    errorCount: 0,
    warnCount: 0,
    logCount: 10,
  };

  const runtimeTruth = buildServiceRuntimeTruth(svc, rt, [], 'frontend');
  assert.equal(runtimeTruth.configuredPort, 5173);
  assert.equal(runtimeTruth.actualPort, 5174);
  assert.equal(runtimeTruth.entryUrl, 'http://127.0.0.1:5174/adsm_asp/');

  const bundle = buildCrossEndDiagnosisBundle({
    networkAnomalies: [
      {
        url: 'http://127.0.0.1:5174/%3C%=%20BASE_URL%20%%3Estatic/env.js',
        method: 'GET',
        status: 404,
        contentType: 'text/html; charset=utf-8',
        resourceType: 'script',
        reason: 'http_error',
      },
      {
        url: 'http://127.0.0.1:5174/js/app.js',
        method: 'GET',
        status: 200,
        contentType: 'text/html; charset=UTF-8',
        resourceType: 'script',
        reason: 'html_returned_for_asset',
      },
    ],
    pageHtmlDigest: {
      url: 'http://127.0.0.1:5174/',
      title: '<%= htmlWebpackPlugin.options.title %>',
      headHtml:
        '<head><meta charset="utf-8"><link rel="icon" href="<%= BASE_URL %>favicon.ico"><script src="<%= BASE_URL %>static/env.js"></script></head>',
      bodyHtml: '<body><div id="app"></div><script src="/js/app.js"></script></body>',
      uncompiledTemplateTokens: ['<%= BASE_URL %>'],
    },
    serviceRuntimeTruth: [runtimeTruth],
    consoleErrors: ["Uncaught: SyntaxError: Unexpected token '<'"],
    correlatedBackendErrors: [],
  });

  const promptBlock = formatCrossEndDiagnosisForPrompt(bundle);
  assert.match(promptBlock, /HTTP_404/);
  assert.match(promptBlock, /ASSET_RETURNED_HTML/);
  assert.match(promptBlock, /<%= BASE_URL %>/);
  assert.match(promptBlock, /configuredPort=5173, actualPort=5174/);
  assert.match(promptBlock, /http:\/\/127\.0\.0\.1:5174\/adsm_asp\//);

  const rootCause = synthesizeRootCauseFromBundle('等待业务首屏元素超时', bundle);
  assert.match(rootCause, /publicPath/);
  assert.match(rootCause, /\/adsm_asp\//);
  assert.match(rootCause, /<%= BASE_URL %>/);

  // Part B: Real headless browser end-to-end verification (when Edge/Chrome is installed)
  const browserExe = findLocalBrowserExecutable();
  if (!browserExe) return;

  const tmpDataDir = makeTempDir('acc3-browser');
  const server = http.createServer((req, res) => {
    const u = req.url || '/';
    if (u.startsWith('/adsm_asp')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!DOCTYPE html><html><head><title>ADSM</title></head><body><h1>Compiled ADSM App</h1></body></html>');
      return;
    }
    if (u.includes('env.js') || u.includes('BASE_URL')) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Cannot GET ' + u);
      return;
    }
    if (u === '/app.bundle.js') {
      // Dev-server historyApiFallback mistakenly returning raw HTML for a <script> tag!
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!DOCTYPE html><html><head><link href="<%= BASE_URL %>favicon.ico"></head><body>fallback</body></html>');
      return;
    }
    // Bare root '/' returns raw uncompiled public/index.html
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html>
<html>
  <head>
    <meta charset="utf-8">
    <title>Raw Uncompiled Index</title>
    <link rel="stylesheet" href="<%= BASE_URL %>static/env.js">
    <script src="/app.bundle.js"></script>
  </head>
  <body>
    <div id="app"></div>
  </body>
</html>`);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const srvPort = server.address().port;

  const pm = new ProcessManager({
    onStatusChange() {},
    onLogsBatch() {},
    onLogsCleared() {},
  });

  try {
    const liveSvc = {
      ...svc,
      id: 'svc-live-adsm',
      port: srvPort,
      basePath: '/adsm_asp/',
    };
    // Seed runtime truth as an already-running Vue CLI dev server serving /adsm_asp/
    pm.appendExternalLog(liveSvc.id, `  - Local:   http://localhost:${srvPort}/adsm_asp/`, 'stdout');
    const liveRt = {
      ...pm.getRuntime(liveSvc.id),
      status: 'running',
      configuredPort: srvPort,
      actualPort: srvPort,
      detectedPort: srvPort,
      portPidVerified: true,
      entryUrl: normalizeLoopbackEntryUrl(
        srvPort,
        '/adsm_asp/',
        `http://localhost:${srvPort}/adsm_asp/`
      ),
    };
    pm.runtimes.set(liveSvc.id, liveRt);

    const group = {
      id: 'grp-acc3',
      name: 'ADSM Cross-End Group',
      launchMode: 'parallel',
      items: [{ serviceId: liveSvc.id }],
      vars: [],
      scenarios: [
        {
          id: 'gsc-wrong-root',
          name: '错误访问裸根路径触发白屏诊断',
          goal: '访问 ADSM 首屏并看到业务欢迎文案',
          startServiceId: liveSvc.id,
          // Intentionally navigate to explicit bare root URL (missing /adsm_asp/) to reproduce the exact user bug!
          frozenActions: [
            {
              id: 'fa-1',
              serviceId: liveSvc.id,
              kind: 'goto',
              url: `http://127.0.0.1:${srvPort}/`,
            },
            {
              id: 'fa-2',
              serviceId: liveSvc.id,
              kind: 'assert_text',
              value: 'Compiled ADSM App',
              timeoutMs: 1200,
            },
          ],
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ],
    };
    const cfg = { ...createEmptyConfig(), services: [liveSvc], groups: [group] };
    const runner = new GroupScenarioRunner(pm, () => {});
    const started = await runner.startRun(group, cfg, group.scenarios[0], {
      mode: 'frozen_replay',
      headed: false,
    });

    let finishedRun = null;
    for (let i = 0; i < 120; i++) {
      await new Promise((r) => setTimeout(r, 200));
      const runs = runner.getRuns(group.id);
      const cur = runs.find((r) => r.runId === started.runId);
      if (cur && cur.status !== 'running') {
        finishedRun = cur;
        break;
      }
    }

    assert.ok(finishedRun, 'Frozen replay run must finish');
    assert.equal(finishedRun.status, 'failed');
    assert.ok(finishedRun.diagnosisBundle, 'Failed run must include CrossEndDiagnosisBundle');

    const db = finishedRun.diagnosisBundle;
    assert.ok(
      db.networkAnomalies.some((a) => a.status === 404 && a.reason === 'http_error'),
      `Expected HTTP 404 in networkAnomalies: ${JSON.stringify(db.networkAnomalies)}`
    );
    assert.ok(
      db.networkAnomalies.some(
        (a) => a.reason === 'html_returned_for_asset' && (a.contentType || '').includes('text/html')
      ),
      `Expected html_returned_for_asset in networkAnomalies: ${JSON.stringify(db.networkAnomalies)}`
    );
    assert.ok(db.pageHtmlDigest, 'Expected pageHtmlDigest to be captured');
    assert.match(db.pageHtmlDigest.headHtml, /(?:<%=|&lt;%=)\s*BASE_URL\s*(?:%>|%&gt;)/);
    assert.ok(
      (db.pageHtmlDigest.uncompiledTemplateTokens || []).includes('<%= BASE_URL %>'),
      `Expected normalized <%= BASE_URL %> token in pageHtmlDigest: ${JSON.stringify(db.pageHtmlDigest)}`
    );
    assert.equal(db.serviceRuntimeTruth[0].entryUrl, `http://127.0.0.1:${srvPort}/adsm_asp/`);
    assert.match(
      finishedRun.rootCauseAnalysis || '',
      /publicPath|\/adsm_asp\//,
      `Expected rootCauseAnalysis to pinpoint missing publicPath '/adsm_asp/': ${finishedRun.rootCauseAnalysis}`
    );
  } finally {
    pm.dispose();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
});
