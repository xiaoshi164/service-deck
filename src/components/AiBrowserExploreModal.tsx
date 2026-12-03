import React, { useState } from 'react';
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Compass,
  Eye,
  Loader2,
  Plus,
  Settings,
  Snowflake,
  Sparkles,
  X,
} from 'lucide-react';
import type {
  AiBrowserExploreResult,
  AiCliProviderId,
  BrowserAction,
  BrowserScreenshotArtifact,
  ServiceConfig,
} from '../../shared/types';
import { api } from '../lib/api';

interface AiBrowserExploreModalProps {
  service: ServiceConfig;
  defaultProvider: AiCliProviderId;
  hasActiveScenario: boolean;
  targetStepId?: string | null;
  onFreezeToTargetStep?: (stepId: string, actions: BrowserAction[]) => void;
  onFreezeAsNewStep?: (name: string, actions: BrowserAction[]) => void;
  onFreezeAsNewScenario: (name: string, summary: string, actions: BrowserAction[]) => Promise<void>;
  onOpenAiCliSettings: () => void;
  onClose: () => void;
}

const PROVIDER_OPTIONS: Array<{ id: AiCliProviderId; label: string }> = [
  { id: 'claude', label: 'Claude Code (claude)' },
  { id: 'codex', label: 'OpenAI Codex (codex)' },
  { id: 'gemini', label: 'Gemini CLI (gemini)' },
  { id: 'opencode', label: 'OpenCode (opencode)' },
  { id: 'qoder', label: 'Qoder CLI (qodercli / qoder)' },
  { id: 'custom', label: '自定义 CLI (custom)' },
];

const GOAL_CHIPS = [
  '打开首页确认页面正常渲染无空白报错，并截取首页截图',
  '找到登录表单，输入测试账号密码提交登录，确认跳转成功并截图',
  '点击主要导航菜单逐个检查页面渲染正常且无 404/Console 报错',
];

