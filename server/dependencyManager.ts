import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AppConfig,
  ServiceConfig,
  ServiceDependencyStatus,
} from '../shared/types.js';
import { resolveServiceExecution } from './envResolver.js';
import { terminateProcessTreeVerified } from './portManager.js';
import type { ProcessManager } from './processManager.js';
import { discoverAllRuntimes } from './runtimeManager.js';
import { StreamTextDecoder } from './textDecoder.js';

interface ActiveSetupTask {
  child: ChildProcess;
  pid?: number;
  cancelled: boolean;
}

const activeSetups = new Map<string, ActiveSetupTask>();

function hasPopulatedNodeModules(dir: string): boolean {
  const nm = path.join(dir, 'node_modules');
  try {
    if (!fs.existsSync(nm) || !fs.statSync(nm).isDirectory()) return false;
    const entries = fs.readdirSync(nm);
    return entries.some((name) => name !== '.cache' && name !== '.DS_Store');
  } catch {
    return false;
  }
}

function findLockfile(dir: string): {
  pm: 'pnpm' | 'yarn' | 'bun' | 'npm';
  lockPath?: string;
} {
  const candidates: Array<{ file: string; pm: 'pnpm' | 'yarn' | 'bun' | 'npm' }> = [
    { file: 'pnpm-lock.yaml', pm: 'pnpm' },
    { file: 'yarn.lock', pm: 'yarn' },
    { file: 'bun.lockb', pm: 'bun' },
    { file: 'bun.lock', pm: 'bun' },
    { file: 'package-lock.json', pm: 'npm' },
  ];
  for (const c of candidates) {
    const full = path.join(dir, c.file);
    if (fs.existsSync(full)) {
      return { pm: c.pm, lockPath: full };
    }
  }
  return { pm: 'npm' };
}

function findMonorepoRoot(cwd: string): string | undefined {
  let cur = path.resolve(cwd);
  for (let i = 0; i < 3; i++) {
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
    if (fs.existsSync(path.join(cur, 'pnpm-workspace.yaml'))) {
      return cur;
    }
    const parentPkg = path.join(cur, 'package.json');
    if (fs.existsSync(parentPkg)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(parentPkg, 'utf-8')) as {
          workspaces?: unknown;
        };
        if (parsed.workspaces) {
          return cur;
        }
      } catch {
        // ignore invalid parent package.json
      }
    }
  }
  return undefined;
}

function getInstalledMarkerMtime(baseDir: string): number {
  const nm = path.join(baseDir, 'node_modules');
  const markers = [
    path.join(nm, '.modules.yaml'),
    path.join(nm, '.package-lock.json'),
    path.join(nm, '.yarn-integrity'),
    nm,
  ];
  let latest = 0;
  for (const m of markers) {
    try {
      if (fs.existsSync(m)) {
        const t = fs.statSync(m).mtimeMs;
        if (t > latest) latest = t;
      }
    } catch {
      // ignore
    }
  }
  return latest;
}

function hasDeclaredDependencies(pkgPath: string): boolean {
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    const count =
      Object.keys(pkg.dependencies || {}).length +
      Object.keys(pkg.devDependencies || {}).length +
      Object.keys(pkg.optionalDependencies || {}).length;
    return count > 0;
  } catch {
    return true;
  }
}

export function isServiceSetupRunning(serviceId: string): boolean {
  return activeSetups.has(serviceId);
}

