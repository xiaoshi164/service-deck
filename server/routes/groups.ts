import type { AiCliProviderId, EnvGroup, ServiceGroup, ScenarioAnalysisEvent } from '../../shared/types.js';
import { preflightGroupScenario } from '../groupScenarioRunner.js';
import { deleteGroupAuthRole, listGroupAuthRoles } from '../playwrightAuthVault.js';
import { HttpCommitError, type ServerRouteContext } from './context.js';

export function registerGroupRoutes(ctx: ServerRouteContext): void {
  const {
    app,
    getConfig,
    commitConfig,
    sendCommitError,
    pm,
    groupScenarioRunner,
    authVault,
  } = ctx;

  // --- Env Groups CRUD ---
  app.post('/api/env-groups', async (req, res) => {
    const body = req.body as Partial<EnvGroup>;
    if (!body.name?.trim()) {
      res.status(400).json({ error: '环境变量组名称不能为空' });
      return;
    }
    const group: EnvGroup = {
      id: body.id || `env-grp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: body.name.trim(),
      description: body.description?.trim(),
      color: body.color || '#3574F0',
      vars: body.vars || [],
    };
    try {
      await commitConfig((draft) => {
        draft.envGroups.push(group);
      });
      res.json(group);
    } catch (err) {
      sendCommitError(res, err);
    }
  });

  app.put('/api/env-groups/:id', async (req, res) => {
    const id = req.params.id;
    try {
      const updated = await commitConfig((draft) => {
        const idx = draft.envGroups.findIndex((g) => g.id === id);
        if (idx === -1) throw new HttpCommitError(404, '未找到环境变量组');
        draft.envGroups[idx] = { ...draft.envGroups[idx], ...req.body, id };
        return draft.envGroups[idx];
      });
      res.json(updated);
    } catch (err) {
      sendCommitError(res, err);
    }
  });

  app.delete('/api/env-groups/:id', async (req, res) => {
    const id = req.params.id;
    try {
      await commitConfig((draft) => {
        draft.envGroups = draft.envGroups.filter((g) => g.id !== id);
        for (const s of draft.services) {
          s.envGroupIds = s.envGroupIds.filter((gid) => gid !== id);
          for (const p of s.presets) {
            if (p.envGroupIds) p.envGroupIds = p.envGroupIds.filter((gid) => gid !== id);
          }
        }
      });
      res.json({ ok: true });
    } catch (err) {
      sendCommitError(res, err);
    }
  });

  // --- Service Orchestration Groups CRUD & Run ---
  app.post('/api/groups', async (req, res) => {
    const body = req.body as Partial<ServiceGroup>;
    if (!body.name?.trim()) {
      res.status(400).json({ error: '编排组名称不能为空' });
      return;
    }
    const group: ServiceGroup = {
      id: body.id || `grp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: body.name.trim(),
      description: body.description?.trim(),
      color: body.color || '#3574F0',
      defaultPresetName: body.defaultPresetName?.trim() || undefined,
      launchMode: body.launchMode || 'sequential',
      items: body.items || [],
      vars: body.vars || [],
      scenarios: Array.isArray(body.scenarios) ? body.scenarios : undefined,
      scenarioParams: Array.isArray(body.scenarioParams) ? body.scenarioParams : undefined,
    };
    try {
      await commitConfig((draft) => {
        draft.groups.push(group);
      });
      res.json(group);
    } catch (err) {
      sendCommitError(res, err);
    }
  });

  app.put('/api/groups/:id', async (req, res) => {
    const id = req.params.id;
    try {
      const updated = await commitConfig((draft) => {
        const idx = draft.groups.findIndex((g) => g.id === id);
        if (idx === -1) throw new HttpCommitError(404, '未找到编排组');
        draft.groups[idx] = { ...draft.groups[idx], ...req.body, id };
        return draft.groups[idx];
      });
      res.json(updated);
    } catch (err) {
      sendCommitError(res, err);
    }
  });

  app.delete('/api/groups/:id', async (req, res) => {
    const id = req.params.id;
    try {
      await commitConfig((draft) => {
        draft.groups = draft.groups.filter((g) => g.id !== id);
      });
      res.json({ ok: true });
    } catch (err) {
      sendCommitError(res, err);
    }
  });

  app.post('/api/groups/:id/start', (req, res) => {
    const config = getConfig();
    const group = config.groups.find((g) => g.id === req.params.id);
    if (!group) {
      res.status(404).json({ error: '未找到编排组' });
      return;
    }
    if (req.body !== undefined && (req.body === null || typeof req.body !== 'object' || Array.isArray(req.body))) {
      res.status(400).json({ error: '请求体必须是 JSON 对象' });
      return;
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const presetName =
      typeof body.presetName === 'string' && body.presetName.trim()
        ? body.presetName.trim()
        : undefined;
    let targetServiceId: string | undefined;
    if (Object.prototype.hasOwnProperty.call(body, 'targetServiceId') && body.targetServiceId !== undefined) {
      if (typeof body.targetServiceId !== 'string' || !body.targetServiceId.trim()) {
        res.status(400).json({ error: 'targetServiceId 必须是非空字符串' });
        return;
      }
      targetServiceId = body.targetServiceId.trim();
      if (!group.items.some((it) => it.serviceId === targetServiceId)) {
        res.status(400).json({ error: '目标服务不属于当前编排组' });
        return;
      }
    }
    void pm.startGroup(group, config, {
      presetNameOverride: presetName,
      targetServiceId,
    });
    res.json({ ok: true });
  });

  app.post('/api/groups/:id/stop', async (req, res) => {
    const group = getConfig().groups.find((g) => g.id === req.params.id);
    if (!group) {
      res.status(404).json({ error: '未找到编排组' });
      return;
    }
    try {
      await pm.stopGroup(group);
      res.json({ ok: true });
    } catch (err: unknown) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/groups/:id/restart', async (req, res) => {
    const config = getConfig();
    const group = config.groups.find((g) => g.id === req.params.id);
    if (!group) {
      res.status(404).json({ error: '未找到编排组' });
      return;
    }
    const presetName = req.body?.presetName as string | undefined;
    try {
      await pm.stopGroup(group);
    } catch (err: unknown) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      return;
    }
    void pm.startGroup(group, getConfig(), presetName);
    res.json({ ok: true });
  });

  app.post('/api/groups/:id/scenarios/preflight', async (req, res) => {
    const config = getConfig();
    const group = config.groups.find((g) => g.id === req.params.id);
    if (!group) {
      res.status(404).json({ error: '未找到编排组' });
      return;
    }
    const streaming = req.body?.stream === true;
    const controller = new AbortController();
    const send = (event: ScenarioAnalysisEvent) => {
      if (!res.destroyed) res.write(JSON.stringify(event) + '\n');
    };
    if (streaming) {
      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.on('close', () => { if (!res.writableEnded) controller.abort(); });
    }
    try {
      const result = await preflightGroupScenario(pm, group, config, {
        goal: String(req.body?.goal || ''),
        testData: typeof req.body?.testData === 'string' ? req.body.testData : undefined,
        signal: controller.signal,
        onProgress: streaming ? send : undefined,
        name: typeof req.body?.name === 'string' ? req.body.name : undefined,
        presetName: typeof req.body?.presetName === 'string' ? req.body.presetName : undefined,
        provider: req.body?.provider as AiCliProviderId | undefined,
      });
      if (streaming) send({ type: 'result', ...result });
      else res.json(result);
    } catch (err: unknown) {
      const error = err instanceof Error ? err.message : String(err);
      if (streaming) send({ type: 'error', error });
      else res.status(400).json({ error });
    } finally {
      if (streaming) res.end();
    }
  });

  app.get('/api/groups/:id/scenarios/runs', (req, res) => {
    const group = getConfig().groups.find((g) => g.id === req.params.id);
    if (!group) {
      res.status(404).json({ error: '未找到编排组' });
      return;
    }
    res.json({ runs: groupScenarioRunner.getRuns(group.id) });
  });

  app.post('/api/groups/:id/scenarios/:scenarioId/run', (req, res) => {
    const config = getConfig();
    const group = config.groups.find((g) => g.id === req.params.id);
    if (!group) {
      res.status(404).json({ error: '未找到编排组' });
      return;
    }
    const scenario = (group.scenarios || []).find((s) => s.id === req.params.scenarioId);
    if (!scenario) {
      res.status(404).json({ error: '未找到该分组测试场景，请先保存场景配置' });
      return;
    }
    const rawMode = String(req.body?.mode || 'playwright_ai');
    const runMode =
      rawMode === 'playwright_ai' ||
      rawMode === 'playwright_replay' ||
      rawMode === 'frozen_replay' ||
      rawMode === 'ai'
        ? rawMode
        : 'playwright_ai';
    const specOverride =
      typeof req.body?.playwrightSpecOverride === 'string'
        ? req.body.playwrightSpecOverride
        : undefined;
    if (runMode === 'playwright_replay') {
      const hasPwSpec = Boolean(
        (specOverride && specOverride.trim()) ||
          (scenario.playwrightSpec && scenario.playwrightSpec.trim())
      );
      if (!hasPwSpec) {
        res.status(400).json({
          error: '当前场景尚未保存 Playwright 确定性脚本，无法执行 0-Token 脚本回归',
        });
        return;
      }
    }
    if (
      runMode === 'frozen_replay' &&
      !(scenario.frozenActions && scenario.frozenActions.length > 0)
    ) {
      res.status(400).json({
        error: '当前场景尚未保存 CDP 固化浏览器动作，无法执行固化回放',
      });
      return;
    }
    const run = groupScenarioRunner.startRun(group, config, scenario, {
      mode: runMode,
      presetName: typeof req.body?.presetName === 'string' ? req.body.presetName : undefined,
      headed: req.body?.headed === true,
      inputValues:
        req.body?.inputValues && typeof req.body.inputValues === 'object'
          ? (req.body.inputValues as Record<string, string>)
          : undefined,
      requiredServiceIds: Array.isArray(req.body?.requiredServiceIds)
        ? (req.body.requiredServiceIds as string[])
        : undefined,
      envOverrides: Array.isArray(req.body?.envOverrides)
        ? (req.body.envOverrides as Array<{ serviceId: string; key: string; value: string }>)
        : undefined,
      stopStartedServicesAfterRun: req.body?.stopStartedServicesAfterRun === true,
      provider: req.body?.provider as AiCliProviderId | undefined,
      playwrightSpecOverride: specOverride,
    });
    res.json({ run });
  });

  app.post('/api/groups/:id/scenarios/runs/:runId/cancel', (req, res) => {
    res.json({ ok: groupScenarioRunner.cancelRun(req.params.runId) });
  });

  app.get('/api/groups/:id/scenarios/auth-states', (req, res) => {
    const group = getConfig().groups.find((g) => g.id === req.params.id);
    if (!group) {
      res.status(404).json({ error: '未找到编排组' });
      return;
    }
    res.json({
      roles: listGroupAuthRoles(group.id),
      activeCapture: authVault.getActiveCapture(group.id),
    });
  });

  app.delete('/api/groups/:id/scenarios/auth-states/:role', (req, res) => {
    const group = getConfig().groups.find((g) => g.id === req.params.id);
    if (!group) {
      res.status(404).json({ error: '未找到编排组' });
      return;
    }
    const ok = deleteGroupAuthRole(group.id, req.params.role);
    res.json({ ok });
  });

  app.post('/api/groups/:id/scenarios/auth-states/capture/start', async (req, res) => {
    const config = getConfig();
    const group = config.groups.find((g) => g.id === req.params.id);
    if (!group) {
      res.status(404).json({ error: '未找到编排组' });
      return;
    }
    try {
      const session = await authVault.startCapture({
        group,
        config,
        pm,
        role: String(req.body?.role || ''),
        serviceId: typeof req.body?.serviceId === 'string' ? req.body.serviceId : undefined,
        startUrl: typeof req.body?.startUrl === 'string' ? req.body.startUrl : undefined,
        presetName: typeof req.body?.presetName === 'string' ? req.body.presetName : undefined,
      });
      res.json({ session });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/groups/:id/scenarios/auth-states/capture/finish', async (req, res) => {
    const group = getConfig().groups.find((g) => g.id === req.params.id);
    if (!group) {
      res.status(404).json({ error: '未找到编排组' });
      return;
    }
    const action = req.body?.action === 'cancel' ? 'cancel' : 'save';
    try {
      const result = await authVault.finishCapture(
        group.id,
        String(req.body?.sessionId || ''),
        action
      );
      res.json(result);
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });
}
