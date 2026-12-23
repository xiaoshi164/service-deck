import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspectProjectAsync, inspectProjectLaunchOptions } from '../../dist-server/server/scanner.js';
import {
  normalizeWslCwd,
  resolveExistingWslDir,
  resolveWslHostPathSync,
  windowsPathToWslPath,
  wslPathToWindowsPath,
  wslProjectPath,
  wslProjectPathCandidates,
} from '../../dist-server/server/wsl.js';
import {
  diagnoseLatestFailure,
  formatStartupDuration,
} from '../../dist-server/shared/errorDiagnosis.js';
import {
  buildReportFileName,
  renderGroupScenarioReportHtml,
} from '../../dist-server/shared/groupScenarioReportHtml.js';
import {
  collectUpstreamChain,
  computeGroupTopologyLayout,
} from '../../dist-server/shared/dagLayout.js';
import {
  SD_AUTH_CAPTURE_SCRIPT,
  formatPromptInputLines,
  resolveEffectiveScenarioInputs,
} from '../../dist-server/server/playwrightAuthVault.js';
import {
  SD_HELPERS_SOURCE,
  SD_LOADER_HOOKS_SOURCE,
  SD_REGISTER_SOURCE,
  SD_REPORTER_SOURCE,
  buildIsolatedPlaywrightEnv,
  evaluatePlaywrightHardGates,
  extractLastJsonObject,
  extractPlaywrightSpecFromOutput,
  isNegativeAuthGoal,
  isNegativeOrChaosGoal,
  pickSmartDefaultStartService,
  validatePlaywrightSpec,
  withFastSingleShotAiCfg,
} from '../../dist-server/server/playwrightRunner.js';
import { StreamTextDecoder, decodeTextBytes } from '../../dist-server/server/textDecoder.js';
import {
  buildWorkspaceFileTree,
  getWorkspaceLineBlame,
  readWorkspaceFile,
  resolveWorkspaceFolder,
  writeWorkspaceFile,
} from '../../dist-server/server/workspaceFiles.js';
import {
  HUB_CLIENT_SPECS,
  injectGatewayToClient,
  listGatewayClients,
  listHubClients,
  parseCodexTomlServers,
  parseJsonMcpServers,
  probeGatewayEndpointReachable,
  removeGatewayFromClient,
  resolveHubClientPath,
  scanHubServersFromClients,
  syncToHubClientPath,
} from '../../dist-server/server/mcpHub.js';
import {
  isValidExposedMcpToolName,
  validateAndSanitizeToolSchema,
} from '../../dist-server/server/mcpSchema.js';
import {
  SECRET_MASK,
  commitConfigSecretsWithSave,
  configOwnsSecretRef,
  getSecret,
  resolveVarValue,
  sealConfigSecrets,
} from '../../dist-server/server/secrets.js';
import {
  atomicWriteFile,
  createEmptyConfig,
  loadConfigDetailed,
  saveConfig,
  saveConfigSerialized,
} from '../../dist-server/server/storage.js';
import { LogLineReader, LogRingBuffer } from '../../dist-server/server/logRingBuffer.js';
import {
  discoverAllRuntimes,
  getRuntimeDiscoveryStats,
  invalidateRuntimeCache,
} from '../../dist-server/server/runtimeManager.js';
import {
  ProcessManager,
  sanitizeGroupDependencies,
  validateReadyPattern,
} from '../../dist-server/server/processManager.js';
import {
  buildSetupUpdatePsScript,
  computeFileSha256Sync,
  createUpdaterController,
  extractTagFromReleaseUrl,
  htmlToSimpleMarkdown,
  normalizeSha256Digest,
  parseContentRangeTotal,
  parseReleaseAtomEntry,
  parseSha256SumsManifest,
  pickLatestJsDelivrVersion,
  verifyUpdateExe,
} from '../../dist-server/server/updater.js';
import { LiveLogStore, mergeGroupLogTail, mergeLogEntries } from '../../dist-server/shared/logSync.js';
import {
  computeLaunchRunSummary,
  deriveRelativePathFromCwd,
  extractLogSourceRefs,
  formatLaunchMarkerSummary,
  isLaunchRunMarker,
  looksLikeApiPath,
  pickBestWorkspaceFileCandidate,
  scoreWorkspaceFileCandidate,
} from '../../dist-server/shared/logNavigation.js';
import {
  UNIAPP_MP_READY_PATTERN,
  buildUniAppManagedInvocation,
  detectUniAppProject,
  formatWeChatDevToolsError,
  parseUniAppManagedCommand,
  resolveUniAppOutputDir,
  stripJsonComments,
} from '../../dist-server/server/uniapp.js';
import { builtinTools, createMcpController, resolveServiceProbeUrl } from '../../dist-server/server/mcp.js';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import {
  MCP_CLIENT_PREFIX_RESERVE,
  MCP_CLIENT_TOTAL_LIMIT,
  MCP_EXPOSED_NAME_MAX_LEN,
  McpGatewayManager,
  buildExposedToolName,
  formatExposedToolDescription,
  sanitizeMcpPrefix,
} from '../../dist-server/server/mcpGateway.js';
import { normalizeOnlineMcpQuery } from '../../dist-server/server/mcpRegistrySearch.js';

test('WSL project inspection suggests Linux wrappers and preserves Windows suggestions', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'servicedeck-wsl-inspect-'));
  try {
    fs.writeFileSync(path.join(dir, 'pom.xml'), '<project>spring-boot</project>');
    fs.writeFileSync(path.join(dir, 'build.gradle'), 'plugins { id "org.springframework.boot" }');
    for (const wrapper of ['mvnw', 'mvnw.cmd', 'gradlew', 'gradlew.bat']) {
      fs.writeFileSync(path.join(dir, wrapper), '');
    }
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      scripts: { dev: 'vite', Dev: 'vite', 'test shell': 'node app.js' },
    }));
    fs.mkdirSync(path.join(dir, 'target'));
    fs.writeFileSync(path.join(dir, 'target', 'my app.jar'), '');

    const linux = inspectProjectLaunchOptions(dir, true).map(({ command }) => command);
    assert.ok(linux.includes('./mvnw spring-boot:run'));
    assert.ok(linux.includes('./gradlew bootRun'));
    assert.ok(linux.includes("java -jar 'target/my app.jar'"));
    assert.ok(linux.includes("npm run 'test shell'"));
    assert.ok(linux.includes('npm run dev') && linux.includes('npm run Dev'));
    assert.ok(!linux.some((command) => /\.(cmd|bat)\b/.test(command)));

    const windows = inspectProjectLaunchOptions(dir).map(({ command }) => command);
    assert.ok(windows.includes('.\\mvnw.cmd spring-boot:run'));
    assert.ok(windows.includes('.\\gradlew.bat bootRun'));
    assert.equal(
      wslProjectPath('Ubuntu', '/home/dev/../项目目录'),
      '\\\\wsl.localhost\\Ubuntu\\home\\项目目录',
    );
    assert.deepEqual(
      wslProjectPathCandidates('Ubuntu', '/home/dev/../项目目录'),
      [
        '\\\\wsl.localhost\\Ubuntu\\home\\项目目录',
        '\\\\wsl$\\Ubuntu\\home\\项目目录',
      ],
    );
    assert.equal(
      wslProjectPath('Test Distro', '/home/dev'),
      '\\\\wsl.localhost\\Test Distro\\home\\dev',
    );
    assert.throws(() => wslProjectPath('..', '/home/dev'));
    assert.throws(() => wslProjectPath(' Ubuntu ', '/home/dev'));
    assert.throws(() => wslProjectPath(' .. ', '/home/dev'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('WSL Windows drive path mapping and direct host resolution', async () => {
  assert.equal(windowsPathToWslPath('D:\\Projects\\my-app'), '/mnt/d/Projects/my-app');
  assert.equal(windowsPathToWslPath('D:\\'), '/mnt/d');
  assert.equal(windowsPathToWslPath('c:/Users/dev/../app/'), '/mnt/c/Users/app');
  assert.equal(windowsPathToWslPath('\\\\?\\D:\\Projects\\my-app'), '/mnt/d/Projects/my-app');
  assert.equal(windowsPathToWslPath('D:\\..\\..\\outside'), '/mnt/d/outside');
  assert.equal(windowsPathToWslPath('D:relative'), undefined);
  assert.equal(windowsPathToWslPath('D:\\bad:dir'), undefined);
  assert.equal(windowsPathToWslPath('\\\\server\\share\\app'), undefined);

  assert.equal(normalizeWslCwd('D:\\VibeCoding\\service-launcher'), '/mnt/d/VibeCoding/service-launcher');
  assert.equal(normalizeWslCwd('/home/user/app'), '/home/user/app');
  assert.throws(() => normalizeWslCwd('relative/path'));

  assert.equal(wslPathToWindowsPath('/mnt/d/Projects/my-app'), 'D:\\Projects\\my-app');
  assert.equal(wslPathToWindowsPath('/mnt/d'), 'D:\\');
  assert.equal(wslPathToWindowsPath('/mnt/d/Projects/../App/'), 'D:\\App');
  assert.equal(wslPathToWindowsPath('/mnt/d/Projects/../../etc/passwd'), undefined);
  assert.equal(wslPathToWindowsPath('/mnt/data/app'), undefined);
  assert.equal(wslPathToWindowsPath('/home/dev/app'), undefined);

  if (process.platform === 'win32') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'servicedeck-wsl-local-'));
    try {
      const envFile = path.join(dir, '.env');
      fs.writeFileSync(envFile, 'PORT=4321\n');
      const wslCwd = windowsPathToWslPath(dir);
      assert.ok(wslCwd && wslCwd.startsWith('/mnt/'));

      const resolvedFromWin = await resolveExistingWslDir('Ubuntu', dir);
      const resolvedFromWsl = await resolveExistingWslDir('Ubuntu', wslCwd);
      assert.equal(resolvedFromWin?.toLowerCase(), dir.toLowerCase());
      assert.equal(resolvedFromWsl?.toLowerCase(), dir.toLowerCase());

      const resolvedEnv = resolveWslHostPathSync('Ubuntu', wslCwd, '.env');
      assert.equal(resolvedEnv.toLowerCase(), envFile.toLowerCase());
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('inspectProjectAsync runs off-thread for linux scans and never falls back to main thread on timeout', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'servicedeck-async-inspect-'));
  const origExists = fs.existsSync;
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      scripts: { dev: 'vite --port 5173' },
    }));
    fs.writeFileSync(path.join(dir, '.env'), 'PORT=5173\n');

    let mainThreadChecks = 0;
    fs.existsSync = (...args) => {
      mainThreadChecks += 1;
      return origExists(...args);
    };

    const result = await inspectProjectAsync(dir, undefined, true, true);
    assert.equal(mainThreadChecks, 0, 'Worker scan must not call fs.existsSync on main thread');
    assert.ok(result.options.some((o) => o.command === 'npm run dev'));
    assert.deepEqual(result.envFiles, ['.env']);
    assert.equal(result.port, 5173);

    // Timeout must terminate worker and return safely without running sync fallback on main thread
    const timedOut = await inspectProjectAsync(dir, undefined, true, true, 1);
    assert.equal(mainThreadChecks, 0, 'Timed-out worker scan must not fall back to main thread');
    assert.ok(Array.isArray(timedOut.options));
    assert.ok(Array.isArray(timedOut.envFiles));
  } finally {
    fs.existsSync = origExists;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function mkEntry(id, stream, level, plain) {
  return {
    id,
    serviceId: 'svc-1',
    ts: 1_700_000_000_000 + id,
    stream,
    level,
    raw: plain,
    plain,
  };
}

function errRuntime(overrides = {}) {
  return {
    serviceId: 'svc-1',
    status: 'error',
    exitCode: 1,
    detectedUrls: [],
    errorCount: 1,
    warnCount: 0,
    logCount: 2,
    ...overrides,
  };
}

test('detects Node / Spring port conflict and extracts conflictPort', () => {
  const logs = [
    mkEntry(1, 'system', 'INFO', '▶ 启动服务 order-api'),
    mkEntry(2, 'stderr', 'ERROR', 'Error: listen EADDRINUSE: address already in use :::18080'),
  ];
  const diag = diagnoseLatestFailure(logs, undefined, errRuntime());
  assert.ok(diag);
  assert.equal(diag.category, 'port_conflict');
  assert.equal(diag.conflictPort, 18080);
});

test('detects JDK bytecode mismatch and calculates Java major versions', () => {
  const logs = [
    mkEntry(
      1,
      'stderr',
      'ERROR',
      'java.lang.UnsupportedClassVersionError: App has been compiled by a more recent version of the Java Runtime (class file version 65.0), this version of the Java Runtime only recognizes class file versions up to 61.0'
    ),
  ];
  const diag = diagnoseLatestFailure(logs, undefined, errRuntime());
  assert.ok(diag);
  assert.equal(diag.category, 'jdk_mismatch');
  assert.match(diag.headline, /JDK 21\+/);
  assert.match(diag.headline, /JDK 17/);
});

test('extracts Spring Boot APPLICATION FAILED TO START Description and Action', () => {
  const logs = [
    mkEntry(1, 'stdout', 'ERROR', 'APPLICATION FAILED TO START'),
    mkEntry(2, 'stdout', 'ERROR', '***************************'),
    mkEntry(3, 'stdout', 'ERROR', 'Description:'),
    mkEntry(4, 'stdout', 'ERROR', 'Field userRepo required a bean that could not be found.'),
    mkEntry(5, 'stdout', 'ERROR', 'Action:'),
    mkEntry(6, 'stdout', 'ERROR', 'Consider defining a bean of type UserRepo in your configuration.'),
  ];
  const diag = diagnoseLatestFailure(logs, undefined, errRuntime());
  assert.ok(diag);
  assert.equal(diag.category, 'spring_failure');
  assert.match(diag.detail, /Field userRepo/);
  assert.match(diag.suggestion || '', /UserRepo/);
});

test('detects database authentication / connection errors', () => {
  const logs = [
    mkEntry(1, 'stderr', 'ERROR', "java.sql.SQLException: Access denied for user 'root'@'localhost'"),
  ];
  const diag = diagnoseLatestFailure(logs, undefined, errRuntime());
  assert.ok(diag);
  assert.equal(diag.category, 'db_connection');
  assert.match(diag.headline, /鉴权失败/);
});

test('detects missing Node module / Gradle task / main class', () => {
  const logs = [mkEntry(1, 'stderr', 'ERROR', "Error: Cannot find module 'express'")];
  const diag = diagnoseLatestFailure(logs, undefined, errRuntime());
  assert.ok(diag);
  assert.equal(diag.category, 'build_launch_error');
  assert.match(diag.headline, /express/);
});

test('picks deepest non-wrapper Java Caused by and first business stack frame', () => {
  const logs = [
    mkEntry(1, 'stderr', 'ERROR', 'Caused by: java.lang.IllegalStateException: Invalid tenant id'),
    mkEntry(2, 'stderr', 'ERROR', '    at org.springframework.beans.Factory.getBean(Factory.java:10)'),
    mkEntry(3, 'stderr', 'ERROR', '    at com.acme.order.OrderService.init(OrderService.java:42)'),
    mkEntry(4, 'stderr', 'ERROR', 'Caused by: org.springframework.beans.factory.BeanCreationException: wrapper'),
  ];
  const diag = diagnoseLatestFailure(logs, undefined, errRuntime());
  assert.ok(diag);
  assert.equal(diag.category, 'java_caused_by');
  assert.match(diag.detail, /Invalid tenant id/);
  assert.equal(diag.stackFrame, 'at com.acme.order.OrderService.init(OrderService.java:42)');
});

test('isolates only the latest launch run after ▶ 启动服务 marker', () => {
  const logs = [
    mkEntry(1, 'system', 'INFO', '▶ 启动服务 api (run 1)'),
    mkEntry(2, 'stderr', 'ERROR', 'Error: listen EADDRINUSE: address already in use :::8080'),
    mkEntry(3, 'system', 'INFO', '▶ 启动服务 api (run 2)'),
    mkEntry(4, 'stdout', 'INFO', 'Started DemoApplication in 1.1 seconds'),
  ];
  const runningRt = errRuntime({ status: 'running', errorCount: 0, exitCode: undefined });
  assert.equal(diagnoseLatestFailure(logs, undefined, runningRt, { allowNonErrorStatus: true }), null);
});

test('strict mode returns null for non-error runtime; allowNonErrorStatus catches runtime errors', () => {
  const logs = [
    mkEntry(1, 'system', 'INFO', '▶ 启动服务 api'),
    mkEntry(2, 'stderr', 'ERROR', 'TypeError: Cannot read properties of undefined'),
  ];
  const runningRt = errRuntime({ status: 'running', errorCount: 1, exitCode: undefined });
  assert.equal(diagnoseLatestFailure(logs, undefined, runningRt), null);
  const diag = diagnoseLatestFailure(logs, undefined, runningRt, { allowNonErrorStatus: true });
  assert.ok(diag);
  assert.equal(diag.category, 'generic_error');
});

test('formatStartupDuration formats ms and seconds cleanly', () => {
  assert.equal(formatStartupDuration(undefined), null);
  assert.equal(formatStartupDuration(0), null);
  assert.equal(formatStartupDuration(640), '640ms');
  assert.equal(formatStartupDuration(3840), '3.8s');
});

test('renderGroupScenarioReportHtml generates self-contained HTML with embedded screenshots and XSS escaping', () => {
  const sampleRun = {
    runId: 'grun-test-1',
    groupId: 'grp-1',
    groupName: '活动报名组 <demo>',
    scenarioId: 'scn-1',
    scenarioName: '用户报名及权限校验 <script>alert(1)</script>',
    goal: '管理端建活动并验证 H5 权限',
    mode: 'ai',
    status: 'failed',
    startedAt: 1_700_000_000_000,
    finishedAt: 1_700_000_012_500,
    durationMs: 12500,
    startedServiceIds: ['s1'],
    activeServices: [
      { serviceId: 's1', serviceName: 'activity-api', port: 4001, baseUrl: 'http://127.0.0.1:4001' },
    ],
    checkpoints: [
      {
        id: 'cp-1',
        title: 'H5 外部访客越权校验',
        serviceId: 's2',
        serviceName: 'h5-mobile',
        status: 'failed',
        detail: '返回 HTTP 500',
        expected: '返回 403 提示仅限内部员工',
        actual: '页面报错 500',
        screenshotUrl: '/api/scenarios/artifacts/grun-test-1/shot-1.png',
        durationMs: 1200,
      },
    ],
    recordedActions: [],
    screenshots: [
      {
        label: '失败瞬间截图',
        url: '/api/scenarios/artifacts/grun-test-1/shot-1.png',
        ts: 1_700_000_010_000,
        pageUrl: 'http://127.0.0.1:5174/signup',
      },
    ],
    browserConsoleErrors: ['console.error: boom'],
    browserNetworkErrors: ['HTTP 500 http://127.0.0.1:4001/api/signup'],
    correlatedBackendErrors: [
      {
        serviceId: 's1',
        serviceName: 'activity-api',
        ts: 1_700_000_009_900,
        level: 'ERROR',
        line: 'NullPointerException at SignupService.java:88',
      },
    ],
    expectedBehavior: '返回 403 拦截提示',
    actualBehavior: '返回 500 空指针异常',
    failureReason: 'SignupService.java:88 空指针',
    rootCauseAnalysis: '后端未判空用户角色字段',
    log: '[Round 1] failed',
    cliUsed: 'codex',
  };

  const fakePngDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const html = renderGroupScenarioReportHtml(sampleRun, {
    '/api/scenarios/artifacts/grun-test-1/shot-1.png': fakePngDataUrl,
  });

  assert.ok(html.startsWith('<!doctype html>'));
  assert.ok(html.includes(fakePngDataUrl), 'Screenshot data URL must be embedded inline');
  assert.ok(!html.includes('<script>alert(1)</script>'), 'XSS script tag must be escaped');
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('预期业务表现 (Expected)'));
  assert.ok(html.includes('SignupService.java:88'));
  assert.ok(html.includes('openLightbox(0)'));
  assert.match(buildReportFileName(sampleRun), /^ServiceDeck-测试报告-.*\.html$/);
});

