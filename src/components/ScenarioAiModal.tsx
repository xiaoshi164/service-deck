import React, { useState } from 'react';
import {
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Database,
  Loader2,
  Plus,
  Settings,
  Sparkles,
  X,
} from 'lucide-react';
import type {
  AiCliProviderId,
  ServiceConfig,
  ServiceScenario,
} from '../../shared/types';
import { api } from '../lib/api';

interface ScenarioAiModalProps {
  mode: 'analyze' | 'testdata';
  service: ServiceConfig;
  defaultProvider: AiCliProviderId;
  hasActiveScenario: boolean;
  onAdoptScenarios: (scenarios: ServiceScenario[]) => Promise<void>;
  onAddAiStepToCurrentScenario?: (
    name: string,
    prompt: string,
    provider?: AiCliProviderId
  ) => void;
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

const ANALYZE_FOCUS_CHIPS = [
  '分析核心接口与单元测试命令，生成冒烟回归场景',
  '识别数据库初始化、接口调用与异步日志断言场景',
  '重点覆盖失败边界条件与异常恢复场景',
];

const TESTDATA_CHIPS = [
  {
    label: '生成 SQL 测试数据',
    prompt:
      '分析本项目的数据表/实体定义，生成一份幂等的测试数据初始化脚本（或直接写入测试库），包含典型正常用户与订单边界数据，并打印已创建的关键 ID。',
  },
  {
    label: '生成 Fixture JSON 夹具',
    prompt:
      '根据项目中的接口入参/DTO 结构，在项目的测试目录下生成结构化的 JSON 测试数据夹具文件，并输出文件路径与使用方式。',
  },
  {
    label: '调用本地接口造数',
    prompt:
      '使用环境变量 SERVICEDECK_SERVICE_URL 调用当前运行中的本地服务接口，创建一套端到端联调所需的测试数据，并打印返回的业务 ID。',
  },
];

export const ScenarioAiModal: React.FC<ScenarioAiModalProps> = ({
  mode,
  service,
  defaultProvider,
  hasActiveScenario,
  onAdoptScenarios,
  onAddAiStepToCurrentScenario,
  onOpenAiCliSettings,
  onClose,
}) => {
  const [provider, setProvider] = useState<AiCliProviderId>(defaultProvider);
  const [focus, setFocus] = useState('');
  const [testDataPrompt, setTestDataPrompt] = useState('');
  const [running, setRunning] = useState(false);
  const [error, setError] = useState('');
  const [showRaw, setShowRaw] = useState(false);
  const [adoptedIds, setAdoptedIds] = useState<Record<string, boolean>>({});
  const [adoptingAll, setAdoptingAll] = useState(false);

  const [analyzeResult, setAnalyzeResult] = useState<{
    summary: string;
    scenarios: ServiceScenario[];
    rawOutput: string;
    cliUsed: string;
    command: string;
    durationMs: number;
  } | null>(null);

  const [testDataResult, setTestDataResult] = useState<{
    ok: boolean;
    cliUsed: string;
    command: string;
    exitCode: number | null;
    output: string;
    durationMs: number;
    error?: string;
  } | null>(null);

  const handleAnalyze = async () => {
    setRunning(true);
    setError('');
    setAnalyzeResult(null);
    setAdoptedIds({});
    try {
      const res = await api.aiAnalyzeServiceScenarios(service.id, {
        focus: focus.trim() || undefined,
        provider,
      });
      setAnalyzeResult(res);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
    }
  };

  const handleGenerateTestData = async () => {
    const prompt = testDataPrompt.trim();
    if (!prompt) {
      setError('请先填写需要 AI 创建的测试数据说明');
      return;
    }
    setRunning(true);
    setError('');
    setTestDataResult(null);
    try {
      const res = await api.aiGenerateServiceTestData(service.id, {
        prompt,
        provider,
      });
      setTestDataResult(res);
      if (!res.ok) {
        setError(res.error || 'AI CLI 执行返回失败');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
    }
  };

  const handleAdoptOne = async (sc: ServiceScenario) => {
    await onAdoptScenarios([sc]);
    setAdoptedIds((prev) => ({ ...prev, [sc.id]: true }));
  };

  const handleAdoptAll = async () => {
    if (!analyzeResult || analyzeResult.scenarios.length === 0) return;
    const remaining = analyzeResult.scenarios.filter((sc) => !adoptedIds[sc.id]);
    if (remaining.length === 0) return;
    setAdoptingAll(true);
    try {
      await onAdoptScenarios(remaining);
      const next: Record<string, boolean> = { ...adoptedIds };
      for (const sc of remaining) next[sc.id] = true;
      setAdoptedIds(next);
    } finally {
      setAdoptingAll(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/65 backdrop-blur-[2px] flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-3xl max-h-[85vh] popover-surface rounded-xl overflow-hidden flex flex-col border border-white/[0.1]"
      >
        {/* Header */}
        <div className="shrink-0 flex items-center justify-between px-4 py-3 border-b border-white/[0.08] bg-[#21242c]">
          <div className="flex items-center gap-2 min-w-0">
            {mode === 'analyze' ? (
              <Sparkles className="w-4 h-4 text-[#a78bfa] shrink-0" />
            ) : (
              <Database className="w-4 h-4 text-[#38bdf8] shrink-0" />
            )}
            <h3 className="text-sm font-semibold text-white truncate">
              {mode === 'analyze'
                ? `AI 分析项目并生成场景 — ${service.name}`
                : `AI 创建测试数据 — ${service.name}`}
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
          {/* CLI Selector Bar */}
          <div className="p-3 rounded-xl bg-[#21242c] border border-white/[0.08] flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex items-center gap-2 flex-wrap">
              <Bot className="w-4 h-4 text-[#a78bfa] shrink-0" />
              <span className="text-xs text-[#c8cdd8]">调用 CLI:</span>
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
              <span className="text-[11px] font-mono text-[#7c8393] truncate max-w-[260px]">
                目录: {service.cwd}
              </span>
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
              配置 AI CLI
            </button>
          </div>

          {mode === 'analyze' ? (
            <>
              <div className="space-y-2">
                <label className="block text-xs font-medium text-[#dfe1e5]">
                  分析侧重点（可选）
                </label>
                <textarea
                  rows={2}
                  value={focus}
                  onChange={(e) => setFocus(e.target.value)}
                  disabled={running}
                  placeholder="例如：重点分析订单创建与支付回调流程，包含数据准备、接口回归命令和异步日志断言"
                  className="w-full p-2.5 rounded-lg bg-[#141518] border border-white/[0.09] focus:border-[#a78bfa] text-xs text-white placeholder-[#666c7a] outline-none resize-y"
                />
                <div className="flex flex-wrap gap-1.5">
                  {ANALYZE_FOCUS_CHIPS.map((chip) => (
                    <button
                      key={chip}
                      type="button"
                      disabled={running}
                      onClick={() => setFocus(chip)}
                      className="px-2 py-1 rounded-md bg-white/[0.04] hover:bg-[#a78bfa]/20 border border-white/[0.07] text-[11px] text-[#c8cdd8] hover:text-white cursor-pointer"
                    >
                      {chip}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={running}
                  onClick={() => void handleAnalyze()}
                  className="px-4 h-8 rounded-lg bg-gradient-to-r from-[#6d4aff] to-[#3574f0] hover:from-[#7c5cff] hover:to-[#4682f5] disabled:opacity-50 text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer"
                >
                  {running ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="w-3.5 h-3.5" />
                  )}
                  {running ? '正在调用 CLI 分析项目代码...' : '开始 AI 分析生成场景'}
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="space-y-2">
                <label className="block text-xs font-medium text-[#dfe1e5]">
                  告诉 AI 要创建什么样的测试数据
                </label>
                <textarea
                  rows={4}
                  value={testDataPrompt}
                  onChange={(e) => setTestDataPrompt(e.target.value)}
                  disabled={running}
                  placeholder="例如：在 test 环境生成 3 个测试用户和 5 笔不同状态的测试订单，优先复用项目已有脚本或接口（可使用 SERVICEDECK_SERVICE_URL）"
                  className="w-full p-2.5 rounded-lg bg-[#141518] border border-white/[0.09] focus:border-[#38bdf8] text-xs text-white placeholder-[#666c7a] outline-none resize-y"
                />
                <div className="flex flex-wrap gap-1.5">
                  {TESTDATA_CHIPS.map((chip) => (
                    <button
                      key={chip.label}
                      type="button"
                      disabled={running}
                      onClick={() => setTestDataPrompt(chip.prompt)}
                      className="px-2 py-1 rounded-md bg-white/[0.04] hover:bg-[#38bdf8]/20 border border-white/[0.07] text-[11px] text-[#c8cdd8] hover:text-white cursor-pointer"
                    >
                      {chip.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-end gap-2">
                {hasActiveScenario && onAddAiStepToCurrentScenario && (
                  <button
                    type="button"
                    disabled={running || !testDataPrompt.trim()}
                    onClick={() => {
                      onAddAiStepToCurrentScenario(
                        'AI 创建测试数据',
                        testDataPrompt.trim(),
                        provider !== defaultProvider ? provider : undefined
                      );
                      onClose();
                    }}
                    className="px-3 h-8 rounded-lg bg-[#282c35] hover:bg-[#323744] disabled:opacity-40 border border-white/[0.1] text-xs text-[#c4b5fd] hover:text-white flex items-center gap-1.5 cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    保存为当前场景的 AI 步骤
                  </button>
                )}
                <button
                  type="button"
                  disabled={running || !testDataPrompt.trim()}
                  onClick={() => void handleGenerateTestData()}
                  className="px-4 h-8 rounded-lg bg-gradient-to-r from-[#0ea5e9] to-[#3574f0] hover:from-[#38bdf8] hover:to-[#4682f5] disabled:opacity-50 text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer"
                >
                  {running ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Database className="w-3.5 h-3.5" />
                  )}
                  {running ? '正在调用 CLI 创建测试数据...' : '立即调用 CLI 创建测试数据'}
                </button>
              </div>
            </>
          )}

          {error && (
            <div className="px-3 py-2 rounded-lg bg-[#f75464]/12 border border-[#f75464]/35 text-xs text-[#ffd6da] flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-[#ff8b96] shrink-0 mt-0.5" />
              <span className="break-all">{error}</span>
            </div>
          )}

          {/* Analyze Results */}
          {analyzeResult && (
            <div className="space-y-3 pt-2 border-t border-white/[0.08]">
              <div className="p-3 rounded-xl bg-[#21242c] border border-[#a78bfa]/30 space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-white flex items-center gap-1.5">
                    <CheckCircle2 className="w-4 h-4 text-[#4ade80]" />
                    项目分析摘要
                    <span className="text-[11px] font-mono text-[#8d94a3]">
                      ({analyzeResult.cliUsed} · {(analyzeResult.durationMs / 1000).toFixed(1)}s)
                    </span>
                  </span>
                  {analyzeResult.scenarios.length > 0 && (
                    <button
                      type="button"
                      disabled={
                        adoptingAll ||
                        analyzeResult.scenarios.every((sc) => adoptedIds[sc.id])
                      }
                      onClick={() => void handleAdoptAll()}
                      className="px-2.5 h-7 rounded-lg bg-[#2f7d4b] hover:bg-[#379258] disabled:opacity-50 text-white text-xs font-medium flex items-center gap-1 cursor-pointer"
                    >
                      <Check className="w-3.5 h-3.5" />
                      {analyzeResult.scenarios.every((sc) => adoptedIds[sc.id])
                        ? '已全部采纳'
                        : `一键采纳全部 (${analyzeResult.scenarios.length})`}
                    </button>
                  )}
                </div>
                <p className="text-xs text-[#d5d8e0] leading-relaxed whitespace-pre-wrap">
                  {analyzeResult.summary || '分析完成，请查看下方生成的测试场景。'}
                </p>
              </div>

              {analyzeResult.scenarios.length === 0 ? (
                <div className="p-3 rounded-lg bg-[#f0c674]/10 border border-[#f0c674]/30 text-xs text-[#f0c674]">
                  未能从 AI 输出中解析出结构化场景 JSON，请展开下方原始输出查看。
                </div>
              ) : (
                <div className="space-y-2.5">
                  {analyzeResult.scenarios.map((sc) => {
                    const adopted = !!adoptedIds[sc.id];
                    return (
                      <div
                        key={sc.id}
                        className="p-3 rounded-xl bg-[#21242c] border border-white/[0.08] space-y-2"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="text-xs font-semibold text-white">{sc.name}</div>
                            {sc.description && (
                              <div className="text-[11px] text-[#9aa0ae] mt-0.5">
                                {sc.description}
                              </div>
                            )}
                          </div>
                          <button
                            type="button"
                            disabled={adopted}
                            onClick={() => void handleAdoptOne(sc)}
                            className={`px-2.5 h-7 rounded-md text-[11px] font-medium flex items-center gap-1 shrink-0 cursor-pointer ${
                              adopted
                                ? 'bg-[#4ade80]/15 text-[#4ade80] cursor-default'
                                : 'bg-[#3574f0] hover:bg-[#4682f5] text-white'
                            }`}
                          >
                            {adopted ? (
                              <>
                                <Check className="w-3 h-3" /> 已采纳
                              </>
                            ) : (
                              <>
                                <Plus className="w-3 h-3" /> 采纳此场景
                              </>
                            )}
                          </button>
                        </div>

                        <div className="space-y-1">
                          {sc.steps.map((st, i) => (
                            <div
                              key={st.id}
                              className="px-2 py-1.5 rounded bg-[#141518] border border-white/[0.05] text-[11px] flex items-center gap-2"
                            >
                              <span className="font-mono text-[#7c8393]">#{i + 1}</span>
                              <span
                                className={`px-1.5 py-[1px] rounded text-[10px] font-semibold shrink-0 ${
                                  st.kind === 'command'
                                    ? 'bg-[#3574f0]/20 text-[#70b8ff]'
                                    : st.kind === 'browser'
                                      ? 'bg-[#38bdf8]/20 text-[#7dd3fc]'
                                      : st.kind === 'log_assert'
                                        ? 'bg-[#4ade80]/15 text-[#4ade80]'
                                        : st.kind === 'ai_cli'
                                          ? 'bg-[#a78bfa]/20 text-[#c4b5fd]'
                                          : 'bg-white/[0.08] text-[#c8cdd8]'
                                }`}
                              >
                                {st.kind === 'command'
                                  ? '命令'
                                  : st.kind === 'browser'
                                    ? '页面自动化'
                                    : st.kind === 'log_assert'
                                      ? '日志断言'
                                      : st.kind === 'ai_cli'
                                        ? 'AI CLI'
                                        : '等待'}
                              </span>
                              <span className="text-white font-medium shrink-0">{st.name}</span>
                              <span className="font-mono text-[#8d94a3] truncate">
                                {st.kind === 'command'
                                  ? st.command
                                  : st.kind === 'browser'
                                    ? `${st.browserActions?.length || 0} 个浏览器动作`
                                    : st.kind === 'log_assert'
                                      ? st.pattern
                                      : st.kind === 'ai_cli'
                                        ? st.aiPrompt
                                        : `${st.delayMs ?? 2000}ms`}
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              <div>
                <button
                  type="button"
                  onClick={() => setShowRaw((v) => !v)}
                  className="text-[11px] text-[#8d94a3] hover:text-white flex items-center gap-1 cursor-pointer"
                >
                  {showRaw ? (
                    <ChevronDown className="w-3.5 h-3.5" />
                  ) : (
                    <ChevronRight className="w-3.5 h-3.5" />
                  )}
                  查看 CLI 原始输出
                </button>
                {showRaw && (
                  <pre className="mt-1.5 p-2.5 rounded-lg bg-[#0e1013] border border-white/[0.06] text-[11px] font-mono-log text-[#c8cdd8] max-h-56 overflow-auto whitespace-pre-wrap break-all">
                    {analyzeResult.rawOutput}
                  </pre>
                )}
              </div>
            </div>
          )}

          {/* Test Data Results */}
          {testDataResult && (
            <div className="space-y-2 pt-2 border-t border-white/[0.08]">
              <div className="flex items-center justify-between text-xs">
                <span
                  className={`font-semibold flex items-center gap-1.5 ${
                    testDataResult.ok ? 'text-[#4ade80]' : 'text-[#ff8b96]'
                  }`}
                >
                  <CheckCircle2 className="w-4 h-4" />
                  {testDataResult.ok ? '测试数据创建执行完成' : '测试数据创建失败'}
                  <span className="font-mono text-[11px] text-[#8d94a3]">
                    ({testDataResult.cliUsed} · {(testDataResult.durationMs / 1000).toFixed(1)}s)
                  </span>
                </span>
              </div>
              <div className="text-[11px] font-mono text-[#7c8393] break-all">
                $ {testDataResult.command}
              </div>
              <pre className="p-3 rounded-lg bg-[#0e1013] border border-white/[0.07] text-[11.5px] font-mono-log text-[#dfe1e5] max-h-72 overflow-auto whitespace-pre-wrap break-all">
                {testDataResult.output || '(无输出)'}
              </pre>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
