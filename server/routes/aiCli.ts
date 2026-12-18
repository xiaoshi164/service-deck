import type { AiCliConfig, AiCliProviderId } from '../../shared/types.js';
import { aiExploreBrowserPage } from '../aiBrowserExplorer.js';
import {
  buildProjectScenarioAnalysisPrompt,
  buildServiceErrorDiagnosisPrompt,
  buildTestDataGenerationPrompt,
  detectInstalledAiClis,
  getEffectiveAiCliConfig,
  installAiCliProvider,
  invokeAiCli,
  parseProjectAnalysisOutput,
} from '../aiCli.js';
import { resolveServiceExecution } from '../envResolver.js';
import { discoverAllRuntimes } from '../runtimeManager.js';
import { suggestScenarioCommands } from '../scenarioRunner.js';
import { PROJECT_ROOT } from '../storage.js';
import type { ServerRouteContext } from './context.js';

export function registerAiCliRoutes(ctx: ServerRouteContext): void {
  const { app, getConfig, commitConfig, sendCommitError, pm } = ctx;

  app.get('/api/ai-cli/status', async (_req, res) => {
    const detected = await detectInstalledAiClis();
    res.json({
      config: getEffectiveAiCliConfig(getConfig()),
      detected,
    });
  });

  app.put('/api/ai-cli/config', async (req, res) => {
    const body = (req.body || {}) as Partial<AiCliConfig>;
    const validProviders: AiCliProviderId[] = ['claude', 'codex', 'gemini', 'opencode', 'qoder', 'custom'];
    const provider: AiCliProviderId = validProviders.includes(body.provider as AiCliProviderId)
      ? (body.provider as AiCliProviderId)
      : 'claude';
    const nextCfg: AiCliConfig = {
      provider,
      command: typeof body.command === 'string' && body.command.trim() ? body.command.trim() : undefined,
      extraArgs:
        typeof body.extraArgs === 'string' && body.extraArgs.trim() ? body.extraArgs.trim() : undefined,
      customArgsTemplate:
        typeof body.customArgsTemplate === 'string' && body.customArgsTemplate.trim()
          ? body.customArgsTemplate.trim()
          : undefined,
      timeoutSec:
        typeof body.timeoutSec === 'number' && Number.isFinite(body.timeoutSec) && body.timeoutSec >= 10
          ? Math.min(900, Math.round(body.timeoutSec))
          : 180,
    };
    try {
      await commitConfig((draft) => {
        draft.aiCli = nextCfg;
      });
      res.json({ config: nextCfg });
    } catch (err) {
      sendCommitError(res, err);
    }
  });

  app.post('/api/ai-cli/test', async (req, res) => {
    const body = (req.body || {}) as Partial<AiCliConfig>;
    const base = getEffectiveAiCliConfig(getConfig());
    const testCfg: AiCliConfig = {
      provider: body.provider || base.provider,
      command: body.command !== undefined ? body.command || undefined : base.command,
      extraArgs: body.extraArgs !== undefined ? body.extraArgs || undefined : base.extraArgs,
      customArgsTemplate:
        body.customArgsTemplate !== undefined
          ? body.customArgsTemplate || undefined
          : base.customArgsTemplate,
      timeoutSec: 45,
    };
    const result = await invokeAiCli({
      aiCfg: testCfg,
      prompt: 'Reply with OK only.',
      cwd: PROJECT_ROOT,
      timeoutMs: 45_000,
    });
    res.json(result);
  });

  app.post('/api/ai-cli/install', async (req, res) => {
    const validProviders: AiCliProviderId[] = ['claude', 'codex', 'gemini', 'opencode', 'qoder'];
    const provider = String(req.body?.provider || '').trim() as AiCliProviderId;
    if (!validProviders.includes(provider)) {
      res.status(400).json({ error: '不支持一键安装该 AI CLI' });
      return;
    }
    const result = await installAiCliProvider(provider, getConfig());
    res.status(result.ok ? 200 : 500).json(result);
  });

  app.post('/api/services/:id/diagnose-ai', async (req, res) => {
    const config = getConfig();
    const svc = config.services.find((s) => s.id === req.params.id);
    if (!svc) {
      res.status(404).json({ error: '未找到服务' });
      return;
    }
    const providerOverride = req.body?.provider as AiCliProviderId | undefined;
    const diagnosisText =
      typeof req.body?.diagnosisText === 'string' ? req.body.diagnosisText : undefined;
    const aiCfg = getEffectiveAiCliConfig(config, providerOverride);
    const logs = pm.getLogs(svc.id, 60);
    const liveRt = pm.getRuntime(svc.id);
    const prompt = buildServiceErrorDiagnosisPrompt(svc, logs, diagnosisText, liveRt);

    const allRuntimes = await discoverAllRuntimes(config);
    const { spawnEnv } = resolveServiceExecution(svc, config, undefined, undefined, allRuntimes);
    const result = await invokeAiCli({
      aiCfg,
      prompt,
      cwd: svc.cwd,
      env: spawnEnv,
      timeoutMs: 90_000,
    });
    res.status(result.ok ? 200 : 500).json(result);
  });

  app.post('/api/services/:id/scenarios/ai-analyze', async (req, res) => {
    const config = getConfig();
    const svc = config.services.find((s) => s.id === req.params.id);
    if (!svc) {
      res.status(404).json({ error: '未找到服务' });
      return;
    }
    const focus = typeof req.body?.focus === 'string' ? req.body.focus : undefined;
    const providerOverride = req.body?.provider as AiCliProviderId | undefined;
    const aiCfg = getEffectiveAiCliConfig(config, providerOverride);
    const suggestions = suggestScenarioCommands(svc);
    const prompt = buildProjectScenarioAnalysisPrompt(svc, suggestions, focus);

    const allRuntimes = await discoverAllRuntimes(config);
    const { preview, spawnEnv } = resolveServiceExecution(svc, config, undefined, undefined, allRuntimes);
    const liveRt = pm.getRuntime(svc.id);
    const activePort = liveRt.actualPort ?? liveRt.detectedPort ?? preview.port ?? svc.port;
    const entryUrl = liveRt.entryUrl || preview.entryUrl || (activePort ? `http://127.0.0.1:${activePort}/` : undefined);
    const env: NodeJS.ProcessEnv = {
      ...spawnEnv,
      SERVICEDECK_SERVICE_NAME: svc.name,
      SERVICEDECK_PRESET_NAME: preview.presetName || '',
      ...(activePort
        ? {
            SERVICEDECK_SERVICE_PORT: String(activePort),
            SERVICEDECK_SERVICE_URL: (entryUrl || `http://127.0.0.1:${activePort}`).replace(/\/+$/, ''),
            ...(entryUrl ? { SERVICEDECK_SERVICE_ENTRY_URL: entryUrl } : {}),
          }
        : {}),
    };

    const result = await invokeAiCli({
      aiCfg,
      prompt,
      cwd: svc.cwd,
      env,
    });
    if (!result.ok) {
      res.status(500).json({
        error: result.error || 'AI CLI 分析失败',
        rawOutput: result.output,
        cliUsed: result.cliUsed,
        command: result.command,
        durationMs: result.durationMs,
      });
      return;
    }

    const parsed = parseProjectAnalysisOutput(result.output);
    res.json({
      summary: parsed.summary,
      scenarios: parsed.scenarios,
      rawOutput: result.output,
      cliUsed: result.cliUsed,
      command: result.command,
      durationMs: result.durationMs,
    });
  });

  app.post('/api/services/:id/scenarios/ai-testdata', async (req, res) => {
    const config = getConfig();
    const svc = config.services.find((s) => s.id === req.params.id);
    if (!svc) {
      res.status(404).json({ error: '未找到服务' });
      return;
    }
    const userPrompt = String(req.body?.prompt || '').trim();
    if (!userPrompt) {
      res.status(400).json({ error: '请输入要创建的测试数据说明' });
      return;
    }
    const providerOverride = req.body?.provider as AiCliProviderId | undefined;
    const aiCfg = getEffectiveAiCliConfig(config, providerOverride);

    const allRuntimes = await discoverAllRuntimes(config);
    const { preview, spawnEnv } = resolveServiceExecution(svc, config, undefined, undefined, allRuntimes);
    const liveRt = pm.getRuntime(svc.id);
    const activePort = liveRt.actualPort ?? liveRt.detectedPort ?? preview.port ?? svc.port;
    const entryUrl = liveRt.entryUrl || preview.entryUrl || (activePort ? `http://127.0.0.1:${activePort}/` : undefined);
    const env: NodeJS.ProcessEnv = {
      ...spawnEnv,
      SERVICEDECK_SERVICE_NAME: svc.name,
      SERVICEDECK_PRESET_NAME: preview.presetName || '',
      ...(activePort
        ? {
            SERVICEDECK_SERVICE_PORT: String(activePort),
            SERVICEDECK_SERVICE_URL: (entryUrl || `http://127.0.0.1:${activePort}`).replace(/\/+$/, ''),
            ...(entryUrl ? { SERVICEDECK_SERVICE_ENTRY_URL: entryUrl } : {}),
          }
        : {}),
    };

    const prompt = buildTestDataGenerationPrompt(svc, userPrompt, activePort, preview.presetName, entryUrl);
    const result = await invokeAiCli({
      aiCfg,
      prompt,
      cwd: svc.cwd,
      env,
    });
    res.json(result);
  });

  app.post('/api/services/:id/scenarios/ai-explore', async (req, res) => {
    const config = getConfig();
    const svc = config.services.find((s) => s.id === req.params.id);
    if (!svc) {
      res.status(404).json({ error: '未找到服务' });
      return;
    }
    const goal = String(req.body?.goal || '').trim();
    if (!goal) {
      res.status(400).json({ error: '请输入自然语言页面测试目标' });
      return;
    }
    const result = await aiExploreBrowserPage(pm, svc, config, {
      goal,
      startUrl: typeof req.body?.startUrl === 'string' ? req.body.startUrl : undefined,
      provider: req.body?.provider as AiCliProviderId | undefined,
      headed: Boolean(req.body?.headed),
      maxRounds: typeof req.body?.maxRounds === 'number' ? req.body.maxRounds : undefined,
      autoStartService: req.body?.autoStartService !== false,
    });
    res.json(result);
  });
}
