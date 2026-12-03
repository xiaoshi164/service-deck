import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Bot,
  Check,
  CheckCircle2,
  Clock,
  Compass,
  Copy,
  Database,
  FileSearch,
  FlaskConical,
  Globe,
  Loader2,
  Play,
  Plus,
  Save,
  Settings,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import type {
  AiCliConfig,
  AiCliProviderId,
  BrowserScreenshotArtifact,
  ScenarioCommandSuggestion,
  ScenarioRunRecord,
  ScenarioStep,
  ScenarioStepKind,
  ServiceConfig,
  ServiceRuntime,
  ServiceScenario,
} from '../../shared/types';
import { api } from '../lib/api';
import { AiBrowserExploreModal } from './AiBrowserExploreModal';
import { BrowserStepEditor } from './BrowserStepEditor';
import { ScenarioAiModal } from './ScenarioAiModal';

interface ServiceScenariosPanelProps {
  service: ServiceConfig;
  runtime?: ServiceRuntime;
  runs: ScenarioRunRecord[];
  aiCliConfig?: AiCliConfig;
  onOpenAiCliSettings?: () => void;
  onSaveScenarios: (serviceId: string, scenarios: ServiceScenario[]) => Promise<void>;
  onRunStarted: (run: ScenarioRunRecord) => void;
  onJumpToConsole: () => void;
  onShowToast: (msg: string, isError?: boolean) => void;
}

function fmtDuration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms)) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function fmtClock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

function buildAiReport(service: ServiceConfig, run: ScenarioRunRecord): string {
  const lines: string[] = [
    `### ServiceDeck 场景测试报告`,
    `- 项目/服务: ${service.name} (${service.cwd})`,
    `- 场景名称: ${run.scenarioName}`,
    run.presetName ? `- 执行环境: ${run.presetName}` : '',
    `- 结果状态: ${run.status.toUpperCase()}${run.durationMs !== undefined ? ` (${fmtDuration(run.durationMs)})` : ''}`,
    run.error ? `- 失败摘要: ${run.error}` : '',
    '',
    '#### 步骤明细',
  ].filter((x) => x !== undefined);

  for (const st of run.steps) {
    lines.push(
      `- [${st.status.toUpperCase()}] ${st.name} (${st.kind}${st.durationMs !== undefined ? `, ${fmtDuration(st.durationMs)}` : ''})${st.error ? ` — ${st.error}` : ''}`
    );
    if (st.command) lines.push(`  - 命令: \`${st.command}\``);
    if (st.matchedLogLine) lines.push(`  - 命中日志: \`${st.matchedLogLine}\``);
    if (st.browserConsoleErrors && st.browserConsoleErrors.length > 0) {
      lines.push('  - 浏览器 Console 报错:', ...st.browserConsoleErrors.map((e) => `    - ${e}`));
    }
    if (st.browserNetworkErrors && st.browserNetworkErrors.length > 0) {
      lines.push('  - 浏览器失败网络请求:', ...st.browserNetworkErrors.map((e) => `    - ${e}`));
    }
    if (st.status === 'failed' && st.output) {
      const tail = st.output.split('\n').slice(-40).join('\n');
      lines.push('```text\n' + tail + '\n```');
    }
  }

  if (run.serviceErrorLines && run.serviceErrorLines.length > 0) {
    lines.push('', '#### 期间服务端 ERROR 日志', '```text', ...run.serviceErrorLines.slice(-25), '```');
  }

  return lines.filter((l, i, arr) => !(l === '' && arr[i - 1] === '')).join('\n');
}

