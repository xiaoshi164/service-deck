import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ActiveAuthCaptureInfo,
  AppConfig,
  GroupScenario,
  PlaywrightAuthRoleInfo,
  ServiceConfig,
  ServiceGroup,
} from '../shared/types.js';
import { findLocalBrowserExecutable, resolveTargetUrl } from './browserRunner.js';
import { resolveServiceExecution } from './envResolver.js';
import { terminateProcessTreeVerified } from './portManager.js';
import type { ProcessManager } from './processManager.js';
import { discoverAllRuntimes } from './runtimeManager.js';
import {
  PLAYWRIGHT_WORKSPACE_DIR,
  ensurePlaywrightWorkspace,
} from './playwrightRunner.js';

export const SD_AUTH_CAPTURE_SCRIPT = `import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { chromium } from '@playwright/test';

const cfgRaw = process.env.SERVICEDECK_CAPTURE_CFG;
if (!cfgRaw) {
  process.stderr.write('Missing SERVICEDECK_CAPTURE_CFG\\n');
  process.exit(2);
}
const cfg = JSON.parse(cfgRaw);

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

const browser = await chromium.launch({
  headless: false,
  executablePath: cfg.browserExe,
  args: ['--no-first-run', '--no-default-browser-check'],
});

const ctxOpts = { viewport: { width: 1280, height: 820 } };
if (cfg.outFile && fs.existsSync(cfg.outFile)) {
  try {
    ctxOpts.storageState = cfg.outFile;
  } catch {
    // start clean if existing file is corrupted
  }
}

const context = await browser.newContext(ctxOpts);
const page = await context.newPage();

let finished = false;
async function cleanup(code = 0) {
  if (finished) return;
  finished = true;
  try {
    await browser.close();
  } catch {
    // ignore
  }
  process.exit(code);
}

browser.on('disconnected', () => {
  if (!finished) {
    emit({ event: 'closed' });
    finished = true;
    process.exit(0);
  }
});

try {
  await page.goto(cfg.targetUrl, { waitUntil: 'domcontentloaded', timeout: 25000 });
} catch {
  // allow manual navigation even if initial page load is slow
}

emit({ event: 'ready', url: page.url() });

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const cmd = String(line || '').trim().toUpperCase();
  if (cmd === 'SAVE') {
    try {
      fs.mkdirSync(path.dirname(cfg.outFile), { recursive: true });
      await context.storageState({ path: cfg.outFile });
      const raw = fs.readFileSync(cfg.outFile, 'utf-8');
      const parsed = JSON.parse(raw);
      emit({
        event: 'saved',
        cookies: Array.isArray(parsed.cookies) ? parsed.cookies.length : 0,
        origins: Array.isArray(parsed.origins) ? parsed.origins.length : 0,
        bytes: Buffer.byteLength(raw, 'utf-8'),
      });
      await cleanup(0);
    } catch (err) {
      emit({ event: 'error', message: err instanceof Error ? err.message : String(err) });
      await cleanup(1);
    }
  } else if (cmd === 'CANCEL') {
    emit({ event: 'cancelled' });
    await cleanup(0);
  }
});
`;

export function safeAuthSegment(name: string, fallback = 'default'): string {
  const cleaned = String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || fallback;
}

export function getGroupAuthStatesDir(groupId: string): string {
  const safeGid = String(groupId || 'default').replace(/[^a-zA-Z0-9._-]/g, '_');
  return path.join(PLAYWRIGHT_WORKSPACE_DIR, 'auth-states', safeGid);
}

export function isLikelySecretParamKey(key: string): boolean {
  return /(pass|pwd|secret|token|cookie|auth|credential|api.?key|密码|口令|密钥|令牌)/i.test(
    key || ''
  );
}

export interface ResolvedScenarioInputs {
  values: Record<string, string>;
  secretKeys: Set<string>;
  labels: Record<string, string>;
}

