import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import type {
  UpdateAssetInfo,
  UpdateCheckResult,
  UpdateDownloadTask,
} from '../shared/types.js';
import { DATA_DIR, PROJECT_ROOT } from './storage.js';

const DEFAULT_REPO = 'xiaoshi164/service-deck';
const CACHE_TTL_MS = 5 * 60 * 1000;

export const UPDATES_DIR = path.join(DATA_DIR, 'updates');

export function getAppVersion(): string {
  try {
    const pkgPath = path.join(PROJECT_ROOT, 'package.json');
    const raw = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as { version?: string };
    if (raw.version) return raw.version;
  } catch {
    // ignore
  }
  return '2.3.0';
}

function parseSemver(raw: string): [number, number, number, boolean] {
  const cleaned = raw.trim().replace(/^[vV]/, '');
  const dashIdx = cleaned.indexOf('-');
  const core = dashIdx === -1 ? cleaned : cleaned.slice(0, dashIdx);
  const isPre = dashIdx !== -1;
  const [maj = 0, min = 0, pat = 0] = core.split('.').map((n) => Number.parseInt(n, 10) || 0);
  return [maj, min, pat, isPre];
}

export function isNewerVersion(latest: string, current: string): boolean {
  const [lmaj, lmin, lpat, lpre] = parseSemver(latest);
  const [cmaj, cmin, cpat, cpre] = parseSemver(current);
  if (lmaj !== cmaj) return lmaj > cmaj;
  if (lmin !== cmin) return lmin > cmin;
  if (lpat !== cpat) return lpat > cpat;
  return !lpre && cpre;
}

function sanitizeFilename(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, '_');
}

function verifyPeExe(filePath: string, expectedSize: number): void {
  const stat = fs.statSync(filePath);
  if (stat.size < 2) {
    throw new Error('下载文件过小或为空');
  }
  if (expectedSize > 0 && stat.size !== expectedSize) {
    throw new Error(`文件大小校验失败（期望 ${expectedSize} 字节，实际 ${stat.size} 字节）`);
  }
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(2);
    fs.readSync(fd, buf, 0, 2, 0);
    if (buf[0] !== 0x4d || buf[1] !== 0x5a) {
      throw new Error('文件校验失败：不是有效的 Windows 可执行文件 (MZ)');
    }
  } finally {
    fs.closeSync(fd);
  }
}

function buildReleaseApiUrl(): string {
  const custom = process.env.SERVICEDECK_UPDATE_API_URL?.trim();
  if (custom) return custom;
  const repo = process.env.SERVICEDECK_UPDATE_REPO?.trim() || DEFAULT_REPO;
  return `https://api.github.com/repos/${repo}/releases/latest`;
}

function buildDownloadCandidates(rawUrl: string, useMirror: boolean): Array<{ url: string; label: string }> {
  const list: Array<{ url: string; label: string }> = [];
  if (useMirror && rawUrl.startsWith('https://github.com/')) {
    list.push({ url: `https://gh-proxy.com/${rawUrl}`, label: '加速镜像 #1' });
    list.push({ url: `https://ghfast.top/${rawUrl}`, label: '加速镜像 #2' });
  }
  list.push({ url: rawUrl, label: 'GitHub 官方直连' });
  return list;
}

