import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  AiCliConfig,
  AiCliProviderId,
  AppConfig,
  BrowserScreenshotArtifact,
  CorrelatedServiceError,
  GroupScenario,
  GroupScenarioCheckpoint,
  GroupScenarioExpectedOutcome,
  GroupScenarioRunRecord,
  ServiceConfig,
} from '../shared/types.js';
import { getEffectiveAiCliConfig, invokeAiCli } from './aiCli.js';
import {
  SCENARIO_ARTIFACTS_DIR,
  findLocalBrowserExecutable,
  pruneOldArtifactDirs,
  resolveTargetUrl,
} from './browserRunner.js';
import {
  type ResolvedScenarioInputs,
  formatPromptInputLines,
  resolveEffectiveScenarioInputs,
} from './playwrightAuthVault.js';
import { terminateProcessTreeVerified } from './portManager.js';
import { DATA_DIR, PROJECT_ROOT } from './storage.js';

export const PLAYWRIGHT_WORKSPACE_DIR = path.join(DATA_DIR, 'playwright-workspace');

export const SD_HELPERS_SOURCE = `import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from '@playwright/test';

function loadContext() {
  const ctxFile = process.env.SERVICEDECK_PW_CONTEXT_FILE;
  if (!ctxFile || !fs.existsSync(ctxFile)) {
    throw new Error('缺少 SERVICEDECK_PW_CONTEXT_FILE 上下文文件');
  }
  return JSON.parse(fs.readFileSync(ctxFile, 'utf-8'));
}

export function createSdHelper() {
  const ctx = loadContext();
  let shotSeq = 1;
  let cpSeq = 1;
  const attachedPages = new WeakSet();
  const guardedContexts = new WeakSet();
  const trackedPages = [];

  const evidence = {
    runId: ctx.runId,
    checkpoints: [],
    screenshots: [],
    browserConsoleErrors: [],
    browserNetworkErrors: [],
    apiCalls: [],
    authStateRoles: [],
    finalPageUrl: '',
    finalOnLoginGate: false,
  };

  function flush() {
    try {
      fs.mkdirSync(path.dirname(ctx.evidenceFile), { recursive: true });
      fs.writeFileSync(ctx.evidenceFile, JSON.stringify(evidence, null, 2), 'utf-8');
    } catch {
      // ignore transient write errors
    }
  }

  function safeRoleName(role) {
    return String(role || 'default')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '_') || 'default';
  }

  function urlOf(serviceNameOrId, relPath = '/') {
    const base =
      ctx.servicesByName?.[serviceNameOrId] ||
      ctx.servicesById?.[serviceNameOrId] ||
      ctx.startBaseUrl ||
      '';
    if (!base) {
      throw new Error(\`未找到服务地址: \${serviceNameOrId}\`);
    }
    const cleanBase = base.replace(/\\/+$/, '');
    const p = String(relPath || '/').trim();
    if (/^https?:\\/\\//i.test(p)) return p;
    return p.startsWith('/') ? \`\${cleanBase}\${p}\` : \`\${cleanBase}/\${p}\`;
  }

  async function installLoopbackGuard(context) {
    if (!context || guardedContexts.has(context) || typeof context.route !== 'function') return;
    guardedContexts.add(context);
    try {
      await context.route('**/*', async (route, req) => {
        const rawUrl = req.url();
        if (/^(?:about|data|blob|chrome-extension):/i.test(rawUrl)) {
          return route.continue();
        }
        try {
          const u = new URL(rawUrl);
          if (['127.0.0.1', 'localhost', '[::1]', '::1'].includes(u.hostname)) {
            return route.continue();
          }
        } catch {
          // block malformed external urls
        }
        if (evidence.browserNetworkErrors.length < 50) {
          evidence.browserNetworkErrors.push(\`SandboxBlocked: \${rawUrl.slice(0, 240)}\`);
          flush();
        }
        return route.abort('blockedbyclient');
      });
    } catch {
      // ignore if context already closed
    }
  }

  function attachMonitors(page) {
    if (!page || attachedPages.has(page)) return;
    attachedPages.add(page);
    trackedPages.push(page);
    try {
      if (typeof page.context === 'function') {
        void installLoopbackGuard(page.context());
      }
    } catch {
      // ignore
    }
    page.on('pageerror', (err) => {
      if (evidence.browserConsoleErrors.length < 50) {
        evidence.browserConsoleErrors.push(\`Uncaught: \${String(err?.message || err).slice(0, 500)}\`);
        flush();
      }
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error' && evidence.browserConsoleErrors.length < 50) {
        evidence.browserConsoleErrors.push(\`console.error: \${msg.text().slice(0, 500)}\`);
        flush();
      }
    });
    page.on('response', (resp) => {
      const status = resp.status();
      const url = resp.url();
      const method = resp.request().method();
      if (status >= 400 && !url.endsWith('/favicon.ico') && evidence.browserNetworkErrors.length < 50) {
        evidence.browserNetworkErrors.push(\`HTTP \${status} \${method} \${url.slice(0, 300)}\`);
      }
      if (
        evidence.apiCalls.length < 100 &&
        (url.includes('/api/') || resp.request().resourceType() === 'fetch' || resp.request().resourceType() === 'xhr')
      ) {
        evidence.apiCalls.push({ method, status, url: url.slice(0, 300), ts: Date.now() });
      }
      flush();
    });
    page.on('requestfailed', (req) => {
      const errText = req.failure()?.errorText || 'Failed';
      if (!errText.includes('ERR_ABORTED') && evidence.browserNetworkErrors.length < 50) {
        evidence.browserNetworkErrors.push(\`NetworkFailed: \${errText} \${req.url().slice(0, 240)}\`);
        flush();
      }
    });
  }

  async function inspectLoginGate(page) {
    if (!page || page.isClosed()) {
      return { onLoginGate: false, url: '', title: '' };
    }
    try {
      return await page.evaluate(() => {
        const isVisible = (el) => {
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return false;
          const st = window.getComputedStyle(el);
          return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) !== 0;
        };
        const pwdInputs = Array.from(document.querySelectorAll('input[type="password"]')).filter(isVisible);
        const gateContainers = Array.from(
          document.querySelectorAll(
            '#admin-login-gate, #view-login, [data-testid*="login-gate"], [data-testid="view-login"]'
          )
        ).filter(isVisible);
        const bodyText = String(document.body?.innerText || '').trim();
        const hasLoginText = /(登录|sign\\s*in|log\\s*in|管理员.*账号|用户名.*密码|请输入密码)/i.test(bodyText);
        const hasMainContent = bodyText.length > 260 && pwdInputs.length === 0 && gateContainers.length === 0;
        const onGate =
          gateContainers.length > 0 || (pwdInputs.length > 0 && hasLoginText && !hasMainContent);
        return {
          onLoginGate: onGate,
          url: window.location.href,
          title: document.title || '',
        };
      });
    } catch {
      return { onLoginGate: false, url: page.url() || '', title: '' };
    }
  }

  async function shot(page, label) {
    if (!page || page.isClosed()) return null;
    attachMonitors(page);
    fs.mkdirSync(ctx.artifactsDir, { recursive: true });
    const fileName = \`shot-\${shotSeq++}-\${Date.now()}.png\`;
    const fullPath = path.join(ctx.artifactsDir, fileName);
    const buf = await page.screenshot({ path: fullPath, fullPage: false });
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const gate = await inspectLoginGate(page);
    const item = {
      label: String(label || \`界面截图 #\${shotSeq - 1}\`).trim(),
      fileName,
      url: \`/api/scenarios/artifacts/\${encodeURIComponent(ctx.runId)}/\${encodeURIComponent(fileName)}\`,
      ts: Date.now(),
      pageUrl: gate.url || page.url() || '',
      bytes: buf.length,
      sha256,
      onLoginGate: Boolean(gate.onLoginGate),
    };
    evidence.screenshots.push(item);
    evidence.finalPageUrl = item.pageUrl;
    evidence.finalOnLoginGate = item.onLoginGate;
    flush();
    return item;
  }

  async function checkpoint(title, pageOrFn, maybeFn) {
    const hasPage = typeof maybeFn === 'function';
    const page = hasPage ? pageOrFn : null;
    const fn = hasPage ? maybeFn : pageOrFn;
    if (page) attachMonitors(page);
    const cpId = \`cp-pw-\${cpSeq++}-\${Date.now()}\`;
    const startedAt = Date.now();
    const record = {
      id: cpId,
      title: String(title || \`验收步骤 \${cpSeq - 1}\`).trim(),
      status: 'running',
      durationMs: 0,
      detail: undefined,
      screenshotUrl: undefined,
      screenshotLabel: undefined,
      onLoginGate: false,
    };
    evidence.checkpoints.push(record);
    flush();

    const runBody = async () => {
      try {
        await fn();
        record.status = 'passed';
        record.durationMs = Date.now() - startedAt;
        if (page && !page.isClosed()) {
          const s = await shot(page, \`✓ \${record.title}\`);
          if (s) {
            record.screenshotUrl = s.url;
            record.screenshotLabel = s.label;
            record.onLoginGate = s.onLoginGate;
            record.detail = s.pageUrl ? \`页面: \${s.pageUrl}\` : undefined;
          }
        }
        flush();
      } catch (err) {
        record.status = 'failed';
        record.durationMs = Date.now() - startedAt;
        const msg = err instanceof Error ? err.message : String(err);
        record.detail = msg.slice(0, 600);
        if (page && !page.isClosed()) {
          try {
            const s = await shot(page, \`✕ 失败现场 · \${record.title}\`);
            if (s) {
              record.screenshotUrl = s.url;
              record.screenshotLabel = s.label;
              record.onLoginGate = s.onLoginGate;
            }
          } catch {
            // ignore screenshot error during failure
          }
        }
        flush();
        throw err;
      }
    };

    if (typeof test?.step === 'function') {
      return await test.step(record.title, runBody);
    }
    return await runBody();
  }

  async function assertNotOnLoginGate(page, message) {
    const gate = await inspectLoginGate(page);
    if (gate.onLoginGate) {
      throw new Error(
        message || \`页面仍停留在权限/登录页 (\${gate.url})，未成功进入目标业务界面\`
      );
    }
  }

  async function saveAuthState(context, role = 'default') {
    const safe = safeRoleName(role);
    fs.mkdirSync(ctx.authDir, { recursive: true });
    const filePath = path.join(ctx.authDir, \`\${safe}.json\`);
    await context.storageState({ path: filePath });
    if (!evidence.authStateRoles.includes(safe)) {
      evidence.authStateRoles.push(safe);
      flush();
    }
    return filePath;
  }

  function getAuthStatePath(role = 'default') {
    const safe = safeRoleName(role);
    const filePath = path.join(ctx.authDir, \`\${safe}.json\`);
    if (fs.existsSync(filePath)) {
      if (!evidence.authStateRoles.includes(safe)) {
        evidence.authStateRoles.push(safe);
        flush();
      }
      return filePath;
    }
    return undefined;
  }

  async function createAuthenticatedContext(browser, role = 'default', options = {}) {
    const statePath = getAuthStatePath(role);
    const ctxOpts = statePath ? { ...options, storageState: statePath } : { ...options };
    const context = await browser.newContext(ctxOpts);
    await installLoopbackGuard(context);
    return context;
  }

  if (typeof test?.beforeEach === 'function') {
    test.beforeEach(async ({ context, page }) => {
      if (context) await installLoopbackGuard(context);
      if (page) attachMonitors(page);
    });
  }

  if (typeof test?.afterEach === 'function') {
    test.afterEach(async ({ context, page }) => {
      const ctxPages = typeof context?.pages === 'function' ? context.pages() : [];
      const candidates = [...ctxPages, ...trackedPages, page].filter(
        (p) => p && typeof p.isClosed === 'function' && !p.isClosed()
      );
      const finalPage = candidates[candidates.length - 1];
      if (!finalPage) return;
      const gate = await inspectLoginGate(finalPage);
      evidence.finalPageUrl = gate.url || finalPage.url() || evidence.finalPageUrl;
      evidence.finalOnLoginGate = Boolean(gate.onLoginGate);
      const lastShot = evidence.screenshots[evidence.screenshots.length - 1];
      if (
        gate.onLoginGate &&
        (!lastShot || !lastShot.onLoginGate || (gate.url && lastShot.pageUrl !== gate.url))
      ) {
        try {
          await shot(finalPage, '⚠ 终态核验：页面停留在登录/权限墙');
        } catch {
          // ignore teardown screenshot error
        }
      }
      flush();
    });
  }

  flush();

  return {
    runId: ctx.runId,
    services: ctx.servicesByName || {},
    servicesById: ctx.servicesById || {},
    startUrl: ctx.startUrl,
    inputs: ctx.inputs || {},
    urlOf,
    attachMonitors,
    inspectLoginGate,
    assertNotOnLoginGate,
    shot,
    checkpoint,
    saveAuthState,
    getAuthStatePath,
    createAuthenticatedContext,
    flush,
  };
}
`;

