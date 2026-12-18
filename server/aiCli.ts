import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  AiCliConfig,
  AiCliProviderId,
  AppConfig,
  BrowserAction,
  BrowserActionKind,
  DetectedAiCli,
  LogEntry,
  ScenarioCommandSuggestion,
  ScenarioStep,
  ScenarioStepKind,
  ServiceConfig,
  ServiceRuntime,
  ServiceScenario,
} from '../shared/types.js';
import { buildServiceRuntimeTruth } from './crossEndDiagnosis.js';
import { buildEntryUrl, resolveEffectiveServiceBasePath } from './frontendProjectAnalyzer.js';
import { terminateProcessTreeVerified } from './portManager.js';
import { stripAnsi } from './processManager.js';
import { discoverAllRuntimes } from './runtimeManager.js';
import { StreamTextDecoder } from './textDecoder.js';

const execFileAsync = promisify(execFile);
const MAX_OUTPUT_CHARS = 64_000;

function setEnvIfMissing(env: NodeJS.ProcessEnv, key: string, value: string): void {
  const exists = Object.keys(env).some((k) => k.toLowerCase() === key.toLowerCase());
  if (!exists) {
    env[key] = value;
  }
}

interface CliPresetMeta {
  id: AiCliProviderId;
  name: string;
  binary: string;
  altBinaries?: string[];
  description: string;
  installCommand?: string;
}

const CLI_PRESETS: CliPresetMeta[] = [
  {
    id: 'claude',
    name: 'Claude Code CLI',
    binary: 'claude',
    description: 'Anthropic 官方 Claude Code CLI（通过 claude -p 读取 stdin 非交互执行）',
    installCommand: 'npm install -g @anthropic-ai/claude-code',
  },
  {
    id: 'codex',
    name: 'OpenAI Codex CLI',
    binary: 'codex',
    description: 'OpenAI Codex CLI（通过 codex exec - 读取 stdin 非交互执行）',
    installCommand: 'npm install -g @openai/codex',
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    binary: 'gemini',
    description: 'Google Gemini CLI（通过标准输入非交互执行）',
    installCommand: 'npm install -g @google/gemini-cli',
  },
  {
    id: 'opencode',
    name: 'OpenCode CLI',
    binary: 'opencode',
    description: 'OpenCode CLI（通过 opencode run 非交互执行）',
    installCommand: 'npm install -g opencode-ai',
  },
  {
    id: 'qoder',
    name: 'Qoder CLI',
    binary: 'qodercli',
    altBinaries: ['qoder'],
    description: 'Qoder CLI（自动识别 qodercli / qoder，通过 -p 读取 stdin 非交互执行）',
    installCommand: 'npm install -g @qoder-ai/qodercli',
  },
  {
    id: 'custom',
    name: '自定义 CLI 命令',
    binary: '',
    description: '支持任意本地 CLI 或脚本，可使用 {prompt_file} 占位符或通过 stdin 接收提示词',
  },
];

export function getEffectiveAiCliConfig(config: AppConfig, overrideProvider?: AiCliProviderId): AiCliConfig {
  const base: AiCliConfig = {
    provider: config.aiCli?.provider || 'claude',
    command: config.aiCli?.command,
    extraArgs: config.aiCli?.extraArgs,
    customArgsTemplate: config.aiCli?.customArgsTemplate,
    timeoutSec: config.aiCli?.timeoutSec || 180,
  };
  if (overrideProvider && overrideProvider !== base.provider) {
    return {
      ...base,
      provider: overrideProvider,
      command: undefined,
    };
  }
  return base;
}

async function whereBinary(bin: string): Promise<string | undefined> {
  if (!bin) return undefined;
  try {
    const { stdout } = await execFileAsync('where', [bin], {
      timeout: 3000,
      windowsHide: true,
    });
    const first = stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find((s) => s && fs.existsSync(s));
    return first;
  } catch {
    return undefined;
  }
}

