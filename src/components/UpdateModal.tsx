import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowRight,
  CheckCircle2,
  ExternalLink,
  FolderOpen,
  Loader2,
  RefreshCw,
  Rocket,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import type { UpdateCheckResult, UpdateDownloadTask } from '../../shared/types';
import { api } from '../lib/api';

interface UpdateModalProps {
  currentVersion: string;
  checkResult: UpdateCheckResult | null;
  task: UpdateDownloadTask;
  runningServiceCount?: number;
  embedded?: boolean;
  onCheckResult: (res: UpdateCheckResult) => void;
  onTaskUpdate: (task: UpdateDownloadTask) => void;
  onClose: () => void;
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDate(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function renderInlineMarkdown(text: string): React.ReactNode[] {
  const tokens: React.ReactNode[] = [];
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^\s)]+\)|https?:\/\/[^\s)]+)/g;
  let lastIndex = 0;
  let idx = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      tokens.push(text.slice(lastIndex, match.index));
    }
    const raw = match[0];
    if (raw.startsWith('**') && raw.endsWith('**')) {
      tokens.push(
        <strong key={idx++} className="font-semibold text-white">
          {raw.slice(2, -2)}
        </strong>
      );
    } else if (raw.startsWith('`') && raw.endsWith('`')) {
      tokens.push(
        <code
          key={idx++}
          className="px-1.5 py-[1px] mx-0.5 rounded bg-white/[0.08] border border-white/[0.08] font-mono text-[10.5px] text-[#93c5fd]"
        >
          {raw.slice(1, -1)}
        </code>
      );
    } else if (raw.startsWith('[')) {
      const m = raw.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/);
      if (m) {
        tokens.push(
          <a
            key={idx++}
            href={m[2]}
            target="_blank"
            rel="noreferrer"
            className="text-[#70b8ff] hover:underline inline-flex items-center gap-0.5"
          >
            {m[1]}
            <ExternalLink className="w-2.5 h-2.5 inline" />
          </a>
        );
      } else {
        tokens.push(raw);
      }
    } else {
      tokens.push(
        <a
          key={idx++}
          href={raw}
          target="_blank"
          rel="noreferrer"
          className="text-[#70b8ff] hover:underline break-all"
        >
          {raw}
        </a>
      );
    }
    lastIndex = pattern.lastIndex;
  }
  if (lastIndex < text.length) {
    tokens.push(text.slice(lastIndex));
  }
  return tokens;
}

