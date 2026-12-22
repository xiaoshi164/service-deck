import type { ServiceConfig } from '../../shared/types.js';
import { resolveArtifactFilePath } from '../browserRunner.js';
import {
  cancelServiceSetup,
  inspectServiceDependencies,
  startServiceSetup,
} from '../dependencyManager.js';
import { resolveServiceExecution } from '../envResolver.js';
import {
  normalizeBasePath,
  resolveEffectiveServiceBasePath,
} from '../frontendProjectAnalyzer.js';
import { resolveServiceProbeUrl, runLoopbackHttpProbe } from '../mcp.js';
import { validateReadyPattern } from '../processManager.js';
import { detectProjectRuntimeRequirement, discoverAllRuntimes } from '../runtimeManager.js';
import { suggestScenarioCommands } from '../scenarioRunner.js';
import { inspectProjectAsync } from '../scanner.js';
import { openInWeChatDevTools, resolveUniAppOutputDir } from '../uniapp.js';
import {
  WorkspaceFileError,
  buildWorkspaceFileTree,
  getWorkspaceLineBlame,
  listWorkspaceDirectory,
  openWorkspaceFolder,
  readWorkspaceFile,
  writeWorkspaceFile,
} from '../workspaceFiles.js';
import { searchConfiguredServices } from '../workspaceSearch.js';
import { normalizeWslCwd, resolveExistingWslDir, validateWslTarget } from '../wsl.js';
import { HttpCommitError, type ServerRouteContext } from './context.js';

