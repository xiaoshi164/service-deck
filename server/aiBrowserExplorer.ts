import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AiBrowserExploreResult,
  AiCliProviderId,
  AppConfig,
  BrowserAction,
  BrowserActionKind,
  BrowserNetworkAnomaly,
  BrowserScreenshotArtifact,
  PageHtmlDigest,
  ServiceConfig,
} from '../shared/types.js';
import { getEffectiveAiCliConfig, invokeAiCli } from './aiCli.js';
import {
  buildCrossEndDiagnosisBundle,
  buildServiceRuntimeTruth,
  formatCrossEndDiagnosisForPrompt,
} from './crossEndDiagnosis.js';
import {
  buildEntryUrl,
  resolveEffectiveServiceBasePath,
} from './frontendProjectAnalyzer.js';
import {
  CdpClient,
  DOM_FINDER_SNIPPET,
  DOM_SNAPSHOT_SCRIPT,
  SCENARIO_ARTIFACTS_DIR,
  connectWs,
  findLocalBrowserExecutable,
  getFreePort,
  pruneOldArtifactDirs,
  resolveTargetUrl,
  waitForCdpWsUrl,
} from './browserRunner.js';
import { resolveServiceExecution } from './envResolver.js';
import { terminateProcessTreeVerified } from './portManager.js';
import type { ProcessManager } from './processManager.js';
import { discoverAllRuntimes } from './runtimeManager.js';

interface DomElementSummary {
  tag: string;
  type?: string;
  text?: string;
  placeholder?: string;
  value?: string;
  href?: string;
  selector: string;
}

interface PageDomSnapshot {
  url: string;
  title: string;
  bodyText: string;
  elements: DomElementSummary[];
}

interface AiRoundPlan {
  done: boolean;
  passed: boolean;
  thought: string;
  summary: string;
  actions: BrowserAction[];
}

const VALID_ACTION_KINDS: BrowserActionKind[] = [
  'goto',
  'wait_selector',
  'fill',
  'click',
  'press',
  'wait',
  'assert_text',
  'assert_url',
  'screenshot',
];

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function buildExplorePrompt(params: {
  service: ServiceConfig;
  goal: string;
  round: number;
  maxRounds: number;
  snapshot: PageDomSnapshot;
  recordedActions: BrowserAction[];
  consoleErrors: string[];
  networkErrors: string[];
  diagnosisContext?: string;
  lastError?: string;
}): string {
  const {
    service,
    goal,
    round,
    maxRounds,
    snapshot,
    recordedActions,
    consoleErrors,
    networkErrors,
    diagnosisContext,
    lastError,
  } = params;

  const elemLines = snapshot.elements.map((el, i) => {
    const attrs: string[] = [];
    if (el.type) attrs.push(`type=${el.type}`);
    if (el.placeholder) attrs.push(`placeholder="${el.placeholder}"`);
    if (el.text) attrs.push(`text="${el.text}"`);
    if (el.value) attrs.push(`value="${el.value}"`);
    if (el.href) attrs.push(`href="${el.href}"`);
    return `[${i + 1}] <${el.tag}${attrs.length ? ' ' + attrs.join(' ') : ''}> selector: ${JSON.stringify(el.selector)}`;
  });

  const histLines = recordedActions.map((a, i) => {
    const detail =
      a.kind === 'goto'
        ? a.url || '/'
        : a.kind === 'fill'
          ? `${a.selector} = ${JSON.stringify(a.value ?? '')}`
          : a.kind === 'click' || a.kind === 'wait_selector'
            ? a.selector || ''
            : a.kind === 'assert_text'
              ? `${a.value || ''}`
              : a.kind === 'assert_url'
                ? a.url || a.value || ''
                : a.kind === 'screenshot'
                  ? a.label || '截图'
                  : a.kind === 'press'
                    ? a.value || 'Enter'
                    : `${a.delayMs ?? 800}ms`;
    return `${i + 1}. ${a.kind}: ${detail}`;
  });

  return [
    `你正在作为 ServiceDeck 的「AI 浏览器页面探索测试专家」，通过控制真实浏览器完成用户的页面测试目标，并沉淀可确定性回放的操作步骤。`,
    ``,
    `## 目标项目与任务`,
    `- 项目名称: ${service.name}`,
    `- 测试目标: ${goal}`,
    `- 当前轮次: 第 ${round} / ${maxRounds} 轮`,
    ``,
    `## 当前页面实时状态`,
    `- URL: ${snapshot.url}`,
    `- 标题: ${snapshot.title || '(无标题)'}`,
    `- 可交互元素 (${elemLines.length} 个):`,
    elemLines.length > 0 ? elemLines.join('\n') : '(未检测到可见交互元素)',
    ``,
    `- 页面可见文本摘要:`,
    snapshot.bodyText || '(空白页)',
    consoleErrors.length > 0 ? `\n- 浏览器 Console 报错:\n${consoleErrors.slice(-5).join('\n')}` : '',
    networkErrors.length > 0 ? `\n- 失败网络请求:\n${networkErrors.slice(-5).join('\n')}` : '',
    diagnosisContext ? `\n${diagnosisContext}` : '',
    ``,
    `## 已执行动作历史`,
    histLines.length > 0 ? histLines.join('\n') : '(尚未执行动作)',
    lastError ? `\n- 上一步执行报错（请换一种方式或选择器重试）: ${lastError}` : '',
    ``,
    `## 输出格式（严格只输出一个 JSON 代码块）`,
    '```json',
    `{`,
    `  "done": false,`,
    `  "passed": true,`,
    `  "thought": "简短中文说明本轮判断与操作意图",`,
    `  "summary": "当 done=true 时填写最终中文验证结论，说明观察到了什么结果",`,
    `  "actions": [`,
    `    { "kind": "fill", "selector": "#id或placeholder=...", "value": "输入内容" },`,
    `    { "kind": "click", "selector": "#btn或text=按钮文案" }`,
    `  ]`,
    `}`,
    '```',
    `规则：`,
    `1. action.kind 仅允许: "goto" | "wait_selector" | "fill" | "click" | "press" | "wait" | "assert_text" | "assert_url" | "screenshot"。`,
    `2. 优先直接使用上面元素列表提供的 selector；同一页上的连续表单填报+点击请合并在本轮 actions 里一次返回。`,
    `3. 如果当前页面已经满足目标（或确认失败），请设 done=true，并在 actions 中附上最终校验的 assert_text / assert_url 和一个 screenshot 动作以便后续回放固化！`,
  ]
    .filter(Boolean)
    .join('\n');
}