const ReleaseNotesView: React.FC<{ notes: string }> = ({ notes }) => {
  const lines = notes.replace(/\r\n/g, '\n').split('\n');
  let compareInfo: { url: string; rangeLabel: string } | null = null;
  const bodyBlocks: Array<
    { kind: 'heading'; text: string } | { kind: 'bullet'; text: string } | { kind: 'paragraph'; text: string }
  > = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const compareMatch = line.match(
      /^(?:\*\*)?Full Changelog(?:\*\*)?:\s*(https?:\/\/github\.com\/[^\s]+\/compare\/([^\s]+))$/i
    );
    if (compareMatch) {
      compareInfo = {
        url: compareMatch[1],
        rangeLabel: compareMatch[2].replace('...', ' → '),
      };
      continue;
    }
    const headingMatch = line.match(/^#{1,4}\s+(.+)$/);
    if (headingMatch) {
      bodyBlocks.push({ kind: 'heading', text: headingMatch[1].trim() });
      continue;
    }
    const bulletMatch = line.match(/^[-*•]\s+(.+)$/);
    if (bulletMatch) {
      bodyBlocks.push({ kind: 'bullet', text: bulletMatch[1].trim() });
      continue;
    }
    bodyBlocks.push({ kind: 'paragraph', text: line });
  }

  return (
    <div className="space-y-2.5">
      {bodyBlocks.length > 0 ? (
        <div className="max-h-48 overflow-y-auto pr-1 space-y-1.5">
          {bodyBlocks.map((blk, i) => {
            if (blk.kind === 'heading') {
              return (
                <div
                  key={i}
                  className="text-[12.5px] font-semibold text-white pt-1.5 first:pt-0 flex items-center gap-1.5"
                >
                  <span className="w-1 h-3 rounded-full bg-[#3574f0]" />
                  <span>{renderInlineMarkdown(blk.text)}</span>
                </div>
              );
            }
            if (blk.kind === 'bullet') {
              return (
                <div
                  key={i}
                  className="flex items-start gap-2 pl-2 text-[12px] text-[#e6e8ee] leading-relaxed"
                >
                  <span className="mt-[7px] w-1.5 h-1.5 rounded-full bg-[#3574f0] shrink-0" />
                  <span className="min-w-0 flex-1">{renderInlineMarkdown(blk.text)}</span>
                </div>
              );
            }
            return (
              <p key={i} className="text-[12px] text-[#b4bfd6] leading-relaxed m-0">
                {renderInlineMarkdown(blk.text)}
              </p>
            );
          })}
        </div>
      ) : (
        <div className="text-[11.5px] text-[#8d94a3]">
          该版本包含功能升级与体验优化，点击下方链接可查看完整代码对比。
        </div>
      )}

      {compareInfo && (
        <div className="pt-2 border-t border-white/[0.06] flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <span className="text-[#8d94a3]">完整代码变更对比</span>
          <a
            href={compareInfo.url}
            target="_blank"
            rel="noreferrer"
            className="px-2 py-0.5 rounded-md bg-[#3574f0]/15 hover:bg-[#3574f0]/25 border border-[#3574f0]/35 text-[#70b8ff] font-mono inline-flex items-center gap-1 transition-colors"
          >
            <span>{compareInfo.rangeLabel}</span>
            <ExternalLink className="w-3 h-3" />
          </a>
        </div>
      )}
    </div>
  );
};

export const UpdateModal: React.FC<UpdateModalProps> = ({
  currentVersion,
  checkResult,
  task,
  runningServiceCount = 0,
  embedded = false,
  onCheckResult,
  onTaskUpdate,
  onClose,
}) => {
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [variant, setVariant] = useState<'portable' | 'setup'>(
    checkResult?.installKind === 'installed' && checkResult.setupAsset ? 'setup' : 'portable'
  );
  const [useMirror, setUseMirror] = useState(true);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [applying, setApplying] = useState(false);
  const [applyingElapsedSec, setApplyingElapsedSec] = useState(0);

  const isApplying = task.status === 'applying' || applying;

  const runCheck = async (force = false) => {
    setChecking(true);
    setError(null);
    try {
      const res = await api.checkForUpdates(force);
      onCheckResult(res);
      if (res.installKind === 'installed' && res.setupAsset) {
        setVariant('setup');
      } else if (res.portableAsset) {
        setVariant('portable');
      } else if (res.setupAsset) {
        setVariant('setup');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setChecking(false);
    }
  };

  useEffect(() => {
    if (!checkResult) {
      void runCheck(false);
    }
  }, []);

  // Reset local applying flag if backend reports an error
  useEffect(() => {
    if (task.status === 'error') {
      setApplying(false);
    }
  }, [task.status]);

  // Live elapsed timer during applying so user clearly sees the app is alive and shutting down tasks
  useEffect(() => {
    if (!isApplying) {
      setApplyingElapsedSec(0);
      return;
    }
    const startedAt = Date.now();
    const t = setInterval(() => {
      setApplyingElapsedSec(Math.max(1, Math.floor((Date.now() - startedAt) / 1000)));
    }, 500);
    return () => clearInterval(t);
  }, [isApplying]);

  // Poll status while downloading or applying as backup to WebSocket
  useEffect(() => {
    if (task.status !== 'downloading' && !isApplying) return;
    const intervalMs = isApplying ? 500 : 1000;
    const t = setInterval(() => {
      void api
        .getUpdateStatus()
        .then((s) => onTaskUpdate(s.task))
        .catch(() => {});
    }, intervalMs);
    return () => clearInterval(t);
  }, [task.status, isApplying, onTaskUpdate]);

  // Close confirmation dialog cleanly on Escape
  useEffect(() => {
    if (!confirmOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setConfirmOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [confirmOpen]);

  const handleDownload = async () => {
    setError(null);
    try {
      const next = await api.downloadUpdate({ variant, useMirror });
      onTaskUpdate(next);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleApply = () => {
    setConfirmOpen(true);
  };

  const executeApply = async () => {
    setConfirmOpen(false);
    setApplying(true);
    setError(null);
    try {
      await api.applyUpdate();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
      setApplying(false);
    }
  };

  const handleOpenFolder = async () => {
    try {
      await api.openUpdateFolder();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const isBusy = task.status === 'downloading' || isApplying;
  const isReady = task.status === 'ready' && !!task.savedPath;
  const selectedAsset =
    variant === 'setup' ? checkResult?.setupAsset : checkResult?.portableAsset;

  const inner = (
    <div
      className={
        embedded
          ? 'w-full h-full flex flex-col overflow-hidden bg-[#181a1f]'
          : 'w-full max-w-xl max-h-[88vh] popover-surface rounded-xl overflow-hidden flex flex-col'
      }
    >
      {/* Header */}
      {!embedded && (
        <div className="flex items-center justify-between px-4 py-3 border-b border-white/[0.08] bg-[#21242c]">
          <div className="flex items-center gap-2.5">
            <Sparkles className="w-4 h-4 text-[#56a8f5]" />
            <div>
              <h2 className="text-sm font-semibold text-white">检查更新 / 在线升级</h2>
              <p className="text-[11px] text-[#8d94a3]">
                直接从软件内拉取最新版本并校验完整性，无需手动打开 GitHub
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={isApplying}
            onClick={onClose}
            className="p-1 rounded-md hover:bg-white/[0.08] disabled:opacity-35 disabled:cursor-not-allowed text-[#9aa0ae] hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

        <div className="flex-1 overflow-y-auto p-4 space-y-3.5 min-h-0">
          {/* Version Summary Card */}
          <div className="p-3.5 rounded-xl bg-[#21242c] border border-white/[0.08] flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-1">
              <div className="flex items-center gap-2 text-[12.5px]">
                <span className="text-[#8d94a3]">当前版本：</span>
                <span className="font-mono font-semibold text-white">
                  v{checkResult?.currentVersion || currentVersion}
                </span>
                {checkResult?.installKind && (
                  <span className="px-1.5 py-[1px] rounded bg-white/[0.06] text-[11px] text-[#9aa0ae]">
                    {checkResult.installKind === 'portable'
                      ? '便携版'
                      : checkResult.installKind === 'installed'
                        ? '安装版'
                        : '开发模式'}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2 text-[12.5px]">
                <span className="text-[#8d94a3]">最新版本：</span>
                {checking ? (
                  <span className="inline-flex items-center gap-1 text-[#70b8ff]">
                    <Loader2 className="w-3 h-3 animate-spin" /> 正在检查...
                  </span>
                ) : checkResult ? (
                  <span className="inline-flex items-center gap-1.5">
                    <span className="font-mono font-semibold text-[#4ade80]">
                      v{checkResult.latestVersion}
                    </span>
                    {checkResult.hasUpdate ? (
                      <span className="px-1.5 py-[1px] rounded-full bg-[#3574f0]/25 border border-[#3574f0]/50 text-[#70b8ff] text-[11px] font-medium">
                        有新版本可用
                      </span>
                    ) : (
                      <span className="px-1.5 py-[1px] rounded-full bg-[#4ade80]/15 border border-[#4ade80]/35 text-[#4ade80] text-[11px] font-medium inline-flex items-center gap-0.5">
                        <CheckCircle2 className="w-3 h-3" /> 已是最新
                      </span>
                    )}
                  </span>
                ) : (
                  <span className="text-[#7c8393]">尚未获取</span>
                )}
              </div>
              {checkResult?.publishedAt && (
                <div className="text-[11.5px] text-[#666c7a]">
                  发布时间：{formatDate(checkResult.publishedAt)}
                </div>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={checking || isBusy}
                onClick={() => void runCheck(true)}
                className="px-2.5 h-[30px] rounded-lg bg-[#282c35] hover:bg-[#323744] disabled:opacity-45 border border-white/[0.08] text-[12px] text-[#e6e8ee] flex items-center gap-1.5 cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 text-[#56a8f5] ${checking ? 'animate-spin' : ''}`} />
                重新检查
              </button>
              {checkResult?.releaseUrl && (
                <a
                  href={checkResult.releaseUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="px-2.5 h-[30px] rounded-lg bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-[12px] text-[#9aa0ae] hover:text-white flex items-center gap-1"
                >
                  Release
                  <ExternalLink className="w-3 h-3" />
                </a>
              )}
            </div>
          </div>

          {error && (
            <div className="px-3 py-2 rounded-lg bg-[#f75464]/15 border border-[#f75464]/45 text-xs text-[#ff8b96]">
              {error}
            </div>
          )}

          {/* Package Variant Selector */}
          {checkResult && (checkResult.portableAsset || checkResult.setupAsset) && (
            <div className="p-3.5 rounded-xl bg-[#21242c] border border-white/[0.08] space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[12.5px] font-semibold text-white">选择更新包类型</span>
                <label className="flex items-center gap-1.5 text-[11.5px] text-[#9aa0ae] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={useMirror}
                    disabled={isBusy}
                    onChange={(e) => setUseMirror(e.target.checked)}
                    className="accent-[#3574f0]"
                  />
                  优先使用国内加速节点（失败自动回退 GitHub 直连）
                </label>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {checkResult.portableAsset && (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => setVariant('portable')}
                    className={`p-2.5 rounded-lg border text-left cursor-pointer transition-colors ${
                      variant === 'portable'
                        ? 'bg-[#3574f0]/18 border-[#3574f0]/60'
                        : 'bg-[#181a1f] border-white/[0.07] hover:border-white/[0.16]'
                    }`}
                  >
                    <div className="flex items-center justify-between text-[12.5px] font-medium text-white">
                      <span>便携单文件版 (Portable)</span>
                      <span className="text-[11px] font-mono text-[#8d94a3]">
                        {formatBytes(checkResult.portableAsset.size)}
                      </span>
                    </div>
                    <div className="text-[11px] text-[#8d94a3] mt-0.5 truncate font-mono">
                      {checkResult.portableAsset.name}
                    </div>
                    <div className="text-[11px] text-[#4ade80] mt-1">
                      支持原地自动替换并重启，免安装
                    </div>
                  </button>
                )}

                {checkResult.setupAsset && (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => setVariant('setup')}
                    className={`p-2.5 rounded-lg border text-left cursor-pointer transition-colors ${
                      variant === 'setup'
                        ? 'bg-[#3574f0]/18 border-[#3574f0]/60'
                        : 'bg-[#181a1f] border-white/[0.07] hover:border-white/[0.16]'
                    }`}
                  >
                    <div className="flex items-center justify-between text-[12.5px] font-medium text-white">
                      <span>标准安装版 (Setup)</span>
                      <span className="text-[11px] font-mono text-[#8d94a3]">
                        {formatBytes(checkResult.setupAsset.size)}
                      </span>
                    </div>
                    <div className="text-[11px] text-[#8d94a3] mt-0.5 truncate font-mono">
                      {checkResult.setupAsset.name}
                    </div>
                    <div className="text-[11px] text-[#70b8ff] mt-1">
                      下载完成后自动退出并拉起安装向导
                    </div>
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Applying Update Live Stepper Card */}
          {isApplying && (
            <div className="p-3.5 rounded-xl bg-[#3574f0]/15 border border-[#3574f0]/45 space-y-2.5">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="inline-flex items-center gap-2 font-medium text-[#93c5fd] min-w-0">
                  <Loader2 className="w-4 h-4 animate-spin text-[#56a8f5] shrink-0" />
                  <span className="truncate">
                    {task.message || '正在并行关闭托管服务并准备安装更新...'}
                  </span>
                </span>
                <span className="font-mono text-[11px] text-[#70b8ff] shrink-0 tabular-nums">
                  {task.percent > 0 ? `${task.percent}% · ` : ''}已耗时 {applyingElapsedSec}s
                </span>
              </div>

              <div className="h-2 rounded-full bg-white/[0.08] overflow-hidden">
                <div
                  className="h-full bg-gradient-to-r from-[#3574f0] via-[#38bdf8] to-[#4ade80] transition-all duration-300 animate-pulse"
                  style={{ width: `${Math.max(12, task.percent || 15)}%` }}
                />
              </div>

              <div className="grid grid-cols-3 gap-2 pt-0.5 text-[11px]">
                {(() => {
                  const pct = task.percent || 10;
                  const steps = [
                    { label: '1. 并行关闭托管服务', done: pct >= 85, active: pct < 85 },
                    { label: '2. 启动更新助手替换', done: pct >= 95, active: pct >= 85 && pct < 95 },
                    { label: '3. 自动重启新版程序', done: false, active: pct >= 95 },
                  ];
                  return steps.map((st, idx) => (
                    <div
                      key={idx}
                      className={`px-2 py-1.5 rounded-lg border flex items-center gap-1.5 ${
                        st.done
                          ? 'bg-[#4ade80]/10 border-[#4ade80]/30 text-[#86efac]'
                          : st.active
                            ? 'bg-[#3574f0]/18 border-[#3574f0]/45 text-white font-medium'
                            : 'bg-white/[0.03] border-white/[0.06] text-[#7c8393]'
                      }`}
                    >
                      {st.done ? (
                        <CheckCircle2 className="w-3.5 h-3.5 text-[#4ade80] shrink-0" />
                      ) : st.active ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-[#56a8f5] shrink-0" />
                      ) : (
                        <span className="w-2 h-2 rounded-full bg-white/20 shrink-0 ml-0.5" />
                      )}
                      <span className="truncate">{st.label}</span>
                    </div>
                  ));
                })()}
              </div>
              <div className="text-[11px] text-[#8d94a3]">
                应用正在安全停止后台服务（单个服务最多等待 8 秒），请勿强制结束进程，完成后窗口将自动重启。
              </div>
            </div>
          )}

          {/* Download Progress / Ready State */}
          {task.status !== 'idle' && !isApplying && (
            <div className="p-3.5 rounded-xl bg-[#21242c] border border-white/[0.08] space-y-2">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span
                  className={
                    task.status === 'error'
                      ? 'text-[#ff8b96]'
                      : task.status === 'ready'
                        ? 'text-[#4ade80]'
                        : 'text-[#70b8ff]'
                  }
                >
                  {task.message}
                </span>
                {task.totalBytes > 0 && (
                  <span className="font-mono text-[11px] text-[#9aa0ae] shrink-0">
                    {formatBytes(task.downloadedBytes)} / {formatBytes(task.totalBytes)} (
                    {task.percent}%)
                  </span>
                )}
              </div>

              {(task.status === 'downloading' || task.status === 'ready') && (
                <div className="h-2 rounded-full bg-white/[0.08] overflow-hidden">
                  <div
                    className={`h-full transition-all duration-200 ${
                      task.status === 'ready'
                        ? 'bg-[#4ade80]'
                        : 'bg-gradient-to-r from-[#3574f0] to-[#38bdf8]'
                    }`}
                    style={{ width: `${Math.max(3, task.percent)}%` }}
                  />
                </div>
              )}

              {task.savedPath && (
                <div className="text-[10.5px] font-mono text-[#7c8393] break-all">
                  已保存至：{task.savedPath}
                </div>
              )}
            </div>
          )}

          {/* Release Notes */}
          {checkResult?.releaseNotes && (
            <div className="p-3.5 rounded-xl bg-[#21242c] border border-white/[0.08] space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-white/[0.06]">
                <div className="text-[12.5px] font-semibold text-white flex items-center gap-1.5">
                  <Sparkles className="w-3.5 h-3.5 text-[#70b8ff]" />
                  <span>更新内容</span>
                  <span className="px-1.5 py-[1px] rounded bg-[#3574f0]/20 border border-[#3574f0]/35 text-[11px] font-mono text-[#70b8ff]">
                    {checkResult.releaseName}
                  </span>
                </div>
                {checkResult.publishedAt && (
                  <span className="text-[11px] font-mono text-[#7c8393]">
                    {formatDate(checkResult.publishedAt)}
                  </span>
                )}
              </div>
              <ReleaseNotesView notes={checkResult.releaseNotes} />
            </div>
          )}
        </div>

        {/* Footer Actions */}
        <div className="px-4 py-3 border-t border-white/[0.08] bg-[#1e2027] flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 text-[11px] text-[#8d94a3]">
            <ShieldCheck className="w-3.5 h-3.5 text-[#4ade80]" />
            下载后自动校验 PE 文件头与官方字节大小
          </span>

          <div className="flex items-center gap-2">
            {isReady && (
              <button
                type="button"
                onClick={() => void handleOpenFolder()}
                className="px-2.5 h-[32px] rounded-lg bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-[12px] text-[#e6e8ee] flex items-center gap-1 cursor-pointer"
              >
                <FolderOpen className="w-3.5 h-3.5 text-[#f0c674]" />
                打开目录
              </button>
            )}

            {isApplying ? (
              <button
                type="button"
                disabled
                className="px-3.5 h-[32px] rounded-lg bg-[#3574f0]/20 border border-[#3574f0]/40 text-[12px] font-medium text-[#70b8ff] flex items-center gap-1.5 cursor-wait"
              >
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>正在安装更新 ({applyingElapsedSec}s)...</span>
              </button>
            ) : isReady ? (
              <button
                type="button"
                disabled={isApplying}
                onClick={handleApply}
                className="px-3.5 h-[32px] rounded-lg bg-gradient-to-b from-[#2f7d4b] to-[#26673d] hover:from-[#379258] hover:to-[#2d7a49] disabled:opacity-45 text-[12px] font-medium text-white flex items-center gap-1.5 cursor-pointer"
              >
                <Rocket className="w-3.5 h-3.5" />
                <span>
                  {checkResult?.canSelfUpdate
                    ? (task.variant || variant) === 'setup'
                      ? '运行安装程序并退出'
                      : '立即更新并重启'
                    : '直接运行新版'}
                </span>
              </button>
            ) : (
              <button
                type="button"
                disabled={!selectedAsset || isBusy || checking}
                onClick={() => void handleDownload()}
                className="px-3.5 h-[32px] rounded-lg bg-[#3574f0] hover:bg-[#4682f5] disabled:opacity-45 text-[12px] font-medium text-white flex items-center gap-1.5 cursor-pointer"
              >
                {task.status === 'downloading' ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <ArrowDownToLine className="w-3.5 h-3.5" />
                )}
                <span>
                  {task.status === 'downloading'
                    ? `下载中 ${task.percent}%`
                    : checkResult?.hasUpdate
                      ? `立即下载 v${checkResult.latestVersion}`
                      : checkResult
                        ? `重新下载 v${checkResult.latestVersion}`
                        : '立即下载'}
                </span>
              </button>
            )}
          </div>
        </div>
      </div>
  );

  const effectiveVariant = task.variant || variant;
  const isPortableSelfReplace = Boolean(
    checkResult?.canSelfUpdate && effectiveVariant === 'portable'
  );
  const isSetupSelfUpdate = Boolean(
    checkResult?.canSelfUpdate && effectiveVariant === 'setup'
  );
  const confirmTitle = isPortableSelfReplace
    ? '确认更新并重启 ServiceDeck'
    : isSetupSelfUpdate
      ? '确认退出并运行安装程序'
      : '确认启动新版程序';
  const confirmCta = isPortableSelfReplace
    ? '立即更新并重启'
    : isSetupSelfUpdate
      ? '退出并运行安装程序'
      : '立即启动新版';
  const confirmSteps = isPortableSelfReplace
    ? [
        '自动安全停止当前运行中的托管服务',
        '校验并用最新版程序原地替换当前可执行文件',
        '自动重启新版 ServiceDeck，配置与数据完整保留',
      ]
    : isSetupSelfUpdate
      ? [
          '自动安全停止运行中的托管服务并退出当前窗口',
          '拉起新版安装向导完成升级，本地配置与数据保留',
        ]
      : ['直接启动已下载的新版程序，不影响当前运行中的进程'];

  const confirmDialog =
    confirmOpen && typeof document !== 'undefined'
      ? createPortal(
          <div
            className="fixed inset-0 z-[80] bg-black/55 backdrop-blur-[3px] flex items-center justify-center p-4"
            onClick={() => setConfirmOpen(false)}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="sd-update-confirm-title"
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-[440px] popover-surface rounded-2xl overflow-hidden flex flex-col"
            >
              {/* Dialog Header */}
              <div className="px-5 pt-5 pb-3.5 flex items-start gap-3.5">
                <div className="w-10 h-10 rounded-xl bg-[#3574f0]/18 border border-[#3574f0]/35 flex items-center justify-center shrink-0">
                  <Rocket className="w-5 h-5 text-[#70b8ff]" />
                </div>
                <div className="flex-1 min-w-0">
                  <h3
                    id="sd-update-confirm-title"
                    className="text-[14px] font-semibold text-white leading-snug"
                  >
                    {confirmTitle}
                  </h3>
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11.5px] font-mono">
                    <span className="px-1.5 py-[1px] rounded bg-white/[0.06] border border-white/[0.08] text-[#9aa0ae]">
                      v{checkResult?.currentVersion || currentVersion}
                    </span>
                    {checkResult?.latestVersion && (
                      <>
                        <ArrowRight className="w-3 h-3 text-[#7c8393] shrink-0" />
                        <span className="px-1.5 py-[1px] rounded bg-[#3574f0]/20 border border-[#3574f0]/40 text-[#70b8ff] font-semibold">
                          v{checkResult.latestVersion}
                        </span>
                      </>
                    )}
                    <span className="px-1.5 py-[1px] rounded bg-white/[0.05] text-[10.5px] font-sans text-[#8d94a3]">
                      {effectiveVariant === 'setup' ? '标准安装版' : '便携版'}
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setConfirmOpen(false)}
                  aria-label="关闭"
                  className="p-1 rounded-lg hover:bg-white/[0.08] text-[#9aa0ae] hover:text-white cursor-pointer shrink-0 transition-colors"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {/* Dialog Body */}
              <div className="px-5 pb-4 space-y-3">
                {runningServiceCount > 0 && checkResult?.canSelfUpdate && (
                  <div className="px-3 py-2 rounded-xl bg-[#2a2218] border border-[#f0c674]/30 flex items-center gap-2 text-[12px] text-[#f0c674]">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    <span>
                      当前有 <strong className="font-mono">{runningServiceCount}</strong>{' '}
                      个托管服务运行中，更新前将自动安全停止。
                    </span>
                  </div>
                )}

                <div className="p-3 rounded-xl bg-[#181a1f] border border-white/[0.08] space-y-2">
                  <div className="text-[11px] font-medium text-[#8d94a3]">接下来将自动完成：</div>
                  {confirmSteps.map((step, i) => (
                    <div
                      key={i}
                      className="flex items-start gap-2.5 text-[12px] text-[#e6e8ee] leading-relaxed"
                    >
                      <span className="mt-[2px] w-4 h-4 rounded-full bg-[#3574f0]/20 border border-[#3574f0]/35 text-[#70b8ff] text-[10px] font-mono font-semibold flex items-center justify-center shrink-0">
                        {i + 1}
                      </span>
                      <span className="flex-1 min-w-0">{step}</span>
                    </div>
                  ))}
                </div>

                <div className="flex items-center gap-1.5 text-[11px] text-[#8d94a3]">
                  <ShieldCheck className="w-3.5 h-3.5 text-[#4ade80] shrink-0" />
                  <span>所有服务配置、环境变量与密钥保险库均不会丢失</span>
                </div>
              </div>

              {/* Dialog Footer */}
              <div className="px-5 py-3.5 border-t border-white/[0.08] bg-[#1e2027] flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setConfirmOpen(false)}
                  className="px-4 h-[36px] rounded-lg bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-[12.5px] font-medium text-[#e6e8ee] cursor-pointer transition-colors"
                >
                  取消
                </button>
                <button
                  type="button"
                  autoFocus
                  onClick={() => void executeApply()}
                  className="px-4 h-[36px] rounded-lg bg-[#3574f0] hover:bg-[#4682f5] text-[12.5px] font-semibold text-white inline-flex items-center gap-1.5 cursor-pointer transition-colors"
                >
                  <Rocket className="w-3.5 h-3.5" />
                  <span>{confirmCta}</span>
                </button>
              </div>
            </div>
          </div>,
          document.body
        )
      : null;

  if (embedded) {
    return (
      <>
        {inner}
        {confirmDialog}
      </>
    );
  }
  return (
    <>
      <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-[2px] flex items-center justify-center p-4">
        {inner}
      </div>
      {confirmDialog}
    </>
  );
};
