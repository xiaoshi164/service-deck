import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

test('WSL lifecycle follows the Linux service group and verifies port ownership', {
  skip: process.platform !== 'linux',
  timeout: 30_000,
}, async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "servicedeck wsl's test-"));
  const originalPath = process.env.PATH;
  const originalDataDir = process.env.SERVICEDECK_DATA_DIR;
  // Only the Windows transport is replaced. The shipped script runs under Linux Bash with real process groups.
  await writeFile(path.join(cwd, 'wsl.exe'), '#!/bin/sh\nshift 3\nexec "$@"\n', { mode: 0o700 });
  process.env.PATH = `${cwd}:${originalPath}`;
  process.env.SERVICEDECK_DATA_DIR = cwd;
  const { ProcessManager } = await import('../../dist-server/server/processManager.js');
  const pm = new ProcessManager({
    onStatusChange() {}, onLogsBatch() {}, onLogsCleared() {},
    terminator: () => assert.fail('A Linux service should never use Windows process termination'),
  });
  const occupant = net.createServer().listen(0, '127.0.0.1');
  await once(occupant, 'listening');
  const port = occupant.address().port;
  const label = "value's $(printf changed)\n第二行\\";
  const service = {
    id: 'wsl-test', name: 'WSL Test', type: 'node', wslDistro: 'Test Distro', cwd,
    command: `"${process.execPath}" fixture.cjs`, port, presets: [], envGroupIds: [],
    vars: [{ key: 'Test_Key', value: label }, { key: 'TEST_KEY', value: 'distinct' }],
  };
  const config = { services: [service], envGroups: [], groups: [] };
  await writeFile(path.join(cwd, 'fixture.cjs'), `
    const { spawn } = require('node:child_process');
    const { createInterface } = require('node:readline');
    const { createServer } = require('node:net');
    const worker = spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{}); console.log("alive"); setInterval(()=>{},1000)']);
    worker.stdout.once('data', () => console.log('fixture ' + JSON.stringify({
      pid: worker.pid, label: process.env.Test_Key, other: process.env.TEST_KEY, cwd: process.cwd()
    })));
    console.log('SERVICE_READY');
    createInterface({ input: process.stdin }).on('line', (line) => {
      if (line === 'listen') createServer().listen(Number(process.env.PORT), '127.0.0.1');
    });
  `);
  const until = async (predicate) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const result = await predicate();
      if (result) return result;
      await delay(75);
    }
    assert.fail(`WSL condition timed out\n${pm.getLogs(service.id).map((log) => log.plain).join('\n')}`);
  };
  try {
    await pm.startService(service, config);
    const log = await until(() => pm.getLogs(service.id).find((entry) => entry.plain.startsWith('fixture ')));
    const fixture = JSON.parse(log.plain.slice('fixture '.length));
    assert.deepEqual({ label: fixture.label, other: fixture.other, cwd: fixture.cwd }, { label, other: 'distinct', cwd });
    await until(() => pm.getRuntime(service.id).pid);
    assert.equal(pm.getRuntime(service.id).status, 'starting');
    await new Promise((resolve, reject) => occupant.close((error) => error ? reject(error) : resolve()));
    assert.equal(pm.sendInput(service.id, 'listen'), true);
    await until(() => pm.getRuntime(service.id).status === 'running');
    assert.equal((await pm.stopService(service.id)).status, 'stopped');
    const state = await readFile(`/proc/${fixture.pid}/stat`, 'utf8').catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    assert.ok(!state || /\) Z /.test(state), 'TERM-resistant worker must be gone');

    const next = pm.startService(service, config);
    const stop = pm.stopService(service.id);
    await next;
    assert.equal((await stop).status, 'stopped');
  } finally {
    if (occupant.listening) occupant.close();
    await pm.stopAll();
    pm.dispose();
    process.env.PATH = originalPath;
    if (originalDataDir === undefined) delete process.env.SERVICEDECK_DATA_DIR;
    else process.env.SERVICEDECK_DATA_DIR = originalDataDir;
    await rm(cwd, { recursive: true, force: true });
  }
});