function parseAiRoundPlan(rawOutput: string, round: number): AiRoundPlan {
  const candidates: string[] = [];
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let m: RegExpExecArray | null;
  while ((m = fenceRe.exec(rawOutput)) !== null) {
    candidates.push(m[1].trim());
  }
  const firstBrace = rawOutput.indexOf('{');
  const lastBrace = rawOutput.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(rawOutput.slice(firstBrace, lastBrace + 1));
  }

  for (const cand of candidates) {
    try {
      const parsed = JSON.parse(cand) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object') continue;
      const rawActions = Array.isArray(parsed.actions) ? parsed.actions : [];
      const now = Date.now();
      const actions: BrowserAction[] = rawActions
        .map((a, idx) => {
          const rec = (a && typeof a === 'object' ? a : {}) as Record<string, unknown>;
          const kind = String(rec.kind || '').trim() as BrowserActionKind;
          if (!VALID_ACTION_KINDS.includes(kind)) return null;
          return {
            id: `act-ai-${round}-${idx}-${now}-${Math.random().toString(36).slice(2, 5)}`,
            kind,
            label: typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim() : undefined,
            url: typeof rec.url === 'string' && rec.url.trim() ? rec.url.trim() : undefined,
            selector:
              typeof rec.selector === 'string' && rec.selector.trim()
                ? rec.selector.trim()
                : undefined,
            value: typeof rec.value === 'string' ? rec.value : undefined,
            timeoutMs:
              typeof rec.timeoutMs === 'number' && rec.timeoutMs > 0 ? rec.timeoutMs : undefined,
            delayMs:
              typeof rec.delayMs === 'number' && rec.delayMs >= 0 ? rec.delayMs : undefined,
          } as BrowserAction;
        })
        .filter((x): x is BrowserAction => x !== null);

      return {
        done: Boolean(parsed.done),
        passed: parsed.passed !== false,
        thought: typeof parsed.thought === 'string' ? parsed.thought.trim() : '',
        summary: typeof parsed.summary === 'string' ? parsed.summary.trim() : '',
        actions,
      };
    } catch {
      // try next candidate
    }
  }

  throw new Error(`无法解析 AI CLI 返回的探索计划 JSON，原始输出：${rawOutput.trim().slice(0, 300)}`);
}

