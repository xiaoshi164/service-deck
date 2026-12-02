import test from 'node:test';
import assert from 'node:assert/strict';
import {
  diagnoseLatestFailure,
  formatStartupDuration,
} from '../../dist-server/shared/errorDiagnosis.js';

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
