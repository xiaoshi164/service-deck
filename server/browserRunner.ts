import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import type {
  BrowserAction,
  BrowserNetworkAnomaly,
  BrowserScreenshotArtifact,
  PageHtmlDigest,
  ScenarioStep,
} from '../shared/types.js';
import { joinServiceEntryUrl } from './frontendProjectAnalyzer.js';
import { terminateProcessTreeVerified } from './portManager.js';
import { DATA_DIR } from './storage.js';

export const SCENARIO_ARTIFACTS_DIR = path.join(DATA_DIR, 'scenario-artifacts');
const MAX_ARTIFACT_RUN_DIRS = 30;

export function findLocalBrowserExecutable(): string | null {
  const envPath = process.env.SERVICEDECK_BROWSER_PATH?.trim();
  if (envPath && fs.existsSync(envPath)) return envPath;

  const localAppData = process.env.LOCALAPPDATA || '';
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';

  const candidates = [
    path.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    localAppData ? path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
    localAppData ? path.join(localAppData, 'Chromium', 'Application', 'chrome.exe') : '',
  ].filter(Boolean);

  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      // ignore
    }
  }
  return null;
}

export function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('无法分配浏览器调试端口')));
        return;
      }
      const port = addr.port;
      srv.close(() => resolve(port));
    });
  });
}

