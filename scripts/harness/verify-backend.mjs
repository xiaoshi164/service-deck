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
import { once } from 'node:events';
import WebSocket from 'ws';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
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
    else if (argv[i] === '--rust-exe' && argv[i + 1]) args.rustExe = path.resolve(argv[++i]);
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

async function spawnIsolatedServer(dataDir, rustExePath) {
  fs.mkdirSync(dataDir, { recursive: true });
  const instPath = path.join(dataDir, 'instance.json');
  if (fs.existsSync(instPath)) {
    try {
      fs.unlinkSync(instPath);
    } catch {
      // ignore
    }
  }

  let command = process.execPath;
  let spawnArgs = [];
  if (rustExePath) {
    if (!fs.existsSync(rustExePath)) {
      throw new Error(`Compiled Rust binary not found at ${rustExePath}`);
    }
    command = rustExePath;
    spawnArgs = ['--headless-server'];
  } else {
    const entry = path.join(ROOT, 'dist-server', 'server', 'index.js');
    if (!fs.existsSync(entry)) {
      throw new Error(`Compiled server not found at ${entry}. Run "npm run build" first.`);
    }
    spawnArgs = [entry];
  }

  const child = spawn(command, spawnArgs, {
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
    waitForFileJson(instPath, 15000),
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
  console.log('cursor-fixture-1 ' + '你好🙂'.repeat(200));
  console.log('cursor-fixture-2');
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
  let originalAiCliConfig = null;
  let originalNpmRegistry = null;
  const results = [];

  const modeLabel = externalMode
    ? baseUrl
    : cli.rustExe
      ? `isolated Rust server (${path.basename(cli.rustExe)})`
      : 'isolated Node server';
  console.log(`\n=== ServiceDeck Harness: Black-Box Backend Verification (${modeLabel}) ===`);

  try {
    // Self-spawned only: verify corrupted config preservation & settings survival across server restart
    if (!externalMode) {
      await runTest(
        'Corrupted config.json is preserved without silent overwrite',
        async () => {
          const corruptDir = path.join(tmpRoot, 'corrupt-data');
          fs.mkdirSync(corruptDir, { recursive: true });
          const rawBroken = '{ "version": 1, "services": [ BROKEN JSON';
          fs.writeFileSync(path.join(corruptDir, 'config.json'), rawBroken, 'utf-8');
          const srv = await spawnIsolatedServer(corruptDir, cli.rustExe);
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

      await runTest(
        'Settings (aiCli, mcpHub, npmRegistry) survive server restart and subsequent unrelated mutations',
        async () => {
          const persistDir = path.join(tmpRoot, 'persist-restart-data');
          let srv = await spawnIsolatedServer(persistDir, cli.rustExe);
          let createdDummyId = null;
          try {
            const aiRes = await apiJson(srv.baseUrl, srv.token, 'PUT', '/api/ai-cli/config', {
              provider: 'codex',
              command: 'codex',
              extraArgs: '--full-auto',
              timeoutSec: 165,
            });
            assert.equal(aiRes.status, 200);

            const hubRes = await apiJson(srv.baseUrl, srv.token, 'PUT', '/api/mcp-hub', {
              servers: [
                {
                  id: 'srv-persist-1',
                  name: 'demo_hub_srv',
                  transport: 'stdio',
                  enabled: true,
                  command: 'node',
                  args: ['-v'],
                  enabledTools: [],
                },
              ],
              enabledClientIds: ['codex'],
            });
            assert.equal(hubRes.status, 200);

            const regRes = await apiJson(
              srv.baseUrl,
              srv.token,
              'PUT',
              '/api/settings/npm-registry',
              { npmRegistry: 'https://registry.npmmirror.com' }
            );
            assert.equal(regRes.status, 200);

            // Restart server against the exact same dataDir
            await srv.stop();
            srv = await spawnIsolatedServer(persistDir, cli.rustExe);

            // Perform an unrelated config mutation (creating a service) and re-read bootstrap
            const svcRes = await apiJson(srv.baseUrl, srv.token, 'POST', '/api/services', {
              name: 'unrelated-svc',
              type: 'node',
              cwd: fixturesDir,
              command: 'node -v',
            });
            assert.equal(svcRes.status, 200);
            createdDummyId = svcRes.json.id;

            const boot = await apiJson(srv.baseUrl, srv.token, 'GET', '/api/bootstrap');
            assert.equal(boot.status, 200);
            assert.equal(boot.json.config.aiCli?.provider, 'codex');
            assert.equal(boot.json.config.aiCli?.timeoutSec, 165);
            assert.equal(boot.json.config.mcpHub?.servers?.length, 1);
            assert.deepEqual(boot.json.config.mcpHub.servers[0].enabledTools, []);
            assert.equal(boot.json.config.mcpHub?.servers?.[0]?.name, 'demo_hub_srv');
            assert.equal(boot.json.config.npmRegistry, 'https://registry.npmmirror.com');
          } finally {
            if (createdDummyId) {
              await apiJson(srv.baseUrl, srv.token, 'DELETE', `/api/services/${createdDummyId}`).catch(
                () => {}
              );
            }
            await srv.stop();
          }
        },
        results
      );

      const mainDataDir = path.join(tmpRoot, 'main-data');
      serverHandle = await spawnIsolatedServer(mainDataDir, cli.rustExe);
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
        originalAiCliConfig = okBoot.json?.config?.aiCli ?? null;
        originalNpmRegistry = okBoot.json?.config?.npmRegistry ?? null;
      },
      results
    );

    // 2. MCP Handshake & 16-Tool Inventory
    await runTest(
      'MCP initialize version parity',
      async () => {
        const init = await mcpCall(baseUrl, token, 'initialize', {
          protocolVersion: '2025-03-26',
          clientInfo: { name: 'servicedeck-harness', version: '1.0.0' },
        });
        assert.equal(init.status, 200);
        assert.equal(init.json.result?.serverInfo?.name, 'servicedeck');
        assert.equal(init.json.result?.serverInfo?.version, PKG.version);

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
        const inventory = await mcpCall(baseUrl, token, 'tools/list');
        const names = inventory.json.result.tools.map(t => t.name);
        assert.equal(names.length, 8);
        assert.ok(names.includes('diagnose_service') && !names.includes('verify_service'));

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
        const list = await mcpCall(baseUrl, token, 'tools/list');
        const names = (list.json.result?.tools || []).map((t) => t.name);
        assert.equal(names.length, 16, `Expected 16 MCP tools, got ${names.length}`);
        for (const requiredTool of ['diagnose_service', 'probe_service_http', 'verify_service']) {
          assert.ok(names.includes(requiredTool), `Missing Runtime Harness tool: ${requiredTool}`);
        }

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

        const summary = await mcpTool(baseUrl, token, 'get_service_status', { service: svcId });
        assert.equal(summary.parsed?.runtime.status, 'running');
        assert.ok(!('effectivePreview' in summary.parsed));
        const full = await mcpTool(baseUrl, token, 'get_service_status', { service: svcId, detail: 'full' });
        assert.ok(full.parsed?.effectivePreview && Array.isArray(full.parsed?.recentLogs));
        const logArgs = { service: svcId, keyword: 'cursor-fixture', afterId: 0, maxBytes: 256 };
        const first = await mcpTool(baseUrl, token, 'get_logs', logArgs);
        assert.match(first.text, /cursor-fixture-1.*…$/u);
        assert.ok(!first.text.includes('�'));
        assert.ok(Buffer.byteLength(first.text.split('\n').slice(1).join('\n')) <= 256);
        const cursor = Number(first.text.match(/afterId=(\d+)/)[1]);
        const second = await mcpTool(baseUrl, token, 'get_logs', { ...logArgs, afterId: cursor });
        assert.match(second.text, /cursor-fixture-2/);
        assert.ok(!second.text.includes('cursor-fixture-1'));

        // Direct probe_service_http
        const probeRes = await mcpTool(baseUrl, token, 'probe_service_http', {
          service: svcId,
          path: '/ping',
          expectedStatus: 200,
          expectBodyContains: '"status":"UP"',
        });
        assert.equal(probeRes.isError, false, probeRes.text);
        assert.equal(probeRes.parsed?.ok, true);

        // REST on-demand HTTP probe used by Service Health Panel
        const restProbe = await apiJson(baseUrl, token, 'POST', `/api/services/${svcId}/probe-http`, {
          path: '/ping',
          expectedStatus: 200,
        });
        assert.equal(restProbe.status, 200);
        assert.equal(restProbe.json?.ok, true);
        assert.equal(restProbe.json?.status, 200);
        assert.equal(typeof restProbe.json?.latencyMs, 'number');

        // Direct diagnose_service on healthy service
        const diagRes = await mcpTool(baseUrl, token, 'diagnose_service', { service: svcId });
        assert.equal(diagRes.isError, false, diagRes.text);
        assert.equal(diagRes.parsed?.healthy, true);
        assert.equal(diagRes.parsed?.diagnosis, null);
        assert.ok(diagRes.parsed?.startupTimeline && typeof diagRes.parsed?.latestLogId === 'number');
        assert.ok(verifyRes.parsed?.comparison && verifyRes.parsed.comparison.previousStatus === 'stopped');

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
        assert.equal('copyText' in (verifyRes.parsed?.diagnosis || {}), false);
        assert.equal('recentErrorLogs' in (verifyRes.parsed || {}), false);
        assert.ok(
          Array.isArray(verifyRes.parsed?.recentErrorLogIds) &&
            verifyRes.parsed.recentErrorLogIds.length > 0
        );

        const diagRes = await mcpTool(baseUrl, token, 'diagnose_service', { service: svcId });
        assert.equal(diagRes.isError, false, diagRes.text);
        assert.equal(diagRes.parsed?.healthy, false);
        assert.equal(diagRes.parsed?.diagnosis?.category, 'port_conflict');
        assert.equal(diagRes.parsed?.diagnosis?.conflictPort, 18999);
        assert.equal('copyText' in (diagRes.parsed?.diagnosis || {}), false);
        assert.equal('recentErrorLogs' in (diagRes.parsed || {}), false);
        assert.ok(
          Array.isArray(diagRes.parsed?.recentErrorLogIds) &&
            diagRes.parsed.recentErrorLogIds.length > 0
        );

        const diagWithExcerpt = await mcpTool(baseUrl, token, 'diagnose_service', {
          service: svcId,
          includeLogExcerpt: true,
          maxBytes: 512,
        });
        assert.equal(diagWithExcerpt.isError, false, diagWithExcerpt.text);
        assert.ok(typeof diagWithExcerpt.parsed?.diagnosis?.copyText === 'string');
        assert.ok(diagWithExcerpt.parsed.diagnosis.copyText.length > 0);
        assert.ok(
          Array.isArray(diagWithExcerpt.parsed?.recentErrorLogs) &&
            diagWithExcerpt.parsed.recentErrorLogs.length > 0
        );
        const totalExcerptBytes =
          Buffer.byteLength(diagWithExcerpt.parsed.diagnosis.copyText, 'utf8') +
          Buffer.byteLength(diagWithExcerpt.parsed.recentErrorLogs.join('\n'), 'utf8');
        assert.ok(totalExcerptBytes <= 512, `Expected bounded excerpts <= 512, got ${totalExcerptBytes}`);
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

    // 8. Service Scenario Testing: auto-start + command step with injected env + async log_assert + stopAfterRun
    await runTest(
      'Service scenario runner auto-starts service, executes command step with injected URL, and passes async log_assert',
      async () => {
        const scDir = path.join(tmpRoot, 'scenario-project');
        fs.mkdirSync(scDir, { recursive: true });
        fs.writeFileSync(
          path.join(scDir, 'package.json'),
          JSON.stringify({ name: 'scenario-demo', scripts: { test: 'node trigger.cjs' } }, null, 2),
          'utf-8'
        );

        const srvScript = path.join(scDir, 'server.cjs');
        fs.writeFileSync(
          srvScript,
          `const http = require('node:http');
const port = Number(process.env.PORT || 18950);
const server = http.createServer((req, res) => {
  if (req.url === '/trigger') {
    setTimeout(() => console.log('AsyncOrderEvent processed orderId=42'), 250);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ accepted: true }));
    return;
  }
  res.writeHead(200);
  res.end('ok');
});
server.listen(port, '127.0.0.1', () => {
  console.log('Started ScenarioDemoApplication in 0.1 seconds — http://127.0.0.1:' + port);
});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`,
          'utf-8'
        );

        const triggerScript = path.join(scDir, 'trigger.cjs');
        fs.writeFileSync(
          triggerScript,
          `const url = process.env.SERVICEDECK_SERVICE_URL;
if (!url) { console.error('missing SERVICEDECK_SERVICE_URL'); process.exit(2); }
fetch(url + '/trigger')
  .then((r) => r.json())
  .then((j) => {
    if (!j.accepted) process.exit(3);
    console.log('TRIGGER_OK:' + process.env.SERVICEDECK_SERVICE_PORT);
  })
  .catch((e) => { console.error(e); process.exit(4); });
`,
          'utf-8'
        );

        const scPort = await getFreePort();
        const scenarioId = 'sc-e2e-order-flow';
        const createRes = await apiJson(baseUrl, token, 'POST', '/api/services', {
          name: 'harness-scenario-svc',
          type: 'node',
          cwd: scDir,
          command: `"${process.execPath}" "${srvScript}"`,
          port: scPort,
          vars: [{ key: 'PORT', value: String(scPort), enabled: true }],
          scenarios: [
            {
              id: scenarioId,
              name: '自动拉起 + 触发命令 + 异步日志断言',
              autoStartService: true,
              stopAfterRun: true,
              readyTimeoutMs: 15000,
              steps: [
                {
                  id: 'st-cmd',
                  name: '触发异步事件',
                  kind: 'command',
                  enabled: true,
                  command: `"${process.execPath}" "${triggerScript}"`,
                  expectOutputContains: `TRIGGER_OK:${scPort}`,
                  timeoutMs: 15000,
                },
                {
                  id: 'st-log',
                  name: '等待异步消费日志',
                  kind: 'log_assert',
                  enabled: true,
                  pattern: 'AsyncOrderEvent processed orderId=42',
                  useRegex: false,
                  sinceStepStart: true,
                  timeoutMs: 10000,
                },
              ],
              createdAt: Date.now(),
              updatedAt: Date.now(),
            },
          ],
        });
        assert.ok(createRes.status === 200 || createRes.status === 201);
        const svcId = createRes.json.id;
        createdServiceIds.push(svcId);

        // Suggestions endpoint should detect package.json test script
        const sugRes = await apiJson(baseUrl, token, 'GET', `/api/services/${svcId}/scenarios/suggestions`);
        assert.equal(sugRes.status, 200);
        assert.ok(
          sugRes.json.commands.some((c) => c.command.includes('test')),
          `Expected test suggestion in ${JSON.stringify(sugRes.json)}`
        );

        // Run scenario while service is STOPPED -> should auto-start, pass both steps, then stopAfterRun
        const runRes = await apiJson(
          baseUrl,
          token,
          'POST',
          `/api/services/${svcId}/scenarios/${scenarioId}/run`,
          {}
        );
        assert.equal(runRes.status, 200, JSON.stringify(runRes.json));
        const runId = runRes.json.run.runId;

        let latestRun = null;
        for (let i = 0; i < 60; i++) {
          await new Promise((r) => setTimeout(r, 200));
          const listRes = await apiJson(baseUrl, token, 'GET', `/api/services/${svcId}/scenarios/runs`);
          latestRun = (listRes.json.runs || []).find((r) => r.runId === runId);
          if (latestRun && latestRun.status !== 'running') break;
        }
        assert.ok(latestRun, 'Scenario run record must exist');
        assert.equal(latestRun.status, 'passed', JSON.stringify(latestRun));
        assert.equal(latestRun.autoStarted, true);
        assert.equal(latestRun.steps[0].status, 'passed');
        assert.equal(latestRun.steps[1].status, 'passed');
        assert.match(latestRun.steps[1].matchedLogLine || '', /AsyncOrderEvent processed orderId=42/);

        // Wait briefly and confirm stopAfterRun stopped the service
        await new Promise((r) => setTimeout(r, 400));
        const portStillOpen = await isTcpPortOpen(scPort);
        assert.equal(portStillOpen, false, `Port ${scPort} should be closed after stopAfterRun`);
      },
      results
    );

    // 9. AI CLI configuration, connectivity test, project analysis, test data generation, and ai_cli scenario step
    await runTest(
      'AI CLI settings, test, project scenario analysis, testdata creation, and ai_cli scenario step work end-to-end',
      async () => {
        const aiDir = path.join(tmpRoot, 'ai-cli-project');
        fs.mkdirSync(aiDir, { recursive: true });
        const mockCliScript = path.join(aiDir, 'mock-ai-cli.cjs');
        fs.writeFileSync(
          mockCliScript,
          `const fs = require('node:fs');
const promptFile = process.argv[2] || process.env.SERVICEDECK_PROMPT_FILE;
const prompt = promptFile && fs.existsSync(promptFile)
  ? fs.readFileSync(promptFile, 'utf-8')
  : fs.readFileSync(0, 'utf-8');

if (prompt.includes('Reply with OK only')) {
  console.log('OK');
  process.exit(0);
}
if (prompt.includes('项目场景分析专家')) {
  console.log('分析结果如下：\\n\`\`\`json\\n' + JSON.stringify({
    summary: '已识别订单与用户模块，建议覆盖冒烟与造数场景',
    scenarios: [
      {
        name: 'AI 生成核心下单场景',
        description: '自动造数并验证接口',
        autoStartService: true,
        stopAfterRun: false,
        steps: [
          { name: 'AI 准备测试数据', kind: 'ai_cli', aiPrompt: '创建 2 条测试订单并输出 SEED_DONE' },
          { name: '运行测试命令', kind: 'command', command: 'echo smoke-ok' }
        ]
      }
    ]
  }, null, 2) + '\\n\`\`\`');
  process.exit(0);
}
if (prompt.includes('测试数据创建助手')) {
  const url = process.env.SERVICEDECK_SERVICE_URL || 'none';
  console.log('SEED_DATA_CREATED url=' + url + ' promptLen=' + prompt.length);
  process.exit(0);
}
if (prompt.includes('本地服务故障诊断专家')) {
  console.log('根本原因：缺少依赖包 vite。修复步骤：进入编辑服务点击一键安装依赖。');
  process.exit(0);
}
if (prompt.includes('STEP_AI_SEED')) {
  console.log('STEP_AI_SEED_OK:' + (process.env.SERVICEDECK_SERVICE_PORT || 'none'));
  process.exit(0);
}
console.log('MOCK_CLI_FALLBACK');
`,
          'utf-8'
        );

        // 9a. GET /api/ai-cli/status lists built-in CLIs + custom
        const statusRes = await apiJson(baseUrl, token, 'GET', '/api/ai-cli/status');
        assert.equal(statusRes.status, 200);
        const ids = (statusRes.json.detected || []).map((d) => d.id);
        for (const required of ['claude', 'codex', 'gemini', 'opencode', 'qoder', 'custom']) {
          assert.ok(ids.includes(required), `Missing detected CLI entry: ${required}`);
        }
        const geminiEntry = (statusRes.json.detected || []).find((d) => d.id === 'gemini');
        assert.match(geminiEntry?.installCommand || '', /npm install -g @google\/gemini-cli/);

        // 9a2. POST /api/ai-cli/install rejects non-installable custom provider cleanly
        const badInstall = await apiJson(baseUrl, token, 'POST', '/api/ai-cli/install', {
          provider: 'custom',
        });
        assert.equal(badInstall.status, 400);

        // 9b. PUT /api/ai-cli/config saves custom mock CLI using {prompt_file}
        const cfgRes = await apiJson(baseUrl, token, 'PUT', '/api/ai-cli/config', {
          provider: 'custom',
          command: process.execPath,
          customArgsTemplate: `"${mockCliScript}" "{prompt_file}"`,
          timeoutSec: 60,
        });
        assert.equal(cfgRes.status, 200, JSON.stringify(cfgRes.json));
        assert.equal(cfgRes.json.config.provider, 'custom');

        // 9c. POST /api/ai-cli/test succeeds
        const testRes = await apiJson(baseUrl, token, 'POST', '/api/ai-cli/test', {});
        assert.equal(testRes.status, 200, JSON.stringify(testRes.json));
        assert.equal(testRes.json.ok, true, JSON.stringify(testRes.json));
        assert.match(testRes.json.output || '', /OK/);

        // Create a service with an ai_cli scenario step
        const aiSvcPort = await getFreePort();
        const aiScenarioId = 'sc-ai-step-e2e';
        const createRes = await apiJson(baseUrl, token, 'POST', '/api/services', {
          name: 'harness-ai-cli-svc',
          type: 'node',
          cwd: aiDir,
          command: `"${process.execPath}" -e "console.log('Started AiDemo in 0.1s'); setTimeout(()=>{}, 5000)"`,
          port: aiSvcPort,
          scenarios: [
            {
              id: aiScenarioId,
              name: 'AI CLI 步骤造数验证',
              autoStartService: false,
              stopAfterRun: false,
              steps: [
                {
                  id: 'st-ai-1',
                  name: '调用 AI CLI 造数',
                  kind: 'ai_cli',
                  enabled: true,
                  aiPrompt: '请执行 STEP_AI_SEED 任务',
                  expectOutputContains: `STEP_AI_SEED_OK:${aiSvcPort}`,
                  timeoutMs: 15000,
                },
              ],
              createdAt: Date.now(),
              updatedAt: Date.now(),
            },
          ],
        });
        assert.ok(createRes.status === 200 || createRes.status === 201);
        const svcId = createRes.json.id;
        createdServiceIds.push(svcId);

        // 9d. POST /api/services/:id/scenarios/ai-analyze parses structured scenarios
        const analyzeRes = await apiJson(
          baseUrl,
          token,
          'POST',
          `/api/services/${svcId}/scenarios/ai-analyze`,
          { focus: '核心下单' }
        );
        assert.equal(analyzeRes.status, 200, JSON.stringify(analyzeRes.json));
        assert.match(analyzeRes.json.summary || '', /订单/);
        assert.equal(analyzeRes.json.scenarios.length, 1);
        assert.equal(analyzeRes.json.scenarios[0].name, 'AI 生成核心下单场景');
        assert.equal(analyzeRes.json.scenarios[0].steps[0].kind, 'ai_cli');

        // 9e. POST /api/services/:id/scenarios/ai-testdata creates test data with injected URL
        const tdRes = await apiJson(
          baseUrl,
          token,
          'POST',
          `/api/services/${svcId}/scenarios/ai-testdata`,
          { prompt: '生成 3 条测试订单数据' }
        );
        assert.equal(tdRes.status, 200, JSON.stringify(tdRes.json));
        assert.equal(tdRes.json.ok, true, JSON.stringify(tdRes.json));
        assert.match(tdRes.json.output || '', new RegExp(`SEED_DATA_CREATED url=http://127\\.0\\.0\\.1:${aiSvcPort}`));

        // 9f. Scenario runner executes ai_cli step and validates expectOutputContains
        const runRes = await apiJson(
          baseUrl,
          token,
          'POST',
          `/api/services/${svcId}/scenarios/${aiScenarioId}/run`,
          {}
        );
        assert.equal(runRes.status, 200, JSON.stringify(runRes.json));
        const runId = runRes.json.run.runId;
        let finalRun = null;
        for (let i = 0; i < 40; i++) {
          await new Promise((r) => setTimeout(r, 150));
          const listRes = await apiJson(baseUrl, token, 'GET', `/api/services/${svcId}/scenarios/runs`);
          finalRun = (listRes.json.runs || []).find((r) => r.runId === runId);
          if (finalRun && finalRun.status !== 'running') break;
        }
        assert.ok(finalRun, 'AI CLI scenario run must exist');
        assert.equal(finalRun.status, 'passed', JSON.stringify(finalRun));
        assert.equal(finalRun.steps[0].status, 'passed');
        assert.match(finalRun.steps[0].output || '', new RegExp(`STEP_AI_SEED_OK:${aiSvcPort}`));

        // 9g. POST /api/services/:id/diagnose-ai runs root-cause analysis via configured AI CLI
        const diagAiRes = await apiJson(
          baseUrl,
          token,
          'POST',
          `/api/services/${svcId}/diagnose-ai`,
          { diagnosisText: 'Command vite not found' }
        );
        assert.equal(diagAiRes.status, 200, JSON.stringify(diagAiRes.json));
        assert.equal(diagAiRes.json.ok, true);
        assert.match(diagAiRes.json.output || '', /一键安装依赖/);
      },
      results
    );

    // 10. Dependency detection (missing/ok + pnpm + monorepo), npm registry injection, and autoSetupOnMissing on start
    await runTest(
      'Dependency detection, npm_config_registry injection, and autoSetupOnMissing auto-prepares and starts service',
      async () => {
        const depDir = path.join(tmpRoot, 'frontend-auto-setup');
        fs.mkdirSync(depDir, { recursive: true });
        fs.writeFileSync(
          path.join(depDir, 'package.json'),
          JSON.stringify(
            {
              name: 'demo-frontend',
              dependencies: { vite: '^6.0.0' },
            },
            null,
            2
          ),
          'utf-8'
        );
        fs.writeFileSync(path.join(depDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf-8');

        const setupScript = path.join(depDir, 'fake-install.cjs');
        fs.writeFileSync(
          setupScript,
          `const fs = require('node:fs');
const path = require('node:path');
fs.mkdirSync(path.join(__dirname, 'node_modules', 'vite'), { recursive: true });
fs.writeFileSync(path.join(__dirname, 'node_modules', 'vite', 'index.js'), 'module.exports = 1;', 'utf-8');
console.log('FAKE_INSTALL_DONE registry=' + (process.env.npm_config_registry || 'none'));
`,
          'utf-8'
        );

        const appScript = path.join(depDir, 'dev-server.cjs');
        fs.writeFileSync(
          appScript,
          `const fs = require('node:fs');
const path = require('node:path');
if (!fs.existsSync(path.join(__dirname, 'node_modules', 'vite', 'index.js'))) {
  console.error("Error: Cannot find module 'vite'");
  process.exit(1);
}
console.log('VITE ready in 80 ms — Local: http://127.0.0.1:15999/');
setTimeout(() => process.exit(0), 10000);
`,
          'utf-8'
        );

        // Configure npm registry
        const regRes = await apiJson(baseUrl, token, 'PUT', '/api/settings/npm-registry', {
          npmRegistry: 'https://registry.npmmirror.com',
        });
        assert.equal(regRes.status, 200, JSON.stringify(regRes.json));
        assert.equal(regRes.json.npmRegistry, 'https://registry.npmmirror.com');

        const createRes = await apiJson(baseUrl, token, 'POST', '/api/services', {
          name: 'harness-frontend-deps-svc',
          type: 'node',
          cwd: depDir,
          command: `"${process.execPath}" "${appScript}"`,
          setupCommand: `"${process.execPath}" "${setupScript}"`,
          autoSetupOnMissing: true,
        });
        assert.ok(createRes.status === 200 || createRes.status === 201);
        const svcId = createRes.json.id;
        createdServiceIds.push(svcId);

        // Before setup: deps status must be 'missing' and packageManager 'pnpm'
        const deps1 = await apiJson(baseUrl, token, 'GET', `/api/services/${svcId}/deps`);
        assert.equal(deps1.status, 200, JSON.stringify(deps1.json));
        assert.equal(deps1.json.status, 'missing');
        assert.equal(deps1.json.packageManager, 'pnpm');
        assert.equal(deps1.json.suggestedCommand, 'pnpm install');

        // Start service -> autoSetupOnMissing runs fake-install.cjs first, then starts dev-server.cjs
        const startRes = await apiJson(baseUrl, token, 'POST', `/api/services/${svcId}/start`, {});
        assert.equal(startRes.status, 200, JSON.stringify(startRes.json));

        let finalStatus = 'stopped';
        for (let i = 0; i < 50; i++) {
          await new Promise((r) => setTimeout(r, 150));
          const boot = await apiJson(baseUrl, token, 'GET', '/api/bootstrap');
          const rt = boot.json.runtimes?.[svcId];
          finalStatus = rt?.status;
          if (finalStatus === 'running' && !rt?.preparing) break;
        }
        assert.equal(finalStatus, 'running', 'Service should reach running after auto-setup');

        // Logs must contain FAKE_INSTALL_DONE with injected npm_config_registry
        const logsRes = await apiJson(baseUrl, token, 'GET', `/api/services/${svcId}/logs`);
        const allText = (logsRes.json.entries || []).map((e) => e.plain).join('\n');
        assert.match(allText, /FAKE_INSTALL_DONE registry=https:\/\/registry\.npmmirror\.com/);

        // After setup: deps status must now be 'ok'
        const deps2 = await apiJson(baseUrl, token, 'GET', `/api/services/${svcId}/deps`);
        assert.equal(deps2.status, 200);
        assert.equal(deps2.json.status, 'ok');

        await apiJson(baseUrl, token, 'POST', `/api/services/${svcId}/stop`);

        // Monorepo workspace root check
        const monoRoot = path.join(tmpRoot, 'mono-root');
        const monoWeb = path.join(monoRoot, 'apps', 'web');
        fs.mkdirSync(path.join(monoRoot, 'node_modules', 'react'), { recursive: true });
        fs.mkdirSync(monoWeb, { recursive: true });
        fs.writeFileSync(path.join(monoRoot, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n', 'utf-8');
        fs.writeFileSync(
          path.join(monoWeb, 'package.json'),
          JSON.stringify({ name: 'mono-web', dependencies: { react: '^19.0.0' } }),
          'utf-8'
        );
        const monoCreate = await apiJson(baseUrl, token, 'POST', '/api/services', {
          name: 'harness-mono-web',
          type: 'node',
          cwd: monoWeb,
          command: 'echo mono',
        });
        const monoId = monoCreate.json.id;
        createdServiceIds.push(monoId);
        const monoDeps = await apiJson(baseUrl, token, 'GET', `/api/services/${monoId}/deps`);
        assert.equal(monoDeps.status, 200);
        assert.equal(monoDeps.json.status, 'ok', `Monorepo child should find root node_modules: ${JSON.stringify(monoDeps.json)}`);
        assert.ok(monoDeps.json.workspaceRoot, 'workspaceRoot should be detected');
      },
      results
    );

    // 11. Built-in CDP Browser Page Automation: goto -> fill -> click -> assert_text -> screenshot PNG -> log_assert
    await runTest(
      'Built-in CDP browser automation fills form, clicks button, asserts DOM text, saves PNG screenshot, and passes backend log_assert',
      async () => {
        const webDir = path.join(tmpRoot, 'browser-e2e-web');
        fs.mkdirSync(webDir, { recursive: true });
        const webScript = path.join(webDir, 'webapp.cjs');
        fs.writeFileSync(
          webScript,
          `const http = require('node:http');
const port = Number(process.env.PORT || 18970);
const html = \`<!doctype html>
<html>
<head><meta charset="utf-8"><title>Demo Login</title></head>
<body>
  <h1>ServiceDeck 页面测试示例</h1>
  <input id="user" placeholder="用户名" />
  <button id="btn" type="button">登录</button>
  <div id="result"></div>
  <script>
    document.getElementById('btn').addEventListener('click', async () => {
      const name = document.getElementById('user').value;
      const resp = await fetch('/api/login?user=' + encodeURIComponent(name));
      const data = await resp.json();
      document.getElementById('result').textContent = '欢迎, ' + data.user;
    });
  </script>
</body>
</html>\`;
const server = http.createServer((req, res) => {
  if (req.url && req.url.startsWith('/api/login')) {
    const u = new URL(req.url, 'http://127.0.0.1');
    const user = u.searchParams.get('user') || 'guest';
    console.log('UI_LOGIN_SUCCESS user=' + user);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, user }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
});
server.listen(port, '127.0.0.1', () => {
  console.log('ready in 60 ms — Local: http://127.0.0.1:' + port + '/');
});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`,
          'utf-8'
        );

        const webPort = await getFreePort();
        const scId = 'sc-browser-ui-e2e';
        const createRes = await apiJson(baseUrl, token, 'POST', '/api/services', {
          name: 'harness-browser-web',
          type: 'node',
          cwd: webDir,
          command: `"${process.execPath}" "${webScript}"`,
          port: webPort,
          vars: [{ key: 'PORT', value: String(webPort), enabled: true }],
          scenarios: [
            {
              id: scId,
              name: '页面表单填写 + 点击 + 截图 + 后端日志联动断言',
              autoStartService: true,
              stopAfterRun: true,
              readyTimeoutMs: 15000,
              steps: [
                {
                  id: 'st-browser-1',
                  name: '浏览器页面登录流程',
                  kind: 'browser',
                  enabled: true,
                  browserHeaded: false,
                  browserFailOnConsoleError: true,
                  browserFailOnNetworkError: true,
                  browserActions: [
                    { id: 'a1', kind: 'goto', url: '/' },
                    { id: 'a2', kind: 'fill', selector: 'placeholder=用户名', value: 'alice' },
                    { id: 'a3', kind: 'click', selector: 'text=登录' },
                    { id: 'a4', kind: 'assert_text', value: '欢迎, alice', timeoutMs: 8000 },
                    { id: 'a5', kind: 'screenshot', label: '登录成功截图' },
                  ],
                },
                {
                  id: 'st-log-2',
                  name: '断言后端登录日志',
                  kind: 'log_assert',
                  enabled: true,
                  pattern: 'UI_LOGIN_SUCCESS user=alice',
                  sinceStepStart: true,
                  timeoutMs: 8000,
                },
              ],
              createdAt: Date.now(),
              updatedAt: Date.now(),
            },
          ],
        });
        assert.ok(createRes.status === 200 || createRes.status === 201);
        const svcId = createRes.json.id;
        createdServiceIds.push(svcId);

        const runRes = await apiJson(
          baseUrl,
          token,
          'POST',
          `/api/services/${svcId}/scenarios/${scId}/run`,
          {}
        );
        assert.equal(runRes.status, 200, JSON.stringify(runRes.json));
        const runId = runRes.json.run.runId;

        let finalRun = null;
        for (let i = 0; i < 200; i++) {
          await new Promise((r) => setTimeout(r, 250));
          const listRes = await apiJson(baseUrl, token, 'GET', `/api/services/${svcId}/scenarios/runs`);
          finalRun = (listRes.json.runs || []).find((r) => r.runId === runId);
          if (finalRun && finalRun.status !== 'running') break;
        }
        assert.ok(finalRun, 'Browser scenario run record must exist');
        assert.equal(finalRun.status, 'passed', JSON.stringify(finalRun));
        assert.equal(finalRun.steps[0].status, 'passed');
        assert.equal(finalRun.steps[1].status, 'passed');
        assert.ok(
          Array.isArray(finalRun.steps[0].screenshots) && finalRun.steps[0].screenshots.length === 1,
          `Expected 1 screenshot artifact: ${JSON.stringify(finalRun.steps[0])}`
        );

        // Fetch PNG screenshot artifact via authenticated API and verify PNG magic bytes
        const shotUrl = finalRun.steps[0].screenshots[0].url;
        const shotResp = await fetch(`${baseUrl}${shotUrl}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        assert.equal(shotResp.status, 200, `Expected 200 for ${shotUrl}`);
        assert.match(shotResp.headers.get('content-type') || '', /image\/png/i);
        const buf = Buffer.from(await shotResp.arrayBuffer());
        assert.ok(buf.length > 500, 'Screenshot PNG should be non-trivial');
        assert.equal(buf[0], 0x89);
        assert.equal(buf[1], 0x50);
        assert.equal(buf[2], 0x4e);
        assert.equal(buf[3], 0x47);
      },
      results
    );

    // 12. AI Page Exploration (Observe DOM -> Plan -> Act -> Freeze -> 0-token Deterministic Replay)
    await runTest(
      'AI page explorer observes live DOM, completes multi-round goal, freezes actions, and replays deterministically with 0 AI calls',
      async () => {
        const expDir = path.join(tmpRoot, 'ai-explore-e2e');
        fs.mkdirSync(expDir, { recursive: true });

        const webScript = path.join(expDir, 'app.cjs');
        fs.writeFileSync(
          webScript,
          `const http = require('node:http');
const port = Number(process.env.PORT || 18980);
const html = \`<!doctype html>
<html>
<head><meta charset="utf-8"><title>AI Explore Demo</title></head>
<body>
  <h1>探索测试页</h1>
  <input id="user" placeholder="用户名" />
  <button id="btn" type="button">登录</button>
  <div id="result">未登录</div>
  <script>
    document.getElementById('btn').addEventListener('click', () => {
      const name = document.getElementById('user').value;
      document.getElementById('result').textContent = '欢迎, ' + name;
    });
  </script>
</body>
</html>\`;
const server = http.createServer((_req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
});
server.listen(port, '127.0.0.1', () => {
  console.log('ready in 50 ms — Local: http://127.0.0.1:' + port + '/');
});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`,
          'utf-8'
        );

        const mockExploreCli = path.join(expDir, 'mock-explore-cli.cjs');
        fs.writeFileSync(
          mockExploreCli,
          `const fs = require('node:fs');
const promptFile = process.argv[2] || process.env.SERVICEDECK_PROMPT_FILE;
const prompt = fs.readFileSync(promptFile, 'utf-8');

const bodySection = (prompt.split('页面可见文本摘要:')[1] || '').split('## 已执行动作历史')[0] || '';
if (bodySection.includes('欢迎, bob')) {
  console.log('\`\`\`json\\n' + JSON.stringify({
    done: true,
    passed: true,
    thought: '已观察到页面显示 欢迎, bob，补充最终断言并截图',
    summary: '成功输入 bob 并点击登录，验证页面展示欢迎语',
    actions: [
      { kind: 'assert_text', value: '欢迎, bob' },
      { kind: 'screenshot', label: 'AI探索验证通过截图' }
    ]
  }) + '\\n\`\`\`');
  process.exit(0);
}

if (!prompt.includes('#user') || !prompt.includes('#btn')) {
  console.error('Expected DOM snapshot to contain #user and #btn selectors');
  process.exit(2);
}

console.log('\`\`\`json\\n' + JSON.stringify({
  done: false,
  passed: true,
  thought: '发现用户名输入框 #user 和登录按钮 #btn，本轮批量填入并点击',
  actions: [
    { kind: 'fill', selector: '#user', value: 'bob' },
    { kind: 'click', selector: '#btn' }
  ]
}) + '\\n\`\`\`');
`,
          'utf-8'
        );

        // Configure mock AI CLI for exploration
        const cfgRes = await apiJson(baseUrl, token, 'PUT', '/api/ai-cli/config', {
          provider: 'custom',
          command: process.execPath,
          customArgsTemplate: `"${mockExploreCli}" "{prompt_file}"`,
          timeoutSec: 60,
        });
        assert.equal(cfgRes.status, 200);

        const expPort = await getFreePort();
        const createRes = await apiJson(baseUrl, token, 'POST', '/api/services', {
          name: 'harness-ai-explore-web',
          type: 'node',
          cwd: expDir,
          command: `"${process.execPath}" "${webScript}"`,
          port: expPort,
          vars: [{ key: 'PORT', value: String(expPort), enabled: true }],
        });
        assert.ok(createRes.status === 200 || createRes.status === 201);
        const svcId = createRes.json.id;
        createdServiceIds.push(svcId);

        // 12a. Run AI Exploration (auto-starts stopped service, observes live DOM, runs 2 rounds)
        const expRes = await apiJson(
          baseUrl,
          token,
          'POST',
          `/api/services/${svcId}/scenarios/ai-explore`,
          {
            goal: '填入用户名 bob 并点击登录，确认页面显示 欢迎, bob',
            startUrl: '/',
            headed: false,
            maxRounds: 4,
            autoStartService: true,
          }
        );
        assert.equal(expRes.status, 200, JSON.stringify(expRes.json));
        assert.equal(expRes.json.ok, true, JSON.stringify(expRes.json));
        assert.equal(expRes.json.passed, true, JSON.stringify(expRes.json));
        assert.equal(expRes.json.rounds, 2, JSON.stringify(expRes.json));
        assert.equal(expRes.json.recordedActions.length, 5, JSON.stringify(expRes.json.recordedActions));
        assert.ok(expRes.json.screenshots.length >= 1, 'Expected exploration screenshot');

        // 12b. Freeze recordedActions into a standard browser scenario & replay with 0 AI CLI calls
        const frozenScenarioId = 'sc-frozen-replay';
        const updRes = await apiJson(baseUrl, token, 'PUT', `/api/services/${svcId}`, {
          scenarios: [
            {
              id: frozenScenarioId,
              name: 'AI 固化零 Token 确定性回放',
              autoStartService: true,
              stopAfterRun: true,
              steps: [
                {
                  id: 'st-frozen-1',
                  name: '回放固化动作',
                  kind: 'browser',
                  enabled: true,
                  browserHeaded: false,
                  browserActions: expRes.json.recordedActions,
                },
              ],
              createdAt: Date.now(),
              updatedAt: Date.now(),
            },
          ],
        });
        assert.equal(updRes.status, 200);

        const runRes = await apiJson(
          baseUrl,
          token,
          'POST',
          `/api/services/${svcId}/scenarios/${frozenScenarioId}/run`,
          {}
        );
        assert.equal(runRes.status, 200);
        const runId = runRes.json.run.runId;

        let finalRun = null;
        for (let i = 0; i < 200; i++) {
          await new Promise((r) => setTimeout(r, 250));
          const listRes = await apiJson(baseUrl, token, 'GET', `/api/services/${svcId}/scenarios/runs`);
          finalRun = (listRes.json.runs || []).find((r) => r.runId === runId);
          if (finalRun && finalRun.status !== 'running') break;
        }
        assert.ok(finalRun, 'Frozen replay run record must exist');
        assert.equal(finalRun.status, 'passed', JSON.stringify(finalRun));
        assert.equal(finalRun.steps[0].status, 'passed');
        assert.ok(finalRun.steps[0].screenshots?.length >= 1, 'Frozen replay must also save screenshot');
      },
      results
    );

    // 13. Group-Scoped AI Goal-Driven Cross-Service Scenario Testing (Preflight + Auto-Start + Screenshots + Replay + Failure Correlation)
    await runTest(
      'Group scenario testing runs AI preflight, fixes port mismatch, auto-starts services, captures real cross-end screenshots, replays frozen actions, and correlates backend errors on failure',
      async () => {
        const grpDir = path.join(tmpRoot, 'group-scenario-e2e');
        const apiDir = path.join(grpDir, 'activity-api');
        const adminDir = path.join(grpDir, 'admin-web');
        const h5Dir = path.join(grpDir, 'h5-mobile');
        fs.mkdirSync(apiDir, { recursive: true });
        fs.mkdirSync(adminDir, { recursive: true });
        fs.mkdirSync(h5Dir, { recursive: true });

        const apiPort = await getFreePort();
        const adminPort = await getFreePort();
        const h5Port = await getFreePort();

        // Backend API service
        const apiScript = path.join(apiDir, 'server.cjs');
        fs.writeFileSync(
          apiScript,
          `const http = require('node:http');
const port = Number(process.env.PORT || ${apiPort});
let activityCreated = false;
const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const data = body ? JSON.parse(body) : {};
    if (req.url === '/api/activities' && req.method === 'POST') {
      require('node:fs').appendFileSync(require('node:path').join(__dirname, 'titles.txt'), data.title + '\\n');
      activityCreated = true;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, title: data.title || '内推活动' }));
      return;
    }
    if (req.url === '/api/signup' && req.method === 'POST') {
      if (data.role === 'crash') {
        console.error('ERROR NullPointerException at SignupService.java:88 when validating quota');
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Internal Server Error' }));
        return;
      }
      if (!activityCreated) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '活动尚未创建' }));
        return;
      }
      if (data.role !== 'employee') {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '权限拦截：仅限内部员工报名' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ msg: '报名成功: ' + (data.user || 'emp') }));
      return;
    }
    res.writeHead(404); res.end('Not found');
  });
});
server.listen(port, '127.0.0.1', () => {
  console.log('Started ActivityApi in 0.2 seconds — Local: http://127.0.0.1:' + port + '/');
});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`,
          'utf-8'
        );

        // Admin Web service
        const adminScript = path.join(adminDir, 'admin.cjs');
        fs.writeFileSync(
          adminScript,
          `const http = require('node:http');
const port = Number(process.env.PORT || ${adminPort});
const apiBase = process.env.VITE_API_URL || 'http://127.0.0.1:${apiPort}';
const html = \`<!doctype html><html><head><meta charset="utf-8"><title>管理端后台</title></head>
<body style="font-family:sans-serif;padding:24px;background:#f8fafc">
  <h1>活动管理后台</h1>
  <input id="actTitle" placeholder="活动名称" />
  <button id="createBtn" type="button">发布内部活动</button>
  <div id="adminStatus">待发布</div>
  <script>
    document.getElementById('createBtn').addEventListener('click', async () => {
      const title = document.getElementById('actTitle').value;
      const r = await fetch('\${apiBase}/api/activities', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title })
      });
      const j = await r.json();
      document.getElementById('adminStatus').textContent = j.ok ? ('活动已发布: ' + j.title) : '发布失败';
    });
  </script>
</body></html>\`;
const server = http.createServer((_req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
});
server.listen(port, '127.0.0.1', () => {
  console.log('ready in 40 ms — Local: http://127.0.0.1:' + port + '/');
});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`,
          'utf-8'
        );

        // H5 Mobile service with intentional .env port mismatch (19999 != apiPort)
        fs.writeFileSync(
          path.join(h5Dir, '.env'),
          `VITE_API_URL=http://127.0.0.1:19999\n`,
          'utf-8'
        );
        const h5Script = path.join(h5Dir, 'h5.cjs');
        fs.writeFileSync(
          h5Script,
          `const http = require('node:http');
const port = Number(process.env.PORT || ${h5Port});
const apiBase = process.env.VITE_API_URL || 'http://127.0.0.1:19999';
const html = \`<!doctype html><html><head><meta charset="utf-8"><title>H5活动报名端</title></head>
<body style="font-family:sans-serif;padding:24px;background:#eff6ff">
  <h1>H5 活动报名页</h1>
  <input id="roleInput" placeholder="角色" />
  <input id="userInput" placeholder="姓名" />
  <button id="signupBtn" type="button">立即报名</button>
  <div id="h5Result">等待提交</div>
  <script>
    document.getElementById('signupBtn').addEventListener('click', async () => {
      const role = document.getElementById('roleInput').value;
      const user = document.getElementById('userInput').value;
      const r = await fetch('\${apiBase}/api/signup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role, user })
      });
      const j = await r.json();
      document.getElementById('h5Result').textContent = r.ok ? j.msg : (j.error || '请求异常');
    });
  </script>
</body></html>\`;
const server = http.createServer((_req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
});
server.listen(port, '127.0.0.1', () => {
  console.log('ready in 40 ms — Local: http://127.0.0.1:' + port + '/');
});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`,
          'utf-8'
        );

        // Create the 3 services
        const sApi = await apiJson(baseUrl, token, 'POST', '/api/services', {
          name: 'activity-api',
          type: 'spring',
          cwd: apiDir,
          command: `"${process.execPath}" "${apiScript}"`,
          port: apiPort,
          vars: [{ key: 'PORT', value: String(apiPort), enabled: true }],
        });
        const sAdmin = await apiJson(baseUrl, token, 'POST', '/api/services', {
          name: 'admin-web',
          type: 'node',
          cwd: adminDir,
          command: `"${process.execPath}" "${adminScript}"`,
          port: adminPort,
          vars: [
            { key: 'PORT', value: String(adminPort), enabled: true },
            { key: 'VITE_API_URL', value: `http://127.0.0.1:${apiPort}`, enabled: true },
          ],
        });
        const sH5 = await apiJson(baseUrl, token, 'POST', '/api/services', {
          name: 'h5-mobile',
          type: 'node',
          cwd: h5Dir,
          command: `"${process.execPath}" "${h5Script}"`,
          port: h5Port,
          discoveredEnvFiles: ['.env'],
          presets: [{ id: 'p-dev', name: 'dev', envFiles: ['.env'], port: h5Port }],
          activePresetId: 'p-dev',
          vars: [{ key: 'PORT', value: String(h5Port), enabled: true }],
        });
        const apiSvcId = sApi.json.id;
        const adminSvcId = sAdmin.json.id;
        const h5SvcId = sH5.json.id;
        createdServiceIds.push(apiSvcId, adminSvcId, h5SvcId);

        // Start ONLY activity-api beforehand so preflight detects 1 running + 2 stopped
        await apiJson(baseUrl, token, 'POST', `/api/services/${apiSvcId}/start`, {});
        for (let i = 0; i < 40; i++) {
          const b = await apiJson(baseUrl, token, 'GET', '/api/bootstrap');
          if (b.json.runtimes[apiSvcId]?.status === 'running') break;
          await new Promise((r) => setTimeout(r, 150));
        }

        // Create the ServiceGroup
        const grpRes = await apiJson(baseUrl, token, 'POST', '/api/groups', {
          name: '活动报名业务组',
          launchMode: 'sequential',
          items: [
            { serviceId: apiSvcId, waitForReady: true },
            { serviceId: adminSvcId, waitForReady: true },
            { serviceId: h5SvcId, waitForReady: true },
          ],
        });
        assert.equal(grpRes.status, 200, JSON.stringify(grpRes.json));
        const grpId = grpRes.json.id;

        try {
          // Mock AI CLI handling Group Preflight + Pass Multi-Round + Failure Attribution
          const mockGroupCli = path.join(grpDir, 'mock-group-cli.cjs');
          fs.writeFileSync(
            mockGroupCli,
            `const fs = require('node:fs');
const promptFile = process.argv[2] || process.env.SERVICEDECK_PROMPT_FILE;
const prompt = fs.readFileSync(promptFile, 'utf-8');

if (prompt.includes('STREAM_CHECK')) {
  if (!prompt.includes('SD_ORDER_382')) process.exit(2);
  process.stderr.write('do-not-stream-raw-log');
  setTimeout(() => console.log(JSON.stringify({
    summary: '核对订单状态', inputs: [], services: [{ serviceId: '${adminSvcId}', needed: true }]
  })), 2100);
  return;
}
if (prompt.includes('分组级全链路测试前置分析专家')) {
  console.log('\`\`\`json\\n' + JSON.stringify({
    suggestedName: '用户报名及权限范围控制',
    suggestedExpectedResult: '报名成功',
    suggestedExpectedOutcome: 'positive',
    summary: '先在管理端发布内部活动，再切换至 H5 端校验外部访客越权拦截与内部员工正常报名',
    suggestedStartServiceId: '${adminSvcId}',
    suggestedStartUrl: '/',
    services: [
      { serviceId: '${apiSvcId}', needed: true, role: 'backend', startOrder: 1, reason: '提供活动发布与报名鉴权接口' },
      { serviceId: '${adminSvcId}', needed: true, role: 'admin', startOrder: 2, reason: '用于创建内部限定活动' },
      { serviceId: '${h5SvcId}', needed: true, role: 'h5', startOrder: 3, reason: '验证不同角色用户报名权限控制' }
    ],
    inputs: [
      { key: 'emp_name', label: '测试员工账号', defaultValue: 'zhangsan', required: true },
      { key: 'activity', label: '活动标题', defaultValue: '技术内推专场-{{runId}}' }
    ]
  }) + '\\n\`\`\`');
  process.exit(0);
}

// A successful DOM assertion must not hide an unexpected 500 in the same round.
if (prompt.includes('SD_FAILURE_REVIEW')) {
  if (!prompt.includes('HTTP 500') || !prompt.includes('SignupService.java:88')) process.exit(2);
  console.log(JSON.stringify({ rootCauseAnalysis: '故障复核定位到 SignupService.java:88', passed: true,
    actions: [{ kind: 'click', selector: '#signupBtn' }] }));
  process.exit(0);
}
if (prompt.includes('FALSE_PASS_GOAL')) {
  if (!prompt.includes('SD_ORDER_382')) process.exit(2);
  console.log(JSON.stringify({
    done: true, passed: true, checkpointTitle: '提交后检查页面',
    serviceId: '${h5SvcId}',
    actions: [
      { kind: 'goto', url: '/' },
      { kind: 'screenshot', label: '提交之前' },
      { kind: 'fill', selector: '#roleInput', value: 'crash' },
      { kind: 'click', selector: '#signupBtn' },
      { kind: 'assert_text', value: 'Internal Server Error' }
    ]
  }));
  process.exit(0);
}

// Failure scenario branch
if (prompt.includes('CRASH_TEST_GOAL')) {
  if (prompt.includes('SignupService.java:88') || prompt.includes('HTTP 500') || prompt.includes('请求异常')) {
    console.log('\`\`\`json\\n' + JSON.stringify({
      done: true,
      passed: false,
      checkpointTitle: 'H5 提交异常配额校验',
      serviceId: '${h5SvcId}',
      thought: '捕获到后端抛出 NullPointerException 导致 HTTP 500',
      expectedBehavior: 'H5 提交报名后应返回友好结果且后端无未捕获异常',
      actualBehavior: 'H5 页面提示请求异常，/api/signup 返回 HTTP 500',
      failureReason: '后端 SignupService.java:88 发生 NullPointerException 空指针异常',
      rootCauseAnalysis: 'H5 调用 POST /api/signup 时后端 SignupService.java 第 88 行未判空抛出 NullPointerException',
      actions: []
    }) + '\\n\`\`\`');
    process.exit(0);
  }
  console.log('\`\`\`json\\n' + JSON.stringify({
    done: false,
    passed: true,
    checkpointTitle: '打开 H5 触发异常分支',
    serviceId: '${h5SvcId}',
    thought: '切换到 H5 端并提交 crash 角色验证异常捕获',
    actions: [
      { serviceId: '${h5SvcId}', kind: 'goto', url: 'http://127.0.0.1:${h5Port}/' },
      { serviceId: '${h5SvcId}', kind: 'fill', selector: '#roleInput', value: 'crash' },
      { serviceId: '${h5SvcId}', kind: 'click', selector: '#signupBtn' },
      { serviceId: '${h5SvcId}', kind: 'wait', delayMs: 300 }
    ]
  }) + '\\n\`\`\`');
  process.exit(0);
}

// Normal pass scenario branch (Admin -> H5)
const bodySection = (prompt.split('页面可见文本摘要:')[1] || '').split('## 已执行动作历史')[0] || '';
if (bodySection.includes('报名成功: zhangsan')) {
  console.log('\`\`\`json\\n' + JSON.stringify({
    done: true,
    passed: true,
    checkpointTitle: 'H5 内部员工报名成功最终核验',
    serviceId: '${h5SvcId}',
    thought: '内部员工 zhangsan 已报名成功，全链路验证完毕',
    summary: '管理端创建活动、H5 访客权限拦截及内部员工报名均验证通过',
    actions: [
      { serviceId: '${h5SvcId}', kind: 'assert_text', value: '报名成功: zhangsan' }
    ]
  }) + '\\n\`\`\`');
  process.exit(0);
}

if (bodySection.includes('活动已发布: 技术内推专场')) {
  console.log('\`\`\`json\\n' + JSON.stringify({
    done: false,
    passed: true,
    checkpointTitle: '切换 H5 校验访客拦截与员工报名',
    serviceId: '${h5SvcId}',
    thought: '管理端已发布活动，现切换至 H5 端先测 guest 拦截再测 employee 成功',
    actions: [
      { serviceId: '${h5SvcId}', kind: 'goto', url: 'http://127.0.0.1:${h5Port}/' },
      { serviceId: '${h5SvcId}', kind: 'fill', selector: '#roleInput', value: 'guest' },
      { serviceId: '${h5SvcId}', kind: 'click', selector: '#signupBtn' },
      { serviceId: '${h5SvcId}', kind: 'assert_text', value: '仅限内部员工报名' },
      { serviceId: '${h5SvcId}', kind: 'screenshot', label: 'H5外部访客越权拦截截图' },
      { serviceId: '${h5SvcId}', kind: 'fill', selector: '#roleInput', value: 'employee' },
      { serviceId: '${h5SvcId}', kind: 'fill', selector: '#userInput', value: 'zhangsan' },
      { serviceId: '${h5SvcId}', kind: 'click', selector: '#signupBtn' },
      { serviceId: '${h5SvcId}', kind: 'assert_text', value: '报名成功: zhangsan' }
    ]
  }) + '\\n\`\`\`');
  process.exit(0);
}

const activity = prompt.match(/技术内推专场-grun-[a-z0-9-]+/)?.[0];
if (!activity || !prompt.includes('MANUAL_EXPECTATION') || !prompt.includes('fixed-employee')) process.exit(2);
console.log('\`\`\`json\\n' + JSON.stringify({
  done: false,
  passed: true,
  checkpointTitle: '管理端创建内部限定活动',
  serviceId: '${adminSvcId}',
  thought: '在管理端输入活动名称并点击发布',
  actions: [
    { serviceId: '${adminSvcId}', kind: 'fill', selector: '#actTitle', value: activity },
    { serviceId: '${adminSvcId}', kind: 'click', selector: '#createBtn' },
    { serviceId: '${adminSvcId}', kind: 'assert_text', value: '活动已发布: ' + activity }
  ]
}) + '\\n\`\`\`');
`,
            'utf-8'
          );

          await apiJson(baseUrl, token, 'PUT', '/api/ai-cli/config', {
            provider: 'custom',
            command: process.execPath,
            customArgsTemplate: `"${mockGroupCli}" "{prompt_file}"`,
            timeoutSec: 60,
          });

          const stream = await fetch(`${baseUrl}/api/groups/${grpId}/scenarios/preflight`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ goal: 'STREAM_CHECK', testData: 'SD_ORDER_382', stream: true }),
          });
          assert.match(stream.headers.get('content-type'), /application\/x-ndjson/);
          const events = [];
          let pending = '';
          for await (const chunk of stream.body.pipeThrough(new TextDecoderStream())) {
            const lines = (pending + chunk).split('\n');
            pending = lines.pop();
            events.push(...lines.filter(Boolean).map(line => JSON.parse(line)));
          }
          assert.ok(events.some(e => e.type === 'stage' && e.message.includes('h5-mobile')));
          assert.ok(events.some(e => e.type === 'activity' && e.bytes > 0 && e.bytes < 40));
          assert.ok(!JSON.stringify(events).includes('do-not-stream-raw-log'));
          assert.equal(events.at(-1).type, 'result');
          assert.equal(events.at(-1).preflight.summary, '核对订单状态');

          // 13a. Run AI Preflight on the Group
          const pfRes = await apiJson(
            baseUrl,
            token,
            'POST',
            `/api/groups/${grpId}/scenarios/preflight`,
            {
              goal: '我想测试一下用户报名及权限范围控制的场景',
            }
          );
          assert.equal(pfRes.status, 200, JSON.stringify(pfRes.json));
          assert.equal(pfRes.json.suggestedName, '用户报名及权限范围控制');
          const pf = pfRes.json.preflight;
          assert.equal(pf.services.length, 3);
          assert.equal(pf.suggestedStartServiceId, adminSvcId);
          assert.equal(pf.suggestedExpectedOutcome, 'positive');
          assert.equal(pf.suggestedExpectedResult, '报名成功');
          assert.equal(pf.inputs[1].defaultValue, '技术内推专场-{{runId}}');
          const apiPlan = pf.services.find((s) => s.serviceId === apiSvcId);
          const h5Plan = pf.services.find((s) => s.serviceId === h5SvcId);
          assert.equal(apiPlan.alreadyRunning, true, 'activity-api should be detected as already running');
          assert.equal(h5Plan.alreadyRunning, false, 'h5-mobile should be detected as stopped');

          // Verify .env port mismatch detection (19999 vs apiPort)
          const mismatch = pf.connectivityChecks.find((c) => c.status === 'warn');
          assert.ok(mismatch, `Expected port mismatch warning in ${JSON.stringify(pf.connectivityChecks)}`);
          assert.equal(mismatch.suggestedEnvOverride.serviceId, h5SvcId);
          assert.equal(mismatch.suggestedEnvOverride.key, 'VITE_API_URL');
          assert.equal(mismatch.suggestedEnvOverride.value, `http://127.0.0.1:${apiPort}`);

          // Save scenario onto group
          const scnId = 'gscn-signup-acl';
          const failScnId = 'gscn-signup-crash';
          const saveGrp = await apiJson(baseUrl, token, 'PUT', `/api/groups/${grpId}`, {
            scenarios: [
              {
                id: scnId,
                name: pfRes.json.suggestedName,
                goal: '我想测试一下用户报名及权限范围控制的场景',
                preflight: pf,
                expectedResult: 'MANUAL_EXPECTATION',
                inputValues: { emp_name: 'fixed-employee', activity: '技术内推专场-{{runId}}' },
                createdAt: Date.now(),
                updatedAt: Date.now(),
              },
              {
                id: 'gscn-false-pass',
                name: '验证误判防护',
                goal: 'FALSE_PASS_GOAL',
                testData: 'SD_ORDER_382',
                expectedOutcome: 'positive',
                preflight: pf,
                createdAt: Date.now(),
                updatedAt: Date.now(),
              },
              {
                id: failScnId,
                name: '异常配额空指针故障归因验证',
                goal: 'CRASH_TEST_GOAL 验证失败原因记录与后端错误堆栈关联',
                preflight: pf,
                createdAt: Date.now(),
                updatedAt: Date.now(),
              },
            ],
          });
          assert.equal(saveGrp.status, 200);

          const live = new WebSocket(baseUrl.replace(/^http/, 'ws') + '/ws', {
            headers: { Authorization: `Bearer ${token}` },
            handshakeTimeout: 5000,
          });
          const updates = [];
          let passRun = null;
          live.on('message', (data) => {
            const { type, run } = JSON.parse(data.toString());
            if (type === 'group_scenario_run' && run.scenarioId === scnId && run.status === 'running') {
              updates.push({ phase: run.phaseLabel, count: run.recordedActions.length, shot: run.screenshots.at(-1)?.label });
            }
          });
          await once(live, 'open');
          try {
            // 13b. Execute full AI cross-service scenario (reuses api, starts admin+h5 with envOverride)
            const startRunRes = await apiJson(
              baseUrl,
              token,
              'POST',
              `/api/groups/${grpId}/scenarios/${scnId}/run`,
              {
                mode: 'ai',
                headed: false,
                envOverrides: [mismatch.suggestedEnvOverride],
              }
            );
            assert.equal(startRunRes.status, 200, JSON.stringify(startRunRes.json));
            const passRunId = startRunRes.json.run.runId;

            for (let i = 0; i < 120; i++) {
              await new Promise((r) => setTimeout(r, 250));
              const lr = await apiJson(baseUrl, token, 'GET', `/api/groups/${grpId}/scenarios/runs`);
              passRun = (lr.json.runs || []).find((r) => r.runId === passRunId);
              if (passRun && passRun.status !== 'running') break;
            }
            assert.ok(passRun, 'Group scenario run must exist');
            assert.equal(passRun.status, 'passed', JSON.stringify(passRun));
            assert.equal(passRun.expectedBehavior, 'MANUAL_EXPECTATION');
            assert.equal(passRun.recordedActions.find(a => a.selector === '#actTitle').value,
              '技术内推专场-{{runId}}', 'Frozen actions must never reuse the previous input');
            assert.ok(
              !passRun.startedServiceIds.includes(apiSvcId),
              'Already-running activity-api must be reused without restart'
            );
            assert.ok(
              passRun.startedServiceIds.includes(adminSvcId) &&
                passRun.startedServiceIds.includes(h5SvcId),
              'Stopped admin-web and h5-mobile must be auto-started'
            );
            assert.ok(
              passRun.screenshots.length >= 3,
              `Expected real UI screenshots for each checkpoint, got ${passRun.screenshots.length}`
            );

            // Verify real PNG binary artifact is served properly
            const shotResp = await fetch(`${baseUrl}${passRun.screenshots[0].url}`, {
              headers: { Authorization: `Bearer ${token}` },
            });
            assert.equal(shotResp.status, 200);
            const shotBuf = Buffer.from(await shotResp.arrayBuffer());
            assert.equal(shotBuf[0], 0x89);
            assert.equal(shotBuf[1], 0x50);
            assert.equal(shotBuf[2], 0x4e);
            assert.equal(shotBuf[3], 0x47);

            assert.ok(updates.some(u => u.count === 1 && u.shot === '入口页面'), 'Must see entry before AI actions');
            assert.ok(updates.some(u => u.phase?.includes('点击 #createBtn')), 'Must stream the current action');
            assert.ok(updates.some(u => u.shot?.includes('· 点击')), 'Must stream a screenshot after clicking');
          } finally {
            live.close();
          }

          // 13c. Freeze recordedActions and run 0-token deterministic replay (with broken AI CLI to prove 0 CLI calls)
          await apiJson(baseUrl, token, 'PUT', `/api/groups/${grpId}`, {
            scenarios: saveGrp.json.scenarios.map((s) =>
              s.id === scnId ? { ...s, frozenActions: passRun.recordedActions } : s
            ),
          });
          await apiJson(baseUrl, token, 'PUT', '/api/ai-cli/config', {
            provider: 'custom',
            command: 'nonexistent-cli-should-not-be-called',
            timeoutSec: 15,
          });

          // 13b-guard. Auth states API & group shared scenarioParams persistence
          const authListRes = await apiJson(
            baseUrl,
            token,
            'GET',
            `/api/groups/${grpId}/scenarios/auth-states`
          );
          assert.equal(authListRes.status, 200, JSON.stringify(authListRes.json));
          assert.ok(Array.isArray(authListRes.json.roles));
          assert.equal(authListRes.json.activeCapture, null);

          const authDelRes = await apiJson(
            baseUrl,
            token,
            'DELETE',
            `/api/groups/${grpId}/scenarios/auth-states/nonexistent_role`
          );
          assert.equal(authDelRes.status, 200);
          assert.equal(authDelRes.json.ok, false);

          const saveGrpParamsRes = await apiJson(baseUrl, token, 'PUT', `/api/groups/${grpId}`, {
            scenarioParams: [
              { key: 'buyer_user', label: '买家', value: 'qa_user', secret: false },
              { key: 'buyer_pass', label: '密码', value: 'qa_secret_123', secret: true },
            ],
          });
          assert.equal(saveGrpParamsRes.status, 200);
          assert.equal(saveGrpParamsRes.json.scenarioParams?.length, 2);

          // 13b-guard. Explicit replay modes without saved spec/actions must reject with 400 (never silently switch to AI)
          const missingPwReplay = await apiJson(
            baseUrl,
            token,
            'POST',
            `/api/groups/${grpId}/scenarios/${failScnId}/run`,
            { mode: 'playwright_replay', headed: false }
          );
          assert.equal(
            missingPwReplay.status,
            400,
            `Expected 400 when playwright_replay has no spec, got ${missingPwReplay.status}`
          );
          const missingFrozenReplay = await apiJson(
            baseUrl,
            token,
            'POST',
            `/api/groups/${grpId}/scenarios/${failScnId}/run`,
            { mode: 'frozen_replay', headed: false }
          );
          assert.equal(
            missingFrozenReplay.status,
            400,
            `Expected 400 when frozen_replay has no actions, got ${missingFrozenReplay.status}`
          );

          const replayStart = await apiJson(
            baseUrl,
            token,
            'POST',
            `/api/groups/${grpId}/scenarios/${scnId}/run`,
            { mode: 'frozen_replay', headed: false }
          );
          assert.equal(replayStart.status, 200);
          let replayRun = null;
          for (let i = 0; i < 200; i++) {
            await new Promise((r) => setTimeout(r, 250));
            const lr = await apiJson(baseUrl, token, 'GET', `/api/groups/${grpId}/scenarios/runs`);
            replayRun = (lr.json.runs || []).find((r) => r.runId === replayStart.json.run.runId);
            if (replayRun && replayRun.status !== 'running') break;
          }
          assert.ok(replayRun);
          assert.equal(replayRun.status, 'passed', JSON.stringify(replayRun));
          assert.notEqual(passRun.runId, replayRun.runId);
          assert.deepEqual(fs.readFileSync(path.join(apiDir, 'titles.txt'), 'utf8').trim().split('\n'),
            [passRun, replayRun].map(r => '技术内推专场-' + r.runId));
          const saved = (await apiJson(baseUrl, token, 'GET', '/api/bootstrap')).json.config.groups;
          const savedScenario = saved.find(g => g.id === grpId).scenarios.find(s => s.id === scnId);
          assert.deepEqual(savedScenario.inputValues, {
            emp_name: 'fixed-employee', activity: '技术内推专场-{{runId}}',
          });
          assert.ok(replayRun.screenshots.length >= 2, 'Frozen replay must also capture UI screenshots');

          // 13d. Failure Case: verify failureReason, expected/actual, failure screenshot, HTTP 500 & correlated backend stacktrace!
          await apiJson(baseUrl, token, 'PUT', '/api/ai-cli/config', {
            provider: 'custom',
            command: process.execPath,
            customArgsTemplate: `"${mockGroupCli}" "{prompt_file}"`,
            timeoutSec: 60,
          });

          const falsePass = await apiJson(baseUrl, token, 'POST',
            `/api/groups/${grpId}/scenarios/gscn-false-pass/run`, { mode: 'ai', headed: false });
          assert.equal(falsePass.status, 200);
          let rejected;
          for (let i = 0; i < 120; i++) {
            await new Promise((r) => setTimeout(r, 250));
            const lr = await apiJson(baseUrl, token, 'GET', `/api/groups/${grpId}/scenarios/runs`);
            rejected = lr.json.runs.find((r) => r.runId === falsePass.json.run.runId);
            if (rejected && rejected.status !== 'running') break;
          }
          assert.equal(rejected?.status, 'failed');
          assert.match(rejected.failureReason, /HTTP 500 .*signup/);
          assert.match(rejected.rootCauseAnalysis, /故障复核定位到 SignupService/);
          assert.equal(rejected.recordedActions.at(-1).kind, 'assert_text');
          assert.notEqual(rejected.checkpoints.at(-1).screenshotLabel, '提交之前');
          assert.equal(rejected.checkpoints.at(-1).screenshotUrl, rejected.screenshots.at(-1).url);

          const failStart = await apiJson(
            baseUrl,
            token,
            'POST',
            `/api/groups/${grpId}/scenarios/${failScnId}/run`,
            { mode: 'ai', headed: false }
          );
          assert.equal(failStart.status, 200);
          let failRun = null;
          for (let i = 0; i < 200; i++) {
            await new Promise((r) => setTimeout(r, 250));
            const lr = await apiJson(baseUrl, token, 'GET', `/api/groups/${grpId}/scenarios/runs`);
            failRun = (lr.json.runs || []).find((r) => r.runId === failStart.json.run.runId);
            if (failRun && failRun.status !== 'running') break;
          }
          assert.ok(failRun);
          assert.equal(failRun.status, 'failed', JSON.stringify(failRun));
          assert.match(failRun.failureReason || '', /NullPointerException/);
          assert.ok(failRun.expectedBehavior, 'Expected expectedBehavior to be recorded');
          assert.ok(failRun.actualBehavior, 'Expected actualBehavior to be recorded');
          assert.ok(failRun.rootCauseAnalysis, 'Expected rootCauseAnalysis to be recorded');
          assert.ok(failRun.screenshots.length >= 1, 'Failure run must capture failure-moment screenshot');
          assert.ok(
            failRun.browserNetworkErrors.some((e) => e.includes('500')),
            `Expected HTTP 500 in browserNetworkErrors: ${JSON.stringify(failRun.browserNetworkErrors)}`
          );
          assert.ok(
            failRun.correlatedBackendErrors.some(
              (e) => e.serviceId === apiSvcId && e.line.includes('SignupService.java:88')
            ),
            `Expected correlated backend stacktrace from activity-api: ${JSON.stringify(failRun.correlatedBackendErrors)}`
          );
        } finally {
          await apiJson(baseUrl, token, 'POST', `/api/groups/${grpId}/stop`, {}).catch(() => {});
          await apiJson(baseUrl, token, 'DELETE', `/api/groups/${grpId}`).catch(() => {});
        }
      },
      results
    );

    // 14. Group dependsOn DAG orchestration (upstream readiness ordering + upstream failure blocks downstream) & incremental afterId log sync
    await runTest(
      'ServiceGroup dependsOn DAG enforces upstream readiness, blocks downstream on failure, and supports afterId log backfill',
      async () => {
        const upOkPort = await getFreePort();
        const downOkPort = await getFreePort();
        const indepPort = await getFreePort();

        const delayedUpScript = path.join(fixturesDir, 'dag-up-ok.cjs');
        fs.writeFileSync(
          delayedUpScript,
          `const http = require('node:http');
const port = Number(process.env.PORT);
setTimeout(() => {
  const srv = http.createServer((_req, res) => { res.writeHead(200); res.end('UP'); });
  srv.listen(port, '127.0.0.1', () => {
    console.log('DAG_UP_READY on http://127.0.0.1:' + port);
  });
  process.on('SIGTERM', () => srv.close(() => process.exit(0)));
}, 350);
`,
          'utf-8'
        );

        const downProbeScript = path.join(fixturesDir, 'dag-down-ok.cjs');
        fs.writeFileSync(
          downProbeScript,
          `const http = require('node:http');
const upPort = Number(process.env.UP_PORT);
const myPort = Number(process.env.PORT);
http.get('http://127.0.0.1:' + upPort, (res) => {
  if (res.statusCode !== 200) process.exit(2);
  const srv = http.createServer((_req, r) => { r.writeHead(200); r.end('DOWN_OK'); });
  srv.listen(myPort, '127.0.0.1', () => {
    console.log('DAG_DOWN_READY_AFTER_UPSTREAM on http://127.0.0.1:' + myPort);
    setTimeout(() => console.log('DAG_POST_READY_LINE_1'), 120);
    setTimeout(() => console.log('DAG_POST_READY_LINE_2'), 220);
  });
  process.on('SIGTERM', () => srv.close(() => process.exit(0)));
}).on('error', () => {
  console.error('UPSTREAM_WAS_NOT_READY');
  process.exit(3);
});
`,
          'utf-8'
        );

        const sUpOk = await apiJson(baseUrl, token, 'POST', '/api/services', {
          name: 'dag-db-ok',
          type: 'node',
          cwd: fixturesDir,
          command: `"${process.execPath}" "${delayedUpScript}"`,
          port: upOkPort,
          readyPattern: 'DAG_UP_READY',
          vars: [{ key: 'PORT', value: String(upOkPort), enabled: true }],
        });
        const sDownOk = await apiJson(baseUrl, token, 'POST', '/api/services', {
          name: 'dag-api-after-db',
          type: 'node',
          cwd: fixturesDir,
          command: `"${process.execPath}" "${downProbeScript}"`,
          port: downOkPort,
          readyPattern: 'DAG_DOWN_READY_AFTER_UPSTREAM',
          vars: [
            { key: 'PORT', value: String(downOkPort), enabled: true },
            { key: 'UP_PORT', value: String(upOkPort), enabled: true },
          ],
        });
        const sUpFail = await apiJson(baseUrl, token, 'POST', '/api/services', {
          name: 'dag-broken-upstream',
          type: 'node',
          cwd: fixturesDir,
          command: `"${process.execPath}" "${failingScript}"`,
        });
        const sDownBlocked = await apiJson(baseUrl, token, 'POST', '/api/services', {
          name: 'dag-blocked-downstream',
          type: 'node',
          cwd: fixturesDir,
          command: `"${process.execPath}" "${healthyScript}"`,
          vars: [{ key: 'PORT', value: String(indepPort), enabled: true }],
        });

        const upOkId = sUpOk.json.id;
        const downOkId = sDownOk.json.id;
        const upFailId = sUpFail.json.id;
        const downBlockedId = sDownBlocked.json.id;
        createdServiceIds.push(upOkId, downOkId, upFailId, downBlockedId);

        // Declare downstream BEFORE upstream in parallel mode to verify strict DAG ordering
        const dagGrpRes = await apiJson(baseUrl, token, 'POST', '/api/groups', {
          name: 'DAG 并行依赖验证组',
          launchMode: 'parallel',
          items: [
            { serviceId: downOkId, dependsOn: [upOkId], waitForReady: true },
            { serviceId: downBlockedId, dependsOn: [upFailId], waitForReady: true },
            { serviceId: upOkId, waitForReady: true },
            { serviceId: upFailId, waitForReady: true },
          ],
        });
        assert.equal(dagGrpRes.status, 200);
        const dagGrpId = dagGrpRes.json.id;

        try {
          const startRes = await apiJson(baseUrl, token, 'POST', `/api/groups/${dagGrpId}/start`, {});
          assert.equal(startRes.status, 200);

          let boot = null;
          for (let i = 0; i < 60; i++) {
            await new Promise((r) => setTimeout(r, 200));
            boot = await apiJson(baseUrl, token, 'GET', '/api/bootstrap');
            const rts = boot.json.runtimes || {};
            if (
              rts[downOkId]?.status === 'running' &&
              rts[upFailId]?.status === 'error'
            ) {
              break;
            }
          }
          assert.ok(boot);
          const rts = boot.json.runtimes;
          assert.equal(rts[upOkId]?.status, 'running', 'Healthy upstream must reach running');
          assert.equal(
            rts[downOkId]?.status,
            'running',
            'Downstream of healthy upstream must start ONLY after upstream TCP port is open'
          );
          assert.equal(rts[upFailId]?.status, 'error', 'Failing upstream must report error');
          assert.equal(
            rts[downBlockedId]?.status,
            'stopped',
            'Downstream of failing upstream must remain stopped (blocked)'
          );
          assert.match(
            rts[downBlockedId]?.lastError || '',
            /上游依赖/,
            'Blocked downstream runtime should expose upstream block reason'
          );

          const blockedLogs = await apiJson(
            baseUrl,
            token,
            'GET',
            `/api/services/${downBlockedId}/logs`
          );
          assert.equal(blockedLogs.status, 200);
          assert.ok(
            (blockedLogs.json.entries || []).some((e) => e.plain.includes('编排阻塞')),
            `Expected 编排阻塞 log entry in ${JSON.stringify(blockedLogs.json.entries)}`
          );

          // Wait for the 2 post-ready log lines on downOkId and verify afterId incremental query + clear reset
          await new Promise((r) => setTimeout(r, 350));
          const allDownLogs = await apiJson(baseUrl, token, 'GET', `/api/services/${downOkId}/logs`);
          assert.equal(allDownLogs.status, 200);
          const entries = allDownLogs.json.entries || [];
          assert.ok(entries.length >= 3, `Expected >=3 log entries, got ${entries.length}`);
          const anchorId = entries[0].id;

          const deltaRes = await apiJson(
            baseUrl,
            token,
            'GET',
            `/api/services/${downOkId}/logs?afterId=${anchorId}`
          );
          assert.equal(deltaRes.status, 200);
          assert.equal(deltaRes.json.reset, false);
          assert.equal(deltaRes.json.entries.length, entries.length - 1);
          assert.ok(deltaRes.json.entries.every((e) => e.id > anchorId));

          await apiJson(baseUrl, token, 'POST', `/api/services/${downOkId}/logs/clear`, {});
          const resetRes = await apiJson(
            baseUrl,
            token,
            'GET',
            `/api/services/${downOkId}/logs?afterId=${anchorId}`
          );
          assert.equal(resetRes.status, 200);
          assert.equal(resetRes.json.reset, true);
        } finally {
          await apiJson(baseUrl, token, 'POST', `/api/groups/${dagGrpId}/stop`, {}).catch(() => {});
          await apiJson(baseUrl, token, 'DELETE', `/api/groups/${dagGrpId}`).catch(() => {});
        }
      },
      results
    );

    // 17. Slow-start readiness contract: NEVER falsely pass at 2.5s before TCP port & readyPattern
    await runTest(
      'Readiness contract: slow-start service does not falsely pass at 2.5s and passes once truly ready',
      async () => {
        const slowPort = await getFreePort();
        const slowScript = path.join(fixturesDir, 'slow-start-service.cjs');
        fs.writeFileSync(
          slowScript,
          `const http = require('node:http');
const port = Number(process.env.PORT);
console.log('Booting slow Spring-like app...');
setTimeout(() => {
  // Decoy dependency log that must NOT prematurely mark service ready
  console.log('Redis client ready at 127.0.0.1:6379');
}, 150);
const server = http.createServer((_req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ready: true }));
});
setTimeout(() => {
  server.listen(port, '127.0.0.1', () => {
    console.log('SLOW_SERVICE_READY on http://127.0.0.1:' + port);
  });
}, 3500);
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`,
          'utf-8'
        );

        const createSlow = await apiJson(baseUrl, token, 'POST', '/api/services', {
          name: 'harness-slow-start-svc',
          type: 'node',
          cwd: fixturesDir,
          command: `"${process.execPath}" "${slowScript}"`,
          port: slowPort,
          readyPattern: 'SLOW_SERVICE_READY',
          vars: [{ key: 'PORT', value: String(slowPort), enabled: true }],
        });
        assert.ok(createSlow.status === 200 || createSlow.status === 201);
        const slowId = createSlow.json.id;
        createdServiceIds.push(slowId);

        // Wait 2700ms (past the legacy 2.5s false-ready timer, before the 3.5s real bind)
        const earlyVerify = await mcpTool(baseUrl, token, 'verify_service', {
          service: slowId,
          action: 'start',
          waitTimeoutMs: 2700,
        });
        assert.equal(earlyVerify.isError, false, earlyVerify.text);
        assert.equal(
          earlyVerify.parsed?.verdict,
          'fail',
          `Slow service must NOT falsely pass at 2.7s: ${earlyVerify.text}`
        );
        assert.equal(earlyVerify.parsed?.status, 'starting');
        assert.equal(earlyVerify.parsed?.readiness?.status, 'timeout');
        assert.equal(await isTcpPortOpen(slowPort), false, 'Port should still be closed at 2.7s');

        // Wait until the already-starting service finishes binding and printing readyPattern
        let readyRes = null;
        for (let i = 0; i < 20; i++) {
          await new Promise((r) => setTimeout(r, 250));
          const check = await mcpTool(baseUrl, token, 'verify_service', {
            service: slowId,
            action: 'check_only',
            healthPath: '/health',
            expectedStatus: 200,
            expectBodyContains: '"ready":true',
          });
          if (check.parsed?.verdict === 'pass') {
            readyRes = check;
            break;
          }
        }
        assert.ok(readyRes, 'Slow service should transition to pass once port listens and readyPattern matches');
        assert.equal(readyRes.parsed?.status, 'running');
        assert.equal(readyRes.parsed?.readiness?.status, 'ready');
        assert.equal(readyRes.parsed?.readiness?.method, 'tcp');
        assert.ok(
          Number(readyRes.parsed?.startupDurationMs || 0) >= 3000,
          `Expected realistic startupDurationMs >= 3000, got ${readyRes.parsed?.startupDurationMs}`
        );

        await mcpTool(baseUrl, token, 'stop_service', { service: slowId });
        await new Promise((r) => setTimeout(r, 250));
        assert.equal(await isTcpPortOpen(slowPort), false);
      },
      results
    );

    // 18. Regex-only readiness contract (no port configured): must wait for readyPattern past 2.5s
    await runTest(
      'Readiness contract: regex-only worker waits for readyPattern instead of 2.5s fallback',
      async () => {
        const workerScript = path.join(fixturesDir, 'regex-only-worker.cjs');
        fs.writeFileSync(
          workerScript,
          `console.log('Worker initializing...');
setTimeout(() => {
  console.log('WORKER_BOOT_COMPLETE');
}, 3200);
const keepAlive = setInterval(() => {}, 10000);
process.on('SIGTERM', () => { clearInterval(keepAlive); process.exit(0); });
`,
          'utf-8'
        );

        const createWorker = await apiJson(baseUrl, token, 'POST', '/api/services', {
          name: 'harness-regex-worker',
          type: 'custom',
          cwd: fixturesDir,
          command: `"${process.execPath}" "${workerScript}"`,
          readyPattern: 'WORKER_BOOT_COMPLETE',
        });
        assert.ok(createWorker.status === 200 || createWorker.status === 201);
        const workerId = createWorker.json.id;
        createdServiceIds.push(workerId);

        const early = await mcpTool(baseUrl, token, 'verify_service', {
          service: workerId,
          action: 'start',
          waitTimeoutMs: 2650,
        });
        assert.equal(early.parsed?.verdict, 'fail', `Regex worker must not pass at 2.65s: ${early.text}`);
        assert.equal(early.parsed?.status, 'starting');
        assert.equal(early.parsed?.readiness?.status, 'timeout');
        assert.equal(early.parsed?.readiness?.method, 'regex');

        let ready = null;
        for (let i = 0; i < 16; i++) {
          await new Promise((r) => setTimeout(r, 250));
          const check = await mcpTool(baseUrl, token, 'verify_service', {
            service: workerId,
            action: 'check_only',
          });
          if (check.parsed?.verdict === 'pass') {
            ready = check;
            break;
          }
        }
        assert.ok(ready, 'Regex-only worker should pass once readyPattern appears');
        assert.equal(ready.parsed?.status, 'running');
        assert.equal(ready.parsed?.readiness?.status, 'ready');
        assert.equal(ready.parsed?.readiness?.method, 'regex');

        await mcpTool(baseUrl, token, 'stop_service', { service: workerId });
      },
      results
    );

    // 19. TCP readiness re-verification (flapping port) & invalid readyPattern rejection
    await runTest(
      'Readiness hardening: closed TCP port cannot falsely pass and invalid readyPattern is rejected with 400',
      async () => {
        // 19a. Invalid readyPattern must be rejected on create & update
        const badCreate = await apiJson(baseUrl, token, 'POST', '/api/services', {
          name: 'harness-invalid-regex-svc',
          type: 'custom',
          cwd: fixturesDir,
          command: `"${process.execPath}" -e "console.log('hi')"`,
          readyPattern: '[',
        });
        assert.equal(
          badCreate.status,
          400,
          `POST /api/services with broken readyPattern must return 400, got ${badCreate.status}: ${badCreate.text}`
        );

        const flapPort = await getFreePort();
        const flapScript = path.join(fixturesDir, 'flapping-tcp-service.cjs');
        fs.writeFileSync(
          flapScript,
          `const net = require('node:net');
const port = Number(process.env.PORT);
const srv = net.createServer((s) => s.end());
srv.listen(port, '127.0.0.1', () => {
  console.log('Temp port opened on ' + port);
  setTimeout(() => {
    srv.close(() => {
      console.log('Temp port closed');
      setTimeout(() => {
        console.log('FLAP_READY_LINE');
      }, 300);
    });
  }, 500);
});
const keepAlive = setInterval(() => {}, 10000);
process.on('SIGTERM', () => { clearInterval(keepAlive); process.exit(0); });
`,
          'utf-8'
        );

        const createFlap = await apiJson(baseUrl, token, 'POST', '/api/services', {
          name: 'harness-flapping-tcp-svc',
          type: 'node',
          cwd: fixturesDir,
          command: `"${process.execPath}" "${flapScript}"`,
          port: flapPort,
          readyPattern: 'FLAP_READY_LINE',
          vars: [{ key: 'PORT', value: String(flapPort), enabled: true }],
        });
        assert.ok(createFlap.status === 200 || createFlap.status === 201);
        const flapId = createFlap.json.id;
        createdServiceIds.push(flapId);

        const badUpdate = await apiJson(baseUrl, token, 'PUT', `/api/services/${flapId}`, {
          readyPattern: '(',
        });
        assert.equal(
          badUpdate.status,
          400,
          `PUT /api/services/:id with broken readyPattern must return 400, got ${badUpdate.status}`
        );

        // Port opens for 500ms, closes, then FLAP_READY_LINE is printed -> must NOT falsely pass!
        const flapVerify = await mcpTool(baseUrl, token, 'verify_service', {
          service: flapId,
          action: 'start',
          waitTimeoutMs: 2200,
        });
        assert.equal(flapVerify.isError, false, flapVerify.text);
        assert.equal(
          flapVerify.parsed?.verdict,
          'fail',
          `Service whose TCP port closed before ready log must NOT pass: ${flapVerify.text}`
        );
        assert.equal(flapVerify.parsed?.status, 'starting');
        assert.equal(flapVerify.parsed?.readiness?.status, 'timeout');
        assert.equal(await isTcpPortOpen(flapPort), false);

        await mcpTool(baseUrl, token, 'stop_service', { service: flapId });
      },
      results
    );

    // 20. MCP start_group(waitForReady=true), targetServiceId DAG chain blocking, & verify_service resolvedPreviousFailure
    await runTest(
      'Orchestration & MCP hardening: start_group(waitForReady) waits in parallel mode, targetServiceId blocks downstream on failure, and check_only does not false-report recovery',
      async () => {
        const parPort = await getFreePort();
        const parSlowScript = path.join(fixturesDir, 'parallel-slow-ready.cjs');
        fs.writeFileSync(
          parSlowScript,
          `const http = require('node:http');
const port = Number(process.env.PORT);
const emitErr = process.env.EMIT_ERR === '1';
setTimeout(() => {
  const srv = http.createServer((req, res) => { res.end('ok'); });
  srv.listen(port, '127.0.0.1', () => {
    console.log('PARALLEL_SLOW_READY :' + port);
    if (emitErr) {
      console.error('ERROR: synthetic non-fatal startup warning error');
    }
  });
}, 1400);
`,
          'utf-8'
        );

        const failUpScript = path.join(fixturesDir, 'chain-upstream-fail.cjs');
        fs.writeFileSync(
          failUpScript,
          `console.error('FATAL: chain upstream failed'); process.exit(1);\n`,
          'utf-8'
        );

        const markerFile = path.join(fixturesDir, 'downstream-should-not-run.marker');
        if (fs.existsSync(markerFile)) fs.unlinkSync(markerFile);
        const downCheckScript = path.join(fixturesDir, 'chain-downstream-marker.cjs');
        fs.writeFileSync(
          downCheckScript,
          `const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(markerFile)}, 'started');
setInterval(() => {}, 10000);
`,
          'utf-8'
        );

        const sPar = await apiJson(baseUrl, token, 'POST', '/api/services', {
          name: 'harness-par-slow',
          type: 'node',
          cwd: fixturesDir,
          command: `"${process.execPath}" "${parSlowScript}"`,
          port: parPort,
          readyPattern: 'PARALLEL_SLOW_READY',
          vars: [
            { key: 'PORT', value: String(parPort), enabled: true },
            { key: 'EMIT_ERR', value: '1', enabled: true },
          ],
        });
        const sUpFail = await apiJson(baseUrl, token, 'POST', '/api/services', {
          name: 'harness-chain-up-fail',
          type: 'node',
          cwd: fixturesDir,
          command: `"${process.execPath}" "${failUpScript}"`,
        });
        const sDownTarget = await apiJson(baseUrl, token, 'POST', '/api/services', {
          name: 'harness-chain-down-target',
          type: 'node',
          cwd: fixturesDir,
          command: `"${process.execPath}" "${downCheckScript}"`,
        });
        const sSide = await apiJson(baseUrl, token, 'POST', '/api/services', {
          name: 'harness-chain-side-unrelated',
          type: 'node',
          cwd: fixturesDir,
          command: `"${process.execPath}" "${downCheckScript}"`,
        });
        const parId = sPar.json.id;
        const upFailId = sUpFail.json.id;
        const downTargetId = sDownTarget.json.id;
        const sideId = sSide.json.id;
        createdServiceIds.push(parId, upFailId, downTargetId, sideId);

        const parGrpRes = await apiJson(baseUrl, token, 'POST', '/api/groups', {
          name: '并行慢启动等待验证组',
          launchMode: 'parallel',
          items: [{ serviceId: parId }],
        });
        const chainGrpRes = await apiJson(baseUrl, token, 'POST', '/api/groups', {
          name: '拓扑子链阻塞验证组',
          launchMode: 'parallel',
          items: [
            { serviceId: upFailId },
            { serviceId: downTargetId, dependsOn: [upFailId] },
            { serviceId: sideId },
          ],
        });
        assert.equal(parGrpRes.status, 200);
        assert.equal(chainGrpRes.status, 200);
        const parGrpId = parGrpRes.json.id;
        const chainGrpId = chainGrpRes.json.id;

        try {
          // 20a. MCP start_group(waitForReady=true) in parallel mode MUST wait for 1.4s slow service
          const grpStart = await mcpTool(baseUrl, token, 'start_group', {
            group: parGrpId,
            waitForReady: true,
            waitTimeoutMs: 15000,
          });
          assert.equal(grpStart.isError, false, grpStart.text);
          assert.equal(
            grpStart.parsed?.verdict,
            'pass',
            `start_group(waitForReady=true) in parallel mode must wait until slow service is running: ${grpStart.text}`
          );
          assert.equal(grpStart.parsed?.members?.[0]?.status, 'running');

          // 20b. verify_service(check_only) on running service with ERROR log must NOT report resolvedPreviousFailure=true
          await new Promise((r) => setTimeout(r, 150));
          const checkWithErr = await mcpTool(baseUrl, token, 'verify_service', {
            service: parId,
            action: 'check_only',
          });
          assert.equal(checkWithErr.parsed?.verdict, 'pass');
          assert.ok(
            Number(checkWithErr.parsed?.comparison?.previousErrorCount || 0) >= 1,
            `Expected previousErrorCount >= 1, got ${checkWithErr.text}`
          );
          assert.equal(
            checkWithErr.parsed?.comparison?.resolvedPreviousFailure,
            false,
            `check_only without recovery must NOT claim resolvedPreviousFailure=true: ${checkWithErr.text}`
          );

          // Fix EMIT_ERR=0 and restart -> now resolvedPreviousFailure MUST be true
          await apiJson(baseUrl, token, 'PUT', `/api/services/${parId}`, {
            vars: [
              { key: 'PORT', value: String(parPort), enabled: true },
              { key: 'EMIT_ERR', value: '0', enabled: true },
            ],
          });
          const fixedVerify = await mcpTool(baseUrl, token, 'verify_service', {
            service: parId,
            action: 'restart',
            waitTimeoutMs: 15000,
          });
          assert.equal(fixedVerify.parsed?.verdict, 'pass', fixedVerify.text);
          assert.equal(fixedVerify.parsed?.errorCount, 0);
          assert.equal(
            fixedVerify.parsed?.comparison?.resolvedPreviousFailure,
            true,
            `Clean restart after errors should report resolvedPreviousFailure=true: ${fixedVerify.text}`
          );
          await mcpTool(baseUrl, token, 'stop_service', { service: parId });

          // 20c. POST /api/groups/:id/start with invalid targetServiceId returns 400
          const badTarget = await apiJson(
            baseUrl,
            token,
            'POST',
            `/api/groups/${chainGrpId}/start`,
            { targetServiceId: 'non-existent-svc' }
          );
          assert.equal(badTarget.status, 400);

          // 20d. POST /api/groups/:id/start with targetServiceId blocks downstream when upstream fails & leaves unrelated side untouched
          const chainStart = await apiJson(
            baseUrl,
            token,
            'POST',
            `/api/groups/${chainGrpId}/start`,
            { targetServiceId: downTargetId }
          );
          assert.equal(chainStart.status, 200);

          let boot = null;
          for (let i = 0; i < 40; i++) {
            await new Promise((r) => setTimeout(r, 150));
            boot = await apiJson(baseUrl, token, 'GET', '/api/bootstrap');
            if (
              boot.json.runtimes?.[upFailId]?.status === 'error' &&
              (boot.json.runtimes?.[downTargetId]?.lastError || '').includes('上游依赖')
            ) {
              break;
            }
          }
          assert.equal(boot.json.runtimes?.[upFailId]?.status, 'error');
          assert.equal(boot.json.runtimes?.[downTargetId]?.status, 'stopped');
          assert.match(boot.json.runtimes?.[downTargetId]?.lastError || '', /上游依赖/);
          assert.equal(boot.json.runtimes?.[sideId]?.status, 'stopped');
          assert.equal(
            fs.existsSync(markerFile),
            false,
            'Neither blocked downstream nor unrelated side service should have started'
          );
        } finally {
          await apiJson(baseUrl, token, 'POST', `/api/groups/${parGrpId}/stop`, {}).catch(() => {});
          await apiJson(baseUrl, token, 'POST', `/api/groups/${chainGrpId}/stop`, {}).catch(() => {});
          await apiJson(baseUrl, token, 'DELETE', `/api/groups/${parGrpId}`).catch(() => {});
          await apiJson(baseUrl, token, 'DELETE', `/api/groups/${chainGrpId}`).catch(() => {});
        }
      },
      results
    );

    // 21. Edge-case parity: probe-triggered errors, blank targetServiceId rejection, serial timeout preservation, & readyPattern parity
    await runTest(
      'Edge-case parity: probe-triggered errors fail recovery check, blank/non-string targetServiceId returns 400, serial timeout stays fail, and readyPattern rejects non-string/lookaround',
      async () => {
        // 21a. readyPattern type & cross-engine parity on POST & PUT
        for (const badPattern of [123, true, 'ready(?=!) ', '(?i)ready', '(ready)\\1']) {
          const badRes = await apiJson(baseUrl, token, 'POST', '/api/services', {
            name: 'harness-bad-pat-parity',
            type: 'node',
            cwd: fixturesDir,
            command: `"${process.execPath}" -e "setInterval(()=>{},10000)"`,
            readyPattern: badPattern,
          });
          assert.equal(
            badRes.status,
            400,
            `POST /api/services with readyPattern=${JSON.stringify(badPattern)} must return 400, got ${badRes.status}: ${badRes.text}`
          );
        }

        // 21b. verify_service must catch error logged during HTTP health probe
        const probeErrPort = await getFreePort();
        const probeErrScript = path.join(fixturesDir, 'probe-triggered-error.cjs');
        fs.writeFileSync(
          probeErrScript,
          `const http = require('node:http');
const port = Number(process.env.PORT);
const srv = http.createServer((req, res) => {
  if (req.url === '/health') {
    console.error('ERROR: TypeError: health probe handler failure');
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
    return;
  }
  res.writeHead(404);
  res.end('not found');
});
srv.listen(port, '127.0.0.1', () => {
  console.log('PROBE_ERR_SVC_READY :' + port);
});
process.on('SIGTERM', () => srv.close(() => process.exit(0)));
`,
          'utf-8'
        );

        const sProbeErr = await apiJson(baseUrl, token, 'POST', '/api/services', {
          name: 'harness-probe-err-svc',
          type: 'node',
          cwd: fixturesDir,
          command: `"${process.execPath}" "${probeErrScript}"`,
          port: probeErrPort,
          readyPattern: 'PROBE_ERR_SVC_READY',
          vars: [{ key: 'PORT', value: String(probeErrPort), enabled: true }],
        });
        assert.ok(sProbeErr.status === 200 || sProbeErr.status === 201);
        const probeErrId = sProbeErr.json.id;
        createdServiceIds.push(probeErrId);

        // Also check PUT with non-string & lookaround readyPattern
        for (const badPattern of [123, 'ready(?=!)']) {
          const badPut = await apiJson(baseUrl, token, 'PUT', `/api/services/${probeErrId}`, {
            readyPattern: badPattern,
          });
          assert.equal(
            badPut.status,
            400,
            `PUT /api/services/:id with readyPattern=${JSON.stringify(badPattern)} must return 400, got ${badPut.status}`
          );
        }

        // First run generates an error during /health probe -> previousErrorCount becomes >= 1
        const firstProbe = await mcpTool(baseUrl, token, 'verify_service', {
          service: probeErrId,
          action: 'start',
          healthPath: '/health',
          waitTimeoutMs: 10000,
        });
        assert.equal(firstProbe.isError, false, firstProbe.text);
        assert.equal(firstProbe.parsed?.httpProbe?.ok, true, firstProbe.text);
        assert.ok(
          Number(firstProbe.parsed?.errorCount || 0) >= 1,
          `First verify_service must observe probe-triggered errorCount >= 1: ${firstProbe.text}`
        );

        // Restart & probe again: still emits error during /health -> MUST NOT claim resolvedPreviousFailure=true
        const secondProbe = await mcpTool(baseUrl, token, 'verify_service', {
          service: probeErrId,
          action: 'restart',
          healthPath: '/health',
          waitTimeoutMs: 10000,
        });
        assert.equal(secondProbe.isError, false, secondProbe.text);
        assert.equal(secondProbe.parsed?.httpProbe?.ok, true, secondProbe.text);
        assert.ok(
          Number(secondProbe.parsed?.errorCount || 0) >= 1,
          `Restart verify_service must observe probe-triggered errorCount >= 1: ${secondProbe.text}`
        );
        assert.equal(
          secondProbe.parsed?.comparison?.resolvedPreviousFailure,
          false,
          `Probe-triggered error must keep resolvedPreviousFailure=false: ${secondProbe.text}`
        );
        await mcpTool(baseUrl, token, 'stop_service', { service: probeErrId });

        // 21c. Blank / non-string targetServiceId returns 400 & does NOT start group services
        const blankMarker = path.join(fixturesDir, 'blank-target-should-not-start.marker');
        if (fs.existsSync(blankMarker)) fs.unlinkSync(blankMarker);
        const blankSvcScript = path.join(fixturesDir, 'blank-target-marker.cjs');
        fs.writeFileSync(
          blankSvcScript,
          `const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(blankMarker)}, 'started');
setInterval(() => {}, 10000);
`,
          'utf-8'
        );
        const sBlankA = await apiJson(baseUrl, token, 'POST', '/api/services', {
          name: 'harness-blank-target-a',
          type: 'node',
          cwd: fixturesDir,
          command: `"${process.execPath}" "${blankSvcScript}"`,
        });
        const sBlankB = await apiJson(baseUrl, token, 'POST', '/api/services', {
          name: 'harness-blank-target-b',
          type: 'node',
          cwd: fixturesDir,
          command: `"${process.execPath}" "${blankSvcScript}"`,
        });
        const blankAId = sBlankA.json.id;
        const blankBId = sBlankB.json.id;
        createdServiceIds.push(blankAId, blankBId);

        const blankGrpRes = await apiJson(baseUrl, token, 'POST', '/api/groups', {
          name: '空白目标校验组',
          launchMode: 'parallel',
          items: [{ serviceId: blankAId }, { serviceId: blankBId }],
        });
        assert.equal(blankGrpRes.status, 200);
        const blankGrpId = blankGrpRes.json.id;

        // 21d. Sequential start_group preserves timeout when first member recovers during second member wait
        const seqPortA = await getFreePort();
        const seqPortB = await getFreePort();
        const seqSlowScript = path.join(fixturesDir, 'seq-delayed-ready.cjs');
        fs.writeFileSync(
          seqSlowScript,
          `const http = require('node:http');
const port = Number(process.env.PORT);
const delayMs = Number(process.env.DELAY_MS || '1000');
const token = process.env.READY_TOKEN || 'SEQ_READY';
setTimeout(() => {
  const srv = http.createServer((req, res) => res.end('ok'));
  srv.listen(port, '127.0.0.1', () => {
    console.log(token + ' :' + port);
  });
}, delayMs);
const keep = setInterval(() => {}, 10000);
process.on('SIGTERM', () => { clearInterval(keep); process.exit(0); });
`,
          'utf-8'
        );

        const sSeqA = await apiJson(baseUrl, token, 'POST', '/api/services', {
          name: 'harness-seq-slow-a',
          type: 'node',
          cwd: fixturesDir,
          command: `"${process.execPath}" "${seqSlowScript}"`,
          port: seqPortA,
          readyPattern: 'SEQ_A_READY',
          vars: [
            { key: 'PORT', value: String(seqPortA), enabled: true },
            { key: 'DELAY_MS', value: '4700', enabled: true },
            { key: 'READY_TOKEN', value: 'SEQ_A_READY', enabled: true },
          ],
        });
        const sSeqB = await apiJson(baseUrl, token, 'POST', '/api/services', {
          name: 'harness-seq-fast-b',
          type: 'node',
          cwd: fixturesDir,
          command: `"${process.execPath}" "${seqSlowScript}"`,
          port: seqPortB,
          readyPattern: 'SEQ_B_READY',
          vars: [
            { key: 'PORT', value: String(seqPortB), enabled: true },
            { key: 'DELAY_MS', value: '1800', enabled: true },
            { key: 'READY_TOKEN', value: 'SEQ_B_READY', enabled: true },
          ],
        });
        const seqAId = sSeqA.json.id;
        const seqBId = sSeqB.json.id;
        createdServiceIds.push(seqAId, seqBId);

        const seqGrpRes = await apiJson(baseUrl, token, 'POST', '/api/groups', {
          name: '串行超时保留验证组',
          launchMode: 'sequential',
          items: [{ serviceId: seqAId }, { serviceId: seqBId }],
        });
        assert.equal(seqGrpRes.status, 200);
        const seqGrpId = seqGrpRes.json.id;

        try {
          for (const badBody of [
            { targetServiceId: '   ' },
            { targetServiceId: '' },
            { targetServiceId: null },
            { targetServiceId: 123 },
          ]) {
            const resp = await apiJson(
              baseUrl,
              token,
              'POST',
              `/api/groups/${blankGrpId}/start`,
              badBody
            );
            assert.equal(
              resp.status,
              400,
              `POST /api/groups/:id/start with ${JSON.stringify(badBody)} must return 400, got ${resp.status}`
            );
          }
          await new Promise((r) => setTimeout(r, 300));
          assert.equal(
            fs.existsSync(blankMarker),
            false,
            'Rejected blank/invalid targetServiceId must never launch any service in the group'
          );

          // Sequential group start with 4000ms per-member budget:
          // seqA needs 4700ms (+ spawn overhead -> times out at 4000ms and recovers around ~5400ms),
          // seqB needs 1800ms (+ spawn overhead -> finishes around ~6500ms well within its 4000ms budget, after seqA is already running)
          const seqStart = await mcpTool(baseUrl, token, 'start_group', {
            group: seqGrpId,
            waitForReady: true,
            waitTimeoutMs: 4000,
          });
          assert.equal(seqStart.isError, false, seqStart.text);
          assert.equal(
            seqStart.parsed?.verdict,
            'fail',
            `Sequential start_group must remain fail when first member timed out even if it became ready later: ${seqStart.text}`
          );
          const memA = seqStart.parsed?.members?.find((m) => m.serviceId === seqAId);
          const memB = seqStart.parsed?.members?.find((m) => m.serviceId === seqBId);
          assert.equal(memA?.waitOutcome, 'timeout', `Member A waitOutcome must be timeout: ${seqStart.text}`);
          assert.equal(memA?.timedOut, true, `Member A timedOut must be true: ${seqStart.text}`);
          assert.equal(memB?.waitOutcome, 'ready', `Member B waitOutcome must be ready: ${seqStart.text}`);
        } finally {
          await apiJson(baseUrl, token, 'POST', `/api/groups/${blankGrpId}/stop`, {}).catch(() => {});
          await apiJson(baseUrl, token, 'POST', `/api/groups/${seqGrpId}/stop`, {}).catch(() => {});
          await apiJson(baseUrl, token, 'DELETE', `/api/groups/${blankGrpId}`).catch(() => {});
          await apiJson(baseUrl, token, 'DELETE', `/api/groups/${seqGrpId}`).catch(() => {});
        }
      },
      results
    );

    // Bad write arguments must never be tried against a user's live groups.
    if (!externalMode) {
      await runTest('MCP rejects ambiguous targets and invalid actions, preserves presets, startup and probe port', async () => {
        const port = await getFreePort();
        const script = path.join(fixturesDir, 'guarded-start.cjs');
        const gate = path.join(fixturesDir, 'allow-guarded-start');
        const starts = path.join(fixturesDir, 'guarded-starts');
        fs.writeFileSync(script, `
const fs = require('node:fs');
const http = require('node:http');
fs.appendFileSync(${JSON.stringify(starts)}, 'x');
const metrics = http.createServer((req, res) => res.end('metrics'));
metrics.listen(0, '127.0.0.1', () => {
  console.log('Metrics: http://127.0.0.1:' + metrics.address().port + '/metrics');
  const interval = setInterval(() => {
    if (!fs.existsSync(${JSON.stringify(gate)})) return;
    clearInterval(interval);
    http.createServer((req, res) => {
      res.writeHead(503);
      res.end('unhealthy-main');
    }).listen(${port}, '127.0.0.1', () => {
      console.log('GUARDED_READY');
      process.stdout.write('x'.repeat(2 * 1024 * 1024));
    });
  }, 25);
});
`);
        const created = await apiJson(baseUrl, token, 'POST', '/api/services', {
          name: 'harness-guarded', type: 'node', cwd: fixturesDir, port,
          command: `"${process.execPath}" "${script}"`, readyPattern: 'GUARDED_READY',
          presets: [{ id: 'dev', name: 'dev', envFiles: [] }, { id: 'test', name: 'test', envFiles: [] }],
          activePresetId: 'dev',
        });
        const service = created.json.id;
        assert.ok(service);
        createdServiceIds.push(service);
        const call = (args) => mcpTool(baseUrl, token, 'verify_service', { service, ...args });
        for (const action of ['check-only', '', null, false, 1]) {
          assert.equal((await call({ action })).isError, true);
        }
        assert.equal(fs.existsSync(starts), false);
        const start = await mcpTool(baseUrl, token, 'start_service', { service, waitForReady: false });
        assert.equal(start.isError, false, start.text);
        assert.equal(start.parsed.runtime.status, 'starting');
        const checking = await call({ action: 'check_only', preset: 'test' });
        assert.equal(checking.parsed.status, 'starting');
        const boot = await apiJson(baseUrl, token, 'GET', '/api/bootstrap');
        assert.equal(boot.json.config.services.find((s) => s.id === service).activePresetId, 'dev');
        const release = setTimeout(() => fs.writeFileSync(gate, 'ok'), 300);
        try {
          const verified = await call({ action: 'ensure_running', healthPath: '/health', waitTimeoutMs: 10000 });
          assert.equal(verified.isError, false, verified.text);
          assert.equal(verified.parsed.status, 'running', verified.text);
          assert.equal(verified.parsed.pid, start.parsed.runtime.pid);
          assert.equal(fs.readFileSync(starts, 'utf8'), 'x');
          assert.equal(verified.parsed.httpProbe.url, `http://127.0.0.1:${port}/health`);
          assert.equal(verified.parsed.httpProbe.status, 503);
          assert.equal(verified.parsed.verdict, 'fail');
          const logs = await mcpTool(baseUrl, token, 'get_logs', { service, keyword: 'truncated' });
          // The MCP preview clips the suffix, but the keyword filter sees the full stored entry.
          assert.match(logs.text, /x{100}/);
        } finally {
          clearTimeout(release);
          await mcpTool(baseUrl, token, 'stop_service', { service });
        }
      }, results);

      await runTest('Group stop cancels queued starts and empty or ambiguous MCP group names do nothing', async () => {
        const groups = [];
        const members = [];
        for (const name of ['first', 'second']) {
          const script = path.join(fixturesDir, `cancel-${name}.cjs`);
          fs.writeFileSync(script, `require('node:fs').writeFileSync('cancel-${name}.marker', 'x');
console.log('CANCEL_READY');
setInterval(() => {}, 10000);`);
          const created = await apiJson(baseUrl, token, 'POST', '/api/services', {
            name: 'harness-cancel-' + name, type: 'node', cwd: fixturesDir, readyPattern: 'CANCEL_READY',
            command: `"${process.execPath}" "${script}"`,
          });
          assert.ok(created.json.id);
          members.push(created.json.id);
          createdServiceIds.push(created.json.id);
        }
        try {
          for (const suffix of ['a', 'b']) {
            const group = await apiJson(baseUrl, token, 'POST', '/api/groups', {
              name: 'guarded-group-' + suffix, launchMode: 'sequential',
              items: [{ serviceId: members[0], delayMs: 3000 }, { serviceId: members[1] }],
            });
            assert.ok(group.json.id);
            groups.push(group.json.id);
          }
          for (const name of ['start_group', 'stop_group']) {
            for (const group of [undefined, '   ', 'guarded-group-', null, 42]) {
              assert.equal((await mcpTool(baseUrl, token, name, { group })).isError, true);
            }
          }
          const pending = mcpTool(baseUrl, token, 'start_group', { group: groups[0], waitForReady: true });
          let ready = false;
          for (let i = 0; i < 100; i++) {
            const boot = await apiJson(baseUrl, token, 'GET', '/api/bootstrap');
            if (boot.json.runtimes?.[members[0]]?.status === 'running') {
              ready = true;
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          const stopped = await apiJson(baseUrl, token, 'POST', `/api/groups/${groups[0]}/stop`, {});
          const result = await pending;
          assert.ok(ready);
          assert.equal(stopped.status, 200);
          assert.equal(result.parsed.verdict, 'fail');
          assert.equal(result.parsed.members[1].waitOutcome, 'blocked');
          assert.equal(fs.existsSync(path.join(fixturesDir, 'cancel-second.marker')), false);
        } finally {
          for (const id of groups) {
            await apiJson(baseUrl, token, 'POST', `/api/groups/${id}/stop`, {});
            await apiJson(baseUrl, token, 'DELETE', `/api/groups/${id}`);
          }
        }
      }, results);

      await runTest(
        'Workspace global search API supports text, smart API endpoints, and deep fuzzy file lookup',
        async () => {
          const searchRepoDir = path.join(tmpRoot, 'search-repo');
          fs.mkdirSync(path.join(searchRepoDir, 'src/main/java/com/acme/order/web'), {
            recursive: true,
          });
          fs.mkdirSync(path.join(searchRepoDir, 'frontend/a/b/c/d/e/f/g'), { recursive: true });
          fs.mkdirSync(path.join(searchRepoDir, 'node_modules/hidden-pkg'), { recursive: true });

          fs.writeFileSync(
            path.join(searchRepoDir, 'src/main/java/com/acme/order/web/OrderController.java'),
            [
              '@RestController',
              '@RequestMapping("/api/v1/orders")',
              'public class OrderController {',
              '  @PostMapping("/create")',
              '  public String createOrder() {',
              '    return "ORDER_CONFIRM_TOKEN_991";',
              '  }',
              '  @GetMapping("/{orderId}/detail")',
              '  public String getDetail() {',
              '    return "detail";',
              '  }',
              '}',
              '',
            ].join('\n'),
            'utf-8'
          );
          fs.writeFileSync(
            path.join(searchRepoDir, 'frontend/a/b/c/d/e/f/g/OrderApiClient.ts'),
            [
              'import axios from "axios";',
              'export function fetchOrderDetail(id: string) {',
              '  return axios.get(`/api/v1/orders/${id}/detail`);',
              '}',
              '',
            ].join('\n'),
            'utf-8'
          );
          fs.writeFileSync(
            path.join(searchRepoDir, 'node_modules/hidden-pkg/index.js'),
            'const secret = "ORDER_CONFIRM_TOKEN_991";\n',
            'utf-8'
          );

          const created = await apiJson(baseUrl, token, 'POST', '/api/services', {
            name: 'harness-search-svc',
            type: 'spring',
            cwd: searchRepoDir,
            command: 'echo noop',
          });
          assert.equal(created.status, 200);
          const svcId = created.json.id;
          createdServiceIds.push(svcId);

          // 1. Full-text search skips node_modules by default & honors fileMask
          const textRes = await apiJson(baseUrl, token, 'POST', '/api/workspace/search', {
            mode: 'text',
            query: 'ORDER_CONFIRM_TOKEN_991',
            serviceIds: [svcId],
            caseSensitive: true,
            wholeWord: true,
            fileMask: '*.java',
          });
          assert.equal(textRes.status, 200);
          assert.equal(textRes.json.matches.length, 1);
          assert.equal(textRes.json.matches[0].line, 6);
          assert.equal(textRes.json.matches[0].fileName, 'OrderController.java');

          // 2. Invalid regex returns 400
          const badRegex = await apiJson(baseUrl, token, 'POST', '/api/workspace/search', {
            mode: 'text',
            query: '[unclosed',
            regex: true,
            serviceIds: [svcId],
          });
          assert.equal(badRegex.status, 400);

          // 3. Smart Endpoint search resolves split @RequestMapping + @PostMapping
          const epPost = await apiJson(baseUrl, token, 'POST', '/api/workspace/search', {
            mode: 'endpoints',
            query: 'POST /api/v1/orders/create',
            serviceIds: [svcId],
          });
          assert.equal(epPost.status, 200);
          assert.ok(epPost.json.matches.length >= 1);
          assert.equal(epPost.json.matches[0].httpMethod, 'POST');
          assert.equal(epPost.json.matches[0].endpointPath, '/api/v1/orders/create');
          assert.equal(epPost.json.matches[0].line, 4);

          // 4. Smart Endpoint search matches full URL with concrete ID against {orderId} AND frontend template literal
          const epParam = await apiJson(baseUrl, token, 'POST', '/api/workspace/search', {
            mode: 'endpoints',
            query: 'http://localhost:8080/api/v1/orders/88231/detail?expand=true',
            httpMethod: 'GET',
            serviceIds: [svcId],
          });
          assert.equal(epParam.status, 200);
          assert.ok(epParam.json.matches.length >= 2);
          assert.equal(epParam.json.matches[0].endpointKind, 'definition');
          assert.equal(epParam.json.matches[0].endpointPath, '/api/v1/orders/{orderId}/detail');
          assert.ok(
            epParam.json.matches.some(
              (m) => m.endpointKind === 'client' && m.fileName === 'OrderApiClient.ts'
            )
          );

          // 5. Deep fuzzy file lookup finds files deeper than 6 levels via camelCase query
          const fileRes = await apiJson(baseUrl, token, 'POST', '/api/workspace/search', {
            mode: 'files',
            query: 'OAC',
            serviceIds: [svcId],
          });
          assert.equal(fileRes.status, 200);
          assert.ok(
            fileRes.json.matches.some(
              (m) =>
                m.fileName === 'OrderApiClient.ts' &&
                m.path === 'frontend/a/b/c/d/e/f/g/OrderApiClient.ts'
            )
          );

          // 6. Lazy directory listing reaches arbitrary depth without 2000-entry truncation & blocks traversal
          const lazyDeep = await apiJson(
            baseUrl,
            token,
            'GET',
            `/api/services/${encodeURIComponent(svcId)}/files/tree?lazy=true&dir=${encodeURIComponent(
              'frontend/a/b/c/d/e/f/g'
            )}`
          );
          assert.equal(lazyDeep.status, 200);
          assert.equal(lazyDeep.json.lazy, true);
          assert.equal(lazyDeep.json.truncated, false);
          assert.equal(lazyDeep.json.entries.length, 1);
          assert.equal(lazyDeep.json.entries[0].name, 'OrderApiClient.ts');

          const lazyEscape = await apiJson(
            baseUrl,
            token,
            'GET',
            `/api/services/${encodeURIComponent(svcId)}/files/tree?lazy=true&dir=../../`
          );
          assert.equal(lazyEscape.status, 400);

          // Exercise the folder endpoint without opening a desktop window on the test host.
          const folderApi = `/api/services/${encodeURIComponent(svcId)}/files/open-folder`;
          for (const [file, status] of [['../outside', 400], ['frontend', 400], ['missing.bin', 404]]) {
            const open = await apiJson(baseUrl, token, 'POST', folderApi + '?path=' + encodeURIComponent(file), {});
            assert.equal(open.status, status, file);
          }

          // 7. Git blame gracefully reports non-git repo, then resolves real author & uncommitted lines once initialized
          const nonGitBlame = await apiJson(
            baseUrl,
            token,
            'GET',
            `/api/services/${encodeURIComponent(svcId)}/files/blame?path=${encodeURIComponent(
              'src/main/java/com/acme/order/web/OrderController.java'
            )}&line=4`
          );
          assert.equal(nonGitBlame.status, 200);
          assert.equal(nonGitBlame.json.isGitRepo, false);
          assert.equal(nonGitBlame.json.available, false);

          let hasGit = true;
          try {
            execFileSync('git', ['--version'], { stdio: 'ignore', windowsHide: true });
          } catch {
            hasGit = false;
          }
          if (hasGit) {
            execFileSync('git', ['init'], { cwd: searchRepoDir, stdio: 'ignore', windowsHide: true });
            execFileSync('git', ['config', 'user.name', 'Alice Tester'], {
              cwd: searchRepoDir,
              stdio: 'ignore',
              windowsHide: true,
            });
            execFileSync('git', ['config', 'user.email', 'alice@example.com'], {
              cwd: searchRepoDir,
              stdio: 'ignore',
              windowsHide: true,
            });
            execFileSync('git', ['add', '.'], { cwd: searchRepoDir, stdio: 'ignore', windowsHide: true });
            execFileSync('git', ['commit', '-m', 'feat: add order controller'], {
              cwd: searchRepoDir,
              stdio: 'ignore',
              windowsHide: true,
            });

            const committedBlame = await apiJson(
              baseUrl,
              token,
              'GET',
              `/api/services/${encodeURIComponent(svcId)}/files/blame?path=${encodeURIComponent(
                'src/main/java/com/acme/order/web/OrderController.java'
              )}&line=4`
            );
            assert.equal(committedBlame.status, 200);
            assert.equal(committedBlame.json.isGitRepo, true);
            assert.equal(committedBlame.json.available, true);
            assert.equal(committedBlame.json.uncommitted, false);
            assert.equal(committedBlame.json.author, 'Alice Tester');
            assert.equal(committedBlame.json.authorMail, 'alice@example.com');
            assert.equal(committedBlame.json.summary, 'feat: add order controller');
            assert.ok(committedBlame.json.commit && committedBlame.json.commit.length >= 7);

            // Append an uncommitted line and verify uncommitted detection
            fs.appendFileSync(
              path.join(searchRepoDir, 'src/main/java/com/acme/order/web/OrderController.java'),
              '// local uncommitted note\n',
              'utf-8'
            );
            const dirtyBlame = await apiJson(
              baseUrl,
              token,
              'GET',
              `/api/services/${encodeURIComponent(svcId)}/files/blame?path=${encodeURIComponent(
                'src/main/java/com/acme/order/web/OrderController.java'
              )}&line=13`
            );
            assert.equal(dirtyBlame.status, 200);
            assert.equal(dirtyBlame.json.isGitRepo, true);
            assert.equal(dirtyBlame.json.available, true);
            assert.equal(dirtyBlame.json.uncommitted, true);

            // 8. Nested Git repository inside a non-git service root must still resolve git blame
            const outerDir = path.join(tmpRoot, 'outer-non-git-workspace');
            const nestedGitDir = path.join(outerDir, 'nested-repo');
            fs.mkdirSync(path.join(nestedGitDir, 'src'), { recursive: true });
            fs.writeFileSync(
              path.join(nestedGitDir, 'src', 'Nested.java'),
              'class Nested {\n  int ok() { return 1; }\n}\n',
              'utf-8'
            );
            execFileSync('git', ['init'], { cwd: nestedGitDir, stdio: 'ignore', windowsHide: true });
            execFileSync('git', ['config', 'user.name', 'Bob Nested'], {
              cwd: nestedGitDir,
              stdio: 'ignore',
              windowsHide: true,
            });
            execFileSync('git', ['config', 'user.email', 'bob@example.com'], {
              cwd: nestedGitDir,
              stdio: 'ignore',
              windowsHide: true,
            });
            execFileSync('git', ['add', '.'], { cwd: nestedGitDir, stdio: 'ignore', windowsHide: true });
            execFileSync('git', ['commit', '-m', 'chore: init nested repo'], {
              cwd: nestedGitDir,
              stdio: 'ignore',
              windowsHide: true,
            });

            const outerSvcRes = await apiJson(baseUrl, token, 'POST', '/api/services', {
              name: 'harness-outer-workspace-svc',
              type: 'custom',
              cwd: outerDir,
              command: 'node -v',
            });
            assert.ok(outerSvcRes.status === 200 || outerSvcRes.status === 201);
            createdServiceIds.push(outerSvcRes.json.id);

            const nestedBlame = await apiJson(
              baseUrl,
              token,
              'GET',
              `/api/services/${encodeURIComponent(outerSvcRes.json.id)}/files/blame?path=${encodeURIComponent(
                'nested-repo/src/Nested.java'
              )}&line=2`
            );
            assert.equal(nestedBlame.status, 200);
            assert.equal(nestedBlame.json.isGitRepo, true);
            assert.equal(nestedBlame.json.available, true);
            assert.equal(nestedBlame.json.author, 'Bob Nested');
            assert.equal(nestedBlame.json.summary, 'chore: init nested repo');
          }
        },
        results
      );

      await runTest(
        'MCP Hub shortens long upstream tool names to <= 44 chars (keeping semantic IDs) and forwards tools/call transparently',
        async () => {
          const longOrigTool = 'OneTeamPortal-API0037_query_organization_member_permission_list';
          const upstreamCalls = [];
          const mockMcp = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', (c) => chunks.push(c));
            req.on('end', () => {
              const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              res.writeHead(200, { 'Content-Type': 'application/json' });
              if (body.method === 'initialize') {
                res.end(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    id: body.id,
                    result: {
                      protocolVersion: '2024-11-05',
                      capabilities: { tools: {} },
                      serverInfo: { name: 'mock-long-upstream', version: '1.0.0' },
                    },
                  })
                );
                return;
              }
              if (body.method === 'tools/list') {
                res.end(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    id: body.id,
                    result: {
                      tools: [
                        {
                          name: longOrigTool,
                          description: 'Query member permission list',
                          inputSchema: {
                            type: 'object',
                            properties: {
                              uid: { anyOf: [{ type: 'string' }, { type: 'null' }] },
                            },
                          },
                        },
                        {
                          name: 'bad_ref',
                          inputSchema: {
                            type: 'object',
                            properties: { q: { $ref: '#/$defs/100%' } },
                          },
                        },
                        {
                          name: 'OneTeamPortal-API0099_broken_schema',
                          description: 'Broken schema tool that must be isolated',
                          inputSchema: {
                            type: 'object',
                            properties: {
                              pageSize: { type: 'int' },
                            },
                          },
                        },
                      ],
                    },
                  })
                );
                return;
              }
              if (body.method === 'tools/call') {
                upstreamCalls.push(body.params?.name);
                res.end(
                  JSON.stringify({
                    jsonrpc: '2.0',
                    id: body.id,
                    result: {
                      content: [{ type: 'text', text: `ok:${body.params?.name}:${body.params?.arguments?.uid || ''}` }],
                    },
                  })
                );
                return;
              }
              res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }));
            });
          });

          await new Promise((resolve) => mockMcp.listen(0, '127.0.0.1', resolve));
          const mockPort = mockMcp.address().port;
          const origHub = (await apiJson(baseUrl, token, 'GET', '/api/mcp-hub')).json.hub;
          const testSrvId = 'harness-long-mcp-srv';
          try {
            const updatedHub = {
              ...origHub,
              servers: [
                ...(origHub.servers || []).filter((s) => s.id !== testSrvId),
                {
                  id: testSrvId,
                  name: 'enterprise_oneteam_portal_gateway',
                  transport: 'http',
                  enabled: true,
                  url: `http://127.0.0.1:${mockPort}/mcp`,
                },
              ],
            };
            const putRes = await apiJson(baseUrl, token, 'PUT', '/api/mcp-hub', updatedHub);
            assert.equal(putRes.status, 200);

            // A cached legacy name must go through tools/list even before the first refresh.
            const cachedName = 'enterprise_oneteam_portal_gateway__bad_ref';
            const coldCall = await mcpTool(baseUrl, token, cachedName);
            assert.equal(coldCall.isError, true);
            assert.match(coldCall.text, /隔离/);
            assert.deepEqual(upstreamCalls, []);

            const testRes = await apiJson(
              baseUrl,
              token,
              'POST',
              `/api/mcp-hub/servers/${encodeURIComponent(testSrvId)}/test`,
              {}
            );
            assert.equal(testRes.status, 200);
            assert.equal(testRes.json.ok, true);
            const toolStatus = testRes.json.status?.tools?.find((t) => t.name === longOrigTool);
            assert.ok(toolStatus, 'Expected tool metadata in hub status');
            assert.equal(toolStatus.name, longOrigTool);
            assert.equal(toolStatus.nameShortened, true);
            assert.equal(toolStatus.schemaValid, true);
            assert.equal(toolStatus.inputSchema?.properties?.uid?.type, 'string');
            assert.ok(toolStatus.exposedName.length <= 44, `exposedName too long: ${toolStatus.exposedName}`);
            assert.ok(
              toolStatus.exposedName.includes('OneTeamPortal-API0037'),
              `Expected OneTeamPortal-API0037 in ${toolStatus.exposedName}`
            );

            // Broken schema tool must be marked isolated without blocking healthy tool
            const brokenStatus = testRes.json.status?.tools?.find(
              (t) => t.name === 'OneTeamPortal-API0099_broken_schema'
            );
            assert.ok(brokenStatus, 'Expected broken tool in upstream status for diagnostics');
            assert.equal(brokenStatus.schemaValid, false);
            assert.equal(testRes.json.status?.isolatedToolCount, 2);
            assert.equal(testRes.json.status.tools.find(t => t.name === 'bad_ref')?.schemaValid, false);
            const warmCall = await mcpTool(baseUrl, token, brokenStatus.exposedName);
            assert.equal(warmCall.isError, true);
            assert.match(warmCall.text, /隔离/);
            assert.deepEqual(upstreamCalls, []);

            // Verify MCP tools/list exposes ONLY the healthy shortened tool (broken tool is isolated)
            const listRpc = await mcpCall(baseUrl, token, 'tools/list', {});
            const listedTools = listRpc.json?.result?.tools || [];
            const listed = listedTools.find((t) => t.name === toolStatus.exposedName);
            assert.ok(listed, 'Shortened tool must be present in /mcp tools/list');
            assert.ok(listed.name.length <= 44);
            assert.ok(listed.description.includes(longOrigTool));
            assert.equal(
              listedTools.some((t) => t.name === brokenStatus.exposedName),
              false,
              'Isolated broken-schema tool must NOT be exposed in /mcp tools/list'
            );

            // Verify MCP tools/call with shortened name transparently calls upstream with longOrigTool
            const callRes = await mcpTool(baseUrl, token, toolStatus.exposedName, { uid: 'u42' });
            assert.equal(callRes.isError, false);
            assert.equal(callRes.text, `ok:${longOrigTool}:u42`);
            assert.deepEqual(upstreamCalls, [longOrigTool]);

            // Verify staged gateway self-check (/api/mcp-hub/gateway/ping)
            const pingRes = await apiJson(baseUrl, token, 'POST', '/api/mcp-hub/gateway/ping', {});
            assert.equal(pingRes.status, 200);
            assert.equal(pingRes.json.ok, true, JSON.stringify(pingRes.json));
            assert.ok(Array.isArray(pingRes.json.steps) && pingRes.json.steps.length >= 7);
            for (const stepId of [
              'connectivity_auth',
              'initialized_notify',
              'tools_list',
              'tool_names',
              'tool_schemas',
              'builtin_tool_call',
            ]) {
              const st = pingRes.json.steps.find((s) => s.id === stepId);
              assert.equal(st?.status, 'pass', `Expected probe step ${stepId} to pass: ${JSON.stringify(st)}`);
            }
            const isoStep = pingRes.json.steps.find((s) => s.id === 'upstream_isolation');
            assert.equal(isoStep?.status, 'warn');
            assert.ok(
              Array.isArray(pingRes.json.isolatedTools) &&
                pingRes.json.isolatedTools.some(
                  (d) =>
                    d.toolName === 'OneTeamPortal-API0099_broken_schema' &&
                    d.issuePath === 'inputSchema.properties.pageSize'
                ),
              `Expected broken tool diagnostic in isolatedTools: ${JSON.stringify(pingRes.json.isolatedTools)}`
            );
          } finally {
            await apiJson(baseUrl, token, 'PUT', '/api/mcp-hub', origHub).catch(() => {});
            await new Promise((resolve) => mockMcp.close(resolve));
          }
        },
        results
      );

      if (process.platform === 'win32') {
        await runTest(
          'WSL local Windows directory auto-mapping & direct host file/search/env access',
          async () => {
            const wslLocalDir = path.join(tmpRoot, 'wsl-local-project');
            fs.mkdirSync(path.join(wslLocalDir, 'src'), { recursive: true });
            fs.writeFileSync(
              path.join(wslLocalDir, 'package.json'),
              JSON.stringify({ name: 'wsl-local-demo', scripts: { dev: 'vite --port 5188' } })
            );
            fs.writeFileSync(path.join(wslLocalDir, '.env'), 'PORT=5188\nWSL_LOCAL_FLAG=ok\n');
            fs.writeFileSync(
              path.join(wslLocalDir, 'src', 'index.ts'),
              'export const wslLocalMarker = "WSL_LOCAL_HOST_DIRECT_READ";\n'
            );

            const driveMatch = /^([A-Za-z]):[\\/](.*)$/.exec(wslLocalDir);
            assert.ok(driveMatch, `Expected local drive path, got ${wslLocalDir}`);
            const expectedWslCwd = `/mnt/${driveMatch[1].toLowerCase()}/${driveMatch[2].replaceAll('\\', '/')}`;

            // 1. Inspect launch options with Windows drive path while wslDistro is set
            const inspectWin = await apiJson(baseUrl, token, 'POST', '/api/system/inspect-launch-options', {
              path: wslLocalDir,
              wslDistro: 'Ubuntu',
            });
            assert.equal(inspectWin.status, 200, JSON.stringify(inspectWin.json));
            assert.ok(
              inspectWin.json.options.some((o) => o.command === 'npm run dev'),
              JSON.stringify(inspectWin.json)
            );
            assert.ok(inspectWin.json.envFiles.includes('.env'));
            assert.equal(inspectWin.json.port, 5188);

            // 2. Create WSL service using raw Windows drive path -> stored as /mnt/<drive>/...
            const createRes = await apiJson(baseUrl, token, 'POST', '/api/services', {
              name: 'wsl-local-demo',
              type: 'node',
              cwd: wslLocalDir,
              wslDistro: 'Ubuntu',
              command: 'npm run dev',
              presets: [
                {
                  id: 'preset-wsl-local',
                  name: 'default',
                  envFiles: ['.env'],
                  vars: [],
                },
              ],
              activePresetId: 'preset-wsl-local',
            });
            assert.equal(createRes.status, 200, JSON.stringify(createRes.json));
            assert.equal(createRes.json.cwd, expectedWslCwd);
            const svcId = createRes.json.id;
            createdServiceIds.push(svcId);

            // 3. Env preview resolves .env directly on Windows host
            const envRes = await apiJson(baseUrl, token, 'POST', `/api/services/${svcId}/preview-env`, {});
            assert.equal(envRes.status, 200, JSON.stringify(envRes.json));
            assert.ok(
              envRes.json.envEntries.some((e) => e.key === 'WSL_LOCAL_FLAG' && e.value === 'ok'),
              JSON.stringify(envRes.json)
            );

            // 4. Workspace file tree, read, and write work directly on Windows host
            const treeRes = await apiJson(baseUrl, token, 'GET', `/api/services/${svcId}/files/tree`);
            assert.equal(treeRes.status, 200, JSON.stringify(treeRes.json));
            assert.ok(treeRes.json.entries.some((e) => e.name === 'package.json'));

            const readRes = await apiJson(
              baseUrl,
              token,
              'GET',
              `/api/services/${svcId}/files/content?path=${encodeURIComponent('src/index.ts')}`
            );
            assert.equal(readRes.status, 200, JSON.stringify(readRes.json));
            assert.ok(readRes.json.content.includes('WSL_LOCAL_HOST_DIRECT_READ'));

            const saveRes = await apiJson(baseUrl, token, 'PUT', `/api/services/${svcId}/files/content`, {
              path: 'src/index.ts',
              content: 'export const wslLocalMarker = "WSL_LOCAL_HOST_DIRECT_WRITE";\n',
            });
            assert.equal(saveRes.status, 200, JSON.stringify(saveRes.json));
            assert.ok(
              fs.readFileSync(path.join(wslLocalDir, 'src', 'index.ts'), 'utf-8').includes(
                'WSL_LOCAL_HOST_DIRECT_WRITE'
              )
            );

            // 5. Workspace code search hits the local directory directly
            const searchRes = await apiJson(baseUrl, token, 'POST', '/api/workspace/search', {
              mode: 'text',
              query: 'WSL_LOCAL_HOST_DIRECT_WRITE',
              serviceIds: [svcId],
            });
            assert.equal(searchRes.status, 200, JSON.stringify(searchRes.json));
            assert.ok(
              searchRes.json.matches.some((m) => m.serviceId === svcId && m.path === 'src/index.ts'),
              JSON.stringify(searchRes.json)
            );
          },
          results
        );
      }
    }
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
      if (externalMode && originalAiCliConfig) {
        try {
          await apiJson(baseUrl, token, 'PUT', '/api/ai-cli/config', originalAiCliConfig);
        } catch {
          // ignore
        }
      }
      if (externalMode) {
        try {
          await apiJson(baseUrl, token, 'PUT', '/api/settings/npm-registry', {
            npmRegistry: originalNpmRegistry,
          });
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
