import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AppConfig,
  ScenarioCommandSuggestion,
  ScenarioRunRecord,
  ScenarioStep,
  ScenarioStepResult,
  ServiceConfig,
  ServiceScenario,
} from '../shared/types.js';
import { resolveServiceExecution } from './envResolver.js';
import { getEffectiveAiCliConfig, invokeAiCli } from './aiCli.js';
import { runBrowserScenarioStep } from './browserRunner.js';
import { terminateProcessTreeVerified } from './portManager.js';
import { stripAnsi, type ProcessManager } from './processManager.js';
import { discoverAllRuntimes } from './runtimeManager.js';
import { StreamTextDecoder } from './textDecoder.js';

const MAX_RUNS_PER_SERVICE = 20;
const MAX_STEP_OUTPUT_CHARS = 32_000;

function trimOutputTail(text: string): string {
  if (text.length <= MAX_STEP_OUTPUT_CHARS) return text;
  return `...(已截断更早输出)\n${text.slice(text.length - MAX_STEP_OUTPUT_CHARS)}`;
}

export function suggestScenarioCommands(service: ServiceConfig): ScenarioCommandSuggestion[] {
  const suggestions: ScenarioCommandSuggestion[] = [];
  const dir = service.cwd;
  const exists = (rel: string) => {
    try {
      return Boolean(dir) && fs.existsSync(path.join(dir, rel));
    } catch {
      return false;
    }
  };

  if (service.type === 'spring' || exists('pom.xml') || exists('build.gradle') || exists('build.gradle.kts')) {
    if (exists('pom.xml')) {
      const mvn = exists('mvnw.cmd') ? '.\\mvnw.cmd' : 'mvn';
      suggestions.push({
        label: 'Maven 全部测试',
        command: `${mvn} test`,
        description: '使用当前服务绑定的 JDK 与环境变量运行 Maven 单元测试/集成测试',
      });
      suggestions.push({
        label: 'Maven 指定测试类',
        command: `${mvn} test -Dtest=YourTestClass`,
        description: '仅运行指定测试类或测试方法（可替换为 -Dtest=ClassName#method）',
      });
    }
    if (exists('build.gradle') || exists('build.gradle.kts')) {
      const gradle = exists('gradlew.bat') ? '.\\gradlew.bat' : 'gradle';
      suggestions.push({
        label: 'Gradle 全部测试',
        command: `${gradle} test --rerun-tasks`,
        description: '强制重跑 Gradle test 任务并继承当前服务 JDK/环境配置',
      });
      suggestions.push({
        label: 'Gradle 指定测试',
        command: `${gradle} test --tests "*Test*" --rerun-tasks`,
        description: '按类名或通配符运行指定场景测试',
      });
    }
  }

  if (exists('package.json')) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf-8'));
      const scripts: Record<string, string> = pkg.scripts || {};
      const pm = exists('pnpm-lock.yaml') ? 'pnpm' : exists('yarn.lock') ? 'yarn' : 'npm';
      const runPrefix = pm === 'npm' ? 'npm run' : pm;

      const testScripts = Object.keys(scripts).filter((k) =>
        /^(test|e2e|spec|check|smoke|verify)/i.test(k) || k.toLowerCase().includes('test')
      );
      for (const name of testScripts.slice(0, 6)) {
        suggestions.push({
          label: `${pm}: ${name}`,
          command: `${runPrefix} ${name}`,
          description: scripts[name] || `运行 package.json 中的 ${name} 脚本`,
        });
      }
      const allDeps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      if (allDeps['@playwright/test'] || allDeps['playwright']) {
        suggestions.push({
          label: 'Playwright 端到端测试',
          command: 'npx playwright test',
          description: '运行项目中的 Playwright 场景测试套件',
        });
      }
    } catch {
      // ignore invalid package.json
    }
  }

  if (exists('pytest.ini') || exists('pyproject.toml') || exists('tests')) {
    suggestions.push({
      label: 'Pytest 测试套件',
      command: 'pytest -v',
      description: '运行 Python pytest 场景/接口测试',
    });
  }

  if (service.port) {
    suggestions.push({
      label: 'PowerShell 接口冒烟检查',
      command: `powershell -NoProfile -Command "(Invoke-WebRequest -UseBasicParsing http://127.0.0.1:${service.port}/actuator/health).StatusCode"`,
      description: `向当前服务端口 :${service.port} 发起快速 HTTP 冒烟请求（可改路径）`,
    });
  }

  return suggestions;
}