async function probeCliVersion(binPath: string): Promise<string | undefined> {
  try {
    const res = await execFileAsync('cmd.exe', ['/d', '/s', '/c', `""${binPath}" --version"`], {
      timeout: 3500,
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
    const line = `${res.stdout || ''}\n${res.stderr || ''}`
      .split(/\r?\n/)
      .map((s) => stripAnsi(s).trim())
      .find(Boolean);
    return line ? line.slice(0, 80) : undefined;
  } catch {
    return undefined;
  }
}

export async function detectInstalledAiClis(): Promise<DetectedAiCli[]> {
  return Promise.all(
    CLI_PRESETS.map(async (meta): Promise<DetectedAiCli> => {
      if (meta.id === 'custom') {
        return {
          id: meta.id,
          name: meta.name,
          binary: meta.binary,
          description: meta.description,
          installed: true,
        };
      }
      let resolvedPath = await whereBinary(meta.binary);
      let matchedBin = meta.binary;
      if (!resolvedPath && meta.altBinaries?.length) {
        for (const alt of meta.altBinaries) {
          const hit = await whereBinary(alt);
          if (hit) {
            resolvedPath = hit;
            matchedBin = alt;
            break;
          }
        }
      }
      const version = resolvedPath ? await probeCliVersion(resolvedPath) : undefined;
      return {
        id: meta.id,
        name: meta.name,
        binary: matchedBin,
        description: meta.description,
        installed: Boolean(resolvedPath),
        resolvedPath,
        version,
        installCommand: meta.installCommand,
      };
    })
  );
}

function quoteIfNeeded(p: string): string {
  return /\s/.test(p) && !p.startsWith('"') ? `"${p}"` : p;
}

export function buildAiCliInvocation(
  aiCfg: AiCliConfig,
  promptFilePath: string
): { commandLine: string; displayLabel: string; useStdin: boolean } {
  const extra = (aiCfg.extraArgs || '').trim();
  const customBin = (aiCfg.command || '').trim();
  const preset = CLI_PRESETS.find((p) => p.id === aiCfg.provider);
  const bin = customBin || preset?.binary || '';

  if (aiCfg.provider === 'custom') {
    const tmpl = (aiCfg.customArgsTemplate || '').trim();
    const parts: string[] = [];
    if (bin) parts.push(quoteIfNeeded(bin));
    let useStdin = true;
    if (tmpl) {
      if (tmpl.includes('{prompt_file}')) {
        parts.push(tmpl.replace(/\{prompt_file\}/g, promptFilePath));
        useStdin = false;
      } else {
        parts.push(tmpl);
      }
    }
    if (extra) parts.push(extra);
    return {
      commandLine: parts.join(' ').trim(),
      displayLabel: bin || 'custom-cli',
      useStdin,
    };
  }

  const qBin = quoteIfNeeded(bin);
  const parts: string[] = [qBin];
  if (aiCfg.provider === 'claude' || aiCfg.provider === 'qoder') {
    parts.push('-p');
    if (extra) parts.push(extra);
  } else if (aiCfg.provider === 'codex') {
    parts.push('exec');
    if (!extra.includes('--skip-git-repo-check')) {
      parts.push('--skip-git-repo-check');
    }
    if (extra) parts.push(extra);
    parts.push('-');
  } else if (aiCfg.provider === 'gemini') {
    parts.push('-p', '"Follow the instructions provided via stdin."');
    if (extra) parts.push(extra);
  } else if (aiCfg.provider === 'opencode') {
    parts.push('run', '"Follow the instructions provided via stdin."');
    if (extra) parts.push(extra);
  } else if (extra) {
    parts.push(extra);
  }

  return {
    commandLine: parts.join(' ').trim(),
    displayLabel: preset?.name || bin,
    useStdin: true,
  };
}

export interface InvokeAiCliOptions {
  aiCfg: AiCliConfig;
  prompt: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  onChunk?: (accumulated: string) => void;
  onBytes?: (count: number) => void;
  onPid?: (pid: number | undefined) => void;
  isCancelled?: () => boolean;
}

export interface InvokeAiCliResult {
  ok: boolean;
  exitCode: number | null;
  output: string;
  command: string;
  cliUsed: string;
  durationMs: number;
  timedOut?: boolean;
  cancelled?: boolean;
  error?: string;
}

export async function invokeAiCli(opts: InvokeAiCliOptions): Promise<InvokeAiCliResult> {
  const startedAt = Date.now();
  const timeoutMs = Math.max(
    5_000,
    opts.timeoutMs ?? (opts.aiCfg.timeoutSec ? opts.aiCfg.timeoutSec * 1000 : 180_000)
  );
  const tmpFile = path.join(
    os.tmpdir(),
    `servicedeck-ai-prompt-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.txt`
  );

  try {
    fs.writeFileSync(tmpFile, opts.prompt, 'utf-8');
  } catch (err: unknown) {
    return {
      ok: false,
      exitCode: null,
      output: '',
      command: '',
      cliUsed: opts.aiCfg.provider,
      durationMs: Date.now() - startedAt,
      error: `写入临时提示词文件失败: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  let effectiveCfg = opts.aiCfg;
  if (effectiveCfg.provider === 'qoder' && !effectiveCfg.command?.trim()) {
    const primary = await whereBinary('qodercli');
    if (!primary) {
      const fallback = await whereBinary('qoder');
      if (fallback) {
        effectiveCfg = { ...effectiveCfg, command: 'qoder' };
      }
    }
  }

  const { commandLine, displayLabel, useStdin } = buildAiCliInvocation(effectiveCfg, tmpFile);
  if (!commandLine) {
    try {
      fs.unlinkSync(tmpFile);
    } catch {
      // ignore
    }
    return {
      ok: false,
      exitCode: null,
      output: '',
      command: '',
      cliUsed: displayLabel,
      durationMs: Date.now() - startedAt,
      error: '未配置有效的 AI CLI 命令，请在「设置 → AI CLI」中选择或填写命令',
    };
  }

  const workDir = opts.cwd && fs.existsSync(opts.cwd) ? opts.cwd : process.cwd();
  const spawnEnv: NodeJS.ProcessEnv = {
    ...(opts.env || process.env),
    SERVICEDECK_PROMPT_FILE: tmpFile,
  };
  setEnvIfMissing(spawnEnv, 'PYTHONUTF8', '1');
  setEnvIfMissing(spawnEnv, 'PYTHONIOENCODING', 'utf-8');

  return new Promise<InvokeAiCliResult>((resolve) => {
    let settled = false;
    let timedOut = false;
    let stdoutBuf = '';
    let stderrBuf = '';
    let lastEmit = 0;
    const stdoutDecoder = new StreamTextDecoder();
    const stderrDecoder = new StreamTextDecoder();

    const combineOutput = (): string => {
      const errTrimmed = stderrBuf.trim();
      const outTrimmed = stdoutBuf.trim();
      if (!errTrimmed) return stdoutBuf;
      if (!outTrimmed) return stderrBuf;
      return `${stderrBuf.trimEnd()}\n${stdoutBuf}`;
    };

    const child = spawn(commandLine, {
      cwd: workDir,
      env: spawnEnv,
      shell: true,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    opts.onPid?.(child.pid);

    if (useStdin && child.stdin) {
      child.stdin.on('error', () => {
        // ignore broken pipe if CLI exits early
      });
      child.stdin.write(opts.prompt, 'utf-8');
      child.stdin.end();
    } else if (child.stdin) {
      child.stdin.end();
    }

    const appendStreamText = (stream: 'stdout' | 'stderr', decoded: string) => {
      if (!decoded) return;
      const text = stripAnsi(decoded).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      if (stream === 'stdout') {
        stdoutBuf += text;
        if (stdoutBuf.length > MAX_OUTPUT_CHARS * 2) {
          stdoutBuf = stdoutBuf.slice(stdoutBuf.length - MAX_OUTPUT_CHARS);
        }
      } else {
        stderrBuf += text;
        if (stderrBuf.length > MAX_OUTPUT_CHARS * 2) {
          stderrBuf = stderrBuf.slice(stderrBuf.length - MAX_OUTPUT_CHARS);
        }
      }
      const now = Date.now();
      if (opts.onChunk && now - lastEmit >= 200) {
        lastEmit = now;
        opts.onChunk(combineOutput());
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      opts.onBytes?.(chunk.length);
      appendStreamText('stdout', stdoutDecoder.push(chunk));
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      opts.onBytes?.(chunk.length);
      appendStreamText('stderr', stderrDecoder.push(chunk));
    });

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
      opts.onPid?.(undefined);
      appendStreamText('stdout', stdoutDecoder.finish());
      appendStreamText('stderr', stderrDecoder.finish());
      try {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      } catch {
        // ignore
      }

      const outputBuf = combineOutput();
      const trimmedOut =
        outputBuf.length > MAX_OUTPUT_CHARS
          ? `...(已截断更早输出)\n${outputBuf.slice(outputBuf.length - MAX_OUTPUT_CHARS)}`
          : outputBuf;
      const durationMs = Math.max(0, Date.now() - startedAt);
      const cancelled = opts.isCancelled?.() === true;

      if (cancelled) {
        resolve({
          ok: false,
          exitCode: code,
          output: trimmedOut,
          command: commandLine,
          cliUsed: displayLabel,
          durationMs,
          cancelled: true,
          error: '已手动终止 AI CLI 执行',
        });
        return;
      }
      if (spawnErr) {
        resolve({
          ok: false,
          exitCode: null,
          output: trimmedOut,
          command: commandLine,
          cliUsed: displayLabel,
          durationMs,
          error: `无法启动 AI CLI (${commandLine}): ${spawnErr}`,
        });
        return;
      }
      if (timedOut) {
        resolve({
          ok: false,
          exitCode: code,
          output: trimmedOut,
          command: commandLine,
          cliUsed: displayLabel,
          durationMs,
          timedOut: true,
          error: `AI CLI 执行超时 (${Math.round(timeoutMs / 1000)}s)`,
        });
        return;
      }
      if (code !== 0) {
        resolve({
          ok: false,
          exitCode: code,
          output: trimmedOut,
          command: commandLine,
          cliUsed: displayLabel,
          durationMs,
          error: `AI CLI 返回非零退出码 (${code ?? 'null'})`,
        });
        return;
      }
      resolve({
        ok: true,
        exitCode: 0,
        output: trimmedOut,
        command: commandLine,
        cliUsed: displayLabel,
        durationMs,
      });
    };

    child.on('error', (err) => finish(null, err.message));
    child.on('close', (code) => finish(code));
  });
}

export function buildProjectScenarioAnalysisPrompt(
  service: ServiceConfig,
  suggestions: ScenarioCommandSuggestion[],
  focus?: string
): string {
  const presetNames = service.presets.map((p) => p.name).join(', ') || '默认';
  const sugLines = suggestions
    .map((s) => `- ${s.label}: \`${s.command}\` (${s.description})`)
    .join('\n');

  return [
    `你正在作为 ServiceDeck 的「项目场景分析专家」，请分析当前工作目录中的项目并设计 1~3 个可直接执行的端到端业务场景测试。`,
    ``,
    `## 项目信息`,
    `- 项目名称: ${service.name}`,
    `- 项目类型: ${service.type}`,
    `- 工作目录: ${service.cwd}`,
    `- 启动命令: ${service.command}`,
    `- 默认端口: ${service.port || '未指定'}`,
    `- 已有环境预设: ${presetNames}`,
    sugLines ? `- 已探测到的项目测试命令:\n${sugLines}` : '',
    focus?.trim() ? `\n## 用户重点关注\n${focus.trim()}` : '',
    ``,
    `## 输出要求（务必严格遵守）`,
    `请先快速阅读项目结构（如 pom.xml / build.gradle / package.json / 控制器或路由 / 测试目录），然后严格只输出一个 JSON 代码块（用 \`\`\`json 和 \`\`\` 包裹），格式如下：`,
    '```json',
    `{`,
    `  "summary": "简明中文分析：项目核心业务模块、推荐造数方式、建议覆盖的测试场景",`,
    `  "scenarios": [`,
    `    {`,
    `      "name": "场景名称（中文，简短明确）",`,
    `      "description": "该场景验证的业务链路说明",`,
    `      "autoStartService": true,`,
    `      "stopAfterRun": false,`,
    `      "steps": [`,
    `        {`,
    `          "name": "准备测试数据（可选 ai_cli 步骤）",`,
    `          "kind": "ai_cli",`,
    `          "aiPrompt": "为当前项目准备本场景所需的测试数据或前置状态"`,
    `        },`,
    `        {`,
    `          "name": "运行项目测试命令",`,
    `          "kind": "command",`,
    `          "command": "实际可在当前目录运行的测试命令（可用 $SERVICEDECK_SERVICE_URL）",`,
    `          "expectOutputContains": ""`,
    `        },`,
    `        {`,
    `          "name": "验证服务端异步日志（如适用）",`,
    `          "kind": "log_assert",`,
    `          "pattern": "期望在服务日志中出现的关键字",`,
    `          "timeoutMs": 20000`,
    `        }`,
    `      ]`,
    `    }`,
    `  ]`,
    `}`,
    '```',
    `步骤 kind 仅允许: "command" | "log_assert" | "delay" | "ai_cli" | "browser"。前端/Web 项目优先生成 "browser" 页面自动化步骤（含 browserActions，动作支持 goto/wait_selector/fill/click/press/wait/assert_text/assert_url/screenshot，goto 的 url 可用相对路径如 "/" 或 "/login"）。命令必须适配 Windows 环境。`,
  ]
    .filter(Boolean)
    .join('\n');
}

export function buildTestDataGenerationPrompt(
  service: ServiceConfig,
  userPrompt: string,
  activePort?: number,
  presetName?: string,
  entryUrl?: string
): string {
  const effectiveBasePath = resolveEffectiveServiceBasePath(service);
  const resolvedEntry =
    entryUrl || (activePort ? buildEntryUrl(activePort, effectiveBasePath, '127.0.0.1') : undefined);
  return [
    `你正在作为 ServiceDeck 的「测试数据创建助手」，在项目目录 \`${service.cwd}\` 中为项目「${service.name}」创建测试数据。`,
    ``,
    `## 当前上下文`,
    `- 项目类型: ${service.type}`,
    `- 当前环境预设: ${presetName || '默认'}`,
    resolvedEntry
      ? `- 本地服务地址: ${resolvedEntry} (环境变量 SERVICEDECK_SERVICE_URL / SERVICEDECK_SERVICE_PORT 已注入)`
      : '',
    ``,
    `## 用户的造数需求`,
    userPrompt.trim(),
    ``,
    `## 执行要求`,
    `- 请结合项目现有的数据模型/Schema/接口定义来创建真实可用的测试数据（如生成 SQL/JSON 测试数据文件、造数脚本或直接调用本地接口写入）。`,
    `- 完成后请用简明中文总结：创建/修改了哪些文件或数据记录、关键 ID/账号信息，以及在场景测试中如何使用。`,
  ]
    .filter(Boolean)
    .join('\n');
}

function normalizeStep(raw: Record<string, unknown>, idx: number, now: number): ScenarioStep | null {
  const kindRaw = String(raw.kind || 'command').trim();
  const validKinds: ScenarioStepKind[] = ['command', 'log_assert', 'delay', 'ai_cli', 'browser'];
  const kind: ScenarioStepKind = validKinds.includes(kindRaw as ScenarioStepKind)
    ? (kindRaw as ScenarioStepKind)
    : 'command';
  const name = String(raw.name || `步骤 ${idx + 1}`).trim();
  const id = `step-${now}-${idx}-${Math.random().toString(36).slice(2, 6)}`;

  if (kind === 'browser') {
    const rawActions = Array.isArray(raw.browserActions) ? raw.browserActions : [];
    const validActionKinds: BrowserActionKind[] = [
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
    const browserActions: BrowserAction[] = rawActions
      .map((a, ai) => {
        const rec = (a && typeof a === 'object' ? a : {}) as Record<string, unknown>;
        const ak = String(rec.kind || 'goto').trim() as BrowserActionKind;
        if (!validActionKinds.includes(ak)) return null;
        return {
          id: `act-${now}-${idx}-${ai}-${Math.random().toString(36).slice(2, 5)}`,
          kind: ak,
          label: typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim() : undefined,
          url: typeof rec.url === 'string' && rec.url.trim() ? rec.url.trim() : undefined,
          selector:
            typeof rec.selector === 'string' && rec.selector.trim() ? rec.selector.trim() : undefined,
          value: typeof rec.value === 'string' ? rec.value : undefined,
          timeoutMs: typeof rec.timeoutMs === 'number' && rec.timeoutMs > 0 ? rec.timeoutMs : undefined,
          delayMs: typeof rec.delayMs === 'number' && rec.delayMs >= 0 ? rec.delayMs : undefined,
        } as BrowserAction;
      })
      .filter((x): x is BrowserAction => x !== null);
    if (browserActions.length === 0) return null;
    return {
      id,
      name,
      kind: 'browser',
      enabled: raw.enabled !== false,
      browserActions,
      browserHeaded: raw.browserHeaded === true,
      browserFailOnConsoleError: raw.browserFailOnConsoleError === true,
      browserFailOnNetworkError: raw.browserFailOnNetworkError === true,
    };
  }

  if (kind === 'command') {
    const command = String(raw.command || '').trim();
    if (!command) return null;
    return {
      id,
      name,
      kind: 'command',
      enabled: raw.enabled !== false,
      command,
      cwd: typeof raw.cwd === 'string' && raw.cwd.trim() ? raw.cwd.trim() : undefined,
      timeoutMs: typeof raw.timeoutMs === 'number' && raw.timeoutMs > 0 ? raw.timeoutMs : 120_000,
      expectOutputContains:
        typeof raw.expectOutputContains === 'string' && raw.expectOutputContains.trim()
          ? raw.expectOutputContains.trim()
          : undefined,
    };
  }
  if (kind === 'log_assert') {
    const pattern = String(raw.pattern || '').trim();
    if (!pattern) return null;
    return {
      id,
      name,
      kind: 'log_assert',
      enabled: raw.enabled !== false,
      pattern,
      useRegex: raw.useRegex === true,
      sinceStepStart: raw.sinceStepStart !== false,
      timeoutMs: typeof raw.timeoutMs === 'number' && raw.timeoutMs > 0 ? raw.timeoutMs : 30_000,
    };
  }
  if (kind === 'ai_cli') {
    const aiPrompt = String(raw.aiPrompt || raw.prompt || '').trim();
    if (!aiPrompt) return null;
    return {
      id,
      name,
      kind: 'ai_cli',
      enabled: raw.enabled !== false,
      aiPrompt,
      timeoutMs: typeof raw.timeoutMs === 'number' && raw.timeoutMs > 0 ? raw.timeoutMs : 180_000,
      expectOutputContains:
        typeof raw.expectOutputContains === 'string' && raw.expectOutputContains.trim()
          ? raw.expectOutputContains.trim()
          : undefined,
    };
  }
  return {
    id,
    name,
    kind: 'delay',
    enabled: raw.enabled !== false,
    delayMs: typeof raw.delayMs === 'number' && raw.delayMs >= 0 ? raw.delayMs : 2000,
  };
}

export function parseProjectAnalysisOutput(rawOutput: string): {
  summary: string;
  scenarios: ServiceScenario[];
} {
  const candidates: string[] = [];
  for (const m of rawOutput.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    if (m[1]) candidates.push(m[1].trim());
  }
  candidates.reverse();
  const firstBrace = rawOutput.indexOf('{');
  const lastBrace = rawOutput.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(rawOutput.slice(firstBrace, lastBrace + 1));
  }

  for (const cand of candidates) {
    try {
      const parsed = JSON.parse(cand) as {
        summary?: unknown;
        scenarios?: unknown;
      };
      if (!parsed || typeof parsed !== 'object') continue;
      const now = Date.now();
      const rawScenarios = Array.isArray(parsed.scenarios) ? parsed.scenarios : [];
      const scenarios: ServiceScenario[] = [];
      for (let i = 0; i < rawScenarios.length; i++) {
        const item = rawScenarios[i];
        if (!item || typeof item !== 'object') continue;
        const obj = item as Record<string, unknown>;
        const rawSteps = Array.isArray(obj.steps) ? obj.steps : [];
        const steps: ScenarioStep[] = [];
        for (let j = 0; j < rawSteps.length; j++) {
          const st = rawSteps[j];
          if (!st || typeof st !== 'object') continue;
          const norm = normalizeStep(st as Record<string, unknown>, j, now + i * 10);
          if (norm) steps.push(norm);
        }
        if (steps.length === 0) continue;
        scenarios.push({
          id: `sc-ai-${now}-${i}-${Math.random().toString(36).slice(2, 6)}`,
          name: String(obj.name || `AI 生成场景 ${i + 1}`).trim(),
          description:
            typeof obj.description === 'string' && obj.description.trim()
              ? obj.description.trim()
              : undefined,
          autoStartService: obj.autoStartService !== false,
          stopAfterRun: obj.stopAfterRun === true,
          readyTimeoutMs: 45_000,
          steps,
          createdAt: now,
          updatedAt: now,
        });
      }
      const summary =
        typeof parsed.summary === 'string' && parsed.summary.trim()
          ? parsed.summary.trim()
          : scenarios.length > 0
            ? `已自动分析项目并生成 ${scenarios.length} 个推荐测试场景。`
            : rawOutput.trim().slice(0, 2000);
      return { summary, scenarios };
    } catch {
      // try next candidate
    }
  }

  return {
    summary: rawOutput.trim().slice(0, 3000) || 'AI CLI 未返回可解析的场景结构，请查看原始输出。',
    scenarios: [],
  };
}

export interface InstallAiCliResult {
  ok: boolean;
  provider: AiCliProviderId;
  command: string;
  exitCode: number | null;
  output: string;
  durationMs: number;
  detected: DetectedAiCli[];
  error?: string;
}

export async function installAiCliProvider(
  provider: AiCliProviderId,
  config: AppConfig
): Promise<InstallAiCliResult> {
  const startedAt = Date.now();
  const preset = CLI_PRESETS.find((p) => p.id === provider);
  if (!preset || !preset.installCommand) {
    const detected = await detectInstalledAiClis();
    return {
      ok: false,
      provider,
      command: '',
      exitCode: null,
      output: '',
      durationMs: Date.now() - startedAt,
      detected,
      error: '该 AI CLI 不支持一键安装',
    };
  }

  const installCmd = preset.installCommand;
  const spawnEnv: NodeJS.ProcessEnv = { ...process.env };
  const registry = config.npmRegistry?.trim();
  if (registry) {
    spawnEnv.npm_config_registry = registry;
  }
  let hasNpm = Boolean(await whereBinary('npm'));
  try {
    const runtimes = await discoverAllRuntimes(config);
    const nodeRt = runtimes.find((r) => r.kind === 'node' && (r.executablePath || r.homeDir));
    const nodeBinDir = nodeRt?.executablePath
      ? path.dirname(nodeRt.executablePath)
      : nodeRt?.homeDir;
    if (nodeBinDir) {
      if (
        fs.existsSync(path.join(nodeBinDir, 'npm.cmd')) ||
        fs.existsSync(path.join(nodeBinDir, 'npm'))
      ) {
        hasNpm = true;
      }
      const pathKey =
        Object.keys(spawnEnv).find((k) => k.toLowerCase() === 'path') || 'PATH';
      const curPath = spawnEnv[pathKey] || '';
      if (!curPath.toLowerCase().includes(nodeBinDir.toLowerCase())) {
        spawnEnv[pathKey] = `${nodeBinDir}${path.delimiter}${curPath}`;
      }
    }
  } catch {
    // fallback to system PATH
  }

  if (!hasNpm) {
    const detected = await detectInstalledAiClis();
    return {
      ok: false,
      provider,
      command: installCmd,
      exitCode: null,
      output: '',
      durationMs: Date.now() - startedAt,
      detected,
      error: '未检测到 npm，请先在「设置 → 运行环境」一键下载 Node.js 后再试',
    };
  }

  const execRes = await new Promise<{
    exitCode: number | null;
    output: string;
    spawnErr?: string;
    timedOut?: boolean;
  }>((resolve) => {
    let settled = false;
    let timedOut = false;
    let outputBuf = '';
    const child = spawn(installCmd, {
      cwd: process.cwd(),
      env: spawnEnv,
      shell: true,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const stdoutDec = new StreamTextDecoder();
    const stderrDec = new StreamTextDecoder();
    const appendText = (decoded: string) => {
      if (!decoded) return;
      outputBuf += stripAnsi(decoded).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      if (outputBuf.length > MAX_OUTPUT_CHARS) {
        outputBuf = outputBuf.slice(outputBuf.length - MAX_OUTPUT_CHARS);
      }
    };
    child.stdout?.on('data', (chunk: Buffer) => appendText(stdoutDec.push(chunk)));
    child.stderr?.on('data', (chunk: Buffer) => appendText(stderrDec.push(chunk)));

    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) {
        void terminateProcessTreeVerified([child.pid], 3000);
      } else {
        child.kill('SIGKILL');
      }
    }, 240_000);

    const done = (code: number | null, spawnErr?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      appendText(stdoutDec.finish());
      appendText(stderrDec.finish());
      resolve({ exitCode: code, output: outputBuf, spawnErr, timedOut });
    };
    child.on('error', (err) => done(null, err.message));
    child.on('close', (code) => done(code));
  });

  const detected = await detectInstalledAiClis();
  const durationMs = Math.max(0, Date.now() - startedAt);

  if (execRes.spawnErr) {
    return {
      ok: false,
      provider,
      command: installCmd,
      exitCode: null,
      output: execRes.output,
      durationMs,
      detected,
      error: `无法启动安装命令: ${execRes.spawnErr}`,
    };
  }
  if (execRes.timedOut) {
    return {
      ok: false,
      provider,
      command: installCmd,
      exitCode: execRes.exitCode,
      output: execRes.output,
      durationMs,
      detected,
      error: '安装超时（240s），请检查网络或 npm 镜像源配置',
    };
  }
  if (execRes.exitCode !== 0) {
    return {
      ok: false,
      provider,
      command: installCmd,
      exitCode: execRes.exitCode,
      output: execRes.output,
      durationMs,
      detected,
      error: `安装命令退出码异常 (${execRes.exitCode ?? 'null'})`,
    };
  }

  return {
    ok: true,
    provider,
    command: installCmd,
    exitCode: 0,
    output: execRes.output,
    durationMs,
    detected,
  };
}

export function buildServiceErrorDiagnosisPrompt(
  service: ServiceConfig,
  logs: LogEntry[],
  diagnosisText?: string,
  runtime?: ServiceRuntime
): string {
  const recentLines = logs
    .slice(-60)
    .map((e) => `[${e.level}] ${e.plain}`)
    .join('\n');
  const truth = runtime ? buildServiceRuntimeTruth(service, runtime, logs) : undefined;

  return [
    `你正在作为 ServiceDeck 的「本地服务故障诊断专家」，请分析以下本地服务启动或运行失败的根本原因，并给出可直接执行的修复方案。`,
    ``,
    `## 服务信息与运行时真相`,
    `- 服务名称: ${service.name}`,
    `- 服务类型: ${service.type}`,
    `- 工作目录: ${service.cwd}`,
    `- 启动命令: ${service.command}`,
    `- 配置端口 (configuredPort): ${truth?.configuredPort ?? service.port ?? '未指定'}`,
    truth?.actualPort !== undefined
      ? `- 实际监听端口 (actualPort): ${truth.actualPort} (PID归属核验: ${
          truth.portPidVerified === true ? '已通过' : truth.portPidVerified === false ? '非本服务占用' : '未核验'
        })`
      : '',
    truth?.basePath && truth.basePath !== '/' ? `- 前端路径前缀 (basePath/publicPath): ${truth.basePath}` : '',
    truth?.entryUrl ? `- 完整启动入口 (entryUrl): ${truth.entryUrl}` : '',
    truth && truth.startupKeyLines.length > 0
      ? `- 启动关键输出行:\n${truth.startupKeyLines.map((l) => `  ${l}`).join('\n')}`
      : '',
    diagnosisText?.trim() ? `\n## 结构化错误摘要\n${diagnosisText.trim()}` : '',
    recentLines ? `\n## 最近控制台日志\n\`\`\`\n${recentLines.slice(-12000)}\n\`\`\`` : '',
    ``,
    `## 输出要求`,
    `- 请直接用简明中文分点输出（不要修改任何文件，仅做只读分析）：`,
    `  1. **根本原因**：一两句话点出核心故障原因与关键报错位置。`,
    `  2. **修复步骤**：给出具体、可直接照做的 1~3 步修复方法或命令。`,
  ]
    .filter(Boolean)
    .join('\n');
}
