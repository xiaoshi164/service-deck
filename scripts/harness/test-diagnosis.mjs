import test from 'node:test';
import assert from 'node:assert/strict';
import {
  diagnoseLatestFailure,
  formatStartupDuration,
} from '../../dist-server/shared/errorDiagnosis.js';
import {
  buildReportFileName,
  renderGroupScenarioReportHtml,
} from '../../dist-server/shared/groupScenarioReportHtml.js';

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