test('validatePlaywrightSpec enforces real test(), non-tautological expect(), and module/process sandbox', () => {
  assert.equal(validatePlaywrightSpec('').ok, false);
  assert.equal(validatePlaywrightSpec(`test('empty', async () => {});`).ok, false);
  assert.equal(
    validatePlaywrightSpec(`test('fake', async () => { expect(true).toBe(true); });`).ok,
    false
  );
  // Tautology combined with another assertion must also be rejected statically
  assert.equal(
    validatePlaywrightSpec(`
      import { test, expect } from '@playwright/test';
      function dead(page) { return expect(page).toHaveURL(/ok/); }
      test('mixed', async () => { expect(true).toBe(true); });
    `).ok,
    false
  );
  // Forbidden host imports / dynamic execution / process.env access
  assert.equal(
    validatePlaywrightSpec(`
      import fs from 'node:fs';
      import { test, expect } from '@playwright/test';
      test('fs import', async ({ page }) => { await expect(page).toHaveURL(/\\//); });
    `).ok,
    false
  );
  assert.equal(
    validatePlaywrightSpec(`
      import { test, expect } from '@playwright/test';
      test('dyn import', async ({ page }) => {
        await import('node:child_process');
        await expect(page).toHaveURL(/\\//);
      });
    `).ok,
    false
  );
  assert.equal(
    validatePlaywrightSpec(`
      import { test, expect } from '@playwright/test';
      test('proc env', async ({ page }) => {
        console.log(process.env.OPENAI_API_KEY);
        await expect(page).toHaveURL(/\\//);
      });
    `).ok,
    false
  );

  const good = validatePlaywrightSpec(`
    import { test, expect } from '@playwright/test';
    import { createSdHelper } from '../sd-helpers.mjs';
    const sd = createSdHelper();
    test('order flow', async ({ page }) => {
      await expect(page.getByTestId('checkout-result')).toContainText('ORD-');
      await expect(page).toHaveURL(/5101/);
    });
  `);
  assert.equal(good.ok, true);
  assert.equal(good.assertionCount, 2);
});

test('evaluatePlaywrightHardGates blocks final login-gate, negated-error false positives, and zero runtime assertions', () => {
  const validSpec = { ok: true, assertionCount: 3 };
  const okReport = { passed: 1, failed: 0, skipped: 0, executedAssertions: 3, errorMessages: [] };

  // 1. Stuck on login gate for positive buyer order flow -> HARD FAIL
  const loginTrap = evaluatePlaywrightHardGates({
    goal: '买家完整下单流',
    specValidation: validSpec,
    exitCode: 0,
    reportStats: okReport,
    evidence: {
      runId: 'r1',
      checkpoints: [],
      screenshots: [
        { label: 's1', fileName: 'a.png', url: '/a.png', ts: 1, sha256: 'same', onLoginGate: true },
        { label: 's2', fileName: 'b.png', url: '/b.png', ts: 2, sha256: 'same', onLoginGate: true },
      ],
      browserConsoleErrors: [],
      browserNetworkErrors: [],
      apiCalls: [],
      authStateRoles: [],
    },
    correlatedBackendErrors: [],
  });
  assert.equal(loginTrap.passed, false);
  assert.match(loginTrap.failureReason || '', /登录页面/);

  // 1b. Public homepage screenshot FIRST, then redirected to login gate at end -> MUST HARD FAIL
  const kickedToLogin = evaluatePlaywrightHardGates({
    goal: '买家完整下单流',
    specValidation: validSpec,
    exitCode: 0,
    reportStats: okReport,
    evidence: {
      runId: 'r1b',
      checkpoints: [],
      screenshots: [
        { label: 'home', fileName: '1.png', url: '/1.png', ts: 1, sha256: 'h1', onLoginGate: false },
        { label: 'kicked-to-login', fileName: '2.png', url: '/2.png', ts: 2, sha256: 'h2', onLoginGate: true },
      ],
      browserConsoleErrors: [],
      browserNetworkErrors: [],
      apiCalls: [],
      authStateRoles: [],
      finalOnLoginGate: true,
    },
    correlatedBackendErrors: [],
  });
  assert.equal(kickedToLogin.passed, false);
  assert.match(kickedToLogin.failureReason || '', /登录页面/);

  // 1c. Teardown finalOnLoginGate=true even if no second screenshot was manually taken -> MUST HARD FAIL
  const silentRedirectToLogin = evaluatePlaywrightHardGates({
    goal: '验证登录后能下单且没有报错或失败',
    specValidation: validSpec,
    exitCode: 0,
    reportStats: okReport,
    evidence: {
      runId: 'r1c',
      checkpoints: [],
      screenshots: [
        { label: 'home', fileName: '1.png', url: '/1.png', ts: 1, sha256: 'h1', onLoginGate: false },
      ],
      browserConsoleErrors: [],
      browserNetworkErrors: [],
      apiCalls: [],
      authStateRoles: [],
      finalOnLoginGate: true,
    },
    correlatedBackendErrors: [],
  });
  assert.equal(silentRedirectToLogin.passed, false);
  assert.match(silentRedirectToLogin.failureReason || '', /登录页面/);

  // 1d. Unexecuted / dead-code assertions (source has 3, runtime executedAssertions=0) -> MUST HARD FAIL
  const deadAssertions = evaluatePlaywrightHardGates({
    goal: '买家完整下单流',
    specValidation: validSpec,
    exitCode: 0,
    reportStats: { passed: 1, failed: 0, skipped: 0, executedAssertions: 0, errorMessages: [] },
    evidence: {
      runId: 'r1d',
      checkpoints: [],
      screenshots: [
        { label: 'order', fileName: '2.png', url: '/2.png', ts: 2, sha256: 'h2', onLoginGate: false },
      ],
      browserConsoleErrors: [],
      browserNetworkErrors: [],
      apiCalls: [],
      authStateRoles: [],
    },
    correlatedBackendErrors: [],
  });
  assert.equal(deadAssertions.passed, false);
  assert.match(deadAssertions.failureReason || '', /实际执行的 expect 硬断言数为 0/);

  // 2. Negative RBAC denial goal on login gate with 403 -> ALLOWED to pass, but 500 still fails!
  const negativeRbac = evaluatePlaywrightHardGates({
    goal: '验证普通买家登录运营后台被 RBAC 策略拒绝拦截',
    specValidation: validSpec,
    exitCode: 0,
    reportStats: okReport,
    evidence: {
      runId: 'r2',
      checkpoints: [],
      screenshots: [
        { label: 'rbac', fileName: 'r.png', url: '/r.png', ts: 1, sha256: 'h1', onLoginGate: true },
      ],
      browserConsoleErrors: [],
      browserNetworkErrors: ['HTTP 403 POST http://127.0.0.1:4005/api/auth/login'],
      apiCalls: [],
      authStateRoles: [],
    },
    correlatedBackendErrors: [],
  });
  assert.equal(negativeRbac.passed, true);

  const negativeRbacWith500 = evaluatePlaywrightHardGates({
    goal: '验证普通买家登录运营后台被 RBAC 策略拒绝拦截',
    specValidation: validSpec,
    exitCode: 0,
    reportStats: okReport,
    evidence: {
      runId: 'r2-500',
      checkpoints: [],
      screenshots: [
        { label: 'rbac', fileName: 'r.png', url: '/r.png', ts: 1, sha256: 'h1', onLoginGate: true },
      ],
      browserConsoleErrors: [],
      browserNetworkErrors: ['HTTP 500 POST http://127.0.0.1:4005/api/auth/login'],
      apiCalls: [],
      authStateRoles: [],
    },
    correlatedBackendErrors: [],
  });
  assert.equal(negativeRbacWith500.passed, false);

  // 3. Positive flow with real progression & no errors -> PASS
  const realPass = evaluatePlaywrightHardGates({
    goal: '买家完整下单流',
    specValidation: validSpec,
    exitCode: 0,
    reportStats: okReport,
    evidence: {
      runId: 'r3',
      checkpoints: [],
      screenshots: [
        { label: 'login', fileName: '1.png', url: '/1.png', ts: 1, sha256: 'h1', onLoginGate: true },
        { label: 'order', fileName: '2.png', url: '/2.png', ts: 2, sha256: 'h2', onLoginGate: false },
      ],
      browserConsoleErrors: [],
      browserNetworkErrors: [],
      apiCalls: [],
      authStateRoles: ['buyer'],
      finalOnLoginGate: false,
    },
    correlatedBackendErrors: [],
  });
  assert.equal(realPass.passed, true);

  // 4. Positive flow mentioning "无 500 报错" or "没有报错或失败" with HTTP 500 -> MUST HARD FAIL
  assert.equal(isNegativeAuthGoal('验证登录后能下单且没有报错或失败'), false);
  assert.equal(isNegativeOrChaosGoal('验证登录后能下单且没有报错或失败'), false);
  assert.equal(isNegativeOrChaosGoal('检查组内各前端页面能否正常打开、核心列表接口无 500 报错'), false);
  assert.equal(isNegativeAuthGoal('随便写一段描述', 'auth_denial'), true);
  assert.equal(isNegativeOrChaosGoal('随便写一段描述', 'fault_injection'), true);

  const http500 = evaluatePlaywrightHardGates({
    goal: '验证登录后能下单且没有报错或失败，核心列表接口无 500 报错',
    specValidation: validSpec,
    exitCode: 0,
    reportStats: okReport,
    evidence: {
      runId: 'r4',
      checkpoints: [],
      screenshots: [
        { label: 'order', fileName: '2.png', url: '/2.png', ts: 2, sha256: 'h2', onLoginGate: false },
      ],
      browserConsoleErrors: [],
      browserNetworkErrors: ['HTTP 500 POST http://127.0.0.1:4005/api/orders'],
      apiCalls: [],
      authStateRoles: [],
    },
    correlatedBackendErrors: [],
  });
  assert.equal(http500.passed, false);
  assert.match(http500.failureReason || '', /5xx/);
});