interface ActiveRunControl {
  cancelled: boolean;
  activeChildPid?: number;
}

export class ScenarioRunner {
  private runsByService = new Map<string, ScenarioRunRecord[]>();
  private activeControls = new Map<string, ActiveRunControl>();
  private pm: ProcessManager;
  private onRunUpdate: (run: ScenarioRunRecord) => void;

  constructor(opts: { pm: ProcessManager; onRunUpdate: (run: ScenarioRunRecord) => void }) {
    this.pm = opts.pm;
    this.onRunUpdate = opts.onRunUpdate;
  }

  public getRuns(serviceId: string): ScenarioRunRecord[] {
    return (this.runsByService.get(serviceId) || []).map((r) => structuredClone(r));
  }

  public cancelRun(runId: string): boolean {
    const ctrl = this.activeControls.get(runId);
    if (!ctrl) return false;
    ctrl.cancelled = true;
    if (ctrl.activeChildPid) {
      const pid = ctrl.activeChildPid;
      void terminateProcessTreeVerified([pid], 3000);
    }
    return true;
  }

  public startRun(
    service: ServiceConfig,
    config: AppConfig,
    scenario: ServiceScenario,
    presetIdOverride?: string
  ): ScenarioRunRecord {
    const now = Date.now();
    const runId = `srun-${now}-${Math.random().toString(36).slice(2, 7)}`;
    const effectivePresetId = presetIdOverride || scenario.presetId || service.activePresetId;
    const presetObj = service.presets.find((p) => p.id === effectivePresetId);

    const steps: ScenarioStepResult[] = scenario.steps.map((s) => ({
      stepId: s.id,
      name: s.name,
      kind: s.kind,
      status: s.enabled === false ? 'skipped' : 'pending',
      command: s.kind === 'command' ? s.command : undefined,
    }));

    const run: ScenarioRunRecord = {
      runId,
      serviceId: service.id,
      scenarioId: scenario.id,
      scenarioName: scenario.name,
      presetName: presetObj?.name,
      status: 'running',
      startedAt: now,
      steps,
    };

    const list = this.runsByService.get(service.id) || [];
    list.unshift(run);
    if (list.length > MAX_RUNS_PER_SERVICE) {
      list.length = MAX_RUNS_PER_SERVICE;
    }
    this.runsByService.set(service.id, list);

    const ctrl: ActiveRunControl = { cancelled: false };
    this.activeControls.set(runId, ctrl);

    this.emit(run);

    void this.executeRun(run, ctrl, service, config, scenario, effectivePresetId).finally(() => {
      this.activeControls.delete(runId);
    });

    return structuredClone(run);
  }

  private emit(run: ScenarioRunRecord): void {
    this.onRunUpdate(structuredClone(run));
  }

  private latestLogId(serviceId: string): number {
    const logs = this.pm.getLogs(serviceId);
    return logs.length > 0 ? logs[logs.length - 1].id : 0;
  }

  private collectServiceErrorLines(serviceId: string, afterLogId: number): string[] {
    const logs = this.pm.getLogs(serviceId);
    const errs = logs
      .filter((e) => e.id > afterLogId && e.level === 'ERROR')
      .map((e) => e.plain.trim())
      .filter(Boolean);
    return errs.length > 30 ? errs.slice(-30) : errs;
  }