export function createUpdaterController(deps: {
  onTaskChange: (task: UpdateDownloadTask) => void;
}) {
  let cachedCheck: UpdateCheckResult | null = null;
  let currentTask: UpdateDownloadTask = {
    status: 'idle',
    downloadedBytes: 0,
    totalBytes: 0,
    percent: 0,
    message: '',
  };

  const publish = (task: UpdateDownloadTask) => {
    currentTask = task;
    deps.onTaskChange(task);
  };

  async function checkForUpdates(force = false): Promise<UpdateCheckResult> {
    if (!force && cachedCheck && Date.now() - cachedCheck.checkedAt < CACHE_TTL_MS) {
      return cachedCheck;
    }

    const apiUrl = buildReleaseApiUrl();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    try {
      const resp = await fetch(apiUrl, {
        signal: ctrl.signal,
        headers: {
          'User-Agent': `ServiceDeck/${getAppVersion()}`,
          Accept: 'application/vnd.github+json',
        },
      });
      if (!resp.ok) {
        throw new Error(`检查更新接口返回异常状态: HTTP ${resp.status}`);
      }
      const data = (await resp.json()) as {
        tag_name?: string;
        name?: string;
        body?: string;
        published_at?: string;
        html_url?: string;
        assets?: Array<{ name?: string; size?: number; browser_download_url?: string }>;
      };
      const tag = (data.tag_name || '').trim();
      if (!tag) throw new Error('未在 GitHub Release 中找到有效版本号');
      const latestVersion = tag.replace(/^[vV]/, '');
      const currentVersion = getAppVersion();

      let portableAsset: UpdateAssetInfo | undefined;
      let setupAsset: UpdateAssetInfo | undefined;
      let firstExe: UpdateAssetInfo | undefined;

      for (const a of data.assets || []) {
        if (!a.name || !a.browser_download_url) continue;
        const lower = a.name.toLowerCase();
        if (!lower.endsWith('.exe')) continue;
        const info: UpdateAssetInfo = {
          name: a.name,
          size: Number(a.size || 0),
          downloadUrl: a.browser_download_url,
        };
        if (!firstExe) firstExe = info;
        if (lower.includes('portable') && !portableAsset) portableAsset = info;
        else if ((lower.includes('setup') || lower.includes('installer')) && !setupAsset) {
          setupAsset = info;
        }
      }
      if (!portableAsset) portableAsset = firstExe;

      cachedCheck = {
        currentVersion,
        latestVersion,
        hasUpdate: isNewerVersion(latestVersion, currentVersion),
        releaseName: (data.name || tag).trim(),
        releaseNotes: data.body || '',
        publishedAt: data.published_at,
        releaseUrl:
          data.html_url || 'https://github.com/xiaoshi164/service-deck/releases',
        installKind: 'dev',
        canSelfUpdate: false,
        portableAsset,
        setupAsset,
        checkedAt: Date.now(),
      };
      return cachedCheck;
    } catch (err: unknown) {
      throw new Error(
        `检查更新失败（请检查网络连接）: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async function startDownload(
    variant: 'portable' | 'setup',
    useMirror = true
  ): Promise<UpdateDownloadTask> {
    if (currentTask.status === 'downloading' || currentTask.status === 'applying') {
      return currentTask;
    }

    const check = cachedCheck || (await checkForUpdates(false));
    const asset = variant === 'setup' ? check.setupAsset : check.portableAsset;
    if (!asset) {
      throw new Error(
        variant === 'setup'
          ? '当前 Release 未提供 Setup 安装包，请改用便携版下载'
          : '当前 Release 未找到可下载的便携版 EXE 文件'
      );
    }

    fs.mkdirSync(UPDATES_DIR, { recursive: true });
    const safeName = sanitizeFilename(asset.name);
    const finalPath = path.join(UPDATES_DIR, safeName);

    if (fs.existsSync(finalPath)) {
      try {
        verifyPeExe(finalPath, asset.size);
        const ready: UpdateDownloadTask = {
          status: 'ready',
          variant,
          version: check.latestVersion,
          assetName: asset.name,
          downloadedBytes: asset.size,
          totalBytes: asset.size,
          percent: 100,
          savedPath: finalPath,
          message: `v${check.latestVersion} 已下载就绪，可打开目录或直接运行`,
        };
        publish(ready);
        return ready;
      } catch {
        // re-download if existing file is corrupted
      }
    }

    const initial: UpdateDownloadTask = {
      status: 'downloading',
      variant,
      version: check.latestVersion,
      assetName: asset.name,
      downloadedBytes: 0,
      totalBytes: asset.size,
      percent: 0,
      message: `正在准备下载 ${asset.name}...`,
    };
    publish(initial);

    void (async () => {
      const candidates = buildDownloadCandidates(asset.downloadUrl, useMirror);
      const partPath = path.join(UPDATES_DIR, `${safeName}.${Date.now()}.part`);
      let lastErr = '';

      for (const { url, label } of candidates) {
        try {
          if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
          publish({
            status: 'downloading',
            variant,
            version: check.latestVersion,
            assetName: asset.name,
            downloadedBytes: 0,
            totalBytes: asset.size,
            percent: 0,
            message: `正在通过 ${label} 下载 ${asset.name}...`,
          });

          const resp = await fetch(url, {
            headers: { 'User-Agent': `ServiceDeck/${getAppVersion()}` },
          });
          if (!resp.ok || !resp.body) {
            lastErr = `${label} 返回 HTTP ${resp.status}`;
            continue;
          }

          const total = Number(resp.headers.get('content-length')) || asset.size;
          const ws = fs.createWriteStream(partPath);
          const readable = Readable.fromWeb(resp.body as unknown as import('node:stream/web').ReadableStream);
          let downloaded = 0;
          let lastEmit = Date.now();

          await new Promise<void>((resolve, reject) => {
            readable.on('data', (chunk: Buffer) => {
              downloaded += chunk.length;
              const now = Date.now();
              if (now - lastEmit >= 220) {
                lastEmit = now;
                const pct = total > 0 ? Math.min(99, Math.floor((downloaded * 100) / total)) : 0;
                publish({
                  status: 'downloading',
                  variant,
                  version: check.latestVersion,
                  assetName: asset.name,
                  downloadedBytes: downloaded,
                  totalBytes: total,
                  percent: pct,
                  message: `正在通过 ${label} 下载 (${pct}%)...`,
                });
              }
            });
            readable.on('error', reject);
            ws.on('error', reject);
            ws.on('finish', resolve);
            readable.pipe(ws);
          });

          verifyPeExe(partPath, asset.size);
          if (fs.existsSync(finalPath)) fs.unlinkSync(finalPath);
          fs.renameSync(partPath, finalPath);

          publish({
            status: 'ready',
            variant,
            version: check.latestVersion,
            assetName: asset.name,
            downloadedBytes: downloaded,
            totalBytes: total || downloaded,
            percent: 100,
            savedPath: finalPath,
            message: `v${check.latestVersion} 已下载并校验通过`,
          });
          return;
        } catch (err: unknown) {
          lastErr = `${label} 失败: ${err instanceof Error ? err.message : String(err)}`;
          try {
            if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
          } catch {
            // ignore
          }
        }
      }

      publish({
        status: 'error',
        variant,
        version: check.latestVersion,
        assetName: asset.name,
        downloadedBytes: 0,
        totalBytes: asset.size,
        percent: 0,
        message: `下载更新失败：${lastErr}`,
      });
    })();

    return initial;
  }

  function applyUpdate(): { ok: boolean; mode: string } {
    if (currentTask.status !== 'ready' || !currentTask.savedPath) {
      throw new Error('请先下载完成更新包后再应用');
    }
    verifyPeExe(currentTask.savedPath, 0);
    // In Node dev mode, launch the downloaded EXE directly
    const child = spawn(currentTask.savedPath, [], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    return { ok: true, mode: currentTask.variant || 'portable' };
  }

  function openUpdatesFolder(): void {
    fs.mkdirSync(UPDATES_DIR, { recursive: true });
    if (currentTask.savedPath && fs.existsSync(currentTask.savedPath)) {
      execFile('explorer.exe', [`/select,${currentTask.savedPath}`], () => {});
    } else {
      execFile('explorer.exe', [UPDATES_DIR], () => {});
    }
  }

  return {
    checkForUpdates,
    startDownload,
    applyUpdate,
    openUpdatesFolder,
    getStatus: () => ({
      currentVersion: getAppVersion(),
      check: cachedCheck,
      task: currentTask,
    }),
  };
}
