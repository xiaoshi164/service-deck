use crate::ai_cli::{get_effective_ai_cli_config, invoke_ai_cli};
use crate::browser_runner::{
    artifacts_root_dir, find_local_browser_executable, resolve_target_url,
};
use crate::group_scenario_runner::{ActiveGroupRunCtrl, GroupScenarioRunner};
use crate::models::{
    now_ms, AiCliConfig, AiCliProviderId, AppConfig, BrowserScreenshotArtifact,
    CorrelatedServiceError, GroupScenario, GroupScenarioCheckpoint, GroupScenarioRunRecord,
    ServiceConfig, ServiceGroup,
};
use crate::playwright_auth_vault::{format_prompt_input_lines, resolve_effective_scenario_inputs};
use crate::port_manager::{hide_window, terminate_process_tree_verified};
use crate::storage::data_dir;
use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::Ordering;
use std::sync::OnceLock;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

pub(crate) const SD_HELPERS_SOURCE: &str = r###"import crypto from 'node:crypto';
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
      throw new Error(`未找到服务地址: ${serviceNameOrId}`);
    }
    const cleanBase = base.replace(/\/+$/, '');
    const p = String(relPath || '/').trim();
    if (/^https?:\/\//i.test(p)) return p;
    return p.startsWith('/') ? `${cleanBase}${p}` : `${cleanBase}/${p}`;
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
          evidence.browserNetworkErrors.push(`SandboxBlocked: ${rawUrl.slice(0, 240)}`);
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
        evidence.browserConsoleErrors.push(`Uncaught: ${String(err?.message || err).slice(0, 500)}`);
        flush();
      }
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error' && evidence.browserConsoleErrors.length < 50) {
        evidence.browserConsoleErrors.push(`console.error: ${msg.text().slice(0, 500)}`);
        flush();
      }
    });
    page.on('response', (resp) => {
      const status = resp.status();
      const url = resp.url();
      const method = resp.request().method();
      if (status >= 400 && !url.endsWith('/favicon.ico') && evidence.browserNetworkErrors.length < 50) {
        evidence.browserNetworkErrors.push(`HTTP ${status} ${method} ${url.slice(0, 300)}`);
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
        evidence.browserNetworkErrors.push(`NetworkFailed: ${errText} ${req.url().slice(0, 240)}`);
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
        const hasLoginText = /(登录|sign\s*in|log\s*in|管理员.*账号|用户名.*密码|请输入密码)/i.test(bodyText);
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
    const fileName = `shot-${shotSeq++}-${Date.now()}.png`;
    const fullPath = path.join(ctx.artifactsDir, fileName);
    const buf = await page.screenshot({ path: fullPath, fullPage: false });
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const gate = await inspectLoginGate(page);
    const item = {
      label: String(label || `界面截图 #${shotSeq - 1}`).trim(),
      fileName,
      url: `/api/scenarios/artifacts/${encodeURIComponent(ctx.runId)}/${encodeURIComponent(fileName)}`,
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
    const cpId = `cp-pw-${cpSeq++}-${Date.now()}`;
    const startedAt = Date.now();
    const record = {
      id: cpId,
      title: String(title || `验收步骤 ${cpSeq - 1}`).trim(),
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
          const s = await shot(page, `✓ ${record.title}`);
          if (s) {
            record.screenshotUrl = s.url;
            record.screenshotLabel = s.label;
            record.onLoginGate = s.onLoginGate;
            record.detail = s.pageUrl ? `页面: ${s.pageUrl}` : undefined;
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
            const s = await shot(page, `✕ 失败现场 · ${record.title}`);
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
        message || `页面仍停留在权限/登录页 (${gate.url})，未成功进入目标业务界面`
      );
    }
  }

  async function saveAuthState(context, role = 'default') {
    const safe = safeRoleName(role);
    fs.mkdirSync(ctx.authDir, { recursive: true });
    const filePath = path.join(ctx.authDir, `${safe}.json`);
    await context.storageState({ path: filePath });
    if (!evidence.authStateRoles.includes(safe)) {
      evidence.authStateRoles.push(safe);
      flush();
    }
    return filePath;
  }

  function getAuthStatePath(role = 'default') {
    const safe = safeRoleName(role);
    const filePath = path.join(ctx.authDir, `${safe}.json`);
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
"###;

pub(crate) const SD_REPORTER_SOURCE: &str = r###"import fs from 'node:fs';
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
"###;

pub(crate) const SD_LOADER_HOOKS_SOURCE: &str = r###"export async function resolve(specifier, context, nextResolve) {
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
      throw new Error(`[ServiceDeck Sandbox] 禁止测试脚本导入未授权模块: ${specifier}`);
    }
  }
  return nextResolve(specifier, context);
}
"###;

pub(crate) const SD_REGISTER_SOURCE: &str = r###"import { register } from 'node:module';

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
        throw new Error(`[ServiceDeck Sandbox] 禁止测试脚本调用受限接口 process.${prop}`);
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
        throw new Error(`[ServiceDeck Sandbox] 禁止测试脚本请求非本机回环地址: ${parsed.href}`);
      }
    }
    return origFetch.call(this, input, init);
  };
}
"###;

const SAFE_CHILD_ENV_KEYS: &[&str] = &[
    "PATH",
    "SystemRoot",
    "WINDIR",
    "COMSPEC",
    "PATHEXT",
    "TEMP",
    "TMP",
    "TMPDIR",
    "USERPROFILE",
    "LOCALAPPDATA",
    "APPDATA",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "COMMONPROGRAMFILES",
    "PROGRAMDATA",
    "HOME",
    "LANG",
    "LC_ALL",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "XDG_RUNTIME_DIR",
];