function makeStep(kind: ScenarioStepKind, presetCmd?: { label: string; command: string }): ScenarioStep {
  const id = `step-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  if (kind === 'command') {
    return {
      id,
      name: presetCmd?.label || '运行项目测试命令',
      kind: 'command',
      enabled: true,
      command: presetCmd?.command || '',
      timeoutMs: 120_000,
    };
  }
  if (kind === 'log_assert') {
    return {
      id,
      name: '等待服务日志关键字',
      kind: 'log_assert',
      enabled: true,
      pattern: '',
      useRegex: false,
      sinceStepStart: true,
      timeoutMs: 30_000,
    };
  }
  if (kind === 'browser') {
    const now = Date.now();
    return {
      id,
      name: '浏览器页面验证',
      kind: 'browser',
      enabled: true,
      browserHeaded: false,
      browserFailOnConsoleError: false,
      browserFailOnNetworkError: false,
      browserActions: [
        { id: `act-${now}-1`, kind: 'goto', url: '/' },
        { id: `act-${now}-2`, kind: 'wait', delayMs: 500 },
        { id: `act-${now}-3`, kind: 'screenshot', label: '首页截图' },
      ],
    };
  }
  if (kind === 'ai_cli') {
    return {
      id,
      name: 'AI CLI 造数 / 验证',
      kind: 'ai_cli',
      enabled: true,
      aiPrompt: '',
      timeoutMs: 180_000,
    };
  }
  return {
    id,
    name: '等待延时',
    kind: 'delay',
    enabled: true,
    delayMs: 2000,
  };
}

export const ServiceScenariosPanel: React.FC<ServiceScenariosPanelProps> = ({
  service,
  runtime,
  runs,
  aiCliConfig,
  onOpenAiCliSettings,
  onSaveScenarios,
  onRunStarted,
  onJumpToConsole,
  onShowToast,
}) => {
  const [scenarios, setScenarios] = useState<ServiceScenario[]>(service.scenarios || []);
  const [selectedId, setSelectedId] = useState<string>(service.scenarios?.[0]?.id || '');
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [suggestions, setSuggestions] = useState<ScenarioCommandSuggestion[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string>('');
  const [startingId, setStartingId] = useState<string | null>(null);
  const [copiedReport, setCopiedReport] = useState(false);
  const [aiModalMode, setAiModalMode] = useState<'analyze' | 'testdata' | null>(null);
  const [aiExploreState, setAiExploreState] = useState<{
    open: boolean;
    targetStepId?: string | null;
  }>({ open: false });
  const [lightboxShot, setLightboxShot] = useState<BrowserScreenshotArtifact | null>(null);
  const effectiveAiProvider: AiCliProviderId = aiCliConfig?.provider || 'claude';

  useEffect(() => {
    setScenarios(service.scenarios || []);
    setSelectedId((prev) => {
      if (prev && (service.scenarios || []).some((s) => s.id === prev)) return prev;
      return service.scenarios?.[0]?.id || '';
    });
    setDirty(false);
  }, [service.id, service.updatedAt]);

  useEffect(() => {
    let active = true;
    void api
      .getScenarioSuggestions(service.id)
      .then((res) => {
        if (active) setSuggestions(res.commands || []);
      })
      .catch(() => {
        if (active) setSuggestions([]);
      });
    return () => {
      active = false;
    };
  }, [service.id, service.cwd]);

  const currentScenario = useMemo(
    () => scenarios.find((s) => s.id === selectedId) || null,
    [scenarios, selectedId]
  );

  const runsForSelected = useMemo(
    () => runs.filter((r) => !selectedId || r.scenarioId === selectedId),
    [runs, selectedId]
  );

  const displayedRun = useMemo(() => {
    if (selectedRunId) {
      const hit = runs.find((r) => r.runId === selectedRunId);
      if (hit && (!selectedId || hit.scenarioId === selectedId)) return hit;
    }
    return runsForSelected[0] || null;
  }, [runs, runsForSelected, selectedId, selectedRunId]);

  const latestRunByScenario = useMemo(() => {
    const map = new Map<string, ScenarioRunRecord>();
    for (const r of runs) {
      if (!map.has(r.scenarioId)) map.set(r.scenarioId, r);
    }
    return map;
  }, [runs]);

  const activeRunningRun = useMemo(
    () => runs.find((r) => r.scenarioId === selectedId && r.status === 'running') || null,
    [runs, selectedId]
  );

  const patchScenario = (patch: Partial<ServiceScenario>) => {
    if (!currentScenario) return;
    setScenarios((prev) =>
      prev.map((sc) =>
        sc.id === currentScenario.id ? { ...sc, ...patch, updatedAt: Date.now() } : sc
      )
    );
    setDirty(true);
  };

  const patchStep = (stepId: string, patch: Partial<ScenarioStep>) => {
    if (!currentScenario) return;
    patchScenario({
      steps: currentScenario.steps.map((st) => (st.id === stepId ? { ...st, ...patch } : st)),
    });
  };

  const moveStep = (index: number, delta: -1 | 1) => {
    if (!currentScenario) return;
    const nextIdx = index + delta;
    if (nextIdx < 0 || nextIdx >= currentScenario.steps.length) return;
    const copy = [...currentScenario.steps];
    const [moved] = copy.splice(index, 1);
    copy.splice(nextIdx, 0, moved);
    patchScenario({ steps: copy });
  };

  const deleteStep = (stepId: string) => {
    if (!currentScenario) return;
    patchScenario({ steps: currentScenario.steps.filter((st) => st.id !== stepId) });
  };

  const handleSave = async (nextList?: ServiceScenario[]) => {
    const listToSave = nextList || scenarios;
    setSaving(true);
    try {
      await onSaveScenarios(service.id, listToSave);
      setDirty(false);
    } finally {
      setSaving(false);
    }
  };

  const handleCreateScenario = async (template?: ScenarioCommandSuggestion) => {
    const now = Date.now();
    const newScenario: ServiceScenario = {
      id: `sc-${now}-${Math.random().toString(36).slice(2, 6)}`,
      name: template ? `${template.label} 场景` : `场景 ${scenarios.length + 1}`,
      description: template?.description || '',
      autoStartService: true,
      stopAfterRun: false,
      readyTimeoutMs: 45_000,
      steps: [makeStep('command', template)],
      createdAt: now,
      updatedAt: now,
    };
    const next = [...scenarios, newScenario];
    setScenarios(next);
    setSelectedId(newScenario.id);
    setSelectedRunId('');
    await handleSave(next);
  };

  const handleDeleteScenario = async (id: string) => {
    const target = scenarios.find((s) => s.id === id);
    if (!target || !window.confirm(`确定删除测试场景「${target.name}」吗？`)) return;
    const next = scenarios.filter((s) => s.id !== id);
    setScenarios(next);
    if (selectedId === id) {
      setSelectedId(next[0]?.id || '');
      setSelectedRunId('');
    }
    await handleSave(next);
  };

  const handleRunScenario = async (scenarioId: string) => {
    const sc = scenarios.find((s) => s.id === scenarioId);
    if (!sc) return;
    if (sc.steps.filter((s) => s.enabled !== false).length === 0) {
      onShowToast('请先至少添加并启用一个测试步骤', true);
      return;
    }
    setStartingId(scenarioId);
    try {
      if (dirty) {
        await handleSave();
      }
      const res = await api.runServiceScenario(service.id, scenarioId);
      setSelectedId(scenarioId);
      setSelectedRunId(res.run.runId);
      onRunStarted(res.run);
    } catch (err: unknown) {
      onShowToast(`启动场景测试失败: ${err instanceof Error ? err.message : String(err)}`, true);
    } finally {
      setStartingId(null);
    }
  };

  const handleCancelRun = async (runId: string) => {
    try {
      await api.cancelScenarioRun(service.id, runId);
      onShowToast('已发送终止测试信号');
    } catch (err: unknown) {
      onShowToast(`终止失败: ${err instanceof Error ? err.message : String(err)}`, true);
    }
  };

  const activePreset = service.presets.find((p) => p.id === service.activePresetId);

  return (
    <div className="h-full flex min-h-0 bg-[#141518]">
      {/* Left Sidebar: Scenario List */}
      <div className="w-[270px] shrink-0 border-r border-white/[0.07] bg-[#1a1c22] flex flex-col min-h-0">
        <div className="p-3 border-b border-white/[0.06] space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 min-w-0">
              <FlaskConical className="w-4 h-4 text-[#56a8f5] shrink-0" />
              <span className="text-xs font-semibold text-white truncate">
                项目场景 ({scenarios.length})
              </span>
            </div>
            <button
              type="button"
              onClick={() => void handleCreateScenario()}
              className="px-2 h-6 rounded-md bg-[#3574f0] hover:bg-[#4682f5] text-white text-[11px] font-medium flex items-center gap-1 cursor-pointer shrink-0"
            >
              <Plus className="w-3 h-3" />
              新建场景
            </button>
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              onClick={() => setAiModalMode('analyze')}
              title={`调用 ${effectiveAiProvider} 分析当前项目并自动生成场景`}
              className="px-2 h-7 rounded-md bg-[#6d4aff]/20 hover:bg-[#6d4aff]/32 border border-[#a78bfa]/35 text-[11px] text-[#d8ccff] hover:text-white flex items-center justify-center gap-1 cursor-pointer"
            >
              <Sparkles className="w-3 h-3 text-[#a78bfa] shrink-0" />
              <span className="truncate">AI 分析场景</span>
            </button>
            <button
              type="button"
              onClick={() => setAiModalMode('testdata')}
              title={`调用 ${effectiveAiProvider} 创建测试数据`}
              className="px-2 h-7 rounded-md bg-[#0ea5e9]/18 hover:bg-[#0ea5e9]/30 border border-[#38bdf8]/35 text-[11px] text-[#bae6fd] hover:text-white flex items-center justify-center gap-1 cursor-pointer"
            >
              <Database className="w-3 h-3 text-[#38bdf8] shrink-0" />
              <span className="truncate">AI 创建数据</span>
            </button>
          </div>
          <button
            type="button"
            onClick={() => setAiExploreState({ open: true, targetStepId: null })}
            title="自然语言描述页面目标，AI 自动操作浏览器探索并一键固化为确定性回放步骤"
            className="w-full px-2 h-7 rounded-md bg-gradient-to-r from-[#0ea5e9]/22 to-[#6d4aff]/22 hover:from-[#0ea5e9]/35 hover:to-[#6d4aff]/35 border border-[#38bdf8]/40 text-[11px] text-white font-medium flex items-center justify-center gap-1.5 cursor-pointer"
          >
            <Compass className="w-3.5 h-3.5 text-[#7dd3fc] shrink-0" />
            <span className="truncate">AI 探索页面并固化步骤</span>
          </button>
          {onOpenAiCliSettings && (
            <button
              type="button"
              onClick={onOpenAiCliSettings}
              className="w-full px-2 py-1 rounded bg-white/[0.03] hover:bg-white/[0.07] border border-white/[0.06] text-[10.5px] text-[#8d94a3] hover:text-[#dfe1e5] flex items-center justify-between cursor-pointer"
            >
              <span className="flex items-center gap-1 truncate">
                <Bot className="w-3 h-3 text-[#a78bfa] shrink-0" />
                当前 CLI: <strong className="font-mono text-[#c4b5fd]">{effectiveAiProvider}</strong>
              </span>
              <Settings className="w-3 h-3 shrink-0 opacity-75" />
            </button>
          )}
        </div>

        <div className="flex-1 overflow-y-auto p-2 space-y-1.5 min-h-0">
          {scenarios.length === 0 ? (
            <div className="px-2 py-6 text-center space-y-3">
              <div className="text-xs text-[#8d94a3] leading-relaxed">
                为「{service.name}」编排场景测试：自动拉起环境，执行项目测试命令与异步日志断言。
              </div>
              {suggestions.length > 0 && (
                <div className="space-y-1.5 text-left pt-1">
                  <div className="text-[10.5px] font-semibold uppercase tracking-wider text-[#666c7a] flex items-center gap-1">
                    <Sparkles className="w-3 h-3 text-[#f0c674]" />
                    一键从项目命令创建
                  </div>
                  {suggestions.slice(0, 4).map((sg) => (
                    <button
                      key={sg.command}
                      type="button"
                      onClick={() => void handleCreateScenario(sg)}
                      className="w-full p-2 rounded-lg bg-[#21242c] hover:bg-[#2a2f3b] border border-white/[0.08] text-left cursor-pointer transition-colors space-y-0.5"
                    >
                      <div className="text-xs font-medium text-white truncate">{sg.label}</div>
                      <div className="text-[10.5px] font-mono text-[#70b8ff] truncate">
                        $ {sg.command}
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : (
            scenarios.map((sc) => {
              const sel = sc.id === selectedId;
              const latest = latestRunByScenario.get(sc.id);
              const isRunning = latest?.status === 'running';
              const scPreset = service.presets.find((p) => p.id === sc.presetId);
              return (
                <div
                  key={sc.id}
                  onClick={() => {
                    setSelectedId(sc.id);
                    setSelectedRunId('');
                  }}
                  className={`group p-2.5 rounded-lg border cursor-pointer transition-colors ${
                    sel
                      ? 'bg-[#3574f0]/20 border-[#3574f0]/50 text-white'
                      : 'bg-[#21242c]/70 border-white/[0.06] text-[#d5d8e0] hover:bg-[#262a34]'
                  }`}
                >
                  <div className="flex items-center gap-1.5">
                    {isRunning ? (
                      <Loader2 className="w-3.5 h-3.5 text-[#56a8f5] animate-spin shrink-0" />
                    ) : latest?.status === 'passed' ? (
                      <CheckCircle2 className="w-3.5 h-3.5 text-[#4ade80] shrink-0" />
                    ) : latest?.status === 'failed' ? (
                      <XCircle className="w-3.5 h-3.5 text-[#f75464] shrink-0" />
                    ) : (
                      <FlaskConical className="w-3.5 h-3.5 text-[#7c8393] shrink-0" />
                    )}
                    <span className="text-xs font-medium truncate flex-1">{sc.name}</span>
                    <button
                      type="button"
                      disabled={isRunning || startingId === sc.id}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleRunScenario(sc.id);
                      }}
                      title="立即运行此场景"
                      className="opacity-70 group-hover:opacity-100 p-1 rounded hover:bg-[#2f7d4b] text-[#4ade80] hover:text-white disabled:opacity-30 cursor-pointer"
                    >
                      <Play className="w-3 h-3 fill-current" />
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleDeleteScenario(sc.id);
                      }}
                      title="删除场景"
                      className="opacity-0 group-hover:opacity-100 p-1 rounded hover:bg-[#5e2a34] text-[#9aa0ae] hover:text-[#ff8b96] cursor-pointer"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                  <div className="mt-1.5 flex items-center justify-between text-[10.5px] text-[#8d94a3]">
                    <span>
                      {sc.steps.length} 步骤 · {scPreset ? scPreset.name : '跟随当前环境'}
                    </span>
                    {latest?.durationMs !== undefined && (
                      <span className="font-mono">{fmtDuration(latest.durationMs)}</span>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Right Main Area: Editor + Live Run Report */}
      <div className="flex-1 min-w-0 overflow-y-auto p-4 space-y-4 bg-[#181a1f]">
        {!currentScenario ? (
          <div className="h-full flex flex-col items-center justify-center text-center gap-3 px-6">
            <FlaskConical className="w-10 h-10 text-[#56a8f5]/40" />
            <div className="text-sm font-medium text-[#dfe1e5]">
              还没有为「{service.name}」创建测试场景
            </div>
            <p className="text-xs text-[#8d94a3] max-w-md leading-relaxed">
              创建一个场景来编排测试步骤：运行前自动拉起服务并等待端口就绪，随后依次执行项目测试命令（自动继承 JDK/Node/环境变量）与异步日志关键字断言。
            </p>
            <div className="flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                onClick={() => setAiExploreState({ open: true, targetStepId: null })}
                className="px-4 h-8 rounded-lg bg-gradient-to-r from-[#0ea5e9] to-[#6d4aff] hover:from-[#38bdf8] hover:to-[#7c5cff] text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer"
              >
                <Compass className="w-3.5 h-3.5" />
                AI 探索页面并固化步骤
              </button>
              <button
                type="button"
                onClick={() => setAiModalMode('analyze')}
                className="px-4 h-8 rounded-lg bg-[#6d4aff]/25 hover:bg-[#6d4aff]/40 border border-[#a78bfa]/40 text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer"
              >
                <Sparkles className="w-3.5 h-3.5 text-[#a78bfa]" />
                AI 分析项目生成场景
              </button>
              <button
                type="button"
                onClick={() => void handleCreateScenario(suggestions[0])}
                className="px-4 h-8 rounded-lg bg-[#282c35] hover:bg-[#323744] border border-white/[0.1] text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                {suggestions[0] ? `快速创建「${suggestions[0].label}」场景` : '手动新建第一个测试场景'}
              </button>
            </div>
          </div>
        ) : (
          <>
            {/* Scenario Settings Card */}
            <div className="bg-[#21242c] border border-white/[0.08] rounded-xl p-3.5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex-1 min-w-[220px] space-y-1.5">
                  <input
                    value={currentScenario.name}
                    onChange={(e) => patchScenario({ name: e.target.value })}
                    placeholder="输入场景名称（如：订单下单核心回归）"
                    className="w-full h-8 px-2.5 rounded-lg bg-[#141518] border border-white/[0.09] focus:border-[#3574f0] text-sm font-semibold text-white outline-none"
                  />
                  <input
                    value={currentScenario.description || ''}
                    onChange={(e) => patchScenario({ description: e.target.value })}
                    placeholder="场景说明（可选，例如：验证 test 环境下单接口与 MQ 异步消费日志）"
                    className="w-full h-7 px-2.5 rounded-lg bg-[#141518] border border-white/[0.06] focus:border-[#3574f0] text-xs text-[#c8cdd8] placeholder-[#666c7a] outline-none"
                  />
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  {dirty && (
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => void handleSave()}
                      className="px-3 h-8 rounded-lg bg-[#3574f0] hover:bg-[#4682f5] disabled:opacity-50 text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer"
                    >
                      <Save className="w-3.5 h-3.5" />
                      {saving ? '保存中...' : '保存场景'}
                    </button>
                  )}
                  {activeRunningRun ? (
                    <button
                      type="button"
                      onClick={() => void handleCancelRun(activeRunningRun.runId)}
                      className="px-3.5 h-8 rounded-lg bg-[#d93f4c] hover:bg-[#eb4f5c] text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer"
                    >
                      <Square className="w-3 h-3 fill-current" />
                      终止测试
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={startingId === currentScenario.id}
                      onClick={() => void handleRunScenario(currentScenario.id)}
                      className="px-3.5 h-8 rounded-lg bg-gradient-to-b from-[#2f7d4b] to-[#26673d] hover:from-[#379258] hover:to-[#2d7a49] disabled:opacity-50 text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer shadow-sm"
                    >
                      {startingId === currentScenario.id ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Play className="w-3.5 h-3.5 fill-current" />
                      )}
                      运行场景
                    </button>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-4 pt-1 text-xs text-[#c8cdd8]">
                {service.presets.length > 0 && (
                  <label className="flex items-center gap-1.5">
                    <span className="text-[11px] text-[#8d94a3]">执行环境:</span>
                    <select
                      value={currentScenario.presetId || ''}
                      onChange={(e) =>
                        patchScenario({ presetId: e.target.value || undefined })
                      }
                      className="h-7 px-2 rounded-md bg-[#141518] border border-white/[0.09] text-xs text-white outline-none"
                    >
                      <option value="">
                        跟随当前环境 ({activePreset?.name || '默认'})
                      </option>
                      {service.presets.map((p) => (
                        <option key={p.id} value={p.id}>
                          固定使用: {p.name}
                          {p.port ? ` (:${p.port})` : ''}
                        </option>
                      ))}
                    </select>
                  </label>
                )}

                <label className="flex items-center gap-1.5 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={currentScenario.autoStartService !== false}
                    onChange={(e) => patchScenario({ autoStartService: e.target.checked })}
                    className="accent-[#3574f0] cursor-pointer"
                  />
                  <span>未启动时自动拉起服务并等待就绪</span>
                </label>

                <label className="flex items-center gap-1.5 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={currentScenario.stopAfterRun === true}
                    onChange={(e) => patchScenario({ stopAfterRun: e.target.checked })}
                    className="accent-[#3574f0] cursor-pointer"
                  />
                  <span>测试完成后自动停止服务</span>
                </label>

                <span className="text-[11px] text-[#7c8393] ml-auto">
                  当前服务状态:{' '}
                  <strong
                    className={
                      runtime?.status === 'running'
                        ? 'text-[#4ade80]'
                        : runtime?.status === 'error'
                          ? 'text-[#ff8b96]'
                          : 'text-[#9aa0ae]'
                    }
                  >
                    {runtime?.status === 'running'
                      ? '运行中'
                      : runtime?.status === 'starting'
                        ? '启动中'
                        : runtime?.status === 'error'
                          ? '异常退出'
                          : '已停止'}
                  </strong>
                </span>
              </div>
            </div>

            {/* Steps Editor Card */}
            <div className="bg-[#21242c] border border-white/[0.08] rounded-xl p-3.5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-xs font-semibold text-white">
                    测试步骤编排 ({currentScenario.steps.length})
                  </h3>
                  <p className="text-[11px] text-[#8d94a3]">
                    命令步骤自动继承服务绑定的 JDK/Node/Maven/Gradle 与当前环境变量，并注入{' '}
                    <span className="font-mono text-[#70b8ff]">SERVICEDECK_SERVICE_URL</span> /{' '}
                    <span className="font-mono text-[#70b8ff]">SERVICEDECK_SERVICE_PORT</span>
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() =>
                      patchScenario({
                        steps: [...currentScenario.steps, makeStep('browser')],
                      })
                    }
                    className="px-2.5 h-7 rounded-lg bg-[#282c35] hover:bg-[#38bdf8]/22 border border-white/[0.08] text-xs text-[#7dd3fc] hover:text-white flex items-center gap-1 cursor-pointer"
                  >
                    <Globe className="w-3.5 h-3.5" />
                    + 页面自动化
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      patchScenario({
                        steps: [...currentScenario.steps, makeStep('command')],
                      })
                    }
                    className="px-2.5 h-7 rounded-lg bg-[#282c35] hover:bg-[#3574f0]/25 border border-white/[0.08] text-xs text-[#70b8ff] hover:text-white flex items-center gap-1 cursor-pointer"
                  >
                    <Terminal className="w-3.5 h-3.5" />
                    + 项目测试命令
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      patchScenario({
                        steps: [...currentScenario.steps, makeStep('log_assert')],
                      })
                    }
                    className="px-2.5 h-7 rounded-lg bg-[#282c35] hover:bg-[#4ade80]/20 border border-white/[0.08] text-xs text-[#4ade80] hover:text-white flex items-center gap-1 cursor-pointer"
                  >
                    <FileSearch className="w-3.5 h-3.5" />
                    + 异步日志断言
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      patchScenario({
                        steps: [...currentScenario.steps, makeStep('ai_cli')],
                      })
                    }
                    className="px-2.5 h-7 rounded-lg bg-[#282c35] hover:bg-[#a78bfa]/22 border border-white/[0.08] text-xs text-[#c4b5fd] hover:text-white flex items-center gap-1 cursor-pointer"
                  >
                    <Bot className="w-3.5 h-3.5" />
                    + AI CLI 步骤
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      patchScenario({
                        steps: [...currentScenario.steps, makeStep('delay')],
                      })
                    }
                    className="px-2.5 h-7 rounded-lg bg-[#282c35] hover:bg-white/[0.1] border border-white/[0.08] text-xs text-[#c8cdd8] hover:text-white flex items-center gap-1 cursor-pointer"
                  >
                    <Clock className="w-3.5 h-3.5" />
                    + 等待
                  </button>
                </div>
              </div>

              {currentScenario.steps.length === 0 ? (
                <div className="py-6 text-center rounded-lg border border-dashed border-white/[0.1] text-xs text-[#7c8393]">
                  暂无步骤，点击右上角添加「项目测试命令」或「异步日志断言」
                </div>
              ) : (
                <div className="space-y-2.5">
                  {currentScenario.steps.map((st, idx) => (
                    <div
                      key={st.id}
                      className={`p-3 rounded-lg border space-y-2 ${
                        st.enabled === false
                          ? 'bg-[#17191e]/60 border-white/[0.05] opacity-55'
                          : 'bg-[#16181d] border-white/[0.08]'
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={st.enabled !== false}
                          onChange={(e) => patchStep(st.id, { enabled: e.target.checked })}
                          title="启用/禁用此步骤"
                          className="accent-[#3574f0] cursor-pointer"
                        />
                        <span className="text-[11px] font-mono text-[#7c8393] w-5">#{idx + 1}</span>
                        <span
                          className={`px-1.5 py-0.5 rounded text-[10px] font-semibold shrink-0 ${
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
                            ? '命令测试'
                            : st.kind === 'browser'
                              ? '页面自动化'
                              : st.kind === 'log_assert'
                                ? '日志断言'
                                : st.kind === 'ai_cli'
                                  ? 'AI CLI'
                                  : '等待延时'}
                        </span>
                        <input
                          value={st.name}
                          onChange={(e) => patchStep(st.id, { name: e.target.value })}
                          placeholder="步骤名称"
                          className="flex-1 h-7 px-2 rounded bg-[#1f222a] border border-white/[0.07] focus:border-[#3574f0] text-xs text-white outline-none"
                        />
                        <div className="flex items-center gap-0.5 shrink-0">
                          <button
                            type="button"
                            disabled={idx === 0}
                            onClick={() => moveStep(idx, -1)}
                            title="上移"
                            className="p-1 rounded hover:bg-white/[0.08] disabled:opacity-25 text-[#9aa0ae] hover:text-white cursor-pointer"
                          >
                            <ArrowUp className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={idx === currentScenario.steps.length - 1}
                            onClick={() => moveStep(idx, 1)}
                            title="下移"
                            className="p-1 rounded hover:bg-white/[0.08] disabled:opacity-25 text-[#9aa0ae] hover:text-white cursor-pointer"
                          >
                            <ArrowDown className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => deleteStep(st.id)}
                            title="删除步骤"
                            className="p-1 rounded hover:bg-[#5e2a34] text-[#9aa0ae] hover:text-[#ff8b96] cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>

                      {st.kind === 'command' && (
                        <div className="space-y-2 pl-7">
                          <input
                            value={st.command || ''}
                            onChange={(e) => patchStep(st.id, { command: e.target.value })}
                            placeholder="例如: .\mvnw.cmd test -Dtest=OrderFlowTest 或 npm run test:e2e 或 npx playwright test"
                            className="w-full h-7 px-2.5 rounded bg-[#111317] border border-white/[0.09] focus:border-[#3574f0] text-xs font-mono text-[#7ec787] outline-none"
                          />
                          {suggestions.length > 0 && (
                            <div className="flex flex-wrap items-center gap-1">
                              <span className="text-[10.5px] text-[#7c8393]">快捷填入:</span>
                              {suggestions.slice(0, 5).map((sg) => (
                                <button
                                  key={sg.command}
                                  type="button"
                                  onClick={() =>
                                    patchStep(st.id, {
                                      command: sg.command,
                                      name:
                                        !st.name || st.name === '运行项目测试命令'
                                          ? sg.label
                                          : st.name,
                                    })
                                  }
                                  title={sg.description}
                                  className="px-1.5 py-0.5 rounded bg-white/[0.05] hover:bg-[#3574f0]/25 border border-white/[0.07] text-[10.5px] text-[#c8cdd8] hover:text-white cursor-pointer"
                                >
                                  {sg.label}
                                </button>
                              ))}
                            </div>
                          )}
                          <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
                            <div>
                              <label className="block text-[10.5px] text-[#8d94a3] mb-0.5">
                                期望输出包含关键字（可选）
                              </label>
                              <input
                                value={st.expectOutputContains || ''}
                                onChange={(e) =>
                                  patchStep(st.id, {
                                    expectOutputContains: e.target.value || undefined,
                                  })
                                }
                                placeholder="例如: BUILD SUCCESS 或 passed"
                                className="w-full h-7 px-2 rounded bg-[#111317] border border-white/[0.08] text-xs font-mono text-white outline-none"
                              />
                            </div>
                            <div>
                              <label className="block text-[10.5px] text-[#8d94a3] mb-0.5">
                                执行目录（留空默认服务目录）
                              </label>
                              <input
                                value={st.cwd || ''}
                                onChange={(e) =>
                                  patchStep(st.id, { cwd: e.target.value || undefined })
                                }
                                placeholder={service.cwd}
                                className="w-full h-7 px-2 rounded bg-[#111317] border border-white/[0.08] text-xs font-mono text-white outline-none"
                              />
                            </div>
                            <div>
                              <label className="block text-[10.5px] text-[#8d94a3] mb-0.5">
                                超时时间（秒）
                              </label>
                              <input
                                type="number"
                                min={1}
                                value={Math.round((st.timeoutMs ?? 120_000) / 1000)}
                                onChange={(e) =>
                                  patchStep(st.id, {
                                    timeoutMs: Math.max(1, Number(e.target.value) || 120) * 1000,
                                  })
                                }
                                className="w-full h-7 px-2 rounded bg-[#111317] border border-white/[0.08] text-xs text-white outline-none"
                              />
                            </div>
                          </div>
                        </div>
                      )}

                      {st.kind === 'log_assert' && (
                        <div className="grid grid-cols-1 md:grid-cols-4 gap-2 pl-7 items-end">
                          <div className="md:col-span-2">
                            <label className="block text-[10.5px] text-[#8d94a3] mb-0.5">
                              等待服务日志出现以下关键字 / 正则
                            </label>
                            <input
                              value={st.pattern || ''}
                              onChange={(e) => patchStep(st.id, { pattern: e.target.value })}
                              placeholder="例如: OrderPaidEvent handled 或 consumer.*success"
                              className="w-full h-7 px-2.5 rounded bg-[#111317] border border-white/[0.09] focus:border-[#4ade80] text-xs font-mono text-[#4ade80] outline-none"
                            />
                          </div>
                          <div>
                            <label className="block text-[10.5px] text-[#8d94a3] mb-0.5">
                              最长等待（秒）
                            </label>
                            <input
                              type="number"
                              min={1}
                              value={Math.round((st.timeoutMs ?? 30_000) / 1000)}
                              onChange={(e) =>
                                patchStep(st.id, {
                                  timeoutMs: Math.max(1, Number(e.target.value) || 30) * 1000,
                                })
                              }
                              className="w-full h-7 px-2 rounded bg-[#111317] border border-white/[0.08] text-xs text-white outline-none"
                            />
                          </div>
                          <div className="flex items-center gap-3 h-7 text-[11px] text-[#c8cdd8]">
                            <label className="flex items-center gap-1 cursor-pointer">
                              <input
                                type="checkbox"
                                checked={st.useRegex === true}
                                onChange={(e) => patchStep(st.id, { useRegex: e.target.checked })}
                                className="accent-[#3574f0]"
                              />
                              正则
                            </label>
                            <label
                              className="flex items-center gap-1 cursor-pointer"
                              title="取消勾选则会搜索控制台历史全部日志"
                            >
                              <input
                                type="checkbox"
                                checked={st.sinceStepStart !== false}
                                onChange={(e) =>
                                  patchStep(st.id, { sinceStepStart: e.target.checked })
                                }
                                className="accent-[#3574f0]"
                              />
                              仅本次运行
                            </label>
                          </div>
                        </div>
                      )}

                      {st.kind === 'browser' && (
                        <BrowserStepEditor
                          step={st}
                          onPatchStep={(patch) => patchStep(st.id, patch)}
                          onOpenAiExplore={() =>
                            setAiExploreState({ open: true, targetStepId: st.id })
                          }
                        />
                      )}

                      {st.kind === 'ai_cli' && (
                        <div className="space-y-2 pl-7">
                          <div>
                            <label className="block text-[10.5px] text-[#8d94a3] mb-0.5">
                              AI CLI 执行指令（自动在项目目录下运行，并注入 SERVICEDECK_SERVICE_URL / 当前环境变量）
                            </label>
                            <textarea
                              rows={2}
                              value={st.aiPrompt || ''}
                              onChange={(e) => patchStep(st.id, { aiPrompt: e.target.value })}
                              placeholder="例如：为当前 test 环境创建测试用户与 2 条待支付订单测试数据，并在完成后输出 SEED_READY"
                              className="w-full p-2 rounded bg-[#111317] border border-white/[0.09] focus:border-[#a78bfa] text-xs text-white placeholder-[#666c7a] outline-none resize-y"
                            />
                          </div>
                          <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
                            <div>
                              <label className="block text-[10.5px] text-[#8d94a3] mb-0.5">
                                使用 CLI
                              </label>
                              <select
                                value={st.aiProvider || ''}
                                onChange={(e) =>
                                  patchStep(st.id, {
                                    aiProvider: (e.target.value || undefined) as
                                      | AiCliProviderId
                                      | undefined,
                                  })
                                }
                                className="w-full h-7 px-2 rounded bg-[#111317] border border-white/[0.08] text-xs text-white outline-none"
                              >
                                <option value="">跟随设置默认 ({effectiveAiProvider})</option>
                                <option value="claude">Claude Code (claude)</option>
                                <option value="codex">OpenAI Codex (codex)</option>
                                <option value="gemini">Gemini CLI (gemini)</option>
                                <option value="opencode">OpenCode (opencode)</option>
                                <option value="qoder">Qoder CLI (qodercli / qoder)</option>
                                <option value="custom">自定义 CLI (custom)</option>
                              </select>
                            </div>
                            <div>
                              <label className="block text-[10.5px] text-[#8d94a3] mb-0.5">
                                期望输出包含关键字（可选）
                              </label>
                              <input
                                value={st.expectOutputContains || ''}
                                onChange={(e) =>
                                  patchStep(st.id, {
                                    expectOutputContains: e.target.value || undefined,
                                  })
                                }
                                placeholder="例如: SEED_READY"
                                className="w-full h-7 px-2 rounded bg-[#111317] border border-white/[0.08] text-xs font-mono text-white outline-none"
                              />
                            </div>
                            <div>
                              <label className="block text-[10.5px] text-[#8d94a3] mb-0.5">
                                超时时间（秒）
                              </label>
                              <input
                                type="number"
                                min={10}
                                value={Math.round((st.timeoutMs ?? 180_000) / 1000)}
                                onChange={(e) =>
                                  patchStep(st.id, {
                                    timeoutMs: Math.max(10, Number(e.target.value) || 180) * 1000,
                                  })
                                }
                                className="w-full h-7 px-2 rounded bg-[#111317] border border-white/[0.08] text-xs text-white outline-none"
                              />
                            </div>
                          </div>
                        </div>
                      )}

                      {st.kind === 'delay' && (
                        <div className="pl-7 flex items-center gap-2 text-xs text-[#c8cdd8]">
                          <span className="text-[11px] text-[#8d94a3]">等待时长（毫秒）:</span>
                          <input
                            type="number"
                            min={100}
                            step={500}
                            value={st.delayMs ?? 2000}
                            onChange={(e) =>
                              patchStep(st.id, { delayMs: Math.max(0, Number(e.target.value) || 0) })
                            }
                            className="w-28 h-7 px-2 rounded bg-[#111317] border border-white/[0.08] text-xs text-white outline-none"
                          />
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Live / Latest Run Report Card */}
            {displayedRun && (
              <div className="bg-[#21242c] border border-white/[0.08] rounded-xl p-3.5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span
                      className={`px-2 py-0.5 rounded-full text-[11px] font-semibold border inline-flex items-center gap-1 ${
                        displayedRun.status === 'passed'
                          ? 'bg-[#4ade80]/15 border-[#4ade80]/35 text-[#4ade80]'
                          : displayedRun.status === 'failed'
                            ? 'bg-[#f75464]/15 border-[#f75464]/40 text-[#ff8b96]'
                            : displayedRun.status === 'running'
                              ? 'bg-[#3574f0]/20 border-[#3574f0]/40 text-[#70b8ff]'
                              : 'bg-[#f0c674]/15 border-[#f0c674]/35 text-[#f0c674]'
                      }`}
                    >
                      {displayedRun.status === 'running' && (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      )}
                      {displayedRun.status === 'passed'
                        ? '场景通过'
                        : displayedRun.status === 'failed'
                          ? '场景失败'
                          : displayedRun.status === 'running'
                            ? '执行中...'
                            : '已终止'}
                    </span>
                    <span className="text-xs text-[#dfe1e5] font-medium">
                      {fmtClock(displayedRun.startedAt)}
                    </span>
                    {displayedRun.presetName && (
                      <span className="px-1.5 py-0.5 rounded bg-white/[0.06] text-[10.5px] text-[#9aa0ae]">
                        环境: {displayedRun.presetName}
                      </span>
                    )}
                    {displayedRun.autoStarted && (
                      <span className="px-1.5 py-0.5 rounded bg-[#3574f0]/15 text-[10.5px] text-[#70b8ff]">
                        已自动拉起服务
                      </span>
                    )}
                    {displayedRun.durationMs !== undefined && (
                      <span className="text-[11px] font-mono text-[#8d94a3]">
                        耗时 {fmtDuration(displayedRun.durationMs)}
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={onJumpToConsole}
                      className="px-2.5 h-6 rounded-md bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-[11px] text-[#e6e8ee] flex items-center gap-1 cursor-pointer"
                    >
                      <Terminal className="w-3 h-3 text-[#56a8f5]" />
                      查看服务端日志
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        await navigator.clipboard.writeText(buildAiReport(service, displayedRun));
                        setCopiedReport(true);
                        setTimeout(() => setCopiedReport(false), 1600);
                      }}
                      className="px-2.5 h-6 rounded-md bg-[#3574f0] hover:bg-[#4682f5] text-white text-[11px] font-medium flex items-center gap-1 cursor-pointer"
                    >
                      {copiedReport ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                      {copiedReport ? '已复制' : '复制报告给 AI'}
                    </button>
                  </div>
                </div>

                {displayedRun.error && (
                  <div className="px-3 py-2 rounded-lg bg-[#f75464]/12 border border-[#f75464]/35 text-xs text-[#ffd6da] flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 text-[#ff8b96] shrink-0 mt-0.5" />
                    <span className="break-all">{displayedRun.error}</span>
                  </div>
                )}

                {/* Step Results */}
                <div className="space-y-2">
                  {displayedRun.steps.map((st, idx) => (
                    <div
                      key={`${st.stepId}-${idx}`}
                      className="rounded-lg bg-[#141518] border border-white/[0.07] p-2.5 space-y-1.5"
                    >
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <div className="flex items-center gap-2 min-w-0">
                          {st.status === 'running' ? (
                            <Loader2 className="w-3.5 h-3.5 text-[#56a8f5] animate-spin shrink-0" />
                          ) : st.status === 'passed' ? (
                            <CheckCircle2 className="w-3.5 h-3.5 text-[#4ade80] shrink-0" />
                          ) : st.status === 'failed' ? (
                            <XCircle className="w-3.5 h-3.5 text-[#f75464] shrink-0" />
                          ) : (
                            <span className="w-2.5 h-2.5 rounded-full bg-[#555b68] shrink-0 ml-0.5" />
                          )}
                          <span className="font-medium text-white truncate">
                            #{idx + 1} {st.name}
                          </span>
                          {st.exitCode !== undefined && st.exitCode !== null && (
                            <span className="text-[10.5px] font-mono text-[#8d94a3]">
                              exit={st.exitCode}
                            </span>
                          )}
                        </div>
                        <span className="text-[11px] font-mono text-[#7c8393] shrink-0">
                          {st.durationMs !== undefined ? fmtDuration(st.durationMs) : st.status}
                        </span>
                      </div>

                      {st.error && (
                        <div className="text-[11.5px] text-[#ff8b96] pl-5 break-all">{st.error}</div>
                      )}

                      {st.matchedLogLine && (
                        <div className="ml-5 px-2 py-1 rounded bg-[#4ade80]/10 border border-[#4ade80]/25 font-mono text-[11px] text-[#7ec787] break-all">
                          ✓ 命中日志: {st.matchedLogLine}
                        </div>
                      )}

                      {st.screenshots && st.screenshots.length > 0 && (
                        <div className="ml-5 grid grid-cols-2 sm:grid-cols-3 gap-2 pt-1">
                          {st.screenshots.map((shot, si) => (
                            <button
                              key={`${shot.url}-${si}`}
                              type="button"
                              onClick={() => setLightboxShot(shot)}
                              className="group rounded-lg overflow-hidden bg-[#0e1013] border border-white/[0.1] hover:border-[#38bdf8] text-left cursor-pointer transition-colors"
                            >
                              <div className="aspect-video bg-black/50 overflow-hidden">
                                <img
                                  src={shot.url}
                                  alt={shot.label}
                                  className="w-full h-full object-cover group-hover:scale-[1.02] transition-transform"
                                />
                              </div>
                              <div className="px-2 py-1 text-[10.5px] text-[#d5d8e0] truncate">
                                📸 {shot.label}
                              </div>
                            </button>
                          ))}
                        </div>
                      )}

                      {st.browserConsoleErrors && st.browserConsoleErrors.length > 0 && (
                        <div className="ml-5 p-2 rounded bg-[#f75464]/10 border border-[#f75464]/30 space-y-1">
                          <div className="text-[11px] font-medium text-[#ff8b96]">
                            浏览器 Console / JS 报错 ({st.browserConsoleErrors.length})
                          </div>
                          <pre className="text-[10.5px] font-mono-log text-[#ffd6da] max-h-32 overflow-auto whitespace-pre-wrap break-all">
                            {st.browserConsoleErrors.join('\n')}
                          </pre>
                        </div>
                      )}

                      {st.browserNetworkErrors && st.browserNetworkErrors.length > 0 && (
                        <div className="ml-5 p-2 rounded bg-[#f0c674]/10 border border-[#f0c674]/30 space-y-1">
                          <div className="text-[11px] font-medium text-[#f0c674]">
                            浏览器失败网络请求 ({st.browserNetworkErrors.length})
                          </div>
                          <pre className="text-[10.5px] font-mono-log text-[#fde68a] max-h-32 overflow-auto whitespace-pre-wrap break-all">
                            {st.browserNetworkErrors.join('\n')}
                          </pre>
                        </div>
                      )}

                      {st.output && (
                        <pre className="ml-5 p-2 rounded bg-[#0e1013] border border-white/[0.06] text-[11px] font-mono-log text-[#d5d8e0] max-h-56 overflow-auto whitespace-pre-wrap break-all">
                          {st.output}
                        </pre>
                      )}
                    </div>
                  ))}
                </div>

                {/* Correlated Service ERROR Logs during scenario run */}
                {displayedRun.serviceErrorLines && displayedRun.serviceErrorLines.length > 0 && (
                  <div className="rounded-lg bg-[#f75464]/8 border border-[#f75464]/30 p-2.5 space-y-1.5">
                    <div className="flex items-center justify-between text-xs text-[#ff8b96] font-medium">
                      <span className="flex items-center gap-1.5">
                        <AlertTriangle className="w-3.5 h-3.5" />
                        本次场景运行期间服务端产生 {displayedRun.serviceErrorLines.length} 条 ERROR 日志
                      </span>
                      <button
                        type="button"
                        onClick={onJumpToConsole}
                        className="text-[11px] text-[#70b8ff] hover:underline cursor-pointer"
                      >
                        跳转控制台排查 →
                      </button>
                    </div>
                    <pre className="p-2 rounded bg-[#141518] text-[11px] font-mono-log text-[#ffbec4] max-h-40 overflow-auto whitespace-pre-wrap break-all">
                      {displayedRun.serviceErrorLines.join('\n')}
                    </pre>
                  </div>
                )}

                {/* History selector strip */}
                {runsForSelected.length > 1 && (
                  <div className="pt-2 border-t border-white/[0.06] flex items-center gap-1.5 flex-wrap">
                    <span className="text-[11px] text-[#7c8393]">最近记录:</span>
                    {runsForSelected.slice(0, 8).map((r) => (
                      <button
                        key={r.runId}
                        type="button"
                        onClick={() => setSelectedRunId(r.runId)}
                        className={`px-2 py-0.5 rounded text-[10.5px] font-mono border cursor-pointer ${
                          displayedRun.runId === r.runId
                            ? 'bg-[#3574f0]/25 border-[#3574f0]/50 text-white'
                            : 'bg-[#141518] border-white/[0.07] text-[#9aa0ae] hover:text-white'
                        }`}
                      >
                        {r.status === 'passed' ? '✓' : r.status === 'failed' ? '✗' : '•'}{' '}
                        {fmtClock(r.startedAt)}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
      {aiModalMode && (
        <ScenarioAiModal
          mode={aiModalMode}
          service={service}
          defaultProvider={effectiveAiProvider}
          hasActiveScenario={Boolean(currentScenario)}
          onAdoptScenarios={async (generated) => {
            const next = [...scenarios, ...generated];
            setScenarios(next);
            if (generated[0]) {
              setSelectedId(generated[0].id);
              setSelectedRunId('');
            }
            await handleSave(next);
          }}
          onAddAiStepToCurrentScenario={(name, prompt, providerOverride) => {
            if (!currentScenario) return;
            const newStep: ScenarioStep = {
              id: `step-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              name,
              kind: 'ai_cli',
              enabled: true,
              aiPrompt: prompt,
              aiProvider: providerOverride,
              timeoutMs: 180_000,
            };
            patchScenario({ steps: [...currentScenario.steps, newStep] });
            onShowToast('已添加到当前场景步骤，记得点击保存场景');
          }}
          onOpenAiCliSettings={() => onOpenAiCliSettings?.()}
          onClose={() => setAiModalMode(null)}
        />
      )}
      {aiExploreState.open && (
        <AiBrowserExploreModal
          service={service}
          defaultProvider={effectiveAiProvider}
          hasActiveScenario={Boolean(currentScenario)}
          targetStepId={aiExploreState.targetStepId}
          onFreezeToTargetStep={(stepId, actions) => {
            patchStep(stepId, { browserActions: actions });
            onShowToast(`已将 ${actions.length} 个确定性动作固化到当前步骤，记得保存场景`);
          }}
          onFreezeAsNewStep={(name, actions) => {
            if (!currentScenario) return;
            const newStep: ScenarioStep = {
              id: `step-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              name,
              kind: 'browser',
              enabled: true,
              browserActions: actions,
              browserHeaded: false,
              browserFailOnConsoleError: false,
              browserFailOnNetworkError: false,
            };
            patchScenario({ steps: [...currentScenario.steps, newStep] });
            onShowToast(`已固化 ${actions.length} 个确定性页面动作到当前场景`);
          }}
          onFreezeAsNewScenario={async (name, summary, actions) => {
            const now = Date.now();
            const newSc: ServiceScenario = {
              id: `sc-explore-${now}-${Math.random().toString(36).slice(2, 6)}`,
              name,
              description: summary,
              autoStartService: true,
              stopAfterRun: false,
              readyTimeoutMs: 45_000,
              steps: [
                {
                  id: `step-${now}-${Math.random().toString(36).slice(2, 6)}`,
                  name: 'AI 固化页面回放步骤',
                  kind: 'browser',
                  enabled: true,
                  browserActions: actions,
                  browserHeaded: false,
                  browserFailOnConsoleError: false,
                  browserFailOnNetworkError: false,
                },
              ],
              createdAt: now,
              updatedAt: now,
            };
            const next = [...scenarios, newSc];
            setScenarios(next);
            setSelectedId(newSc.id);
            setSelectedRunId('');
            await handleSave(next);
          }}
          onOpenAiCliSettings={() => onOpenAiCliSettings?.()}
          onClose={() => setAiExploreState({ open: false, targetStepId: null })}
        />
      )}

      {lightboxShot && (
        <div
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-6"
          onClick={() => setLightboxShot(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="max-w-5xl max-h-[90vh] bg-[#1b1e25] border border-white/[0.15] rounded-xl overflow-hidden flex flex-col shadow-2xl"
          >
            <div className="flex items-center justify-between px-4 py-2.5 border-b border-white/[0.08] text-xs">
              <div className="min-w-0">
                <span className="font-semibold text-white">📸 {lightboxShot.label}</span>
                {lightboxShot.pageUrl && (
                  <span className="ml-2 font-mono text-[11px] text-[#8d94a3]">
                    {lightboxShot.pageUrl}
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={() => setLightboxShot(null)}
                className="p-1 rounded hover:bg-white/[0.1] text-[#9aa0ae] hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="overflow-auto p-3 bg-black/40">
              <img
                src={lightboxShot.url}
                alt={lightboxShot.label}
                className="max-w-full max-h-[78vh] rounded border border-white/[0.08] mx-auto"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
