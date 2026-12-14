import crypto from 'node:crypto';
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

export function normalizeSha256Digest(raw?: string | null): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().replace(/^sha256:/i, '').trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(cleaned) ? cleaned : undefined;
}

export function parseSha256SumsManifest(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (m) {
      const hash = m[1].toLowerCase();
      const fileName = path.basename(m[2].trim());
      if (fileName) out.set(fileName, hash);
    }
  }
  return out;
}

export function computeFileSha256Sync(filePath: string): string {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(65536);
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

export function verifyUpdateExe(
  filePath: string,
  expectedSize: number,
  expectedSha256?: string | null
): string {
  if (!Number.isFinite(expectedSize) || expectedSize <= 0) {
    throw new Error('缺少更新包预期文件大小信息，已拒绝使用未校验的更新文件');
  }
  const normalizedSha = normalizeSha256Digest(expectedSha256);
  if (!normalizedSha) {
    throw new Error('缺少官方 SHA-256 完整性摘要，出于安全考虑已拒绝使用该更新包');
  }

  const stat = fs.statSync(filePath);
  if (stat.size < 64) {
    throw new Error('下载文件过小或为空');
  }
  if (stat.size !== expectedSize) {
    throw new Error(`文件大小校验失败（期望 ${expectedSize} 字节，实际 ${stat.size} 字节）`);
  }

  const fd = fs.openSync(filePath, 'r');
  try {
    const hdr = Buffer.alloc(64);
    fs.readSync(fd, hdr, 0, 64, 0);
    if (hdr[0] !== 0x4d || hdr[1] !== 0x5a) {
      throw new Error('文件校验失败：不是有效的 Windows 可执行文件 (MZ)');
    }
    const peOffset = hdr.readUInt32LE(0x3c);
    if (peOffset < 0x40 || peOffset + 4 > stat.size) {
      throw new Error('文件校验失败：PE 头部偏移无效');
    }
    const peSig = Buffer.alloc(4);
    fs.readSync(fd, peSig, 0, 4, peOffset);
    if (peSig[0] !== 0x50 || peSig[1] !== 0x45 || peSig[2] !== 0x00 || peSig[3] !== 0x00) {
      throw new Error('文件校验失败：缺少有效的 Windows PE 签名');
    }
  } finally {
    fs.closeSync(fd);
  }

  const actualSha = computeFileSha256Sync(filePath);
  if (actualSha !== normalizedSha) {
    throw new Error(
      `SHA-256 完整性校验失败（期望 ${normalizedSha.slice(0, 12)}...，实际 ${actualSha.slice(0, 12)}...），文件可能损坏或被篡改`
    );
  }
  return actualSha;
}

function escapePsSingleQuoted(s: string): string {
  return s.replace(/'/g, "''");
}

export function buildSetupUpdatePsScript(params: {
  oldPid: number;
  setupExe: string;
  expectedSize: number;
  expectedSha256: string;
}): string {
  const sha = normalizeSha256Digest(params.expectedSha256);
  if (!sha || params.expectedSize <= 0) {
    throw new Error('生成安装版更新脚本失败：缺少有效的预期大小或 SHA-256 摘要');
  }
  return (
    `\uFEFF$ErrorActionPreference = 'Stop'\r\n` +
    `$oldPid = ${Math.floor(params.oldPid)}\r\n` +
    `$setupExe = '${escapePsSingleQuoted(params.setupExe)}'\r\n` +
    `$expectedSize = ${Math.floor(params.expectedSize)}\r\n` +
    `$expectedSha256 = '${escapePsSingleQuoted(sha)}'\r\n` +
    `for ($i = 0; $i -lt 120; $i++) {\r\n` +
    `  if (-not (Get-Process -Id $oldPid -ErrorAction SilentlyContinue)) { break }\r\n` +
    `  Start-Sleep -Milliseconds 250\r\n` +
    `}\r\n` +
    `Start-Sleep -Milliseconds 300\r\n` +
    `function Get-FileSha256Hex([string]$FilePath) {\r\n` +
    `  $sha = [System.Security.Cryptography.SHA256]::Create()\r\n` +
    `  $stream = [System.IO.File]::OpenRead($FilePath)\r\n` +
    `  try {\r\n` +
    `    $bytes = $sha.ComputeHash($stream)\r\n` +
    `    return ([System.BitConverter]::ToString($bytes)).Replace('-', '').ToLowerInvariant()\r\n` +
    `  } finally {\r\n` +
    `    $stream.Dispose()\r\n` +
    `    $sha.Dispose()\r\n` +
    `  }\r\n` +
    `}\r\n` +
    `if (Test-Path -LiteralPath $setupExe) {\r\n` +
    `  $item = Get-Item -LiteralPath $setupExe -ErrorAction Stop\r\n` +
    `  $hash = Get-FileSha256Hex $setupExe\r\n` +
    `  if (($item.Length -eq $expectedSize) -and ($hash -ieq $expectedSha256)) {\r\n` +
    `    if ($env:SERVICEDECK_UPDATER_MARKER_FILE) {\r\n` +
    `      Set-Content -LiteralPath $env:SERVICEDECK_UPDATER_MARKER_FILE -Value 'VERIFIED' -Encoding ASCII\r\n` +
    `    }\r\n` +
    `    if ($env:SERVICEDECK_UPDATER_NO_LAUNCH -ne '1') {\r\n` +
    `      $prevDir = ''\r\n` +
    `      try {\r\n` +
    `        $regPath = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\ServiceDeck'\r\n` +
    `        if (Test-Path -LiteralPath $regPath) {\r\n` +
    `          $props = Get-ItemProperty -LiteralPath $regPath -ErrorAction SilentlyContinue\r\n` +
    `          $uninstRaw = [string]$props.UninstallString\r\n` +
    `          $uninstExe = $uninstRaw.Trim().Trim('"')\r\n` +
    `          $locRaw = [string]$props.InstallLocation\r\n` +
    `          $prevDir = $locRaw.Trim().Trim('"')\r\n` +
    `          if (-not $prevDir -and $uninstExe) { $prevDir = Split-Path -Parent $uninstExe }\r\n` +
    `          if ($uninstExe -and (Test-Path -LiteralPath $uninstExe) -and $prevDir) {\r\n` +
    `            Start-Process -FilePath $uninstExe -ArgumentList ('/S /UPDATE _?=' + $prevDir) -Wait -WindowStyle Hidden\r\n` +
    `            Remove-Item -LiteralPath $uninstExe -Force -ErrorAction SilentlyContinue\r\n` +
    `          }\r\n` +
    `        }\r\n` +
    `      } catch {}\r\n` +
    `      $installArgs = '/P /R /UPDATE'\r\n` +
    `      if ($prevDir) { $installArgs = '/P /R /UPDATE /D=' + $prevDir }\r\n` +
    `      Start-Process -FilePath $setupExe -ArgumentList $installArgs\r\n` +
    `    }\r\n` +
    `  }\r\n` +
    `}\r\n` +
    `if ($env:SERVICEDECK_UPDATER_KEEP_SCRIPT -ne '1') {\r\n` +
    `  Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue\r\n` +
    `}\r\n`
  );
}

function getUpdateRepo(): string {
  return process.env.SERVICEDECK_UPDATE_REPO?.trim() || DEFAULT_REPO;
}

function getWebBaseUrl(): string {
  const custom = process.env.SERVICEDECK_UPDATE_WEB_BASE_URL?.trim();
  return (custom || 'https://github.com').replace(/\/+$/, '');
}

function getJsDelivrApiUrl(repo: string): string {
  const custom = process.env.SERVICEDECK_UPDATE_JSDELIVR_URL?.trim();
  if (custom) return custom;
  return `https://data.jsdelivr.com/v1/packages/gh/${repo}`;
}

export function pickLatestJsDelivrVersion(versions: string[]): string | undefined {
  let bestStable: string | undefined;
  let bestAny: string | undefined;
  for (const raw of versions) {
    const cleaned = raw.trim().replace(/^[vV]/, '');
    if (!cleaned) continue;
    const [maj, min, pat, isPre] = parseSemver(cleaned);
    if (maj === 0 && min === 0 && pat === 0) continue;
    if (!isPre && (!bestStable || isNewerVersion(cleaned, bestStable))) {
      bestStable = cleaned;
    }
    if (!bestAny || isNewerVersion(cleaned, bestAny)) {
      bestAny = cleaned;
    }
  }
  return bestStable || bestAny;
}

function getOptionalGithubToken(): string | undefined {
  for (const key of ['SERVICEDECK_GITHUB_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN']) {
    const val = process.env[key]?.trim();
    if (val) return val;
  }
  return undefined;
}

function isGithubApiUrl(rawUrl: string): boolean {
  try {
    return new URL(rawUrl).hostname.toLowerCase() === 'api.github.com';
  } catch {
    return false;
  }
}

function buildReleaseApiUrl(): string {
  const custom = process.env.SERVICEDECK_UPDATE_API_URL?.trim();
  if (custom) return custom;
  const repo = getUpdateRepo();
  return `https://api.github.com/repos/${repo}/releases/latest`;
}

export function extractTagFromReleaseUrl(rawUrl: string): string | undefined {
  const m = rawUrl.match(/\/releases\/tag\/([^/?#]+)/i);
  if (!m?.[1]) return undefined;
  try {
    const decoded = decodeURIComponent(m[1]).trim();
    return decoded || undefined;
  } catch {
    return m[1].trim() || undefined;
  }
}

export function parseContentRangeTotal(header?: string | null): number {
  if (!header) return 0;
  const m = header.trim().match(/\/(\d+)$/);
  if (!m?.[1]) return 0;
  const n = Number.parseInt(m[1], 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

export function htmlToSimpleMarkdown(html: string): string {
  let text = decodeHtmlEntities(html);
  text = text
    .replace(/<h[1-4][^>]*>([\s\S]*?)<\/h[1-4]>/gi, (_m, inner: string) => `\n### ${inner.trim()}\n`)
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner: string) => `\n- ${inner.trim()}`)
    .replace(
      /<a\s+[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
      (_m, href: string, label: string) => {
        const cleanLabel = label.replace(/<[^>]+>/g, '').trim();
        if (!cleanLabel || cleanLabel === href || href.includes('/compare/')) {
          return href;
        }
        return `[${cleanLabel}](${href})`;
      }
    )
    .replace(/<(?:strong|b)[^>]*>([\s\S]*?)<\/(?:strong|b)>/gi, '**$1**')
    .replace(/<(?:code|tt)[^>]*>([\s\S]*?)<\/(?:code|tt)>/gi, '`$1`')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  text = decodeHtmlEntities(text);
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .join('\n');
}

export function parseReleaseAtomEntry(
  xml: string,
  targetTag: string
): { releaseName?: string; publishedAt?: string; releaseNotes?: string } | null {
  const entries = xml.match(/<entry\b[\s\S]*?<\/entry>/gi);
  if (!entries || entries.length === 0) return null;

  const targetLower = targetTag.trim().toLowerCase();
  const targetEncoded = encodeURIComponent(targetTag.trim()).toLowerCase();

  let matched: string | undefined;
  for (const entry of entries) {
    const linkMatch = entry.match(/<link\b[^>]*href=["']([^"']+)["'][^>]*\/?>/i);
    const linkTag = linkMatch?.[1] ? extractTagFromReleaseUrl(linkMatch[1]) : undefined;
    if (linkTag && linkTag.toLowerCase() === targetLower) {
      matched = entry;
      break;
    }
    const idMatch = entry.match(/<id>([\s\S]*?)<\/id>/i);
    if (idMatch?.[1]) {
      const idLower = idMatch[1].trim().toLowerCase();
      if (idLower.endsWith(`/${targetLower}`) || idLower.endsWith(`/${targetEncoded}`)) {
        matched = entry;
        break;
      }
    }
    const titleMatch = entry.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (titleMatch?.[1] && decodeHtmlEntities(titleMatch[1]).trim().toLowerCase() === targetLower) {
      matched = entry;
      break;
    }
  }
  if (!matched) return null;

  const titleRaw = matched.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  const updatedRaw = matched.match(/<updated>([\s\S]*?)<\/updated>/i)?.[1];
  const contentRaw = matched.match(/<content[^>]*>([\s\S]*?)<\/content>/i)?.[1];

  return {
    releaseName: titleRaw ? decodeHtmlEntities(titleRaw).trim() : undefined,
    publishedAt: updatedRaw ? updatedRaw.trim() : undefined,
    releaseNotes: contentRaw ? htmlToSimpleMarkdown(contentRaw) : undefined,
  };
}

function selectSetupAssetFromManifest(
  manifest: Map<string, string>,
  downloadBaseUrl: string
): UpdateAssetInfo | undefined {
  let setupAsset: UpdateAssetInfo | undefined;
  let fallbackExe: UpdateAssetInfo | undefined;
  for (const [name, sha256] of manifest.entries()) {
    const lower = name.toLowerCase();
    if (!lower.endsWith('.exe')) continue;
    const info: UpdateAssetInfo = {
      name,
      size: 0,
      downloadUrl: `${downloadBaseUrl}/${encodeURIComponent(name)}`,
      sha256,
    };
    if ((lower.includes('setup') || lower.includes('installer')) && !setupAsset) {
      setupAsset = info;
    } else if (!lower.includes('portable') && !fallbackExe) {
      fallbackExe = info;
    }
  }
  return setupAsset || fallbackExe;
}

async function fetchAssetContentLength(downloadUrl: string, signal: AbortSignal): Promise<number> {
  const headers = { 'User-Agent': `ServiceDeck/${getAppVersion()}` };
  try {
    const headResp = await fetch(downloadUrl, { method: 'HEAD', signal, headers });
    if (headResp.ok) {
      const len = Number.parseInt(headResp.headers.get('content-length') || '', 10);
      if (Number.isFinite(len) && len > 0) return len;
    }
  } catch {
    // fallback to 1-byte Range request below
  }
  try {
    const rangeResp = await fetch(downloadUrl, {
      method: 'GET',
      signal,
      headers: { ...headers, Range: 'bytes=0-0' },
    });
    const rangeTotal = parseContentRangeTotal(rangeResp.headers.get('content-range'));
    const len =
      rangeTotal > 0
        ? rangeTotal
        : Number.parseInt(rangeResp.headers.get('content-length') || '', 10);
    try {
      await rangeResp.body?.cancel();
    } catch {
      // ignore
    }
    if (rangeResp.ok && Number.isFinite(len) && len > 0) return len;
  } catch {
    // ignore
  }
  return 0;
}

async function checkForUpdatesViaWeb(
  repo: string,
  currentVersion: string
): Promise<UpdateCheckResult> {
  const webBase = getWebBaseUrl();
  const latestUrl = `${webBase}/${repo}/releases/latest`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  const ua = `ServiceDeck/${currentVersion}`;

  try {
    const resp = await fetch(latestUrl, {
      signal: ctrl.signal,
      headers: {
        'User-Agent': ua,
        Accept: 'application/json',
      },
    });
    if (!resp.ok) {
      throw new Error(`GitHub 网页接口返回 HTTP ${resp.status}`);
    }

    let tag = '';
    const bodyText = await resp.text();
    try {
      const parsed = JSON.parse(bodyText) as { tag_name?: string };
      if (typeof parsed.tag_name === 'string') {
        tag = parsed.tag_name.trim();
      }
    } catch {
      // non-JSON HTML response; fall back to final redirected URL
    }
    if (!tag && resp.url) {
      tag = extractTagFromReleaseUrl(resp.url) || '';
    }
    if (!tag) {
      throw new Error('未能从 GitHub Release 页面解析出最新版本号');
    }

    const latestVersion = tag.replace(/^[vV]/, '');
    const encodedTag = encodeURIComponent(tag);
    const releaseUrl = `${webBase}/${repo}/releases/tag/${encodedTag}`;
    const downloadBase = `${webBase}/${repo}/releases/download/${encodedTag}`;

    // Fetch official SHA256SUMS.txt and releases.atom in parallel (no GitHub API rate limit)
    const [sumResult, atomResult] = await Promise.allSettled([
      fetch(`${downloadBase}/SHA256SUMS.txt`, {
        signal: ctrl.signal,
        headers: { 'User-Agent': ua },
      }).then(async (r) => (r.ok ? r.text() : '')),
      fetch(`${webBase}/${repo}/releases.atom`, {
        signal: ctrl.signal,
        headers: { 'User-Agent': ua, Accept: 'application/atom+xml, application/xml, text/xml' },
      }).then(async (r) => (r.ok ? r.text() : '')),
    ]);

    let setupAsset: UpdateAssetInfo | undefined;
    if (sumResult.status === 'fulfilled' && sumResult.value) {
      const manifest = parseSha256SumsManifest(sumResult.value);
      setupAsset = selectSetupAssetFromManifest(manifest, downloadBase);
      if (setupAsset) {
        const exactSize = await fetchAssetContentLength(setupAsset.downloadUrl, ctrl.signal);
        if (exactSize > 0) {
          setupAsset.size = exactSize;
        }
      }
    }

    const atomInfo =
      atomResult.status === 'fulfilled' && atomResult.value
        ? parseReleaseAtomEntry(atomResult.value, tag)
        : null;

    return {
      currentVersion,
      latestVersion,
      hasUpdate: isNewerVersion(latestVersion, currentVersion),
      releaseName: atomInfo?.releaseName || tag,
      releaseNotes: atomInfo?.releaseNotes || '',
      publishedAt: atomInfo?.publishedAt,
      releaseUrl,
      installKind: 'dev',
      canSelfUpdate: false,
      setupAsset,
      checkedAt: Date.now(),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function checkForUpdatesViaJsDelivr(
  repo: string,
  currentVersion: string
): Promise<UpdateCheckResult> {
  const apiUrl = getJsDelivrApiUrl(repo);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const resp = await fetch(apiUrl, {
      signal: ctrl.signal,
      headers: {
        'User-Agent': `ServiceDeck/${currentVersion}`,
        Accept: 'application/json',
      },
    });
    if (!resp.ok) {
      throw new Error(`jsDelivr 版本接口返回 HTTP ${resp.status}`);
    }
    const data = (await resp.json()) as {
      versions?: Array<string | { version?: string }>;
    };
    const versions = (data.versions || [])
      .map((item) => (typeof item === 'string' ? item : item?.version || ''))
      .filter(Boolean);
    const latestVersion = pickLatestJsDelivrVersion(versions);
    if (!latestVersion) {
      throw new Error('jsDelivr 返回的版本列表为空');
    }
    const tag = `v${latestVersion}`;
    const webBase = getWebBaseUrl();
    const releaseUrl = `${webBase}/${repo}/releases/tag/${encodeURIComponent(tag)}`;
    const hasUpdate = isNewerVersion(latestVersion, currentVersion);
    return {
      currentVersion,
      latestVersion,
      hasUpdate,
      releaseName: tag,
      releaseNotes: hasUpdate
        ? '当前网络无法直连 GitHub 官方校验服务，已通过 CDN 检测到新版本。\n- 可点击右上角「Release」手动下载安装包，或开启/切换代理后点击「重新检查」启用一键升级。'
        : '',
      publishedAt: undefined,
      releaseUrl,
      installKind: 'dev',
      canSelfUpdate: false,
      setupAsset: undefined,
      checkedAt: Date.now(),
    };
  } finally {
    clearTimeout(timer);
  }
}

function buildDownloadCandidates(
  rawUrl: string,
  useMirror: boolean,
  hasVerifiedSha256: boolean
): Array<{ url: string; label: string }> {
  const list: Array<{ url: string; label: string }> = [];
  if (useMirror && hasVerifiedSha256 && rawUrl.startsWith('https://github.com/')) {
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
  let cachedEtag: string | null = null;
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

    const customApiUrl = process.env.SERVICEDECK_UPDATE_API_URL?.trim() || '';
    const customWebBase = process.env.SERVICEDECK_UPDATE_WEB_BASE_URL?.trim() || '';
    const customJsDelivr = process.env.SERVICEDECK_UPDATE_JSDELIVR_URL?.trim() || '';
    const allowWebFallback = !customApiUrl || Boolean(customWebBase);
    const allowJsDelivrFallback = !customApiUrl || Boolean(customJsDelivr);
    const repo = getUpdateRepo();
    const apiUrl = buildReleaseApiUrl();
    const currentVersion = getAppVersion();

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    let primaryErrorMsg = '';
    let isRateLimited = false;

    try {
      const headers: Record<string, string> = {
        'User-Agent': `ServiceDeck/${currentVersion}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      };
      if (isGithubApiUrl(apiUrl)) {
        const token = getOptionalGithubToken();
        if (token) {
          headers.Authorization = `Bearer ${token}`;
        }
      }
      if (cachedEtag && cachedCheck) {
        headers['If-None-Match'] = cachedEtag;
      }

      const resp = await fetch(apiUrl, {
        signal: ctrl.signal,
        headers,
      });

      if (resp.status === 304 && cachedCheck) {
        cachedCheck = { ...cachedCheck, checkedAt: Date.now() };
        return cachedCheck;
      }

      if (!resp.ok) {
        const remaining = resp.headers.get('x-ratelimit-remaining');
        const bodyPreview = (await resp.text().catch(() => '')).slice(0, 300).toLowerCase();
        isRateLimited =
          resp.status === 429 ||
          (resp.status === 403 &&
            (remaining === '0' || bodyPreview.includes('rate limit')));
        primaryErrorMsg = isRateLimited
          ? `GitHub API 触发频率限制 (HTTP ${resp.status})`
          : `检查更新接口返回异常状态: HTTP ${resp.status}`;
      } else {
        const etag = resp.headers.get('etag')?.trim();
        const data = (await resp.json()) as {
          tag_name?: string;
          name?: string;
          body?: string;
          published_at?: string;
          html_url?: string;
          assets?: Array<{
            name?: string;
            size?: number;
            digest?: string | null;
            browser_download_url?: string;
          }>;
        };
        const tag = (data.tag_name || '').trim();
        if (!tag) throw new Error('未在 GitHub Release 中找到有效版本号');
        const latestVersion = tag.replace(/^[vV]/, '');

        let setupAsset: UpdateAssetInfo | undefined;
        let fallbackExe: UpdateAssetInfo | undefined;
        let checksumManifestUrl: string | undefined;

        for (const a of data.assets || []) {
          if (!a.name || !a.browser_download_url) continue;
          const lower = a.name.toLowerCase();
          if (lower === 'sha256sums.txt' || lower === 'checksums.txt') {
            checksumManifestUrl = a.browser_download_url;
            continue;
          }
          if (!lower.endsWith('.exe')) continue;
          const sha256 = normalizeSha256Digest(a.digest);
          const info: UpdateAssetInfo = {
            name: a.name,
            size: Number(a.size || 0),
            downloadUrl: a.browser_download_url,
            ...(sha256 ? { sha256 } : {}),
          };
          if ((lower.includes('setup') || lower.includes('installer')) && !setupAsset) {
            setupAsset = info;
          } else if (!lower.includes('portable') && !fallbackExe) {
            fallbackExe = info;
          }
        }
        if (!setupAsset) setupAsset = fallbackExe;

        if (checksumManifestUrl && setupAsset && !setupAsset.sha256) {
          try {
            const sumResp = await fetch(checksumManifestUrl, {
              signal: ctrl.signal,
              headers: { 'User-Agent': `ServiceDeck/${currentVersion}` },
            });
            if (sumResp.ok) {
              const manifestMap = parseSha256SumsManifest(await sumResp.text());
              const h = manifestMap.get(setupAsset.name);
              if (h) setupAsset.sha256 = h;
            }
          } catch {
            // fallback handled by strict verification on download
          }
        }

        cachedEtag = etag || null;
        cachedCheck = {
          currentVersion,
          latestVersion,
          hasUpdate: isNewerVersion(latestVersion, currentVersion),
          releaseName: (data.name || tag).trim(),
          releaseNotes: data.body || '',
          publishedAt: data.published_at,
          releaseUrl:
            data.html_url || `https://github.com/${repo}/releases`,
          installKind: 'dev',
          canSelfUpdate: false,
          setupAsset,
          checkedAt: Date.now(),
        };
        return cachedCheck;
      }
    } catch (err: unknown) {
      primaryErrorMsg = err instanceof Error ? err.message : String(err);
    } finally {
      clearTimeout(timer);
    }

    // Fallback #1: rate-limit-free github.com official web endpoints (releases/latest + SHA256SUMS.txt + releases.atom)
    let webErrMsg = '';
    if (allowWebFallback) {
      try {
        const webResult = await checkForUpdatesViaWeb(repo, currentVersion);
        cachedEtag = null;
        cachedCheck = webResult;
        return webResult;
      } catch (webErr: unknown) {
        webErrMsg = webErr instanceof Error ? webErr.message : String(webErr);
      }
    }

    // Fallback #2: jsDelivr global CDN GitHub tags API (no rate limit, reachable without proxy)
    if (allowJsDelivrFallback) {
      try {
        const cdnResult = await checkForUpdatesViaJsDelivr(repo, currentVersion);
        cachedEtag = null;
        cachedCheck = cdnResult;
        return cdnResult;
      } catch {
        // preserve primary + web error diagnostics below
      }
    }

    if (webErrMsg) {
      if (isRateLimited) {
        throw new Error(
          `${primaryErrorMsg}，且 GitHub 网页降级通道也失败（常见于共享代理出口 IP，请稍后重试或切换网络节点）: ${webErrMsg}`
        );
      }
      throw new Error(
        `检查更新失败（请检查网络连接）: ${primaryErrorMsg}；网页降级失败: ${webErrMsg}`
      );
    }

    throw new Error(`检查更新失败（请检查网络连接）: ${primaryErrorMsg}`);
  }

  async function startDownload(useMirror = false): Promise<UpdateDownloadTask> {
    if (currentTask.status === 'downloading' || currentTask.status === 'applying') {
      return currentTask;
    }

    const check = cachedCheck || (await checkForUpdates(false));
    const asset = check.setupAsset;
    if (!asset) {
      throw new Error('当前 Release 未提供 Windows 安装包');
    }
    const variant = 'setup' as const;
    const expectedSha256 = normalizeSha256Digest(asset.sha256);
    if (!expectedSha256 || asset.size <= 0) {
      throw new Error('官方发布元数据缺少 SHA-256 校验摘要或文件大小，出于安全考虑已中止下载');
    }

    fs.mkdirSync(UPDATES_DIR, { recursive: true });
    const safeName = sanitizeFilename(asset.name);
    const finalPath = path.join(UPDATES_DIR, safeName);

    if (fs.existsSync(finalPath)) {
      try {
        verifyUpdateExe(finalPath, asset.size, expectedSha256);
        const ready: UpdateDownloadTask = {
          status: 'ready',
          variant,
          version: check.latestVersion,
          assetName: asset.name,
          downloadedBytes: asset.size,
          totalBytes: asset.size,
          percent: 100,
          savedPath: finalPath,
          sha256: expectedSha256,
          message: `v${check.latestVersion} 已通过 SHA-256 校验就绪，可打开目录或直接运行`,
        };
        publish(ready);
        return ready;
      } catch {
        // re-download if existing file is corrupted or hash mismatches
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
      sha256: expectedSha256,
      message: `正在准备下载 ${asset.name}...`,
    };
    publish(initial);

    void (async () => {
      const candidates = buildDownloadCandidates(asset.downloadUrl, useMirror, true);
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
            sha256: expectedSha256,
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
                  sha256: expectedSha256,
                  message: `正在通过 ${label} 下载 (${pct}%)...`,
                });
              }
            });
            readable.on('error', reject);
            ws.on('error', reject);
            ws.on('finish', resolve);
            readable.pipe(ws);
          });

          verifyUpdateExe(partPath, asset.size, expectedSha256);
          if (fs.existsSync(finalPath)) fs.unlinkSync(finalPath);
          fs.renameSync(partPath, finalPath);

          publish({
            status: 'ready',
            variant,
            version: check.latestVersion,
            assetName: asset.name,
            downloadedBytes: downloaded,
            totalBytes: asset.size,
            percent: 100,
            savedPath: finalPath,
            sha256: expectedSha256,
            message: `v${check.latestVersion} 已下载并通过 SHA-256 完整性校验`,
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
        sha256: expectedSha256,
        message: `下载更新失败：${lastErr}`,
      });
    })();

    return initial;
  }

  function applyUpdate(): { ok: boolean; mode: string } {
    if (currentTask.status !== 'ready' || !currentTask.savedPath) {
      throw new Error('请先下载完成更新包后再应用');
    }
    verifyUpdateExe(currentTask.savedPath, currentTask.totalBytes, currentTask.sha256);
    // In Node dev mode, launch the downloaded EXE directly after re-verifying size, PE, and SHA-256
    const child = spawn(currentTask.savedPath, [], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    return { ok: true, mode: 'setup' };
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