export function resolveEffectiveScenarioInputs(params: {
  group?: ServiceGroup;
  scenario: GroupScenario;
  runtimeOverrides?: Record<string, string>;
}): ResolvedScenarioInputs {
  const { group, scenario, runtimeOverrides } = params;
  const values: Record<string, string> = {};
  const secretKeys = new Set<string>();
  const labels: Record<string, string> = {};

  // 1. Group-level shared test accounts / parameters
  for (const item of group?.scenarioParams || []) {
    const k = String(item.key || '').trim();
    if (!k) continue;
    if (String(item.value ?? '').trim()) {
      values[k] = String(item.value);
    }
    if (item.label?.trim()) labels[k] = item.label.trim();
    if (item.secret === true || isLikelySecretParamKey(k)) {
      secretKeys.add(k);
    }
  }

  // 2. Scenario AI preflight inputValues
  for (const f of scenario.preflight?.inputs || []) {
    if (f.key?.trim() && f.label?.trim()) {
      labels[f.key.trim()] = f.label.trim();
    }
  }
  for (const [k, v] of Object.entries(scenario.inputValues || {})) {
    const key = k.trim();
    if (!key) continue;
    if (String(v ?? '').trim()) {
      values[key] = String(v);
    }
    if (isLikelySecretParamKey(key)) secretKeys.add(key);
  }

  // 3. Scenario-level custom parameters / overrides
  for (const item of scenario.customParams || []) {
    const k = String(item.key || '').trim();
    if (!k) continue;
    if (String(item.value ?? '').trim()) {
      values[k] = String(item.value);
    }
    if (item.label?.trim()) labels[k] = item.label.trim();
    if (item.secret === true || isLikelySecretParamKey(k)) {
      secretKeys.add(k);
    }
  }

  // 4. Runtime one-shot overrides
  for (const [k, v] of Object.entries(runtimeOverrides || {})) {
    const key = k.trim();
    if (!key) continue;
    if (String(v ?? '').trim()) {
      values[key] = String(v);
    }
    if (isLikelySecretParamKey(key)) secretKeys.add(key);
  }

  return { values, secretKeys, labels };
}

export function formatPromptInputLines(resolved: ResolvedScenarioInputs): string {
  const entries = Object.entries(resolved.values).filter(([, v]) => String(v).trim().length > 0);
  if (entries.length === 0) return '';
  return entries
    .map(([k, v]) => {
      const lbl = resolved.labels[k] ? ` (${resolved.labels[k]})` : '';
      if (resolved.secretKeys.has(k)) {
        return `- ${k}${lbl} [敏感凭据 · 已注入运行时]: **严禁在脚本里写死明文**，请务必通过 \`sd.inputs[${JSON.stringify(k)}]\` 读取`;
      }
      return `- ${k}${lbl}: ${v}（运行时可通过 \`sd.inputs[${JSON.stringify(k)}]\` 读取）`;
    })
    .join('\n');
}

export function readAuthRoleInfo(filePath: string, roleName: string): PlaywrightAuthRoleInfo | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    const st = fs.statSync(filePath);
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Record<string, unknown>;
    return {
      role: roleName,
      filePath,
      updatedAt: Math.round(st.mtimeMs),
      cookieCount: Array.isArray(parsed.cookies) ? parsed.cookies.length : 0,
      originCount: Array.isArray(parsed.origins) ? parsed.origins.length : 0,
      bytes: st.size,
    };
  } catch {
    return null;
  }
}

export function listGroupAuthRoles(groupId: string): PlaywrightAuthRoleInfo[] {
  const dir = getGroupAuthStatesDir(groupId);
  if (!fs.existsSync(dir)) return [];
  const roles: PlaywrightAuthRoleInfo[] = [];
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    const role = f.replace(/\.json$/i, '');
    const info = readAuthRoleInfo(path.join(dir, f), role);
    if (info) roles.push(info);
  }
  return roles.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function deleteGroupAuthRole(groupId: string, role: string): boolean {
  const safeRole = safeAuthSegment(role, '');
  if (!safeRole) return false;
  const target = path.join(getGroupAuthStatesDir(groupId), `${safeRole}.json`);
  if (!fs.existsSync(target)) return false;
  fs.unlinkSync(target);
  return true;
}