export const SD_REPORTER_SOURCE = `import fs from 'node:fs';
import path from 'node:path';

export default class ServiceDeckPlaywrightReporter {
  constructor(options = {}) {
    this.outputFile = options.outputFile;
    this.executedAssertions = 0;
    this.passedAssertions = 0;
    this.failedAssertions = 0;
    this.assertionTitles = [];
  }

  onStepEnd(_test, _result, step) {
    if (step && step.category === 'expect') {
      this.executedAssertions += 1;
      if (step.error) {
        this.failedAssertions += 1;
      } else {
        this.passedAssertions += 1;
      }
      if (this.assertionTitles.length < 100 && step.title) {
        this.assertionTitles.push(String(step.title));
      }
    }
  }

  onEnd() {
    if (!this.outputFile) return;
    try {
      fs.mkdirSync(path.dirname(this.outputFile), { recursive: true });
      fs.writeFileSync(
        this.outputFile,
        JSON.stringify(
          {
            executedAssertions: this.executedAssertions,
            passedAssertions: this.passedAssertions,
            failedAssertions: this.failedAssertions,
            assertionTitles: this.assertionTitles,
          },
          null,
          2
        ),
        'utf-8'
      );
    } catch {
      // ignore report write error
    }
  }
}
`;

export const SD_LOADER_HOOKS_SOURCE = `export async function resolve(specifier, context, nextResolve) {
  const parent = String(context.parentURL || '');
  if (parent.endsWith('.spec.mjs')) {
    let allowed =
      specifier === '@playwright/test' ||
      specifier === '../sd-helpers.mjs' ||
      specifier === './sd-helpers.mjs';
    if (!allowed && specifier.startsWith('file://') && parent.startsWith('file://')) {
      const parentHelperUrl = new URL('../sd-helpers.mjs', parent).href;
      const localHelperUrl = new URL('./sd-helpers.mjs', parent).href;
      allowed =
        specifier === parentHelperUrl ||
        specifier === localHelperUrl ||
        specifier.includes('/node_modules/@playwright/test/') ||
        specifier.includes('/node_modules/playwright/');
    }
    if (!allowed) {
      throw new Error(\`[ServiceDeck Sandbox] 禁止测试脚本导入未授权模块: \${specifier}\`);
    }
  }
  return nextResolve(specifier, context);
}
`;

export const SD_REGISTER_SOURCE = `import { register } from 'node:module';

try {
  if (typeof register === 'function') {
    register(new URL('./sd-loader-hooks.mjs', import.meta.url).href);
  }
} catch {
  // ignore on older Node runtimes
}

function isCalledFromSpec() {
  return String(new Error().stack || '').includes('.spec.mjs');
}

for (const prop of ['getBuiltinModule', 'binding', 'dlopen', '_linkedBinding']) {
  const orig = process[prop];
  if (typeof orig === 'function') {
    process[prop] = function (...args) {
      if (isCalledFromSpec()) {
        throw new Error(\`[ServiceDeck Sandbox] 禁止测试脚本调用受限接口 process.\${prop}\`);
      }
      return orig.apply(this, args);
    };
  }
}

const origKill = process.kill;
if (typeof origKill === 'function') {
  process.kill = function (...args) {
    if (isCalledFromSpec()) {
      throw new Error('[ServiceDeck Sandbox] 禁止测试脚本调用 process.kill');
    }
    return origKill.apply(this, args);
  };
}

const origFetch = globalThis.fetch;
if (typeof origFetch === 'function') {
  globalThis.fetch = async function (input, init) {
    if (isCalledFromSpec()) {
      const rawUrl =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : String(input?.url || '');
      const parsed = new URL(rawUrl);
      if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(parsed.hostname)) {
        throw new Error(\`[ServiceDeck Sandbox] 禁止测试脚本请求非本机回环地址: \${parsed.href}\`);
      }
    }
    return origFetch.call(this, input, init);
  };
}
`;

export interface PlaywrightSpecValidation {
  ok: boolean;
  assertionCount: number;
  error?: string;
}

export function stripJsComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

const ALLOWED_SPEC_IMPORTS = new Set([
  '@playwright/test',
  '../sd-helpers.mjs',
  './sd-helpers.mjs',
]);

const SAFE_CHILD_ENV_KEYS = [
  'PATH',
  'Path',
  'SystemRoot',
  'SYSTEMROOT',
  'WINDIR',
  'windir',
  'COMSPEC',
  'ComSpec',
  'PATHEXT',
  'TEMP',
  'TMP',
  'TMPDIR',
  'USERPROFILE',
  'LOCALAPPDATA',
  'APPDATA',
  'PROGRAMFILES',
  'ProgramFiles',
  'PROGRAMFILES(X86)',
  'ProgramFiles(x86)',
  'COMMONPROGRAMFILES',
  'CommonProgramFiles',
  'PROGRAMDATA',
  'ProgramData',
  'HOME',
  'LANG',
  'LC_ALL',
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'XDG_RUNTIME_DIR',
];

export function buildIsolatedPlaywrightEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of SAFE_CHILD_ENV_KEYS) {
    const val = process.env[key];
    if (typeof val === 'string' && val.length > 0) {
      env[key] = val;
    }
  }
  return { ...env, ...extra };
}

