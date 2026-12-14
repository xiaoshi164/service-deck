import React from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  RefreshCw,
  ShieldAlert,
  X,
  XCircle,
} from 'lucide-react';
import type { McpGatewayProbeResult } from '../../shared/types';
import { useI18n } from '../lib/i18n';

interface McpGatewayProbeCardProps {
  probeResult: McpGatewayProbeResult;
  probing: boolean;
  onRerun: () => void;
  onDismiss: () => void;
}

export const McpGatewayProbeCard: React.FC<McpGatewayProbeCardProps> = ({
  probeResult,
  probing,
  onRerun,
  onDismiss,
}) => {
  const { tr } = useI18n();
  const steps = probeResult.steps || [];
  const isolated = probeResult.isolatedTools || [];

  return (
    <div
      className={`mb-3 rounded-xl border overflow-hidden ${
        probeResult.ok
          ? isolated.length > 0
            ? 'bg-[#21242c] border-[#fbbf24]/35'
            : 'bg-[#21242c] border-[#4ade80]/30'
          : 'bg-[#2a1b20] border-[#f87171]/40'
      }`}
    >
      <div className="px-3.5 py-2.5 bg-[#1f222a] border-b border-white/[0.06] flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          {probeResult.ok ? (
            isolated.length > 0 ? (
              <AlertTriangle className="w-4 h-4 text-[#fbbf24] shrink-0" />
            ) : (
              <CheckCircle2 className="w-4 h-4 text-[#4ade80] shrink-0" />
            )
          ) : (
            <XCircle className="w-4 h-4 text-[#f87171] shrink-0" />
          )}
          <span className="text-[12.5px] font-semibold text-white">
            {tr('MCP 网关兼容性与连通性自检报告', 'MCP Gateway Compatibility & Connectivity Report')}
          </span>
          <span className="text-[11px] font-mono text-[#9aa0ae] tabular-nums">
            {probeResult.latencyMs}ms
            {probeResult.totalTools !== undefined
              ? ` · ${probeResult.totalTools} ${tr('个对外工具', 'exposed tools')}`
              : ''}
            {probeResult.serverVersion ? ` · v${probeResult.serverVersion}` : ''}
          </span>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            disabled={probing}
            onClick={onRerun}
            className="px-2.5 h-[26px] rounded-md bg-[#282c35] hover:bg-[#323744] disabled:opacity-50 border border-white/[0.08] text-[11px] text-[#e6e8ee] inline-flex items-center gap-1 cursor-pointer"
          >
            {probing ? (
              <Loader2 className="w-3 h-3 animate-spin" />
            ) : (
              <RefreshCw className="w-3 h-3 text-[#70b8ff]" />
            )}
            <span>{tr('重新自检', 'Re-run')}</span>
          </button>
          <button
            type="button"
            onClick={onDismiss}
            title={tr('收起自检报告', 'Dismiss report')}
            className="p-1 rounded-md hover:bg-[#323744] text-[#9aa0ae] hover:text-white cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {steps.length > 0 && (
        <div className="px-3.5 py-2.5 grid grid-cols-1 md:grid-cols-2 gap-1.5 text-[11.5px]">
          {steps.map((step) => {
            const isPass = step.status === 'pass';
            const isWarn = step.status === 'warn';
            return (
              <div
                key={step.id}
                className={`px-2.5 py-1.5 rounded-lg border flex items-start justify-between gap-2 ${
                  isPass
                    ? 'bg-[#181a1f] border-white/[0.06]'
                    : isWarn
                      ? 'bg-[#fbbf24]/8 border-[#fbbf24]/30'
                      : 'bg-[#472128]/75 border-[#f87171]/35'
                }`}
              >
                <div className="flex items-start gap-2 min-w-0">
                  {isPass ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-[#4ade80] shrink-0 mt-0.5" />
                  ) : isWarn ? (
                    <AlertTriangle className="w-3.5 h-3.5 text-[#fbbf24] shrink-0 mt-0.5" />
                  ) : (
                    <XCircle className="w-3.5 h-3.5 text-[#f87171] shrink-0 mt-0.5" />
                  )}
                  <div className="min-w-0">
                    <div
                      className={`font-medium ${
                        isPass ? 'text-[#e6e8ee]' : isWarn ? 'text-[#fde68a]' : 'text-[#fca5a5]'
                      }`}
                    >
                      {step.label}
                    </div>
                    {step.detail && (
                      <div className="text-[11px] text-[#9aa0ae] break-words leading-snug mt-0.5">
                        {step.detail}
                      </div>
                    )}
                  </div>
                </div>
                {step.durationMs !== undefined && (
                  <span className="text-[10px] font-mono text-[#7c8393] shrink-0 tabular-nums">
                    {step.durationMs}ms
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}

      {isolated.length > 0 && (
        <div className="px-3.5 pb-3 pt-1">
          <div className="rounded-lg bg-[#181a1f] border border-[#fbbf24]/30 p-2.5 space-y-2">
            <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-[#fde68a]">
              <ShieldAlert className="w-3.5 h-3.5 text-[#fbbf24] shrink-0" />
              <span>
                {tr(
                  `已隔离 ${isolated.length} 个不兼容上游工具（防止影响 Antigravity 等客户端加载其余正常工具）`,
                  `Isolated ${isolated.length} incompatible upstream tool(s) so other tools remain usable`
                )}
              </span>
            </div>
            <div className="space-y-1.5">
              {isolated.map((item) => (
                <div
                  key={`${item.serverId}::${item.toolName}`}
                  className="px-2.5 py-1.5 rounded-md bg-[#21242c] border border-white/[0.06] text-[11px] grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-0.5"
                >
                  <div className="truncate">
                    <span className="text-[#7c8393]">{tr('上游服务：', 'Server: ')}</span>
                    <span className="font-mono text-white">{item.serverName}</span>
                  </div>
                  <div className="truncate">
                    <span className="text-[#7c8393]">{tr('工具名称：', 'Tool: ')}</span>
                    <span className="font-mono text-[#70b8ff]" title={item.toolName}>
                      {item.toolName}
                    </span>
                  </div>
                  <div className="truncate">
                    <span className="text-[#7c8393]">{tr('异常位置：', 'Path: ')}</span>
                    <span className="font-mono text-[#fbbf24]">{item.issuePath}</span>
                  </div>
                  <div className="truncate" title={item.reason}>
                    <span className="text-[#7c8393]">{tr('异常原因：', 'Reason: ')}</span>
                    <span className="text-[#fca5a5]">{item.reason}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