async function waitForSelectorOnClient(
  client: CdpClient,
  selector: string,
  timeoutMs: number
): Promise<void> {
  const deadline = Date.now() + Math.max(500, timeoutMs);
  while (Date.now() < deadline) {
    const found = await client.evalValue<boolean>(
      `(() => { ${DOM_FINDER_SNIPPET} return Boolean(__sdFind(${JSON.stringify(selector)})); })()`
    );
    if (found) return;
    await sleep(150);
  }
  throw new Error(`等待元素超时: ${selector}`);
}

export async function execSingleAction(
  client: CdpClient,
  act: BrowserAction,
  baseUrl: string | undefined,
  captureShot: (label: string) => Promise<void>
): Promise<void> {
  const timeoutMs = act.timeoutMs && act.timeoutMs > 0 ? act.timeoutMs : 8000;

  if (act.kind === 'goto') {
    const targetUrl = resolveTargetUrl(act.url, baseUrl);
    const nav = await client.send('Page.navigate', { url: targetUrl }, Math.max(timeoutMs, 15_000));
    if (nav.errorText) throw new Error(`打开页面失败: ${String(nav.errorText)}`);
    const end = Date.now() + Math.max(timeoutMs, 15_000);
    while (Date.now() < end) {
      try {
        const st = await client.evalValue<string>('document.readyState', 3000);
        if (st === 'complete') break;
      } catch {
        // ignore transition
      }
      await sleep(150);
    }
    await sleep(250);
    return;
  }

  if (act.kind === 'wait_selector') {
    const sel = (act.selector || '').trim();
    if (!sel) throw new Error('wait_selector 缺少 selector');
    await waitForSelectorOnClient(client, sel, timeoutMs);
    return;
  }

  if (act.kind === 'fill') {
    const sel = (act.selector || '').trim();
    if (!sel) throw new Error('fill 缺少 selector');
    await waitForSelectorOnClient(client, sel, timeoutMs);
    const val = act.value ?? '';
    const ok = await client.evalValue<boolean>(
      `(() => {
        ${DOM_FINDER_SNIPPET}
        const el = __sdFind(${JSON.stringify(sel)});
        if (!el) return false;
        el.scrollIntoView({ block: 'center' });
        el.focus();
        const val = ${JSON.stringify(val)};
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(el, val);
        else el.value = val;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`
    );
    if (!ok) throw new Error(`填充元素失败: ${sel}`);
    return;
  }

  if (act.kind === 'click') {
    const sel = (act.selector || '').trim();
    if (!sel) throw new Error('click 缺少 selector');
    await waitForSelectorOnClient(client, sel, timeoutMs);
    const ok = await client.evalValue<boolean>(
      `(() => {
        ${DOM_FINDER_SNIPPET}
        const el = __sdFind(${JSON.stringify(sel)});
        if (!el) return false;
        el.scrollIntoView({ block: 'center' });
        if (el.tagName === 'A' && el.getAttribute('target') === '_blank') {
          el.setAttribute('target', '_self');
        }
        el.click();
        return true;
      })()`
    );
    if (!ok) throw new Error(`点击元素失败: ${sel}`);
    await sleep(300);
    return;
  }

  if (act.kind === 'press') {
    const key = (act.value || 'Enter').trim();
    await client.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key,
      code: key,
      windowsVirtualKeyCode: key === 'Enter' ? 13 : key === 'Escape' ? 27 : key === 'Tab' ? 9 : 0,
    });
    await client.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key });
    await sleep(200);
    return;
  }

  if (act.kind === 'wait') {
    await sleep(Math.min(15_000, Math.max(0, act.delayMs ?? 800)));
    return;
  }

  if (act.kind === 'assert_text') {
    const expected = (act.value || '').trim();
    if (!expected) throw new Error('assert_text 缺少期望文本');
    const sel = (act.selector || '').trim();
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const txt = await client.evalValue<string>(
        `(() => {
          ${DOM_FINDER_SNIPPET}
          const t = ${sel ? `__sdFind(${JSON.stringify(sel)})` : 'document.body'};
          return t ? String(t.innerText || t.textContent || '') : '';
        })()`
      );
      if ((txt || '').includes(expected)) return;
      await sleep(200);
    }
    throw new Error(`文本断言失败：未找到「${expected}」`);
  }

  if (act.kind === 'assert_url') {
    const expected = (act.url || act.value || '').trim();
    if (!expected) throw new Error('assert_url 缺少期望 URL');
    const end = Date.now() + timeoutMs;
    let cur = '';
    while (Date.now() < end) {
      cur = await client.evalValue<string>('window.location.href');
      if (cur.includes(expected)) return;
      await sleep(150);
    }
    throw new Error(`URL 断言失败：期望包含「${expected}」，实际为「${cur}」`);
  }

  if (act.kind === 'screenshot') {
    await captureShot((act.label || act.value || '探索截图').trim());
  }
}