export function validatePlaywrightSpec(specSource: string): PlaywrightSpecValidation {
  const trimmed = (specSource || '').trim();
  if (!trimmed) {
    return { ok: false, assertionCount: 0, error: 'Playwright 测试脚本为空' };
  }
  const clean = stripJsComments(trimmed);

  // Security gate 1: strict module import allowlist
  const importedModules: string[] = [];
  for (const m of clean.matchAll(/\b(?:import|export)\s+(?:[\s\S]*?\bfrom\s*)?['"]([^'"]+)['"]/g)) {
    if (m[1]) importedModules.push(m[1].trim());
  }
  for (const mod of importedModules) {
    if (!ALLOWED_SPEC_IMPORTS.has(mod)) {
      return {
        ok: false,
        assertionCount: 0,
        error: `安全门禁拦截：Playwright 测试脚本仅允许导入 @playwright/test 与 ../sd-helpers.mjs（禁止导入 "${mod}"）`,
      };
    }
  }

  // Security gate 2: ban dynamic code execution, CommonJS require, child_process, and host process internals
  if (/\brequire\s*\(/.test(clean) || /\bimport\s*\(/.test(clean)) {
    return {
      ok: false,
      assertionCount: 0,
      error: '安全门禁拦截：测试脚本禁止使用动态 import(...) 或 require(...)',
    };
  }
  if (/\beval\s*\(/.test(clean) || /\bFunction\s*\(/.test(clean)) {
    return {
      ok: false,
      assertionCount: 0,
      error: '安全门禁拦截：测试脚本禁止使用 eval 或 Function 动态执行代码',
    };
  }
  if (
    /\bchild_process\b/.test(clean) ||
    /\bprocess\s*\.\s*(?:env|binding|dlopen|getBuiltinModule|_linkedBinding|kill|exit|mainModule|chdir)\b/.test(
      clean
    ) ||
    /\b(?:process|globalThis)\s*\[/.test(clean)
  ) {
    return {
      ok: false,
      assertionCount: 0,
      error: '安全门禁拦截：测试脚本禁止直接访问宿主环境变量或系统进程接口（测试参数请通过 sd.inputs 读取）',
    };
  }

  if (!/\btest\s*\(/.test(clean)) {
    return { ok: false, assertionCount: 0, error: 'Playwright 脚本缺少 test(...) 用例定义' };
  }
  const expectMatches = [...clean.matchAll(/\bexpect(?:\.soft)?\s*\(/g)];
  // Hard-reject constant tautologies so they can never mask dead/unexecuted business assertions
  const tautologies = [
    ...clean.matchAll(
      /\bexpect(?:\.soft)?\s*\(\s*(?:true|false|null|undefined|\d+|'[^']*'|"[^"]*"|`[^`$]*`|\{\s*\}|\[\s*\])\s*\)\s*\.\s*(?:not\s*\.\s*)?(?:toBe|toEqual|toStrictEqual|toBeTruthy|toBeFalsy|toBeDefined|toBeUndefined|toBeNull)\s*\(/g
    ),
  ];
  if (tautologies.length > 0) {
    return {
      ok: false,
      assertionCount: 0,
      error: 'Playwright 脚本包含恒真伪断言（如 expect(true).toBe(true)），硬门禁拒绝伪断言',
    };
  }
  const meaningfulAssertions = expectMatches.length;
  if (meaningfulAssertions < 1) {
    return {
      ok: false,
      assertionCount: 0,
      error: 'Playwright 脚本缺少有效的 expect(...) 业务断言（硬门禁拒绝无断言脚本）',
    };
  }
  return { ok: true, assertionCount: meaningfulAssertions };
}

export function extractPlaywrightSpecFromOutput(rawOutput: string): string | null {
  const blocks: string[] = [];
  for (const m of rawOutput.matchAll(/```(?:javascript|js|mjs|typescript|ts)?\s*([\s\S]*?)```/gi)) {
    if (m[1]) blocks.push(m[1].trim());
  }
  // Prefer the last code block that imports @playwright/test or defines test(
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b.includes('@playwright/test') || /\btest\s*\(/.test(b)) {
      return b;
    }
  }
  if (rawOutput.includes('@playwright/test') && /\btest\s*\(/.test(rawOutput)) {
    return rawOutput.trim();
  }
  return null;
}

export function extractLastJsonObject(rawOutput: string): Record<string, unknown> | null {
  const candidates: string[] = [];
  for (const m of rawOutput.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    if (m[1]) candidates.push(m[1].trim());
  }
  // Check fenced JSON blocks from LAST to FIRST (Codex often emits tool logs before final JSON)
  for (let i = candidates.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(candidates[i]);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // try previous
    }
  }
  const first = rawOutput.indexOf('{');
  const last = rawOutput.lastIndexOf('}');
  if (first !== -1 && last > first) {
    try {
      const parsed = JSON.parse(rawOutput.slice(first, last + 1));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

export function stripNegatedErrorClauses(goal: string): string {
  return (goal || '').replace(
    /(?:且|并|并且|同时)?\s*(?:无|没有|不|未|勿|零|避免|防止|不应有|不能有|不出现|未出现|确保无|保证无|without|no)\s*(?:任何\s*)?(?:页面\s*|接口\s*|后端\s*|前端\s*|服务端\s*|控制台\s*|核心列表接口\s*|列表接口\s*)*(?:http\s*)?(?:5\d\d|4\d\d|报错|错误|异常|失败|故障|崩溃|白屏|拦截|拒绝|error|errors|failure|failures|fault|exception)+(?:\s*(?:或|和|及|、|\/|or|and)\s*(?:5\d\d|4\d\d|报错|错误|异常|失败|故障|崩溃|error|errors|failure|failures))*/gi,
    ' '
  );
}

export function isNegativeAuthGoal(
  goal: string,
  expectedOutcome?: GroupScenarioExpectedOutcome | string
): boolean {
  if (expectedOutcome === 'positive' || expectedOutcome === 'fault_injection') return false;
  if (expectedOutcome === 'auth_denial') return true;
  const cleaned = stripNegatedErrorClauses(goal);
  // Multi-step scenarios that end with a positive completion milestone must not stay stuck on a login gate
  if (/(?:报名|下单|支付|创建|提交|审批|审核|核对|购买|结算)成功/i.test(cleaned)) {
    return false;
  }
  return /(?:权限|rbac|角色|普通买家|普通用户|访客|未登录|未授权|越权|冻结|锁定).{0,14}(?:拒绝|拦截|禁止|无权|失败|401|403)|(?:拒绝|拦截|禁止).{0,10}(?:登录|访问|进入|后台)|密码错误|账号.{0,4}(?:冻结|锁定|禁用)|登录(?:失败|被拒|被拦截)|\b(?:401|403)\b|unauthorized|forbidden|access\s*denied|invalid.?password|wrong.?password/i.test(
    cleaned
  );
}

export function isNegativeOrChaosGoal(
  goal: string,
  expectedOutcome?: GroupScenarioExpectedOutcome | string
): boolean {
  if (expectedOutcome === 'positive' || expectedOutcome === 'auth_denial') return false;
  if (expectedOutcome === 'fault_injection') return true;
  const cleaned = stripNegatedErrorClauses(goal);
  return /(?:故障注入|注入.{0,8}(?:故障|异常|延迟|错误|5\d\d)|混沌|演练|模拟.{0,8}(?:故障|异常|超时|报错|宕机|5\d\d)|熔断|降级|限流|chaos|fault\s*inject|outage)/i.test(
    cleaned
  );
}

export interface PlaywrightEvidence {
  runId: string;
  checkpoints: Array<{
    id: string;
    title: string;
    status: 'pending' | 'running' | 'passed' | 'failed';
    durationMs?: number;
    detail?: string;
    screenshotUrl?: string;
    screenshotLabel?: string;
    onLoginGate?: boolean;
  }>;
  screenshots: Array<{
    label: string;
    fileName: string;
    url: string;
    ts: number;
    pageUrl?: string;
    bytes?: number;
    sha256?: string;
    onLoginGate?: boolean;
  }>;
  browserConsoleErrors: string[];
  browserNetworkErrors: string[];
  apiCalls: Array<{ method: string; status: number; url: string; ts: number }>;
  authStateRoles: string[];
  finalPageUrl?: string;
  finalOnLoginGate?: boolean;
}

export interface PlaywrightJsonReportStats {
  passed: number;
  failed: number;
  skipped: number;
  executedAssertions: number;
  errorMessages: string[];
}

function parsePlaywrightJsonReport(
  reportPath: string,
  stepsPath?: string
): PlaywrightJsonReportStats {
  const stats: PlaywrightJsonReportStats = {
    passed: 0,
    failed: 0,
    skipped: 0,
    executedAssertions: 0,
    errorMessages: [],
  };
  if (stepsPath && fs.existsSync(stepsPath)) {
    try {
      const stepRaw = JSON.parse(fs.readFileSync(stepsPath, 'utf-8')) as Record<string, unknown>;
      if (typeof stepRaw.executedAssertions === 'number' && stepRaw.executedAssertions >= 0) {
        stats.executedAssertions = stepRaw.executedAssertions;
      }
    } catch {
      // ignore malformed steps json
    }
  }
  if (!fs.existsSync(reportPath)) return stats;
  try {
    const raw = JSON.parse(fs.readFileSync(reportPath, 'utf-8')) as Record<string, unknown>;
    const walkSuite = (suite: Record<string, unknown>) => {
      const specs = Array.isArray(suite.specs) ? suite.specs : [];
      for (const spec of specs) {
        if (!spec || typeof spec !== 'object') continue;
        const tests = Array.isArray((spec as Record<string, unknown>).tests)
          ? ((spec as Record<string, unknown>).tests as Record<string, unknown>[])
          : [];
        for (const t of tests) {
          const results = Array.isArray(t.results) ? (t.results as Record<string, unknown>[]) : [];
          const last = results[results.length - 1];
          const st = String(last?.status || t.status || '');
          if (st === 'passed' || st === 'expected') stats.passed++;
          else if (st === 'skipped') stats.skipped++;
          else {
            stats.failed++;
            const errs = Array.isArray(last?.errors) ? (last.errors as Record<string, unknown>[]) : [];
            for (const e of errs) {
              const msg = String(e.message || e.stack || '').trim();
              if (msg) stats.errorMessages.push(msg.slice(0, 1200));
            }
            const singleErr = last?.error as Record<string, unknown> | undefined;
            if (singleErr?.message) {
              stats.errorMessages.push(String(singleErr.message).slice(0, 1200));
            }
          }
        }
      }
      const childSuites = Array.isArray(suite.suites) ? suite.suites : [];
      for (const cs of childSuites) {
        if (cs && typeof cs === 'object') walkSuite(cs as Record<string, unknown>);
      }
    };
    const rootSuites = Array.isArray(raw.suites) ? raw.suites : [];
    for (const s of rootSuites) {
      if (s && typeof s === 'object') walkSuite(s as Record<string, unknown>);
    }
  } catch {
    // ignore malformed json report
  }
  return stats;
}

export function evaluatePlaywrightHardGates(params: {
  goal: string;
  expectedOutcome?: GroupScenarioExpectedOutcome | string;
  specValidation: PlaywrightSpecValidation;
  exitCode: number | null;
  reportStats: PlaywrightJsonReportStats;
  evidence: PlaywrightEvidence | null;
  correlatedBackendErrors: CorrelatedServiceError[];
}): { passed: boolean; failureReason?: string } {
  const {
    goal,
    expectedOutcome,
    specValidation,
    exitCode,
    reportStats,
    evidence,
    correlatedBackendErrors,
  } = params;

  if (!specValidation.ok) {
    return { passed: false, failureReason: specValidation.error };
  }
  if (exitCode !== 0) {
    return {
      passed: false,
      failureReason:
        reportStats.errorMessages[0] || `Playwright 测试未通过（exitCode=${exitCode ?? 'null'}）`,
    };
  }
  if (reportStats.passed < 1 || reportStats.failed > 0 || reportStats.skipped > 0) {
    return {
      passed: false,
      failureReason: `Playwright 用例统计未达标（passed=${reportStats.passed}, failed=${reportStats.failed}, skipped=${reportStats.skipped}）`,
    };
  }
  if ((reportStats.executedAssertions ?? 0) < 1) {
    return {
      passed: false,
      failureReason:
        '硬门禁拦截：Playwright 运行期实际执行的 expect 硬断言数为 0（脚本中的断言未被调用或提前返回）',
    };
  }

  const shots = evidence?.screenshots || [];
  if (shots.length === 0) {
    return {
      passed: false,
      failureReason: '硬门禁拦截：测试未留存任何真实浏览器截图（请使用 sd.checkpoint 或 sd.shot）',
    };
  }

  const allowAuthGate = isNegativeAuthGoal(goal, expectedOutcome);
  if (!allowAuthGate) {
    const allOnLoginGate = shots.every((s) => s.onLoginGate === true);
    if (allOnLoginGate) {
      return {
        passed: false,
        failureReason:
          '硬门禁拦截：全部浏览器截图均停留在权限/登录页面，未成功登录或进入目标业务页面',
      };
    }
    const lastShot = shots[shots.length - 1];
    if (lastShot?.onLoginGate === true || evidence?.finalOnLoginGate === true) {
      return {
        passed: false,
        failureReason:
          '硬门禁拦截：测试结束时页面仍停留在权限/登录页面（如被重定向回登录墙），未完成目标业务闭环',
      };
    }
    const uniqueHashes = new Set(shots.map((s) => s.sha256).filter(Boolean));
    if (shots.length >= 2 && uniqueHashes.size === 1 && lastShot?.onLoginGate) {
      return {
        passed: false,
        failureReason: '硬门禁拦截：多张截图画面完全静止且停留在登录页，业务流程未推进',
      };
    }
  }

  const allowRuntimeErrors = isNegativeOrChaosGoal(goal, expectedOutcome);
  if (!allowRuntimeErrors) {
    const uncaught = (evidence?.browserConsoleErrors || []).find((e) => e.startsWith('Uncaught:'));
    if (uncaught) {
      return {
        passed: false,
        failureReason: `硬门禁拦截：页面出现未捕获 JS 异常：${uncaught}`,
      };
    }
    const http5xx = (evidence?.browserNetworkErrors || []).find((e) => /^HTTP 5\d\d\b/.test(e));
    if (http5xx) {
      return {
        passed: false,
        failureReason: `硬门禁拦截：业务流程出现服务端 5xx 接口错误：${http5xx}`,
      };
    }
    const backend5xx = correlatedBackendErrors.find((e) =>
      /\b(Exception|Internal Server Error|status code 5\d\d|Unhandled|Traceback|panic:)\b/i.test(
        e.line
      )
    );
    if (backend5xx) {
      return {
        passed: false,
        failureReason: `硬门禁拦截：后端服务「${backend5xx.serviceName}」抛出异常日志：${backend5xx.line}`,
      };
    }
  }

  return { passed: true };
}

function resolvePlaywrightCliPath(): string | null {
  const candidates = [
    path.join(PLAYWRIGHT_WORKSPACE_DIR, 'node_modules', '@playwright', 'test', 'cli.js'),
    path.join(PROJECT_ROOT, 'node_modules', '@playwright', 'test', 'cli.js'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

export async function ensurePlaywrightWorkspace(
  config: AppConfig,
  appendLog: (line: string) => void,
  isCancelled: () => boolean
): Promise<string> {
  fs.mkdirSync(PLAYWRIGHT_WORKSPACE_DIR, { recursive: true });
  fs.mkdirSync(path.join(PLAYWRIGHT_WORKSPACE_DIR, 'specs'), { recursive: true });
  fs.mkdirSync(path.join(PLAYWRIGHT_WORKSPACE_DIR, 'auth-states'), { recursive: true });

  // Always refresh built-in helper, runtime reporter & sandbox loader modules
  fs.writeFileSync(
    path.join(PLAYWRIGHT_WORKSPACE_DIR, 'sd-helpers.mjs'),
    SD_HELPERS_SOURCE,
    'utf-8'
  );
  fs.writeFileSync(
    path.join(PLAYWRIGHT_WORKSPACE_DIR, 'sd-reporter.mjs'),
    SD_REPORTER_SOURCE,
    'utf-8'
  );
  fs.writeFileSync(
    path.join(PLAYWRIGHT_WORKSPACE_DIR, 'sd-loader-hooks.mjs'),
    SD_LOADER_HOOKS_SOURCE,
    'utf-8'
  );
  fs.writeFileSync(
    path.join(PLAYWRIGHT_WORKSPACE_DIR, 'sd-register.mjs'),
    SD_REGISTER_SOURCE,
    'utf-8'
  );

  const existing = resolvePlaywrightCliPath();
  if (existing) return existing;

  const pkgFile = path.join(PLAYWRIGHT_WORKSPACE_DIR, 'package.json');
  if (!fs.existsSync(pkgFile)) {
    fs.writeFileSync(
      pkgFile,
      JSON.stringify(
        {
          name: 'servicedeck-playwright-runner',
          private: true,
          type: 'module',
          dependencies: {
            '@playwright/test': '^1.50.0',
          },
        },
        null,
        2
      ),
      'utf-8'
    );
  }

  appendLog(
    `[Playwright] 首次初始化确定性测试工作区（跳过浏览器下载，直接复用本机 Edge/Chrome）...`
  );
  const npmArgs = ['install', '--no-audit', '--no-fund', '--prefer-offline'];
  if (config.npmRegistry?.trim()) {
    npmArgs.push(`--registry=${config.npmRegistry.trim()}`);
  }

  await new Promise<void>((resolve, reject) => {
    const child =
      process.platform === 'win32'
        ? spawn('cmd.exe', ['/d', '/s', '/c', `npm ${npmArgs.join(' ')}`], {
            cwd: PLAYWRIGHT_WORKSPACE_DIR,
            windowsHide: true,
            env: {
              ...process.env,
              PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          })
        : spawn('npm', npmArgs, {
            cwd: PLAYWRIGHT_WORKSPACE_DIR,
            windowsHide: true,
            env: {
              ...process.env,
              PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          });

    let stderrBuf = '';
    child.stderr?.on('data', (d) => {
      stderrBuf += String(d);
    });

    const cancelTimer = setInterval(() => {
      if (isCancelled() && child.pid) {
        clearInterval(cancelTimer);
        void terminateProcessTreeVerified([child.pid], 3000);
        reject(new Error('已手动终止 Playwright 工作区初始化'));
      }
    }, 300);

    child.on('error', (err) => {
      clearInterval(cancelTimer);
      reject(new Error(`安装 @playwright/test 失败: ${err.message}`));
    });
    child.on('close', (code) => {
      clearInterval(cancelTimer);
      if (code === 0) resolve();
      else {
        reject(
          new Error(
            `安装 @playwright/test 失败 (exit=${code}): ${stderrBuf.trim().slice(-400)}`
          )
        );
      }
    });
  });

  const installed = resolvePlaywrightCliPath();
  if (!installed) {
    throw new Error('初始化后仍未找到 @playwright/test CLI，请检查 Node.js / npm 环境');
  }
  appendLog(`[Playwright] ✓ @playwright/test 工作区已就绪`);
  return installed;
}

export function withFastSingleShotAiCfg(aiCfg: AiCliConfig): AiCliConfig {
  if (aiCfg.provider !== 'codex') return aiCfg;
  const extra = (aiCfg.extraArgs || '').trim();
  const additions: string[] = [];
  if (!/(?:^|\s)(?:-s|--sandbox)\b/.test(extra)) {
    additions.push('-s read-only');
  }
  if (!/\bmodel_reasoning_effort\b/.test(extra)) {
    additions.push('-c model_reasoning_effort="low"');
  }
  if (!/\bapproval_policy\b/.test(extra)) {
    additions.push('-c approval_policy="never"');
  }
  if (additions.length === 0) return aiCfg;
  return {
    ...aiCfg,
    extraArgs: [extra, ...additions].filter(Boolean).join(' '),
  };
}

function collectFrontendUiHints(svc: ServiceConfig, isPrimary = false): string {
  if (!svc.cwd || !fs.existsSync(svc.cwd)) return '';
  const htmlCandidates = [
    path.join(svc.cwd, 'public', 'index.html'),
    path.join(svc.cwd, 'index.html'),
  ];
  const jsCandidates = [
    path.join(svc.cwd, 'public', 'app.js'),
    path.join(svc.cwd, 'public', 'main.js'),
    path.join(svc.cwd, 'src', 'App.tsx'),
    path.join(svc.cwd, 'src', 'App.jsx'),
  ];
  const parts: string[] = [];
  let primaryHtmlSnippet = '';

  for (const f of htmlCandidates) {
    if (!fs.existsSync(f)) continue;
    try {
      const html = fs.readFileSync(f, 'utf-8');
      const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      const title = titleMatch ? titleMatch[1].trim() : '';
      const testIds = [...html.matchAll(/data-testid=["']([^"']+)["']/g)]
        .map((m) => m[1])
        .slice(0, 45);
      const quickAccounts: string[] = [];
      for (const m of html.matchAll(
        /data-quick-user=["']([^"']+)["'][^>]*data-quick-pass=["']([^"']+)["']/g
      )) {
        quickAccounts.push(`${m[1]}/${m[2]}`);
      }
      for (const m of html.matchAll(/data-fill=["']([^"']+)["']/g)) {
        quickAccounts.push(m[1]);
      }
      if (title) parts.push(`页面标题="${title}"`);
      if (testIds.length > 0) parts.push(`静态data-testid=[${testIds.join(', ')}]`);
      if (quickAccounts.length > 0) {
        parts.push(`内置测试账号=[${quickAccounts.slice(0, 8).join(', ')}]`);
      }
      if (isPrimary) {
        const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
        const compactBody = (bodyMatch ? bodyMatch[1] : html)
          .replace(/<script[\s\S]*?<\/script>/gi, '')
          .replace(/\s+/g, ' ')
          .trim();
        primaryHtmlSnippet = compactBody.slice(0, 2600);
      }
      break;
    } catch {
      // ignore
    }
  }

  let primaryJsSnippet = '';
  for (const jf of jsCandidates) {
    if (!fs.existsSync(jf)) continue;
    try {
      const js = fs.readFileSync(jf, 'utf-8');
      const dynTestIds = [...new Set([...js.matchAll(/data-testid=["'`]([^"'`]+)["'`]/g)].map((m) => m[1]))].slice(
        0,
        25
      );
      const apiRoutes = [...new Set([...js.matchAll(/['"`](\/api\/[a-zA-Z0-9_/${}-]+)['"`]/g)].map((m) => m[1]))].slice(
        0,
        20
      );
      if (dynTestIds.length > 0) parts.push(`动态data-testid=[${dynTestIds.join(', ')}]`);
      if (apiRoutes.length > 0) parts.push(`前端接口=[${apiRoutes.join(', ')}]`);
      if (isPrimary) {
        const keyLines = js
          .split(/\r?\n/)
          .filter((line) =>
            /(data-testid|addEventListener|api\(|fetch\(|quick-user|data-fill|checkout|order|login|APPROVED|PENDING|showToast)/i.test(
              line
            )
          )
          .map((l) => l.trim())
          .slice(0, 75)
          .join('\n');
        primaryJsSnippet = keyLines.slice(0, 2600);
      }
      break;
    } catch {
      // ignore
    }
  }

  let summary = parts.join(' | ');
  if (primaryHtmlSnippet) {
    summary += `\n  入口HTML结构节选: ${primaryHtmlSnippet}`;
  }
  if (primaryJsSnippet) {
    summary += `\n  入口JS关键交互逻辑:\n${primaryJsSnippet}`;
  }
  return summary;
}

function buildPlaywrightGeneratePrompt(params: {
  scenario: GroupScenario;
  activeServices: Array<{
    serviceId: string;
    serviceName: string;
    role: string;
    baseUrl?: string;
    cwd: string;
    uiHints: string;
  }>;
  startUrl: string;
  resolvedInputs: ResolvedScenarioInputs;
  existingRoles: string[];
}): string {
  const { scenario, activeServices, startUrl, resolvedInputs, existingRoles } = params;
  const svcLines = activeServices
    .map(
      (s) =>
        `- 名称="${s.serviceName}" | serviceId="${s.serviceId}" | 角色=${s.role} | 地址=${
          s.baseUrl || '无HTTP端口'
        } | 代码目录=${s.cwd}${s.uiHints ? `\n  UI线索: ${s.uiHints}` : ''}`
    )
    .join('\n');

  const inputsText = formatPromptInputLines(resolvedInputs);

  return [
    `你是 ServiceDeck 的「Playwright 确定性 E2E 测试专家」。`,
    `请根据下方业务测试需求和组内真实服务信息，编写一个**可直接运行的 Playwright ESM 测试文件 (.spec.mjs)**。`,
    `**严格禁止修改任何项目代码文件，也不要用 curl 代替浏览器测试。你只需要输出一个完整的 \`\`\`javascript 代码块！**`,
    ``,
    `## 业务测试需求`,
    scenario.goal,
    inputsText ? `\n## 用户提供的测试账号与参数\n${inputsText}` : '',
    ``,
    `## 组内已启动服务列表`,
    svcLines,
    ``,
    `## 入口页面`,
    `- 默认入口地址 (sd.startUrl): ${startUrl}`,
    existingRoles.length > 0
      ? `- 已录制/缓存的 Playwright storageState 角色: [${existingRoles.join(', ')}]。若测试涉及上述角色，**请优先直接复用已录制的登录态**（用 \`const ctx = await sd.createAuthenticatedContext(browser, '角色名'); const page = await ctx.newPage();\` 或 \`sd.getAuthStatePath('角色名')\`），跳过繁琐登录与验证码；仅当检测到仍停留在登录页（会话过期）时再回退执行表单登录！`
      : `- 暂无缓存 storageState；如业务需要登录，请先在浏览器中完成登录并调用 await sd.saveAuthState(context, '角色名') 持久化身份态`,
    ``,
    `## ServiceDeck 内置 Helper 约定 (必须使用 '../sd-helpers.mjs')`,
    `- \`import { test, expect } from '@playwright/test';\``,
    `- \`import { createSdHelper } from '../sd-helpers.mjs';\``,
    `- \`const sd = createSdHelper();\``,
    `- \`sd.inputs\`：获取用户在分组账号库或场景参数中配置的测试账号/凭据（**严禁把密码/Token 明文写死在脚本里，必须读取 \`sd.inputs["key"]\`**）`,
    `- \`sd.attachMonitors(page)\`：开启页面 Console / Network 报错监控`,
    `- \`sd.urlOf('服务名', '/路径')\`：拼接任意组内服务的 URL（例如 \`sd.urlOf('web-storefront', '/')\`）`,
    `- \`await sd.checkpoint('中文验收节点标题', page, async () => { ... })\`：每个关键业务阶段包裹为一个 checkpoint，执行完会自动截取真实界面截图`,
    `- \`await sd.assertNotOnLoginGate(page)\`：正向业务用例登录后断言已离开登录墙`,
    `- \`await sd.saveAuthState(context, 'buyer')\`：登录成功后保存 Playwright storageState`,
    `- \`await sd.createAuthenticatedContext(browser, 'buyer')\`：直接加载已录制/缓存的角色登录态创建隔离浏览器上下文`,
    ``,
    `## 编写强约束`,
    `1. 必须在真实浏览器中走完完整业务链路，严禁只停留在登录页或空跑。`,
    `2. 必须包含充分的 Playwright 硬断言（\`await expect(...).toBeVisible()\`、\`toContainText(...)\`、\`toHaveURL(...)\` 或监听关键接口 \`page.waitForResponse\` 断言状态码 200/201 与业务字段）。`,
    `3. **禁止调用工具与读取磁盘**：上方已经内联了入口服务的真实 HTML 结构、静态/动态 \`data-testid\`、内置测试账号和关键前端交互逻辑。**严禁执行任何 Shell 命令、严禁遍历或读取文件、严禁自行试跑测试**，请直接根据上方线索一次性输出代码！`,
    `4. 至少包含 2~5 个 \`await sd.checkpoint('...', page, async () => { ... })\` 业务验收节点，让每个关键画面都留存高清截图。`,
    `5. 如果存在跳转其他服务的链接，请直接 \`await page.goto(sd.urlOf('目标服务名', '/'))\`，不要点击 \`target="_blank"\` 打开孤立新标签页。`,
    `6. **安全沙箱约束**：脚本仅允许导入 \`@playwright/test\` 与 \`../sd-helpers.mjs\`，禁止导入 \`fs\`/\`child_process\` 或读取 \`process.env\`（测试参数请通过 \`sd.inputs\` 读取）。`,
    `7. **严格只输出一个 \`\`\`javascript 代码块**，不要包裹额外解释。`,
  ]
    .filter(Boolean)
    .join('\n');
}

function buildPlaywrightHealPrompt(params: {
  scenario: GroupScenario;
  currentSpec: string;
  attempt: number;
  errorOutput: string;
  gateFailureReason?: string;
  evidence: PlaywrightEvidence | null;
  correlatedBackendErrors: CorrelatedServiceError[];
}): string {
  const {
    scenario,
    currentSpec,
    attempt,
    errorOutput,
    gateFailureReason,
    evidence,
    correlatedBackendErrors,
  } = params;

  const netErrs = (evidence?.browserNetworkErrors || []).slice(-8).join('\n');
  const conErrs = (evidence?.browserConsoleErrors || []).slice(-8).join('\n');
  const backErrs = correlatedBackendErrors
    .slice(-8)
    .map((e) => `[${e.serviceName}] ${e.level}: ${e.line}`)
    .join('\n');

  return [
    `你正在执行 ServiceDeck 的「Playwright 脚本自动自愈（第 ${attempt} 次）」。`,
    `上一次运行 Playwright 测试脚本失败，请判断失败原因：`,
    `- **情况 A（脚本/选择器/等待/登录步骤问题）**：直接输出修复后的完整 \`\`\`javascript 测试脚本代码块（严禁削弱或删除业务断言！严禁改用空断言绕过门禁！）。`,
    `- **情况 B（真实业务/后端 Bug，如接口 500、预期业务数据不符、权限越权未被拦截）**：不要强行改脚本掩盖 Bug，严格输出一个 \`\`\`json 代码块：`,
    '```json',
    `{`,
    `  "appBug": true,`,
    `  "expectedBehavior": "按业务需求原本应出现的结果",`,
    `  "actualBehavior": "实际在页面/接口/日志中观察到的错误现象",`,
    `  "failureReason": "一句话概括失败原因",`,
    `  "rootCauseAnalysis": "结合前端报错、接口状态码与后端日志定位根因"`,
    `}`,
    '```',
    ``,
    `## 原始业务需求`,
    scenario.goal,
    ``,
    `## 上一次失败信息`,
    gateFailureReason ? `- 门禁拦截原因: ${gateFailureReason}` : '',
    evidence?.finalPageUrl ? `- 失败时页面 URL: ${evidence.finalPageUrl} (是否在登录墙: ${evidence.finalOnLoginGate ? '是' : '否'})` : '',
    `- Playwright 输出:\n${errorOutput.slice(-2500)}`,
    netErrs ? `- 浏览器失败网络请求:\n${netErrs}` : '',
    conErrs ? `- 浏览器 Console 报错:\n${conErrs}` : '',
    backErrs ? `- 同一时刻后端错误日志:\n${backErrs}` : '',
    ``,
    `## 当前 Playwright 脚本`,
    '```javascript',
    currentSpec,
    '```',
    ``,
    `严禁修改任何业务项目代码、严禁执行 Shell 命令或读取文件！直接一次性输出修复后的 \`\`\`javascript 代码块（情况 A）或 \`\`\`json 故障归因块（情况 B）。`,
  ]
    .filter(Boolean)
    .join('\n');
}

function pruneOldPlaywrightRunDirs(maxKeep = 24): void {
  const runsRoot = path.join(PLAYWRIGHT_WORKSPACE_DIR, '.runs');
  if (!fs.existsSync(runsRoot)) return;
  try {
    const entries = fs
      .readdirSync(runsRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => {
        const full = path.join(runsRoot, e.name);
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(full).mtimeMs;
        } catch {
          // ignore
        }
        return { full, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const old of entries.slice(maxKeep)) {
      try {
        fs.rmSync(old.full, { recursive: true, force: true });
      } catch {
        // ignore active dir
      }
    }
  } catch {
    // ignore
  }
}

async function execPlaywrightSpecOnce(params: {
  playwrightCli: string;
  browserExe: string;
  specSource: string;
  attempt: number;
  run: GroupScenarioRunRecord;
  servicesByName: Record<string, string>;
  servicesById: Record<string, string>;
  startBaseUrl: string;
  startUrl: string;
  inputValues: Record<string, string>;
  headed: boolean;
  onPid: (pid: number | undefined) => void;
  isCancelled: () => boolean;
}): Promise<{
  exitCode: number | null;
  output: string;
  reportStats: PlaywrightJsonReportStats;
  evidence: PlaywrightEvidence | null;
}> {
  const {
    playwrightCli,
    browserExe,
    specSource,
    attempt,
    run,
    servicesByName,
    servicesById,
    startBaseUrl,
    startUrl,
    inputValues,
    headed,
    onPid,
    isCancelled,
  } = params;

  const artifactsDir = path.join(SCENARIO_ARTIFACTS_DIR, run.runId);
  fs.mkdirSync(artifactsDir, { recursive: true });
  pruneOldArtifactDirs();
  pruneOldPlaywrightRunDirs();

  const authDir = path.join(
    PLAYWRIGHT_WORKSPACE_DIR,
    'auth-states',
    run.groupId.replace(/[^a-zA-Z0-9._-]/g, '_')
  );
  fs.mkdirSync(authDir, { recursive: true });

  // Isolated per-run & per-attempt workspace directory prevents concurrent spec/report collisions
  const attemptDir = path.join(PLAYWRIGHT_WORKSPACE_DIR, '.runs', run.runId, `attempt-${attempt}`);
  const isolatedSpecsDir = path.join(attemptDir, 'specs');
  fs.mkdirSync(isolatedSpecsDir, { recursive: true });

  const localHelpersFile = path.join(attemptDir, 'sd-helpers.mjs');
  const isolatedSpecFile = path.join(isolatedSpecsDir, 'scenario.spec.mjs');
  const contextFile = path.join(attemptDir, 'context.json');
  const evidenceFile = path.join(attemptDir, 'evidence.json');
  const reportJsonFile = path.join(attemptDir, 'pw-report.json');
  const stepsJsonFile = path.join(attemptDir, 'pw-steps.json');
  const configFile = path.join(attemptDir, 'playwright.config.mjs');
  const reporterModulePath = path.join(PLAYWRIGHT_WORKSPACE_DIR, 'sd-reporter.mjs');
  const registerModulePath = path.join(PLAYWRIGHT_WORKSPACE_DIR, 'sd-register.mjs');

  fs.writeFileSync(localHelpersFile, SD_HELPERS_SOURCE, 'utf-8');
  fs.writeFileSync(isolatedSpecFile, specSource, 'utf-8');

  fs.writeFileSync(
    contextFile,
    JSON.stringify(
      {
        runId: run.runId,
        groupId: run.groupId,
        scenarioId: run.scenarioId,
        artifactsDir,
        evidenceFile,
        authDir,
        servicesByName,
        servicesById,
        startBaseUrl,
        startUrl,
        inputs: inputValues,
      },
      null,
      2
    ),
    'utf-8'
  );

  const pwConfigSource = `import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: ${JSON.stringify(isolatedSpecsDir)},
  timeout: 60000,
  expect: { timeout: 10000 },
  retries: 0,
  workers: 1,
  fullyParallel: false,
  outputDir: ${JSON.stringify(path.join(attemptDir, 'test-results'))},
  reporter: [
    [${JSON.stringify(reporterModulePath)}, { outputFile: ${JSON.stringify(stepsJsonFile)} }],
    ['json', { outputFile: ${JSON.stringify(reportJsonFile)} }],
    ['line'],
  ],
  use: {
    headless: process.env.SERVICEDECK_HEADED !== '1',
    viewport: { width: 1280, height: 800 },
    actionTimeout: 12000,
    navigationTimeout: 20000,
    launchOptions: {
      executablePath: ${JSON.stringify(browserExe)},
      args: ['--no-first-run', '--no-default-browser-check'],
    },
  },
});
`;
  fs.writeFileSync(configFile, pwConfigSource, 'utf-8');

  const env = buildIsolatedPlaywrightEnv({
    SERVICEDECK_PW_CONTEXT_FILE: contextFile,
    SERVICEDECK_HEADED: headed ? '1' : '0',
    SERVICEDECK_BROWSER_EXE: browserExe,
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
    FORCE_COLOR: '0',
  });

  const registerImportArg = `--import=${pathToFileURL(registerModulePath).href}`;
  let output = '';
  const exitCode = await new Promise<number | null>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [registerImportArg, playwrightCli, 'test', 'scenario.spec.mjs', `--config=${configFile}`],
      {
        cwd: attemptDir,
        env,
        windowsHide: !headed,
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    onPid(child.pid);

    child.stdout?.on('data', (d) => {
      output += String(d);
      if (output.length > 48_000) output = output.slice(-48_000);
    });
    child.stderr?.on('data', (d) => {
      output += String(d);
      if (output.length > 48_000) output = output.slice(-48_000);
    });

    const timeoutHandle = setTimeout(() => {
      if (child.pid) void terminateProcessTreeVerified([child.pid], 3000);
      reject(new Error('Playwright 测试执行超时 (120s)'));
    }, 120_000);

    const cancelInterval = setInterval(() => {
      if (isCancelled()) {
        clearInterval(cancelInterval);
        clearTimeout(timeoutHandle);
        if (child.pid) void terminateProcessTreeVerified([child.pid], 3000);
        reject(new Error('已手动终止场景测试'));
      }
    }, 250);

    child.on('error', (err) => {
      clearInterval(cancelInterval);
      clearTimeout(timeoutHandle);
      onPid(undefined);
      reject(new Error(`启动 Playwright 进程失败: ${err.message}`));
    });
    child.on('close', (code) => {
      clearInterval(cancelInterval);
      clearTimeout(timeoutHandle);
      onPid(undefined);
      resolve(code);
    });
  });

  const reportStats = parsePlaywrightJsonReport(reportJsonFile, stepsJsonFile);
  let evidence: PlaywrightEvidence | null = null;
  if (fs.existsSync(evidenceFile)) {
    try {
      evidence = JSON.parse(fs.readFileSync(evidenceFile, 'utf-8')) as PlaywrightEvidence;
    } catch {
      evidence = null;
    }
  }

  return { exitCode, output, reportStats, evidence };
}

export interface RunPlaywrightGroupParams {
  run: GroupScenarioRunRecord;
  config: AppConfig;
  group?: import('../shared/types.js').ServiceGroup;
  scenario: GroupScenario;
  serviceMap: Map<string, ServiceConfig>;
  inferRole: (svc: ServiceConfig) => string;
  startServiceId?: string;
  startUrl: string;
  inputValues: Record<string, string>;
  headed: boolean;
  replayOnly: boolean;
  specOverride?: string;
  provider?: AiCliProviderId;
  appendLog: (line: string) => void;
  emit: () => void;
  collectCorrelatedErrors: () => CorrelatedServiceError[];
  onChildPid: (pid: number | undefined) => void;
  isCancelled: () => boolean;
}

export async function runPlaywrightGroupScenario(params: RunPlaywrightGroupParams): Promise<void> {
  const {
    run,
    config,
    group,
    scenario,
    serviceMap,
    inferRole,
    startServiceId,
    startUrl,
    inputValues,
    headed,
    replayOnly,
    specOverride,
    provider,
    appendLog,
    emit,
    collectCorrelatedErrors,
    onChildPid,
    isCancelled,
  } = params;

  const browserExe = findLocalBrowserExecutable();
  if (!browserExe) {
    throw new Error('未在本机找到 Microsoft Edge 或 Google Chrome 浏览器');
  }

  run.phaseLabel = '正在初始化 Playwright 确定性测试引擎...';
  emit();
  const playwrightCli = await ensurePlaywrightWorkspace(config, appendLog, isCancelled);

  const servicesByName: Record<string, string> = {};
  const servicesById: Record<string, string> = {};
  for (const ep of run.activeServices) {
    if (ep.baseUrl) {
      servicesByName[ep.serviceName] = ep.baseUrl;
      servicesById[ep.serviceId] = ep.baseUrl;
    }
  }

  const startBaseUrl =
    (startServiceId && servicesById[startServiceId]) ||
    run.activeServices.find((ep) => {
      const svc = serviceMap.get(ep.serviceId);
      return svc && inferRole(svc) !== 'backend' && ep.baseUrl;
    })?.baseUrl ||
    run.activeServices.find((ep) => ep.baseUrl)?.baseUrl ||
    '';

  const resolvedStartUrl = startBaseUrl
    ? resolveTargetUrl(startUrl || '/', startBaseUrl)
    : startUrl || '/';

  const authDir = path.join(
    PLAYWRIGHT_WORKSPACE_DIR,
    'auth-states',
    run.groupId.replace(/[^a-zA-Z0-9._-]/g, '_')
  );
  const existingRoles = fs.existsSync(authDir)
    ? fs
        .readdirSync(authDir)
        .filter((f) => f.endsWith('.json'))
        .map((f) => f.replace(/\.json$/i, ''))
    : [];

  const aiCfg = withFastSingleShotAiCfg(getEffectiveAiCliConfig(config, provider));
  const aiTimeoutMs = Math.max(180_000, (aiCfg.timeoutSec || 180) * 1000);
  const resolvedInputs = resolveEffectiveScenarioInputs({
    group,
    scenario,
    runtimeOverrides: inputValues,
  });

  let currentSpec = (specOverride || scenario.playwrightSpec || '').trim();

  // Step 1: Generate Playwright spec via AI if not replaying an existing spec
  if (!replayOnly) {
    const cpGen: GroupScenarioCheckpoint = {
      id: `cp-pw-gen-${Date.now()}`,
      title: 'AI 生成 Playwright 确定性测试脚本（含硬断言与登录态处理）',
      status: 'running',
    };
    run.checkpoints.push(cpGen);
    run.phaseLabel = 'AI 正在根据前端上下文生成 Playwright 测试脚本...';
    emit();
    const genStart = Date.now();

    const activeMeta = run.activeServices.map((ep) => {
      const svc = serviceMap.get(ep.serviceId);
      const isPrimary = Boolean(startServiceId && ep.serviceId === startServiceId);
      return {
        serviceId: ep.serviceId,
        serviceName: ep.serviceName,
        role: svc ? inferRole(svc) : 'service',
        baseUrl: ep.baseUrl,
        cwd: svc?.cwd || '',
        uiHints: svc ? collectFrontendUiHints(svc, isPrimary) : '',
      };
    });

    const genPrompt = buildPlaywrightGeneratePrompt({
      scenario,
      activeServices: activeMeta,
      startUrl: resolvedStartUrl,
      resolvedInputs,
      existingRoles,
    });

    const primaryCwd =
      (startServiceId && serviceMap.get(startServiceId)?.cwd) ||
      activeMeta.find((a) => a.cwd)?.cwd ||
      process.cwd();

    const aiRes = await invokeAiCli({
      aiCfg,
      prompt: genPrompt,
      cwd: primaryCwd,
      timeoutMs: aiTimeoutMs,
      isCancelled,
    });
    run.cliUsed = aiRes.cliUsed;
    if (!aiRes.ok) {
      const errMsg = aiRes.error || 'AI CLI 调用失败';
      const tail = aiRes.output.trim().slice(-800);
      if (tail) {
        appendLog(`[Playwright] AI CLI 失败/超时前输出片段:\n${tail}`);
      }
      cpGen.status = 'failed';
      cpGen.durationMs = Date.now() - genStart;
      cpGen.detail = tail ? `${errMsg}\n${tail.slice(-300)}` : errMsg;
      emit();
      throw new Error(errMsg);
    }

    const extracted = extractPlaywrightSpecFromOutput(aiRes.output);
    if (!extracted) {
      cpGen.status = 'failed';
      cpGen.durationMs = Date.now() - genStart;
      cpGen.detail = 'AI CLI 未返回有效的 Playwright .spec.mjs 代码块';
      emit();
      throw new Error('AI CLI 未返回有效的 Playwright .spec.mjs 代码块');
    }
    currentSpec = extracted;
    const preCheck = validatePlaywrightSpec(currentSpec);
    cpGen.status = preCheck.ok ? 'passed' : 'failed';
    cpGen.durationMs = Date.now() - genStart;
    cpGen.detail = preCheck.ok
      ? `已生成 Playwright 脚本（含 ${preCheck.assertionCount} 条 expect 断言），入口 ${resolvedStartUrl}`
      : preCheck.error;
    appendLog(`[Playwright] 生成脚本完成（expect 断言数: ${preCheck.assertionCount}）`);
    emit();
  } else {
    if (!currentSpec) {
      throw new Error('当前场景尚未保存 Playwright 确定性脚本，请先运行「AI 生成 + 确定性测试」');
    }
    appendLog(`[Playwright] ▶ 0-Token 确定性脚本回归模式（跳过 AI 生成）`);
  }

  // Step 2: Execute Playwright script (+ Self-Heal up to 2 attempts in playwright_ai mode)
  const maxAttempts = replayOnly ? 1 : 3;
  let healAttempts = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (isCancelled()) throw new Error('已手动终止场景测试');

    run.playwrightSpec = currentSpec;
    const specValidation = validatePlaywrightSpec(currentSpec);
    run.playwrightAssertionsCount = specValidation.assertionCount;
    run.playwrightHealAttempts = healAttempts;

    let exitCode: number | null = null;
    let pwOutput = '';
    let reportStats: PlaywrightJsonReportStats = {
      passed: 0,
      failed: 0,
      skipped: 0,
      executedAssertions: 0,
      errorMessages: [],
    };
    let evidence: PlaywrightEvidence | null = null;

    if (specValidation.ok) {
      run.phaseLabel =
        attempt === 1
          ? `正在执行 Playwright 确定性测试（静态识别 ${specValidation.assertionCount} 条断言）...`
          : `正在执行自愈后的 Playwright 测试（第 ${attempt - 1} 次自愈）...`;
      appendLog(`[Playwright] ▶ 运行隔离用例 (${run.runId}/attempt-${attempt}, ${attempt}/${maxAttempts})...`);
      emit();

      const execRes = await execPlaywrightSpecOnce({
        playwrightCli,
        browserExe,
        specSource: currentSpec,
        attempt,
        run,
        servicesByName,
        servicesById,
        startBaseUrl,
        startUrl: resolvedStartUrl,
        inputValues: resolvedInputs.values,
        headed,
        onPid: onChildPid,
        isCancelled,
      });
      exitCode = execRes.exitCode;
      pwOutput = execRes.output;
      reportStats = execRes.reportStats;
      evidence = execRes.evidence;
      run.playwrightAssertionsCount = reportStats.executedAssertions;
    } else {
      pwOutput = specValidation.error || '脚本静态门禁校验失败';
      run.playwrightAssertionsCount = 0;
    }

    // Merge evidence into run record
    const correlatedErrors = collectCorrelatedErrors();
    run.correlatedBackendErrors = correlatedErrors;
    if (evidence) {
      run.browserConsoleErrors = [...evidence.browserConsoleErrors];
      run.browserNetworkErrors = [...evidence.browserNetworkErrors];
      run.authStateRoles = [...evidence.authStateRoles];
      // Replace attempt screenshots & checkpoints (keep initial env bringup + gen checkpoints)
      const prefixCps = run.checkpoints.filter(
        (c) => c.id === 'cp-env-bringup' || c.id.startsWith('cp-pw-gen-') || c.id.startsWith('cp-pw-heal-')
      );
      const pwCps: GroupScenarioCheckpoint[] = evidence.checkpoints.map((c) => ({
        id: c.id,
        title: c.title,
        status: c.status,
        detail: c.detail,
        screenshotUrl: c.screenshotUrl,
        screenshotLabel: c.screenshotLabel,
        durationMs: c.durationMs,
      }));
      run.checkpoints = [...prefixCps, ...pwCps];
      const shots: BrowserScreenshotArtifact[] = evidence.screenshots.map((s) => ({
        label: s.label,
        url: s.url,
        ts: s.ts,
        pageUrl: s.pageUrl,
      }));
      run.screenshots = shots;
    }

    if (pwOutput.trim()) {
      appendLog(pwOutput.trim().slice(-2400));
    }

    const gate = evaluatePlaywrightHardGates({
      goal: scenario.goal,
      expectedOutcome: scenario.expectedOutcome,
      specValidation,
      exitCode,
      reportStats,
      evidence,
      correlatedBackendErrors: correlatedErrors,
    });

    if (gate.passed) {
      run.status = 'passed';
      run.phaseLabel = 'Playwright 确定性验收通过';
      const roleSuffix =
        run.authStateRoles && run.authStateRoles.length > 0
          ? `，已缓存角色登录态 [${run.authStateRoles.join(', ')}]`
          : '';
      run.summary = `Playwright 确定性测试全部通过（执行 ${reportStats.passed} 个用例，运行期实测通过 ${reportStats.executedAssertions} 条硬断言，留存 ${run.screenshots.length} 张真实截图${roleSuffix}${
        healAttempts > 0 ? `，自动自愈 ${healAttempts} 次` : ''
      }）。`;
      run.finishedAt = Date.now();
      run.durationMs = run.finishedAt - run.startedAt;
      appendLog(`✓ ${run.summary}`);
      emit();
      return;
    }

    appendLog(`✖ Attempt ${attempt} 未通过门禁：${gate.failureReason}`);

    // If replayOnly or last attempt, finalize failure
    if (replayOnly || attempt >= maxAttempts) {
      run.status = 'failed';
      run.phaseLabel = 'Playwright 确定性断言未通过';
      run.failureReason = gate.failureReason || 'Playwright 断言未通过';
      run.expectedBehavior = `满足业务需求并通过全部 Playwright 硬断言：${scenario.goal}`;
      run.actualBehavior = gate.failureReason || pwOutput.slice(-600);
      const backendHint =
        correlatedErrors.length > 0
          ? `\n关联后端异常日志：\n${correlatedErrors
              .slice(-4)
              .map((e) => `[${e.serviceName}] ${e.line}`)
              .join('\n')}`
          : '';
      run.rootCauseAnalysis = `${run.failureReason}${backendHint}`;
      run.error = run.failureReason;
      run.finishedAt = Date.now();
      run.durationMs = run.finishedAt - run.startedAt;
      emit();
      return;
    }

    // Attempt Self-Healing via AI CLI
    healAttempts++;
    const cpHeal: GroupScenarioCheckpoint = {
      id: `cp-pw-heal-${healAttempts}-${Date.now()}`,
      title: `AI 分析失败原因并自愈脚本（第 ${healAttempts} 次）`,
      status: 'running',
      detail: gate.failureReason,
    };
    run.checkpoints.push(cpHeal);
    run.phaseLabel = `Playwright 失败，AI 正在自愈脚本（第 ${healAttempts} 次）...`;
    emit();
    const healStart = Date.now();

    const healPrompt = buildPlaywrightHealPrompt({
      scenario,
      currentSpec,
      attempt: healAttempts,
      errorOutput: pwOutput,
      gateFailureReason: gate.failureReason,
      evidence,
      correlatedBackendErrors: correlatedErrors,
    });

    const primaryCwd =
      (startServiceId && serviceMap.get(startServiceId)?.cwd) ||
      Array.from(serviceMap.values())[0]?.cwd ||
      process.cwd();

    const healRes = await invokeAiCli({
      aiCfg,
      prompt: healPrompt,
      cwd: primaryCwd,
      timeoutMs: aiTimeoutMs,
      isCancelled,
    });
    run.cliUsed = healRes.cliUsed;

    if (!healRes.ok) {
      const tail = healRes.output.trim().slice(-600);
      if (tail) {
        appendLog(`[Playwright] AI 自愈失败/超时输出片段:\n${tail}`);
      }
      cpHeal.status = 'failed';
      cpHeal.durationMs = Date.now() - healStart;
      cpHeal.detail = healRes.error || 'AI 自愈调用失败';
      run.status = 'failed';
      run.phaseLabel = 'Playwright 测试未通过';
      run.failureReason = gate.failureReason || healRes.error || '测试未通过';
      run.actualBehavior = run.failureReason;
      run.error = run.failureReason;
      run.finishedAt = Date.now();
      run.durationMs = run.finishedAt - run.startedAt;
      emit();
      return;
    }

    // Check if AI diagnosed a genuine application bug instead of a script bug
    const diagJson = extractLastJsonObject(healRes.output);
    if (diagJson && diagJson.appBug === true) {
      cpHeal.status = 'failed';
      cpHeal.durationMs = Date.now() - healStart;
      cpHeal.detail = '确认系应用/后端缺陷（非测试脚本问题），停止自愈并输出根因定位';
      run.status = 'failed';
      run.phaseLabel = '已定位到应用业务缺陷';
      run.expectedBehavior =
        typeof diagJson.expectedBehavior === 'string'
          ? diagJson.expectedBehavior
          : `满足需求：${scenario.goal}`;
      run.actualBehavior =
        typeof diagJson.actualBehavior === 'string'
          ? diagJson.actualBehavior
          : gate.failureReason || '断言失败';
      run.failureReason =
        typeof diagJson.failureReason === 'string' && diagJson.failureReason.trim()
          ? diagJson.failureReason.trim()
          : gate.failureReason || '检测到应用功能缺陷';
      run.rootCauseAnalysis =
        typeof diagJson.rootCauseAnalysis === 'string' && diagJson.rootCauseAnalysis.trim()
          ? diagJson.rootCauseAnalysis.trim()
          : run.failureReason;
      run.error = run.failureReason;
      run.finishedAt = Date.now();
      run.durationMs = run.finishedAt - run.startedAt;
      appendLog(`✖ 确诊为应用缺陷：${run.failureReason}`);
      emit();
      return;
    }

    const healedSpec = extractPlaywrightSpecFromOutput(healRes.output);
    if (!healedSpec) {
      cpHeal.status = 'failed';
      cpHeal.durationMs = Date.now() - healStart;
      cpHeal.detail = 'AI 未返回可解析的修复脚本';
      run.status = 'failed';
      run.phaseLabel = 'Playwright 测试未通过';
      run.failureReason = gate.failureReason || 'Playwright 脚本自愈失败';
      run.actualBehavior = run.failureReason;
      run.error = run.failureReason;
      run.finishedAt = Date.now();
      run.durationMs = run.finishedAt - run.startedAt;
      emit();
      return;
    }

    currentSpec = healedSpec;
    cpHeal.status = 'passed';
    cpHeal.durationMs = Date.now() - healStart;
    cpHeal.detail = '已更新 Playwright 测试脚本，准备重新执行验证';
    appendLog(`[Playwright] 🔧 第 ${healAttempts} 次脚本自愈完成，重新执行...`);
    emit();
  }
}

export function pickSmartDefaultStartService<
  T extends { serviceId: string; serviceName: string; needed: boolean; role?: string }
>(goal: string, servicesPlan: T[]): T | undefined {
  const neededFronts = servicesPlan.filter(
    (s) => s.needed && (s.role === 'admin' || s.role === 'frontend' || s.role === 'h5')
  );
  if (neededFronts.length === 0) {
    return servicesPlan.find((s) => s.needed) || servicesPlan[0];
  }
  const g = (goal || '').toLowerCase();
  const wantsOps = /(运维|监控|混沌|chaos|ops|monitor|故障注入)/i.test(g);
  const wantsBuyer = /(买家|商城|下单|购物车|商品|用户端|客户|store|shop|h5|buyer|cart|checkout)/i.test(g);
  const wantsAdmin = /(管理端|管理后台|运营|风控|审核|审批|rbac|admin|console|后台登录)/i.test(g);

  if (wantsOps && !wantsBuyer) {
    const opsHit = neededFronts.find((s) => /(ops|monitor|chaos|运维|监控)/i.test(s.serviceName));
    if (opsHit) return opsHit;
  }
  if (wantsBuyer && !wantsAdmin) {
    const buyerHit =
      neededFronts.find((s) => /(store|shop|mall|h5|client|buyer|web-app|front)/i.test(s.serviceName)) ||
      neededFronts.find((s) => s.role !== 'admin' && !/(ops|monitor|admin)/i.test(s.serviceName));
    if (buyerHit) return buyerHit;
  }
  if (wantsAdmin && !wantsBuyer) {
    const adminHit = neededFronts.find(
      (s) => s.role === 'admin' || /(admin|manage|console|后台)/i.test(s.serviceName)
    );
    if (adminHit) return adminHit;
  }
  // Default: prefer non-admin customer-facing storefront/frontend over admin/ops when ambiguous
  return (
    neededFronts.find(
      (s) => s.role !== 'admin' && !/(ops|monitor|chaos|admin)/i.test(s.serviceName)
    ) || neededFronts[0]
  );
}
