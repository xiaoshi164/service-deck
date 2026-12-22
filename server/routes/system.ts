import fs from 'node:fs';
import path from 'node:path';
import { resolveServiceEffectivePort } from '../envResolver.js';
import { killProcessTree, listListeningPorts } from '../portManager.js';
import {
  DEFAULT_RUNTIME_STORAGE_DIR,
  RUNTIME_CATALOG,
  discoverAllRuntimes,
  downloadAndInstallRuntime,
  getActiveDownloadTasks,
  inspectRuntimeDirectory,
  invalidateRuntimeCache,
} from '../runtimeManager.js';
import {
  inspectProjectAsync,
  openNativeFolderDialog,
  scanWorkspaceDirectory,
} from '../scanner.js';
import { ensureDemoServicesInstalled } from '../storage.js';
import { getUniAppToolsStatus, startUniAppKernelInstall } from '../uniapp.js';
import { getAppVersion } from '../updater.js';
import { listWslDistros, resolveExistingWslDir, wslProjectPath } from '../wsl.js';
import { HttpCommitError, type ServerRouteContext } from './context.js';

export function registerSystemRoutes(ctx: ServerRouteContext): void {
  const {
    app,
    getConfig,
    getConfigWarning,
    resetConfigAfterBackup,
    commitConfig,
    sendCommitError,
    broadcast,
    getListenPort,
    pm,
  } = ctx;

  // --- Health & Bootstrap ---
  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      app: 'servicedeck',
      pid: process.pid,
      port: getListenPort(),
      engine: 'node',
      version: getAppVersion(),
    });
  });

  app.get('/api/bootstrap', (_req, res) => {
    const config = getConfig();
    res.json({
      config,
      runtimes: pm.getAllRuntimes(config.services),
      configWarning: getConfigWarning(),
    });
  });

  app.post('/api/config/reset-after-backup', async (_req, res) => {
    try {
      const { fresh, backupPath } = await resetConfigAfterBackup();
      res.json({
        config: fresh,
        runtimes: pm.getAllRuntimes(fresh.services),
        backupPath,
        configWarning: null,
      });
    } catch (err: unknown) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // --- Demo Setup ---
  app.post('/api/demo/install', async (_req, res) => {
    try {
      await commitConfig((draft) => {
        const updated = ensureDemoServicesInstalled(draft);
        Object.assign(draft, updated);
      });
      const config = getConfig();
      res.json({ config, runtimes: pm.getAllRuntimes(config.services) });
    } catch (err) {
      sendCommitError(res, err);
    }
  });

  // --- WSL Distributions ---
  app.get('/api/wsl/distributions', async (_req, res) => {
    try {
      res.json({ distros: await listWslDistros() });
    } catch (err) {
      res.status(503).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // --- Workspace Auto-Scanner & Folder Picker ---
  app.post('/api/scan', async (req, res) => {
    const dir = String(req.body?.path || '').trim();
    if (!dir) {
      res.status(400).json({ error: '请输入要扫描的目录路径' });
      return;
    }
    try {
      const config = getConfig();
      const candidates = scanWorkspaceDirectory(dir, config.services);
      if (!config.recentScanPaths.includes(dir)) {
        await commitConfig((draft) => {
          if (!draft.recentScanPaths.includes(dir)) {
            draft.recentScanPaths = [dir, ...draft.recentScanPaths].slice(0, 8);
          }
        });
      }
      res.json({ candidates });
    } catch (err: unknown) {
      const status = err instanceof HttpCommitError ? err.statusCode : 400;
      res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/system/pick-folder', async (req, res) => {
    try {
      const distro = req.body?.wslDistro;
      const initialPath =
        distro == null
          ? undefined
          : (await resolveExistingWslDir(distro, '/')) ?? wslProjectPath(distro, '/');
      const selected = await openNativeFolderDialog(initialPath);
      res.json({ path: selected });
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
    }
  });

  app.post('/api/system/inspect-launch-options', async (req, res) => {
    let dir = String(req.body?.path || '').trim();
    const distro = req.body?.wslDistro;
    const linux = distro != null;
    if (linux) {
      try {
        const resolved = await resolveExistingWslDir(distro, dir);
        if (!resolved) throw new Error('无法读取 WSL 项目目录，请确认发行版和路径');
        dir = resolved;
      } catch (error) {
        res.status(400).json({ error: (error as Error).message });
        return;
      }
    }
    const command = typeof req.body?.command === 'string' ? req.body.command.trim() : undefined;
    const inspected = await inspectProjectAsync(
      dir,
      command,
      linux,
      true
    );
    res.json(inspected);
  });

  app.get('/api/window/state', (_req, res) => {
    res.json({ isDesktop: false, isMaximized: false });
  });
  app.post('/api/window/minimize', (_req, res) => res.json({ ok: true }));
  app.post('/api/window/toggle-maximize', (_req, res) => res.json({ ok: true, isMaximized: false }));
  app.post('/api/window/close', (_req, res) => res.json({ ok: true }));
  app.post('/api/window/start-dragging', (_req, res) => res.json({ ok: true }));

  // --- Runtime Manager (JDK / Node / Maven / Gradle) ---
  app.get('/api/runtimes', async (_req, res) => {
    const config = getConfig();
    const installed = await discoverAllRuntimes(config, false);
    res.json({
      installed,
      catalog: RUNTIME_CATALOG,
      storageDir: config.runtimeStorageDir || DEFAULT_RUNTIME_STORAGE_DIR,
      activeTasks: getActiveDownloadTasks(),
    });
  });

  app.post('/api/runtimes/rescan', async (_req, res) => {
    const config = getConfig();
    const installed = await discoverAllRuntimes(config, true);
    res.json({
      installed,
      storageDir: config.runtimeStorageDir || DEFAULT_RUNTIME_STORAGE_DIR,
    });
  });

  app.put('/api/runtimes/storage-dir', async (req, res) => {
    const dir = String(req.body?.path || '').trim();
    if (!dir) {
      res.status(400).json({ error: '请指定有效的环境存放目录' });
      return;
    }
    const resolved = path.resolve(dir);
    try {
      fs.mkdirSync(resolved, { recursive: true });
      await commitConfig((draft) => {
        draft.runtimeStorageDir = resolved;
      });
      invalidateRuntimeCache();
      const installed = await discoverAllRuntimes(getConfig(), true);
      res.json({ storageDir: resolved, installed });
    } catch (err) {
      sendCommitError(res, err);
    }
  });

  app.post('/api/runtimes/add-dir', async (req, res) => {
    const dir = String(req.body?.path || '').trim();
    const preferredKind = req.body?.kind as 'java' | 'node' | 'maven' | 'gradle' | undefined;
    const bindServiceId = req.body?.bindServiceId as string | undefined;
    if (!dir) {
      res.status(400).json({ error: '请选择或输入运行环境目录' });
      return;
    }
    const found = await inspectRuntimeDirectory(dir, preferredKind, 'manual');
    if (!found) {
      res.status(400).json({
        error:
          '该目录下未检测到有效的 java.exe (bin/java.exe)、node.exe、mvn.cmd (bin/mvn.cmd) 或 gradle.bat (bin/gradle.bat)',
      });
      return;
    }
    try {
      await commitConfig((draft) => {
        draft.customRuntimes = [
          ...(draft.customRuntimes || []).filter(
            (r) => !(r.kind === found.kind && r.homeDir.toLowerCase() === found.homeDir.toLowerCase())
          ),
          found,
        ];
        if (bindServiceId) {
          const sIdx = draft.services.findIndex((s) => s.id === bindServiceId);
          if (sIdx !== -1) {
            if (found.kind === 'java') draft.services[sIdx].javaRuntimeId = found.id;
            else if (found.kind === 'node') draft.services[sIdx].nodeRuntimeId = found.id;
            else if (found.kind === 'maven') draft.services[sIdx].mavenRuntimeId = found.id;
            else if (found.kind === 'gradle') draft.services[sIdx].gradleRuntimeId = found.id;
            draft.services[sIdx].updatedAt = Date.now();
          }
        }
      });
      invalidateRuntimeCache();
      const installed = await discoverAllRuntimes(getConfig(), true);
      res.json({ added: found, installed });
    } catch (err) {
      sendCommitError(res, err);
    }
  });

  app.delete('/api/runtimes/:id', async (req, res) => {
    const id = req.params.id;
    const deleteFiles = req.query.deleteFiles === 'true';

    if (deleteFiles) {
      const config = getConfig();
      const all = await discoverAllRuntimes(config, false);
      const target = all.find((r) => r.id === id);
      if (target) {
        const storageDir = path.resolve(config.runtimeStorageDir || DEFAULT_RUNTIME_STORAGE_DIR);
        const rtHome = path.resolve(target.homeDir);
        const rel = path.relative(storageDir, rtHome);
        const isInside = Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));

        if (!isInside) {
          res.status(400).json({
            error: '出于安全保护，仅支持从磁盘删除下载到「环境下载存放目录」内的托管环境',
          });
          return;
        }

        const parent = path.dirname(rtHome);
        const parentRel = path.relative(storageDir, parent);
        const parentInside = Boolean(
          parentRel && !parentRel.startsWith('..') && !path.isAbsolute(parentRel)
        );
        const dirToRemove = parentInside ? parent : rtHome;

        try {
          fs.rmSync(dirToRemove, { recursive: true, force: true });
        } catch (err: unknown) {
          res.status(500).json({
            error: `删除目录失败（请先停止正在使用该环境的服务）: ${err instanceof Error ? err.message : String(err)}`,
          });
          return;
        }
      }
    }

    try {
      await commitConfig((draft) => {
        draft.customRuntimes = (draft.customRuntimes || []).filter((r) => r.id !== id);
        for (const s of draft.services) {
          if (s.javaRuntimeId === id) s.javaRuntimeId = undefined;
          if (s.nodeRuntimeId === id) s.nodeRuntimeId = undefined;
          if (s.mavenRuntimeId === id) s.mavenRuntimeId = undefined;
          if (s.gradleRuntimeId === id) s.gradleRuntimeId = undefined;
        }
      });
      invalidateRuntimeCache();
      const installed = await discoverAllRuntimes(getConfig(), true);
      res.json({ installed });
    } catch (err) {
      sendCommitError(res, err);
    }
  });

  app.post('/api/runtimes/download', async (req, res) => {
    const config = getConfig();
    const catalogId = String(req.body?.catalogId || '').trim();
    const targetDir = String(
      req.body?.targetDir || config.runtimeStorageDir || DEFAULT_RUNTIME_STORAGE_DIR
    ).trim();
    const bindServiceId = req.body?.bindServiceId as string | undefined;

    if (!catalogId) {
      res.status(400).json({ error: '请指定要下载的运行环境版本' });
      return;
    }

    if (targetDir && path.resolve(targetDir) !== config.runtimeStorageDir) {
      try {
        await commitConfig((draft) => {
          draft.runtimeStorageDir = path.resolve(targetDir);
        });
      } catch (err) {
        sendCommitError(res, err);
        return;
      }
    }

    void downloadAndInstallRuntime({
      catalogId,
      targetDir,
      bindServiceId,
      onProgress: (task) => {
        broadcast({ type: 'runtime_download', task });
      },
      onInstalled: (runtime, sid) => {
        void commitConfig((draft) => {
          draft.customRuntimes = [
            ...(draft.customRuntimes || []).filter(
              (r) =>
                !(
                  r.kind === runtime.kind &&
                  r.homeDir.toLowerCase() === runtime.homeDir.toLowerCase()
                )
            ),
            runtime,
          ];
          if (sid) {
            const sIdx = draft.services.findIndex((s) => s.id === sid);
            if (sIdx !== -1) {
              if (runtime.kind === 'java') draft.services[sIdx].javaRuntimeId = runtime.id;
              else if (runtime.kind === 'node') draft.services[sIdx].nodeRuntimeId = runtime.id;
              else if (runtime.kind === 'maven') draft.services[sIdx].mavenRuntimeId = runtime.id;
              else if (runtime.kind === 'gradle') draft.services[sIdx].gradleRuntimeId = runtime.id;
              draft.services[sIdx].updatedAt = Date.now();
            }
          }
        }).catch((err) => {
          console.error('[ServiceDeck] failed to persist installed runtime:', err);
        });
      },
    });

    res.json({ ok: true, targetDir });
  });

  // --- Port Manager ---
  app.get('/api/ports', async (_req, res) => {
    try {
      const config = getConfig();
      const runtimes = pm.getAllRuntimes(config.services);
      const effectivePorts: Record<string, number> = {};
      for (const s of config.services) {
        const p = resolveServiceEffectivePort(s, config);
        if (p) effectivePorts[s.id] = p;
      }
      const ports = await listListeningPorts(
        config.services,
        runtimes,
        pm.getTrackedPidsByService(),
        effectivePorts
      );
      res.json({ ports, effectivePorts });
    } catch (err: unknown) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/ports/kill', async (req, res) => {
    const pid = Number(req.body?.pid);
    if (!Number.isFinite(pid) || pid <= 0) {
      res.status(400).json({ error: '无效的 PID' });
      return;
    }
    try {
      await killProcessTree(pid);
      res.json({ ok: true });
    } catch (err: unknown) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // --- uni-app Standalone Compiler Kernel & WeChat DevTools ---
  app.get('/api/uniapp/status', async (_req, res) => {
    try {
      const status = await getUniAppToolsStatus(getConfig());
      res.json(status);
    } catch (err: unknown) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.put('/api/uniapp/config', async (req, res) => {
    const wechatDevtoolsPath =
      typeof req.body?.wechatDevtoolsPath === 'string'
        ? req.body.wechatDevtoolsPath.trim() || undefined
        : undefined;
    const hbuilderxPath =
      typeof req.body?.hbuilderxPath === 'string'
        ? req.body.hbuilderxPath.trim() || undefined
        : undefined;
    try {
      await commitConfig((draft) => {
        draft.uniapp = {
          ...(draft.uniapp || {}),
          ...('wechatDevtoolsPath' in (req.body || {}) ? { wechatDevtoolsPath } : {}),
          ...('hbuilderxPath' in (req.body || {}) ? { hbuilderxPath } : {}),
        };
      });
      const status = await getUniAppToolsStatus(getConfig());
      res.json(status);
    } catch (err) {
      sendCommitError(res, err);
    }
  });

  app.post('/api/uniapp/kernels/install', async (req, res) => {
    const rawVer = String(req.body?.vueVersion || '3').trim();
    const vueVersion = rawVer === '2' ? '2' : '3';
    try {
      const config = getConfig();
      const allRuntimes = await discoverAllRuntimes(config, false);
      const task = startUniAppKernelInstall(config, vueVersion, allRuntimes);
      res.json({ ok: true, task });
    } catch (err: unknown) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });
}