export const AiBrowserExploreModal: React.FC<AiBrowserExploreModalProps> = ({
  service,
  defaultProvider,
  hasActiveScenario,
  targetStepId,
  onFreezeToTargetStep,
  onFreezeAsNewStep,
  onFreezeAsNewScenario,
  onOpenAiCliSettings,
  onClose,
}) => {
  const [provider, setProvider] = useState<AiCliProviderId>(defaultProvider);
  const [goal, setGoal] = useState('');
  const [startUrl, setStartUrl] = useState('/');
  const [headed, setHeaded] = useState(false);
  const [autoStartService, setAutoStartService] = useState(true);
  const [maxRounds, setMaxRounds] = useState(6);
  const [running, setRunning] = useState(false);
  const [freezing, setFreezing] = useState(false);
  const [error, setError] = useState('');
  const [showLog, setShowLog] = useState(false);
  const [result, setResult] = useState<AiBrowserExploreResult | null>(null);
  const [lightboxShot, setLightboxShot] = useState<BrowserScreenshotArtifact | null>(null);

  const handleStartExplore = async () => {
    const trimmed = goal.trim();
    if (!trimmed) {
      setError('请填写你想让 AI 在页面上完成的测试目标');
      return;
    }
    setRunning(true);
    setError('');
    setResult(null);
    try {
      const res = await api.aiExploreServiceBrowser(service.id, {
        goal: trimmed,
        startUrl: startUrl.trim() || '/',
        provider,
        headed,
        maxRounds,
        autoStartService,
      });
      setResult(res);
      if (!res.ok) {
        setError(res.error || 'AI 页面探索未成功完成');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/65 backdrop-blur-[2px] flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-3xl max-h-[88vh] popover-surface rounded-xl overflow-hidden flex flex-col border border-white/[0.1]"
      >
        {/* Header */}
        <div className="shrink-0 flex items-center justify-between px-4 py-3 border-b border-white/[0.08] bg-[#21242c]">
          <div className="flex items-center gap-2 min-w-0">
            <Compass className="w-4 h-4 text-[#38bdf8] shrink-0" />
            <h3 className="text-sm font-semibold text-white truncate">
              AI 探索页面并固化确定性步骤 — {service.name}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-md hover:bg-white/[0.08] text-[#9aa0ae] hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4 space-y-4 bg-[#181a1f]">
          {/* CLI & Start URL bar */}
          <div className="p-3 rounded-xl bg-[#21242c] border border-white/[0.08] space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 flex-wrap">
                <Bot className="w-4 h-4 text-[#a78bfa] shrink-0" />
                <span className="text-xs text-[#c8cdd8]">推理 CLI:</span>
                <select
                  value={provider}
                  onChange={(e) => setProvider(e.target.value as AiCliProviderId)}
                  disabled={running}
                  className="h-7 px-2 rounded-md bg-[#141518] border border-white/[0.1] text-xs text-white outline-none"
                >
                  {PROVIDER_OPTIONS.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                      {opt.id === defaultProvider ? ' (默认)' : ''}
                    </option>
                  ))}
                </select>
                <span className="text-xs text-[#8d94a3] ml-1">起始路径:</span>
                <input
                  value={startUrl}
                  onChange={(e) => setStartUrl(e.target.value)}
                  disabled={running}
                  placeholder="/ 或 /login 或完整 URL"
                  className="w-40 h-7 px-2 rounded-md bg-[#141518] border border-white/[0.1] text-xs font-mono text-white outline-none"
                />
              </div>

              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenAiCliSettings();
                }}
                className="px-2.5 h-7 rounded-md bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-[11px] text-[#c8cdd8] hover:text-white flex items-center gap-1 cursor-pointer"
              >
                <Settings className="w-3 h-3 text-[#a78bfa]" />
                配置 CLI
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-4 text-[11px] text-[#c8cdd8]">
              <label className="flex items-center gap-1.5 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={headed}
                  disabled={running}
                  onChange={(e) => setHeaded(e.target.checked)}
                  className="accent-[#38bdf8] cursor-pointer"
                />
                <Eye className="w-3.5 h-3.5 text-[#38bdf8]" />
                <span>显示浏览器窗口（实时观察 AI 操作）</span>
              </label>

              <label className="flex items-center gap-1.5 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={autoStartService}
                  disabled={running}
                  onChange={(e) => setAutoStartService(e.target.checked)}
                  className="accent-[#38bdf8] cursor-pointer"
                />
                <span>服务未启动时自动拉起</span>
              </label>

              <label className="flex items-center gap-1.5 ml-auto">
                <span className="text-[#8d94a3]">最大轮次:</span>
                <select
                  value={maxRounds}
                  disabled={running}
                  onChange={(e) => setMaxRounds(Number(e.target.value) || 6)}
                  className="h-6 px-1.5 rounded bg-[#141518] border border-white/[0.1] text-[11px] text-white outline-none"
                >
                  {[4, 6, 8, 10].map((n) => (
                    <option key={n} value={n}>
                      {n} 轮
                    </option>
                  ))}
                </select>
              </label>
            </div>
          </div>

          {/* Natural language goal */}
          <div className="space-y-2">
            <label className="block text-xs font-medium text-[#dfe1e5]">
              用自然语言描述你想让 AI 自主测试的页面场景
            </label>
            <textarea
              rows={3}
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
              disabled={running}
              placeholder="例如：在登录页填入用户名 alice、密码 123456 并点击登录按钮，确认页面出现“欢迎, alice”后截图留证"
              className="w-full p-2.5 rounded-lg bg-[#141518] border border-white/[0.09] focus:border-[#38bdf8] text-xs text-white placeholder-[#666c7a] outline-none resize-y"
            />
            <div className="flex flex-wrap gap-1.5">
              {GOAL_CHIPS.map((chip) => (
                <button
                  key={chip}
                  type="button"
                  disabled={running}
                  onClick={() => setGoal(chip)}
                  className="px-2 py-1 rounded-md bg-white/[0.04] hover:bg-[#38bdf8]/20 border border-white/[0.07] text-[11px] text-[#c8cdd8] hover:text-white cursor-pointer"
                >
                  {chip}
                </button>
              ))}
            </div>
          </div>

          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-[#7c8393]">
              原理：AI 观察实时页面 DOM 快照并驱动 Edge/Chrome 执行，跑通后一键固化为 0-token 确定性步骤。
            </span>
            <button
              type="button"
              disabled={running || !goal.trim()}
              onClick={() => void handleStartExplore()}
              className="px-4 h-8 rounded-lg bg-gradient-to-r from-[#0ea5e9] to-[#6d4aff] hover:from-[#38bdf8] hover:to-[#7c5cff] disabled:opacity-50 text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer shrink-0"
            >
              {running ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Sparkles className="w-3.5 h-3.5" />
              )}
              {running ? 'AI 正在真实浏览器中探索页面...' : '开始 AI 自主探索'}
            </button>
          </div>

          {error && (
            <div className="px-3 py-2 rounded-lg bg-[#f75464]/12 border border-[#f75464]/35 text-xs text-[#ffd6da] flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-[#ff8b96] shrink-0 mt-0.5" />
              <span className="break-all">{error}</span>
            </div>
          )}

          {/* Exploration Results + Freeze Actions */}
          {result && (
            <div className="space-y-3 pt-2 border-t border-white/[0.08]">
              <div className="p-3 rounded-xl bg-[#21242c] border border-[#38bdf8]/35 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs font-semibold text-white">
                    <CheckCircle2
                      className={`w-4 h-4 ${
                        result.ok && result.passed ? 'text-[#4ade80]' : 'text-[#f0c674]'
                      }`}
                    />
                    <span>
                      {result.ok && result.passed
                        ? 'AI 页面探索通过'
                        : 'AI 探索已结束（可检查并微调步骤）'}
                    </span>
                    <span className="font-mono text-[11px] font-normal text-[#8d94a3]">
                      ({result.cliUsed} · {result.rounds} 轮 ·{' '}
                      {(result.durationMs / 1000).toFixed(1)}s)
                    </span>
                  </div>
                </div>
                {result.summary && (
                  <p className="text-xs text-[#dfe1e5] leading-relaxed whitespace-pre-wrap">
                    {result.summary}
                  </p>
                )}

                {/* Freeze CTA Bar */}
                {result.recordedActions.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2 pt-1.5 border-t border-white/[0.07]">
                    <span className="text-[11px] text-[#7dd3fc] flex items-center gap-1 mr-auto">
                      <Snowflake className="w-3.5 h-3.5" />
                      已录制 {result.recordedActions.length} 个确定性动作（固化后回放 0 token）
                    </span>

                    {targetStepId && onFreezeToTargetStep && (
                      <button
                        type="button"
                        onClick={() => {
                          onFreezeToTargetStep(targetStepId, result.recordedActions);
                          onClose();
                        }}
                        className="px-3 h-7 rounded-md bg-[#3574f0] hover:bg-[#4682f5] text-white text-[11px] font-medium flex items-center gap-1 cursor-pointer"
                      >
                        <Snowflake className="w-3 h-3" />
                        固化覆盖当前步骤
                      </button>
                    )}

                    {!targetStepId && hasActiveScenario && onFreezeAsNewStep && (
                      <button
                        type="button"
                        onClick={() => {
                          onFreezeAsNewStep(
                            goal.trim().slice(0, 24) || 'AI 探索固化步骤',
                            result.recordedActions
                          );
                          onClose();
                        }}
                        className="px-3 h-7 rounded-md bg-[#282c35] hover:bg-[#323744] border border-white/[0.12] text-white text-[11px] font-medium flex items-center gap-1 cursor-pointer"
                      >
                        <Plus className="w-3 h-3 text-[#38bdf8]" />
                        加入当前场景
                      </button>
                    )}

                    <button
                      type="button"
                      disabled={freezing}
                      onClick={async () => {
                        setFreezing(true);
                        try {
                          await onFreezeAsNewScenario(
                            goal.trim().slice(0, 26) || 'AI 探索固化场景',
                            result.summary || goal.trim(),
                            result.recordedActions
                          );
                          onClose();
                        } finally {
                          setFreezing(false);
                        }
                      }}
                      className="px-3 h-7 rounded-md bg-[#2f7d4b] hover:bg-[#379258] disabled:opacity-50 text-white text-[11px] font-medium flex items-center gap-1 cursor-pointer"
                    >
                      <Snowflake className="w-3 h-3" />
                      {freezing ? '保存中...' : '固化并新建独立场景'}
                    </button>
                  </div>
                )}
              </div>

              {/* Recorded Actions Preview */}
              {result.recordedActions.length > 0 && (
                <div className="p-3 rounded-xl bg-[#21242c] border border-white/[0.08] space-y-1.5">
                  <div className="text-[11px] font-semibold text-[#c8cdd8]">
                    录制到的确定性动作序列
                  </div>
                  <div className="space-y-1">
                    {result.recordedActions.map((act, i) => (
                      <div
                        key={act.id || i}
                        className="px-2 py-1 rounded bg-[#141518] border border-white/[0.05] text-[11px] font-mono flex items-center gap-2"
                      >
                        <span className="text-[#666c7a] w-5 shrink-0">#{i + 1}</span>
                        <span className="px-1.5 py-[1px] rounded bg-[#38bdf8]/15 text-[#7dd3fc] text-[10px] shrink-0">
                          {act.kind}
                        </span>
                        <span className="text-[#dfe1e5] truncate">
                          {act.kind === 'goto'
                            ? act.url || '/'
                            : act.kind === 'fill'
                              ? `${act.selector} = ${JSON.stringify(act.value ?? '')}`
                              : act.kind === 'click' || act.kind === 'wait_selector'
                                ? act.selector
                                : act.kind === 'assert_text'
                                  ? `${act.selector ? `(${act.selector}) ` : ''}${act.value}`
                                  : act.kind === 'assert_url'
                                    ? act.url || act.value
                                    : act.kind === 'screenshot'
                                      ? act.label || '截图'
                                      : act.kind === 'press'
                                        ? act.value || 'Enter'
                                        : `${act.delayMs ?? 800}ms`}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Screenshots */}
              {result.screenshots.length > 0 && (
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  {result.screenshots.map((shot, idx) => (
                    <button
                      key={`${shot.url}-${idx}`}
                      type="button"
                      onClick={() => setLightboxShot(shot)}
                      className="rounded-lg overflow-hidden bg-[#0e1013] border border-white/[0.1] hover:border-[#38bdf8] text-left cursor-pointer"
                    >
                      <div className="aspect-video bg-black/50 overflow-hidden">
                        <img
                          src={shot.url}
                          alt={shot.label}
                          className="w-full h-full object-cover"
                        />
                      </div>
                      <div className="px-2 py-1 text-[10.5px] text-[#d5d8e0] truncate">
                        📸 {shot.label}
                      </div>
                    </button>
                  ))}
                </div>
              )}

              {/* Console / Network Errors */}
              {result.browserConsoleErrors.length > 0 && (
                <div className="p-2.5 rounded-lg bg-[#f75464]/10 border border-[#f75464]/30 space-y-1">
                  <div className="text-[11px] font-medium text-[#ff8b96]">
                    探索期间浏览器 Console / JS 报错 ({result.browserConsoleErrors.length})
                  </div>
                  <pre className="text-[10.5px] font-mono-log text-[#ffd6da] max-h-28 overflow-auto whitespace-pre-wrap break-all">
                    {result.browserConsoleErrors.join('\n')}
                  </pre>
                </div>
              )}

              {result.browserNetworkErrors.length > 0 && (
                <div className="p-2.5 rounded-lg bg-[#f0c674]/10 border border-[#f0c674]/30 space-y-1">
                  <div className="text-[11px] font-medium text-[#f0c674]">
                    探索期间失败网络请求 ({result.browserNetworkErrors.length})
                  </div>
                  <pre className="text-[10.5px] font-mono-log text-[#fde68a] max-h-28 overflow-auto whitespace-pre-wrap break-all">
                    {result.browserNetworkErrors.join('\n')}
                  </pre>
                </div>
              )}

              {/* Exploration Trace Log */}
              <div>
                <button
                  type="button"
                  onClick={() => setShowLog((v) => !v)}
                  className="text-[11px] text-[#8d94a3] hover:text-white flex items-center gap-1 cursor-pointer"
                >
                  {showLog ? (
                    <ChevronDown className="w-3.5 h-3.5" />
                  ) : (
                    <ChevronRight className="w-3.5 h-3.5" />
                  )}
                  查看探索执行日志
                </button>
                {showLog && (
                  <pre className="mt-1.5 p-2.5 rounded-lg bg-[#0e1013] border border-white/[0.06] text-[11px] font-mono-log text-[#c8cdd8] max-h-56 overflow-auto whitespace-pre-wrap break-all">
                    {result.log}
                  </pre>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {lightboxShot && (
        <div
          className="fixed inset-0 z-60 bg-black/85 flex items-center justify-center p-6"
          onClick={() => setLightboxShot(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="max-w-5xl max-h-[90vh] bg-[#1b1e25] border border-white/[0.15] rounded-xl overflow-hidden flex flex-col"
          >
            <div className="flex items-center justify-between px-4 py-2 border-b border-white/[0.08] text-xs text-white">
              <span>📸 {lightboxShot.label}</span>
              <button
                type="button"
                onClick={() => setLightboxShot(null)}
                className="p-1 rounded hover:bg-white/[0.1] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-3 overflow-auto bg-black/40">
              <img
                src={lightboxShot.url}
                alt={lightboxShot.label}
                className="max-w-full max-h-[78vh] rounded mx-auto"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