fn path_to_file_url(path: &Path) -> String {
    let raw = path.to_string_lossy();
    let stripped = raw.strip_prefix(r"\\?\").unwrap_or(&raw);
    let normalized = stripped.replace('\\', "/");
    let encoded = normalized
        .replace('%', "%25")
        .replace(' ', "%20")
        .replace('#', "%23")
        .replace('?', "%3F");
    if encoded.starts_with('/') {
        format!("file://{}", encoded)
    } else {
        format!("file:///{}", encoded)
    }
}

pub(crate) fn playwright_workspace_dir() -> PathBuf {
    data_dir().join("playwright-workspace")
}

#[derive(Debug, Clone)]
pub(crate) struct PlaywrightSpecValidation {
    pub ok: bool,
    pub assertion_count: usize,
    pub error: Option<String>,
}

fn strip_js_comments(source: &str) -> String {
    static BLOCK_RE: OnceLock<Regex> = OnceLock::new();
    static LINE_RE: OnceLock<Regex> = OnceLock::new();
    let block_re = BLOCK_RE.get_or_init(|| Regex::new(r"(?s)/\*.*?\*/").unwrap());
    let line_re = LINE_RE.get_or_init(|| Regex::new(r"(?m)(^|[^:\\])//.*$").unwrap());
    let no_block = block_re.replace_all(source, "");
    line_re.replace_all(&no_block, "$1").to_string()
}

pub(crate) fn validate_playwright_spec(spec_source: &str) -> PlaywrightSpecValidation {
    let trimmed = spec_source.trim();
    if trimmed.is_empty() {
        return PlaywrightSpecValidation {
            ok: false,
            assertion_count: 0,
            error: Some("Playwright 测试脚本为空".into()),
        };
    }
    let clean = strip_js_comments(trimmed);
    static IMPORT_RE: OnceLock<Regex> = OnceLock::new();
    static DYN_RE: OnceLock<Regex> = OnceLock::new();
    static EVAL_RE: OnceLock<Regex> = OnceLock::new();
    static HOST_RE: OnceLock<Regex> = OnceLock::new();
    static TEST_RE: OnceLock<Regex> = OnceLock::new();
    static EXPECT_RE: OnceLock<Regex> = OnceLock::new();
    static TAUT_RE: OnceLock<Regex> = OnceLock::new();

    let import_re = IMPORT_RE.get_or_init(|| {
        Regex::new(r#"\b(?:import|export)\s+(?:[\s\S]*?\bfrom\s*)?['"]([^'"]+)['"]"#).unwrap()
    });
    let dyn_re = DYN_RE.get_or_init(|| Regex::new(r"\b(?:require|import)\s*\(").unwrap());
    let eval_re = EVAL_RE.get_or_init(|| Regex::new(r"\b(?:eval|Function)\s*\(").unwrap());
    let host_re = HOST_RE.get_or_init(|| {
        Regex::new(r"\bchild_process\b|\bprocess\s*\.\s*(?:env|binding|dlopen|getBuiltinModule|_linkedBinding|kill|exit|mainModule|chdir)\b|\b(?:process|globalThis)\s*\[").unwrap()
    });
    let test_re = TEST_RE.get_or_init(|| Regex::new(r"\btest\s*\(").unwrap());
    let expect_re = EXPECT_RE.get_or_init(|| Regex::new(r"\bexpect(?:\.soft)?\s*\(").unwrap());
    let taut_re = TAUT_RE.get_or_init(|| {
        Regex::new(r#"\bexpect(?:\.soft)?\s*\(\s*(?:true|false|null|undefined|\d+|'[^']*'|"[^"]*"|`[^`$]*`|\{\s*\}|\[\s*\])\s*\)\s*\.\s*(?:not\s*\.\s*)?(?:toBe|toEqual|toStrictEqual|toBeTruthy|toBeFalsy|toBeDefined|toBeUndefined|toBeNull)\s*\("#).unwrap()
    });

    for caps in import_re.captures_iter(&clean) {
        if let Some(m) = caps.get(1) {
            let spec_mod = m.as_str().trim();
            if !matches!(
                spec_mod,
                "@playwright/test" | "../sd-helpers.mjs" | "./sd-helpers.mjs"
            ) {
                return PlaywrightSpecValidation {
                    ok: false,
                    assertion_count: 0,
                    error: Some(format!(
                        "安全门禁拦截：Playwright 测试脚本仅允许导入 @playwright/test 与 ../sd-helpers.mjs（禁止导入 \"{}\"）",
                        spec_mod
                    )),
                };
            }
        }
    }
    if dyn_re.is_match(&clean) {
        return PlaywrightSpecValidation {
            ok: false,
            assertion_count: 0,
            error: Some("安全门禁拦截：测试脚本禁止使用动态 import(...) 或 require(...)".into()),
        };
    }
    if eval_re.is_match(&clean) {
        return PlaywrightSpecValidation {
            ok: false,
            assertion_count: 0,
            error: Some("安全门禁拦截：测试脚本禁止使用 eval 或 Function 动态执行代码".into()),
        };
    }
    if host_re.is_match(&clean) {
        return PlaywrightSpecValidation {
            ok: false,
            assertion_count: 0,
            error: Some("安全门禁拦截：测试脚本禁止直接访问宿主环境变量或系统进程接口（测试参数请通过 sd.inputs 读取）".into()),
        };
    }

    if !test_re.is_match(&clean) {
        return PlaywrightSpecValidation {
            ok: false,
            assertion_count: 0,
            error: Some("Playwright 脚本缺少 test(...) 用例定义".into()),
        };
    }
    if taut_re.is_match(&clean) {
        return PlaywrightSpecValidation {
            ok: false,
            assertion_count: 0,
            error: Some(
                "Playwright 脚本包含恒真伪断言（如 expect(true).toBe(true)），硬门禁拒绝伪断言"
                    .into(),
            ),
        };
    }
    let meaningful = expect_re.find_iter(&clean).count();
    if meaningful < 1 {
        return PlaywrightSpecValidation {
            ok: false,
            assertion_count: 0,
            error: Some(
                "Playwright 脚本缺少有效的 expect(...) 业务断言（硬门禁拒绝无断言脚本）".into(),
            ),
        };
    }
    PlaywrightSpecValidation {
        ok: true,
        assertion_count: meaningful,
        error: None,
    }
}

pub(crate) fn extract_last_json_object(raw: &str) -> Option<Value> {
    static FENCE_RE: OnceLock<Regex> = OnceLock::new();
    let re = FENCE_RE.get_or_init(|| Regex::new(r"(?is)```(?:json)?\s*([\s\S]*?)```").unwrap());
    let mut fenced: Vec<String> = Vec::new();
    for caps in re.captures_iter(raw) {
        if let Some(m) = caps.get(1) {
            fenced.push(m.as_str().trim().to_string());
        }
    }
    for cand in fenced.into_iter().rev() {
        if let Ok(v) = serde_json::from_str::<Value>(&cand) {
            if v.is_object() {
                return Some(v);
            }
        }
    }
    if let (Some(first), Some(last)) = (raw.find('{'), raw.rfind('}')) {
        if last > first {
            if let Ok(v) = serde_json::from_str::<Value>(&raw[first..=last]) {
                if v.is_object() {
                    return Some(v);
                }
            }
        }
    }
    None
}

pub(crate) fn extract_playwright_spec_from_output(raw: &str) -> Option<String> {
    static CODE_RE: OnceLock<Regex> = OnceLock::new();
    static TEST_RE: OnceLock<Regex> = OnceLock::new();
    let code_re = CODE_RE.get_or_init(|| {
        Regex::new(r"(?is)```(?:javascript|js|mjs|typescript|ts)?\s*([\s\S]*?)```").unwrap()
    });
    let test_re = TEST_RE.get_or_init(|| Regex::new(r"\btest\s*\(").unwrap());

    let mut blocks: Vec<String> = Vec::new();
    for caps in code_re.captures_iter(raw) {
        if let Some(m) = caps.get(1) {
            blocks.push(m.as_str().trim().to_string());
        }
    }
    for block in blocks.into_iter().rev() {
        if block.contains("@playwright/test") || test_re.is_match(&block) {
            return Some(block);
        }
    }
    if raw.contains("@playwright/test") && test_re.is_match(raw) {
        return Some(raw.trim().to_string());
    }
    None
}

fn strip_negated_error_clauses(goal: &str) -> String {
    static NEG_CLAUSE_RE: OnceLock<Regex> = OnceLock::new();
    let re = NEG_CLAUSE_RE.get_or_init(|| {
        Regex::new(
            r"(?i)(?:且|并|并且|同时)?\s*(?:无|没有|不|未|勿|零|避免|防止|不应有|不能有|不出现|未出现|确保无|保证无|without|no)\s*(?:任何\s*)?(?:页面\s*|接口\s*|后端\s*|前端\s*|服务端\s*|控制台\s*|核心列表接口\s*|列表接口\s*)*(?:http\s*)?(?:5\d\d|4\d\d|报错|错误|异常|失败|故障|崩溃|白屏|拦截|拒绝|error|errors|failure|failures|fault|exception)+(?:\s*(?:或|和|及|、|/|or|and)\s*(?:5\d\d|4\d\d|报错|错误|异常|失败|故障|崩溃|error|errors|failure|failures))*",
        )
        .unwrap()
    });
    re.replace_all(goal, " ").to_string()
}

pub(crate) fn is_negative_auth_goal(goal: &str, expected_outcome: Option<&str>) -> bool {
    if matches!(expected_outcome, Some("positive") | Some("fault_injection")) {
        return false;
    }
    if expected_outcome == Some("auth_denial") {
        return true;
    }
    let cleaned = strip_negated_error_clauses(goal);
    static POS_MILESTONE_RE: OnceLock<Regex> = OnceLock::new();
    let pos_re = POS_MILESTONE_RE
        .get_or_init(|| Regex::new(r"(?i)(?:报名|下单|支付|创建|提交|审批|审核|核对|购买|结算)成功").unwrap());
    if pos_re.is_match(&cleaned) {
        return false;
    }
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(
            r"(?i)(?:权限|rbac|角色|普通买家|普通用户|访客|未登录|未授权|越权|冻结|锁定).{0,14}(?:拒绝|拦截|禁止|无权|失败|401|403)|(?:拒绝|拦截|禁止).{0,10}(?:登录|访问|进入|后台)|密码错误|账号.{0,4}(?:冻结|锁定|禁用)|登录(?:失败|被拒|被拦截)|\b(?:401|403)\b|unauthorized|forbidden|access\s*denied|invalid.?password|wrong.?password",
        )
        .unwrap()
    });
    re.is_match(&cleaned)
}

pub(crate) fn is_negative_or_chaos_goal(goal: &str, expected_outcome: Option<&str>) -> bool {
    if matches!(expected_outcome, Some("positive") | Some("auth_denial")) {
        return false;
    }
    if expected_outcome == Some("fault_injection") {
        return true;
    }
    let cleaned = strip_negated_error_clauses(goal);
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"(?i)(?:故障注入|注入.{0,8}(?:故障|异常|延迟|错误|5\d\d)|混沌|演练|模拟.{0,8}(?:故障|异常|超时|报错|宕机|5\d\d)|熔断|降级|限流|chaos|fault\s*inject|outage)")
            .unwrap()
    });
    re.is_match(&cleaned)
}