export interface AiExploreOptions {
  goal: string;
  startUrl?: string;
  provider?: AiCliProviderId;
  headed?: boolean;
  maxRounds?: number;
  autoStartService?: boolean;
}

export async function aiExploreBrowserPage(
  pm: ProcessManager,
  service: ServiceConfig,
  config: AppConfig,
  opts: AiExploreOptions
): Promise<AiBrowserExploreResult> {
  const startedAt = Date.now();
  const goal = (opts.goal || '').trim();
  const maxRounds = Math.min(10, Math.max(1, Math.round(opts.maxRounds ?? 6)));
  const aiCfg = getEffectiveAiCliConfig(config, opts.provider);
  const logs: string[] = [];
  const recordedActions: BrowserAction[] = [];
  const screenshots: BrowserScreenshotArtifact[] = [];
  let shotSeq = 1;
  let cliUsed: string = aiCfg.provider;
  const exploreRunId = `explore-${startedAt}-${Math.random().toString(36).slice(2, 6)}`;

  if (!goal) {
    return {
      ok: false,
      passed: false,
      summary: '',
      recordedActions,
      screenshots,
      browserConsoleErrors: [],
      browserNetworkErrors: [],
      rounds: 0,
      log: '',
      cliUsed,
      durationMs: 0,
      error: '请填写自然语言页面测试目标',
    };
  }

  const browserExe = findLocalBrowserExecutable();
  if (!browserExe) {
    return {
      ok: false,
      passed: false,
      summary: '',
      recordedActions,
      screenshots,
      browserConsoleErrors: [],
      browserNetworkErrors: [],
      rounds: 0,
      log: '',
      cliUsed,
      durationMs: Date.now() - startedAt,
      error: '未在本机找到 Microsoft Edge 或 Google Chrome',
    };
  }

  // Optionally auto-start the target service if not running
  if (opts.autoStartService !== false) {
    const rt = pm.getRuntime(service.id);
    if (rt.status !== 'running') {
      if (rt.status !== 'starting') {
        logs.push(`[Service] 服务尚未运行，自动启动「${service.name}」并等待就绪...`);
        await pm.startService(service, config, { clearPreviousLogs: false });
      }
      await pm.waitForServiceReady(service.id, 40_000);
      const afterRt = pm.getRuntime(service.id);
      if (afterRt.status !== 'running') {
        return {
          ok: false,
          passed: false,
          summary: '',
          recordedActions,
          screenshots,
          browserConsoleErrors: [],
          browserNetworkErrors: [],
          rounds: 0,
          log: logs.join('\n'),
          cliUsed,
          durationMs: Date.now() - startedAt,
          error: afterRt.lastError || `自动启动服务失败（状态: ${afterRt.status}）`,
        };
      }
    }
  }

  const allRuntimes = await discoverAllRuntimes(config);
  const { preview, spawnEnv } = resolveServiceExecution(service, config, undefined, undefined, allRuntimes);
  const liveRt = pm.getRuntime(service.id);
  const activePort = liveRt.actualPort ?? liveRt.detectedPort ?? preview.port ?? service.port;
  const effectiveBasePath = preview.basePath ?? resolveEffectiveServiceBasePath(service);
  const baseUrl =
    liveRt.entryUrl ||
    preview.entryUrl ||
    (activePort ? buildEntryUrl(activePort, effectiveBasePath, '127.0.0.1') : undefined);
  const cliEnv: NodeJS.ProcessEnv = {
    ...spawnEnv,
    SERVICEDECK_SERVICE_NAME: service.name,
    ...(baseUrl
      ? {
          SERVICEDECK_SERVICE_URL: baseUrl.replace(/\/+$/, ''),
          SERVICEDECK_SERVICE_ENTRY_URL: baseUrl,
          ...(activePort ? { SERVICEDECK_SERVICE_PORT: String(activePort) } : {}),
        }
      : {}),
  };

  const debugPort = await getFreePort();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'servicedeck-ai-explore-'));
  const headed = opts.headed === true;
  const child = spawn(
    browserExe,
    [
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-popup-blocking',
      '--disable-background-networking',
      '--window-size=1280,800',
      ...(headed ? [] : ['--headless=new', '--disable-gpu']),
      'about:blank',
    ],
    { windowsHide: !headed, stdio: 'ignore' }
  );

  let client: CdpClient | null = null;
  let roundsExecuted = 0;

  const captureShot = async (label: string) => {
    if (!client) return;
    try {
      const res = await client.send('Page.captureScreenshot', { format: 'png' }, 15_000);
      const b64 = String(res.data || '');
      if (!b64) return;
      const runDir = path.join(SCENARIO_ARTIFACTS_DIR, exploreRunId);
      fs.mkdirSync(runDir, { recursive: true });
      const fileName = `shot-${shotSeq++}-${Date.now()}.png`;
      fs.writeFileSync(path.join(runDir, fileName), Buffer.from(b64, 'base64'));
      pruneOldArtifactDirs();
      let pageUrl: string | undefined;
      try {
        pageUrl = await client.evalValue<string>('window.location.href', 3000);
      } catch {
        // ignore
      }
      screenshots.push({
        label,
        url: `/api/scenarios/artifacts/${encodeURIComponent(exploreRunId)}/${encodeURIComponent(fileName)}`,
        ts: Date.now(),
        pageUrl,
      });
      logs.push(`  📸 已保存截图: ${label}`);
    } catch {
      // ignore screenshot errors
    }
  };

  try {
    const wsUrl = await waitForCdpWsUrl(debugPort, () => false);
    const ws = await connectWs(wsUrl);
    client = new CdpClient(ws);
    await client.send('Page.enable');
    await client.send('Runtime.enable');
    await client.send('Network.enable');
    await client.send('Log.enable');
    await client.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });

    // Initial navigation
    const rawStartUrl = (opts.startUrl || '/').trim() || '/';
    const initialAction: BrowserAction = {
      id: `act-init-${startedAt}`,
      kind: 'goto',
      url: rawStartUrl,
    };
    const resolvedStart = resolveTargetUrl(rawStartUrl, baseUrl);
    logs.push(`[Init] 打开起始页面: ${resolvedStart}`);
    await execSingleAction(client, initialAction, baseUrl, captureShot);
    recordedActions.push(initialAction);

    let lastActionError: string | undefined;

    for (let round = 1; round <= maxRounds; round++) {
      roundsExecuted = round;
      const snapshot = await client.evalValue<PageDomSnapshot>(DOM_SNAPSHOT_SCRIPT, 10_000);
      logs.push(
        `[Round ${round}/${maxRounds}] 观察页面 ${snapshot.url}（可交互元素 ${snapshot.elements?.length || 0} 个）`
      );

      let roundHtmlDigest: PageHtmlDigest | undefined;
      let diagnosisContext: string | undefined;
      if (
        (snapshot.elements?.length || 0) === 0 ||
        client.consoleErrors.length > 0 ||
        client.networkAnomalies.length > 0
      ) {
        roundHtmlDigest = await client.capturePageHtmlDigest();
        const curRt = pm.getRuntime(service.id);
        const truth = buildServiceRuntimeTruth(service, curRt, pm.getLogs(service.id, 80));
        const bundle = buildCrossEndDiagnosisBundle({
          networkAnomalies: client.networkAnomalies,
          pageHtmlDigest: roundHtmlDigest,
          serviceRuntimeTruth: [truth],
          consoleErrors: client.consoleErrors,
        });
        diagnosisContext = formatCrossEndDiagnosisForPrompt(bundle);
      }

      const prompt = buildExplorePrompt({
        service,
        goal,
        round,
        maxRounds,
        snapshot,
        recordedActions,
        consoleErrors: client.consoleErrors,
        networkErrors: client.networkErrors,
        diagnosisContext,
        lastError: lastActionError,
      });
      lastActionError = undefined;

      const aiRes = await invokeAiCli({
        aiCfg,
        prompt,
        cwd: service.cwd,
        env: cliEnv,
        timeoutMs: 90_000,
      });
      cliUsed = aiRes.cliUsed;
      if (!aiRes.ok) {
        throw new Error(aiRes.error || 'AI CLI 调用失败');
      }

      const plan = parseAiRoundPlan(aiRes.output, round);
      if (plan.thought) logs.push(`  🤖 AI 思考: ${plan.thought}`);

      let roundFailedError: string | undefined;
      for (const act of plan.actions) {
        logs.push(
          `  ▶ 执行动作 ${act.kind} ${act.selector || act.url || act.label || act.value || ''}`.trim()
        );
        try {
          await execSingleAction(client, act, baseUrl, captureShot);
          recordedActions.push(act);
        } catch (err: unknown) {
          roundFailedError = err instanceof Error ? err.message : String(err);
          logs.push(`  ⚠ 动作失败: ${roundFailedError}`);
          lastActionError = roundFailedError;
          break;
        }
      }

      if (plan.done && !roundFailedError) {
        if (screenshots.length === 0) {
          await captureShot('AI 探索完成截图');
          recordedActions.push({
            id: `act-final-shot-${Date.now()}`,
            kind: 'screenshot',
            label: 'AI 探索完成截图',
          });
        }
        const finalDigest = !plan.passed ? await client.capturePageHtmlDigest() : undefined;
        const summary = plan.summary || plan.thought || 'AI 页面探索已完成';
        logs.push(`✓ 探索结束（passed=${plan.passed}）：${summary}`);
        return {
          ok: true,
          passed: plan.passed,
          summary,
          recordedActions,
          screenshots,
          browserConsoleErrors: client.consoleErrors,
          browserNetworkErrors: client.networkErrors,
          networkAnomalies: client.networkAnomalies,
          pageHtmlDigest: finalDigest,
          rounds: roundsExecuted,
          log: logs.join('\n'),
          cliUsed,
          durationMs: Date.now() - startedAt,
        };
      }
    }

    if (screenshots.length === 0) {
      await captureShot('达到最大轮次截图');
    }
    const maxRoundsDigest = await client.capturePageHtmlDigest();
    return {
      ok: true,
      passed: false,
      summary: `已达到最大探索轮次 (${maxRounds})，共录制 ${recordedActions.length} 个动作，可先固化后手动微调。`,
      recordedActions,
      screenshots,
      browserConsoleErrors: client.consoleErrors,
      browserNetworkErrors: client.networkErrors,
      networkAnomalies: client.networkAnomalies,
      pageHtmlDigest: maxRoundsDigest,
      rounds: roundsExecuted,
      log: logs.join('\n'),
      cliUsed,
      durationMs: Date.now() - startedAt,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    logs.push(`✖ 探索中断: ${msg}`);
    let errDigest: PageHtmlDigest | undefined;
    const anomalies: BrowserNetworkAnomaly[] = client?.networkAnomalies || [];
    if (client) {
      await captureShot('探索异常现场截图');
      errDigest = await client.capturePageHtmlDigest();
    }
    return {
      ok: false,
      passed: false,
      summary: '',
      recordedActions,
      screenshots,
      browserConsoleErrors: client?.consoleErrors || [],
      browserNetworkErrors: client?.networkErrors || [],
      networkAnomalies: anomalies,
      pageHtmlDigest: errDigest,
      rounds: roundsExecuted,
      log: logs.join('\n'),
      cliUsed,
      durationMs: Date.now() - startedAt,
      error: msg,
    };
  } finally {
    client?.close();
    if (child.pid) {
      await terminateProcessTreeVerified([child.pid], 3000);
    }
    try {
      fs.rmSync(profileDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}
