import React from 'react';
import { Copy, Wifi, WifiOff } from 'lucide-react';
import type { ServiceConfig, UpdateCheckResult } from '../../shared/types';

interface StatusBarFooterProps {
  wsConnected: boolean;
  runningCount: number;
  totalServices: number;
  errorCount: number;
  warnCount: number;
  activeService?: ServiceConfig;
  appVersion: string;
  updateCheck: UpdateCheckResult | null;
  onCopyCwd: (cwd: string) => void;
  onOpenUpdateModal: () => void;
}

export function StatusBarFooter({
  wsConnected,
  runningCount,
  totalServices,
  errorCount,
  warnCount,
  activeService,
  appVersion,
  updateCheck,
  onCopyCwd,
  onOpenUpdateModal,
}: StatusBarFooterProps) {
  return (
    <footer className="shrink-0 h-7 px-3.5 rounded-full bg-[var(--surface-1)] shadow-[var(--shadow-card)] flex items-center justify-between text-[11px] text-[var(--text-secondary)] select-none">
      <div className="flex items-center gap-3 min-w-0">
        <span className="inline-flex items-center gap-1.5">
          {wsConnected ? (
            <>
              <Wifi className="w-3 h-3 text-[var(--ok-text)]" />
              <span className="text-[var(--text-secondary)]">实时日志通道已连接</span>
            </>
          ) : (
            <>
              <WifiOff className="w-3 h-3 text-[var(--warn-text)]" />
              <span className="text-[var(--warn-text)] font-medium">正在重连...</span>
            </>
          )}
        </span>
        <span className="w-1 h-1 rounded-full bg-[var(--border-strong)]" />
        <span>
          服务 <strong className="text-[var(--text-primary)] font-semibold tabular-nums">{runningCount}</strong>/
          <span className="tabular-nums">{totalServices}</span> 运行中
        </span>
        {errorCount > 0 && (
          <span className="px-2 py-[1px] rounded-full bg-[var(--err-container)] text-[var(--err-text)] font-medium tabular-nums">
            ERROR {errorCount}
          </span>
        )}
        {warnCount > 0 && (
          <span className="px-2 py-[1px] rounded-full bg-[var(--warn-container)] text-[var(--warn-text)] font-medium tabular-nums">
            WARN {warnCount}
          </span>
        )}
      </div>

      <div className="flex items-center gap-3 min-w-0">
        {activeService && (
          <button
            type="button"
            onClick={() => onCopyCwd(activeService.cwd)}
            title="点击复制工作目录路径"
            className="sd-press hidden md:inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full hover:bg-[var(--surface-hover)] font-mono text-[10.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)] truncate max-w-[340px] cursor-pointer"
          >
            <span className="truncate">{activeService.cwd}</span>
            <Copy className="w-2.5 h-2.5 shrink-0 opacity-60" />
          </button>
        )}
        <span className="hidden lg:inline text-[var(--text-muted)]">
          <span className="kbd-cap">Ctrl+K</span> 切换
        </span>
        <span className="hidden lg:inline text-[var(--text-muted)]">
          <span className="kbd-cap">Ctrl+F</span> 搜日志
        </span>
        <button
          type="button"
          onClick={onOpenUpdateModal}
          title="点击检查或下载最新版本"
          className={`sd-press font-mono text-[10.5px] px-2.5 py-0.5 rounded-full cursor-pointer ${
            updateCheck?.hasUpdate
              ? 'bg-[var(--primary-container)] text-[var(--on-primary-container)] font-semibold'
              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-hover)]'
          }`}
        >
          {updateCheck?.hasUpdate
            ? `↑ v${updateCheck.latestVersion} 可更新`
            : `v${appVersion} · 检查更新`}
        </button>
      </div>
    </footer>
  );
}