export function pruneOldArtifactDirs(): void {
  try {
    if (!fs.existsSync(SCENARIO_ARTIFACTS_DIR)) return;
    const dirs = fs
      .readdirSync(SCENARIO_ARTIFACTS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => {
        const full = path.join(SCENARIO_ARTIFACTS_DIR, d.name);
        return { full, mtime: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtime - a.mtime);
    for (const old of dirs.slice(MAX_ARTIFACT_RUN_DIRS)) {
      fs.rmSync(old.full, { recursive: true, force: true });
    }
  } catch {
    // ignore cleanup errors
  }
}

export function resolveArtifactFilePath(runId: string, fileName: string): string | null {
  const safeRe = /^[a-zA-Z0-9._-]+$/;
  if (
    !safeRe.test(runId) ||
    !safeRe.test(fileName) ||
    runId.includes('..') ||
    fileName.includes('..') ||
    !fileName.toLowerCase().endsWith('.png')
  ) {
    return null;
  }
  const full = path.join(SCENARIO_ARTIFACTS_DIR, runId, fileName);
  const resolved = path.resolve(full);
  const baseResolved = path.resolve(SCENARIO_ARTIFACTS_DIR);
  if (!resolved.startsWith(baseResolved + path.sep)) return null;
  if (!fs.existsSync(resolved)) return null;
  return resolved;
}

export class CdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >();
  public consoleErrors: string[] = [];
  public networkErrors: string[] = [];
  public networkAnomalies: BrowserNetworkAnomaly[] = [];
  private inflightRequests = new Map<
    string,
    { url: string; method: string; resourceType?: string }
  >();

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(String(data)) as {
          id?: number;
          result?: Record<string, unknown>;
          error?: { message?: string };
          method?: string;
          params?: Record<string, unknown>;
        };
        if (typeof msg.id === 'number') {
          const entry = this.pending.get(msg.id);
          if (entry) {
            clearTimeout(entry.timer);
            this.pending.delete(msg.id);
            if (msg.error) {
              entry.reject(new Error(msg.error.message || 'CDP 命令执行失败'));
            } else {
              entry.resolve(msg.result || {});
            }
          }
          return;
        }
        this.handleEvent(msg.method || '', msg.params || {});
      } catch {
        // ignore malformed frames
      }
    });
    ws.on('close', () => {
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error('浏览器调试连接已断开'));
      }
      this.pending.clear();
    });
  }

  private handleEvent(method: string, params: Record<string, unknown>): void {
    if (method === 'Runtime.consoleAPICalled' && params.type === 'error') {
      const args = Array.isArray(params.args) ? params.args : [];
      const text = args
        .map((a: Record<string, unknown>) => {
          if (typeof a?.value === 'string') return a.value;
          if (a?.value !== undefined) return JSON.stringify(a.value);
          if (typeof a?.description === 'string') return a.description;
          return '';
        })
        .filter(Boolean)
        .join(' ')
        .trim();
      if (text && this.consoleErrors.length < 50) {
        this.consoleErrors.push(`console.error: ${text.slice(0, 500)}`);
      }
    } else if (method === 'Runtime.exceptionThrown') {
      const details = (params.exceptionDetails || {}) as Record<string, unknown>;
      const ex = (details.exception || {}) as Record<string, unknown>;
      const desc =
        (typeof ex.description === 'string' && ex.description) ||
        (typeof details.text === 'string' && details.text) ||
        'Uncaught JS exception';
      if (this.consoleErrors.length < 50) {
        this.consoleErrors.push(`Uncaught: ${desc.slice(0, 500)}`);
      }
    } else if (method === 'Log.entryAdded') {
      const entry = (params.entry || {}) as Record<string, unknown>;
      if (entry.level === 'error' && typeof entry.text === 'string' && this.consoleErrors.length < 50) {
        this.consoleErrors.push(`browser.log: ${entry.text.slice(0, 500)}`);
      }
    } else if (method === 'Network.requestWillBeSent') {
      const requestId = String(params.requestId || '');
      const req = (params.request || {}) as Record<string, unknown>;
      const url = String(req.url || '');
      const reqMethod = String(req.method || 'GET').toUpperCase();
      const resourceType = typeof params.type === 'string' ? params.type.toLowerCase() : undefined;
      if (requestId && url) {
        if (this.inflightRequests.size > 500) {
          const oldest = this.inflightRequests.keys().next().value;
          if (oldest) this.inflightRequests.delete(oldest);
        }
        this.inflightRequests.set(requestId, { url, method: reqMethod, resourceType });
      }
    } else if (method === 'Network.responseReceived') {
      const requestId = String(params.requestId || '');
      const reqMeta = requestId ? this.inflightRequests.get(requestId) : undefined;
      const resp = (params.response || {}) as Record<string, unknown>;
      const status = Number(resp.status || 0);
      const url = String(resp.url || reqMeta?.url || '');
      const reqMethod = reqMeta?.method || 'GET';
      const resourceType =
        (typeof params.type === 'string' && params.type.toLowerCase()) ||
        reqMeta?.resourceType ||
        undefined;
      const headers = (resp.headers || {}) as Record<string, unknown>;
      let headerCt = '';
      for (const [hk, hv] of Object.entries(headers)) {
        if (hk.toLowerCase() === 'content-type' && typeof hv === 'string') {
          headerCt = hv;
          break;
        }
      }
      const mimeType = typeof resp.mimeType === 'string' ? resp.mimeType : '';
      const contentType = (headerCt || mimeType).trim() || undefined;
      const lowerCt = (contentType || '').toLowerCase();
      const isStaticCodeAsset =
        resourceType === 'script' ||
        resourceType === 'stylesheet' ||
        /\.(?:m?js|css)(?:[?#]|$)/i.test(url);

      if (status >= 400 && !url.endsWith('/favicon.ico')) {
        if (this.networkErrors.length < 50) {
          this.networkErrors.push(`HTTP ${status} ${url.slice(0, 300)}`);
        }
        if (this.networkAnomalies.length < 60) {
          this.networkAnomalies.push({
            url: url.slice(0, 400),
            method: reqMethod,
            status,
            contentType,
            resourceType,
            reason: 'http_error',
          });
        }
      } else if (
        status >= 200 &&
        status < 400 &&
        isStaticCodeAsset &&
        lowerCt.includes('text/html')
      ) {
        if (this.networkErrors.length < 50) {
          this.networkErrors.push(
            `AssetReturnedHtml: HTTP ${status} (${contentType || 'text/html'}) ${url.slice(0, 260)}`
          );
        }
        if (this.networkAnomalies.length < 60) {
          this.networkAnomalies.push({
            url: url.slice(0, 400),
            method: reqMethod,
            status,
            contentType: contentType || 'text/html',
            resourceType,
            reason: 'html_returned_for_asset',
          });
        }
      }
    } else if (method === 'Network.loadingFailed') {
      const requestId = String(params.requestId || '');
      const reqMeta = requestId ? this.inflightRequests.get(requestId) : undefined;
      const canceled = Boolean(params.canceled);
      const errText = String(params.errorText || 'Failed');
      const resourceType =
        (typeof params.type === 'string' && params.type.toLowerCase()) ||
        reqMeta?.resourceType ||
        undefined;
      if (!canceled && !errText.includes('ERR_ABORTED')) {
        const failedUrl = reqMeta?.url || '';
        if (this.networkErrors.length < 50) {
          this.networkErrors.push(
            failedUrl
              ? `NetworkFailed: ${errText} ${failedUrl.slice(0, 260)}`
              : `NetworkFailed: ${errText.slice(0, 300)}`
          );
        }
        if (this.networkAnomalies.length < 60) {
          this.networkAnomalies.push({
            url: (failedUrl || '(unknown)').slice(0, 400),
            method: reqMeta?.method,
            status: null,
            resourceType,
            errorText: errText.slice(0, 200),
            reason: 'request_failed',
          });
        }
      }
    }
  }

  public send(method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      if (this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error('浏览器调试连接未打开'));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 调用超时: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  public async evalValue<T = unknown>(expression: string, timeoutMs = 15_000): Promise<T> {
    const res = await this.send(
      'Runtime.evaluate',
      {
        expression,
        awaitPromise: true,
        returnByValue: true,
      },
      timeoutMs
    );
    const exceptionDetails = res.exceptionDetails as Record<string, unknown> | undefined;
    if (exceptionDetails) {
      const ex = (exceptionDetails.exception || {}) as Record<string, unknown>;
      throw new Error(String(ex.description || exceptionDetails.text || '页面脚本执行异常'));
    }
    const result = (res.result || {}) as Record<string, unknown>;
    return result.value as T;
  }

  public async capturePageHtmlDigest(timeoutMs = 5_000): Promise<PageHtmlDigest | undefined> {
    try {
      return await this.evalValue<PageHtmlDigest>(PAGE_HTML_DIGEST_SCRIPT, timeoutMs);
    } catch {
      return undefined;
    }
  }

  public close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

export const DOM_FINDER_SNIPPET = `
function __sdFind(sel) {
  if (!sel) return null;
  if (sel.startsWith('text=')) {
    const target = sel.slice(5).trim();
    if (!target) return null;
    const all = Array.from(document.querySelectorAll('button, a, [role="button"], input[type="submit"], input[type="button"], label, span, div, li, p, h1, h2, h3, h4'));
    const visible = all.filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    const exact = visible.find((el) => (el.innerText || el.value || '').trim() === target);
    if (exact) return exact;
    const partial = visible
      .filter((el) => (el.innerText || el.value || '').trim().includes(target))
      .sort((a, b) => (a.innerText || '').length - (b.innerText || '').length);
    return partial[0] || null;
  }
  if (sel.startsWith('placeholder=')) {
    const ph = sel.slice(12).trim();
    const inputs = Array.from(document.querySelectorAll('input, textarea'));
    return inputs.find((el) => (el.getAttribute('placeholder') || '').includes(ph)) || null;
  }
  return document.querySelector(sel);
}
`;

export const DOM_SNAPSHOT_SCRIPT = `(() => {
  const isVisible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const st = window.getComputedStyle(el);
    return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) !== 0;
  };
  const safeId = (id) => /^[a-zA-Z][a-zA-Z0-9_-]*$/.test(id);
  const pickSelector = (el) => {
    const tid = el.getAttribute('data-testid') || el.getAttribute('data-test');
    if (tid) return '[data-testid="' + tid.replace(/"/g, '\\\\"') + '"]';
    if (el.id && safeId(el.id)) return '#' + el.id;
    const tag = el.tagName.toLowerCase();
    const name = el.getAttribute('name');
    if ((tag === 'input' || tag === 'textarea' || tag === 'select') && name) {
      return tag + '[name="' + name.replace(/"/g, '\\\\"') + '"]';
    }
    const ph = el.getAttribute('placeholder');
    if ((tag === 'input' || tag === 'textarea') && ph && ph.trim().length > 0 && ph.trim().length <= 40) {
      return 'placeholder=' + ph.trim();
    }
    const txt = (el.innerText || el.value || '').trim().replace(/\\s+/g, ' ');
    if (txt && txt.length <= 30 && (tag === 'button' || tag === 'a' || el.getAttribute('role') === 'button')) {
      return 'text=' + txt;
    }
    if (el.getAttribute('aria-label')) {
      return '[aria-label="' + el.getAttribute('aria-label').replace(/"/g, '\\\\"') + '"]';
    }
    const siblings = el.parentElement ? Array.from(el.parentElement.children).filter((c) => c.tagName === el.tagName) : [];
    const idx = siblings.indexOf(el) + 1;
    return tag + (siblings.length > 1 ? ':nth-of-type(' + idx + ')' : '');
  };
  const nodes = Array.from(document.querySelectorAll('a, button, input, textarea, select, [role="button"], [role="link"], [role="textbox"], [onclick]'));
  const elements = [];
  for (const el of nodes) {
    if (!isVisible(el)) continue;
    const tag = el.tagName.toLowerCase();
    const type = el.getAttribute('type') || undefined;
    const text = (el.innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 60);
    const placeholder = (el.getAttribute('placeholder') || '').trim().slice(0, 60) || undefined;
    const val = (tag === 'input' || tag === 'textarea' || tag === 'select') && type !== 'password'
      ? String(el.value || '').slice(0, 40)
      : undefined;
    elements.push({
      tag,
      type,
      text: text || undefined,
      placeholder,
      value: val || undefined,
      href: tag === 'a' ? (el.getAttribute('href') || '').slice(0, 100) : undefined,
      selector: pickSelector(el),
    });
    if (elements.length >= 60) break;
  }
  const bodyText = String(document.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 1800);
  return {
    url: window.location.href,
    title: document.title || '',
    bodyText,
    elements,
  };
})()`;

export const PAGE_HTML_DIGEST_SCRIPT = `(() => {
  const url = String(window.location?.href || '');
  const title = String(document.title || '');
  const headEl = document.head || document.querySelector('head');
  const bodyEl = document.body || document.querySelector('body');
  const headHtml = headEl ? String(headEl.outerHTML || '').slice(0, 2048) : '';
  const bodyHtml = bodyEl ? String(bodyEl.outerHTML || '').slice(0, 2048) : '';
  const combined = headHtml + '\\n' + bodyHtml;
  const matches = combined.match(/(?:<%=|&lt;%=)[\\s\\S]*?(?:%>|%&gt;)|%PUBLIC_URL%/gi) || [];
  const uncompiledTemplateTokens = Array.from(
    new Set(matches.map((t) => t.replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').trim()))
  ).slice(0, 10);
  return {
    url,
    title,
    headHtml,
    bodyHtml,
    uncompiledTemplateTokens: uncompiledTemplateTokens.length > 0 ? uncompiledTemplateTokens : undefined,
  };
})()`;

export function resolveTargetUrl(rawUrl: string | undefined, baseUrl: string | undefined): string {
  const trimmed = (rawUrl || '').trim();
  const rawBase = (baseUrl || '').trim();
  const baseNoSlash = rawBase.replace(/\/+$/, '');
  if (!trimmed) {
    if (!rawBase) {
      throw new Error('页面地址为空且未能自动推导出 SERVICEDECK_SERVICE_URL，请填写完整 URL');
    }
    return joinServiceEntryUrl(rawBase, '/');
  }
  const expanded = trimmed.replace(/\$\{?SERVICEDECK_SERVICE_URL\}?/g, baseNoSlash);
  if (/^https?:\/\//i.test(expanded)) return expanded;
  if (!rawBase) {
    throw new Error(`相对路径「${trimmed}」需要服务已配置或探测到端口（SERVICEDECK_SERVICE_URL）`);
  }
  return joinServiceEntryUrl(rawBase, expanded);
}

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

export async function waitForCdpWsUrl(debugPort: number, isCancelled: () => boolean): Promise<string> {
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    if (isCancelled()) throw new Error('已手动终止测试');
    try {
      const resp = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
      if (resp.ok) {
        const list = (await resp.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
        const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
      }
    } catch {
      // browser still booting
    }
    await sleep(150);
  }
  throw new Error('等待本地浏览器 CDP 调试端口就绪超时');
}

export function connectWs(wsUrl: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
      reject(new Error('连接浏览器 CDP WebSocket 超时'));
    }, 8000);
    ws.once('open', () => {
      clearTimeout(timer);
      resolve(ws);
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

export interface RunBrowserStepOptions {
  runId: string;
  step: ScenarioStep;
  baseUrl?: string;
  onLogUpdate?: (accumulatedLog: string, screenshots: BrowserScreenshotArtifact[]) => void;
  onPid?: (pid: number | undefined) => void;
  isCancelled: () => boolean;
}

export interface RunBrowserStepResult {
  ok: boolean;
  cancelled?: boolean;
  output: string;
  screenshots: BrowserScreenshotArtifact[];
  browserConsoleErrors: string[];
  browserNetworkErrors: string[];
  error?: string;
}

export async function runBrowserScenarioStep(
  opts: RunBrowserStepOptions
): Promise<RunBrowserStepResult> {
  const actions: BrowserAction[] = opts.step.browserActions || [];
  if (actions.length === 0) {
    return {
      ok: false,
      output: '',
      screenshots: [],
      browserConsoleErrors: [],
      browserNetworkErrors: [],
      error: '页面自动化步骤未配置任何浏览器动作',
    };
  }

  const browserExe = findLocalBrowserExecutable();
  if (!browserExe) {
    return {
      ok: false,
      output: '',
      screenshots: [],
      browserConsoleErrors: [],
      browserNetworkErrors: [],
      error:
        '未在本机找到 Microsoft Edge 或 Google Chrome，请安装 Edge/Chrome 或通过环境变量 SERVICEDECK_BROWSER_PATH 指定浏览器路径',
    };
  }

  const debugPort = await getFreePort();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'servicedeck-browser-'));
  const headed = opts.step.browserHeaded === true;
  const args = [
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-popup-blocking',
    '--disable-background-networking',
    '--window-size=1280,800',
    ...(headed ? [] : ['--headless=new', '--disable-gpu']),
    'about:blank',
  ];

  const logs: string[] = [];
  const screenshots: BrowserScreenshotArtifact[] = [];
  let shotSeq = 1;
  const safeRunId = opts.runId.replace(/[^a-zA-Z0-9._-]/g, '_');

  const pushLine = (line: string) => {
    logs.push(line);
    opts.onLogUpdate?.(logs.join('\n'), [...screenshots]);
  };

  pushLine(
    `[Browser] 启动浏览器: ${path.basename(browserExe)} (${headed ? '可视化窗口' : '无头模式'})`
  );

  const child = spawn(browserExe, args, {
    windowsHide: !headed,
    stdio: 'ignore',
  });
  opts.onPid?.(child.pid);

  let client: CdpClient | null = null;
  let stepError: string | undefined;

  const captureScreenshot = async (label: string): Promise<void> => {
    if (!client) return;
    try {
      const res = await client.send('Page.captureScreenshot', { format: 'png' }, 15_000);
      const b64 = String(res.data || '');
      if (!b64) return;
      const runDir = path.join(SCENARIO_ARTIFACTS_DIR, safeRunId);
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
        url: `/api/scenarios/artifacts/${encodeURIComponent(safeRunId)}/${encodeURIComponent(fileName)}`,
        ts: Date.now(),
        pageUrl,
      });
      pushLine(`  📸 已保存截图: ${label}`);
    } catch (err: unknown) {
      pushLine(`  ⚠ 截图失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const waitForElement = async (selector: string, timeoutMs: number): Promise<void> => {
    const deadline = Date.now() + Math.max(500, timeoutMs);
    while (Date.now() < deadline) {
      if (opts.isCancelled()) throw new Error('已手动终止测试');
      const found = await client!.evalValue<boolean>(
        `(() => { ${DOM_FINDER_SNIPPET} return Boolean(__sdFind(${JSON.stringify(selector)})); })()`
      );
      if (found) return;
      await sleep(150);
    }
    throw new Error(`等待元素超时 (${Math.round(timeoutMs / 1000)}s): ${selector}`);
  };

  try {
    const wsUrl = await waitForCdpWsUrl(debugPort, opts.isCancelled);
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

    for (let i = 0; i < actions.length; i++) {
      if (opts.isCancelled()) {
        return {
          ok: false,
          cancelled: true,
          output: logs.join('\n'),
          screenshots,
          browserConsoleErrors: client.consoleErrors,
          browserNetworkErrors: client.networkErrors,
          error: '已手动终止浏览器测试',
        };
      }

      const act = actions[i];
      const timeoutMs = act.timeoutMs && act.timeoutMs > 0 ? act.timeoutMs : 10_000;
      const prefix = `[#${i + 1} ${act.kind}]`;

      if (act.kind === 'goto') {
        const targetUrl = resolveTargetUrl(act.url, opts.baseUrl);
        pushLine(`${prefix} 打开页面: ${targetUrl}`);
        const navRes = await client.send('Page.navigate', { url: targetUrl }, Math.max(timeoutMs, 15_000));
        if (navRes.errorText) {
          throw new Error(`页面打开失败: ${String(navRes.errorText)}`);
        }
        // Wait for document.readyState === 'complete'
        const navDeadline = Date.now() + Math.max(timeoutMs, 15_000);
        while (Date.now() < navDeadline) {
          if (opts.isCancelled()) throw new Error('已手动终止测试');
          try {
            const state = await client.evalValue<string>('document.readyState', 3000);
            if (state === 'complete') break;
          } catch {
            // page may still be transitioning
          }
          await sleep(150);
        }
        await sleep(250);
      } else if (act.kind === 'wait_selector') {
        const sel = (act.selector || '').trim();
        if (!sel) throw new Error(`${prefix} 请填写要等待的元素选择器`);
        pushLine(`${prefix} 等待元素出现: ${sel}`);
        await waitForElement(sel, timeoutMs);
      } else if (act.kind === 'fill') {
        const sel = (act.selector || '').trim();
        if (!sel) throw new Error(`${prefix} 请填写输入框选择器`);
        const val = act.value ?? '';
        pushLine(`${prefix} 填充输入框 ${sel} = ${JSON.stringify(val)}`);
        await waitForElement(sel, timeoutMs);
        const okFill = await client.evalValue<boolean>(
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
        if (!okFill) throw new Error(`未能填充元素: ${sel}`);
      } else if (act.kind === 'click') {
        const sel = (act.selector || '').trim();
        if (!sel) throw new Error(`${prefix} 请填写点击目标选择器或 text=文案`);
        pushLine(`${prefix} 点击元素: ${sel}`);
        await waitForElement(sel, timeoutMs);
        const okClick = await client.evalValue<boolean>(
          `(() => {
            ${DOM_FINDER_SNIPPET}
            const el = __sdFind(${JSON.stringify(sel)});
            if (!el) return false;
            el.scrollIntoView({ block: 'center' });
            el.click();
            return true;
          })()`
        );
        if (!okClick) throw new Error(`未能点击元素: ${sel}`);
        await sleep(200);
      } else if (act.kind === 'press') {
        const key = (act.value || 'Enter').trim();
        pushLine(`${prefix} 按键: ${key}`);
        await client.send('Input.dispatchKeyEvent', {
          type: 'keyDown',
          key,
          code: key === 'Enter' ? 'Enter' : key,
          windowsVirtualKeyCode: key === 'Enter' ? 13 : key === 'Escape' ? 27 : key === 'Tab' ? 9 : 0,
        });
        await client.send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key,
          code: key === 'Enter' ? 'Enter' : key,
        });
        await sleep(150);
      } else if (act.kind === 'wait') {
        const ms = Math.max(0, act.delayMs ?? 1000);
        pushLine(`${prefix} 等待 ${ms}ms`);
        const end = Date.now() + ms;
        while (Date.now() < end) {
          if (opts.isCancelled()) throw new Error('已手动终止测试');
          await sleep(Math.min(150, end - Date.now()));
        }
      } else if (act.kind === 'assert_text') {
        const expected = (act.value || '').trim();
        if (!expected) throw new Error(`${prefix} 请填写期望的页面文本`);
        const sel = (act.selector || '').trim();
        pushLine(`${prefix} 断言页面${sel ? ` (${sel})` : ''}包含文本: ${expected}`);
        const deadline = Date.now() + timeoutMs;
        let matched = false;
        let lastSample = '';
        while (Date.now() < deadline) {
          if (opts.isCancelled()) throw new Error('已手动终止测试');
          const text = await client.evalValue<string>(
            `(() => {
              ${DOM_FINDER_SNIPPET}
              const target = ${sel ? `__sdFind(${JSON.stringify(sel)})` : 'document.body'};
              return target ? String(target.innerText || target.textContent || '') : '';
            })()`
          );
          lastSample = text || '';
          if (lastSample.includes(expected)) {
            matched = true;
            break;
          }
          await sleep(200);
        }
        if (!matched) {
          throw new Error(
            `文本断言失败：未在页面中找到「${expected}」（当前页面文本片段：${lastSample.trim().slice(0, 160)}）`
          );
        }
      } else if (act.kind === 'assert_url') {
        const expected = (act.url || act.value || '').trim();
        if (!expected) throw new Error(`${prefix} 请填写期望的 URL 片段`);
        pushLine(`${prefix} 断言 URL 包含: ${expected}`);
        const deadline = Date.now() + timeoutMs;
        let curUrl = '';
        let matched = false;
        while (Date.now() < deadline) {
          if (opts.isCancelled()) throw new Error('已手动终止测试');
          curUrl = await client.evalValue<string>('window.location.href');
          if (curUrl.includes(expected)) {
            matched = true;
            break;
          }
          await sleep(150);
        }
        if (!matched) {
          throw new Error(`URL 断言失败：期望包含「${expected}」，实际为「${curUrl}」`);
        }
      } else if (act.kind === 'screenshot') {
        const label = (act.label || act.value || `步骤 #${i + 1} 截图`).trim();
        await captureScreenshot(label);
      }
    }

    if (opts.step.browserFailOnConsoleError && client.consoleErrors.length > 0) {
      throw new Error(
        `检测到 ${client.consoleErrors.length} 条浏览器控制台异常：${client.consoleErrors[0]}`
      );
    }
    if (opts.step.browserFailOnNetworkError && client.networkErrors.length > 0) {
      throw new Error(
        `检测到 ${client.networkErrors.length} 条失败网络请求：${client.networkErrors[0]}`
      );
    }

    pushLine(
      `✓ 页面自动化执行完成（${actions.length} 个动作，截图 ${screenshots.length} 张，Console 报错 ${client.consoleErrors.length} 条，网络报错 ${client.networkErrors.length} 条）`
    );

    return {
      ok: true,
      output: logs.join('\n'),
      screenshots,
      browserConsoleErrors: client.consoleErrors,
      browserNetworkErrors: client.networkErrors,
    };
  } catch (err: unknown) {
    stepError = err instanceof Error ? err.message : String(err);
    pushLine(`✖ ${stepError}`);
    if (!opts.isCancelled() && client) {
      await captureScreenshot('失败现场截图');
    }
    return {
      ok: false,
      cancelled: opts.isCancelled() ? true : undefined,
      output: logs.join('\n'),
      screenshots,
      browserConsoleErrors: client?.consoleErrors || [],
      browserNetworkErrors: client?.networkErrors || [],
      error: stepError,
    };
  } finally {
    opts.onPid?.(undefined);
    client?.close();
    if (child.pid) {
      await terminateProcessTreeVerified([child.pid], 3000);
    }
    try {
      fs.rmSync(profileDir, { recursive: true, force: true });
    } catch {
      // ignore transient Windows profile lock
    }
  }
}
