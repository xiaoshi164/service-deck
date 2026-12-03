#!/usr/bin/env node
/**
 * ServiceDeck Deterministic Black-Box Verification Harness
 *
 * Works against:
 *   1. Self-spawned isolated Node backend (default — uses os.tmpdir() + ephemeral port 0)
 *   2. Any live ServiceDeck server (e.g., Windows Tauri EXE) via:
 *      node scripts/harness/verify-backend.mjs --url http://127.0.0.1:19527 --token <TOKEN>
 *
 * Verifies:
 *   - Loopback Auth & Origin guard (401 without token, 403 bad Origin)
 *   - Corrupted config.json preservation (self-spawned mode)
 *   - MCP handshake version parity + 16-tool inventory
 *   - MCP readonly-by-default enforcement
 *   - probe_service_http SSRF guard (blocks non-loopback / userinfo spoof URLs)
 *   - End-to-end Runtime Harness PASS loop (verify_service -> ready -> HTTP probe -> stop -> port truly closed)
 *   - End-to-end Runtime Harness FAIL + root-cause diagnosis loop (port_conflict extraction)
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..', '..');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8'));

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--url' && argv[i + 1]) args.url = argv[++i].replace(/\/+$/, '');
    else if (argv[i] === '--token' && argv[i + 1]) args.token = argv[++i];
  }
  return args;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function isTcpPortOpen(port, timeoutMs = 400) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    const done = (open) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

async function waitForFileJson(filePath, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      try {
        return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      } catch {
        // still writing
      }
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

async function spawnIsolatedNodeServer(dataDir) {
  const entry = path.join(ROOT, 'dist-server', 'server', 'index.js');
  if (!fs.existsSync(entry)) {
    throw new Error(`Compiled server not found at ${entry}. Run "npm run build" first.`);
  }
  const child = spawn(process.execPath, [entry], {
    cwd: ROOT,
    env: {
      ...process.env,
      SERVICEDECK_DATA_DIR: dataDir,
      SERVICEDECK_PORT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderrBuf = '';
  child.stderr.on('data', (d) => {
    stderrBuf += d.toString();
  });

  const exitedEarly = new Promise((_, reject) => {
    child.once('exit', (code) => {
      reject(new Error(`Isolated server exited prematurely (code=${code}): ${stderrBuf}`));
    });
  });

  const instanceInfo = await Promise.race([
    waitForFileJson(path.join(dataDir, 'instance.json'), 10000),
    exitedEarly,
  ]);
  const token = fs.readFileSync(path.join(dataDir, 'auth.token'), 'utf-8').trim();
  const baseUrl = `http://127.0.0.1:${instanceInfo.port}`;

  return {
    baseUrl,
    token,
    child,
    async stop() {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise((r) => {
          const t = setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
            r();
          }, 4000);
          child.once('exit', () => {
            clearTimeout(t);
            r();
          });
        });
      }
    },
  };
}

async function apiJson(baseUrl, token, method, pathname, body) {
  const headers = { Authorization: `Bearer ${token}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const resp = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await resp.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: resp.status, json };
}

let rpcSeq = 1;
async function mcpCall(baseUrl, token, method, params = {}) {
  const resp = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcSeq++, method, params }),
  });
  const json = await resp.json();
  return { status: resp.status, json };
}

async function mcpTool(baseUrl, token, name, args = {}) {
  const res = await mcpCall(baseUrl, token, 'tools/call', { name, arguments: args });
  assert.equal(res.status, 200, `MCP HTTP status for ${name} should be 200`);
  const result = res.json.result;
  assert.ok(result, `MCP result missing for ${name}: ${JSON.stringify(res.json)}`);
  const text = result.content?.[0]?.text ?? '';
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  return { isError: Boolean(result.isError), text, parsed };
}

async function runTest(name, fn, results) {
  const started = Date.now();
  try {
    await fn();
    const ms = Date.now() - started;
    results.push({ name, ok: true, ms });
    console.log(`  [PASS] ${name} (${ms}ms)`);
  } catch (err) {
    const ms = Date.now() - started;
    results.push({ name, ok: false, ms, error: err instanceof Error ? err.message : String(err) });
    console.error(`  [FAIL] ${name} (${ms}ms)\n         ${err instanceof Error ? err.stack || err.message : err}`);
  }
}

async function main() {
  const cli = parseArgs(process.argv.slice(2));
  const externalMode = Boolean(cli.url && cli.token);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'servicedeck-harness-'));
  const fixturesDir = path.join(tmpRoot, 'fixtures');
  fs.mkdirSync(fixturesDir, { recursive: true });

  // Deterministic fixture 1: Healthy loopback HTTP service
  const healthyScript = path.join(fixturesDir, 'healthy-service.cjs');
  fs.writeFileSync(
    healthyScript,
    `const http = require('node:http');
const port = Number(process.env.PORT || 18901);
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ status: 'UP', service: 'harness-healthy', path: req.url }));
});
server.listen(port, '127.0.0.1', () => {
  console.log('Started HarnessHealthyApplication in 0.2 seconds — http://127.0.0.1:' + port);
});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`,
    'utf-8'
  );

  // Deterministic fixture 2: Failing service emitting EADDRINUSE
  const failingScript = path.join(fixturesDir, 'failing-port.cjs');
  fs.writeFileSync(
    failingScript,
    `console.error('Error: listen EADDRINUSE: address already in use :::18999');
process.exit(1);
`,
    'utf-8'
  );

  let serverHandle = null;
  let baseUrl = cli.url;
  let token = cli.token;
  const createdServiceIds = [];
  let originalMcpConfig = null;
  const results = [];

  console.log(
    `\n=== ServiceDeck Harness: Black-Box Backend Verification (${externalMode ? baseUrl : 'isolated Node server'}) ===`
  );

  try {
    // Self-spawned only: verify corrupted config preservation before main suite
    if (!externalMode) {
      await runTest(
        'Corrupted config.json is preserved without silent overwrite',
        async () => {
          const corruptDir = path.join(tmpRoot, 'corrupt-data');
          fs.mkdirSync(corruptDir, { recursive: true });
          const rawBroken = '{ "version": 1, "services": [ BROKEN JSON';
          fs.writeFileSync(path.join(corruptDir, 'config.json'), rawBroken, 'utf-8');
          const srv = await spawnIsolatedNodeServer(corruptDir);
          try {
            const boot = await apiJson(srv.baseUrl, srv.token, 'GET', '/api/bootstrap');
            assert.equal(boot.status, 200);
            assert.ok(boot.json.configWarning, 'Expected configWarning for broken config.json');
            assert.equal(
              fs.readFileSync(path.join(corruptDir, 'config.json'), 'utf-8'),
              rawBroken,
              'Broken config.json must remain untouched on disk'
            );
          } finally {
            await srv.stop();
          }
        },
        results
      );

      const mainDataDir = path.join(tmpRoot, 'main-data');
      serverHandle = await spawnIsolatedNodeServer(mainDataDir);
      baseUrl = serverHandle.baseUrl;
      token = serverHandle.token;
    }

    // 1. Auth & Origin guard
    await runTest(
      'Auth & Origin guard blocks unauthorized requests and untrusted Origins',
      async () => {
        const unauthApi = await fetch(`${baseUrl}/api/bootstrap`);
        assert.equal(unauthApi.status, 401, 'Unauthenticated /api/bootstrap should return 401');

        const unauthMcp = await fetch(`${baseUrl}/mcp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        });
        assert.equal(unauthMcp.status, 401, 'Unauthenticated /mcp should return 401');

        const badOrigin = await fetch(`${baseUrl}/api/bootstrap`, {
          headers: {
            Authorization: `Bearer ${token}`,
            Origin: 'https://evil.example.com',
          },
        });
        assert.equal(badOrigin.status, 403, 'Untrusted Origin should return 403');

        const okBoot = await apiJson(baseUrl, token, 'GET', '/api/bootstrap');
        assert.equal(okBoot.status, 200);
        originalMcpConfig = okBoot.json?.config?.mcp ?? null;
      },
      results
    );

    // 2. MCP Handshake & 16-Tool Inventory
    await runTest(
      'MCP initialize version parity and 16-tool Runtime Harness inventory',
      async () => {
        const init = await mcpCall(baseUrl, token, 'initialize', {
          protocolVersion: '2025-03-26',
          clientInfo: { name: 'servicedeck-harness', version: '1.0.0' },
        });
        assert.equal(init.status, 200);
        assert.equal(init.json.result?.serverInfo?.name, 'servicedeck');
        assert.equal(init.json.result?.serverInfo?.version, PKG.version);

        const list = await mcpCall(baseUrl, token, 'tools/list');
        const names = (list.json.result?.tools || []).map((t) => t.name);
        assert.equal(names.length, 16, `Expected 16 MCP tools, got ${names.length}`);
        for (const requiredTool of ['diagnose_service', 'probe_service_http', 'verify_service']) {
          assert.ok(names.includes(requiredTool), `Missing Runtime Harness tool: ${requiredTool}`);
        }
      },
      results
    );

    // 3. MCP Readonly enforcement
    await runTest(
      'MCP readonly mode allows read/diagnose tools and rejects verify_service',
      async () => {
        const setRo = await apiJson(baseUrl, token, 'PUT', '/api/mcp/config', {
          enabled: true,
          mode: 'readonly',
          modeConfirmedByUser: true,
        });
        assert.equal(setRo.status, 200);

        const listRes = await mcpTool(baseUrl, token, 'list_services');
        assert.equal(listRes.isError, false);

        const blocked = await mcpTool(baseUrl, token, 'verify_service', {
          service: 'non-existent',
        });
        assert.equal(blocked.isError, true);
        assert.match(blocked.text, /只读模式/);
      },
      results
    );

    // 4. SSRF guard on probe_service_http
    await runTest(
      'probe_service_http rejects non-loopback and userinfo-spoofed URLs (SSRF guard)',
      async () => {
        const ext = await mcpTool(baseUrl, token, 'probe_service_http', {
          url: 'http://example.com/health',
        });
        assert.equal(ext.isError, true);
        assert.match(ext.text, /回环地址/);

        const spoof = await mcpTool(baseUrl, token, 'probe_service_http', {
          url: 'http://127.0.0.1@evil.com/health',
        });
        assert.equal(spoof.isError, true);
        assert.match(spoof.text, /回环地址/);
      },
      results
    );

    // 5. Full Runtime Harness PASS loop + real process tree stop verification
    await runTest(
      'Runtime Harness PASS loop: verify_service -> HTTP probe -> diagnose -> stop releases port',
      async () => {
        const setFull = await apiJson(baseUrl, token, 'PUT', '/api/mcp/config', {
          enabled: true,
          mode: 'full',
          modeConfirmedByUser: true,
        });
        assert.equal(setFull.status, 200);

        const healthyPort = await getFreePort();
        const createRes = await apiJson(baseUrl, token, 'POST', '/api/services', {
          name: 'harness-healthy-svc',
          type: 'node',
          cwd: fixturesDir,
          command: `"${process.execPath}" "${healthyScript}"`,
          port: healthyPort,
          vars: [{ key: 'PORT', value: String(healthyPort), enabled: true }],
        });
        assert.ok(
          createRes.status === 200 || createRes.status === 201,
          `Create healthy service failed (${createRes.status}): ${JSON.stringify(createRes.json)}`
        );
        const svcId = createRes.json.id;
        createdServiceIds.push(svcId);

        // One-shot verify_service (start + waitForReady + HTTP smoke probe)
        const verifyRes = await mcpTool(baseUrl, token, 'verify_service', {
          service: svcId,
          action: 'start',
          healthPath: '/actuator/health',
          expectedStatus: 200,
          expectBodyContains: 'harness-healthy',
          waitTimeoutMs: 15000,
        });
        assert.equal(verifyRes.isError, false, verifyRes.text);
        assert.equal(verifyRes.parsed?.verdict, 'pass', verifyRes.text);
        assert.equal(verifyRes.parsed?.status, 'running');
        assert.equal(verifyRes.parsed?.httpProbe?.ok, true);
        assert.equal(verifyRes.parsed?.httpProbe?.status, 200);
        assert.equal(verifyRes.parsed?.diagnosis, null);

        // Direct probe_service_http
        const probeRes = await mcpTool(baseUrl, token, 'probe_service_http', {
          service: svcId,
          path: '/ping',
          expectedStatus: 200,
          expectBodyContains: '"status":"UP"',
        });
        assert.equal(probeRes.isError, false, probeRes.text);
        assert.equal(probeRes.parsed?.ok, true);

        // Direct diagnose_service on healthy service
        const diagRes = await mcpTool(baseUrl, token, 'diagnose_service', { service: svcId });
        assert.equal(diagRes.isError, false, diagRes.text);
        assert.equal(diagRes.parsed?.healthy, true);
        assert.equal(diagRes.parsed?.diagnosis, null);

        // Stop service and verify TCP port is ACTUALLY closed
        const stopRes = await mcpTool(baseUrl, token, 'stop_service', { service: svcId });
        assert.equal(stopRes.isError, false, stopRes.text);
        assert.equal(stopRes.parsed?.runtime?.status, 'stopped');

        await new Promise((r) => setTimeout(r, 300));
        const stillOpen = await isTcpPortOpen(healthyPort);
        assert.equal(stillOpen, false, `Port ${healthyPort} must be closed after stop_service`);
      },
      results
    );

    // 6. Runtime Harness FAIL + Root-Cause Diagnosis loop
    await runTest(
      'Runtime Harness FAIL loop: verify_service & diagnose_service extract port_conflict root cause',
      async () => {
        const createRes = await apiJson(baseUrl, token, 'POST', '/api/services', {
          name: 'harness-failing-svc',
          type: 'node',
          cwd: fixturesDir,
          command: `"${process.execPath}" "${failingScript}"`,
          port: 18999,
        });
        assert.ok(
          createRes.status === 200 || createRes.status === 201,
          `Create failing service failed (${createRes.status}): ${JSON.stringify(createRes.json)}`
        );
        const svcId = createRes.json.id;
        createdServiceIds.push(svcId);

        const verifyRes = await mcpTool(baseUrl, token, 'verify_service', {
          service: svcId,
          action: 'start',
          waitTimeoutMs: 10000,
        });
        assert.equal(verifyRes.isError, false, verifyRes.text);
        assert.equal(verifyRes.parsed?.verdict, 'fail', verifyRes.text);
        assert.equal(verifyRes.parsed?.diagnosis?.category, 'port_conflict');
        assert.equal(verifyRes.parsed?.diagnosis?.conflictPort, 18999);

        const diagRes = await mcpTool(baseUrl, token, 'diagnose_service', { service: svcId });
        assert.equal(diagRes.isError, false, diagRes.text);
        assert.equal(diagRes.parsed?.healthy, false);
        assert.equal(diagRes.parsed?.diagnosis?.category, 'port_conflict');
        assert.equal(diagRes.parsed?.diagnosis?.conflictPort, 18999);
      },
      results
    );

    // 7. Error burst recovery + switching environments + POST /api/services/:id/refresh-envs
    await runTest(
      'Failed-start error burst does not block switching environments, and refresh-envs discovers new project envs',
      async () => {
        const envProjectDir = path.join(tmpRoot, 'env-refresh-project');
        fs.mkdirSync(envProjectDir, { recursive: true });
        fs.writeFileSync(path.join(envProjectDir, '.env'), 'BASE_KEY=1\n', 'utf-8');
        fs.writeFileSync(path.join(envProjectDir, '.env.bad'), 'MODE=bad\n', 'utf-8');

        const envScript = path.join(envProjectDir, 'run.cjs');
        fs.writeFileSync(
          envScript,
          `if (process.env.MODE === 'bad') {
  for (let i = 0; i < 800; i++) {
    console.error('Error: simulated burst stack frame line ' + i);
  }
  process.exit(1);
}
console.log('Started EnvRefreshApp in 0.1 seconds');
setTimeout(() => process.exit(0), 10000);
`,
          'utf-8'
        );

        const createRes = await apiJson(baseUrl, token, 'POST', '/api/services', {
          name: 'harness-env-switch-svc',
          type: 'node',
          cwd: envProjectDir,
          command: `"${process.execPath}" "${envScript}"`,
          presets: [],
        });
        assert.ok(createRes.status === 200 || createRes.status === 201);
        const svcId = createRes.json.id;
        createdServiceIds.push(svcId);

        // First refresh discovers .env (default) and .env.bad (bad)
        const ref1 = await apiJson(baseUrl, token, 'POST', `/api/services/${svcId}/refresh-envs`);
        assert.equal(ref1.status, 200, JSON.stringify(ref1.json));
        assert.ok(ref1.json.addedNames.includes('bad'), `Expected 'bad' in ${JSON.stringify(ref1.json)}`);
        const badPreset = ref1.json.service.presets.find((p) => p.name === 'bad');
        assert.ok(badPreset, 'bad preset must exist after refresh-envs');

        // Switch to 'bad' preset and start -> fails with 800-line error burst
        const switchBad = await apiJson(baseUrl, token, 'PUT', `/api/services/${svcId}`, {
          activePresetId: badPreset.id,
        });
        assert.equal(switchBad.status, 200);
        assert.equal(switchBad.json.activePresetId, badPreset.id);

        const startBad = await apiJson(baseUrl, token, 'POST', `/api/services/${svcId}/start`, {
          presetId: badPreset.id,
        });
        assert.equal(startBad.status, 200);

        // Wait until process exits with error
        let finalStatus = 'starting';
        for (let i = 0; i < 40; i++) {
          await new Promise((r) => setTimeout(r, 150));
          const boot = await apiJson(baseUrl, token, 'GET', '/api/bootstrap');
          finalStatus = boot.json.runtimes?.[svcId]?.status;
          if (finalStatus === 'error' || finalStatus === 'stopped') break;
        }
        assert.equal(finalStatus, 'error', 'Bad environment launch should settle in error status');

        // Add a new .env.good file on disk and refresh environments directly
        fs.writeFileSync(path.join(envProjectDir, '.env.good'), 'MODE=good\n', 'utf-8');
        const ref2 = await apiJson(baseUrl, token, 'POST', `/api/services/${svcId}/refresh-envs`);
        assert.equal(ref2.status, 200, JSON.stringify(ref2.json));
        assert.deepEqual(ref2.json.addedNames, ['good']);
        const goodPreset = ref2.json.service.presets.find((p) => p.name === 'good');
        assert.ok(goodPreset, 'good preset must be discovered by refresh-envs');

        // Switch from failed 'bad' preset to 'good' preset and start -> must succeed cleanly
        const switchGood = await apiJson(baseUrl, token, 'PUT', `/api/services/${svcId}`, {
          activePresetId: goodPreset.id,
        });
        assert.equal(switchGood.status, 200);
        assert.equal(switchGood.json.activePresetId, goodPreset.id);

        const startGood = await apiJson(baseUrl, token, 'POST', `/api/services/${svcId}/start`, {
          presetId: goodPreset.id,
        });
        assert.equal(startGood.status, 200);

        let goodStatus = 'starting';
        for (let i = 0; i < 40; i++) {
          await new Promise((r) => setTimeout(r, 150));
          const boot = await apiJson(baseUrl, token, 'GET', '/api/bootstrap');
          goodStatus = boot.json.runtimes?.[svcId]?.status;
          if (goodStatus === 'running') break;
        }
        assert.equal(goodStatus, 'running', 'Service should switch to good env and reach running');

        await apiJson(baseUrl, token, 'POST', `/api/services/${svcId}/stop`);
      },
      results
    );
  } finally {
    // Cleanup temporary services & restore MCP mode when targeting external server
    if (baseUrl && token) {
      for (const id of createdServiceIds) {
        try {
          await apiJson(baseUrl, token, 'DELETE', `/api/services/${id}`);
        } catch {
          // ignore
        }
      }
      if (externalMode && originalMcpConfig) {
        try {
          await apiJson(baseUrl, token, 'PUT', '/api/mcp/config', originalMcpConfig);
        } catch {
          // ignore
        }
      }
    }
    if (serverHandle) {
      await serverHandle.stop();
    }
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // ignore transient Windows file lock
    }
  }

  const failedCount = results.filter((r) => !r.ok).length;
  console.log(`\nSummary: ${results.length - failedCount}/${results.length} passed.\n`);
  if (failedCount > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
