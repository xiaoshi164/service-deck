import crypto from 'node:crypto';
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
    networkAnomalies: [],
    pageHtmlDigest: null,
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
    const p = String(relPath || '/').trim();
    if (/^https?:\/\//i.test(p)) return p;
    try {
      const parsedBase = new URL(base);
      const origin = parsedBase.origin;
      const basePrefix = (parsedBase.pathname || '/').replace(/\/+$/, '');
      if (!p || p === '/') return `${origin}${basePrefix}/`;
      if (p.startsWith('#') || p.startsWith('?')) return `${origin}${basePrefix}/${p}`;
      if (p.startsWith('/#') || p.startsWith('/?')) return `${origin}${basePrefix}${p}`;
      const rel = p.startsWith('/') ? p : `/${p}`;
      if (basePrefix && (rel === basePrefix || rel.startsWith(`${basePrefix}/`))) {
        return `${origin}${rel === basePrefix ? `${basePrefix}/` : rel}`;
      }
      return `${origin}${basePrefix}${rel}`;
    } catch {
      const cleanBase = base.replace(/\/+$/, '');
      return p.startsWith('/') ? `${cleanBase}${p}` : `${cleanBase}/${p}`;
    }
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
      const resourceType = resp.request().resourceType();
      const headers = typeof resp.headers === 'function' ? resp.headers() : {};
      const contentType = headers['content-type'] || headers['Content-Type'] || '';
      const lowerCt = String(contentType).toLowerCase();
      const isStaticAsset =
        resourceType === 'script' ||
        resourceType === 'stylesheet' ||
        /\.(?:m?js|css)(?:[?#]|$)/i.test(url);

      if (status >= 400 && !url.endsWith('/favicon.ico')) {
        if (evidence.browserNetworkErrors.length < 50) {
          evidence.browserNetworkErrors.push(`HTTP ${status} ${method} ${url.slice(0, 300)}`);
        }
        if (evidence.networkAnomalies.length < 60) {
          evidence.networkAnomalies.push({
            url: url.slice(0, 400),
            method,
            status,
            contentType: contentType || undefined,
            resourceType,
            reason: 'http_error',
          });
        }
      } else if (status >= 200 && status < 400 && isStaticAsset && lowerCt.includes('text/html')) {
        if (evidence.browserNetworkErrors.length < 50) {
          evidence.browserNetworkErrors.push(
            `AssetReturnedHtml: HTTP ${status} (${contentType || 'text/html'}) ${url.slice(0, 260)}`
          );
        }
        if (evidence.networkAnomalies.length < 60) {
          evidence.networkAnomalies.push({
            url: url.slice(0, 400),
            method,
            status,
            contentType: contentType || 'text/html',
            resourceType,
            reason: 'html_returned_for_asset',
          });
        }
      }
      if (
        evidence.apiCalls.length < 100 &&
        (url.includes('/api/') || resourceType === 'fetch' || resourceType === 'xhr')
      ) {
        evidence.apiCalls.push({ method, status, url: url.slice(0, 300), ts: Date.now() });
      }
      flush();
    });
    page.on('requestfailed', (req) => {
      const errText = req.failure()?.errorText || 'Failed';
      if (!errText.includes('ERR_ABORTED')) {
        const failedUrl = req.url();
        if (evidence.browserNetworkErrors.length < 50) {
          evidence.browserNetworkErrors.push(`NetworkFailed: ${errText} ${failedUrl.slice(0, 240)}`);
        }
        if (evidence.networkAnomalies.length < 60) {
          evidence.networkAnomalies.push({
            url: failedUrl.slice(0, 400),
            method: req.method(),
            status: null,
            resourceType: req.resourceType(),
            errorText: errText.slice(0, 200),
            reason: 'request_failed',
          });
        }
        flush();
      }
    });
  }

  async function capturePageHtmlDigest(page) {
    if (!page || page.isClosed()) return null;
    try {
      const digest = await page.evaluate(() => {
        const url = String(window.location?.href || '');
        const title = String(document.title || '');
        const headEl = document.head || document.querySelector('head');
        const bodyEl = document.body || document.querySelector('body');
        const headHtml = headEl ? String(headEl.outerHTML || '').slice(0, 2048) : '';
        const bodyHtml = bodyEl ? String(bodyEl.outerHTML || '').slice(0, 2048) : '';
        const combined = headHtml + '\n' + bodyHtml;
        const matches = combined.match(/(?:<%=|&lt;%=)[\s\S]*?(?:%>|%&gt;)|%PUBLIC_URL%/gi) || [];
        const uncompiledTemplateTokens = Array.from(
          new Set(matches.map((t) => t.replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').trim()))
        ).slice(0, 10);
        return {
          url,
          title,
          headHtml,
          bodyHtml,
          ...(uncompiledTemplateTokens.length > 0 ? { uncompiledTemplateTokens } : {}),
        };
      });
      evidence.pageHtmlDigest = digest;
      flush();
      return digest;
    } catch {
      return null;
    }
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
          await capturePageHtmlDigest(page);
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
      await capturePageHtmlDigest(finalPage);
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
    // Keep templates in the workspace. Only the current test process sees expanded inputs.
    inputs: Object.fromEntries(Object.entries(ctx.inputs || {}).map(([key, value]) => [
      key, typeof value === 'string' ? value.replaceAll('{{runId}}', ctx.runId) : value,
    ])),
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