interface ActiveCaptureSession {
  info: ActiveAuthCaptureInfo;
  outFile: string;
  child: ChildProcess;
  waitEvent: (timeoutMs: number) => Promise<Record<string, unknown>>;
  dispose: () => void;
}

export class PlaywrightAuthVault {
  private sessions = new Map<string, ActiveCaptureSession>();

  public getActiveCapture(groupId: string): ActiveAuthCaptureInfo | null {
    return this.sessions.get(groupId)?.info || null;
  }

  public async startCapture(params: {
    group: ServiceGroup;
    config: AppConfig;
    pm: ProcessManager;
    role: string;
    serviceId?: string;
    startUrl?: string;
    presetName?: string;
  }): Promise<ActiveAuthCaptureInfo> {
    const { group, config, pm, role, serviceId, startUrl, presetName } = params;
    const safeRole = safeAuthSegment(role, '');
    if (!safeRole) {
      throw new Error('请输入有效的角色标识（例如 buyer、admin、operator）');
    }

    const browserExe = findLocalBrowserExecutable();
    if (!browserExe) {
      throw new Error('未在本机找到 Microsoft Edge 或 Google Chrome 浏览器');
    }

    // Cancel any existing open capture session in this group first
    const existing = this.sessions.get(group.id);
    if (existing) {
      await this.finishCapture(group.id, existing.info.sessionId, 'cancel').catch(() => {});
    }

    // Resolve target URL (and auto-start target service if stopped)
    let resolvedUrl = (startUrl || '').trim();
    if (!/^https?:\/\//i.test(resolvedUrl)) {
      const memberSvcs: ServiceConfig[] = group.items
        .map((it) => config.services.find((s) => s.id === it.serviceId))
        .filter((s): s is ServiceConfig => Boolean(s));
      const targetSvc =
        (serviceId ? memberSvcs.find((s) => s.id === serviceId) : undefined) ||
        memberSvcs.find((s) => s.port && !/api|backend|gateway|server/i.test(s.name)) ||
        memberSvcs.find((s) => s.port) ||
        memberSvcs[0];
      if (!targetSvc) {
        throw new Error('当前分组内没有可用的服务，请填写完整登录 URL（如 http://127.0.0.1:5101）');
      }
      const rt = pm.getRuntime(targetSvc.id);
      if (rt.status !== 'running') {
        await pm.startService(targetSvc, config, {
          presetName: presetName || group.defaultPresetName,
          clearPreviousLogs: false,
        });
        await pm.waitForServiceReady(targetSvc.id, 30_000);
      }
      const afterRt = pm.getRuntime(targetSvc.id);
      const allRuntimes = await discoverAllRuntimes(config);
      const { preview } = resolveServiceExecution(
        targetSvc,
        config,
        undefined,
        presetName || group.defaultPresetName,
        allRuntimes
      );
      const port = afterRt.detectedPort ?? preview.port ?? targetSvc.port;
      if (!port) {
        throw new Error(`服务「${targetSvc.name}」未配置端口，请直接输入完整登录地址`);
      }
      resolvedUrl = resolveTargetUrl(resolvedUrl || '/', `http://127.0.0.1:${port}`);
    }

    await ensurePlaywrightWorkspace(config, () => {}, () => false);
    const captureScriptPath = path.join(PLAYWRIGHT_WORKSPACE_DIR, 'sd-auth-capture.mjs');
    fs.writeFileSync(captureScriptPath, SD_AUTH_CAPTURE_SCRIPT, 'utf-8');

    const authDir = getGroupAuthStatesDir(group.id);
    fs.mkdirSync(authDir, { recursive: true });
    const outFile = path.join(authDir, `${safeRole}.json`);

    const child = spawn(process.execPath, [captureScriptPath], {
      cwd: PLAYWRIGHT_WORKSPACE_DIR,
      env: {
        ...process.env,
        PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
        SERVICEDECK_CAPTURE_CFG: JSON.stringify({
          browserExe,
          targetUrl: resolvedUrl,
          outFile,
        }),
      },
      windowsHide: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const eventQueue: Array<Record<string, unknown>> = [];
    const waiters: Array<(ev: Record<string, unknown>) => void> = [];
    let stderrTail = '';
    let stdoutBuf = '';

    const pushEvent = (ev: Record<string, unknown>) => {
      const w = waiters.shift();
      if (w) w(ev);
      else eventQueue.push(ev);
    };

    child.stdout?.on('data', (chunk) => {
      stdoutBuf += String(chunk);
      let idx = stdoutBuf.indexOf('\n');
      while (idx !== -1) {
        const line = stdoutBuf.slice(0, idx).trim();
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (line.startsWith('{')) {
          try {
            pushEvent(JSON.parse(line) as Record<string, unknown>);
          } catch {
            // ignore non-json stdout
          }
        }
        idx = stdoutBuf.indexOf('\n');
      }
    });
    child.stderr?.on('data', (chunk) => {
      stderrTail = (stderrTail + String(chunk)).slice(-1500);
    });
    child.on('close', () => {
      this.sessions.delete(group.id);
      pushEvent({ event: 'closed', stderr: stderrTail });
    });

    const waitEvent = (timeoutMs: number): Promise<Record<string, unknown>> => {
      if (eventQueue.length > 0) return Promise.resolve(eventQueue.shift()!);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const pos = waiters.indexOf(onEv);
          if (pos !== -1) waiters.splice(pos, 1);
          reject(new Error(`人工登录录制浏览器响应超时 (${Math.round(timeoutMs / 1000)}s)`));
        }, timeoutMs);
        const onEv = (ev: Record<string, unknown>) => {
          clearTimeout(timer);
          resolve(ev);
        };
        waiters.push(onEv);
      });
    };

    const readyEv = await waitEvent(25_000);
    if (readyEv.event !== 'ready') {
      if (child.pid) void terminateProcessTreeVerified([child.pid], 3000);
      throw new Error(
        `无法打开人工登录浏览器窗口: ${String(readyEv.message || readyEv.stderr || '进程提前退出')}`
      );
    }

    const sessionId = `authcap-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const info: ActiveAuthCaptureInfo = {
      sessionId,
      groupId: group.id,
      role: safeRole,
      targetUrl: resolvedUrl,
      startedAt: Date.now(),
    };
    this.sessions.set(group.id, {
      info,
      outFile,
      child,
      waitEvent,
      dispose: () => {
        if (child.pid) void terminateProcessTreeVerified([child.pid], 3000);
        this.sessions.delete(group.id);
      },
    });
    return info;
  }

  public async finishCapture(
    groupId: string,
    sessionId: string,
    action: 'save' | 'cancel'
  ): Promise<{ ok: boolean; cancelled?: boolean; role?: PlaywrightAuthRoleInfo }> {
    const sess = this.sessions.get(groupId);
    if (!sess || (sessionId && sess.info.sessionId !== sessionId)) {
      if (action === 'cancel') return { ok: true, cancelled: true };
      throw new Error('人工登录录制窗口已关闭或会话不存在，请重新点击打开浏览器');
    }

    try {
      sess.child.stdin?.write(`${action === 'save' ? 'SAVE' : 'CANCEL'}\n`);
      const ev = await sess.waitEvent(15_000);
      if (action === 'cancel') {
        return { ok: true, cancelled: true };
      }
      if (ev.event === 'saved') {
        const info = readAuthRoleInfo(sess.outFile, sess.info.role);
        if (!info) throw new Error('保存 storageState 文件后校验失败');
        return { ok: true, role: info };
      }
      if (ev.event === 'closed') {
        throw new Error('浏览器窗口在点击保存前已被关闭，请重新打开并在登录后先点「保存角色态」');
      }
      throw new Error(String(ev.message || '保存登录态失败'));
    } finally {
      sess.dispose();
    }
  }
}