test('buildIsolatedPlaywrightEnv strips host secrets and tokens from child runner env', () => {
  const prevSecret = process.env.OPENAI_API_KEY;
  const prevToken = process.env.SERVICEDECK_AUTH_TOKEN;
  process.env.OPENAI_API_KEY = 'sk-test-secret-do-not-leak';
  process.env.SERVICEDECK_AUTH_TOKEN = 'sd-admin-token-do-not-leak';
  try {
    const childEnv = buildIsolatedPlaywrightEnv({ SERVICEDECK_PW_CONTEXT_FILE: '/tmp/ctx.json' });
    assert.equal(childEnv.OPENAI_API_KEY, undefined);
    assert.equal(childEnv.SERVICEDECK_AUTH_TOKEN, undefined);
    assert.equal(childEnv.SERVICEDECK_PW_CONTEXT_FILE, '/tmp/ctx.json');
    assert.ok(childEnv.PATH || childEnv.Path, 'OS PATH must be preserved');
  } finally {
    if (prevSecret === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevSecret;
    if (prevToken === undefined) delete process.env.SERVICEDECK_AUTH_TOKEN;
    else process.env.SERVICEDECK_AUTH_TOKEN = prevToken;
  }
});

test('pickSmartDefaultStartService selects web-storefront for buyer flow and web-admin for admin flow', () => {
  const plan = [
    { serviceId: 's-api', serviceName: 'api-gateway', needed: true, role: 'backend' },
    { serviceId: 's-admin', serviceName: 'web-admin', needed: true, role: 'admin' },
    { serviceId: 's-ops', serviceName: 'web-ops-monitor', needed: true, role: 'frontend' },
    { serviceId: 's-store', serviceName: 'web-storefront', needed: true, role: 'frontend' },
  ];
  assert.equal(pickSmartDefaultStartService('买家完整下单流', plan)?.serviceId, 's-store');
  assert.equal(pickSmartDefaultStartService('运营后台审核高额风控订单', plan)?.serviceId, 's-admin');
  assert.equal(pickSmartDefaultStartService('混沌监控台注入故障', plan)?.serviceId, 's-ops');
});

test('extractPlaywrightSpecFromOutput and extractLastJsonObject pick final valid blocks', () => {
  const rawSpec = [
    'Thinking...',
    '```json\n{"ignored": true}\n```',
    '```javascript\nimport { test, expect } from "@playwright/test";\ntest("ok", async ({ page }) => { await expect(page).toHaveURL(/\\//); });\n```',
  ].join('\n');
  const spec = extractPlaywrightSpecFromOutput(rawSpec);
  assert.ok(spec && spec.includes('@playwright/test'));

  const rawJson = '```json\n{"step": 1}\n```\nfinal:\n```json\n{"suggestedStartServiceId": "s-store"}\n```';
  const obj = extractLastJsonObject(rawJson);
  assert.equal(obj?.suggestedStartServiceId, 's-store');
});

test('withFastSingleShotAiCfg adds low-reasoning read-only defaults for codex without overriding user flags', () => {
  const codexDefault = withFastSingleShotAiCfg({
    provider: 'codex',
    extraArgs: '--skip-git-repo-check',
    timeoutSec: 180,
  });
  assert.match(codexDefault.extraArgs || '', /-s read-only/);
  assert.match(codexDefault.extraArgs || '', /model_reasoning_effort="low"/);
  assert.match(codexDefault.extraArgs || '', /approval_policy="never"/);

  const codexCustom = withFastSingleShotAiCfg({
    provider: 'codex',
    extraArgs: '--sandbox workspace-write -c model_reasoning_effort="high"',
    timeoutSec: 180,
  });
  assert.ok(!codexCustom.extraArgs?.includes('-s read-only'));
  assert.ok(!codexCustom.extraArgs?.includes('model_reasoning_effort="low"'));
  assert.match(codexCustom.extraArgs || '', /approval_policy="never"/);

  const claudeCfg = withFastSingleShotAiCfg({ provider: 'claude', timeoutSec: 180 });
  assert.equal(claudeCfg.extraArgs, undefined);
});

test('resolveEffectiveScenarioInputs merges group/scenario/runtime params and redacts secrets in AI prompts', () => {
  const resolved = resolveEffectiveScenarioInputs({
    group: {
      id: 'g1',
      name: 'Mall',
      launchMode: 'sequential',
      items: [],
      scenarioParams: [
        { key: 'buyer_user', label: '买家账号', value: 'group_alice', secret: false },
        { key: 'buyer_pass', label: '买家密码', value: 'SuperSecret#123', secret: true },
        { key: 'tenant_id', label: '租户', value: 'T-001', secret: false },
      ],
    },
    scenario: {
      id: 's1',
      name: '下单',
      goal: '下单',
      createdAt: 1,
      updatedAt: 1,
      inputValues: { buyer_user: 'preflight_bob' },
      customParams: [
        { key: 'buyer_user', label: '覆盖买家', value: 'custom_charlie', secret: false },
        { key: 'api_token', label: '自定义令牌', value: 'tok_live_xyz999', secret: false },
      ],
    },
    runtimeOverrides: { coupon_code: 'VIP200' },
  });

  // Precedence: customParams overrides preflight inputValues & group scenarioParams
  assert.equal(resolved.values.buyer_user, 'custom_charlie');
  assert.equal(resolved.values.buyer_pass, 'SuperSecret#123');
  assert.equal(resolved.values.tenant_id, 'T-001');
  assert.equal(resolved.values.coupon_code, 'VIP200');
  assert.equal(resolved.values.api_token, 'tok_live_xyz999');

  // Prompt formatting must NEVER expose secret values or token-like keys in plaintext
  const promptLines = formatPromptInputLines(resolved);
  assert.ok(!promptLines.includes('SuperSecret#123'), 'Secret password must be redacted in AI prompt');
  assert.ok(!promptLines.includes('tok_live_xyz999'), 'Token key value must be redacted in AI prompt');
  assert.ok(promptLines.includes('sd.inputs["buyer_pass"]'));
  assert.ok(promptLines.includes('sd.inputs["api_token"]'));
  assert.ok(promptLines.includes('custom_charlie'));
  assert.ok(promptLines.includes('VIP200'));
});

test('StreamTextDecoder preserves Chinese UTF-8 JSON across arbitrary chunk boundaries (including 4096-byte splits)', () => {
  const items = Array.from({ length: 40 }, (_, i) => ({
    serviceId: `svc-${i}`,
    reason: `负责买家和运营登录及令牌签发，验证库存预占、订单状态与站内通知流程 🚀 第${i}项`,
  }));
  const sample = `\`\`\`json\n${JSON.stringify({ summary: '买家完整下单流前置分析验证', services: items }, null, 2)}\n\`\`\``;
  const raw = Buffer.from(sample, 'utf-8');
  assert.ok(raw.length > 4096);

  for (const chunkSize of [1, 2, 3, 5, 17, 1024, 4096]) {
    const dec = new StreamTextDecoder();
    let out = '';
    for (let i = 0; i < raw.length; i += chunkSize) {
      out += dec.push(raw.subarray(i, Math.min(i + chunkSize, raw.length)));
    }
    out += dec.finish();
    assert.equal(out, sample, `UTF-8 corrupted when split at chunkSize=${chunkSize}`);
  }
});

test('StreamTextDecoder preserves long single-line UTF-8 without newline and decodes GB18030 fallback cleanly', () => {
  const longLine = '买家下单场景分析与中文断言验证😀'.repeat(600);
  const rawLong = Buffer.from(longLine, 'utf-8');
  assert.ok(rawLong.length > 16384);

  const decLong = new StreamTextDecoder();
  let outLong = '';
  for (let i = 0; i < rawLong.length; i += 4096) {
    outLong += decLong.push(rawLong.subarray(i, Math.min(i + 4096, rawLong.length)));
  }
  outLong += decLong.finish();
  assert.equal(outLong, longLine);

  // GB18030 bytes for "'codex' 不是内部或外部命令\r\n"
  const gbkBytes = Buffer.from([
    0x27, 0x63, 0x6f, 0x64, 0x65, 0x78, 0x27, 0x20,
    0xb2, 0xbb, 0xca, 0xc7, 0xc4, 0xda, 0xb2, 0xbf,
    0xbb, 0xf2, 0xcd, 0xe2, 0xb2, 0xbf, 0xc3, 0xfc,
    0xc1, 0xee, 0x0d, 0x0a,
  ]);
  const decGb = new StreamTextDecoder();
  let outGb = '';
  for (let i = 0; i < gbkBytes.length; i += 5) {
    outGb += decGb.push(gbkBytes.subarray(i, Math.min(i + 5, gbkBytes.length)));
  }
  outGb += decGb.finish();
  assert.equal(outGb, "'codex' 不是内部或外部命令\r\n");

  // Single stray invalid byte on a UTF-8 Chinese line must not turn the line into GB18030 mojibake
  const mixed = Buffer.concat([
    Buffer.from('场景前置分析结果：验证买家登录下单与通知链路正常', 'utf-8'),
    Buffer.from([0xff]),
  ]);
  const mixedDecoded = decodeTextBytes(mixed);
  assert.ok(mixedDecoded.includes('场景前置分析结果：验证买家登录下单与通知链路正常'));
});

test('workspaceFiles builds filtered file tree, reads/writes UTF-8 files, detects binaries, and blocks path traversal', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-wf-node-'));
  try {
    fs.mkdirSync(path.join(root, 'node_modules', 'pkg'), { recursive: true });
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'node_modules', 'pkg', 'index.js'), 'ignored');
    fs.writeFileSync(path.join(root, '.env'), 'PORT=3000\n');
    fs.writeFileSync(path.join(root, 'src', 'app.ts'), 'export const ok = true;\n');

    const tree = buildWorkspaceFileTree(root, false);
    const names = tree.entries.map((e) => e.name);
    assert.ok(names.includes('src'));
    assert.ok(names.includes('.env'));
    assert.ok(!names.includes('node_modules'));

    const treeAll = buildWorkspaceFileTree(root, true);
    assert.ok(treeAll.entries.some((e) => e.name === 'node_modules'));

    // Create + read + update UTF-8 Chinese content
    const created = writeWorkspaceFile(root, 'config/app.yml', 'title: 测试服务\nport: 8080\n', true);
    assert.equal(created.ok, true);
    assert.equal(created.path, 'config/app.yml');

    const readBack = readWorkspaceFile(root, 'config/app.yml');
    assert.equal(readBack.isBinary, false);
    assert.equal(resolveWorkspaceFolder(root), fs.realpathSync(root));
    assert.equal(resolveWorkspaceFolder(root, 'config/app.yml'), fs.realpathSync(path.join(root, 'config')));
    assert.throws(() => resolveWorkspaceFolder(root, '../outside.txt'));
    assert.throws(() => resolveWorkspaceFolder(root, 'config'));
    assert.throws(() => resolveWorkspaceFolder(root, 'missing.txt'));
    assert.equal(readBack.content, 'title: 测试服务\nport: 8080\n');

    // Binary file detection
    fs.writeFileSync(path.join(root, 'icon.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    const binRes = readWorkspaceFile(root, 'icon.bin');
    assert.equal(binRes.isBinary, true);
    assert.equal(binRes.content, undefined);

    // Path traversal protection
    assert.throws(() => readWorkspaceFile(root, '../secret.txt'));
    assert.throws(() => readWorkspaceFile(root, 'config/../../secret.txt'));
    assert.throws(() => writeWorkspaceFile(root, '../escape.txt', 'boom', true));
    assert.throws(() => readWorkspaceFile(root, 'C:\\Windows\\win.ini'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('mcpHub syncs and imports non-destructively across JSON mcpServers, Codex TOML, and OpenCode JSON', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-mcphub-node-'));
  try {
    const claudeSpec = HUB_CLIENT_SPECS.find((s) => s.id === 'claude');
    const codexSpec = HUB_CLIENT_SPECS.find((s) => s.id === 'codex');
    const ocSpec = HUB_CLIENT_SPECS.find((s) => s.id === 'opencode');
    assert.ok(claudeSpec && codexSpec && ocSpec);

    const claudePath = resolveHubClientPath(claudeSpec, home);
    fs.writeFileSync(
      claudePath,
      JSON.stringify({ numStartups: 42, mcpServers: { manual_keep: { command: 'echo' } } })
    );

    const codexPath = resolveHubClientPath(codexSpec, home);
    fs.mkdirSync(path.dirname(codexPath), { recursive: true });
    fs.writeFileSync(
      codexPath,
      'model = "gpt-5"\n\n[mcp_servers.manual_keep]\ncommand = "echo"\n'
    );

    const ocPath = resolveHubClientPath(ocSpec, home);
    fs.mkdirSync(path.dirname(ocPath), { recursive: true });
    fs.writeFileSync(ocPath, JSON.stringify({ theme: 'dark' }));

    const servers = [
      {
        id: '1',
        name: 'context7',
        transport: 'stdio',
        enabled: true,
        command: 'npx',
        args: ['-y', '@upstash/context7-mcp'],
        env: { API_KEY: 'secret123' },
      },
      {
        id: '2',
        name: 'remote_api',
        transport: 'http',
        enabled: true,
        url: 'http://127.0.0.1:19527/mcp',
        headers: { Authorization: 'Bearer tok' },
      },
    ];

    // 1. Claude JSON mcpServers
    const r1 = syncToHubClientPath(claudePath, claudeSpec, servers, []);
    assert.equal(r1.ok, true);
    assert.equal(r1.writtenCount, 2);
    const claudeJson = JSON.parse(fs.readFileSync(claudePath, 'utf-8'));
    assert.equal(claudeJson.numStartups, 42);
    assert.ok(claudeJson.mcpServers.manual_keep);
    assert.equal(claudeJson.mcpServers.context7.command, 'npx');
    assert.equal(claudeJson.mcpServers.remote_api.url, 'http://127.0.0.1:19527/mcp');

    // 2. Codex TOML
    const r2 = syncToHubClientPath(codexPath, codexSpec, servers, []);
    assert.equal(r2.ok, true);
    assert.equal(r2.writtenCount, 2);
    const codexRaw = fs.readFileSync(codexPath, 'utf-8');
    assert.ok(codexRaw.includes('model = "gpt-5"'));
    const parsedCodex = parseCodexTomlServers(codexRaw);
    assert.equal(parsedCodex.length, 3);
    assert.ok(parsedCodex.some((s) => s.name === 'manual_keep'));
    assert.ok(parsedCodex.some((s) => s.name === 'context7' && s.command === 'npx' && s.env?.API_KEY === 'secret123'));
    assert.ok(parsedCodex.some((s) => s.name === 'remote_api' && s.url === 'http://127.0.0.1:19527/mcp'));

    // 3. OpenCode JSON
    const r3 = syncToHubClientPath(ocPath, ocSpec, servers, []);
    assert.equal(r3.ok, true);
    assert.equal(r3.writtenCount, 2);
    const ocRaw = fs.readFileSync(ocPath, 'utf-8');
    const ocJson = JSON.parse(ocRaw);
    assert.equal(ocJson.theme, 'dark');
    const parsedOc = parseJsonMcpServers(ocRaw, 'opencode_json');
    assert.equal(parsedOc.length, 2);
    assert.ok(parsedOc.some((s) => s.name === 'context7' && s.command === 'npx'));

    // 4. Disabling context7 removes ONLY context7 while preserving manual_keep & remote_api
    const disabledServers = [
      { ...servers[0], enabled: false },
      servers[1],
    ];
    const r2Prune = syncToHubClientPath(codexPath, codexSpec, disabledServers, []);
    assert.equal(r2Prune.ok, true);
    assert.equal(r2Prune.removedCount, 1);
    const parsedAfter = parseCodexTomlServers(fs.readFileSync(codexPath, 'utf-8'));
    assert.ok(!parsedAfter.some((s) => s.name === 'context7'));
    assert.ok(parsedAfter.some((s) => s.name === 'manual_keep'));
    assert.ok(parsedAfter.some((s) => s.name === 'remote_api'));

    // 5. listHubClients & scanHubServersFromClients work in isolated home
    const clients = listHubClients(home);
    assert.equal(clients.length, HUB_CLIENT_SPECS.length);
    const scanned = scanHubServersFromClients(['claude', 'codex', 'opencode'], home);
    assert.ok(scanned.some((x) => x.server.name === 'manual_keep'));
    assert.ok(scanned.some((x) => x.server.name === 'remote_api'));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('Node secrets vault seals env vars out of config.json, resolves plaintext, and deletes on unlock', () => {
  const vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-secrets-node-'));
  try {
    const cfg = {
      version: 1,
      services: [
        {
          id: 'svc-1',
          name: 'api',
          type: 'node',
          cwd: vaultDir,
          command: 'node index.js',
          vars: [
            { key: 'DB_PASS', value: 's3cr3t-中文-pass!', enabled: true, secret: true },
            { key: 'APP_NAME', value: 'demo', enabled: true },
          ],
          envGroupIds: [],
          presets: [],
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      envGroups: [],
      groups: [],
      globalPresetNames: [],
      recentScanPaths: [],
    };

    sealConfigSecrets(cfg, vaultDir);
    const dbVar = cfg.services[0].vars[0];
    assert.equal(dbVar.value, '', 'plaintext must never remain in config.json');
    assert.equal(dbVar.hasSecret, true);
    assert.match(dbVar.secretRef || '', /^sd-sec-[0-9a-f]{16}$/);
    assert.equal(configOwnsSecretRef(cfg, dbVar.secretRef), true);
    assert.equal(configOwnsSecretRef(cfg, 'sd-sec-0000000000000000'), false);

    // Vault file must not contain plaintext password
    const vaultRaw = fs.readFileSync(path.join(vaultDir, 'secrets.vault.json'), 'utf-8');
    assert.ok(!vaultRaw.includes('s3cr3t-中文-pass!'), 'vault file must encrypt secrets at rest');

    // Resolving masked value returns real plaintext
    const resolved = resolveVarValue({ ...dbVar, value: SECRET_MASK }, vaultDir);
    assert.equal(resolved.isSecret, true);
    assert.equal(resolved.value, 's3cr3t-中文-pass!');
    assert.equal(getSecret(dbVar.secretRef, vaultDir), 's3cr3t-中文-pass!');

    // Unlocking restores value into config and deletes secret from vault
    const oldRef = dbVar.secretRef;
    dbVar.secret = false;
    sealConfigSecrets(cfg, vaultDir);
    assert.equal(dbVar.value, 's3cr3t-中文-pass!');
    assert.equal(dbVar.secretRef, undefined);
    assert.equal(getSecret(oldRef, vaultDir), undefined);
  } finally {
    fs.rmSync(vaultDir, { recursive: true, force: true });
  }
});

test('McpGatewayManager aggregates upstream Stdio MCP tools, proxies tools/call, and blocks self-loop URLs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-mcpgw-'));
  const mockServerScript = path.join(tmpDir, 'mock-mcp.mjs');
  fs.writeFileSync(
    mockServerScript,
    `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  const t = line.trim();
  if (!t) return;
  const msg = JSON.parse(t);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1.0' } } }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo_hello', description: 'Echo message', inputSchema: { type: 'object', properties: { msg: { type: 'string' } } } }] } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    const m = msg.params?.arguments?.msg || '';
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'echo: ' + m }] } }) + '\\n');
  }
});
`,
    'utf-8'
  );

  const gw = new McpGatewayManager(() => 19527);
  try {
    assert.equal(sanitizeMcpPrefix('Demo Stdio!'), 'demo_stdio');

    const servers = [
      {
        id: 'srv-stdio-1',
        name: 'Demo Stdio',
        transport: 'stdio',
        enabled: true,
        command: process.execPath,
        args: [mockServerScript],
      },
      {
        id: 'srv-loop-1',
        name: 'self_loop',
        transport: 'http',
        enabled: true,
        url: 'http://127.0.0.1:19527/mcp',
      },
    ];

    const aggregated = await gw.listAggregatedToolDefs(servers);
    assert.equal(aggregated.length, 1);
    assert.equal(aggregated[0].name, 'demo_stdio__echo_hello');
    assert.match(aggregated[0].description, /\[Demo Stdio\]/);

    const statuses = gw.getStatuses(servers);
    assert.equal(statuses['srv-stdio-1'].state, 'connected');
    assert.equal(statuses['srv-loop-1'].state, 'error');
    assert.match(statuses['srv-loop-1'].error || '', /循环引用/);

    const callRes = await gw.callUpstreamTool(servers, 'demo_stdio__echo_hello', {
      msg: '你好网关',
    });
    assert.equal(callRes.content[0].text, 'echo: 你好网关');
    assert.equal(normalizeOnlineMcpQuery('数据库 mysql'), 'sql database mysql');
    assert.equal(normalizeOnlineMcpQuery('浏览器'), 'browser playwright');

    // Verify failing Stdio MCP captures stderr, exit code, errorDetail, and actionable suggestion
    const failingScript = path.join(tmpDir, 'fail-mcp.mjs');
    fs.writeFileSync(
      failingScript,
      `
console.error("FATAL: Access denied for user 'root'@'localhost' (using password: YES)");
process.exit(2);
`,
      'utf-8'
    );
    const failSrv = {
      id: 'srv-fail-db',
      name: 'mysql_bad',
      transport: 'stdio',
      enabled: true,
      command: process.execPath,
      args: [failingScript],
    };
    const failStatus = await gw.refreshServer(failSrv, true);
    assert.equal(failStatus.state, 'error');
    assert.match(failStatus.error || '', /Access denied/);
    assert.match(failStatus.errorDetail || '', /stderr 输出/);
    assert.match(failStatus.errorDetail || '', /exitCode=2/);
    assert.match(failStatus.suggestion || '', /数据库连接或鉴权失败/);
  } finally {
    gw.shutdownAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Gateway CLI injection supports Qoder/Codex/Gemini/OpenCode, detects drift, and preserves existing config', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-gw-clients-'));
  try {
    const endpoint = 'http://127.0.0.1:19527/mcp';
    const token = 'tok-live-abc123';

    // Seed existing configs for Qoder, Codex, Gemini, OpenCode
    const qoderPath = path.join(tmpHome, '.qoder', 'settings.json');
    fs.mkdirSync(path.dirname(qoderPath), { recursive: true });
    fs.writeFileSync(
      qoderPath,
      JSON.stringify({ theme: 'dark', mcpServers: { keep_me: { command: 'npx', args: ['-y', 'demo'] } } }, null, 2),
      'utf-8'
    );

    const codexPath = path.join(tmpHome, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(codexPath), { recursive: true });
    fs.writeFileSync(codexPath, 'model = "gpt-5"\n\n[mcp_servers.node_repl]\ncommand = "node"\n', 'utf-8');

    const geminiPath = path.join(tmpHome, '.gemini', 'settings.json');
    fs.mkdirSync(path.dirname(geminiPath), { recursive: true });
    fs.writeFileSync(geminiPath, JSON.stringify({ selectedAuthType: 'oauth' }), 'utf-8');

    const ocPath = path.join(tmpHome, '.config', 'opencode', 'opencode.json');
    fs.mkdirSync(path.dirname(ocPath), { recursive: true });
    fs.writeFileSync(ocPath, JSON.stringify({ model: 'claude' }), 'utf-8');

    // Initial detection: all 4 detected, none installed
    const before = listGatewayClients(endpoint, token, true, tmpHome);
    assert.equal(before.length, 8);
    const qoderBefore = before.find((c) => c.id === 'qoder');
    assert.equal(qoderBefore?.detected, true);
    assert.equal(qoderBefore?.installed, false);
    assert.equal(qoderBefore?.connectionState, 'not_installed');
    assert.equal(qoderBefore?.otherServerCount, 1);

    // Inject into Qoder, Codex, Gemini, OpenCode
    for (const id of ['qoder', 'codex', 'gemini', 'opencode']) {
      const res = injectGatewayToClient(id, endpoint, token, true, tmpHome);
      assert.equal(res.ok, true, `inject ${id} failed: ${res.error}`);
      assert.equal(res.client?.installed, true);
      assert.equal(res.client?.urlMatches, true);
      assert.equal(res.client?.tokenMatches, true);
      assert.equal(res.client?.connectionState, 'ready');
    }

    // Verify format specifics & preserved fields
    const qoderJson = JSON.parse(fs.readFileSync(qoderPath, 'utf-8'));
    assert.equal(qoderJson.theme, 'dark');
    assert.ok(qoderJson.mcpServers.keep_me);
    assert.equal(qoderJson.mcpServers.servicedeck.url, endpoint);
    assert.equal(qoderJson.mcpServers.servicedeck.headers.Authorization, `Bearer ${token}`);

    const geminiJson = JSON.parse(fs.readFileSync(geminiPath, 'utf-8'));
    assert.equal(geminiJson.selectedAuthType, 'oauth');
    assert.equal(geminiJson.mcpServers.servicedeck.httpUrl, endpoint);

    const ocJson = JSON.parse(fs.readFileSync(ocPath, 'utf-8'));
    assert.equal(ocJson.model, 'claude');
    assert.equal(ocJson.mcp.servicedeck.type, 'remote');
    assert.equal(ocJson.mcp.servicedeck.url, endpoint);

    // Token rotation -> needs_update; gateway disabled -> gateway_disabled
    const rotated = listGatewayClients(endpoint, 'tok-new-999', true, tmpHome);
    assert.equal(rotated.find((c) => c.id === 'qoder')?.connectionState, 'needs_update');
    assert.equal(rotated.find((c) => c.id === 'qoder')?.tokenMatches, false);

    const disabledGw = listGatewayClients(endpoint, token, false, tmpHome);
    assert.equal(disabledGw.find((c) => c.id === 'codex')?.connectionState, 'gateway_disabled');

    // Remove from Qoder & Codex -> preserves unrelated settings & other MCPs
    const rmQoder = removeGatewayFromClient('qoder', endpoint, token, true, tmpHome);
    assert.equal(rmQoder.ok, true);
    assert.equal(rmQoder.client?.installed, false);
    assert.equal(rmQoder.client?.otherServerCount, 1);
    const qoderAfter = JSON.parse(fs.readFileSync(qoderPath, 'utf-8'));
    assert.equal(qoderAfter.theme, 'dark');
    assert.ok(qoderAfter.mcpServers.keep_me);
    assert.equal(qoderAfter.mcpServers.servicedeck, undefined);

    const rmCodex = removeGatewayFromClient('codex', endpoint, token, true, tmpHome);
    assert.equal(rmCodex.ok, true);
    assert.equal(rmCodex.client?.installed, false);
    const codexRaw = fs.readFileSync(codexPath, 'utf-8');
    assert.ok(codexRaw.includes('model = "gpt-5"'));
    assert.ok(codexRaw.includes('[mcp_servers.node_repl]'));
    assert.ok(!codexRaw.includes('servicedeck'));
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('McpGatewayManager tools/list returns within bounded time even if one upstream hangs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-mcpgw-hang-'));
  const hangScript = path.join(tmpDir, 'hang-mcp.mjs');
  fs.writeFileSync(hangScript, 'setInterval(() => {}, 60000);\n', 'utf-8');

  const gw = new McpGatewayManager(() => 19527);
  try {
    const started = Date.now();
    const tools = await gw.listAggregatedToolDefs([
      {
        id: 'srv-hang-1',
        name: 'hanging_mcp',
        transport: 'stdio',
        enabled: true,
        command: process.execPath,
        args: [hangScript],
      },
    ]);
    const elapsed = Date.now() - started;
    assert.deepEqual(tools, []);
    assert.ok(elapsed < 7000, `Expected bounded tools/list wait (<7s), got ${elapsed}ms`);
  } finally {
    gw.shutdownAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('McpGatewayManager enriches query tool description and maps -32602/-32603 SQL errors to standard isError tool results', async () => {
  const guidance =
    'Use describe_table if column names are unknown.';

  // 1. Direct formatter check (enriches query, deduplicates, leaves non-query untouched)
  assert.equal(
    formatExposedToolDescription('mysql', {
      name: 'query',
      exposedName: 'mysql__query',
      description: 'Execute SQL.',
    }, true),
    `[mysql] Execute SQL. ${guidance}`
  );
  assert.equal(
    formatExposedToolDescription('mysql', {
      name: 'query',
      exposedName: 'mysql__query',
      description: `Execute SQL. ${guidance}`,
    }, true),
    `[mysql] Execute SQL. ${guidance}`
  );
  assert.equal(
    formatExposedToolDescription('mysql', {
      name: 'describe_table',
      exposedName: 'mysql__describe_table',
      description: 'Inspect schema.',
    }, true),
    '[mysql] Inspect schema.'
  );

  // 2. End-to-end Stdio upstream: query description enrichment + -32602/-32603 converted to isError without killing session
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-mcpgw-sql-'));
  const mockSqlScript = path.join(tmpDir, 'mock-sql-mcp.mjs');
  fs.writeFileSync(
    mockSqlScript,
    `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, terminal: false });
let callCount = 0;
rl.on('line', (line) => {
  const t = line.trim();
  if (!t) return;
  const msg = JSON.parse(t);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock-sql', version: '1.0' } } }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [
      { name: 'query', description: 'Run a read-only SQL query.', inputSchema: { type: 'object', properties: { sql: { type: 'string' } } } },
      { name: 'describe_table', description: 'Describe a table.', inputSchema: { type: 'object', properties: { table: { type: 'string' } } } }
    ] } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    callCount += 1;
    const sql = String(msg.params?.arguments?.sql || '');
    if (/^SHOW\\b/i.test(sql)) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Only SELECT queries are permitted' } }) + '\\n');
    } else if (sql.includes('bad_col')) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: "Unknown column 'bad_col' in 'field list'" } }) + '\\n');
    } else if (sql === 'PROTOCOL_ERR') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } }) + '\\n');
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'ok:pid=' + process.pid + ':calls=' + callCount }] } }) + '\\n');
    }
  }
});
`,
    'utf-8'
  );

  // 3. End-to-end HTTP upstream: -32602/-32603 converted to isError without retrying or resetting session
  let httpToolCalls = 0;
  const httpServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
    });
    req.on('end', () => {
      const msg = JSON.parse(raw || '{}');
      res.setHeader('Content-Type', 'application/json');
      if (msg.method === 'initialize') {
        res.setHeader('Mcp-Session-Id', 'sess-sql-1');
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } } }));
      } else if (msg.method === 'notifications/initialized') {
        res.end(JSON.stringify({}));
      } else if (msg.method === 'tools/list') {
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { tools: [{ name: 'query', description: 'HTTP SQL query.' }] },
        }));
      } else if (msg.method === 'tools/call') {
        httpToolCalls += 1;
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32603, message: "Unknown column 'missing_col' in 'where clause'" },
        }));
      } else {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
      }
    });
  });

  const gw = new McpGatewayManager(() => 19527);
  try {
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const addr = httpServer.address();
    const httpUrl = `http://127.0.0.1:${addr.port}/mcp`;

    const servers = [
      {
        id: 'srv-sql-stdio',
        name: 'mysql_local',
        transport: 'stdio',
        enabled: true,
        command: process.execPath,
        args: [mockSqlScript],
      },
      {
        id: 'srv-sql-http',
        name: 'mysql_http',
        transport: 'http',
        enabled: true,
        url: httpUrl,
      },
    ];

    const defs = await gw.listAggregatedToolDefs(servers);
    const stdioQuery = defs.find((d) => d.name === 'mysql_local__query');
    const stdioDesc = defs.find((d) => d.name === 'mysql_local__describe_table');
    const httpQuery = defs.find((d) => d.name === 'mysql_http__query');
    assert.ok(stdioQuery?.description.includes(guidance));
    assert.equal(httpQuery?.description.includes(guidance), false);
    assert.ok(!stdioDesc?.description.includes(guidance));

    // Stdio -32602 -> standard tool error, NOT "协议错误"
    const limited = servers.map(server => ({ ...server, enabledTools: ['query'] }));
    const visible = await gw.listAggregatedToolDefs(limited);
    assert.ok(visible.every(tool => !tool.name.endsWith('__describe_table') && !tool.description.includes(guidance)));
    await assert.rejects(() => gw.callUpstreamTool(limited, 'mysql_local__describe_table', {}), /未找到/);
    assert.equal((await gw.listAggregatedToolDefs(servers.map(s => ({ ...s, enabledTools: [] })))).length, 0);
    const resInvalid = await gw.callUpstreamTool(servers, 'mysql_local__query', { sql: 'SHOW TABLES' });
    assert.equal(resInvalid.isError, true);
    assert.equal(resInvalid.content[0].text, 'Only SELECT queries are permitted');
    assert.ok(!resInvalid.content[0].text.includes('协议错误'));

    // Stdio -32603 -> standard tool error, NOT "协议错误"
    const resSqlErr = await gw.callUpstreamTool(servers, 'mysql_local__query', { sql: 'SELECT bad_col FROM users' });
    assert.equal(resSqlErr.isError, true);
    assert.equal(resSqlErr.content[0].text, "Unknown column 'bad_col' in 'field list'");
    assert.ok(!resSqlErr.content[0].text.includes('协议错误'));

    // Subprocess remained alive across both errors (calls === 3)
    const resOk = await gw.callUpstreamTool(servers, 'mysql_local__query', { sql: 'SELECT 1' });
    assert.equal(resOk.isError, false);
    assert.match(resOk.content[0].text, /:calls=3$/);

    // Non-SQL JSON-RPC error (-32601) still rejects as protocol error
    await assert.rejects(
      () => gw.callUpstreamTool(servers, 'mysql_local__query', { sql: 'PROTOCOL_ERR' }),
      /上游 MCP 返回协议错误/
    );

    // HTTP -32603 -> standard tool error with NO duplicate retry (httpToolCalls === 1)
    const httpErr = await gw.callUpstreamTool(servers, 'mysql_http__query', { sql: 'SELECT missing_col FROM t' });
    assert.equal(httpErr.isError, true);
    assert.equal(httpErr.content[0].text, "Unknown column 'missing_col' in 'where clause'");
    assert.ok(!httpErr.content[0].text.includes('协议错误'));
    assert.equal(httpToolCalls, 1, 'HTTP SQL tool error must not trigger session reset/retry');
  } finally {
    gw.shutdownAll();
    await new Promise((resolve) => httpServer.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Node storage loadConfigDetailed preserves aiCli, mcpHub, and npmRegistry across reload and unrelated saves', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-cfg-persist-'));
  try {
    const initial = createEmptyConfig();
    initial.runtimeStorageDir = path.join(tmpDir, 'runtimes');
    initial.aiCli = {
      provider: 'codex',
      command: 'codex',
      extraArgs: '--full-auto',
      timeoutSec: 150,
    };
    initial.mcpHub = {
      servers: [
        {
          id: 'hub-srv-1',
          name: 'sqlite_local',
          transport: 'stdio',
          enabled: true,
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-sqlite'],
        },
      ],
      enabledClientIds: ['cursor', 'codex'],
    };
    initial.npmRegistry = 'https://registry.npmmirror.com';
    saveConfig(initial, tmpDir);

    // 1. Reload from disk -> all three settings must be preserved
    const loaded1 = loadConfigDetailed(tmpDir);
    assert.equal(loaded1.warning, null);
    assert.deepEqual(loaded1.config.aiCli, initial.aiCli);
    assert.deepEqual(loaded1.config.mcpHub, initial.mcpHub);
    assert.equal(loaded1.config.npmRegistry, 'https://registry.npmmirror.com');

    // 2. Modify an unrelated setting and save again -> must not wipe aiCli / mcpHub / npmRegistry
    loaded1.config.recentScanPaths = ['D:\\DemoWorkspace'];
    saveConfig(loaded1.config, tmpDir);

    const loaded2 = loadConfigDetailed(tmpDir);
    assert.equal(loaded2.warning, null);
    assert.deepEqual(loaded2.config.recentScanPaths, ['D:\\DemoWorkspace']);
    assert.deepEqual(loaded2.config.aiCli, initial.aiCli);
    assert.deepEqual(loaded2.config.mcpHub, initial.mcpHub);
    assert.equal(loaded2.config.npmRegistry, 'https://registry.npmmirror.com');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('commitConfigSecretsWithSave defers vault credential deletion until disk persistence succeeds', async () => {
  const vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-secrets-tx-'));
  try {
    const committed = createEmptyConfig();
    committed.services.push({
      id: 'svc-tx-1',
      name: 'billing-api',
      type: 'node',
      cwd: vaultDir,
      command: 'node app.js',
      vars: [{ key: 'STRIPE_KEY', value: 'sk_live_中文_998877', enabled: true, secret: true }],
      envGroupIds: [],
      presets: [],
      createdAt: 1,
      updatedAt: 1,
    });

    await commitConfigSecretsWithSave(committed, (cfg) => saveConfig(cfg, vaultDir), vaultDir, null);
    const origRef = committed.services[0].vars[0].secretRef;
    assert.ok(origRef);
    assert.equal(getSecret(origRef, vaultDir), 'sk_live_中文_998877');

    // 1. Unseal secret, but simulate disk write failure -> credential MUST remain intact in vault
    const unsealDraft = structuredClone(committed);
    unsealDraft.services[0].vars[0].secret = false;
    unsealDraft.services[0].vars[0].value = SECRET_MASK;
    await assert.rejects(
      () =>
        commitConfigSecretsWithSave(
          unsealDraft,
          () => {
            throw new Error('ENOSPC: simulated disk full');
          },
          vaultDir,
          committed
        ),
      /ENOSPC/
    );
    assert.equal(
      getSecret(origRef, vaultDir),
      'sk_live_中文_998877',
      'Vault credential must survive failed config save when unsealing'
    );

    // 2. Rotate secret value, but simulate disk write failure -> old ref untouched, new ref rolled back
    const rotateDraft = structuredClone(committed);
    rotateDraft.services[0].vars[0].value = 'sk_live_rotated_new';
    await assert.rejects(
      () =>
        commitConfigSecretsWithSave(
          rotateDraft,
          () => {
            throw new Error('EACCES: simulated write lock');
          },
          vaultDir,
          committed
        ),
      /EACCES/
    );
    const failedNewRef = rotateDraft.services[0].vars[0].secretRef;
    assert.notEqual(failedNewRef, origRef);
    assert.equal(getSecret(failedNewRef, vaultDir), undefined);
    assert.equal(getSecret(origRef, vaultDir), 'sk_live_中文_998877');

    // 3. Unseal succeeds on retry -> obsolete ref is now deleted from vault
    const retryUnseal = structuredClone(committed);
    retryUnseal.services[0].vars[0].secret = false;
    retryUnseal.services[0].vars[0].value = SECRET_MASK;
    await commitConfigSecretsWithSave(
      retryUnseal,
      (cfg) => saveConfig(cfg, vaultDir),
      vaultDir,
      committed
    );
    assert.equal(retryUnseal.services[0].vars[0].value, 'sk_live_中文_998877');
    assert.equal(getSecret(origRef, vaultDir), undefined);
  } finally {
    fs.rmSync(vaultDir, { recursive: true, force: true });
  }
});

test('StreamTextDecoder preserves GB18030 multi-byte characters across 8 KiB chunk boundaries', () => {
  // Exact boundary reproduction: 8191 ASCII 'A' + GB18030 "不\n" ([0xb2, 0xbb, 0x0a])
  const rawBu = Buffer.concat([Buffer.alloc(8191, 0x41), Buffer.from([0xb2, 0xbb, 0x0a])]);
  const expectedBu = `${'A'.repeat(8191)}不\n`;
  for (const cut of [8190, 8191, 8192, 8193]) {
    const dec = new StreamTextDecoder();
    const out = dec.push(rawBu.subarray(0, cut)) + dec.push(rawBu.subarray(cut)) + dec.finish();
    assert.equal(out, expectedBu, `GB18030 "不" corrupted at cut=${cut}`);
  }

  // Long GB18030 line ending with "毛\n" ([0xc3, 0xab], which is also valid UTF-8 "ë")
  // Prefix: 2048 * "测试" ([0xb2, 0xe2, 0xca, 0xd4]) = 8192 bytes
  const ceShi = Buffer.from([0xb2, 0xe2, 0xca, 0xd4]);
  const prefixBuf = Buffer.concat(Array.from({ length: 2048 }, () => ceShi));
  const fullMaoBuf = Buffer.concat([prefixBuf, Buffer.from([0xc3, 0xab, 0x0a])]);
  const splitBetweenMao = fullMaoBuf.length - 2; // split right between 0xc3 and 0xab
  const decMao = new StreamTextDecoder();
  const outMao =
    decMao.push(fullMaoBuf.subarray(0, splitBetweenMao)) +
    decMao.push(fullMaoBuf.subarray(splitBetweenMao)) +
    decMao.finish();
  assert.equal(outMao, `${'测试'.repeat(2048)}毛\n`);

  // 4-byte GB18030 sequence ("😀" = [0x94, 0x39, 0xfc, 0x36]) split across 8192 boundary
  const rawEmojiGb = Buffer.concat([
    Buffer.alloc(8191, 0x42),
    Buffer.from([0x94, 0x39, 0xfc, 0x36, 0x0a]),
  ]);
  const expectedEmoji = decodeTextBytes(rawEmojiGb);
  for (const cut of [8191, 8192, 8193, 8194]) {
    const dec = new StreamTextDecoder();
    const out =
      dec.push(rawEmojiGb.subarray(0, cut)) + dec.push(rawEmojiGb.subarray(cut)) + dec.finish();
    assert.equal(out, expectedEmoji, `4-byte GB18030 corrupted at cut=${cut}`);
  }
});

test('ProcessManager.startGroup enforces dependsOn readiness order in parallel mode and blocks downstreams on failure', async () => {
  // 1. Cycle breaking check
  const sanitized = sanitizeGroupDependencies([
    { serviceId: 'a', dependsOn: ['a', 'unknown', 'b'] },
    { serviceId: 'b', dependsOn: ['c'] },
    { serviceId: 'c', dependsOn: ['a'] },
  ]);
  assert.deepEqual(sanitized.get('a'), ['b']);
  assert.deepEqual(sanitized.get('b'), ['c']);
  assert.deepEqual(sanitized.get('c'), []);

  // 2. Ready ordering: api depends on db (even when api is listed first in parallel mode)
  const events = [];
  const states1 = new Map([
    ['api', 'stopped'],
    ['db', 'stopped'],
    ['worker', 'stopped'],
  ]);
  const mockPm1 = {
    activeGroups: new Map(),
    getRuntime: (id) => ({ serviceId: id, status: states1.get(id) || 'stopped', detectedUrls: [], errorCount: 0, warnCount: 0, logCount: 0 }),
    startService: async (svc) => {
      events.push(`start:${svc.id}`);
      states1.set(svc.id, 'starting');
    },
    waitForServiceReady: async (id) => {
      await new Promise((r) => setTimeout(r, id === 'db' ? 40 : 5));
      states1.set(id, 'running');
      events.push(`ready:${id}`);
    },
  };

  const cfg = {
    ...createEmptyConfig(),
    services: [
      { id: 'api', name: 'API', type: 'node', cwd: '.', command: 'node api.js', vars: [], envGroupIds: [], presets: [], createdAt: 1, updatedAt: 1 },
      { id: 'db', name: 'DB', type: 'custom', cwd: '.', command: 'db', vars: [], envGroupIds: [], presets: [], createdAt: 1, updatedAt: 1 },
      { id: 'worker', name: 'Worker', type: 'node', cwd: '.', command: 'node w.js', vars: [], envGroupIds: [], presets: [], createdAt: 1, updatedAt: 1 },
    ],
  };

  await ProcessManager.prototype.startGroup.call(
    mockPm1,
    {
      id: 'g1',
      name: 'Parallel DAG',
      launchMode: 'parallel',
      items: [
        { serviceId: 'api', dependsOn: ['db'] },
        { serviceId: 'db' },
        { serviceId: 'worker' },
      ],
    },
    cfg
  );

  assert.ok(events.indexOf('ready:db') !== -1);
  assert.ok(
    events.indexOf('ready:db') < events.indexOf('start:api'),
    `Expected api to start only AFTER db is ready, got events=${JSON.stringify(events)}`
  );
  assert.ok(events.includes('start:worker'));

  // 3. Upstream failure blocks downstream & transitive downstream while independent branch continues
  const started2 = [];
  const logs2 = [];
  const states2 = new Map([
    ['db', 'stopped'],
    ['api', 'stopped'],
    ['web', 'stopped'],
    ['worker', 'stopped'],
  ]);
  const mockPm2 = {
    activeGroups: new Map(),
    runtimes: new Map(),
    onStatusChange: () => {},
    pushLog: (sid, msg) => logs2.push({ sid, msg }),
    getRuntime: (id) => ({ serviceId: id, status: states2.get(id) || 'stopped', detectedUrls: [], errorCount: 0, warnCount: 0, logCount: 0 }),
    startService: async (svc) => {
      started2.push(svc.id);
      states2.set(svc.id, svc.id === 'db' ? 'starting' : 'running');
    },
    waitForServiceReady: async (id) => {
      if (id === 'db') {
        states2.set('db', 'error'); // crash during startup
      }
    },
  };

  await ProcessManager.prototype.startGroup.call(
    mockPm2,
    {
      id: 'g2',
      name: 'Failure Blocking DAG',
      launchMode: 'parallel',
      items: [
        { serviceId: 'web', dependsOn: ['api'] },
        { serviceId: 'api', dependsOn: ['db'] },
        { serviceId: 'db' },
        { serviceId: 'worker' },
      ],
    },
    {
      ...cfg,
      services: [
        ...cfg.services,
        { id: 'web', name: 'Web', type: 'node', cwd: '.', command: 'node web.js', vars: [], envGroupIds: [], presets: [], createdAt: 1, updatedAt: 1 },
      ],
    }
  );

  assert.ok(started2.includes('db'));
  assert.ok(started2.includes('worker'), 'Independent service must still start');
  assert.ok(!started2.includes('api'), 'Direct dependent must be blocked when upstream fails');
  assert.ok(!started2.includes('web'), 'Transitive dependent must also be blocked');
  assert.ok(
    logs2.some((l) => l.sid === 'api' && l.msg.includes('编排阻塞')),
    'Blocked downstream service must log clear blocking reason'
  );
  assert.ok(
    !logs2.some((l) => l.sid === 'api' && l.msg.includes('上游依赖已满足')),
    'Blocked downstream service must NOT log satisfied message'
  );
});

test('Updater enforces PE + SHA-256 verification and setup PowerShell script gates execution on SHA-256', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-updater-test-'));
  try {
    const buildDummyPe = (tag) => {
      const hdr = Buffer.alloc(128, 0);
      hdr[0] = 0x4d; // 'M'
      hdr[1] = 0x5a; // 'Z'
      hdr.writeUInt32LE(0x40, 0x3c);
      hdr[0x40] = 0x50; // 'P'
      hdr[0x41] = 0x45; // 'E'
      return Buffer.concat([hdr, Buffer.from(tag, 'utf-8')]);
    };

    const setupBytes = buildDummyPe('ServiceDeck-Tauri-Setup-2.20.6-verified');
    const setupExe = path.join(tmpDir, 'ServiceDeck-Tauri-Setup-2.20.6.exe');
    fs.writeFileSync(setupExe, setupBytes);

    const setupSha = computeFileSha256Sync(setupExe);
    assert.equal(normalizeSha256Digest(`sha256:${setupSha.toUpperCase()}`), setupSha);

    const manifest = parseSha256SumsManifest(`${setupSha}  *ServiceDeck-Tauri-Setup-2.20.6.exe\n`);
    assert.equal(manifest.get('ServiceDeck-Tauri-Setup-2.20.6.exe'), setupSha);

    // 1. verifyUpdateExe strict checks
    assert.throws(() => verifyUpdateExe(setupExe, 0, setupSha), /预期文件大小/);
    assert.throws(() => verifyUpdateExe(setupExe, setupBytes.length, undefined), /SHA-256/);
    assert.throws(() => verifyUpdateExe(setupExe, setupBytes.length, '0'.repeat(64)), /完整性校验失败/);
    assert.equal(verifyUpdateExe(setupExe, setupBytes.length, `sha256:${setupSha}`), setupSha);

    if (process.platform === 'win32') {
      const markerFile = path.join(tmpDir, 'verified.marker');
      const psEnv = {
        ...process.env,
        SERVICEDECK_UPDATER_NO_LAUNCH: '1',
        SERVICEDECK_UPDATER_KEEP_SCRIPT: '0',
        SERVICEDECK_UPDATER_MARKER_FILE: markerFile,
      };

      // 2a. Tampered setupExe (hash mismatch) -> must NOT pass verification gate
      const badScriptPath = path.join(tmpDir, 'apply-setup-bad.ps1');
      fs.writeFileSync(
        badScriptPath,
        buildSetupUpdatePsScript({
          oldPid: 999999,
          setupExe,
          expectedSize: setupBytes.length,
          expectedSha256: 'f'.repeat(64),
        }),
        'utf-8'
      );
      execFileSync(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', badScriptPath],
        { env: psEnv, stdio: 'ignore', timeout: 15000 }
      );
      assert.equal(fs.existsSync(markerFile), false, 'Tampered installer must not pass SHA-256 gate');

      // 2b. Verified setupExe (exact size + SHA-256) -> passes .NET SHA-256 gate
      const okScriptPath = path.join(tmpDir, 'apply-setup-ok.ps1');
      fs.writeFileSync(
        okScriptPath,
        buildSetupUpdatePsScript({
          oldPid: 999999,
          setupExe,
          expectedSize: setupBytes.length,
          expectedSha256: setupSha,
        }),
        'utf-8'
      );
      execFileSync(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', okScriptPath],
        { env: psEnv, stdio: 'ignore', timeout: 15000 }
      );
      assert.equal(fs.existsSync(markerFile), true, 'Verified installer must pass SHA-256 gate');
      assert.equal(fs.readFileSync(markerFile, 'utf-8').trim(), 'VERIFIED');
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('group log tails preserve time and ID order across services and clock changes', () => {
  const log = (id, ts, serviceId) => ({ ...mkEntry(id, 'stdout', 'INFO', String(id)), ts, serviceId });
  const sources = [
    [log(1, 12, 'frontend'), log(3, 15, 'frontend'), log(5, 11, 'frontend')],
    [],
    [log(2, 12, 'api'), log(4, 13, 'api'), log(6, 15, 'api')],
    [log(7, 14, 'worker')],
  ];
  const all = sources.flat().sort((a, b) => a.ts - b.ts || a.id - b.id);
  assert.deepEqual(mergeGroupLogTail(sources, 4), all.slice(-4));
  assert.deepEqual(mergeGroupLogTail(sources, 15), all);
  assert.deepEqual(sources[0].map(({ id }) => id), [1, 3, 5]);
  assert.deepEqual(mergeGroupLogTail([], 10), []);
});

test('mergeLogEntries and ProcessManager.getLogsSince deduplicate and backfill reconnect gaps', () => {
  // 1. Out-of-order & overlapping WS + HTTP backfill batches merge cleanly without duplicates
  const existing = [mkEntry(1, 'stdout', 'INFO', 'boot 1'), mkEntry(2, 'stdout', 'INFO', 'boot 2'), mkEntry(5, 'stdout', 'INFO', 'live 5')];
  const backfilled = [mkEntry(2, 'stdout', 'INFO', 'boot 2'), mkEntry(3, 'stdout', 'INFO', 'missed 3'), mkEntry(4, 'stdout', 'INFO', 'missed 4')];
  const merged = mergeLogEntries(existing, backfilled, false);
  assert.deepEqual(
    merged.map((e) => e.id),
    [1, 2, 3, 4, 5]
  );

  // Reset replaces stale pre-clear history
  const afterReset = mergeLogEntries(merged, [mkEntry(10, 'stdout', 'INFO', 'fresh 10')], true);
  assert.deepEqual(
    afterReset.map((e) => e.id),
    [10]
  );

  // 2. ProcessManager.getLogsSince incremental delta & clear reset detection
  const pm = new ProcessManager({
    onStatusChange: () => {},
    onLogsBatch: () => {},
    onLogsCleared: () => {},
  });
  try {
    pm.appendExternalLog('svc-gap', 'alpha', 'stdout');
    pm.appendExternalLog('svc-gap', 'beta', 'stdout');
    pm.appendExternalLog('svc-gap', 'gamma', 'stdout');
    const full = pm.getLogsSince('svc-gap');
    assert.equal(full.reset, false);
    assert.equal(full.entries.length, 3);

    const anchor = full.entries[0].id;
    const delta = pm.getLogsSince('svc-gap', { afterId: anchor });
    assert.equal(delta.reset, false);
    assert.deepEqual(
      delta.entries.map((e) => e.plain),
      ['beta', 'gamma']
    );

    pm.clearLogs('svc-gap');
    pm.appendExternalLog('svc-gap', 'post-clear', 'stdout');
    const postClear = pm.getLogsSince('svc-gap', { afterId: anchor });
    assert.equal(postClear.reset, true);
    assert.deepEqual(
      postClear.entries.map((e) => e.plain),
      ['post-clear']
    );
  } finally {
    pm.dispose();
  }
});

test('LiveLogStore notifies sibling subscribers even if another reader flushes pending logs early', () => {
  const store = new LiveLogStore();
  let sub1Notified = 0;
  let sub2Notified = 0;
  try {
    const u1 = store.subscribe(['svc-1'], () => { sub1Notified += 1; });
    const u2 = store.subscribe(['svc-1'], () => { sub2Notified += 1; });

    store.receive('svc-1', [mkEntry(1, 'stdout', 'INFO', 'line-1')]);
    // Consumer 1 reads snapshot before scheduled flush commits pending batch
    assert.deepEqual(store.get('svc-1').map((e) => e.id), [1]);

    // Scheduled flush must still notify Consumer 2
    store.flush();
    assert.equal(sub1Notified, 1);
    assert.equal(sub2Notified, 1);
    assert.deepEqual(store.get('svc-1').map((e) => e.id), [1]);

    u1();
    u2();
  } finally {
    store.dispose();
  }
});

test('LiveLogStore queues concurrent resync with safe cursor so gaps are never permanently dropped', async () => {
  const store = new LiveLogStore();
  try {
    const requestedAfterIds = [];
    let releaseFirst;
    const firstGate = new Promise((r) => { releaseFirst = r; });

    const fetcher = async (afterId) => {
      requestedAfterIds.push(afterId);
      if (requestedAfterIds.length === 1) {
        await firstGate;
        return {
          entries: [
            mkEntry(1, 'stdout', 'INFO', 'line-1'),
            mkEntry(2, 'stdout', 'INFO', 'line-2'),
          ],
          reset: false,
        };
      }
      const serverLogs = [
        mkEntry(1, 'stdout', 'INFO', 'line-1'),
        mkEntry(2, 'stdout', 'INFO', 'line-2'),
        mkEntry(3, 'stdout', 'INFO', 'missed-3'),
        mkEntry(4, 'stdout', 'INFO', 'live-4'),
      ];
      return {
        entries: afterId === undefined ? serverLogs : serverLogs.filter((e) => e.id > afterId),
        reset: false,
      };
    };

    // 1. Initial full fetch is in flight
    const p1 = store.syncHistory('svc-1', fetcher);
    // 2. Mid-stream resync arrives while fetch 1 is still in flight (log 3 dropped)
    store.flush(true);
    const p2 = store.syncHistory('svc-1', fetcher, { incremental: true });
    assert.equal(await p2, 'queued');
    // 3. Live log 4 arrives and flushes before fetch 1 resolves
    store.receive('svc-1', [mkEntry(4, 'stdout', 'INFO', 'live-4')]);
    store.flush(true);
    // 4. Release fetch 1 -> follow-up must backfill from cursor 2 (not 4!) and recover log 3
    releaseFirst();
    assert.equal(await p1, 'ok');

    assert.deepEqual(requestedAfterIds, [undefined, 2]);
    assert.deepEqual(
      store.get('svc-1').map((e) => e.id),
      [1, 2, 3, 4]
    );
  } finally {
    store.dispose();
  }
});

test('MCP diagnose_service omits raw log excerpts by default and enforces UTF-8 byte budget when enabled', async () => {
  const serviceId = 'svc-mcp-diag';
  const cfg = createEmptyConfig();
  cfg.mcp = { enabled: true, mode: 'full', modeConfirmedByUser: true };
  cfg.services.push({
    id: serviceId,
    name: 'diag-fixture',
    type: 'node',
    cwd: os.tmpdir(),
    command: 'node app.js',
    presets: [],
    vars: [],
  });
  const logs = Array.from({ length: 12 }, (_, idx) => {
    const id = idx + 1;
    const plain =
      id === 12
        ? `Caused by: java.lang.IllegalStateException: 报错详情 ${'中文错误日志'.repeat(90)}`
        : `Error line ${id}: ${'异常上下文数据'.repeat(90)}`;
    return {
      id,
      serviceId,
      ts: 1_760_000_000_000 + id,
      stream: 'stderr',
      level: 'ERROR',
      raw: plain,
      plain,
    };
  });
  const runtime = {
    serviceId,
    status: 'error',
    exitCode: 1,
    detectedUrls: [],
    errorCount: 12,
    warnCount: 0,
    logCount: 12,
    lastError: '最后错误 '.repeat(200),
  };
  const fakePm = {
    getRuntime: () => runtime,
    getLogs: () => logs,
    getAllRuntimes: () => ({ [serviceId]: runtime }),
  };

  const controller = createMcpController({
    getConfig: () => cfg,
    commitConfig: async (fn) => fn(cfg),
    pm: fakePm,
    getPort: () => 19527,
    getAuthToken: () => 'test-token',
  });

  async function callDiag(args) {
    let payload = null;
    const req = {
      headers: {},
      body: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'diagnose_service', arguments: { service: serviceId, ...args } },
      },
    };
    const res = {
      setHeader() { return this; },
      status() { return this; },
      json(body) { payload = body; return this; },
    };
    await controller.handlePost(req, res);
    const text = payload.result.content[0].text;
    return { text, bytes: Buffer.byteLength(text, 'utf8'), parsed: JSON.parse(text) };
  }

  const compact = await callDiag({});
  assert.ok(compact.bytes < 2500, `Default diagnosis should be compact, got ${compact.bytes} bytes`);
  assert.equal('copyText' in compact.parsed.diagnosis, false);
  assert.equal('recentErrorLogs' in compact.parsed, false);
  assert.equal(compact.parsed.diagnosis.entryId, 12);
  assert.deepEqual(compact.parsed.recentErrorLogIds, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.ok(Buffer.byteLength(compact.parsed.lastError, 'utf8') <= 512);

  const bounded = await callDiag({ includeLogExcerpt: true, maxBytes: 1024 });
  assert.equal(typeof bounded.parsed.diagnosis.copyText, 'string');
  assert.ok(bounded.parsed.diagnosis.copyText.length > 0);
  assert.ok(Array.isArray(bounded.parsed.recentErrorLogs) && bounded.parsed.recentErrorLogs.length > 0);
  const excerptBytes =
    Buffer.byteLength(bounded.parsed.diagnosis.copyText, 'utf8') +
    Buffer.byteLength(bounded.parsed.recentErrorLogs.join('\n'), 'utf8');
  assert.ok(excerptBytes <= 1024, `Expected excerpt budget <= 1024, got ${excerptBytes}`);
  assert.ok(!bounded.text.includes('\uFFFD'), 'UTF-8 clipping must not produce replacement chars');
});

test('LiveLogStore attach/detach lifecycle survives React StrictMode unmount-remount', async () => {
  const store = new LiveLogStore();

  // Mount 1 -> simulated StrictMode unmount -> Mount 2 on the SAME store instance
  const detach1 = store.attach();
  detach1();
  const detach2 = store.attach();

  try {
    let notifications = 0;
    const unsub = store.subscribe(['svc-strict'], () => {
      notifications += 1;
    });

    let fetchCount = 0;
    const outcome = await store.syncHistory('svc-strict', async () => {
      fetchCount += 1;
      return {
        entries: [mkEntry(1, 'stdout', 'INFO', 'history-line-1')],
        reset: false,
      };
    });
    assert.equal(outcome, 'ok', 'syncHistory must succeed after StrictMode remount');
    assert.equal(fetchCount, 1, 'history fetcher must be invoked once');

    store.receive('svc-strict', [mkEntry(2, 'stdout', 'INFO', 'live-line-2')]);
    await new Promise((r) => setTimeout(r, 150));

    assert.ok(notifications >= 1, 'subscribers must receive flush notifications after remount');
    const entries = store.get('svc-strict');
    assert.deepEqual(
      entries.map((e) => e.id),
      [1, 2]
    );
    unsub();
  } finally {
    detach2();
  }

  // Explicit dispose still disables sync until re-attached
  store.dispose();
  const staleOutcome = await store.syncHistory('svc-strict', async () => ({ entries: [] }));
  assert.equal(staleOutcome, 'stale');
});

test('LogRingBuffer maintains O(1) ring semantics, byte cap, and O(log N) cursor queries', () => {
  const ring = new LogRingBuffer(10_000);
  for (let i = 1; i <= 15_000; i++) {
    ring.push(mkEntry(i, 'stdout', 'INFO', `ring-line-${i}`));
  }
  assert.equal(ring.length, 10_000);
  assert.equal(ring.hasEvicted, true);
  assert.equal(ring.at(0)?.id, 5001);
  assert.equal(ring.last()?.id, 15_000);

  const tail = ring.toArray(5);
  assert.deepEqual(
    tail.map((e) => e.id),
    [14996, 14997, 14998, 14999, 15000]
  );

  // Incremental cursor inside buffer
  const delta = ring.getSince({ afterId: 14997 });
  assert.equal(delta.reset, false);
  assert.deepEqual(
    delta.entries.map((e) => e.id),
    [14998, 14999, 15000]
  );

  // Cursor at very latest ID returns empty without reset
  const upToDate = ring.getSince({ afterId: 15000 });
  assert.equal(upToDate.reset, false);
  assert.equal(upToDate.entries.length, 0);

  // Cursor beyond latest ID triggers reset
  const futureCursor = ring.getSince({ afterId: 20000, limit: 3 });
  assert.equal(futureCursor.reset, true);
  assert.deepEqual(
    futureCursor.entries.map((e) => e.id),
    [14998, 14999, 15000]
  );

  // Cursor evicted due to ring wrap does NOT trigger reset
  const evictedCursor = ring.getSince({ afterId: 100, limit: 2 });
  assert.equal(evictedCursor.reset, false);
  assert.deepEqual(
    evictedCursor.entries.map((e) => e.id),
    [14999, 15000]
  );

  // After clear (non-evicted buffer missing anchor) triggers reset
  ring.clear();
  ring.push(mkEntry(15001, 'stdout', 'INFO', 'after-clear'));
  const afterClear = ring.getSince({ afterId: 14999 });
  assert.equal(afterClear.reset, true);
  assert.deepEqual(
    afterClear.entries.map((e) => e.id),
    [15001]
  );

  // Byte cap evicts older huge lines while always retaining at least the latest entry
  const smallByteRing = new LogRingBuffer(100, 2048);
  const bigLine = 'X'.repeat(400); // ~1728 bytes estimated
  smallByteRing.push(mkEntry(1, 'stdout', 'INFO', bigLine));
  smallByteRing.push(mkEntry(2, 'stdout', 'INFO', bigLine));
  assert.equal(smallByteRing.length, 1);
  assert.equal(smallByteRing.last()?.id, 2);
  assert.equal(smallByteRing.hasEvicted, true);

  // Single oversized entry must be truncated strictly within maxBytes (preserving surrogate pairs)
  const strictSingleRing = new LogRingBuffer(10, 1024);
  const stored = strictSingleRing.push(mkEntry(1, 'stdout', 'INFO', '🚀'.repeat(1000)));
  assert.equal(strictSingleRing.length, 1);
  assert.ok(
    strictSingleRing.byteLength <= 1024,
    `Single oversized entry must stay within 1024 bytes, got ${strictSingleRing.byteLength}`
  );
  assert.ok(stored.plain.includes('[truncated '), `Expected truncation marker: ${stored.plain}`);
  assert.equal(strictSingleRing.last()?.plain, stored.plain);
  // Ensure no lone high surrogate was left at the truncation cut boundary
  const prefix = stored.plain.slice(0, stored.plain.indexOf('... [truncated '));
  if (prefix.length > 0) {
    const lastCode = prefix.charCodeAt(prefix.length - 1);
    assert.ok(!(lastCode >= 0xd800 && lastCode <= 0xdbff), 'Must not split UTF-16 surrogate pair');
  }
});

test('discoverAllRuntimes coalesces concurrent cold scans and keys cache by runtimeStorageDir', async () => {
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'servicedeck-rt-a-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'servicedeck-rt-b-'));
  try {
    invalidateRuntimeCache();
    const before = getRuntimeDiscoveryStats();
    const cfgA = createEmptyConfig();
    cfgA.runtimeStorageDir = dirA;

    const results = await Promise.all(
      Array.from({ length: 8 }, () => discoverAllRuntimes(cfgA, false))
    );
    assert.equal(results.length, 8);
    const afterBurst = getRuntimeDiscoveryStats();
    assert.equal(
      afterBurst.scanCount - before.scanCount,
      1,
      '8 concurrent cold scans on same storageDir must coalesce into exactly 1 scan'
    );
    assert.equal(
      afterBurst.coalescedCount - before.coalescedCount,
      7,
      '7 concurrent callers must join the single in-flight scan'
    );

    // Subsequent call hits warm cache without starting a scan
    await discoverAllRuntimes(cfgA, false);
    const afterHit = getRuntimeDiscoveryStats();
    assert.equal(afterHit.scanCount, afterBurst.scanCount);
    assert.equal(afterHit.cacheHitCount, afterBurst.cacheHitCount + 1);

    // Different storageDir triggers its own scan instead of reusing dirA cache
    const cfgB = createEmptyConfig();
    cfgB.runtimeStorageDir = dirB;
    await discoverAllRuntimes(cfgB, false);
    const afterDirB = getRuntimeDiscoveryStats();
    assert.equal(afterDirB.scanCount, afterBurst.scanCount + 1);
  } finally {
    invalidateRuntimeCache();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test('atomicWriteFile and saveConfigSerialized persist asynchronously without leaving temp files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'servicedeck-async-storage-'));
  try {
    const rawTarget = path.join(dir, 'sample.json');
    await atomicWriteFile(rawTarget, '{"ok":true}\n');
    assert.equal(fs.readFileSync(rawTarget, 'utf-8'), '{"ok":true}\n');

    const cfg1 = createEmptyConfig();
    cfg1.recentScanPaths = ['first'];
    const cfg2 = createEmptyConfig();
    cfg2.recentScanPaths = ['second'];
    const cfg3 = createEmptyConfig();
    cfg3.recentScanPaths = ['final'];

    await Promise.all([
      saveConfigSerialized(cfg1, dir),
      saveConfigSerialized(cfg2, dir),
      saveConfigSerialized(cfg3, dir),
    ]);

    const loaded = loadConfigDetailed(dir);
    assert.equal(loaded.warning, null);
    assert.deepEqual(loaded.config.recentScanPaths, ['final']);
    const leftoverTmp = fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'));
    assert.deepEqual(leftoverTmp, [], 'No .tmp files should remain after atomic writes');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Shared contracts: MCP catalog exposes clean schemas by access mode and Playwright modules match disk', () => {
  const readonlyTools = builtinTools('readonly');
  const fullTools = builtinTools('full');
  assert.equal(readonlyTools.length, 8);
  assert.equal(fullTools.length, 16);
  for (const tool of fullTools) {
    assert.deepEqual(
      Object.keys(tool).sort(),
      ['description', 'inputSchema', 'name'],
      `MCP tool ${tool.name} must not leak internal catalog fields (access/uiDesc)`
    );
  }
  const readonlyNames = new Set(readonlyTools.map((t) => t.name));
  assert.ok(readonlyNames.has('diagnose_service'));
  assert.ok(readonlyNames.has('probe_service_http'));
  assert.ok(!readonlyNames.has('verify_service'));
  assert.ok(!readonlyNames.has('start_service'));

  const pwPairs = [
    ['sd-helpers.mjs', SD_HELPERS_SOURCE],
    ['sd-reporter.mjs', SD_REPORTER_SOURCE],
    ['sd-loader-hooks.mjs', SD_LOADER_HOOKS_SOURCE],
    ['sd-register.mjs', SD_REGISTER_SOURCE],
    ['sd-auth-capture.mjs', SD_AUTH_CAPTURE_SCRIPT],
  ];
  for (const [fileName, loaded] of pwPairs) {
    const onDisk = fs.readFileSync(path.join(process.cwd(), 'shared', 'playwright', fileName), 'utf-8');
    assert.equal(loaded, onDisk, `Loaded ${fileName} must match shared/playwright/${fileName}`);
    assert.ok(loaded.trim().length > 0);
  }
});

test('DAG topology layout computes strict layers, breaks cycles, and collects upstream startup chains', () => {
  const diamond = [
    { serviceId: 'web', dependsOn: ['api'] },
    { serviceId: 'api', dependsOn: ['db', 'redis'] },
    { serviceId: 'db' },
    { serviceId: 'redis' },
  ];
  const layout = computeGroupTopologyLayout(diamond);
  assert.equal(layout.hasExplicitDeps, true);
  assert.equal(layout.layerCount, 3);
  assert.equal(layout.nodes.length, 4);
  assert.equal(layout.edges.length, 3);

  const byId = new Map(layout.nodes.map((n) => [n.serviceId, n]));
  assert.equal(byId.get('db').layer, 0);
  assert.equal(byId.get('redis').layer, 0);
  assert.equal(byId.get('api').layer, 1);
  assert.equal(byId.get('web').layer, 2);
  assert.ok(byId.get('db').x < byId.get('api').x);
  assert.ok(byId.get('api').x < byId.get('web').x);

  const chain = collectUpstreamChain(diamond, 'web');
  assert.equal(chain[chain.length - 1], 'web');
  assert.ok(chain.indexOf('db') < chain.indexOf('api'));
  assert.ok(chain.indexOf('redis') < chain.indexOf('api'));
  assert.ok(chain.indexOf('api') < chain.indexOf('web'));

  // Cycle breaking should not hang or throw
  const cyclic = computeGroupTopologyLayout([
    { serviceId: 'a', dependsOn: ['b'] },
    { serviceId: 'b', dependsOn: ['a'] },
  ]);
  assert.equal(cyclic.nodes.length, 2);
  assert.equal(cyclic.edges.length, 1);
});

test('MCP diagnose_service supports incremental afterId delta filtering and startupTimeline', async () => {
  const serviceId = 'svc-delta';
  const cfg = {
    ...createEmptyConfig(),
    mcp: { enabled: true, mode: 'readonly', modeConfirmedByUser: false },
    services: [
      {
        id: serviceId,
        name: 'delta-api',
        type: 'node',
        cwd: process.cwd(),
        command: 'node index.js',
        port: 18088,
        envGroupIds: [],
        vars: [],
        presets: [],
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  };
  const logs = [
    mkEntry(10, 'stderr', 'ERROR', 'Error: listen EADDRINUSE: address already in use :::18088'),
    mkEntry(11, 'stdout', 'INFO', 'Recovered on retry'),
  ];
  const runtime = {
    serviceId,
    status: 'running',
    startedAt: 1000,
    readyAt: 2200,
    startupDurationMs: 1200,
    prevStartupDurationMs: 1500,
    readiness: { status: 'ready', method: 'tcp', durationMs: 1200 },
    detectedUrls: ['http://127.0.0.1:18088'],
    errorCount: 1,
    warnCount: 0,
    logCount: 2,
  };
  const controller = createMcpController({
    getConfig: () => cfg,
    commitConfig: async (fn) => fn(cfg),
    pm: {
      getRuntime: () => runtime,
      getLogs: () => logs,
      getAllRuntimes: () => ({ [serviceId]: runtime }),
    },
    getPort: () => 19527,
    getAuthToken: () => 'test-token',
  });

  async function callDiag(args) {
    let payload = null;
    await controller.handlePost(
      {
        headers: {},
        body: {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'diagnose_service', arguments: { service: serviceId, ...args } },
        },
      },
      {
        setHeader() { return this; },
        status() { return this; },
        json(body) { payload = body; return this; },
      }
    );
    return JSON.parse(payload.result.content[0].text);
  }

  const full = await callDiag({});
  assert.equal(full.latestLogId, 11);
  assert.equal(full.startupTimeline.startupDurationMs, 1200);
  assert.equal(full.startupTimeline.readiness.method, 'tcp');
  assert.equal(full.diagnosis.category, 'port_conflict');

  const deltaAfterError = await callDiag({ afterId: 10 });
  assert.equal(deltaAfterError.latestLogId, 11);
  assert.equal(deltaAfterError.diagnosis, null);
  assert.deepEqual(deltaAfterError.recentErrorLogIds, []);
});

test('validateReadyPattern rejects broken, non-string, and non-portable regex and normalizes valid patterns', () => {
  assert.equal(validateReadyPattern(undefined), undefined);
  assert.equal(validateReadyPattern(null), undefined);
  assert.equal(validateReadyPattern('   '), undefined);
  assert.equal(validateReadyPattern('  SERVER_READY:\\d+  '), 'SERVER_READY:\\d+');
  assert.equal(
    validateReadyPattern('(?:ready|listening) on (?<port>\\d+)'),
    '(?:ready|listening) on (?<port>\\d+)'
  );
  assert.throws(() => validateReadyPattern(123), /必须是字符串/);
  assert.throws(() => validateReadyPattern({}), /必须是字符串/);
  for (const bad of [
    '[',
    'ready(?=!) ',
    'ready(?!x)',
    '(?<=ok)ready',
    '(?<!no)ready',
    '(ready)\\1',
    '(?<w>ready)\\k<w>',
    '(?i)ready',
    '(?P<p>\\d+)',
    'ready\\q',
    '[]',
    '[^]',
  ]) {
    assert.throws(() => validateReadyPattern(bad), /readyPattern/, `Expected reject for ${bad}`);
  }
});

test('ProcessManager.startGroup honors waitForAllReady across parallel, sequential, and DAG leaf nodes, and scopes targetServiceId', async () => {
  function mkMockPm(failIds = new Set()) {
    const started = [];
    const waited = [];
    const runtimes = new Map();
    const pm = {
      activeGroups: new Map(),
      runtimes,
      getRuntime(id) {
        return runtimes.get(id) || { serviceId: id, status: 'stopped', detectedUrls: [], errorCount: 0, warnCount: 0, logCount: 0 };
      },
      async startService(svc) {
        started.push(svc.id);
        runtimes.set(svc.id, {
          serviceId: svc.id,
          status: 'starting',
          detectedUrls: [],
          errorCount: 0,
          warnCount: 0,
          logCount: 0,
        });
      },
      async waitForServiceReady(id) {
        waited.push(id);
        await new Promise((r) => setTimeout(r, 10));
        runtimes.set(id, {
          serviceId: id,
          status: failIds.has(id) ? 'error' : 'running',
          detectedUrls: [],
          errorCount: failIds.has(id) ? 1 : 0,
          warnCount: 0,
          logCount: 0,
        });
      },
      pushLog() {},
      onStatusChange() {},
    };
    return { pm, started, waited, runtimes };
  }

  const services = ['db', 'api', 'web', 'other'].map((id) => ({
    id,
    name: id,
    type: 'custom',
    cwd: process.cwd(),
    command: 'echo ok',
    envGroupIds: [],
    vars: [],
    presets: [],
    createdAt: 1,
    updatedAt: 1,
  }));
  const cfg = { ...createEmptyConfig(), services };

  // 1. Parallel group with waitForAllReady=true must wait for EVERY member
  {
    const { pm, started, waited } = mkMockPm();
    const parallelGrp = {
      id: 'g-par',
      name: 'par',
      launchMode: 'parallel',
      items: [{ serviceId: 'db' }, { serviceId: 'api' }],
      vars: [],
    };
    await ProcessManager.prototype.startGroup.call(pm, parallelGrp, cfg, {
      waitForAllReady: true,
      waitTimeoutMs: 5000,
    });
    assert.deepEqual([...started].sort(), ['api', 'db']);
    assert.deepEqual([...waited].sort(), ['api', 'db']);
  }

  // 2. DAG group with waitForAllReady=true must also wait for leaf node even if item.waitForReady is false
  {
    const { pm, started, waited } = mkMockPm();
    const dagGrp = {
      id: 'g-dag',
      name: 'dag',
      launchMode: 'parallel',
      items: [
        { serviceId: 'db', waitForReady: false },
        { serviceId: 'api', dependsOn: ['db'], waitForReady: false },
      ],
      vars: [],
    };
    await ProcessManager.prototype.startGroup.call(pm, dagGrp, cfg, {
      waitForAllReady: true,
      waitTimeoutMs: 5000,
    });
    assert.deepEqual(started, ['db', 'api']);
    assert.deepEqual(waited, ['db', 'api']);
  }

  // 3. targetServiceId starts ONLY upstream chain and blocks downstream when upstream fails
  {
    const { pm, started, runtimes } = mkMockPm(new Set(['db']));
    const dagGrp = {
      id: 'g-chain',
      name: 'chain',
      launchMode: 'parallel',
      items: [
        { serviceId: 'db' },
        { serviceId: 'api', dependsOn: ['db'] },
        { serviceId: 'web', dependsOn: ['api'] },
        { serviceId: 'other' },
      ],
      vars: [],
    };
    await ProcessManager.prototype.startGroup.call(pm, dagGrp, cfg, {
      targetServiceId: 'web',
    });
    assert.deepEqual(started, ['db'], 'Failed upstream must block api/web and ignore unrelated other');
    assert.equal(runtimes.get('other'), undefined);
    assert.match(runtimes.get('api')?.lastError || '', /上游依赖/);
    assert.match(runtimes.get('web')?.lastError || '', /上游依赖/);
  }
});

test('MCP verify_service comparison.resolvedPreviousFailure does not false-positive on check_only or unresolved errors', async () => {
  const serviceId = 'svc-cmp';
  const cfg = {
    ...createEmptyConfig(),
    mcp: { enabled: true, mode: 'full', modeConfirmedByUser: true },
    services: [
      {
        id: serviceId,
        name: 'cmp-api',
        type: 'node',
        cwd: process.cwd(),
        command: 'node index.js',
        envGroupIds: [],
        vars: [],
        presets: [],
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  };

  let runtime = {
    serviceId,
    status: 'running',
    startedAt: 1000,
    readyAt: 1500,
    startupDurationMs: 500,
    readiness: { status: 'ready', method: 'process', durationMs: 500 },
    detectedUrls: [],
    errorCount: 1,
    warnCount: 0,
    logCount: 1,
  };
  let logs = [mkEntry(1, 'stderr', 'ERROR', 'TypeError: boom')];
  let nextRestartHealthy = false;

  const controller = createMcpController({
    getConfig: () => cfg,
    commitConfig: async (fn) => fn(cfg),
    pm: {
      getRuntime: () => ({ ...runtime }),
      getLogs: () => [...logs],
      getAllRuntimes: () => ({ [serviceId]: { ...runtime } }),
      async stopService() {
        runtime = { ...runtime, status: 'stopped' };
        return { ...runtime };
      },
      async startService() {
        runtime = {
          ...runtime,
          status: 'running',
          startedAt: runtime.startedAt + 1000,
          readyAt: runtime.startedAt + 1400,
          startupDurationMs: 400,
          errorCount: nextRestartHealthy ? 0 : 1,
          logCount: nextRestartHealthy ? 1 : 2,
        };
        logs = nextRestartHealthy
          ? [mkEntry(2, 'stdout', 'INFO', 'clean boot')]
          : [mkEntry(2, 'stderr', 'ERROR', 'TypeError: still broken')];
        return { ...runtime };
      },
      async waitForServiceReady() {},
    },
    getPort: () => 19527,
    getAuthToken: () => 'test-token',
  });

  async function callVerify(args) {
    let payload = null;
    await controller.handlePost(
      {
        headers: {},
        body: {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'verify_service', arguments: { service: serviceId, ...args } },
        },
      },
      {
        setHeader() { return this; },
        status() { return this; },
        json(body) { payload = body; return this; },
      }
    );
    return JSON.parse(payload.result.content[0].text);
  }

  // 1. check_only on running service with existing error must NOT claim resolvedPreviousFailure=true
  const checkOnly = await callVerify({ action: 'check_only' });
  assert.equal(checkOnly.verdict, 'pass');
  assert.equal(checkOnly.comparison.previousErrorCount, 1);
  assert.equal(checkOnly.comparison.resolvedPreviousFailure, false);

  // 2. restart where error persists must still be false
  nextRestartHealthy = false;
  const stillBroken = await callVerify({ action: 'restart' });
  assert.equal(stillBroken.verdict, 'pass');
  assert.equal(stillBroken.comparison.resolvedPreviousFailure, false);

  // 3. restart where error is gone must be true
  nextRestartHealthy = true;
  const fixed = await callVerify({ action: 'restart' });
  assert.equal(fixed.verdict, 'pass');
  assert.equal(fixed.comparison.previousErrorCount, 1);
  assert.equal(fixed.comparison.resolvedPreviousFailure, true);
});

test('ProcessManager.startGroup & MCP start_group preserve per-member timeout even if service becomes ready later', async () => {
  const services = ['svc-a', 'svc-b'].map((id) => ({
    id,
    name: id,
    type: 'custom',
    cwd: process.cwd(),
    command: 'echo ok',
    envGroupIds: [],
    vars: [],
    presets: [],
    createdAt: 1,
    updatedAt: 1,
  }));
  const seqGrp = {
    id: 'g-seq-timeout',
    name: 'seq-timeout',
    launchMode: 'sequential',
    items: [{ serviceId: 'svc-a' }, { serviceId: 'svc-b' }],
    vars: [],
  };
  const cfg = {
    ...createEmptyConfig(),
    mcp: { enabled: true, mode: 'full', modeConfirmedByUser: true },
    services,
    groups: [seqGrp],
  };

  const runtimes = new Map();
  const pm = {
    activeGroups: new Map(),
    runtimes,
    getRuntime(id) {
      return (
        runtimes.get(id) || {
          serviceId: id,
          status: 'stopped',
          detectedUrls: [],
          errorCount: 0,
          warnCount: 0,
          logCount: 0,
        }
      );
    },
    getAllRuntimes(svcs) {
      const out = {};
      for (const s of svcs) out[s.id] = this.getRuntime(s.id);
      return out;
    },
    async startService(svc) {
      runtimes.set(svc.id, {
        serviceId: svc.id,
        status: 'starting',
        readiness: { status: 'pending', method: 'regex' },
        detectedUrls: [],
        errorCount: 0,
        warnCount: 0,
        logCount: 0,
      });
    },
    async waitForServiceReady(id, timeoutMs) {
      if (id === 'svc-a') {
        // svc-a times out during its wait budget...
        runtimes.set(id, {
          serviceId: id,
          status: 'starting',
          readiness: {
            status: 'timeout',
            method: 'regex',
            durationMs: timeoutMs,
            reason: `等待就绪超时 (${timeoutMs}ms)：进程未在限定时间内就绪`,
          },
          detectedUrls: [],
          errorCount: 0,
          warnCount: 0,
          logCount: 0,
        });
      } else {
        // ...and while svc-b is waiting, svc-a finally transitions to running!
        runtimes.set('svc-a', {
          serviceId: 'svc-a',
          status: 'running',
          readiness: { status: 'ready', method: 'regex', durationMs: timeoutMs + 500 },
          detectedUrls: [],
          errorCount: 0,
          warnCount: 0,
          logCount: 0,
        });
        runtimes.set(id, {
          serviceId: id,
          status: 'running',
          readiness: { status: 'ready', method: 'regex', durationMs: 200 },
          detectedUrls: [],
          errorCount: 0,
          warnCount: 0,
          logCount: 0,
        });
      }
    },
    startGroup(group, appCfg, opts) {
      return ProcessManager.prototype.startGroup.call(pm, group, appCfg, opts);
    },
    pushLog() {},
    onStatusChange() {},
  };

  const controller = createMcpController({
    getConfig: () => cfg,
    commitConfig: async (fn) => fn(cfg),
    pm,
    getPort: () => 19527,
    getAuthToken: () => 'test-token',
  });

  let payload = null;
  await controller.handlePost(
    {
      headers: {},
      body: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'start_group',
          arguments: { group: seqGrp.id, waitForReady: true, waitTimeoutMs: 2000 },
        },
      },
    },
    {
      setHeader() { return this; },
      status() { return this; },
      json(body) { payload = body; return this; },
    }
  );
  const parsed = JSON.parse(payload.result.content[0].text);
  assert.equal(parsed.verdict, 'fail', `Timed-out first member must fail verdict: ${JSON.stringify(parsed)}`);
  assert.equal(parsed.members[0].status, 'running');
  assert.equal(parsed.members[0].waitOutcome, 'timeout');
  assert.equal(parsed.members[0].timedOut, true);
  assert.match(parsed.members[0].blockedReason || '', /等待就绪超时/);
  assert.equal(parsed.members[1].waitOutcome, 'ready');
  assert.equal(parsed.members[1].timedOut, false);
});

test('MCP verify_service re-reads runtime and logs after HTTP probe to catch probe-triggered errors', async () => {
  const http = await import('node:http');
  let runtime = null;
  let logs = [];
  const server = http.createServer((req, res) => {
    if (req.url === '/health') {
      // Emit error during health probe while still returning HTTP 200
      runtime = { ...runtime, errorCount: runtime.errorCount + 1, logCount: runtime.logCount + 1 };
      logs = [...logs, mkEntry(logs.length + 1, 'stderr', 'ERROR', 'TypeError: probe handler db timeout')];
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    const serviceId = 'svc-probe-err';
    const cfg = {
      ...createEmptyConfig(),
      mcp: { enabled: true, mode: 'full', modeConfirmedByUser: true },
      services: [
        {
          id: serviceId,
          name: 'probe-err-api',
          type: 'node',
          cwd: process.cwd(),
          command: 'node index.js',
          port,
          envGroupIds: [],
          vars: [],
          presets: [],
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    };

    runtime = {
      serviceId,
      status: 'running',
      startedAt: 1000,
      readyAt: 1200,
      startupDurationMs: 200,
      readiness: { status: 'ready', method: 'tcp', durationMs: 200 },
      detectedPort: port,
      detectedUrls: [`http://127.0.0.1:${port}`],
      errorCount: 1,
      warnCount: 0,
      logCount: 1,
    };
    logs = [mkEntry(1, 'stderr', 'ERROR', 'TypeError: prior failure')];

    const controller = createMcpController({
      getConfig: () => cfg,
      commitConfig: async (fn) => fn(cfg),
      pm: {
        getRuntime: () => ({ ...runtime }),
        getLogs: () => [...logs],
        getAllRuntimes: () => ({ [serviceId]: { ...runtime } }),
        async stopService() {
          runtime = { ...runtime, status: 'stopped' };
          return { ...runtime };
        },
        async startService() {
          runtime = {
            ...runtime,
            status: 'running',
            startedAt: runtime.startedAt + 1000,
            readyAt: runtime.startedAt + 1200,
            startupDurationMs: 200,
            errorCount: 0,
            logCount: 1,
          };
          logs = [mkEntry(1, 'stdout', 'INFO', 'clean boot before probe')];
          return { ...runtime };
        },
        async waitForServiceReady() {},
      },
      getPort: () => 19527,
      getAuthToken: () => 'test-token',
    });

    let payload = null;
    await controller.handlePost(
      {
        headers: {},
        body: {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'verify_service',
            arguments: { service: serviceId, action: 'restart', healthPath: '/health' },
          },
        },
      },
      {
        setHeader() { return this; },
        status() { return this; },
        json(body) { payload = body; return this; },
      }
    );
    const parsed = JSON.parse(payload.result.content[0].text);
    assert.equal(parsed.verdict, 'pass');
    assert.equal(parsed.httpProbe?.ok, true);
    assert.equal(parsed.errorCount, 1, `Probe-triggered error must be reflected: ${JSON.stringify(parsed)}`);
    assert.equal(parsed.comparison.resolvedPreviousFailure, false);
    assert.ok(parsed.recentErrorLogIds.length >= 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('LogLineReader emits one bounded prefix before newline and resumes after split CRLF', () => {
  const lines = [];
  const reader = new LogLineReader((line) => lines.push(line));
  reader.push('a'.repeat(65535));
  reader.push('🙂');
  for (let i = 0; i < 64; i++) reader.push('b'.repeat(32768));
  assert.equal(lines.length, 1);
  assert.equal(lines[0], 'a'.repeat(65535) + '... [truncated]');
  reader.push('\r');
  reader.push('\nnext line\r\n\nlast');
  reader.finish();
  assert.deepEqual(lines.slice(1), ['next line', '', 'last']);
});

test('A stopped group cannot launch a delayed sequential or DAG member, and can be started again', async () => {
  for (const dag of [false, true]) {
    const pm = new ProcessManager({ onStatusChange() {}, onLogsBatch() {}, onLogsCleared() {} });
    const trace = [];
    const cfg = { services: [{ id: 'a' }, { id: 'b' }] };
    const group = {
      id: 'g', launchMode: 'sequential',
      items: [{ serviceId: 'a', delayMs: 30000 }, { serviceId: 'b', dependsOn: dag ? ['a'] : [] }],
    };
    pm.startService = async (svc) => {
      trace.push(svc.id);
      pm.runtimes.set(svc.id, { ...pm.getRuntime(svc.id), status: 'running' });
    };
    pm.stopService = async (id) => pm.runtimes.set(id, { ...pm.getRuntime(id), status: 'stopped' });
    try {
      const pending = pm.startGroup(group, cfg);
      await new Promise((resolve) => setImmediate(resolve));
      await pm.stopGroup(group);
      const result = await pending;
      assert.equal(result.members.b.waitOutcome, 'blocked');
      assert.deepEqual(trace, ['a']);
      group.items[0].delayMs = 0;
      await pm.startGroup(group, cfg);
      assert.deepEqual(trace, ['a', 'a', 'b']);
    } finally {
      pm.dispose();
    }
  }
});

test('Concurrent ensure requests recheck process state under the lifecycle lock', async () => {
  const pm = new ProcessManager({ onStatusChange() {}, onLogsBatch() {}, onLogsCleared() {} });
  let launches = 0;
  pm.launchService = async (svc) => {
    launches++;
    const rt = { ...pm.getRuntime(svc.id), status: 'starting' };
    pm.runtimes.set(svc.id, rt);
    return rt;
  };
  try {
    const start = () => pm.startService({ id: 'a' }, {}, { onlyIfStopped: true });
    await Promise.all([start(), start()]);
    assert.equal(launches, 1);
  } finally {
    pm.dispose();
  }
});

test('Incidental log URLs remain visible without becoming service probe targets', () => {
  const pm = new ProcessManager({ onStatusChange() {}, onLogsBatch() {}, onLogsCleared() {} });
  const svc = { id: 'a', name: 'demo' };
  try {
    pm.getRuntime(svc.id);
    pm.appendExternalLog(svc.id, 'Metrics listening on http://127.0.0.1:9001', 'stdout');
    pm.appendExternalLog(svc.id, 'Docs: http://localhost:9002', 'stdout');
    const rt = pm.getRuntime(svc.id);
    assert.equal(rt.detectedUrls.length, 2);
    assert.equal(rt.detectedPort, undefined);
    assert.throws(() => resolveServiceProbeUrl(svc, rt.detectedPort, '/health'));
    pm.appendExternalLog(svc.id, 'Local: http://localhost:9003', 'stdout');
    pm.appendExternalLog(svc.id, 'Listening on port 9004', 'stdout');
    assert.equal(resolveServiceProbeUrl(svc, pm.getRuntime(svc.id).detectedPort, '/health'),
      'http://127.0.0.1:9003/health');
  } finally {
    pm.dispose();
  }
});

test('Updater falls back to github.com web endpoints on HTTP 403 rate limit and honors ETag 304', async () => {
  const expectedSha = 'a'.repeat(64);
  const expectedSize = 4102246;
  let apiMode = 'rate_limit_403';
  let ifNoneMatchSeen = null;

  const server = http.createServer((req, res) => {
    const url = req.url || '/';
    if (url === '/api/releases/latest') {
      if (apiMode === 'rate_limit_403' || apiMode === 'web_fail_cdn_ok') {
        res.writeHead(403, {
          'Content-Type': 'application/json',
          'x-ratelimit-remaining': '0',
        });
        res.end(JSON.stringify({ message: 'API rate limit exceeded for 1.2.3.4' }));
        return;
      }
      if (apiMode === 'etag_200') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          ETag: 'W/"sd-etag-999"',
        });
        res.end(JSON.stringify({
          tag_name: 'v9.9.9',
          name: 'v9.9.9',
          body: '### API Notes\n- Cached via ETag',
          published_at: '2026-12-14T00:00:00Z',
          html_url: 'https://github.com/demo/repo/releases/tag/v9.9.9',
          assets: [
            {
              name: 'ServiceDeck-Tauri-Setup-9.9.9.exe',
              size: expectedSize,
              digest: `sha256:${expectedSha}`,
              browser_download_url: 'https://github.com/demo/repo/releases/download/v9.9.9/ServiceDeck-Tauri-Setup-9.9.9.exe',
            },
          ],
        }));
        return;
      }
      if (apiMode === 'etag_304') {
        ifNoneMatchSeen = req.headers['if-none-match'] || null;
        if (ifNoneMatchSeen === 'W/"sd-etag-999"') {
          res.writeHead(304);
          res.end();
          return;
        }
        res.writeHead(500);
        res.end('missing etag');
        return;
      }
    }

    if (url === '/demo/repo/releases/latest') {
      if (apiMode === 'web_fail_cdn_ok') {
        res.writeHead(502);
        res.end('web unreachable');
        return;
      }
      res.writeHead(302, { Location: '/demo/repo/releases/tag/v9.8.7' });
      res.end();
      return;
    }
    if (url === '/cdn/jsdelivr/demo/repo') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        type: 'gh',
        name: 'demo/repo',
        versions: [{ version: '9.10.0-beta.1' }, { version: '9.9.1' }, { version: '9.8.7' }],
      }));
      return;
    }
    if (url === '/demo/repo/releases/tag/v9.8.7') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 1, tag_name: 'v9.8.7' }));
      return;
    }
    if (url === '/demo/repo/releases/download/v9.8.7/SHA256SUMS.txt') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(`${expectedSha}  ServiceDeck-Tauri-Setup-9.8.7.exe\n`);
      return;
    }
    if (url === '/demo/repo/releases/download/v9.8.7/ServiceDeck-Tauri-Setup-9.8.7.exe') {
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'Content-Length': String(expectedSize) });
        res.end();
        return;
      }
      res.writeHead(206, { 'Content-Range': `bytes 0-0/${expectedSize}` });
      res.end('M');
      return;
    }
    if (url === '/demo/repo/releases.atom') {
      res.writeHead(200, { 'Content-Type': 'application/atom+xml' });
      res.end(`<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>tag:github.com,2008:Repository/1/v9.8.7</id>
    <updated>2026-12-13T07:29:19Z</updated>
    <link rel="alternate" type="text/html" href="https://github.com/demo/repo/releases/tag/v9.8.7"/>
    <title>v9.8.7</title>
    <content type="html">&lt;h3&gt;问题修复&lt;/h3&gt;&lt;ul&gt;&lt;li&gt;修复检查更新 403 限流&lt;/li&gt;&lt;/ul&gt;&lt;p&gt;&lt;strong&gt;Full Changelog&lt;/strong&gt;: &lt;a href=&quot;https://github.com/demo/repo/compare/v9.8.6...v9.8.7&quot;&gt;&lt;tt&gt;v9.8.6...v9.8.7&lt;/tt&gt;&lt;/a&gt;&lt;/p&gt;</content>
  </entry>
</feed>`);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const prevApi = process.env.SERVICEDECK_UPDATE_API_URL;
  const prevWeb = process.env.SERVICEDECK_UPDATE_WEB_BASE_URL;
  const prevCdn = process.env.SERVICEDECK_UPDATE_JSDELIVR_URL;
  const prevRepo = process.env.SERVICEDECK_UPDATE_REPO;
  process.env.SERVICEDECK_UPDATE_API_URL = `${baseUrl}/api/releases/latest`;
  process.env.SERVICEDECK_UPDATE_WEB_BASE_URL = baseUrl;
  process.env.SERVICEDECK_UPDATE_JSDELIVR_URL = `${baseUrl}/cdn/jsdelivr/demo/repo`;
  process.env.SERVICEDECK_UPDATE_REPO = 'demo/repo';

  try {
    // Helper assertions
    assert.equal(extractTagFromReleaseUrl('https://github.com/a/b/releases/tag/v2.24.3?foo=1'), 'v2.24.3');
    assert.equal(parseContentRangeTotal('bytes 0-0/4102246'), 4102246);
    assert.ok(htmlToSimpleMarkdown('&lt;h3&gt;Fix&lt;/h3&gt;&lt;li&gt;Done&lt;/li&gt;').includes('### Fix'));
    assert.equal(parseReleaseAtomEntry('<feed></feed>', 'v1.0.0'), null);
    assert.equal(pickLatestJsDelivrVersion(['2.24.3', '2.25.0-beta.1', '2.24.4']), '2.24.4');

    const updater = createUpdaterController({ onTaskChange() {} });

    // 1. Primary API returns 403 rate limit -> transparently succeeds via web fallback
    const fallbackRes = await updater.checkForUpdates(true);
    assert.equal(fallbackRes.latestVersion, '9.8.7');
    assert.equal(fallbackRes.hasUpdate, true);
    assert.equal(fallbackRes.publishedAt, '2026-12-13T07:29:19Z');
    assert.ok(fallbackRes.releaseNotes.includes('修复检查更新 403 限流'));
    assert.ok(fallbackRes.releaseNotes.includes('https://github.com/demo/repo/compare/v9.8.6...v9.8.7'));
    assert.equal(fallbackRes.setupAsset?.name, 'ServiceDeck-Tauri-Setup-9.8.7.exe');
    assert.equal(fallbackRes.setupAsset?.sha256, expectedSha);
    assert.equal(fallbackRes.setupAsset?.size, expectedSize);

    // 2. Primary API succeeds with ETag -> next force check sends If-None-Match and reuses cache on 304
    apiMode = 'etag_200';
    const apiRes = await updater.checkForUpdates(true);
    assert.equal(apiRes.latestVersion, '9.9.9');

    apiMode = 'etag_304';
    const cachedRes = await updater.checkForUpdates(true);
    assert.equal(ifNoneMatchSeen, 'W/"sd-etag-999"');
    assert.equal(cachedRes.latestVersion, '9.9.9');

    // 3. Both GitHub API (403) and github.com web fail -> falls back to jsDelivr CDN tags API
    apiMode = 'web_fail_cdn_ok';
    const cdnRes = await updater.checkForUpdates(true);
    assert.equal(cdnRes.latestVersion, '9.9.1');
    assert.equal(cdnRes.hasUpdate, true);
    assert.equal(cdnRes.setupAsset, undefined);
    assert.ok(cdnRes.releaseUrl.endsWith('/demo/repo/releases/tag/v9.9.1'));
  } finally {
    if (prevApi === undefined) delete process.env.SERVICEDECK_UPDATE_API_URL;
    else process.env.SERVICEDECK_UPDATE_API_URL = prevApi;
    if (prevWeb === undefined) delete process.env.SERVICEDECK_UPDATE_WEB_BASE_URL;
    else process.env.SERVICEDECK_UPDATE_WEB_BASE_URL = prevWeb;
    if (prevCdn === undefined) delete process.env.SERVICEDECK_UPDATE_JSDELIVR_URL;
    else process.env.SERVICEDECK_UPDATE_JSDELIVR_URL = prevCdn;
    if (prevRepo === undefined) delete process.env.SERVICEDECK_UPDATE_REPO;
    else process.env.SERVICEDECK_UPDATE_REPO = prevRepo;
    await new Promise((resolve) => server.close(resolve));
  }
});

test('McpGatewayManager auto-shortens long tool names <= 44 chars while preserving semantic IDs and forwarding transparently', async () => {
  // 1. Unit checks for buildExposedToolName
  const shortOk = buildExposedToolName('mysql', 'query');
  assert.equal(shortOk.exposedName, 'mysql__query');
  assert.equal(shortOk.nameShortened, false);

  const cases = [
    ['enterprise_oneteam_portal_gateway', 'OneTeamPortal-API0037', 'OneTeamPortal-API0037'],
    [
      'enterprise_oneteam_portal_gateway',
      'OneTeamPortal-API0037_query_organization_member_permission_list',
      'OneTeamPortal-API0037',
    ],
    [
      'enterprise_oneteam_portal_gateway',
      'query_organization_member_permission_OneTeamPortal-API0037',
      'OneTeamPortal-API0037',
    ],
    [
      'company_enterprise_api_hub_server',
      'get_department_OneTeamPortal-API0037_detail_info',
      'OneTeamPortal-API0037',
    ],
    [
      'very_long_enterprise_upstream_mcp_server_name',
      'com_company_order_service_create_purchase_order_with_validation_and_audit',
      null,
    ],
  ];
  const seen = new Set();
  for (const [pref, orig, mustKeep] of cases) {
    const res = buildExposedToolName(pref, orig, seen);
    assert.equal(res.nameShortened, true);
    assert.ok(
      res.exposedName.length <= MCP_EXPOSED_NAME_MAX_LEN,
      `Expected <= ${MCP_EXPOSED_NAME_MAX_LEN}, got ${res.exposedName.length}: ${res.exposedName}`
    );
    assert.ok(
      res.exposedName.length + MCP_CLIENT_PREFIX_RESERVE <= MCP_CLIENT_TOTAL_LIMIT,
      `Expected +16 <= 64: ${res.exposedName}`
    );
    assert.match(res.exposedName, /^[A-Za-z0-9_-]+$/);
    if (mustKeep) {
      assert.ok(
        res.exposedName.includes(mustKeep),
        `Expected "${res.exposedName}" to retain semantic ID "${mustKeep}"`
      );
    }
  }

  // 2. End-to-end live transparent tools/call + cold-start recovery against mock HTTP upstream
  const longOrigTool = 'OneTeamPortal-API0037_query_organization_member_permission_list';
  const calledNames = [];
  const mockUpstream = http.createServer((req, res) => {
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
              serverInfo: { name: 'mock-long-mcp', version: '1.0.0' },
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
                  description: 'Query member permissions from OneTeamPortal',
                  inputSchema: { type: 'object', properties: { uid: { type: 'string' } } },
                },
              ],
            },
          })
        );
        return;
      }
      if (body.method === 'tools/call') {
        calledNames.push(body.params?.name);
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              content: [{ type: 'text', text: `called:${body.params?.name}:${body.params?.arguments?.uid || ''}` }],
            },
          })
        );
        return;
      }
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }));
    });
  });

  await new Promise((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
  const port = mockUpstream.address().port;
  const servers = [
    {
      id: 'srv-long-oneteam',
      name: 'enterprise_oneteam_portal_gateway',
      transport: 'http',
      enabled: true,
      url: `http://127.0.0.1:${port}/mcp`,
    },
  ];

  const gw1 = new McpGatewayManager(() => 19527);
  const gw2 = new McpGatewayManager(() => 19527);
  try {
    const defs = await gw1.listAggregatedToolDefs(servers);
    assert.equal(defs.length, 1);
    const exported = defs[0];
    assert.ok(exported.name.length <= MCP_EXPOSED_NAME_MAX_LEN);
    assert.ok(exported.name.includes('OneTeamPortal-API0037'));
    assert.ok(exported.description.includes(longOrigTool));

    // Hot call via shortened exposedName transparently maps back to longOrigTool
    const hotRes = await gw1.callUpstreamTool(servers, exported.name, { uid: 'u100' });
    assert.equal(hotRes.content[0].text, `called:${longOrigTool}:u100`);

    // Cold-start call on a fresh gateway (without prior tools/list) auto-probes and maps transparently
    const coldRes = await gw2.callUpstreamTool(servers, exported.name, { uid: 'u200' });
    assert.equal(coldRes.content[0].text, `called:${longOrigTool}:u200`);
    assert.deepEqual(calledNames, [longOrigTool, longOrigTool]);
  } finally {
    gw1.shutdownAll();
    gw2.shutdownAll();
    await new Promise((resolve) => mockUpstream.close(resolve));
  }
});