export function registerServiceRoutes(ctx: ServerRouteContext): void {
  const { app, getConfig, commitConfig, sendCommitError, pm, scenarioRunner } = ctx;

  // --- Services CRUD ---
  app.post('/api/services', async (req, res) => {
    const body = req.body as Partial<ServiceConfig>;
    if (!body.name || !body.cwd || !body.command) {
      res.status(400).json({ error: '服务名称、工作目录和启动命令不能为空' });
      return;
    }
    const now = Date.now();
    let cwd = body.cwd.trim();
    if (body.wslDistro != null) {
      try {
        cwd = normalizeWslCwd(cwd);
        validateWslTarget(body.wslDistro, cwd);
      } catch (err) {
        res.status(400).json({ error: (err as Error).message });
        return;
      }
    }
    let readyPattern: string | undefined;
    try {
      readyPattern = validateReadyPattern(body.readyPattern);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
      return;
    }
    const normalizedBasePath =
      body.basePath !== undefined
        ? normalizeBasePath(body.basePath)
        : !body.wslDistro && (body.type || 'custom') === 'node'
          ? resolveEffectiveServiceBasePath({
              type: 'node',
              cwd,
              command: body.command.trim(),
            })
          : undefined;
    const svc: ServiceConfig = {
      id: body.id || `svc-${now}-${Math.random().toString(36).slice(2, 7)}`,
      name: body.name.trim(),
      type: body.type || 'custom',
      category: body.category?.trim() || undefined,
      cwd,
      wslDistro: body.wslDistro ?? undefined,
      command: body.command.trim(),
      args: body.args?.trim() || undefined,
      port: body.port ? Number(body.port) : undefined,
      basePath: normalizedBasePath,
      springBuildTool: body.springBuildTool,
      jvmArgs: body.jvmArgs?.trim() || undefined,
      springConfigFiles: body.springConfigFiles || [],
      discoveredEnvFiles: body.discoveredEnvFiles || [],
      envGroupIds: body.envGroupIds || [],
      vars: body.vars || [],
      presets: body.presets || [],
      activePresetId: body.activePresetId || body.presets?.[0]?.id,
      readyPattern,
      requiredRuntime:
        body.requiredRuntime ||
        (body.wslDistro
          ? undefined
          : detectProjectRuntimeRequirement(cwd, body.type || 'custom')),
      javaRuntimeId: body.javaRuntimeId,
      nodeRuntimeId: body.nodeRuntimeId,
      mavenRuntimeId: body.mavenRuntimeId,
      gradleRuntimeId: body.gradleRuntimeId,
      setupCommand: body.setupCommand?.trim() || undefined,
      autoSetupOnMissing: body.autoSetupOnMissing === true ? true : undefined,
      uniapp: body.uniapp,
      scenarios: body.scenarios || [],
      createdAt: now,
      updatedAt: now,
    };
    try {
      await commitConfig((draft) => {
        draft.services.push(svc);
      });
      res.json(svc);
    } catch (err) {
      sendCommitError(res, err);
    }
  });

  app.post('/api/services/batch-import', async (req, res) => {
    const items = (req.body?.services || []) as Partial<ServiceConfig>[];
    const now = Date.now();
    try {
      const created = await commitConfig((draft) => {
        const list: ServiceConfig[] = [];
        for (const body of items) {
          if (!body.name || !body.cwd || !body.command) continue;
          let cwd = body.cwd.trim();
          if (body.wslDistro != null) {
            try {
              cwd = normalizeWslCwd(cwd);
              validateWslTarget(body.wslDistro, cwd);
            } catch {
              continue;
            }
          }
          let readyPattern: string | undefined;
          try {
            readyPattern = validateReadyPattern(body.readyPattern);
          } catch {
            continue;
          }
          const normalizedBasePath =
            body.basePath !== undefined
              ? normalizeBasePath(body.basePath)
              : !body.wslDistro && (body.type || 'custom') === 'node'
                ? resolveEffectiveServiceBasePath({
                    type: 'node',
                    cwd,
                    command: body.command.trim(),
                  })
                : undefined;
          const svc: ServiceConfig = {
            id: `svc-${now}-${Math.random().toString(36).slice(2, 8)}`,
            name: body.name.trim(),
            type: body.type || 'custom',
            category: body.category?.trim() || undefined,
            cwd,
            wslDistro: body.wslDistro ?? undefined,
            command: body.command.trim(),
            args: body.args?.trim() || undefined,
            port: body.port ? Number(body.port) : undefined,
            basePath: normalizedBasePath,
            springBuildTool: body.springBuildTool,
            jvmArgs: body.jvmArgs?.trim() || undefined,
            springConfigFiles: body.springConfigFiles || [],
            discoveredEnvFiles: body.discoveredEnvFiles || [],
            envGroupIds: body.envGroupIds || [],
            vars: body.vars || [],
            presets: body.presets || [],
            activePresetId: body.activePresetId || body.presets?.[0]?.id,
            readyPattern,
            requiredRuntime:
              body.requiredRuntime ||
              (body.wslDistro
                ? undefined
                : detectProjectRuntimeRequirement(cwd, body.type || 'custom')),
            javaRuntimeId: body.javaRuntimeId,
            nodeRuntimeId: body.nodeRuntimeId,
            mavenRuntimeId: body.mavenRuntimeId,
            gradleRuntimeId: body.gradleRuntimeId,
            setupCommand: body.setupCommand?.trim() || undefined,
            autoSetupOnMissing: body.autoSetupOnMissing === true ? true : undefined,
            uniapp: body.uniapp,
            scenarios: body.scenarios || [],
            createdAt: now,
            updatedAt: now,
          };
          draft.services.push(svc);
          list.push(svc);
        }
        return list;
      });
      res.json({ created, config: getConfig() });
    } catch (err) {
      sendCommitError(res, err);
    }
  });

  app.put('/api/services/:id', async (req, res) => {
    const id = req.params.id;
    const patch = req.body as Partial<ServiceConfig>;
    try {
      const updated = await commitConfig((draft) => {
        const idx = draft.services.findIndex((s) => s.id === id);
        if (idx === -1) throw new HttpCommitError(404, '未找到对应服务');
        const existing = draft.services[idx];
        const next: ServiceConfig = {
          ...existing,
          ...patch,
          id: existing.id,
          updatedAt: Date.now(),
        };
        // Normalize explicit null clears (e.g. switching runtime back to "auto") to undefined
        const nullableKeys: Array<keyof ServiceConfig> = [
          'javaRuntimeId',
          'nodeRuntimeId',
          'mavenRuntimeId',
          'gradleRuntimeId',
          'activePresetId',
          'args',
          'jvmArgs',
          'readyPattern',
          'basePath',
          'category',
          'setupCommand',
          'wslDistro',
          'uniapp',
        ];
        for (const k of nullableKeys) {
          if ((next as unknown as Record<string, unknown>)[k] === null) {
            delete (next as unknown as Record<string, unknown>)[k];
          }
        }
        if (next.basePath !== undefined) {
          next.basePath = normalizeBasePath(next.basePath);
        }
        if (next.wslDistro !== undefined) {
          try {
            next.cwd = normalizeWslCwd(next.cwd);
            validateWslTarget(next.wslDistro, next.cwd);
          } catch (err) {
            throw new HttpCommitError(400, (err as Error).message);
          }
        }
        try {
          next.readyPattern = validateReadyPattern(next.readyPattern);
        } catch (err) {
          throw new HttpCommitError(400, (err as Error).message);
        }
        draft.services[idx] = next;
        return next;
      });
      res.json(updated);
    } catch (err) {
      sendCommitError(res, err);
    }
  });

  app.delete('/api/services/:id', async (req, res) => {
    const id = req.params.id;
    try {
      await pm.stopService(id);
    } catch (err: unknown) {
      res.status(500).json({
        error: `停止服务失败，已取消删除: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }
    try {
      await commitConfig((draft) => {
        draft.services = draft.services.filter((s) => s.id !== id);
        for (const g of draft.groups) {
          g.items = g.items.filter((it) => it.serviceId !== id);
        }
      });
      res.json({ ok: true });
    } catch (err) {
      sendCommitError(res, err);
    }
  });

  // --- Open in WeChat DevTools (uni-app / Mini Program) ---
  app.post('/api/services/:id/open-wechat-devtools', async (req, res) => {
    const config = getConfig();
    const svc = config.services.find((s) => s.id === req.params.id);
    if (!svc) {
      res.status(404).json({ error: '未找到服务' });
      return;
    }
    const outputDir = resolveUniAppOutputDir(svc);
    const result = await openInWeChatDevTools(outputDir, config);
    if (!result.ok) {
      res.status(400).json({ ...result, error: result.error || result.message });
      return;
    }
    res.json(result);
  });

  // --- Env Preview & Detection ---
  app.post('/api/services/:id/preview-env', async (req, res) => {
    const config = getConfig();
    const svc = config.services.find((s) => s.id === req.params.id);
    if (!svc) {
      res.status(404).json({ error: '未找到服务' });
      return;
    }
    const { presetId, presetName } = req.body || {};
    const allRuntimes = svc.wslDistro ? [] : await discoverAllRuntimes(config);
    const { preview } = resolveServiceExecution(svc, config, presetId, presetName, allRuntimes);
    res.json(preview);
  });

  app.post('/api/services/:id/detect-runtime', async (req, res) => {
    const id = req.params.id;
    try {
      const out = await commitConfig((draft) => {
        const idx = draft.services.findIndex((s) => s.id === id);
        if (idx === -1) throw new HttpCommitError(404, '未找到服务');
        const svc = draft.services[idx];
        const reqInfo = svc.wslDistro ? undefined : detectProjectRuntimeRequirement(svc.cwd, svc.type);
        draft.services[idx] = { ...svc, requiredRuntime: reqInfo, updatedAt: Date.now() };
        return { service: draft.services[idx], requiredRuntime: reqInfo };
      });
      res.json(out);
    } catch (err) {
      sendCommitError(res, err);
    }
  });

  app.post('/api/services/:id/refresh-envs', async (req, res) => {
    const id = req.params.id;
    const currentSvc = getConfig().services.find((s) => s.id === id);
    if (!currentSvc) {
      res.status(404).json({ error: '未找到服务' });
      return;
    }
    const presetColors = ['#57965C', '#E5C07B', '#F75464', '#3574F0', '#C77DBB', '#2AACB8'];
    try {
      let dir = currentSvc.cwd;
      if (currentSvc.wslDistro) {
        const resolved = await resolveExistingWslDir(currentSvc.wslDistro, currentSvc.cwd);
        if (!resolved) throw new HttpCommitError(400, '无法读取 WSL 项目目录，请确认发行版和路径');
        dir = resolved;
      }
      const { springProfiles, envFiles, port, basePath } = await inspectProjectAsync(
        dir,
        currentSvc.command,
        Boolean(currentSvc.wslDistro),
        false
      );
      const out = await commitConfig((draft) => {
        const idx = draft.services.findIndex((s) => s.id === id);
        if (idx === -1) throw new HttpCommitError(404, '未找到服务');
        const svc = draft.services[idx];
        if (svc.cwd !== currentSvc.cwd || svc.wslDistro !== currentSvc.wslDistro) {
          throw new HttpCommitError(400, '项目目录已更改，请重新扫描');
        }
        const existingNames = new Set(svc.presets.map((p) => p.name.toLowerCase()));
        const existingProfiles = new Set(
          svc.presets
            .map((p) => p.springProfile?.trim().toLowerCase())
            .filter((x): x is string => Boolean(x))
        );
        const addedNames: string[] = [];
        const now = Date.now();
        const nextPresets = [...svc.presets];

        const addEnvFilePresets = () => {
          for (const ef of envFiles) {
            const cleanName = ef === '.env' ? 'default' : ef.replace(/^\.env\./, '');
            if (!cleanName || existingNames.has(cleanName.toLowerCase())) continue;
            existingNames.add(cleanName.toLowerCase());
            const files =
              ef === '.env'
                ? ['.env']
                : envFiles.includes('.env')
                  ? ['.env', ef]
                  : [ef];
            nextPresets.push({
              id: `preset-${now}-${addedNames.length}-${Math.random().toString(36).slice(2, 6)}`,
              name: cleanName,
              color: presetColors[nextPresets.length % presetColors.length],
              envFiles: files,
              vars: [],
            });
            addedNames.push(cleanName);
          }
        };

        if (svc.type === 'spring') {
          for (const prof of springProfiles) {
            const key = prof.toLowerCase();
            if (existingNames.has(key) || existingProfiles.has(key)) continue;
            existingNames.add(key);
            existingProfiles.add(key);
            nextPresets.push({
              id: `preset-${now}-${addedNames.length}-${Math.random().toString(36).slice(2, 6)}`,
              name: prof,
              color: presetColors[nextPresets.length % presetColors.length],
              springProfile: prof,
              envFiles: [],
              vars: [],
            });
            addedNames.push(prof);
          }
          if (springProfiles.length === 0 && envFiles.length > 0) {
            addEnvFilePresets();
          }
        } else {
          addEnvFilePresets();
        }

        const validActive =
          svc.activePresetId && nextPresets.some((p) => p.id === svc.activePresetId)
            ? svc.activePresetId
            : nextPresets[0]?.id;

        const updated: ServiceConfig = {
          ...svc,
          discoveredEnvFiles: envFiles,
          presets: nextPresets,
          activePresetId: validActive,
          port: svc.port ?? port,
          basePath: svc.basePath ?? basePath,
          updatedAt: now,
        };
        draft.services[idx] = updated;
        return {
          service: updated,
          addedNames,
          totalPresets: nextPresets.length,
          springProfiles,
          envFiles,
        };
      });
      res.json(out);
    } catch (err) {
      sendCommitError(res, err);
    }
  });

  // --- Service Runtime Actions ---
  app.post('/api/services/:id/start', async (req, res) => {
    const id = req.params.id;
    const svc = getConfig().services.find((s) => s.id === id);
    if (!svc) {
      res.status(404).json({ error: '未找到服务' });
      return;
    }
    try {
      const { presetId, presetName, clearPreviousLogs } = req.body || {};
      if (
        presetId &&
        svc.presets.some((p) => p.id === presetId) &&
        svc.activePresetId !== presetId
      ) {
        await commitConfig((draft) => {
          const s = draft.services.find((item) => item.id === id);
          if (s) s.activePresetId = presetId;
        });
      }
      const latestConfig = getConfig();
      const freshSvc = latestConfig.services.find((s) => s.id === id) || svc;
      if (freshSvc.autoSetupOnMissing) {
        const dep = inspectServiceDependencies(freshSvc);
        if (dep.status === 'missing' && dep.effectiveCommand) {
          await startServiceSetup(pm, freshSvc, latestConfig, {
            startAfter: true,
            presetId,
            presetName,
            clearPreviousLogs: Boolean(clearPreviousLogs),
            reasonLabel: '检测到缺少依赖，启动前自动准备环境',
          });
          res.json(pm.getRuntime(freshSvc.id));
          return;
        }
      }
      const rt = await pm.startService(freshSvc, latestConfig, {
        presetId,
        presetName,
        clearPreviousLogs,
      });
      res.json(rt);
    } catch (err: unknown) {
      sendCommitError(res, err);
    }
  });

  app.get('/api/services/:id/deps', (req, res) => {
    const svc = getConfig().services.find((s) => s.id === req.params.id);
    if (!svc) {
      res.status(404).json({ error: '未找到服务' });
      return;
    }
    res.json(inspectServiceDependencies(svc));
  });

  app.post('/api/services/:id/setup', async (req, res) => {
    const config = getConfig();
    const svc = config.services.find((s) => s.id === req.params.id);
    if (!svc) {
      res.status(404).json({ error: '未找到服务' });
      return;
    }
    try {
      const { command, startAfter, presetId, presetName, clearPreviousLogs } = req.body || {};
      const out = await startServiceSetup(pm, svc, config, {
        command: typeof command === 'string' ? command : undefined,
        startAfter: Boolean(startAfter),
        presetId: typeof presetId === 'string' ? presetId : undefined,
        presetName: typeof presetName === 'string' ? presetName : undefined,
        clearPreviousLogs: Boolean(clearPreviousLogs),
      });
      res.json({ ...out, runtime: pm.getRuntime(svc.id) });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.put('/api/settings/npm-registry', async (req, res) => {
    const raw = req.body?.npmRegistry;
    const cleaned = typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
    try {
      await commitConfig((draft) => {
        draft.npmRegistry = cleaned;
      });
      res.json({ npmRegistry: cleaned ?? null });
    } catch (err) {
      sendCommitError(res, err);
    }
  });

  app.post('/api/services/:id/stop', async (req, res) => {
    try {
      await cancelServiceSetup(req.params.id);
      const rt = await pm.stopService(req.params.id);
      res.json(rt);
    } catch (err: unknown) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/services/:id/restart', async (req, res) => {
    const id = req.params.id;
    const svc = getConfig().services.find((s) => s.id === id);
    if (!svc) {
      res.status(404).json({ error: '未找到服务' });
      return;
    }
    try {
      const { presetId, presetName } = req.body || {};
      if (
        presetId &&
        svc.presets.some((p) => p.id === presetId) &&
        svc.activePresetId !== presetId
      ) {
        await commitConfig((draft) => {
          const s = draft.services.find((item) => item.id === id);
          if (s) s.activePresetId = presetId;
        });
      }
      const latestConfig = getConfig();
      const freshSvc = latestConfig.services.find((s) => s.id === id) || svc;
      const rt = await pm.restartService(freshSvc, latestConfig, { presetId, presetName });
      res.json(rt);
    } catch (err: unknown) {
      sendCommitError(res, err);
    }
  });

  app.post('/api/services/:id/stdin', (req, res) => {
    const text = String(req.body?.input ?? '');
    const ok = pm.sendInput(req.params.id, text);
    if (!ok) {
      res.status(400).json({ error: '服务未运行或不支持标准输入' });
      return;
    }
    res.json({ ok: true });
  });

  app.post('/api/services/:id/probe-http', async (req, res) => {
    const svc = getConfig().services.find((s) => s.id === req.params.id);
    if (!svc) {
      res.status(404).json({ error: '未找到服务' });
      return;
    }
    try {
      const rt = pm.getRuntime(svc.id);
      const rawPath = typeof req.body?.path === 'string' ? req.body.path : '/';
      const url = resolveServiceProbeUrl(svc, rt.detectedPort, rawPath, rt.entryUrl);
      const probe = await runLoopbackHttpProbe({
        url,
        method: typeof req.body?.method === 'string' ? req.body.method : 'GET',
        expectedStatus:
          req.body?.expectedStatus !== undefined ? Number(req.body.expectedStatus) : undefined,
        expectBodyContains:
          typeof req.body?.expectBodyContains === 'string'
            ? req.body.expectBodyContains
            : undefined,
        timeoutMs: req.body?.timeoutMs !== undefined ? Number(req.body.timeoutMs) : 5000,
        authToken: ctx.authToken,
      });
      res.json(probe);
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // --- Logs ---
  app.get('/api/services/:id/logs', (req, res) => {
    const limit = req.query.limit ? Number(req.query.limit) : undefined;
    const afterId = req.query.afterId ? Number(req.query.afterId) : undefined;
    if (afterId && Number.isFinite(afterId) && afterId > 0) {
      res.json(pm.getLogsSince(req.params.id, { limit, afterId }));
      return;
    }
    res.json({ entries: pm.getLogs(req.params.id, limit), reset: false });
  });

  app.post('/api/services/:id/logs/clear', (req, res) => {
    pm.clearLogs(req.params.id);
    res.json({ ok: true });
  });

  app.post('/api/logs/multi', (req, res) => {
    const serviceIds = (req.body?.serviceIds || []) as string[];
    const merged = serviceIds
      .flatMap((id) => pm.getLogs(id))
      .sort((a, b) => a.ts - b.ts || a.id - b.id);
    res.json({ entries: merged.slice(-10000) });
  });

  // --- Batch Actions ---
  app.post('/api/services/batch-action', async (req, res) => {
    const config = getConfig();
    const { action, serviceIds, presetName } = req.body as {
      action: 'start' | 'stop' | 'restart';
      serviceIds: string[];
      presetName?: string;
    };
    const serviceMap = new Map(config.services.map((s) => [s.id, s]));
    const errors: string[] = [];
    for (const id of serviceIds || []) {
      try {
        if (action === 'stop') {
          await pm.stopService(id);
        } else if (action === 'start') {
          const svc = serviceMap.get(id);
          if (svc) await pm.startService(svc, config, { presetName });
        } else if (action === 'restart') {
          const svc = serviceMap.get(id);
          if (svc) await pm.restartService(svc, config, { presetName });
        }
      } catch (err: unknown) {
        errors.push(`${id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (errors.length > 0) {
      res.status(500).json({ error: errors.join('; ') });
      return;
    }
    res.json({ ok: true });
  });

  // --- Service Workspace File Explorer & Editor ---
  const resolveServiceWorkspaceRoot = async (svc: ServiceConfig): Promise<string> => {
    if (!svc.wslDistro) return svc.cwd;
    try {
      const resolved = await resolveExistingWslDir(svc.wslDistro, svc.cwd);
      if (!resolved) throw new WorkspaceFileError(400, '服务工作目录不可访问');
      return resolved;
    } catch (err) {
      if (err instanceof WorkspaceFileError) throw err;
      throw new WorkspaceFileError(400, err instanceof Error ? err.message : '服务工作目录不可访问');
    }
  };

  app.post('/api/services/:id/files/open-folder', async (req, res) => {
    const svc = getConfig().services.find((s) => s.id === req.params.id);
    if (!svc) {
      res.status(404).json({ error: '未找到服务' });
      return;
    }
    const file = req.query.path;
    if (file !== undefined && typeof file !== 'string') {
      res.status(400).json({ error: '文件路径无效' });
      return;
    }
    try {
      const root = await resolveServiceWorkspaceRoot(svc);
      await openWorkspaceFolder(root, file);
      res.json({ ok: true });
    } catch (err) {
      res.status(err instanceof WorkspaceFileError ? err.statusCode : 500)
        .json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/services/:id/files/tree', async (req, res) => {
    const svc = getConfig().services.find((s) => s.id === req.params.id);
    if (!svc) {
      res.status(404).json({ error: '未找到服务' });
      return;
    }
    try {
      const root = await resolveServiceWorkspaceRoot(svc);
      const includeIgnored = req.query.includeIgnored === 'true' || req.query.includeIgnored === '1';
      const lazy = req.query.lazy === 'true' || req.query.lazy === '1';
      const dir = typeof req.query.dir === 'string' ? req.query.dir : undefined;
      if (lazy || dir !== undefined) {
        res.json(listWorkspaceDirectory(root, dir || '', includeIgnored));
      } else {
        res.json(buildWorkspaceFileTree(root, includeIgnored));
      }
    } catch (err: unknown) {
      if (err instanceof WorkspaceFileError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/services/:id/files/content', async (req, res) => {
    const svc = getConfig().services.find((s) => s.id === req.params.id);
    if (!svc) {
      res.status(404).json({ error: '未找到服务' });
      return;
    }
    try {
      const root = await resolveServiceWorkspaceRoot(svc);
      const relPath = typeof req.query.path === 'string' ? req.query.path : '';
      res.json(readWorkspaceFile(root, relPath));
    } catch (err: unknown) {
      if (err instanceof WorkspaceFileError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/services/:id/files/blame', async (req, res) => {
    const svc = getConfig().services.find((s) => s.id === req.params.id);
    if (!svc) {
      res.status(404).json({ error: '未找到服务' });
      return;
    }
    try {
      const relPath = typeof req.query.path === 'string' ? req.query.path : '';
      const line = Number(req.query.line);
      const root = await resolveServiceWorkspaceRoot(svc);
      res.json(await getWorkspaceLineBlame(root, relPath, line));
    } catch (err: unknown) {
      if (err instanceof WorkspaceFileError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.put('/api/services/:id/files/content', async (req, res) => {
    const svc = getConfig().services.find((s) => s.id === req.params.id);
    if (!svc) {
      res.status(404).json({ error: '未找到服务' });
      return;
    }
    try {
      const root = await resolveServiceWorkspaceRoot(svc);
      const relPath = typeof req.body?.path === 'string' ? req.body.path : '';
      const content = typeof req.body?.content === 'string' ? req.body.content : '';
      const createIfMissing = req.body?.createIfMissing === true;
      res.json(writeWorkspaceFile(root, relPath, content, createIfMissing));
    } catch (err: unknown) {
      if (err instanceof WorkspaceFileError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/workspace/search', async (req, res) => {
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const mode =
        body.mode === 'endpoints' || body.mode === 'files' ? body.mode : 'text';
      const serviceIds = Array.isArray(body.serviceIds)
        ? body.serviceIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
        : undefined;
      const result = await searchConfiguredServices(getConfig().services, {
        mode,
        query: typeof body.query === 'string' ? body.query : '',
        serviceIds,
        caseSensitive: body.caseSensitive === true,
        wholeWord: body.wholeWord === true,
        regex: body.regex === true,
        fileMask: typeof body.fileMask === 'string' ? body.fileMask : undefined,
        includeIgnored: body.includeIgnored === true,
        httpMethod: typeof body.httpMethod === 'string' ? body.httpMethod : undefined,
        maxResults:
          typeof body.maxResults === 'number' && Number.isFinite(body.maxResults)
            ? body.maxResults
            : undefined,
      });
      res.json(result);
    } catch (err: unknown) {
      if (err instanceof WorkspaceFileError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // --- Service Scenario Testing ---
  app.get('/api/services/:id/scenarios/runs', (req, res) => {
    const svc = getConfig().services.find((s) => s.id === req.params.id);
    if (!svc) {
      res.status(404).json({ error: '未找到服务' });
      return;
    }
    res.json({ runs: scenarioRunner.getRuns(svc.id) });
  });

  app.get('/api/services/:id/scenarios/suggestions', (req, res) => {
    const svc = getConfig().services.find((s) => s.id === req.params.id);
    if (!svc) {
      res.status(404).json({ error: '未找到服务' });
      return;
    }
    res.json({ commands: suggestScenarioCommands(svc) });
  });

  app.post('/api/services/:id/scenarios/:scenarioId/run', (req, res) => {
    const config = getConfig();
    const svc = config.services.find((s) => s.id === req.params.id);
    if (!svc) {
      res.status(404).json({ error: '未找到服务' });
      return;
    }
    const scenario = (svc.scenarios || []).find((sc) => sc.id === req.params.scenarioId);
    if (!scenario) {
      res.status(404).json({ error: '未找到对应测试场景' });
      return;
    }
    const presetId =
      typeof req.body?.presetId === 'string' ? req.body.presetId.trim() || undefined : undefined;
    const run = scenarioRunner.startRun(svc, config, scenario, presetId);
    res.json({ run });
  });

  app.post('/api/services/:id/scenarios/runs/:runId/cancel', (req, res) => {
    const ok = scenarioRunner.cancelRun(req.params.runId);
    res.json({ ok });
  });

  app.get('/api/scenarios/artifacts/:runId/:file', (req, res) => {
    const fullPath = resolveArtifactFilePath(req.params.runId, req.params.file);
    if (!fullPath) {
      res.status(404).json({ error: '未找到截图产物' });
      return;
    }
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.sendFile(fullPath);
  });
}