  private async executeRun(
    run: ScenarioRunRecord,
    ctrl: ActiveRunControl,
    service: ServiceConfig,
    config: AppConfig,
    scenario: ServiceScenario,
    effectivePresetId?: string
  ): Promise<void> {
    const runStartLogId = this.latestLogId(service.id);
    const autoStart = scenario.autoStartService !== false;
    const readyTimeoutMs = scenario.readyTimeoutMs ?? 45_000;

    const maybeStopAfterRun = async () => {
      if (scenario.stopAfterRun) {
        try {
          await this.pm.stopService(service.id);
        } catch {
          // ignore stop failure after scenario run
        }
      }
    };

    try {
      // 1. Ensure service is running (auto-start if enabled and not already running)
      if (autoStart) {
        const curRt = this.pm.getRuntime(service.id);
        if (curRt.status !== 'running') {
          if (curRt.status !== 'starting') {
            run.autoStarted = true;
            this.emit(run);
            await this.pm.startService(service, config, { presetId: effectivePresetId });
          }
          await this.pm.waitForServiceReady(service.id, readyTimeoutMs);
          if (ctrl.cancelled) {
            await maybeStopAfterRun();
            this.finishRun(run, 'cancelled', runStartLogId, '已手动终止测试');
            return;
          }
          const afterRt = this.pm.getRuntime(service.id);
          if (afterRt.status !== 'running') {
            this.markRemainingSkipped(run, 'skipped');
            await maybeStopAfterRun();
            this.finishRun(
              run,
              'failed',
              runStartLogId,
              afterRt.lastError ||
                `自动启动服务失败（当前状态: ${afterRt.status}${afterRt.exitCode !== undefined && afterRt.exitCode !== null ? `, exitCode=${afterRt.exitCode}` : ''}）`
            );
            return;
          }
        }
      }

      // Resolve runtime environment once for command steps
      const allRuntimes = await discoverAllRuntimes(config);
      const { preview, spawnEnv } = resolveServiceExecution(
        service,
        config,
        effectivePresetId,
        undefined,
        allRuntimes
      );
      const liveRt = this.pm.getRuntime(service.id);
      const activePort = liveRt.actualPort ?? liveRt.detectedPort ?? preview.port ?? service.port;
      const effectiveEntryUrl =
        liveRt.entryUrl ||
        preview.entryUrl ||
        (activePort ? `http://127.0.0.1:${activePort}/` : undefined);
      const stepEnv: NodeJS.ProcessEnv = {
        ...spawnEnv,
        SERVICEDECK_SERVICE_NAME: service.name,
        SERVICEDECK_PRESET_NAME: preview.presetName || '',
      };
      if (activePort) {
        stepEnv.SERVICEDECK_SERVICE_PORT = String(activePort);
        stepEnv.SERVICEDECK_SERVICE_URL = (effectiveEntryUrl || `http://127.0.0.1:${activePort}`).replace(/\/+$/, '');
        if (effectiveEntryUrl) {
          stepEnv.SERVICEDECK_SERVICE_ENTRY_URL = effectiveEntryUrl;
        }
      }

      // 2. Execute enabled steps sequentially
      for (let i = 0; i < scenario.steps.length; i++) {
        const step = scenario.steps[i];
        const stepRes = run.steps[i];
        if (!stepRes || step.enabled === false) continue;

        if (ctrl.cancelled) {
          this.markRemainingSkipped(run, 'cancelled');
          await maybeStopAfterRun();
          this.finishRun(run, 'cancelled', runStartLogId, '已手动终止测试');
          return;
        }

        stepRes.status = 'running';
        stepRes.startedAt = Date.now();
        this.emit(run);

        let ok = false;
        if (step.kind === 'command') {
          ok = await this.runCommandStep(run, step, stepRes, ctrl, service.cwd, stepEnv);
        } else if (step.kind === 'ai_cli') {
          ok = await this.runAiCliStep(run, step, stepRes, ctrl, service.cwd, stepEnv, config);
        } else if (step.kind === 'browser') {
          ok = await this.runBrowserStep(run, step, stepRes, ctrl, effectiveEntryUrl || stepEnv.SERVICEDECK_SERVICE_URL);
        } else if (step.kind === 'log_assert') {
          ok = await this.runLogAssertStep(step, stepRes, ctrl, service.id, runStartLogId);
        } else if (step.kind === 'delay') {
          ok = await this.runDelayStep(step, stepRes, ctrl);
        }

        stepRes.finishedAt = Date.now();
        stepRes.durationMs = Math.max(0, stepRes.finishedAt - (stepRes.startedAt || stepRes.finishedAt));
        this.emit(run);

        if (ctrl.cancelled) {
          stepRes.status = 'cancelled';
          stepRes.error = stepRes.error || '已手动终止';
          this.markRemainingSkipped(run, 'cancelled');
          await maybeStopAfterRun();
          this.finishRun(run, 'cancelled', runStartLogId, '已手动终止测试');
          return;
        }

        if (!ok) {
          this.markRemainingSkipped(run, 'skipped');
          await maybeStopAfterRun();
          this.finishRun(run, 'failed', runStartLogId, stepRes.error || `步骤「${step.name}」执行失败`);
          return;
        }
      }

      await maybeStopAfterRun();
      this.finishRun(run, 'passed', runStartLogId);
    } catch (err: unknown) {
      this.markRemainingSkipped(run, 'skipped');
      await maybeStopAfterRun();
      this.finishRun(
        run,
        ctrl.cancelled ? 'cancelled' : 'failed',
        runStartLogId,
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  private markRemainingSkipped(run: ScenarioRunRecord, status: 'skipped' | 'cancelled'): void {
    for (const st of run.steps) {
      if (st.status === 'pending') {
        st.status = status;
      }
    }
  }

  private finishRun(
    run: ScenarioRunRecord,
    status: 'passed' | 'failed' | 'cancelled',
    runStartLogId: number,
    error?: string
  ): void {
    run.status = status;
    run.finishedAt = Date.now();
    run.durationMs = Math.max(0, run.finishedAt - run.startedAt);
    run.error = error;
    run.serviceErrorLines = this.collectServiceErrorLines(run.serviceId, runStartLogId);
    this.emit(run);
  }

  private runDelayStep(
    step: ScenarioStep,
    stepRes: ScenarioStepResult,
    ctrl: ActiveRunControl
  ): Promise<boolean> {
    const ms = Math.max(0, step.delayMs ?? 1000);
    return new Promise((resolve) => {
      const deadline = Date.now() + ms;
      const tick = () => {
        if (ctrl.cancelled) {
          stepRes.status = 'cancelled';
          resolve(false);
          return;
        }
        const left = deadline - Date.now();
        if (left <= 0) {
          stepRes.status = 'passed';
          resolve(true);
          return;
        }
        setTimeout(tick, Math.min(150, left));
      };
      tick();
    });
  }

  private async runLogAssertStep(
    step: ScenarioStep,
    stepRes: ScenarioStepResult,
    ctrl: ActiveRunControl,
    serviceId: string,
    runStartLogId: number
  ): Promise<boolean> {
    const rawPattern = (step.pattern || '').trim();
    if (!rawPattern) {
      stepRes.status = 'failed';
      stepRes.error = '日志断言关键字不能为空';
      return false;
    }

    let regex: RegExp | null = null;
    if (step.useRegex) {
      try {
        regex = new RegExp(rawPattern, 'i');
      } catch (err: unknown) {
        stepRes.status = 'failed';
        stepRes.error = `正则表达式无效: ${err instanceof Error ? err.message : String(err)}`;
        return false;
      }
    }

    const timeoutMs = Math.max(500, step.timeoutMs ?? 30_000);
    const baselineId = step.sinceStepStart === false ? 0 : runStartLogId;
    const deadline = Date.now() + timeoutMs;
    const lowerPattern = rawPattern.toLowerCase();

    while (Date.now() <= deadline) {
      if (ctrl.cancelled) {
        stepRes.status = 'cancelled';
        return false;
      }

      const logs = this.pm.getLogs(serviceId);
      for (let i = logs.length - 1; i >= 0; i--) {
        const entry = logs[i];
        if (entry.id <= baselineId) break;
        if (entry.stream === 'system') continue;
        const matched = regex
          ? regex.test(entry.plain)
          : entry.plain.toLowerCase().includes(lowerPattern);
        if (matched) {
          stepRes.status = 'passed';
          stepRes.matchedLogLine = entry.plain;
          stepRes.matchedLogEntryId = entry.id;
          return true;
        }
      }

      const rt = this.pm.getRuntime(serviceId);
      if (rt.status === 'error' || rt.status === 'stopped') {
        stepRes.status = 'failed';
        stepRes.error = `服务已退出 (${rt.status})，未在日志中匹配到「${rawPattern}」`;
        return false;
      }

      await new Promise((r) => setTimeout(r, 200));
    }

    stepRes.status = 'failed';
    stepRes.error = `等待超时 (${Math.round(timeoutMs / 1000)}s)，未在服务日志中匹配到「${rawPattern}」`;
    return false;
  }

  private runCommandStep(
    run: ScenarioRunRecord,
    step: ScenarioStep,
    stepRes: ScenarioStepResult,
    ctrl: ActiveRunControl,
    defaultCwd: string,
    env: NodeJS.ProcessEnv
  ): Promise<boolean> {
    const cmdText = (step.command || '').trim();
    if (!cmdText) {
      stepRes.status = 'failed';
      stepRes.error = '测试命令不能为空';
      return Promise.resolve(false);
    }

    const workDir = (step.cwd || '').trim() || defaultCwd;
    if (!fs.existsSync(workDir)) {
      stepRes.status = 'failed';
      stepRes.error = `工作目录不存在: ${workDir}`;
      return Promise.resolve(false);
    }

    const timeoutMs = Math.max(1000, step.timeoutMs ?? 120_000);
    stepRes.command = cmdText;
    stepRes.output = '';

    return new Promise((resolve) => {
      let settled = false;
      let timedOut = false;
      let outputBuf = '';
      let lastBroadcast = 0;

      const child = spawn(cmdText, {
        cwd: workDir,
        env,
        shell: true,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      if (child.pid) {
        ctrl.activeChildPid = child.pid;
      }

      const flushOutput = (force = false) => {
        const now = Date.now();
        if (!force && now - lastBroadcast < 200) return;
        lastBroadcast = now;
        stepRes.output = trimOutputTail(outputBuf);
        this.emit(run);
      };

      const stdoutDecoder = new StreamTextDecoder();
      const stderrDecoder = new StreamTextDecoder();
      const appendDecoded = (decoded: string) => {
        if (!decoded) return;
        const text = stripAnsi(decoded).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        outputBuf += text;
        if (outputBuf.length > MAX_STEP_OUTPUT_CHARS * 2) {
          outputBuf = outputBuf.slice(outputBuf.length - MAX_STEP_OUTPUT_CHARS);
        }
        flushOutput(false);
      };

      child.stdout?.on('data', (chunk: Buffer) => appendDecoded(stdoutDecoder.push(chunk)));
      child.stderr?.on('data', (chunk: Buffer) => appendDecoded(stderrDecoder.push(chunk)));

      const timer = setTimeout(() => {
        timedOut = true;
        if (child.pid) {
          void terminateProcessTreeVerified([child.pid], 3000);
        } else {
          child.kill('SIGKILL');
        }
      }, timeoutMs);

      const finish = (code: number | null, spawnErr?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        appendDecoded(stdoutDecoder.finish());
        appendDecoded(stderrDecoder.finish());
        if (ctrl.activeChildPid === child.pid) {
          ctrl.activeChildPid = undefined;
        }
        stepRes.output = trimOutputTail(outputBuf);
        stepRes.exitCode = code;

        if (ctrl.cancelled) {
          stepRes.status = 'cancelled';
          stepRes.error = '已手动终止测试命令';
          resolve(false);
          return;
        }
        if (spawnErr) {
          stepRes.status = 'failed';
          stepRes.error = `启动测试命令失败: ${spawnErr}`;
          resolve(false);
          return;
        }
        if (timedOut) {
          stepRes.status = 'failed';
          stepRes.error = `测试命令执行超时 (${Math.round(timeoutMs / 1000)}s)`;
          resolve(false);
          return;
        }
        if (code !== 0) {
          stepRes.status = 'failed';
          stepRes.error = `测试命令返回非零退出码 (${code ?? 'null'})`;
          resolve(false);
          return;
        }

        const expected = (step.expectOutputContains || '').trim();
        if (expected && !outputBuf.toLowerCase().includes(expected.toLowerCase())) {
          stepRes.status = 'failed';
          stepRes.error = `命令退出码为 0，但输出未包含期望关键字「${expected}」`;
          resolve(false);
          return;
        }

        stepRes.status = 'passed';
        resolve(true);
      };

      child.on('error', (err) => finish(null, err.message));
      child.on('close', (code) => finish(code));
    });
  }

  private async runAiCliStep(
    run: ScenarioRunRecord,
    step: ScenarioStep,
    stepRes: ScenarioStepResult,
    ctrl: ActiveRunControl,
    defaultCwd: string,
    env: NodeJS.ProcessEnv,
    config: AppConfig
  ): Promise<boolean> {
    const prompt = (step.aiPrompt || '').trim();
    if (!prompt) {
      stepRes.status = 'failed';
      stepRes.error = 'AI CLI 提示词不能为空';
      return false;
    }

    const aiCfg = getEffectiveAiCliConfig(config, step.aiProvider);
    const workDir = (step.cwd || '').trim() || defaultCwd;
    const res = await invokeAiCli({
      aiCfg,
      prompt,
      cwd: workDir,
      env,
      timeoutMs: step.timeoutMs,
      onPid: (pid) => {
        ctrl.activeChildPid = pid;
      },
      onChunk: (acc) => {
        stepRes.output = trimOutputTail(acc);
        this.emit(run);
      },
      isCancelled: () => ctrl.cancelled,
    });

    stepRes.command = res.command;
    stepRes.output = trimOutputTail(res.output);
    stepRes.exitCode = res.exitCode;

    if (res.cancelled) {
      stepRes.status = 'cancelled';
      stepRes.error = res.error;
      return false;
    }
    if (!res.ok) {
      stepRes.status = 'failed';
      stepRes.error = res.error || 'AI CLI 步骤执行失败';
      return false;
    }

    const expected = (step.expectOutputContains || '').trim();
    if (expected && !res.output.toLowerCase().includes(expected.toLowerCase())) {
      stepRes.status = 'failed';
      stepRes.error = `AI CLI 执行成功，但输出未包含期望关键字「${expected}」`;
      return false;
    }

    stepRes.status = 'passed';
    return true;
  }

  private async runBrowserStep(
    run: ScenarioRunRecord,
    step: ScenarioStep,
    stepRes: ScenarioStepResult,
    ctrl: ActiveRunControl,
    baseUrl?: string
  ): Promise<boolean> {
    const res = await runBrowserScenarioStep({
      runId: run.runId,
      step,
      baseUrl,
      onPid: (pid) => {
        ctrl.activeChildPid = pid;
      },
      isCancelled: () => ctrl.cancelled,
      onLogUpdate: (accumulated, shots) => {
        stepRes.output = trimOutputTail(accumulated);
        stepRes.screenshots = shots;
        this.emit(run);
      },
    });
    ctrl.activeChildPid = undefined;

    stepRes.output = trimOutputTail(res.output);
    stepRes.screenshots = res.screenshots.length > 0 ? res.screenshots : undefined;
    stepRes.browserConsoleErrors =
      res.browserConsoleErrors.length > 0 ? res.browserConsoleErrors : undefined;
    stepRes.browserNetworkErrors =
      res.browserNetworkErrors.length > 0 ? res.browserNetworkErrors : undefined;

    if (res.cancelled || ctrl.cancelled) {
      stepRes.status = 'cancelled';
      stepRes.error = res.error || '已手动终止浏览器测试';
      return false;
    }
    if (!res.ok) {
      stepRes.status = 'failed';
      stepRes.error = res.error || '浏览器页面测试失败';
      return false;
    }
    stepRes.status = 'passed';
    return true;
  }
}