test('getWorkspaceLineBlame locates nested Git repository inside non-git parent service root', async () => {
  let hasGit = true;
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore', windowsHide: true });
  } catch {
    hasGit = false;
  }
  if (!hasGit) return;

  const outerRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-nested-git-'));
  try {
    const nestedRepo = path.join(outerRoot, 'sub-service');
    fs.mkdirSync(path.join(nestedRepo, 'src'), { recursive: true });
    const javaFile = path.join(nestedRepo, 'src', 'OrderController.java');
    fs.writeFileSync(javaFile, 'public class OrderController {\n  public String ok() { return "ok"; }\n}\n', 'utf-8');

    execFileSync('git', ['init'], { cwd: nestedRepo, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Nested Author'], { cwd: nestedRepo, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'nested@example.com'], { cwd: nestedRepo, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['add', '.'], { cwd: nestedRepo, stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['commit', '-m', 'feat: nested repo commit'], { cwd: nestedRepo, stdio: 'ignore', windowsHide: true });

    const blame = await getWorkspaceLineBlame(outerRoot, 'sub-service/src/OrderController.java', 2);
    assert.equal(blame.isGitRepo, true);
    assert.equal(blame.available, true);
    assert.equal(blame.author, 'Nested Author');
    assert.equal(blame.authorMail, 'nested@example.com');
    assert.equal(blame.summary, 'feat: nested repo commit');

    // Trailing out-of-range line returns available=false without false non-git classification
    const outOfRange = await getWorkspaceLineBlame(outerRoot, 'sub-service/src/OrderController.java', 99);
    assert.equal(outOfRange.isGitRepo, true);
    assert.equal(outOfRange.available, false);
  } finally {
    fs.rmSync(outerRoot, { recursive: true, force: true });
  }
});

test('Antigravity exclusive serverUrl adapter, legacy upgrade detection, and unreachable gateway detection', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-ag-client-'));
  try {
    const endpoint = 'http://127.0.0.1:19527/mcp';
    const token = 'tok-antigravity-001';
    const agPath = path.join(tmpHome, '.gemini', 'config', 'mcp_config.json');
    fs.mkdirSync(path.dirname(agPath), { recursive: true });
    // Simulate legacy url + type format previously written
    fs.writeFileSync(
      agPath,
      JSON.stringify({
        mcpServers: {
          keep_other: { command: 'npx', args: ['-y', 'demo'] },
          servicedeck: { type: 'http', url: endpoint, headers: { Authorization: `Bearer ${token}` } },
        },
      }),
      'utf-8'
    );

    const before = listGatewayClients(endpoint, token, true, tmpHome, true);
    const agBefore = before.find((c) => c.id === 'antigravity');
    assert.equal(agBefore?.connectionState, 'needs_update');
    assert.match(agBefore?.statusNote || '', /serverUrl/);

    // Re-inject upgrades Antigravity to official serverUrl format without type/url while preserving keep_other
    const inj = injectGatewayToClient('antigravity', endpoint, token, true, tmpHome, true);
    assert.equal(inj.ok, true);
    assert.equal(inj.client?.connectionState, 'ready');
    const agJson = JSON.parse(fs.readFileSync(agPath, 'utf-8'));
    assert.equal(agJson.mcpServers.servicedeck.serverUrl, endpoint);
    assert.equal(agJson.mcpServers.servicedeck.url, undefined);
    assert.equal(agJson.mcpServers.servicedeck.type, undefined);
    assert.equal(agJson.mcpServers.servicedeck.headers.Authorization, `Bearer ${token}`);
    assert.ok(agJson.mcpServers.keep_other);

    // Cursor uses clean url + headers (no type)
    const curInj = injectGatewayToClient('cursor', endpoint, token, true, tmpHome, true);
    assert.equal(curInj.ok, true);
    const cursorJson = JSON.parse(fs.readFileSync(path.join(tmpHome, '.cursor', 'mcp.json'), 'utf-8'));
    assert.equal(cursorJson.mcpServers.servicedeck.url, endpoint);
    assert.equal(cursorJson.mcpServers.servicedeck.type, undefined);

    // Closed port must NOT report ready when real reachability is checked
    const closedEndpoint = 'http://127.0.0.1:59997/mcp';
    const reachable = await probeGatewayEndpointReachable(closedEndpoint, 400);
    assert.equal(reachable, false);
    injectGatewayToClient('antigravity', closedEndpoint, token, true, tmpHome, reachable);
    const afterUnreachable = listGatewayClients(closedEndpoint, token, true, tmpHome, reachable);
    assert.equal(
      afterUnreachable.find((c) => c.id === 'antigravity')?.connectionState,
      'gateway_unreachable'
    );
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('MCP allOf preserves parent constraints and isolates unsafe merges and malformed refs', () => {
  const input = {
    type: 'object',
    properties: { id: { type: 'integer', minimum: 1 } },
    required: ['id'],
    maxProperties: 2,
    allOf: [{ type: 'object', properties: { q: { type: 'string' } }, required: ['q'] }],
  };
  const merged = validateAndSanitizeToolSchema(input);
  assert.equal(merged.valid, true);
  assert.deepEqual(merged.schema.required, ['id', 'q']);
  assert.equal(merged.schema.properties.id.minimum, 1);
  assert.equal(merged.schema.properties.q.type, 'string');
  assert.equal(merged.schema.maxProperties, 2);
  assert.equal(validateAndSanitizeToolSchema({ ...input, additionalProperties: false }).valid, false);
  assert.equal(validateAndSanitizeToolSchema({
    ...input, allOf: [{ properties: { id: { type: 'string' } } }],
  }).valid, false);
  for (const [ref, expected] of [['100%', false], ['%FF', false], ['100%25', true]]) {
    const result = validateAndSanitizeToolSchema({
      type: 'object', $defs: { '100%': { type: 'string' } },
      properties: { q: { $ref: '#/$defs/' + ref } },
    });
    assert.equal(result.valid, expected);
  }
});

test('validateAndSanitizeToolSchema normalizes compatible schemas and isolates broken upstream tools', async () => {
  // 1. Missing schema -> normalized
  const r0 = validateAndSanitizeToolSchema(undefined);
  assert.equal(r0.valid, true);
  assert.deepEqual(r0.schema, { type: 'object', properties: {} });

  // 2. Nullable anyOf + nullable type array + local $ref -> semantically normalized
  const r1 = validateAndSanitizeToolSchema({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    $defs: {
      PageSize: { type: ['integer', 'null'], description: 'page size' },
    },
    properties: {
      pageSize: { $ref: '#/$defs/PageSize' },
      keyword: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'search keyword' },
    },
    required: ['keyword'],
  });
  assert.equal(r1.valid, true);
  assert.equal(r1.schema.$schema, undefined);
  assert.equal(r1.schema.$defs, undefined);
  assert.equal(r1.schema.properties.pageSize.type, 'integer');
  assert.equal(r1.schema.properties.pageSize.nullable, true);
  assert.equal(r1.schema.properties.keyword.type, 'string');
  assert.equal(r1.schema.properties.keyword.nullable, true);

  // 3. Invalid primitive type -> rejected with exact path
  const rBadType = validateAndSanitizeToolSchema({
    type: 'object',
    properties: { pageSize: { type: 'int' } },
  });
  assert.equal(rBadType.valid, false);
  assert.ok(rBadType.issues.some((i) => i.path === 'inputSchema.properties.pageSize' && i.severity === 'error'));

  // 4. Required references missing property -> rejected
  const rBadReq = validateAndSanitizeToolSchema({
    type: 'object',
    properties: { id: { type: 'string' } },
    required: ['id', 'ghost'],
  });
  assert.equal(rBadReq.valid, false);
  assert.ok(rBadReq.issues.some((i) => i.path === 'inputSchema.required' && i.severity === 'error'));

  // 5. Array missing items -> rejected
  const rBadArr = validateAndSanitizeToolSchema({
    type: 'object',
    properties: { tags: { type: 'array' } },
  });
  assert.equal(rBadArr.valid, false);
  assert.ok(rBadArr.issues.some((i) => i.path === 'inputSchema.properties.tags.items' && i.severity === 'error'));

  // 6. Digit-leading server name gets m_ prefix so tool name satisfies Antigravity/Gemini rules
  const numPrefix = sanitizeMcpPrefix('123-portal');
  assert.ok(numPrefix.startsWith('m_'));
  assert.equal(isValidExposedMcpToolName(`${numPrefix}__ping`), true);
});

test('logNavigation: extracts Java/TS/Node/Python/Maven/Rust source refs without false positives', () => {
  // Java business frame extracts filename, line, and package pathHint
  const javaLine = '\tat com.acme.order.OrderController.create(OrderController.java:84)';
  const javaRefs = extractLogSourceRefs(javaLine);
  assert.equal(javaRefs.length, 1);
  assert.equal(javaRefs[0].displayText, 'OrderController.java:84');
  assert.equal(javaRefs[0].fileName, 'OrderController.java');
  assert.equal(javaRefs[0].pathHint, 'com/acme/order/OrderController.java');
  assert.equal(javaRefs[0].line, 84);

  // JDK & Spring framework frames are skipped to avoid dead links
  assert.equal(
    extractLogSourceRefs('\tat org.springframework.web.servlet.DispatcherServlet.doService(DispatcherServlet.java:979)').length,
    0
  );
  assert.equal(
    extractLogSourceRefs('\tat java.base/java.lang.Thread.run(Thread.java:840)').length,
    0
  );
  // Java 9+ app classloader/module prefix still extracts user business frame
  const javaModRefs = extractLogSourceRefs('\tat app//com.acme.order.OrderController.create(OrderController.java:99)');
  assert.equal(javaModRefs.length, 1);
  assert.equal(javaModRefs[0].pathHint, 'com/acme/order/OrderController.java');
  assert.equal(javaModRefs[0].line, 99);

  // Windows / file:/// / WSL / relative Node+TS frames
  const tsLine = '    at handleSubmit (D:\\VibeCoding\\web\\src\\pages\\Order.tsx:92:15)';
  const tsRefs = extractLogSourceRefs(tsLine);
  assert.equal(tsRefs.length, 1);
  assert.equal(tsRefs[0].fileName, 'Order.tsx');
  assert.equal(tsRefs[0].line, 92);
  assert.equal(tsRefs[0].column, 15);

  const wslRefs = extractLogSourceRefs('Error at /mnt/d/VibeCoding/api/src/index.ts:42:7');
  assert.equal(wslRefs.length, 1);
  assert.equal(wslRefs[0].fileName, 'index.ts');
  assert.equal(wslRefs[0].line, 42);
  assert.equal(wslRefs[0].column, 7);

  // Ignores node_modules & node:internal
  assert.equal(
    extractLogSourceRefs('    at Module._load (node:internal/modules/cjs/loader.js:1023:12)').length,
    0
  );
  assert.equal(
    extractLogSourceRefs('    at foo (D:\\proj\\node_modules\\express\\lib\\router.js:55:10)').length,
    0
  );

  // Python traceback, Maven bracket format, Rust compiler format
  const pyRefs = extractLogSourceRefs('  File "/app/src/main.py", line 42, in handle');
  assert.equal(pyRefs.length, 1);
  assert.equal(pyRefs[0].fileName, 'main.py');
  assert.equal(pyRefs[0].line, 42);

  const mvnRefs = extractLogSourceRefs('[ERROR] /D:/proj/src/main/java/com/acme/App.java:[42,15] cannot find symbol');
  assert.equal(mvnRefs.length, 1);
  assert.equal(mvnRefs[0].fileName, 'App.java');
  assert.equal(mvnRefs[0].line, 42);
  assert.equal(mvnRefs[0].column, 15);

  const rustRefs = extractLogSourceRefs(' --> src-tauri/src/mcp.rs:88:12');
  assert.equal(rustRefs.length, 1);
  assert.equal(rustRefs[0].fileName, 'mcp.rs');
  assert.equal(rustRefs[0].line, 88);
  assert.equal(rustRefs[0].column, 12);

  // TypeScript (tsc) / MSBuild paren format: src/lib/logSourceResolver.ts(53,31)
  const tscRefs = extractLogSourceRefs("src/lib/logSourceResolver.ts(53,31): error TS2339: Property 'foo' does not exist");
  assert.equal(tscRefs.length, 1);
  assert.equal(tscRefs[0].fileName, 'logSourceResolver.ts');
  assert.equal(tscRefs[0].pathHint, 'src/lib/logSourceResolver.ts');
  assert.equal(tscRefs[0].line, 53);
  assert.equal(tscRefs[0].column, 31);

  // Must not false-positive on URLs or IP:port
  assert.equal(extractLogSourceRefs('Listening on http://127.0.0.1:8080/api/orders').length, 0);
  assert.equal(extractLogSourceRefs('Vite ready at http://localhost:5173/src/App.tsx:10').length, 0);
});

test('logNavigation: scores workspace candidates, launch run boundaries, and API paths', () => {
  // WSL /mnt/d path aligns with Windows D:\ cwd
  assert.equal(
    deriveRelativePathFromCwd('/mnt/d/VibeCoding/app/src/server.ts', 'D:\\VibeCoding\\app'),
    'src/server.ts'
  );
  assert.equal(
    deriveRelativePathFromCwd('file:///D:/VibeCoding/app/src/App.tsx', 'D:\\VibeCoding\\app'),
    'src/App.tsx'
  );

  // Disambiguates duplicate Java filenames using package pathHint
  const ref = extractLogSourceRefs('\tat com.acme.billing.OrderController.pay(OrderController.java:51)')[0];
  const picked = pickBestWorkspaceFileCandidate(
    [
      { serviceId: 'svc-a', path: 'order/src/main/java/com/acme/order/OrderController.java' },
      { serviceId: 'svc-a', path: 'billing/src/main/java/com/acme/billing/OrderController.java' },
      { serviceId: 'svc-a', path: 'billing/src/test/java/com/acme/billing/OrderController.java' },
    ],
    ref,
    'svc-a'
  );
  assert.equal(picked?.path, 'billing/src/main/java/com/acme/billing/OrderController.java');
  assert.equal(
    scoreWorkspaceFileCandidate('src/other/Foo.java', ref),
    0
  );

  // Launch run boundary counting (single & per-service group mode)
  const entries = [
    { id: 1, serviceId: 'api', stream: 'system', plain: '▶ 启动服务 [api] · dev' },
    { id: 2, serviceId: 'api', stream: 'stdout', plain: 'Started on 8080' },
    { id: 3, serviceId: 'web', stream: 'system', plain: '▶ 启动服务 [web] · dev' },
    { id: 4, serviceId: 'api', stream: 'system', plain: '▶ 启动服务 [api] · dev' },
    { id: 5, serviceId: 'api', stream: 'stderr', plain: 'ERROR boom' },
  ];
  assert.equal(isLaunchRunMarker(entries[0]), true);
  assert.equal(isLaunchRunMarker(entries[1]), false);
  assert.equal(formatLaunchMarkerSummary('▶ 启动服务 [api] · 环境: dev · 端口: 8080'), '环境: dev · 端口: 8080');

  const singleSummary = computeLaunchRunSummary(entries.filter((e) => e.serviceId === 'api'), false);
  assert.equal(singleSummary.totalRuns, 2);
  assert.equal(singleSummary.runNumberByEntryId.get(1), 1);
  assert.equal(singleSummary.runNumberByEntryId.get(4), 2);
  assert.equal(singleSummary.latestRunStartIndex, 2);

  const groupSummary = computeLaunchRunSummary(entries, true);
  assert.equal(groupSummary.totalRuns, 3);
  assert.equal(groupSummary.runNumberByEntryId.get(1), 1);
  assert.equal(groupSummary.runNumberByEntryId.get(3), 1);
  assert.equal(groupSummary.runNumberByEntryId.get(4), 2);

  // API path heuristic
  assert.equal(looksLikeApiPath('/api/v1/orders'), true);
  assert.equal(looksLikeApiPath('//comment'), false);
  assert.equal(looksLikeApiPath('not a path'), false);
});

test('uniapp: detects HBuilderX Vue 2/3, CLI, and native mini-program projects and builds managed runner command', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'servicedeck-uniapp-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5 }));

  // 1. JSONC comment stripping preserves URLs inside strings and removes trailing commas
  const jsonc = `{
    // line comment
    "name": "my-hx-app",
    /* block comment */
    "url": "https://example.com/api",
    "vueVersion": "3",
  }`;
  const parsed = JSON.parse(stripJsonComments(jsonc));
  assert.equal(parsed.name, 'my-hx-app');
  assert.equal(parsed.url, 'https://example.com/api');
  assert.equal(parsed.vueVersion, '3');

  // 2. HBuilderX Vue 3 project
  const hxV3Dir = path.join(tmpRoot, 'hx-v3');
  fs.mkdirSync(hxV3Dir, { recursive: true });
  fs.writeFileSync(path.join(hxV3Dir, 'manifest.json'), jsonc);
  fs.writeFileSync(path.join(hxV3Dir, 'pages.json'), '{"pages":[]}');

  const dV3 = detectUniAppProject(hxV3Dir);
  assert.equal(dV3?.projectKind, 'hbuilderx');
  assert.equal(dV3?.vueVersion, '3');
  assert.equal(dV3?.outputDir, 'unpackage/dist/dev/mp-weixin');

  const inspected = await inspectProjectAsync(hxV3Dir, undefined, false, true);
  assert.equal(inspected.uniapp?.projectKind, 'hbuilderx');
  assert.equal(inspected.uniapp?.vueVersion, '3');
  assert.equal(inspected.uniapp?.autoOpenWeChatDevTools, true);
  assert.equal(inspected.recommendedCommand, 'servicedeck-uniapp mp-weixin');
  assert.equal(inspected.port, undefined);
  assert.ok(inspected.readyPattern && inspected.readyPattern.includes('Build complete'));
  assert.ok(inspected.options.some((o) => o.command === 'servicedeck-uniapp mp-weixin'));
  assert.ok(inspected.options.some((o) => o.command === 'servicedeck-uniapp h5'));

  // 3. HBuilderX Vue 2 project (no vueVersion defaults to 2)
  const hxV2Dir = path.join(tmpRoot, 'hx-v2');
  fs.mkdirSync(hxV2Dir, { recursive: true });
  fs.writeFileSync(path.join(hxV2Dir, 'manifest.json'), '{"name":"legacy-app"}');
  fs.writeFileSync(path.join(hxV2Dir, 'pages.json'), '{"pages":[]}');
  const dV2 = detectUniAppProject(hxV2Dir);
  assert.equal(dV2?.projectKind, 'hbuilderx');
  assert.equal(dV2?.vueVersion, '2');

  // 4. Native WeChat Mini Program
  const mpDir = path.join(tmpRoot, 'native-mp');
  fs.mkdirSync(mpDir, { recursive: true });
  fs.writeFileSync(path.join(mpDir, 'project.config.json'), '{"projectname":"wx-shop"}');
  fs.writeFileSync(path.join(mpDir, 'app.json'), '{"pages":["pages/index/index"]}');
  const dMp = detectUniAppProject(mpDir);
  assert.equal(dMp?.projectKind, 'native-mp');
  assert.equal(dMp?.outputDir, '.');
  const inspectedMp = await inspectProjectAsync(mpDir, undefined, false, true);
  assert.equal(inspectedMp.recommendedCommand, 'servicedeck-uniapp native-mp');
  assert.equal(inspectedMp.uniapp?.autoOpenWeChatDevTools, true);

  // 4b. CLI uni-app project with non-default mp-weixin script name
  const cliDir = path.join(tmpRoot, 'cli-uni');
  fs.mkdirSync(cliDir, { recursive: true });
  fs.writeFileSync(
    path.join(cliDir, 'package.json'),
    JSON.stringify({
      name: 'cli-shop',
      dependencies: { '@dcloudio/uni-app': '^3.0.0' },
      devDependencies: { '@dcloudio/vite-plugin-uni': '^3.0.0' },
      scripts: { 'serve:mp-weixin': 'uni -p mp-weixin' },
    })
  );
  const dCli = detectUniAppProject(cliDir);
  assert.equal(dCli?.projectKind, 'cli');
  assert.equal(dCli?.recommendedPlatform, 'mp-weixin');
  assert.equal(dCli?.mpWeixinScriptName, 'serve:mp-weixin');

  // 4c. Expanded readyPattern matches Vite 5, Webpack, and HBuilderX Chinese/English outputs
  const mpReadyRe = new RegExp(UNIAPP_MP_READY_PATTERN, 'i');
  for (const line of [
    'DONE  Build complete. Watching for files...',
    '✓ built in 2.35s',
    'DONE  Compiled successfully in 3210ms',
    'Watching for file changes...',
    '项目编译完成',
    '运行方式：打开 微信开发者工具, 导入目录',
  ]) {
    assert.ok(mpReadyRe.test(line), `UNIAPP_MP_READY_PATTERN must match: ${line}`);
  }

  // 5. Managed command parsing, output resolution, and invocation building
  const parsedCmd = parseUniAppManagedCommand('servicedeck-uniapp mp-weixin vue2');
  assert.deepEqual(parsedCmd, { platform: 'mp-weixin', vueVersion: '2' });
  const parsedNativeCmd = parseUniAppManagedCommand('servicedeck-uniapp native-mp');
  assert.deepEqual(parsedNativeCmd, { platform: 'mp-weixin', vueVersion: '3', nativeMp: true });

  const cfg = createEmptyConfig();
  cfg.runtimeStorageDir = path.join(tmpRoot, 'runtimes');
  const nativeInv = buildUniAppManagedInvocation(
    {
      id: 'svc-mp',
      name: 'wx-shop',
      type: 'node',
      cwd: mpDir,
      command: 'servicedeck-uniapp native-mp',
      envGroupIds: [],
      vars: [],
      presets: [],
      uniapp: {
        projectKind: 'native-mp',
        platform: 'mp-weixin',
        outputDir: '.',
        autoOpenWeChatDevTools: true,
      },
      createdAt: 1,
      updatedAt: 1,
    },
    cfg
  );
  assert.ok(nativeInv && nativeInv.command.includes('--native-mp 1'));
  const svc = {
    id: 'svc-hx',
    name: 'my-hx-app',
    type: 'node',
    cwd: hxV3Dir,
    command: 'servicedeck-uniapp mp-weixin',
    envGroupIds: [],
    vars: [],
    presets: [],
    uniapp: {
      projectKind: 'hbuilderx',
      vueVersion: '3',
      platform: 'mp-weixin',
      outputDir: 'unpackage/dist/dev/mp-weixin',
      autoOpenWeChatDevTools: true,
    },
    createdAt: 1,
    updatedAt: 1,
  };
  assert.equal(
    resolveUniAppOutputDir(svc),
    path.resolve(hxV3Dir, 'unpackage', 'dist', 'dev', 'mp-weixin')
  );
  const inv = buildUniAppManagedInvocation(svc, cfg);
  assert.ok(inv);
  assert.ok(inv.command.includes('servicedeck-uni-runner.cjs'));
  assert.ok(inv.command.includes('--vue 3'));
  assert.ok(inv.command.includes('--platform mp-weixin'));
  assert.equal(inv.envOverrides.UNI_INPUT_DIR, hxV3Dir);
  assert.equal(inv.envOverrides.UNI_PLATFORM, 'mp-weixin');

  // 6. WeChat DevTools error translation
  assert.ok(formatWeChatDevToolsError('IDE service port disabled').includes('服务端口'));
  assert.ok(formatWeChatDevToolsError('app.json not found').includes('app.json'));
});