pub(crate) fn pick_smart_default_start_service_id(
    goal: &str,
    candidates: &[(String, String, bool, String)], // (serviceId, serviceName, needed, role)
) -> Option<String> {
    let needed_fronts: Vec<&(String, String, bool, String)> = candidates
        .iter()
        .filter(|(_, _, needed, role)| {
            *needed && matches!(role.as_str(), "admin" | "frontend" | "h5")
        })
        .collect();
    if needed_fronts.is_empty() {
        return candidates
            .iter()
            .find(|(_, _, needed, _)| *needed)
            .or_else(|| candidates.first())
            .map(|(id, _, _, _)| id.clone());
    }

    static OPS_RE: OnceLock<Regex> = OnceLock::new();
    static BUYER_RE: OnceLock<Regex> = OnceLock::new();
    static ADMIN_RE: OnceLock<Regex> = OnceLock::new();
    static OPS_NAME_RE: OnceLock<Regex> = OnceLock::new();
    static BUYER_NAME_RE: OnceLock<Regex> = OnceLock::new();
    static ADMIN_NAME_RE: OnceLock<Regex> = OnceLock::new();

    let wants_ops = OPS_RE
        .get_or_init(|| Regex::new(r"(?i)(运维|监控|混沌|chaos|ops|monitor|故障注入)").unwrap())
        .is_match(goal);
    let wants_buyer = BUYER_RE
        .get_or_init(|| {
            Regex::new(r"(?i)(买家|商城|下单|购物车|商品|用户端|客户|store|shop|h5|buyer|cart|checkout)")
                .unwrap()
        })
        .is_match(goal);
    let wants_admin = ADMIN_RE
        .get_or_init(|| {
            Regex::new(r"(?i)(管理端|管理后台|运营|风控|审核|审批|rbac|admin|console|后台登录)")
                .unwrap()
        })
        .is_match(goal);

    let ops_name_re =
        OPS_NAME_RE.get_or_init(|| Regex::new(r"(?i)(ops|monitor|chaos|运维|监控)").unwrap());
    let buyer_name_re = BUYER_NAME_RE
        .get_or_init(|| Regex::new(r"(?i)(store|shop|mall|h5|client|buyer|web-app|front)").unwrap());
    let admin_name_re =
        ADMIN_NAME_RE.get_or_init(|| Regex::new(r"(?i)(admin|manage|console|后台)").unwrap());

    if wants_ops && !wants_buyer {
        if let Some(hit) = needed_fronts.iter().find(|(_, name, _, _)| ops_name_re.is_match(name)) {
            return Some(hit.0.clone());
        }
    }
    if wants_buyer && !wants_admin {
        if let Some(hit) = needed_fronts
            .iter()
            .find(|(_, name, _, _)| buyer_name_re.is_match(name))
            .or_else(|| {
                needed_fronts.iter().find(|(_, name, _, role)| {
                    role != "admin" && !ops_name_re.is_match(name) && !admin_name_re.is_match(name)
                })
            })
        {
            return Some(hit.0.clone());
        }
    }
    if wants_admin && !wants_buyer {
        if let Some(hit) = needed_fronts
            .iter()
            .find(|(_, name, _, role)| role == "admin" || admin_name_re.is_match(name))
        {
            return Some(hit.0.clone());
        }
    }

    needed_fronts
        .iter()
        .find(|(_, name, _, role)| {
            role != "admin" && !ops_name_re.is_match(name) && !admin_name_re.is_match(name)
        })
        .or_else(|| needed_fronts.first())
        .map(|(id, _, _, _)| id.clone())
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EvidenceCheckpoint {
    #[serde(default)]
    id: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    status: String,
    duration_ms: Option<u64>,
    detail: Option<String>,
    screenshot_url: Option<String>,
    screenshot_label: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EvidenceScreenshot {
    #[serde(default)]
    label: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    ts: u64,
    page_url: Option<String>,
    sha256: Option<String>,
    #[serde(default)]
    on_login_gate: bool,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PlaywrightEvidence {
    #[serde(default)]
    checkpoints: Vec<EvidenceCheckpoint>,
    #[serde(default)]
    screenshots: Vec<EvidenceScreenshot>,
    #[serde(default)]
    browser_console_errors: Vec<String>,
    #[serde(default)]
    browser_network_errors: Vec<String>,
    #[serde(default)]
    auth_state_roles: Vec<String>,
    final_page_url: Option<String>,
    #[serde(default)]
    final_on_login_gate: bool,
}

#[derive(Debug, Default)]
struct PlaywrightReportStats {
    passed: usize,
    failed: usize,
    skipped: usize,
    executed_assertions: usize,
    error_messages: Vec<String>,
}

fn walk_pw_suite(suite: &Value, stats: &mut PlaywrightReportStats) {
    if let Some(specs) = suite.get("specs").and_then(|v| v.as_array()) {
        for spec in specs {
            if let Some(tests) = spec.get("tests").and_then(|v| v.as_array()) {
                for t in tests {
                    let results = t
                        .get("results")
                        .and_then(|v| v.as_array())
                        .cloned()
                        .unwrap_or_default();
                    let last = results.last();
                    let st = last
                        .and_then(|r| r.get("status").and_then(|v| v.as_str()))
                        .or_else(|| t.get("status").and_then(|v| v.as_str()))
                        .unwrap_or("");
                    if st == "passed" || st == "expected" {
                        stats.passed += 1;
                    } else if st == "skipped" {
                        stats.skipped += 1;
                    } else {
                        stats.failed += 1;
                        if let Some(r) = last {
                            if let Some(errs) = r.get("errors").and_then(|v| v.as_array()) {
                                for e in errs {
                                    if let Some(m) = e
                                        .get("message")
                                        .or_else(|| e.get("stack"))
                                        .and_then(|v| v.as_str())
                                    {
                                        let sample: String = m.trim().chars().take(1200).collect();
                                        if !sample.is_empty() {
                                            stats.error_messages.push(sample);
                                        }
                                    }
                                }
                            }
                            if let Some(m) =
                                r.pointer("/error/message").and_then(|v| v.as_str())
                            {
                                let sample: String = m.trim().chars().take(1200).collect();
                                if !sample.is_empty() {
                                    stats.error_messages.push(sample);
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    if let Some(children) = suite.get("suites").and_then(|v| v.as_array()) {
        for cs in children {
            walk_pw_suite(cs, stats);
        }
    }
}

fn parse_playwright_json_report(path: &Path, steps_path: Option<&Path>) -> PlaywrightReportStats {
    let mut stats = PlaywrightReportStats::default();
    if let Some(sp) = steps_path {
        if let Ok(st_txt) = fs::read_to_string(sp) {
            if let Ok(st_json) = serde_json::from_str::<Value>(&st_txt) {
                if let Some(cnt) = st_json.get("executedAssertions").and_then(|v| v.as_u64()) {
                    stats.executed_assertions = cnt as usize;
                }
            }
        }
    }
    let Ok(txt) = fs::read_to_string(path) else {
        return stats;
    };
    let Ok(raw) = serde_json::from_str::<Value>(&txt) else {
        return stats;
    };
    if let Some(suites) = raw.get("suites").and_then(|v| v.as_array()) {
        for s in suites {
            walk_pw_suite(s, &mut stats);
        }
    }
    stats
}

fn evaluate_playwright_hard_gates(
    goal: &str,
    expected_outcome: Option<&str>,
    spec_validation: &PlaywrightSpecValidation,
    exit_code: Option<i32>,
    report_stats: &PlaywrightReportStats,
    evidence: Option<&PlaywrightEvidence>,
    correlated_backend_errors: &[CorrelatedServiceError],
) -> Result<(), String> {
    if !spec_validation.ok {
        return Err(spec_validation
            .error
            .clone()
            .unwrap_or_else(|| "Playwright 脚本校验未通过".into()));
    }
    if exit_code != Some(0) {
        return Err(report_stats
            .error_messages
            .first()
            .cloned()
            .unwrap_or_else(|| format!("Playwright 测试未通过（exitCode={:?}）", exit_code)));
    }
    if report_stats.passed < 1 || report_stats.failed > 0 || report_stats.skipped > 0 {
        return Err(format!(
            "Playwright 用例统计未达标（passed={}, failed={}, skipped={}）",
            report_stats.passed, report_stats.failed, report_stats.skipped
        ));
    }
    if report_stats.executed_assertions < 1 {
        return Err(
            "硬门禁拦截：Playwright 运行期实际执行的 expect 硬断言数为 0（脚本中的断言未被调用或提前返回）"
                .into(),
        );
    }

    let shots = evidence.map(|e| e.screenshots.as_slice()).unwrap_or(&[]);
    if shots.is_empty() {
        return Err(
            "硬门禁拦截：测试未留存任何真实浏览器截图（请使用 sd.checkpoint 或 sd.shot）".into(),
        );
    }

    let allow_auth_gate = is_negative_auth_goal(goal, expected_outcome);
    if !allow_auth_gate {
        if shots.iter().all(|s| s.on_login_gate) {
            return Err(
                "硬门禁拦截：全部浏览器截图均停留在权限/登录页面，未成功登录或进入目标业务页面"
                    .into(),
            );
        }
        let final_on_gate = shots.last().map(|s| s.on_login_gate).unwrap_or(false)
            || evidence.map(|e| e.final_on_login_gate).unwrap_or(false);
        if final_on_gate {
            return Err(
                "硬门禁拦截：测试结束时页面仍停留在权限/登录页面（如被重定向回登录墙），未完成目标业务闭环"
                    .into(),
            );
        }
        let hashes: HashSet<&str> = shots
            .iter()
            .filter_map(|s| s.sha256.as_deref())
            .filter(|h| !h.is_empty())
            .collect();
        if shots.len() >= 2
            && hashes.len() == 1
            && shots.last().map(|s| s.on_login_gate).unwrap_or(false)
        {
            return Err(
                "硬门禁拦截：多张截图画面完全静止且停留在登录页，业务流程未推进".into(),
            );
        }
    }

    let allow_runtime_errors = is_negative_or_chaos_goal(goal, expected_outcome);
    if !allow_runtime_errors {
        if let Some(ev) = evidence {
            if let Some(uncaught) = ev
                .browser_console_errors
                .iter()
                .find(|e| e.starts_with("Uncaught:"))
            {
                return Err(format!("硬门禁拦截：页面出现未捕获 JS 异常：{}", uncaught));
            }
            static HTTP5XX_RE: OnceLock<Regex> = OnceLock::new();
            let http5_re = HTTP5XX_RE.get_or_init(|| Regex::new(r"^HTTP 5\d\d\b").unwrap());
            if let Some(h5) = ev
                .browser_network_errors
                .iter()
                .find(|e| http5_re.is_match(e))
            {
                return Err(format!("硬门禁拦截：业务流程出现服务端 5xx 接口错误：{}", h5));
            }
        }
        static BACKEND_ERR_RE: OnceLock<Regex> = OnceLock::new();
        let be_re = BACKEND_ERR_RE.get_or_init(|| {
            Regex::new(
                r"(?i)\b(Exception|Internal Server Error|status code 5\d\d|Unhandled|Traceback|panic:)\b",
            )
            .unwrap()
        });
        if let Some(be) = correlated_backend_errors
            .iter()
            .find(|e| be_re.is_match(&e.line))
        {
            return Err(format!(
                "硬门禁拦截：后端服务「{}」抛出异常日志：{}",
                be.service_name, be.line
            ));
        }
    }

    Ok(())
}

pub(crate) fn with_fast_single_shot_ai_cfg(ai_cfg: &AiCliConfig) -> AiCliConfig {
    if ai_cfg.provider != AiCliProviderId::Codex {
        return ai_cfg.clone();
    }
    let extra = ai_cfg.extra_args.as_deref().map(str::trim).unwrap_or("");
    let mut additions: Vec<&str> = Vec::new();
    static SANDBOX_RE: OnceLock<Regex> = OnceLock::new();
    let has_sandbox = SANDBOX_RE
        .get_or_init(|| Regex::new(r"(?:^|\s)(?:-s|--sandbox)\b").unwrap())
        .is_match(extra);
    if !has_sandbox {
        additions.push("-s read-only");
    }
    if !extra.contains("model_reasoning_effort") {
        additions.push(r#"-c model_reasoning_effort="low""#);
    }
    if !extra.contains("approval_policy") {
        additions.push(r#"-c approval_policy="never""#);
    }
    if additions.is_empty() {
        return ai_cfg.clone();
    }
    let mut next = ai_cfg.clone();
    let joined = if extra.is_empty() {
        additions.join(" ")
    } else {
        format!("{} {}", extra, additions.join(" "))
    };
    next.extra_args = Some(joined);
    next
}

fn collect_frontend_ui_hints(svc: &ServiceConfig, is_primary: bool) -> String {
    if svc.cwd.is_empty() {
        return String::new();
    }
    let cwd = Path::new(&svc.cwd);
    let html_candidates = [cwd.join("public").join("index.html"), cwd.join("index.html")];
    let js_candidates = [
        cwd.join("public").join("app.js"),
        cwd.join("public").join("main.js"),
        cwd.join("src").join("App.tsx"),
        cwd.join("src").join("App.jsx"),
    ];
    static TITLE_RE: OnceLock<Regex> = OnceLock::new();
    static TESTID_RE: OnceLock<Regex> = OnceLock::new();
    static QUICK_PAIR_RE: OnceLock<Regex> = OnceLock::new();
    static FILL_RE: OnceLock<Regex> = OnceLock::new();
    static BODY_RE: OnceLock<Regex> = OnceLock::new();
    static SCRIPT_RE: OnceLock<Regex> = OnceLock::new();
    static WS_RE: OnceLock<Regex> = OnceLock::new();
    static JS_TESTID_RE: OnceLock<Regex> = OnceLock::new();
    static API_ROUTE_RE: OnceLock<Regex> = OnceLock::new();
    static KEY_LINE_RE: OnceLock<Regex> = OnceLock::new();

    let title_re = TITLE_RE.get_or_init(|| Regex::new(r"(?is)<title[^>]*>([\s\S]*?)</title>").unwrap());
    let testid_re =
        TESTID_RE.get_or_init(|| Regex::new(r#"data-testid=["']([^"']+)["']"#).unwrap());
    let quick_pair_re = QUICK_PAIR_RE.get_or_init(|| {
        Regex::new(r#"data-quick-user=["']([^"']+)["'][^>]*data-quick-pass=["']([^"']+)["']"#)
            .unwrap()
    });
    let fill_re = FILL_RE.get_or_init(|| Regex::new(r#"data-fill=["']([^"']+)["']"#).unwrap());
    let body_re = BODY_RE.get_or_init(|| Regex::new(r"(?is)<body[^>]*>([\s\S]*?)</body>").unwrap());
    let script_re = SCRIPT_RE.get_or_init(|| Regex::new(r"(?is)<script[\s\S]*?</script>").unwrap());
    let ws_re = WS_RE.get_or_init(|| Regex::new(r"\s+").unwrap());
    let js_testid_re =
        JS_TESTID_RE.get_or_init(|| Regex::new(r#"data-testid=["'`]([^"'`]+)["'`]"#).unwrap());
    let api_route_re = API_ROUTE_RE
        .get_or_init(|| Regex::new(r#"['"`](/api/[a-zA-Z0-9_/${}-]+)['"`]"#).unwrap());
    let key_line_re = KEY_LINE_RE.get_or_init(|| {
        Regex::new(r"(?i)(data-testid|addEventListener|api\(|fetch\(|quick-user|data-fill|checkout|order|login|APPROVED|PENDING|showToast)").unwrap()
    });

    let mut parts = Vec::new();
    let mut primary_html = String::new();
    for f in html_candidates {
        if let Ok(html) = fs::read_to_string(&f) {
            if let Some(caps) = title_re.captures(&html) {
                if let Some(m) = caps.get(1) {
                    let t = m.as_str().trim();
                    if !t.is_empty() {
                        parts.push(format!("页面标题=\"{}\"", t));
                    }
                }
            }
            let tids: Vec<String> = testid_re
                .captures_iter(&html)
                .filter_map(|c| c.get(1).map(|m| m.as_str().to_string()))
                .take(45)
                .collect();
            if !tids.is_empty() {
                parts.push(format!("静态data-testid=[{}]", tids.join(", ")));
            }
            let mut quicks: Vec<String> = Vec::new();
            for c in quick_pair_re.captures_iter(&html) {
                if let (Some(u), Some(p)) = (c.get(1), c.get(2)) {
                    quicks.push(format!("{}/{}", u.as_str(), p.as_str()));
                }
            }
            for c in fill_re.captures_iter(&html) {
                if let Some(m) = c.get(1) {
                    quicks.push(m.as_str().to_string());
                }
            }
            if !quicks.is_empty() {
                quicks.truncate(8);
                parts.push(format!("内置测试账号=[{}]", quicks.join(", ")));
            }
            if is_primary {
                let raw_body = body_re
                    .captures(&html)
                    .and_then(|c| c.get(1).map(|m| m.as_str()))
                    .unwrap_or(&html);
                let no_script = script_re.replace_all(raw_body, "");
                let compact = ws_re.replace_all(&no_script, " ");
                primary_html = compact.trim().chars().take(2600).collect();
            }
            break;
        }
    }

    let mut primary_js = String::new();
    for jf in js_candidates {
        if let Ok(js) = fs::read_to_string(&jf) {
            let mut seen_tid = HashSet::new();
            let dyn_tids: Vec<String> = js_testid_re
                .captures_iter(&js)
                .filter_map(|c| c.get(1).map(|m| m.as_str().to_string()))
                .filter(|x| seen_tid.insert(x.clone()))
                .take(25)
                .collect();
            if !dyn_tids.is_empty() {
                parts.push(format!("动态data-testid=[{}]", dyn_tids.join(", ")));
            }
            let mut seen_api = HashSet::new();
            let apis: Vec<String> = api_route_re
                .captures_iter(&js)
                .filter_map(|c| c.get(1).map(|m| m.as_str().to_string()))
                .filter(|x| seen_api.insert(x.clone()))
                .take(20)
                .collect();
            if !apis.is_empty() {
                parts.push(format!("前端接口=[{}]", apis.join(", ")));
            }
            if is_primary {
                let lines: Vec<&str> = js
                    .lines()
                    .filter(|l| key_line_re.is_match(l))
                    .map(str::trim)
                    .take(75)
                    .collect();
                primary_js = lines.join("\n").chars().take(2600).collect();
            }
            break;
        }
    }

    let mut out = parts.join(" | ");
    if !primary_html.is_empty() {
        out.push_str(&format!("\n  入口HTML结构节选: {}", primary_html));
    }
    if !primary_js.is_empty() {
        out.push_str(&format!("\n  入口JS关键交互逻辑:\n{}", primary_js));
    }
    out
}

pub(crate) async fn ensure_playwright_workspace_ready(config: &AppConfig) -> Result<PathBuf, String> {
    let mut dummy_logs = Vec::new();
    let dummy_ctrl = ActiveGroupRunCtrl::new_inactive();
    ensure_playwright_workspace(config, &mut dummy_logs, &dummy_ctrl).await
}

async fn ensure_playwright_workspace(
    config: &AppConfig,
    logs: &mut Vec<String>,
    ctrl: &ActiveGroupRunCtrl,
) -> Result<PathBuf, String> {
    let ws_dir = playwright_workspace_dir();
    let _ = fs::create_dir_all(ws_dir.join("specs"));
    let _ = fs::create_dir_all(ws_dir.join("auth-states"));
    fs::write(ws_dir.join("sd-helpers.mjs"), SD_HELPERS_SOURCE)
        .map_err(|e| format!("写入 sd-helpers.mjs 失败: {}", e))?;
    fs::write(ws_dir.join("sd-reporter.mjs"), SD_REPORTER_SOURCE)
        .map_err(|e| format!("写入 sd-reporter.mjs 失败: {}", e))?;
    fs::write(ws_dir.join("sd-loader-hooks.mjs"), SD_LOADER_HOOKS_SOURCE)
        .map_err(|e| format!("写入 sd-loader-hooks.mjs 失败: {}", e))?;
    fs::write(ws_dir.join("sd-register.mjs"), SD_REGISTER_SOURCE)
        .map_err(|e| format!("写入 sd-register.mjs 失败: {}", e))?;

    let cli_path = ws_dir
        .join("node_modules")
        .join("@playwright")
        .join("test")
        .join("cli.js");
    if cli_path.exists() {
        return Ok(cli_path);
    }

    let pkg_path = ws_dir.join("package.json");
    if !pkg_path.exists() {
        let pkg = json!({
            "name": "servicedeck-playwright-runner",
            "private": true,
            "type": "module",
            "dependencies": {
                "@playwright/test": "^1.50.0"
            }
        });
        fs::write(&pkg_path, serde_json::to_string_pretty(&pkg).unwrap_or_default())
            .map_err(|e| format!("写入 Playwright package.json 失败: {}", e))?;
    }

    logs.push(
        "[Playwright] 首次初始化确定性测试工作区（跳过浏览器下载，直接复用本机 Edge/Chrome）..."
            .into(),
    );

    let mut npm_cmd_str = "npm install --no-audit --no-fund --prefer-offline".to_string();
    if let Some(reg) = config.npm_registry.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        npm_cmd_str.push_str(&format!(" --registry={}", reg));
    }

    let mut cmd = Command::new("cmd.exe");
    #[cfg(windows)]
    {
        cmd.raw_arg("/D")
            .raw_arg("/S")
            .raw_arg("/C")
            .raw_arg(format!("\"{}\"", npm_cmd_str));
    }
    #[cfg(not(windows))]
    {
        cmd.args(["/C", &npm_cmd_str]);
    }
    cmd.current_dir(&ws_dir)
        .env("PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    hide_window(&mut cmd);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("安装 @playwright/test 失败（请确认已安装 Node.js / npm）: {}", e))?;
    let pid = child.id().unwrap_or(0);
    ctrl.browser_pid.store(pid, Ordering::SeqCst);

    let mut stderr = child.stderr.take();
    let stderr_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        if let Some(ref mut s) = stderr {
            let _ = s.read_to_end(&mut buf).await;
        }
        String::from_utf8_lossy(&buf).to_string()
    });

    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(120);
    let status = loop {
        if ctrl.cancel_flag.load(Ordering::SeqCst) {
            if pid > 0 {
                let _ = terminate_process_tree_verified(&[pid], 3000).await;
            }
            return Err("已手动终止 Playwright 工作区初始化".into());
        }
        if tokio::time::Instant::now() >= deadline {
            if pid > 0 {
                let _ = terminate_process_tree_verified(&[pid], 3000).await;
            }
            return Err("初始化 @playwright/test 超时 (120s)".into());
        }
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => tokio::time::sleep(std::time::Duration::from_millis(200)).await,
            Err(e) => return Err(format!("等待 npm install 失败: {}", e)),
        }
    };
    ctrl.browser_pid.store(0, Ordering::SeqCst);
    let err_txt = stderr_task.await.unwrap_or_default();

    if !status.success() || !cli_path.exists() {
        let tail: String = err_txt
            .trim()
            .chars()
            .rev()
            .take(400)
            .collect::<String>()
            .chars()
            .rev()
            .collect();
        return Err(format!("安装 @playwright/test 失败: {}", tail));
    }

    logs.push("[Playwright] ✓ @playwright/test 工作区已就绪".into());
    Ok(cli_path)
}

fn prune_old_playwright_run_dirs(ws_dir: &Path, max_keep: usize) {
    let runs_root = ws_dir.join(".runs");
    let Ok(rd) = fs::read_dir(&runs_root) else {
        return;
    };
    let mut dirs: Vec<(PathBuf, std::time::SystemTime)> = rd
        .flatten()
        .filter_map(|entry| {
            let p = entry.path();
            if !p.is_dir() {
                return None;
            }
            let mtime = entry
                .metadata()
                .and_then(|m| m.modified())
                .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
            Some((p, mtime))
        })
        .collect();
    dirs.sort_by(|a, b| b.1.cmp(&a.1));
    for (old_dir, _) in dirs.into_iter().skip(max_keep) {
        let _ = fs::remove_dir_all(old_dir);
    }
}

async fn exec_playwright_spec_once(
    cli_path: &Path,
    browser_exe: &str,
    spec_source: &str,
    attempt: usize,
    run: &GroupScenarioRunRecord,
    services_by_name: &HashMap<String, String>,
    services_by_id: &HashMap<String, String>,
    start_base_url: &str,
    start_url: &str,
    input_values: &HashMap<String, String>,
    headed: bool,
    ctrl: &ActiveGroupRunCtrl,
) -> Result<(Option<i32>, String, PlaywrightReportStats, Option<PlaywrightEvidence>), String> {
    let ws_dir = playwright_workspace_dir();
    let artifacts_dir = artifacts_root_dir().join(&run.run_id);
    let _ = fs::create_dir_all(&artifacts_dir);
    prune_old_playwright_run_dirs(&ws_dir, 24);

    let safe_gid: String = run
        .group_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let auth_dir = ws_dir.join("auth-states").join(safe_gid);
    let _ = fs::create_dir_all(&auth_dir);

    let attempt_dir = ws_dir
        .join(".runs")
        .join(&run.run_id)
        .join(format!("attempt-{}", attempt));
    let isolated_specs_dir = attempt_dir.join("specs");
    let _ = fs::create_dir_all(&isolated_specs_dir);

    let local_helpers_file = attempt_dir.join("sd-helpers.mjs");
    let isolated_spec_file = isolated_specs_dir.join("scenario.spec.mjs");
    let context_file = attempt_dir.join("context.json");
    let evidence_file = attempt_dir.join("evidence.json");
    let report_json_file = attempt_dir.join("pw-report.json");
    let steps_json_file = attempt_dir.join("pw-steps.json");
    let config_file = attempt_dir.join("playwright.config.mjs");
    let reporter_module_path = ws_dir.join("sd-reporter.mjs");
    let register_module_path = ws_dir.join("sd-register.mjs");

    fs::write(&local_helpers_file, SD_HELPERS_SOURCE)
        .map_err(|e| format!("写入隔离 sd-helpers.mjs 失败: {}", e))?;
    fs::write(&isolated_spec_file, spec_source)
        .map_err(|e| format!("写入隔离测试脚本失败: {}", e))?;

    let ctx_json = json!({
        "runId": run.run_id,
        "groupId": run.group_id,
        "scenarioId": run.scenario_id,
        "artifactsDir": artifacts_dir.to_string_lossy(),
        "evidenceFile": evidence_file.to_string_lossy(),
        "authDir": auth_dir.to_string_lossy(),
        "servicesByName": services_by_name,
        "servicesById": services_by_id,
        "startBaseUrl": start_base_url,
        "startUrl": start_url,
        "inputs": input_values,
    });
    fs::write(&context_file, serde_json::to_string_pretty(&ctx_json).unwrap_or_default())
        .map_err(|e| format!("写入 Playwright 上下文失败: {}", e))?;

    let output_dir = attempt_dir.join("test-results");
    let pw_cfg = format!(
        r#"import {{ defineConfig }} from '@playwright/test';

export default defineConfig({{
  testDir: {specs_dir},
  timeout: 60000,
  expect: {{ timeout: 10000 }},
  retries: 0,
  workers: 1,
  fullyParallel: false,
  outputDir: {output_dir},
  reporter: [
    [{sd_reporter}, {{ outputFile: {steps_json} }}],
    ['json', {{ outputFile: {report_json} }}],
    ['line'],
  ],
  use: {{
    headless: process.env.SERVICEDECK_HEADED !== '1',
    viewport: {{ width: 1280, height: 800 }},
    actionTimeout: 12000,
    navigationTimeout: 20000,
    launchOptions: {{
      executablePath: {browser_exe},
      args: ['--no-first-run', '--no-default-browser-check'],
    }},
  }},
}});
"#,
        specs_dir = serde_json::to_string(&isolated_specs_dir.to_string_lossy().to_string()).unwrap(),
        output_dir = serde_json::to_string(&output_dir.to_string_lossy().to_string()).unwrap(),
        sd_reporter = serde_json::to_string(&reporter_module_path.to_string_lossy().to_string()).unwrap(),
        steps_json = serde_json::to_string(&steps_json_file.to_string_lossy().to_string()).unwrap(),
        report_json = serde_json::to_string(&report_json_file.to_string_lossy().to_string()).unwrap(),
        browser_exe = serde_json::to_string(browser_exe).unwrap(),
    );
    fs::write(&config_file, pw_cfg).map_err(|e| format!("写入 playwright.config.mjs 失败: {}", e))?;

    let register_import_arg = format!("--import={}", path_to_file_url(&register_module_path));
    let mut cmd = Command::new("node");
    cmd.env_clear();
    for (k, v) in std::env::vars_os() {
        let key_str = k.to_string_lossy();
        if !v.is_empty()
            && SAFE_CHILD_ENV_KEYS
                .iter()
                .any(|allowed| allowed.eq_ignore_ascii_case(&key_str))
        {
            cmd.env(k, v);
        }
    }
    cmd.current_dir(&attempt_dir)
        .arg(&register_import_arg)
        .arg(cli_path)
        .arg("test")
        .arg("scenario.spec.mjs")
        .arg(format!("--config={}", config_file.to_string_lossy()))
        .env("SERVICEDECK_PW_CONTEXT_FILE", &context_file)
        .env("SERVICEDECK_HEADED", if headed { "1" } else { "0" })
        .env("SERVICEDECK_BROWSER_EXE", browser_exe)
        .env("PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD", "1")
        .env("FORCE_COLOR", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if !headed {
        hide_window(&mut cmd);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动 Playwright 进程失败（请确认 Node.js 在 PATH 中）: {}", e))?;
    let pid = child.id().unwrap_or(0);
    ctrl.browser_pid.store(pid, Ordering::SeqCst);

    let mut stdout = child.stdout.take();
    let mut stderr = child.stderr.take();
    let out_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        if let Some(ref mut s) = stdout {
            let _ = s.read_to_end(&mut buf).await;
        }
        String::from_utf8_lossy(&buf).to_string()
    });
    let err_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        if let Some(ref mut s) = stderr {
            let _ = s.read_to_end(&mut buf).await;
        }
        String::from_utf8_lossy(&buf).to_string()
    });

    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(120);
    let exit_code = loop {
        if ctrl.cancel_flag.load(Ordering::SeqCst) {
            if pid > 0 {
                let _ = terminate_process_tree_verified(&[pid], 3000).await;
            }
            return Err("已手动终止场景测试".into());
        }
        if tokio::time::Instant::now() >= deadline {
            if pid > 0 {
                let _ = terminate_process_tree_verified(&[pid], 3000).await;
            }
            return Err("Playwright 测试执行超时 (120s)".into());
        }
        match child.try_wait() {
            Ok(Some(st)) => break st.code(),
            Ok(None) => tokio::time::sleep(std::time::Duration::from_millis(200)).await,
            Err(e) => return Err(format!("等待 Playwright 执行失败: {}", e)),
        }
    };
    ctrl.browser_pid.store(0, Ordering::SeqCst);

    let out_str = out_task.await.unwrap_or_default();
    let err_str = err_task.await.unwrap_or_default();
    let combined = format!("{}\n{}", out_str, err_str);

    let report_stats = parse_playwright_json_report(&report_json_file, Some(&steps_json_file));
    let evidence = fs::read_to_string(&evidence_file)
        .ok()
        .and_then(|s| serde_json::from_str::<PlaywrightEvidence>(&s).ok());

    Ok((exit_code, combined, report_stats, evidence))
}

pub(crate) async fn run_playwright_group_scenario(
    runner: &GroupScenarioRunner,
    run: &mut GroupScenarioRunRecord,
    logs: &mut Vec<String>,
    ctrl: &ActiveGroupRunCtrl,
    config: &AppConfig,
    group: Option<&ServiceGroup>,
    scenario: &GroupScenario,
    service_map: &HashMap<String, ServiceConfig>,
    baseline_log_ids: &HashMap<String, u64>,
    infer_role: fn(&ServiceConfig) -> String,
    start_service_id: Option<String>,
    start_url: String,
    input_values: &HashMap<String, String>,
    headed: bool,
    replay_only: bool,
    spec_override: Option<String>,
    provider: Option<&AiCliProviderId>,
) -> Result<(), String> {
    let Some(browser_exe) = find_local_browser_executable() else {
        return Err("未在本机找到 Microsoft Edge 或 Google Chrome 浏览器".into());
    };

    run.phase_label = Some("正在初始化 Playwright 确定性测试引擎...".into());
    runner.emit(run).await;

    let cli_path = ensure_playwright_workspace(config, logs, ctrl).await?;
    run.log = logs.join("\n");

    let mut services_by_name = HashMap::new();
    let mut services_by_id = HashMap::new();
    for ep in &run.active_services {
        if let Some(ref u) = ep.base_url {
            services_by_name.insert(ep.service_name.clone(), u.clone());
            services_by_id.insert(ep.service_id.clone(), u.clone());
        }
    }

    let start_base_url = start_service_id
        .as_deref()
        .and_then(|sid| services_by_id.get(sid).cloned())
        .or_else(|| {
            run.active_services
                .iter()
                .find(|ep| {
                    service_map
                        .get(&ep.service_id)
                        .map(|s| infer_role(s) != "backend")
                        .unwrap_or(false)
                        && ep.base_url.is_some()
                })
                .and_then(|ep| ep.base_url.clone())
        })
        .or_else(|| run.active_services.iter().find_map(|ep| ep.base_url.clone()))
        .unwrap_or_default();

    let resolved_start_url = if !start_base_url.is_empty() {
        resolve_target_url(Some(&start_url), Some(&start_base_url)).unwrap_or(start_url.clone())
    } else {
        start_url.clone()
    };

    let safe_gid: String = run
        .group_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let auth_dir = playwright_workspace_dir().join("auth-states").join(safe_gid);
    let existing_roles: Vec<String> = fs::read_dir(&auth_dir)
        .ok()
        .map(|rd| {
            rd.flatten()
                .filter_map(|e| {
                    let n = e.file_name().to_string_lossy().to_string();
                    n.strip_suffix(".json").map(str::to_string)
                })
                .collect()
        })
        .unwrap_or_default();

    let ai_cfg = with_fast_single_shot_ai_cfg(&get_effective_ai_cli_config(config, provider));
    let ai_timeout_ms = ai_cfg.timeout_sec.unwrap_or(180).max(180) * 1000;
    let resolved_inputs = resolve_effective_scenario_inputs(group, scenario, input_values);

    let mut current_spec = spec_override
        .or_else(|| scenario.playwright_spec.clone())
        .unwrap_or_default()
        .trim()
        .to_string();

    if !replay_only {
        let gen_cp_id = format!("cp-pw-gen-{}", now_ms());
        run.checkpoints.push(GroupScenarioCheckpoint {
            id: gen_cp_id,
            title: "AI 生成 Playwright 确定性测试脚本（含硬断言与登录态处理）".into(),
            service_id: None,
            service_name: None,
            status: "running".into(),
            detail: None,
            expected: None,
            actual: None,
            screenshot_url: None,
            screenshot_label: None,
            duration_ms: None,
        });
        run.phase_label = Some("AI 正在根据前端上下文生成 Playwright 测试脚本...".into());
        runner.emit(run).await;
        let gen_start = now_ms();

        let svc_lines: String = run
            .active_services
            .iter()
            .map(|ep| {
                let svc = service_map.get(&ep.service_id);
                let role = svc.map(infer_role).unwrap_or_else(|| "service".into());
                let cwd = svc.map(|s| s.cwd.as_str()).unwrap_or("");
                let is_primary = start_service_id.as_deref() == Some(ep.service_id.as_str());
                let hints = svc
                    .map(|s| collect_frontend_ui_hints(s, is_primary))
                    .unwrap_or_default();
                let hint_part = if hints.is_empty() {
                    String::new()
                } else {
                    format!("\n  UI线索: {}", hints)
                };
                format!(
                    "- 名称=\"{}\" | serviceId=\"{}\" | 角色={} | 地址={} | 代码目录={}{}",
                    ep.service_name,
                    ep.service_id,
                    role,
                    ep.base_url.as_deref().unwrap_or("无HTTP端口"),
                    cwd,
                    hint_part
                )
            })
            .collect::<Vec<_>>()
            .join("\n");

        let inputs_text = format_prompt_input_lines(&resolved_inputs);

        let role_line = if existing_roles.is_empty() {
            "- 暂无缓存 storageState；如业务需要登录，请先在浏览器中完成登录并调用 await sd.saveAuthState(context, '角色名') 持久化身份态".to_string()
        } else {
            format!(
                "- 已录制/缓存的 Playwright storageState 角色: [{}]。若测试涉及上述角色，**请优先直接复用已录制的登录态**（用 `const ctx = await sd.createAuthenticatedContext(browser, '角色名'); const page = await ctx.newPage();` 或 `sd.getAuthStatePath('角色名')`），跳过繁琐登录与验证码；仅当检测到仍停留在登录页（会话过期）时再回退执行表单登录！",
                existing_roles.join(", ")
            )
        };

        let gen_prompt = [
            "你是 ServiceDeck 的「Playwright 确定性 E2E 测试专家」。".to_string(),
            "请根据下方业务测试需求和组内真实服务信息，编写一个**可直接运行的 Playwright ESM 测试文件 (.spec.mjs)**。".into(),
            "**严格禁止修改任何项目代码文件，也不要用 curl 代替浏览器测试。你只需要输出一个完整的 ```javascript 代码块！**".into(),
            String::new(),
            "## 业务测试需求".into(),
            scenario.goal.clone(),
            if inputs_text.is_empty() {
                String::new()
            } else {
                format!("\n## 用户提供的测试账号与参数\n{}", inputs_text)
            },
            format!("\n## 组内已启动服务列表\n{}", svc_lines),
            format!("\n## 入口页面\n- 默认入口地址 (sd.startUrl): {}\n{}", resolved_start_url, role_line),
            r##"
## ServiceDeck 内置 Helper 约定 (必须使用 '../sd-helpers.mjs')
- `import { test, expect } from '@playwright/test';`
- `import { createSdHelper } from '../sd-helpers.mjs';`
- `const sd = createSdHelper();`
- `sd.inputs`：获取用户在分组账号库或场景参数中配置的测试账号/凭据（**严禁把密码/Token 明文写死在脚本里，必须读取 `sd.inputs["key"]`**）
- `sd.attachMonitors(page)`：开启页面 Console / Network 报错监控
- `sd.urlOf('服务名', '/路径')`：拼接任意组内服务的 URL
- `await sd.checkpoint('中文验收节点标题', page, async () => { ... })`：每个关键业务阶段包裹为一个 checkpoint，执行完会自动截取真实界面截图
- `await sd.assertNotOnLoginGate(page)`：正向业务用例登录后断言已离开登录墙
- `await sd.saveAuthState(context, 'buyer')`：登录成功后保存 Playwright storageState
- `await sd.createAuthenticatedContext(browser, 'buyer')`：直接加载已录制/缓存的角色登录态创建隔离浏览器上下文

## 编写强约束
1. 必须在真实浏览器中走完完整业务链路，严禁只停留在登录页或空跑。
2. 必须包含充分的 Playwright 硬断言（`await expect(...).toBeVisible()`、`toContainText(...)`、`toHaveURL(...)` 或监听关键接口 `page.waitForResponse` 断言状态码 200/201）。
3. **禁止调用工具与读取磁盘**：上方已内联入口服务的真实 HTML 结构、静态/动态 `data-testid`、内置测试账号与核心交互逻辑。**严禁执行任何 Shell 命令、严禁读取文件、严禁自行试跑测试**，请直接一次性输出完整代码块！
4. 至少包含 2~5 个 `await sd.checkpoint('...', page, async () => { ... })` 业务验收节点，让每个关键画面都留存高清截图。
5. 跨服务跳转请直接 `await page.goto(sd.urlOf('目标服务名', '/'))`，不要点击 `target="_blank"`。
6. **安全沙箱约束**：脚本仅允许导入 `@playwright/test` 与 `../sd-helpers.mjs`，禁止导入 `fs`/`child_process` 或读取 `process.env`（测试参数请通过 `sd.inputs` 读取）。
7. **严格只输出一个 ```javascript 代码块**，不要包裹额外解释。"##.into(),
        ]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n");

        let primary_cwd = start_service_id
            .as_deref()
            .and_then(|sid| service_map.get(sid))
            .map(|s| s.cwd.clone())
            .or_else(|| service_map.values().next().map(|s| s.cwd.clone()))
            .unwrap_or_else(|| ".".into());

        let ai_res = invoke_ai_cli(
            &ai_cfg,
            &gen_prompt,
            &primary_cwd,
            None,
            Some(ai_timeout_ms),
            Some(&ctrl.cancel_flag),
            Some(&ctrl.cli_pid),
        )
        .await;
        run.cli_used = Some(ai_res.cli_used.clone());
        if !ai_res.ok {
            let msg = ai_res
                .error
                .unwrap_or_else(|| "AI CLI 生成 Playwright 脚本失败".into());
            let tail: String = ai_res
                .output
                .trim()
                .chars()
                .rev()
                .take(800)
                .collect::<String>()
                .chars()
                .rev()
                .collect();
            if !tail.is_empty() {
                logs.push(format!("[Playwright] AI CLI 失败/超时前输出片段:\n{}", tail));
                run.log = logs.join("\n");
            }
            if let Some(cp) = run.checkpoints.last_mut() {
                cp.status = "failed".into();
                cp.duration_ms = Some(now_ms().saturating_sub(gen_start));
                cp.detail = Some(if tail.is_empty() {
                    msg.clone()
                } else {
                    format!("{}\n{}", msg, tail.chars().take(300).collect::<String>())
                });
            }
            runner.emit(run).await;
            return Err(msg);
        }

        let Some(extracted) = extract_playwright_spec_from_output(&ai_res.output) else {
            let msg = "AI CLI 未返回有效的 Playwright .spec.mjs 代码块".to_string();
            if let Some(cp) = run.checkpoints.last_mut() {
                cp.status = "failed".into();
                cp.duration_ms = Some(now_ms().saturating_sub(gen_start));
                cp.detail = Some(msg.clone());
            }
            runner.emit(run).await;
            return Err(msg);
        };
        current_spec = extracted;
        let pre_check = validate_playwright_spec(&current_spec);
        if let Some(cp) = run.checkpoints.last_mut() {
            cp.status = if pre_check.ok { "passed" } else { "failed" }.into();
            cp.duration_ms = Some(now_ms().saturating_sub(gen_start));
            cp.detail = Some(if pre_check.ok {
                format!(
                    "已生成 Playwright 脚本（含 {} 条 expect 断言），入口 {}",
                    pre_check.assertion_count, resolved_start_url
                )
            } else {
                pre_check.error.unwrap_or_default()
            });
        }
        logs.push(format!(
            "[Playwright] 生成脚本完成（expect 断言数: {}）",
            pre_check.assertion_count
        ));
        run.log = logs.join("\n");
        runner.emit(run).await;
    } else {
        if current_spec.is_empty() {
            return Err(
                "当前场景尚未保存 Playwright 确定性脚本，请先运行「AI 生成 + 确定性测试」".into(),
            );
        }
        logs.push("[Playwright] ▶ 0-Token 确定性脚本回归模式（跳过 AI 生成）".into());
        run.log = logs.join("\n");
    }

    let max_attempts = if replay_only { 1usize } else { 3usize };
    let mut heal_attempts = 0usize;

    for attempt in 1..=max_attempts {
        if ctrl.cancel_flag.load(Ordering::SeqCst) {
            return Err("已手动终止场景测试".into());
        }

        run.playwright_spec = Some(current_spec.clone());
        let spec_val = validate_playwright_spec(&current_spec);
        run.playwright_assertions_count = Some(spec_val.assertion_count);
        run.playwright_heal_attempts = Some(heal_attempts);

        let (exit_code, pw_output, report_stats, evidence) = if spec_val.ok {
            run.phase_label = Some(if attempt == 1 {
                format!(
                    "正在执行 Playwright 确定性测试（静态识别 {} 条断言）...",
                    spec_val.assertion_count
                )
            } else {
                format!("正在执行自愈后的 Playwright 测试（第 {} 次自愈）...", attempt - 1)
            });
            logs.push(format!(
                "[Playwright] ▶ 运行隔离用例 ({}/attempt-{}, {}/{})...",
                run.run_id, attempt, attempt, max_attempts
            ));
            run.log = logs.join("\n");
            runner.emit(run).await;

            let res = exec_playwright_spec_once(
                &cli_path,
                &browser_exe,
                &current_spec,
                attempt,
                run,
                &services_by_name,
                &services_by_id,
                &start_base_url,
                &resolved_start_url,
                &resolved_inputs.values,
                headed,
                ctrl,
            )
            .await?;
            run.playwright_assertions_count = Some(res.2.executed_assertions);
            res
        } else {
            run.playwright_assertions_count = Some(0);
            (
                None,
                spec_val
                    .error
                    .clone()
                    .unwrap_or_else(|| "脚本静态门禁校验失败".into()),
                PlaywrightReportStats::default(),
                None,
            )
        };

        let correlated_errors = runner
            .collect_correlated_errors(service_map, baseline_log_ids)
            .await;
        run.correlated_backend_errors = correlated_errors.clone();

        if let Some(ref ev) = evidence {
            run.browser_console_errors = ev.browser_console_errors.clone();
            run.browser_network_errors = ev.browser_network_errors.clone();
            run.auth_state_roles = ev.auth_state_roles.clone();
            let mut next_cps: Vec<GroupScenarioCheckpoint> = run
                .checkpoints
                .iter()
                .filter(|c| {
                    c.id == "cp-env-bringup"
                        || c.id.starts_with("cp-pw-gen-")
                        || c.id.starts_with("cp-pw-heal-")
                })
                .cloned()
                .collect();
            for c in &ev.checkpoints {
                next_cps.push(GroupScenarioCheckpoint {
                    id: c.id.clone(),
                    title: c.title.clone(),
                    service_id: None,
                    service_name: None,
                    status: c.status.clone(),
                    detail: c.detail.clone(),
                    expected: None,
                    actual: None,
                    screenshot_url: c.screenshot_url.clone(),
                    screenshot_label: c.screenshot_label.clone(),
                    duration_ms: c.duration_ms,
                });
            }
            run.checkpoints = next_cps;
            run.screenshots = ev
                .screenshots
                .iter()
                .map(|s| BrowserScreenshotArtifact {
                    label: s.label.clone(),
                    url: s.url.clone(),
                    ts: s.ts,
                    page_url: s.page_url.clone(),
                })
                .collect();
        }

        let trimmed_out = pw_output.trim();
        if !trimmed_out.is_empty() {
            let tail: String = trimmed_out
                .chars()
                .rev()
                .take(2400)
                .collect::<String>()
                .chars()
                .rev()
                .collect();
            logs.push(tail);
            run.log = logs.join("\n");
        }

        let gate_res = evaluate_playwright_hard_gates(
            &scenario.goal,
            scenario.expected_outcome.as_deref(),
            &spec_val,
            exit_code,
            &report_stats,
            evidence.as_ref(),
            &correlated_errors,
        );

        match gate_res {
            Ok(()) => {
                run.status = "passed".into();
                run.phase_label = Some("Playwright 确定性验收通过".into());
                let role_suffix = if run.auth_state_roles.is_empty() {
                    String::new()
                } else {
                    format!("，已缓存角色登录态 [{}]", run.auth_state_roles.join(", "))
                };
                let heal_suffix = if heal_attempts > 0 {
                    format!("，自动自愈 {} 次", heal_attempts)
                } else {
                    String::new()
                };
                let sum = format!(
                    "Playwright 确定性测试全部通过（执行 {} 个用例，运行期实测通过 {} 条硬断言，留存 {} 张真实截图{}{}）。",
                    report_stats.passed,
                    report_stats.executed_assertions,
                    run.screenshots.len(),
                    role_suffix,
                    heal_suffix
                );
                logs.push(format!("✓ {}", sum));
                run.log = logs.join("\n");
                run.summary = Some(sum);
                let fin = now_ms();
                run.finished_at = Some(fin);
                run.duration_ms = Some(fin.saturating_sub(run.started_at));
                runner.emit(run).await;
                return Ok(());
            }
            Err(gate_reason) => {
                logs.push(format!("✖ Attempt {} 未通过门禁：{}", attempt, gate_reason));
                run.log = logs.join("\n");

                if replay_only || attempt >= max_attempts {
                    run.status = "failed".into();
                    run.phase_label = Some("Playwright 确定性断言未通过".into());
                    run.failure_reason = Some(gate_reason.clone());
                    run.expected_behavior = Some(format!(
                        "满足业务需求并通过全部 Playwright 硬断言：{}",
                        scenario.goal
                    ));
                    run.actual_behavior = Some(gate_reason.clone());
                    let backend_hint = if correlated_errors.is_empty() {
                        String::new()
                    } else {
                        let lines: Vec<String> = correlated_errors
                            .iter()
                            .rev()
                            .take(4)
                            .rev()
                            .map(|e| format!("[{}] {}", e.service_name, e.line))
                            .collect();
                        format!("\n关联后端异常日志：\n{}", lines.join("\n"))
                    };
                    run.root_cause_analysis = Some(format!("{}{}", gate_reason, backend_hint));
                    run.error = Some(gate_reason);
                    let fin = now_ms();
                    run.finished_at = Some(fin);
                    run.duration_ms = Some(fin.saturating_sub(run.started_at));
                    runner.emit(run).await;
                    return Ok(());
                }

                // Self-Heal via AI CLI
                heal_attempts += 1;
                let heal_start = now_ms();
                run.checkpoints.push(GroupScenarioCheckpoint {
                    id: format!("cp-pw-heal-{}-{}", heal_attempts, heal_start),
                    title: format!("AI 分析失败原因并自愈脚本（第 {} 次）", heal_attempts),
                    service_id: None,
                    service_name: None,
                    status: "running".into(),
                    detail: Some(gate_reason.clone()),
                    expected: None,
                    actual: None,
                    screenshot_url: None,
                    screenshot_label: None,
                    duration_ms: None,
                });
                run.phase_label = Some(format!(
                    "Playwright 失败，AI 正在自愈脚本（第 {} 次）...",
                    heal_attempts
                ));
                runner.emit(run).await;

                let err_tail: String = pw_output
                    .chars()
                    .rev()
                    .take(2500)
                    .collect::<String>()
                    .chars()
                    .rev()
                    .collect();
                let net_errs = evidence
                    .as_ref()
                    .map(|e| {
                        e.browser_network_errors
                            .iter()
                            .rev()
                            .take(8)
                            .rev()
                            .cloned()
                            .collect::<Vec<_>>()
                            .join("\n")
                    })
                    .unwrap_or_default();
                let con_errs = evidence
                    .as_ref()
                    .map(|e| {
                        e.browser_console_errors
                            .iter()
                            .rev()
                            .take(8)
                            .rev()
                            .cloned()
                            .collect::<Vec<_>>()
                            .join("\n")
                    })
                    .unwrap_or_default();
                let back_errs = correlated_errors
                    .iter()
                    .rev()
                    .take(8)
                    .rev()
                    .map(|e| format!("[{}] {}: {}", e.service_name, e.level, e.line))
                    .collect::<Vec<_>>()
                    .join("\n");
                let page_line = evidence
                    .as_ref()
                    .and_then(|e| {
                        e.final_page_url.as_ref().map(|u| {
                            format!(
                                "- 失败时页面 URL: {} (是否在登录墙: {})",
                                u,
                                if e.final_on_login_gate { "是" } else { "否" }
                            )
                        })
                    })
                    .unwrap_or_default();

                let heal_prompt = [
                    format!("你正在执行 ServiceDeck 的「Playwright 脚本自动自愈（第 {} 次）」。", heal_attempts),
                    "上一次运行 Playwright 测试脚本失败，请判断失败原因：".into(),
                    "- **情况 A（脚本/选择器/等待/登录步骤问题）**：直接输出修复后的完整 ```javascript 测试脚本代码块（严禁削弱或删除业务断言！）。".into(),
                    "- **情况 B（真实业务/后端 Bug，如接口 500、业务规则违反）**：严格输出一个 ```json 代码块，包含 \"appBug\": true, \"expectedBehavior\", \"actualBehavior\", \"failureReason\", \"rootCauseAnalysis\"。".into(),
                    format!("\n## 原始业务需求\n{}", scenario.goal),
                    format!("\n## 上一次失败信息\n- 门禁拦截原因: {}\n{}\n- Playwright 输出:\n{}", gate_reason, page_line, err_tail),
                    if net_errs.is_empty() { String::new() } else { format!("- 浏览器失败网络请求:\n{}", net_errs) },
                    if con_errs.is_empty() { String::new() } else { format!("- 浏览器 Console 报错:\n{}", con_errs) },
                    if back_errs.is_empty() { String::new() } else { format!("- 同一时刻后端错误日志:\n{}", back_errs) },
                    format!("\n## 当前 Playwright 脚本\n```javascript\n{}\n```", current_spec),
                    "\n严禁修改任何业务项目代码、严禁执行 Shell 命令或读取文件！直接一次性输出修复后的 ```javascript 代码块或 ```json 故障归因块。".into(),
                ]
                .into_iter()
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join("\n");

                let primary_cwd = start_service_id
                    .as_deref()
                    .and_then(|sid| service_map.get(sid))
                    .map(|s| s.cwd.clone())
                    .or_else(|| service_map.values().next().map(|s| s.cwd.clone()))
                    .unwrap_or_else(|| ".".into());

                let heal_res = invoke_ai_cli(
                    &ai_cfg,
                    &heal_prompt,
                    &primary_cwd,
                    None,
                    Some(ai_timeout_ms),
                    Some(&ctrl.cancel_flag),
                    Some(&ctrl.cli_pid),
                )
                .await;
                run.cli_used = Some(heal_res.cli_used.clone());

                if !heal_res.ok {
                    let tail: String = heal_res
                        .output
                        .trim()
                        .chars()
                        .rev()
                        .take(600)
                        .collect::<String>()
                        .chars()
                        .rev()
                        .collect();
                    if !tail.is_empty() {
                        logs.push(format!("[Playwright] AI 自愈失败/超时输出片段:\n{}", tail));
                        run.log = logs.join("\n");
                    }
                    if let Some(cp) = run.checkpoints.last_mut() {
                        cp.status = "failed".into();
                        cp.duration_ms = Some(now_ms().saturating_sub(heal_start));
                        cp.detail = heal_res.error.clone();
                    }
                    run.status = "failed".into();
                    run.phase_label = Some("Playwright 测试未通过".into());
                    run.failure_reason = Some(gate_reason.clone());
                    run.actual_behavior = Some(gate_reason.clone());
                    run.error = Some(gate_reason);
                    let fin = now_ms();
                    run.finished_at = Some(fin);
                    run.duration_ms = Some(fin.saturating_sub(run.started_at));
                    runner.emit(run).await;
                    return Ok(());
                }

                if let Some(diag) = extract_last_json_object(&heal_res.output) {
                    if diag.get("appBug").and_then(|v| v.as_bool()) == Some(true) {
                        if let Some(cp) = run.checkpoints.last_mut() {
                            cp.status = "failed".into();
                            cp.duration_ms = Some(now_ms().saturating_sub(heal_start));
                            cp.detail = Some("确认系应用/后端缺陷（非测试脚本问题），停止自愈并输出根因定位".into());
                        }
                        let reason = diag
                            .get("failureReason")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                            .unwrap_or(gate_reason);
                        run.status = "failed".into();
                        run.phase_label = Some("已定位到应用业务缺陷".into());
                        run.expected_behavior = Some(
                            diag.get("expectedBehavior")
                                .and_then(|v| v.as_str())
                                .map(str::to_string)
                                .unwrap_or_else(|| format!("满足需求：{}", scenario.goal)),
                        );
                        run.actual_behavior = Some(
                            diag.get("actualBehavior")
                                .and_then(|v| v.as_str())
                                .map(str::to_string)
                                .unwrap_or_else(|| reason.clone()),
                        );
                        run.root_cause_analysis = Some(
                            diag.get("rootCauseAnalysis")
                                .and_then(|v| v.as_str())
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(str::to_string)
                                .unwrap_or_else(|| reason.clone()),
                        );
                        run.failure_reason = Some(reason.clone());
                        run.error = Some(reason.clone());
                        logs.push(format!("✖ 确诊为应用缺陷：{}", reason));
                        run.log = logs.join("\n");
                        let fin = now_ms();
                        run.finished_at = Some(fin);
                        run.duration_ms = Some(fin.saturating_sub(run.started_at));
                        runner.emit(run).await;
                        return Ok(());
                    }
                }

                let Some(healed) = extract_playwright_spec_from_output(&heal_res.output) else {
                    if let Some(cp) = run.checkpoints.last_mut() {
                        cp.status = "failed".into();
                        cp.duration_ms = Some(now_ms().saturating_sub(heal_start));
                        cp.detail = Some("AI 未返回可解析的修复脚本".into());
                    }
                    run.status = "failed".into();
                    run.phase_label = Some("Playwright 测试未通过".into());
                    run.failure_reason = Some(gate_reason.clone());
                    run.actual_behavior = Some(gate_reason.clone());
                    run.error = Some(gate_reason);
                    let fin = now_ms();
                    run.finished_at = Some(fin);
                    run.duration_ms = Some(fin.saturating_sub(run.started_at));
                    runner.emit(run).await;
                    return Ok(());
                };

                current_spec = healed;
                if let Some(cp) = run.checkpoints.last_mut() {
                    cp.status = "passed".into();
                    cp.duration_ms = Some(now_ms().saturating_sub(heal_start));
                    cp.detail = Some("已更新 Playwright 测试脚本，准备重新执行验证".into());
                }
                logs.push(format!(
                    "[Playwright] 🔧 第 {} 次脚本自愈完成，重新执行...",
                    heal_attempts
                ));
                run.log = logs.join("\n");
                runner.emit(run).await;
            }
        }
    }

    Ok(())
}
