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
 *  5. File size hotspot audit (advisory warning > 1000 LOC, hard fail > 2400 LOC)
 *  6. Shared Playwright runtime modules
 *  7. Scenario UI theme tokens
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

  const catalog = JSON.parse(readText('shared/mcp-tools.json'));
  const nodeTools = new Set(catalog.map((tool) => tool.name));
  const nodeHandlers = new Set([...nodeMcp.matchAll(/case '([a-z_]+)':/g)].map((m) => m[1]));
  const rustDispatch = extractBlock(rustMcp, /async fn execute_tool/, 'pub async fn mcp_post');
  const rustArms = [...rustDispatch.matchAll(/^        ((?:"[a-z_]+"(?: \| )?)+) =>/gm)];
  const rustHandlers = new Set(
    rustArms.flatMap((arm) => [...arm[1].matchAll(/"([a-z_]+)"/g)].map((m) => m[1]))
  );
  for (const tool of nodeTools) {
    if (!nodeHandlers.has(tool) || !rustHandlers.has(tool)) fail(`Missing MCP handler for ${tool}`);
  }
  if (!nodeTools.size || nodeTools.size !== catalog.length) {
    fail('Empty or duplicate MCP catalog entries');
  }

  // Single-source-of-truth access & UI metadata validation in shared/mcp-tools.json
  const readTools = [];
  const writeTools = [];
  for (const tool of catalog) {
    if (tool.access === 'read') readTools.push(tool.name);
    else if (tool.access === 'write') writeTools.push(tool.name);
    else fail(`shared/mcp-tools.json entry "${tool.name}" missing valid access ("read" | "write")`);
    if (typeof tool.uiDesc !== 'string' || !tool.uiDesc.trim()) {
      fail(`shared/mcp-tools.json entry "${tool.name}" missing non-empty uiDesc`);
    }
  }
  if (readTools.length === 0 || writeTools.length === 0) {
    fail(`Expected both read and write tools in shared/mcp-tools.json (got ${readTools.length} read, ${writeTools.length} write)`);
  }

  // Ensure Node, Rust, and UI all derive permissions/listings from shared/mcp-tools.json
  const nodeUsesCatalog =
    nodeMcp.includes("shared/mcp-tools.json") && nodeMcp.includes("tool.access === 'write'");
  const rustUsesCatalog =
    rustMcp.includes('include_str!("../../shared/mcp-tools.json")') &&
    rustMcp.includes('item["access"].as_str() == Some("write")');
  const uiUsesCatalog =
    uiModal.includes("shared/mcp-tools.json") &&
    uiModal.includes("tool.access === 'read'") &&
    uiModal.includes("tool.access === 'write'");

  if (!nodeUsesCatalog || !rustUsesCatalog || !uiUsesCatalog) {
    fail(
      `MCP single-source catalog drift: node=${nodeUsesCatalog}, rust=${rustUsesCatalog}, ui=${uiUsesCatalog}`
    );
  } else {
    ok(
      `MCP single-source catalog parity OK (${catalog.length} tools: ${readTools.length} read, ${writeTools.length} write shared by Node, Rust, and UI)`
    );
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
  const nodeRouteFiles = ['server/index.ts', ...walkSourceFiles('server/routes')];
  const nodeRoutes = new Set();
  for (const rel of nodeRouteFiles) {
    const src = readText(rel);
    for (const m of src.matchAll(/app\.(?:get|post|put|delete)\(\s*'(\/api\/[^']+)'/g)) {
      nodeRoutes.add(normalizeRoute(m[1]));
    }
  }
  const rustServer = readText('src-tauri/src/server.rs');
  const rustRoutes = new Set(
    [...rustServer.matchAll(/\.route\(\s*"(\/api\/[^"]+)"/g)].map((m) => normalizeRoute(m[1]))
  );

  // Explicitly documented platform-only endpoints (Windows desktop client installer)
  const documentedRustOnly = new Set([
    '/api/mcp/clients',
    '/api/mcp/install-client',
    '/api/mcp/uninstall-client',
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
      `HTTP API route parity OK (${nodeRoutes.size} shared routes across ${nodeRouteFiles.length} Node files, ${documentedRustOnly.size} documented Rust-only desktop routes)`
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

// Limit this check to presentation utilities. Saved group swatches are user data.
function checkScenarioThemeTokens() {
  const files = walkSourceFiles('src/components').filter(rel => /Scenario.*\.tsx$/.test(path.basename(rel)));
  const fixedColor = /\b(?:bg|text|border|ring|accent|placeholder|from|via|to|fill|stroke)-(?:\[(?:#|rgba?\(|hsla?\()|white\b|black\b|[a-z]+-\d{2,3}\b)/;
  for (const file of files) {
    const lines = readText(file).split(/\r?\n/);
    const index = lines.findIndex(line => fixedColor.test(line));
    if (index >= 0) {
      fail(`Use theme tokens for scenario UI colors at ${file}:${index + 1}`);
      return;
    }
  }
  ok(`Scenario UI uses theme colors (${files.length} components)`);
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
// 6. Playwright Runner shared JS runtime modules parity (Node vs Rust)
// ---------------------------------------------------------------------------
function checkPlaywrightHelperParity() {
  const tsText = readText('server/playwrightRunner.ts');
  const rsText = readText('src-tauri/src/playwright_runner.rs');
  const tsVault = readText('server/playwrightAuthVault.ts');
  const rsVault = readText('src-tauri/src/playwright_auth_vault.rs');
  const modules = [
    ['SD_HELPERS_SOURCE', 'sd-helpers.mjs', tsText, rsText],
    ['SD_REPORTER_SOURCE', 'sd-reporter.mjs', tsText, rsText],
    ['SD_LOADER_HOOKS_SOURCE', 'sd-loader-hooks.mjs', tsText, rsText],
    ['SD_REGISTER_SOURCE', 'sd-register.mjs', tsText, rsText],
    ['SD_AUTH_CAPTURE_SCRIPT', 'sd-auth-capture.mjs', tsVault, rsVault],
  ];
  for (const [constName, fileName, tsSrc, rsSrc] of modules) {
    const sharedRel = path.join('shared', 'playwright', fileName);
    const sharedFull = path.join(ROOT, sharedRel);
    if (!fs.existsSync(sharedFull) || fs.readFileSync(sharedFull, 'utf-8').trim().length === 0) {
      fail(`Missing or empty shared Playwright module: ${sharedRel}`);
      return;
    }
    const tsLoadsShared =
      tsSrc.includes(constName) && tsSrc.includes(`'${fileName}'`);
    const rsIncludesShared = rsSrc.includes(
      `include_str!("../../shared/playwright/${fileName}")`
    );
    if (!tsLoadsShared || !rsIncludesShared) {
      fail(
        `${constName} must load shared/playwright/${fileName} in both Node (ok=${tsLoadsShared}) and Rust (ok=${rsIncludesShared})`
      );
      return;
    }
  }
  ok(
    `Playwright shared JS runtime modules OK (${modules.length} modules loaded from shared/playwright/ in both Node and Rust)`
  );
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
checkScenarioThemeTokens();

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