export async function cancelServiceSetup(serviceId: string): Promise<boolean> {
  const task = activeSetups.get(serviceId);
  if (!task) return false;
  task.cancelled = true;
  if (task.pid) {
    await terminateProcessTreeVerified([task.pid], 3500);
  } else {
    try {
      task.child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
  activeSetups.delete(serviceId);
  return true;
}

export function inspectServiceDependencies(service: ServiceConfig): ServiceDependencyStatus {
  const cwd = service.cwd;
  const customSetup = service.setupCommand?.trim() || undefined;
  const isRunningSetup = activeSetups.has(service.id);

  if (service.wslDistro) {
    return { serviceId: service.id, status: 'unknown', kind: 'none', reason: '请在 WSL 发行版中安装依赖', isRunningSetup: false };
  }

  if (!cwd || !fs.existsSync(cwd)) {
    return {
      serviceId: service.id,
      status: 'unknown',
      kind: 'none',
      effectiveCommand: customSetup,
      reason: '工作目录不存在',
      isRunningSetup,
    };
  }

  const pkgPath = path.join(cwd, 'package.json');
  if (fs.existsSync(pkgPath)) {
    const workspaceRoot = findMonorepoRoot(cwd);
    const localLock = findLockfile(cwd);
    const rootLock = workspaceRoot ? findLockfile(workspaceRoot) : null;
    const pm = localLock.lockPath ? localLock.pm : rootLock?.lockPath ? rootLock.pm : localLock.pm;
    const lockPath = localLock.lockPath || rootLock?.lockPath;
    const suggestedCommand = `${pm} install`;
    const effectiveCommand = customSetup || suggestedCommand;

    const localNm = hasPopulatedNodeModules(cwd);
    const rootNm = workspaceRoot ? hasPopulatedNodeModules(workspaceRoot) : false;
    const needsDeps = hasDeclaredDependencies(pkgPath);

    if (!localNm && !rootNm && needsDeps) {
      return {
        serviceId: service.id,
        status: 'missing',
        kind: 'node',
        packageManager: pm,
        suggestedCommand,
        effectiveCommand,
        reason: workspaceRoot
          ? `未检测到 node_modules（含 Workspace 根目录），建议先执行 ${effectiveCommand}`
          : `未检测到 node_modules，建议先执行 ${effectiveCommand}`,
        workspaceRoot,
        isRunningSetup,
      };
    }

    if ((localNm || rootNm) && lockPath) {
      try {
        const lockMtime = fs.statSync(lockPath).mtimeMs;
        const markerMtime = Math.max(
          localNm ? getInstalledMarkerMtime(cwd) : 0,
          rootNm && workspaceRoot ? getInstalledMarkerMtime(workspaceRoot) : 0
        );
        if (markerMtime > 0 && lockMtime > markerMtime + 5_000) {
          return {
            serviceId: service.id,
            status: 'outdated',
            kind: 'node',
            packageManager: pm,
            suggestedCommand,
            effectiveCommand,
            reason: `${path.basename(lockPath)} 已更新，依赖可能过期`,
            workspaceRoot,
            isRunningSetup,
          };
        }
      } catch {
        // ignore stat errors
      }
    }

    return {
      serviceId: service.id,
      status: 'ok',
      kind: 'node',
      packageManager: pm,
      suggestedCommand,
      effectiveCommand,
      workspaceRoot,
      isRunningSetup,
    };
  }

  // Maven project
  if (fs.existsSync(path.join(cwd, 'pom.xml'))) {
    const hasMvnw = fs.existsSync(path.join(cwd, 'mvnw.cmd')) || fs.existsSync(path.join(cwd, 'mvnw'));
    const suggestedCommand = hasMvnw ? '.\\mvnw.cmd compile -DskipTests' : 'mvn compile -DskipTests';
    return {
      serviceId: service.id,
      status: 'ok',
      kind: 'maven',
      packageManager: 'maven',
      suggestedCommand,
      effectiveCommand: customSetup || suggestedCommand,
      isRunningSetup,
    };
  }

  // Gradle project
  if (
    fs.existsSync(path.join(cwd, 'build.gradle')) ||
    fs.existsSync(path.join(cwd, 'build.gradle.kts'))
  ) {
    const hasGradlew =
      fs.existsSync(path.join(cwd, 'gradlew.bat')) || fs.existsSync(path.join(cwd, 'gradlew'));
    const suggestedCommand = hasGradlew ? '.\\gradlew.bat classes -x test' : 'gradle classes -x test';
    return {
      serviceId: service.id,
      status: 'ok',
      kind: 'gradle',
      packageManager: 'gradle',
      suggestedCommand,
      effectiveCommand: customSetup || suggestedCommand,
      isRunningSetup,
    };
  }

  return {
    serviceId: service.id,
    status: 'ok',
    kind: customSetup ? 'custom' : 'none',
    effectiveCommand: customSetup,
    isRunningSetup,
  };
}

export interface RunSetupOptions {
  command?: string;
  startAfter?: boolean;
  presetId?: string;
  presetName?: string;
  clearPreviousLogs?: boolean;
  reasonLabel?: string;
}

export async function startServiceSetup(
  pm: ProcessManager,
  service: ServiceConfig,
  config: AppConfig,
  options: RunSetupOptions = {}
): Promise<{ ok: boolean; command: string; cwd: string; alreadyRunning?: boolean }> {
  if (service.wslDistro) throw new Error('请在 WSL 发行版中安装依赖');
  if (activeSetups.has(service.id)) {
    return {
      ok: true,
      command: service.setupCommand || '',
      cwd: service.cwd,
      alreadyRunning: true,
    };
  }

  if (!fs.existsSync(service.cwd)) {
    throw new Error(`工作目录不存在: ${service.cwd}`);
  }

  const depStatus = inspectServiceDependencies(service);
  const effectiveCmd = (options.command || depStatus.effectiveCommand || '').trim();
  if (!effectiveCmd) {
    throw new Error('未检测到可用的依赖安装/准备命令，请先在服务配置中填写「准备命令」');
  }

  // If this is a monorepo sub-package with no local lockfile and using auto-detected command, run at workspace root
  const hasCustomOverride = Boolean(options.command?.trim() || service.setupCommand?.trim());
  const localHasLock = Boolean(findLockfile(service.cwd).lockPath);
  const workDir =
    !hasCustomOverride && depStatus.workspaceRoot && !localHasLock
      ? depStatus.workspaceRoot
      : service.cwd;

  if (options.clearPreviousLogs) {
    pm.clearLogs(service.id);
  }

  const allRuntimes = await discoverAllRuntimes(config);
  const { preview, spawnEnv } = resolveServiceExecution(
    service,
    config,
    options.presetId,
    options.presetName,
    allRuntimes
  );

  const registry = config.npmRegistry?.trim();
  const env: NodeJS.ProcessEnv = {
    ...spawnEnv,
    ...(registry ? { npm_config_registry: registry } : {}),
  };

  pm.setPreparing(service.id, true, null);
  const header = options.reasonLabel || '执行依赖安装 / 环境准备';
  pm.appendExternalLog(
    service.id,
    `\x1b[36m▶ ${header} [${service.name}]: ${effectiveCmd}\x1b[0m`,
    'system'
  );
  pm.appendExternalLog(service.id, `\x1b[2m  工作目录: ${workDir}\x1b[0m`, 'system');
  if (registry && depStatus.kind === 'node') {
    pm.appendExternalLog(service.id, `\x1b[2m  镜像源 (npm_config_registry): ${registry}\x1b[0m`, 'system');
  }
  if (preview.resolvedRuntimes) {
    const parts = [
      preview.resolvedRuntimes.node?.name,
      preview.resolvedRuntimes.java?.name,
      preview.resolvedRuntimes.maven?.name,
      preview.resolvedRuntimes.gradle?.name,
    ].filter(Boolean);
    if (parts.length > 0) {
      pm.appendExternalLog(service.id, `\x1b[36m  运行环境: ${parts.join(' | ')}\x1b[0m`, 'system');
    }
  }

  const startedAt = Date.now();
  const child = spawn(effectiveCmd, {
    cwd: workDir,
    env,
    shell: true,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const task: ActiveSetupTask = {
    child,
    pid: child.pid,
    cancelled: false,
  };
  activeSetups.set(service.id, task);

  const stdoutDecoder = new StreamTextDecoder();
  const stderrDecoder = new StreamTextDecoder();
  let stdoutRem = '';
  let stderrRem = '';
  const flushDecoded = (decoded: string, stream: 'stdout' | 'stderr') => {
    if (!decoded) return;
    const text = decoded.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const combined = (stream === 'stdout' ? stdoutRem : stderrRem) + text;
    const lines = combined.split('\n');
    const rem = lines.pop() ?? '';
    if (stream === 'stdout') stdoutRem = rem;
    else stderrRem = rem;
    for (const line of lines) {
      if (line.length > 0) {
        pm.appendExternalLog(service.id, line, stream);
      }
    }
  };

  child.stdout?.on('data', (c: Buffer) => flushDecoded(stdoutDecoder.push(c), 'stdout'));
  child.stderr?.on('data', (c: Buffer) => flushDecoded(stderrDecoder.push(c), 'stderr'));

  child.on('error', (err) => {
    activeSetups.delete(service.id);
    pm.appendExternalLog(
      service.id,
      `\x1b[31m✖ 环境准备命令启动失败: ${err.message}\x1b[0m`,
      'system'
    );
    pm.setPreparing(service.id, false, `环境准备失败: ${err.message}`);
  });

  child.on('close', (code) => {
    flushDecoded(stdoutDecoder.finish(), 'stdout');
    flushDecoded(stderrDecoder.finish(), 'stderr');
    if (stdoutRem) pm.appendExternalLog(service.id, stdoutRem, 'stdout');
    if (stderrRem) pm.appendExternalLog(service.id, stderrRem, 'stderr');
    activeSetups.delete(service.id);
    const sec = ((Date.now() - startedAt) / 1000).toFixed(1);

    if (task.cancelled) {
      pm.appendExternalLog(service.id, `\x1b[33m■ 已手动终止环境准备 (${sec}s)\x1b[0m`, 'system');
      pm.setPreparing(service.id, false, null);
      return;
    }

    if (code === 0) {
      pm.appendExternalLog(
        service.id,
        `\x1b[32m✓ 环境准备/依赖安装完成 (${sec}s)\x1b[0m`,
        'system'
      );
      pm.setPreparing(service.id, false, null);
      if (options.startAfter) {
        void pm
          .startService(service, config, {
            presetId: options.presetId,
            presetName: options.presetName,
            clearPreviousLogs: false,
          })
          .catch((err: unknown) => {
            pm.appendExternalLog(
              service.id,
              `\x1b[31m✖ 自动启动服务失败: ${err instanceof Error ? err.message : String(err)}\x1b[0m`,
              'system'
            );
          });
      }
    } else {
      const msg = `环境准备失败 (退出码: ${code ?? 'null'}, 耗时 ${sec}s)`;
      pm.appendExternalLog(service.id, `\x1b[31m✖ ${msg}\x1b[0m`, 'system');
      pm.setPreparing(service.id, false, msg);
    }
  });

  return { ok: true, command: effectiveCmd, cwd: workDir };
}
