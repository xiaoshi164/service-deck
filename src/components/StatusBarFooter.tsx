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
    <footer className="shrink-0 h-6 px-3 bg-[#1b1d23] border-t border-white/[0.07] flex items-center justify-between text-[11px] text-[#7c8393] select-none">
      <div className="flex items-center gap-3.5 min-w-0">
        <span className="inline-flex items-center gap-1.5">
          {wsConnected ? (
            <>
              <Wifi className="w-3 h-3 text-[#4ade80]" />
              <span className="text-[#9aa0ae]">实时日志通道已连接</span>
            </>
          ) : (
            <>
              <WifiOff className="w-3 h-3 text-[#f0c674]" />
              <span className="text-[#f0c674]">正在重连...</span>
            </>
          )}
        </span>
        <span className="text-white/10">|</span>
        <span>
          服务 <strong className="text-[#d5d8e0] font-medium">{runningCount}</strong>/{totalServices}{' '}
          运行中
        </span>
        {errorCount > 0 && (
          <span className="text-[#ff8b96] font-medium">ERROR: {errorCount}</span>
        )}
        {warnCount > 0 && <span className="text-[#f0c674]">WARN: {warnCount}</span>}
      </div>

      <div className="flex items-center gap-3.5 min-w-0">
        {activeService && (
          <button
            type="button"
            onClick={() => onCopyCwd(activeService.cwd)}
            title="点击复制工作目录路径"
            className="hidden md:inline-flex items-center gap-1 font-mono text-[10.5px] text-[#7c8393] hover:text-[#dfe1e5] truncate max-w-[340px] cursor-pointer"
          >
            <span className="truncate">{activeService.cwd}</span>
            <Copy className="w-2.5 h-2.5 shrink-0 opacity-60" />
          </button>
        )}
        <span className="hidden lg:inline">
          <span className="kbd-cap">Ctrl+K</span> 切换
        </span>
        <span className="hidden lg:inline">
          <span className="kbd-cap">Ctrl+F</span> 搜日志
        </span>
        <button
          type="button"
          onClick={onOpenUpdateModal}
          title="点击检查或下载最新版本"
          className={`font-mono text-[10.5px] px-1.5 py-[1px] rounded cursor-pointer transition-colors ${
            updateCheck?.hasUpdate
              ? 'bg-[#3574f0]/25 text-[#70b8ff] hover:bg-[#3574f0]/35 font-medium'
              : 'text-[#8d94a3] hover:text-white hover:bg-white/[0.06]'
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
