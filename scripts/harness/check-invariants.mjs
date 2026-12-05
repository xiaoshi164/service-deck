#!/usr/bin/env node
/**
 * ServiceDeck Engineering Harness — Static Invariants & Dual-Backend Drift Guard
 *
 * Checks:
 *  1. Semver parity across package.json, src-tauri/Cargo.toml, src-tauri/tauri.conf.json
 *     + no hardcoded stale version in server/mcp.ts
 *  2. MCP tool inventory & WRITE_TOOLS parity across server/mcp.ts, src-tauri/src/mcp.rs,
 *     and src/components/McpModal.tsx
 *  3. Diagnosis category parity between shared/errorDiagnosis.ts and src-tauri/src/diagnosis.rs
 *  4. HTTP API route parity between server/index.ts and src-tauri/src/server.rs
 *  5. File size hotspot audit (advisory warning > 1000 LOC, hard fail > 2200 LOC)
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..', '..');

const failures = [];
const warnings = [];
const passed = [];

function readText(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf-8');
}

function ok(msg) {
  passed.push(msg);
}

function fail(msg) {
  failures.push(msg);
}

function warn(msg) {
  warnings.push(msg);
}

function setDiff(a, b) {
  return [...a].filter((x) => !b.has(x)).sort();
}

// ---------------------------------------------------------------------------
// 1. Version parity
// ---------------------------------------------------------------------------
function checkVersionParity() {
  const pkg = JSON.parse(readText('package.json'));
  const tauriConf = JSON.parse(readText('src-tauri/tauri.conf.json'));
  const cargoToml = readText('src-tauri/Cargo.toml');
  const cargoMatch = cargoToml.match(/^version\s*=\s*"([^"]+)"/m);
  const cargoVersion = cargoMatch ? cargoMatch[1] : null;

  if (pkg.version && pkg.version === tauriConf.version && pkg.version === cargoVersion) {
    ok(`Version parity OK (${pkg.version} across package.json, Cargo.toml, tauri.conf.json)`);
  } else {
    fail(
      `Version mismatch: package.json=${pkg.version}, Cargo.toml=${cargoVersion}, tauri.conf.json=${tauriConf.version}`
    );
  }

  const nodeMcp = readText('server/mcp.ts');
  if (/serverInfo:\s*\{\s*name:\s*'servicedeck',\s*version:\s*'\d+\.\d+\.\d+'/.test(nodeMcp)) {
    fail("server/mcp.ts hardcodes a static serverInfo.version instead of calling getAppVersion()");
  } else if (nodeMcp.includes('getAppVersion()')) {
    ok('server/mcp.ts uses dynamic getAppVersion() for MCP serverInfo');
  } else {
    fail('server/mcp.ts does not reference getAppVersion()');
  }
}

// ---------------------------------------------------------------------------
// 2. MCP tool & WRITE_TOOLS parity (Node vs Rust vs UI)
// ---------------------------------------------------------------------------
function extractBlock(text, startRe, endToken) {
  const m = text.match(startRe);
  if (!m || m.index === undefined) return '';
  const from = m.index;
  const endIdx = text.indexOf(endToken, from);
  return endIdx === -1 ? text.slice(from) : text.slice(from, endIdx + endToken.length);
}

function checkMcpParity() {
  const nodeMcp = readText('server/mcp.ts');
  const rustMcp = readText('src-tauri/src/mcp.rs');
  const uiModal = readText('src/components/McpModal.tsx');

  // Node tool definitions
  const nodeDefsBlock = extractBlock(nodeMcp, /export const MCP_TOOL_DEFINITIONS\s*=\s*\[/, '];');
  const nodeTools = new Set([...nodeDefsBlock.matchAll(/^\s*name:\s*'([a-z0-9_]+)'/gm)].map((m) => m[1]));

  // Rust tool definitions
  const rustDefsBlock = extractBlock(rustMcp, /pub fn tool_definitions\(\)\s*->\s*Value\s*\{/, '\n}');
  const rustTools = new Set([...rustDefsBlock.matchAll(/"name":\s*"([a-z0-9_]+)"/g)].map((m) => m[1]));

  // UI TOOL_GROUPS
  const uiBlock = extractBlock(uiModal, /const TOOL_GROUPS\s*=\s*\[/, '];');
  const uiTools = new Set(
    [...uiBlock.matchAll(/name:\s*'([^']+)'/g)]
      .flatMap((m) => m[1].split('/').map((s) => s.trim()))
      .filter(Boolean)
  );

  const nodeOnly = setDiff(nodeTools, rustTools);
  const rustOnly = setDiff(rustTools, nodeTools);
  if (nodeTools.size === 0 || nodeOnly.length > 0 || rustOnly.length > 0) {
    fail(
      `MCP tool definitions drift between Node (${nodeTools.size}) and Rust (${rustTools.size}): nodeOnly=[${nodeOnly}], rustOnly=[${rustOnly}]`
    );
  } else {
    ok(`MCP tool definitions parity OK (${nodeTools.size} tools identical in Node and Rust)`);
  }

  const missingInUi = setDiff(nodeTools, uiTools);
  const extraInUi = setDiff(uiTools, nodeTools);
  if (missingInUi.length > 0 || extraInUi.length > 0) {
    fail(
      `McpModal.tsx TOOL_GROUPS drift vs backend: missingInUi=[${missingInUi}], extraInUi=[${extraInUi}]`
    );
  } else {
    ok(`McpModal.tsx TOOL_GROUPS parity OK (${uiTools.size} tools listed)`);
  }

  // WRITE_TOOLS parity
  const nodeWriteBlock = extractBlock(nodeMcp, /const WRITE_TOOLS\s*=\s*new Set\(\[/, ']);');
  const nodeWrites = new Set([...nodeWriteBlock.matchAll(/'([a-z0-9_]+)'/g)].map((m) => m[1]));

  const rustWriteBlock = extractBlock(rustMcp, /const WRITE_TOOLS:\s*&\[&str\]\s*=\s*&\[/, '];');
  const rustWrites = new Set([...rustWriteBlock.matchAll(/"([a-z0-9_]+)"/g)].map((m) => m[1]));

  const writeDiffA = setDiff(nodeWrites, rustWrites);
  const writeDiffB = setDiff(rustWrites, nodeWrites);
  if (nodeWrites.size === 0 || writeDiffA.length > 0 || writeDiffB.length > 0) {
    fail(
      `MCP WRITE_TOOLS drift: nodeOnly=[${writeDiffA}], rustOnly=[${writeDiffB}]`
    );
  } else {
    ok(`MCP WRITE_TOOLS parity OK (${nodeWrites.size} write tools identical in Node and Rust)`);
  }

  // Ensure every WRITE_TOOL exists in tool definitions
  const unknownWrites = setDiff(nodeWrites, nodeTools);
  if (unknownWrites.length > 0) {
    fail(`WRITE_TOOLS references undefined tool(s): ${unknownWrites.join(', ')}`);
  }
}

// ---------------------------------------------------------------------------
// 3. Diagnosis category parity (shared/errorDiagnosis.ts vs src-tauri/src/diagnosis.rs)
// ---------------------------------------------------------------------------
function checkDiagnosisParity() {
  const tsDiag = readText('shared/errorDiagnosis.ts');
  const rsDiag = readText('src-tauri/src/diagnosis.rs');

  const typeBlock = extractBlock(tsDiag, /export type ErrorDiagnosisCategory\s*=/, ';');
  const tsCats = new Set([...typeBlock.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]));
  const rsCats = new Set([...rsDiag.matchAll(/category:\s*"([a-z_]+)"\.into\(\)/g)].map((m) => m[1]));

  const onlyTs = setDiff(tsCats, rsCats);
  const onlyRs = setDiff(rsCats, tsCats);
  if (tsCats.size === 0 || onlyTs.length > 0 || onlyRs.length > 0) {
    fail(`ErrorDiagnosisCategory drift: tsOnly=[${onlyTs}], rustOnly=[${onlyRs}]`);
  } else {
    ok(`ErrorDiagnosisCategory parity OK (${tsCats.size} categories in TS & Rust)`);
  }
}

// ---------------------------------------------------------------------------
// 4. HTTP route parity (server/index.ts vs src-tauri/src/server.rs)
// ---------------------------------------------------------------------------
function normalizeRoute(route) {
  return route.replace(/\{([^}]+)\}/g, ':$1');
}

function checkRouteParity() {
  const nodeIndex = readText('server/index.ts');
  const rustServer = readText('src-tauri/src/server.rs');

  const nodeRoutes = new Set(
    [...nodeIndex.matchAll(/app\.(?:get|post|put|delete)\(\s*'(\/api\/[^']+)'/g)].map((m) =>
      normalizeRoute(m[1])
    )
  );
  const rustRoutes = new Set(
    [...rustServer.matchAll(/\.route\(\s*"(\/api\/[^"]+)"/g)].map((m) => normalizeRoute(m[1]))
  );

  // Explicitly documented platform-only endpoints (Windows desktop / Rust keyring / client installer)
  const documentedRustOnly = new Set([
    '/api/mcp/clients',
    '/api/mcp/install-client',
    '/api/mcp/uninstall-client',
    '/api/secrets/reveal',
  ]);

  const undocumentedRustOnly = setDiff(rustRoutes, nodeRoutes).filter(
    (r) => !documentedRustOnly.has(r)
  );
  const undocumentedNodeOnly = setDiff(nodeRoutes, rustRoutes);

  if (undocumentedNodeOnly.length > 0 || undocumentedRustOnly.length > 0) {
    fail(
      `Undocumented HTTP route drift: nodeOnly=[${undocumentedNodeOnly.join(', ')}], rustOnly=[${undocumentedRustOnly.join(', ')}]`
    );
  } else {
    ok(
      `HTTP API route parity OK (${nodeRoutes.size} shared routes, ${documentedRustOnly.size} documented Rust-only desktop routes)`
    );
  }
}

// ---------------------------------------------------------------------------
// 5. File complexity / hotspot audit
// ---------------------------------------------------------------------------
function walkSourceFiles(relDir, out = []) {
  const fullDir = path.join(ROOT, relDir);
  if (!fs.existsSync(fullDir)) return out;
  for (const entry of fs.readdirSync(fullDir, { withFileTypes: true })) {
    const rel = path.join(relDir, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(rel, out);
    } else if (/\.(ts|tsx|rs)$/.test(entry.name)) {
      out.push(rel);
    }
  }
  return out;
}

function checkFileHotspots() {
  const SOFT_LIMIT = 1000;
  const HARD_LIMIT = 2400;
  const files = [
    ...walkSourceFiles('src'),
    ...walkSourceFiles('server'),
    ...walkSourceFiles('shared'),
    ...walkSourceFiles('src-tauri/src'),
  ];
  let hotspots = 0;
  for (const rel of files) {
    const lines = readText(rel).split(/\r?\n/).length;
    if (lines > HARD_LIMIT) {
      fail(`File exceeds hard complexity cap (${HARD_LIMIT} lines): ${rel} (${lines} lines)`);
    } else if (lines > SOFT_LIMIT) {
      hotspots++;
      warn(`Hotspot file (> ${SOFT_LIMIT} lines): ${rel} (${lines} lines) — consider splitting before adding major features`);
    }
  }
  ok(`File complexity audit complete (${files.length} files scanned, ${hotspots} advisory hotspots)`);
}

// ---------------------------------------------------------------------------
// 6. Playwright Runner embedded JS helper/reporter/sandbox parity (Node vs Rust)
// ---------------------------------------------------------------------------
function checkPlaywrightHelperParity() {
  const tsText = readText('server/playwrightRunner.ts');
  const rsText = readText('src-tauri/src/playwright_runner.rs');
  const tsVault = readText('server/playwrightAuthVault.ts');
  const rsVault = readText('src-tauri/src/playwright_auth_vault.rs');
  const pairs = [
    ['SD_HELPERS_SOURCE', tsText, rsText],
    ['SD_REPORTER_SOURCE', tsText, rsText],
    ['SD_LOADER_HOOKS_SOURCE', tsText, rsText],
    ['SD_REGISTER_SOURCE', tsText, rsText],
    ['SD_AUTH_CAPTURE_SCRIPT', tsVault, rsVault],
  ];
  for (const [name, tsSrc, rsSrc] of pairs) {
    const tsMatch = tsSrc.match(new RegExp(`export const ${name}\\s*=\\s*\`([\\s\\S]*?\\r?\\n)\`;`));
    const rsMatch = rsSrc.match(
      new RegExp(`pub\\(crate\\)\\s+const\\s+${name}:\\s*&str\\s*=\\s*r###"([\\s\\S]*?)"###;`)
    );
    if (!tsMatch || !rsMatch) {
      fail(`Missing ${name} in Node TS or Rust source`);
      return;
    }
    const tsDecoded = tsMatch[1]
      .replace(/\r\n/g, '\n')
      .replace(/\\`/g, '`')
      .replace(/\\\$\{/g, '${')
      .replace(/\\\\/g, '\\');
    const rsDecoded = rsMatch[1].replace(/\r\n/g, '\n');
    if (tsDecoded !== rsDecoded) {
      fail(`${name} drifted between Node TS and Rust`);
      return;
    }
  }
  ok(`Playwright embedded JS parity OK (${pairs.length} runtime modules identical in Node and Rust)`);
}

// ---------------------------------------------------------------------------
// Execute all invariant checks
// ---------------------------------------------------------------------------
checkVersionParity();
checkMcpParity();
checkDiagnosisParity();
checkRouteParity();
checkFileHotspots();
checkPlaywrightHelperParity();

console.log('\n=== ServiceDeck Harness: Static Invariants ===');
for (const p of passed) console.log(`  [PASS] ${p}`);
for (const w of warnings) console.log(`  [WARN] ${w}`);
for (const f of failures) console.error(`  [FAIL] ${f}`);
console.log(
  `\nSummary: ${passed.length} passed, ${warnings.length} warnings, ${failures.length} failed.\n`
);

if (failures.length > 0) {
  process.exit(1);
}
