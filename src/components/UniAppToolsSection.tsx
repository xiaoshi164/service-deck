import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Download,
  FolderOpen,
  Loader2,
  RefreshCw,
  Smartphone,
  Sparkles,
  Wrench,
} from 'lucide-react';
import type { UniAppToolsStatus, UniAppVueVersion } from '../../shared/types';
import { api } from '../lib/api';
import { useI18n } from '../lib/i18n';

interface UniAppToolsSectionProps {
  onStatusChanged?: (status: UniAppToolsStatus) => void;
}

export const UniAppToolsSection: React.FC<UniAppToolsSectionProps> = ({ onStatusChanged }) => {
  const { tr } = useI18n();
  const [status, setStatus] = useState<UniAppToolsStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [wechatPath, setWechatPath] = useState('');
  const [hbuilderxPath, setHbuilderxPath] = useState('');
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);

  const loadStatus = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const res = await api.getUniAppStatus();
        setStatus(res);
        setError(null);
        onStatusChanged?.(res);
        setWechatPath((prev) =>
          prev || res.wechatDevtools.installDir || res.wechatDevtools.cliPath || ''
        );
        setHbuilderxPath((prev) => prev || res.hbuilderxDir || '');
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [onStatusChanged]
  );

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  // Poll status while a kernel npm install is actively running
  useEffect(() => {
    if (status?.activeInstall?.status !== 'installing') return;
    const timer = window.setInterval(() => {
      void loadStatus(true);
    }, 1500);
    return () => window.clearInterval(timer);
  }, [status?.activeInstall?.status, loadStatus]);

  const handleSavePaths = async (overrideWx?: string, overrideHx?: string) => {
    setSaving(true);
    setSavedNotice(false);
    try {
      const nextWx = overrideWx !== undefined ? overrideWx : wechatPath;
      const nextHx = overrideHx !== undefined ? overrideHx : hbuilderxPath;
      const updated = await api.updateUniAppConfig({
        wechatDevtoolsPath: nextWx.trim() || null,
        hbuilderxPath: nextHx.trim() || null,
      });
      setStatus(updated);
      onStatusChanged?.(updated);
      setSavedNotice(true);
      setTimeout(() => setSavedNotice(false), 1800);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handlePickWeChatDir = async () => {
    const picked = await api.pickFolder();
    if (picked.path) {
      setWechatPath(picked.path);
      await handleSavePaths(picked.path, undefined);
    }
  };

  const handlePickHBuilderXDir = async () => {
    const picked = await api.pickFolder();
    if (picked.path) {
      setHbuilderxPath(picked.path);
      await handleSavePaths(undefined, picked.path);
    }
  };

  const handleInstallKernel = async (vueVersion: UniAppVueVersion) => {
    setError(null);
    try {
      await api.installUniAppKernel(vueVersion);
      await loadStatus(true);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const isInstalling = status?.activeInstall?.status === 'installing';

  return (
    <div className="h-full overflow-y-auto px-5 py-4 space-y-5 text-[var(--text-primary)]">
      {/* Header */}
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold flex items-center gap-2">
            <Smartphone className="w-4 h-4 text-[#4ade80]" />
            {tr('uni-app 独立编译内核与微信开发者工具', 'uni-app Standalone Kernels & WeChat DevTools')}
          </h3>
          <p className="text-xs text-[var(--text-muted)] mt-1 leading-relaxed">
            {tr(
              '免装 HBuilderX：下载独立官方编译内核即可直接编译 HBuilderX 工程到微信小程序 / H5，并在就绪后自动拉起微信开发者工具热更新调试。',
              'No HBuilderX required: download standalone compiler kernels to build HBuilderX uni-app projects for WeChat Mini Program / H5 and auto-open WeChat DevTools.'
            )}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadStatus()}
          disabled={loading}
          className="sd-press h-7 px-2.5 rounded-lg bg-[var(--surface-3)] hover:bg-[var(--surface-hover)] text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] inline-flex items-center gap-1.5 cursor-pointer shrink-0"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          {tr('重新检测', 'Rescan')}
        </button>
      </div>

      {error && (
        <div className="p-3 rounded-xl bg-[var(--err-container)] border border-[#f75464]/30 text-xs text-[var(--err-text)] flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <span className="break-all">{error}</span>
        </div>
      )}

      {/* 1. Standalone Compiler Kernels */}
      <div className="space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="text-xs font-semibold flex items-center gap-1.5">
            <Sparkles className="w-3.5 h-3.5 text-[var(--accent-text)]" />
            {tr('uni-app 独立编译内核（所有 HBuilderX 项目共享）', 'Standalone Compiler Kernels (Shared)')}
          </div>
          {status?.kernelsRootDir && (
            <span
              title={status.kernelsRootDir}
              className="text-[10.5px] font-mono text-[var(--text-muted)] truncate max-w-[320px]"
            >
              {status.kernelsRootDir}
            </span>
          )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {(status?.kernels || []).map((kernel) => {
            const installingThis =
              isInstalling && status?.activeInstall?.vueVersion === kernel.vueVersion;
            return (
              <div
                key={kernel.id}
                className="p-3.5 rounded-2xl bg-[var(--surface-2)] border border-[var(--border-subtle)] flex flex-col justify-between gap-3"
              >
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[13px] font-semibold">{kernel.label}</span>
                    {kernel.installed ? (
                      <span className="px-2 py-0.5 rounded-full bg-[var(--ok-container)] text-[var(--ok-text)] text-[10.5px] font-medium inline-flex items-center gap-1 shrink-0">
                        <CheckCircle2 className="w-3 h-3" />
                        {kernel.source === 'hbuilderx'
                          ? tr('已复用 HBuilderX', 'Via HBuilderX')
                          : tr('已就绪', 'Ready')}
                      </span>
                    ) : (
                      <span className="px-2 py-0.5 rounded-full bg-[var(--surface-3)] text-[var(--text-muted)] text-[10.5px] shrink-0">
                        {tr('未安装', 'Not Installed')}
                      </span>
                    )}
                  </div>
                  <p className="text-[11.5px] text-[var(--text-muted)] leading-relaxed">
                    {kernel.description}
                  </p>
                  <div className="text-[10.5px] font-mono text-[var(--text-secondary)] space-y-0.5 pt-0.5">
                    <div>
                      {tr('建议 Node 版本', 'Recommended Node')}: v{kernel.recommendedNodeMajor}+
                      {kernel.version ? ` · v${kernel.version}` : ''}
                    </div>
                    <div className="truncate opacity-75" title={kernel.kernelDir}>
                      {kernel.kernelDir}
                    </div>
                  </div>
                </div>

                <div className="flex items-center justify-end gap-2 pt-1 border-t border-[var(--border-subtle)]">
                  <button
                    type="button"
                    disabled={isInstalling}
                    onClick={() => void handleInstallKernel(kernel.vueVersion)}
                    className={`sd-press h-7 px-3 rounded-full text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 ${
                      kernel.installed
                        ? 'bg-[var(--surface-3)] hover:bg-[var(--surface-hover)] text-[var(--text-primary)]'
                        : 'sd-solid-cta bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white'
                    }`}
                  >
                    {installingThis ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Download className="w-3.5 h-3.5" />
                    )}
                    {installingThis
                      ? tr('下载安装中...', 'Installing...')
                      : kernel.installed
                        ? tr('重新安装 / 更新', 'Reinstall / Update')
                        : tr('一键下载独立内核', 'Download Kernel')}
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        {/* Active / Recent Kernel Install Output */}
        {status?.activeInstall && (
          <div className="p-3 rounded-xl bg-[var(--surface-2)] border border-[var(--border-subtle)] space-y-2">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="inline-flex items-center gap-1.5 font-medium">
                {status.activeInstall.status === 'installing' ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--accent-text)]" />
                ) : status.activeInstall.status === 'completed' ? (
                  <CheckCircle2 className="w-3.5 h-3.5 text-[var(--ok-text)]" />
                ) : (
                  <AlertTriangle className="w-3.5 h-3.5 text-[var(--err-text)]" />
                )}
                <span>{status.activeInstall.message}</span>
              </span>
              <span className="text-[10.5px] text-[var(--text-muted)]">
                Vue {status.activeInstall.vueVersion}
              </span>
            </div>
            {status.activeInstall.log && (
              <pre className="max-h-36 overflow-y-auto p-2.5 rounded-lg bg-[var(--log-bg)] text-[11px] font-mono text-[var(--text-secondary)] whitespace-pre-wrap break-all">
                {status.activeInstall.log}
              </pre>
            )}
          </div>
        )}
      </div>

      {/* 2. WeChat DevTools Configuration */}
      <div className="p-4 rounded-2xl bg-[var(--surface-2)] border border-[var(--border-subtle)] space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="text-xs font-semibold flex items-center gap-1.5">
            <Wrench className="w-3.5 h-3.5 text-[#4ade80]" />
            {tr('微信开发者工具 (cli.bat)', 'WeChat DevTools (cli.bat)')}
          </div>
          {status?.wechatDevtools.installed ? (
            <span className="px-2 py-0.5 rounded-full bg-[var(--ok-container)] text-[var(--ok-text)] text-[10.5px] font-medium inline-flex items-center gap-1">
              <CheckCircle2 className="w-3 h-3" />
              {status.wechatDevtools.source === 'configured'
                ? tr('已手动配置', 'Configured')
                : tr('已自动检测到', 'Auto-detected')}
            </span>
          ) : (
            <span className="px-2 py-0.5 rounded-full bg-[var(--warn-container)] text-[var(--warn-text)] text-[10.5px] font-medium">
              {tr('未检测到', 'Not Detected')}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          <input
            value={wechatPath}
            onChange={(e) => setWechatPath(e.target.value)}
            placeholder="C:\Program Files (x86)\Tencent\微信web开发者工具"
            className="flex-1 h-8 px-3 rounded-lg bg-[var(--surface-1)] border border-[var(--border-subtle)] focus:border-[var(--accent)] text-xs font-mono text-[var(--text-primary)] outline-none"
          />
          <button
            type="button"
            onClick={() => void handlePickWeChatDir()}
            className="sd-press h-8 px-2.5 rounded-lg bg-[var(--surface-3)] hover:bg-[var(--surface-hover)] text-xs text-[var(--text-primary)] inline-flex items-center gap-1 cursor-pointer shrink-0"
          >
            <FolderOpen className="w-3.5 h-3.5" />
            {tr('选择目录', 'Browse')}
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => void handleSavePaths()}
            className="sd-press sd-solid-cta h-8 px-3 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] disabled:opacity-50 text-white text-xs font-medium inline-flex items-center gap-1 cursor-pointer shrink-0"
          >
            {savedNotice ? <Check className="w-3.5 h-3.5" /> : null}
            {savedNotice ? tr('已保存', 'Saved') : tr('保存', 'Save')}
          </button>
        </div>

        <p className="text-[11px] text-[var(--text-muted)] leading-relaxed">
          {tr(
            '提示：首次使用命令行拉起微信开发者工具前，请先打开微信开发者工具 → 设置 → 安全设置 → 开启「服务端口」。',
            'Tip: Before launching via CLI for the first time, open WeChat DevTools → Settings → Security Settings → Enable Service Port.'
          )}
        </p>
      </div>

      {/* 3. Optional Local HBuilderX Directory */}
      <div className="p-4 rounded-2xl bg-[var(--surface-2)] border border-[var(--border-subtle)] space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="text-xs font-semibold">
            {tr('本机 HBuilderX 目录（可选，免装时留空即可）', 'Local HBuilderX Directory (Optional)')}
          </div>
          {status?.hbuilderxDir && (
            <span className="px-2 py-0.5 rounded-full bg-[var(--primary-container)] text-[var(--on-primary-container)] text-[10.5px]">
              {tr('已检测到本地插件', 'Local Plugins Found')}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <input
            value={hbuilderxPath}
            onChange={(e) => setHbuilderxPath(e.target.value)}
            placeholder={tr(
              '留空则使用上方 ServiceDeck 独立编译内核；如已安装 HBuilderX 也可指定其根目录',
              'Leave empty to use standalone kernels above, or select an existing HBuilderX install dir'
            )}
            className="flex-1 h-8 px-3 rounded-lg bg-[var(--surface-1)] border border-[var(--border-subtle)] focus:border-[var(--accent)] text-xs font-mono text-[var(--text-primary)] outline-none"
          />
          <button
            type="button"
            onClick={() => void handlePickHBuilderXDir()}
            className="sd-press h-8 px-2.5 rounded-lg bg-[var(--surface-3)] hover:bg-[var(--surface-hover)] text-xs text-[var(--text-primary)] inline-flex items-center gap-1 cursor-pointer shrink-0"
          >
            <FolderOpen className="w-3.5 h-3.5" />
            {tr('选择目录', 'Browse')}
          </button>
        </div>
      </div>
    </div>
  );
};
