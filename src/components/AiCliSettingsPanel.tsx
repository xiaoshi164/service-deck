import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  Download,
  Loader2,
  Play,
  RefreshCw,
  Save,
  Terminal,
  XCircle,
} from 'lucide-react';
import type { AiCliConfig, AiCliProviderId, DetectedAiCli } from '../../shared/types';
import { api } from '../lib/api';

interface AiCliSettingsPanelProps {
  onConfigChanged?: (cfg: AiCliConfig) => void;
}

const PROVIDER_HINTS: Record<AiCliProviderId, { defaultCmd: string; extraArgsPlaceholder: string }> = {
  claude: {
    defaultCmd: 'claude -p --permission-mode acceptEdits',
    extraArgsPlaceholder: '例如: --model claude-sonnet-4-6 或 --dangerously-skip-permissions',
  },
  codex: {
    defaultCmd: 'codex exec -',
    extraArgsPlaceholder: '例如: --full-auto 或 -m gpt-5.4',
  },
  gemini: {
    defaultCmd: 'gemini -p "<prompt>"',
    extraArgsPlaceholder: '例如: -y 或 -m gemini-2.5-pro',
  },
  opencode: {
    defaultCmd: 'opencode run "<prompt>"',
    extraArgsPlaceholder: '例如: --model anthropic/claude-sonnet-4-5',
  },
  qoder: {
    defaultCmd: 'qodercli -p (自动兼容 qoder -p)',
    extraArgsPlaceholder: '例如: --output-format text 或 --dangerously-skip-permissions',
  },
  custom: {
    defaultCmd: '自定义 CLI 命令',
    extraArgsPlaceholder: '附加全局参数（可选）',
  },
};

export const AiCliSettingsPanel: React.FC<AiCliSettingsPanelProps> = ({ onConfigChanged }) => {
  const [loading, setLoading] = useState(true);
  const [rescanning, setRescanning] = useState(false);
  const [detected, setDetected] = useState<DetectedAiCli[]>([]);
  const [draft, setDraft] = useState<AiCliConfig>({
    provider: 'claude',
    timeoutSec: 180,
  });
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedTip, setSavedTip] = useState(false);
  const [error, setError] = useState('');

  const [testing, setTesting] = useState(false);
  const [installingId, setInstallingId] = useState<AiCliProviderId | null>(null);
  const [installNotice, setInstallNotice] = useState<{
    ok: boolean;
    message: string;
    output?: string;
  } | null>(null);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    cliUsed: string;
    command: string;
    exitCode: number | null;
    output: string;
    durationMs: number;
    error?: string;
  } | null>(null);

  const loadStatus = async (isRescan = false) => {
    if (isRescan) setRescanning(true);
    else setLoading(true);
    setError('');
    try {
      const res = await api.getAiCliStatus();
      const det = res.detected || [];
      setDetected(det);
      const savedProv = res.config?.provider || 'claude';
      const savedCmd = res.config?.command || '';
      const isSavedAvailable =
        savedProv === 'custom' ||
        Boolean(savedCmd.trim()) ||
        Boolean(det.find((d) => d.id === savedProv)?.installed);
      const firstInstalled = det.find((d) => d.id !== 'custom' && d.installed);
      const effectiveProv: AiCliProviderId = isSavedAvailable
        ? savedProv
        : firstInstalled?.id || 'custom';
      setDraft({
        provider: effectiveProv,
        command: savedCmd,
        extraArgs: res.config?.extraArgs || '',
        customArgsTemplate: res.config?.customArgsTemplate || '',
        timeoutSec: res.config?.timeoutSec || 180,
      });
      setDirty(effectiveProv !== savedProv);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
      setRescanning(false);
    }
  };

  useEffect(() => {
    void loadStatus(false);
  }, []);

  const updateDraft = (patch: Partial<AiCliConfig>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
    setDirty(true);
    setSavedTip(false);
  };

  const handleSave = async () => {
    setSaving(true);
    setError('');
    try {
      const payload: AiCliConfig = {
        provider: draft.provider,
        command: draft.command?.trim() || undefined,
        extraArgs: draft.extraArgs?.trim() || undefined,
        customArgsTemplate: draft.customArgsTemplate?.trim() || undefined,
        timeoutSec: Math.max(10, Math.min(900, Math.round(Number(draft.timeoutSec) || 180))),
      };
      const res = await api.updateAiCliConfig(payload);
      setDraft({
        provider: res.config.provider,
        command: res.config.command || '',
        extraArgs: res.config.extraArgs || '',
        customArgsTemplate: res.config.customArgsTemplate || '',
        timeoutSec: res.config.timeoutSec || 180,
      });
      setDirty(false);
      setSavedTip(true);
      onConfigChanged?.(res.config);
      setTimeout(() => setSavedTip(false), 2200);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setTestResult(null);
    setError('');
    try {
      const res = await api.testAiCli({
        provider: draft.provider,
        command: draft.command?.trim() || undefined,
        extraArgs: draft.extraArgs?.trim() || undefined,
        customArgsTemplate: draft.customArgsTemplate?.trim() || undefined,
      });
      setTestResult(res);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setTesting(false);
    }
  };

  const handleInstall = async (item: DetectedAiCli) => {
    setInstallingId(item.id);
    setInstallNotice(null);
    setError('');
    try {
      const res = await api.installAiCli(item.id);
      if (res.detected) {
        setDetected(res.detected);
      }
      if (res.ok) {
        const nextCfg: AiCliConfig = {
          provider: item.id,
          command: undefined,
          extraArgs: draft.extraArgs?.trim() || undefined,
          customArgsTemplate: undefined,
          timeoutSec: draft.timeoutSec || 180,
        };
        try {
          const saved = await api.updateAiCliConfig(nextCfg);
          setDraft({
            provider: saved.config.provider,
            command: saved.config.command || '',
            extraArgs: saved.config.extraArgs || '',
            customArgsTemplate: saved.config.customArgsTemplate || '',
            timeoutSec: saved.config.timeoutSec || 180,
          });
          setDirty(false);
          onConfigChanged?.(saved.config);
        } catch {
          setDraft((prev) => ({ ...prev, provider: item.id }));
          setDirty(true);
        }
        setInstallNotice({
          ok: true,
          message: `已成功安装 ${item.name}（耗时 ${(res.durationMs / 1000).toFixed(1)}s），并已自动设为当前默认 CLI`,
          output: res.output,
        });
      } else {
        setInstallNotice({
          ok: false,
          message: res.error || `安装 ${item.name} 失败`,
          output: res.output,
        });
      }
    } catch (err: unknown) {
      setInstallNotice({
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setInstallingId(null);
    }
  };

  const hint = PROVIDER_HINTS[draft.provider] || PROVIDER_HINTS.claude;
  const installedItems = detected.filter((d) => d.installed || d.id === 'custom');
  const uninstalledItems = detected.filter((d) => !d.installed && d.id !== 'custom');

  if (loading) {
    return (
      <div className="h-full flex items-center justify-center gap-2 text-xs text-[#8d94a3]">
        <Loader2 className="w-4 h-4 animate-spin text-[#56a8f5]" />
        正在检测本机已安装的 AI CLI...
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto p-5 space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-white flex items-center gap-1.5">
            <Bot className="w-4 h-4 text-[#a78bfa]" />
            AI CLI 引擎配置
          </h3>
          <p className="text-xs text-[#8d94a3] mt-1 leading-relaxed">
            选择本机已安装的 AI 编程 CLI（Claude Code / Codex / Gemini CLI / OpenCode / Qoder CLI / 自定义 CLI），即可在「场景测试」中直接调用它分析项目生成测试场景、自动创建测试数据，或编排为场景步骤。
          </p>
        </div>
        <button
          type="button"
          disabled={rescanning}
          onClick={() => void loadStatus(true)}
          className="h-7 px-2.5 rounded-lg bg-[#21242c] hover:bg-[#2c303b] disabled:opacity-50 border border-white/[0.08] text-xs text-[#c8cdd8] hover:text-white flex items-center gap-1.5 cursor-pointer shrink-0"
        >
          <RefreshCw className={`w-3.5 h-3.5 text-[#38bdf8] ${rescanning ? 'animate-spin' : ''}`} />
          重新探测本机 CLI
        </button>
      </div>

      {error && (
        <div className="px-3 py-2 rounded-lg bg-[#f75464]/12 border border-[#f75464]/35 text-xs text-[#ffd6da] flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-[#ff8b96] shrink-0" />
          <span className="break-all">{error}</span>
        </div>
      )}

      {/* Installed CLI Cards Only (+ Custom Command) */}
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-[#8d94a3]">
            已安装的 AI CLI 与自定义命令（点击设为默认）
          </div>
          <span className="text-[11px] text-[#7c8393]">
            仅展示本机已检测到的 CLI
          </span>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
          {installedItems.map((item) => {
            const active = draft.provider === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => updateDraft({ provider: item.id })}
                className={`p-3 rounded-xl border text-left transition-all cursor-pointer space-y-1.5 ${
                  active
                    ? 'bg-[#3574f0]/16 border-[#3574f0] ring-1 ring-[#3574f0]/45'
                    : 'bg-[#21242c] border-white/[0.08] hover:border-white/[0.2]'
                }`}
              >
                <div className="flex items-center justify-between gap-1.5">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <Terminal className="w-3.5 h-3.5 text-[#a78bfa] shrink-0" />
                    <span className="text-xs font-semibold text-white truncate">{item.name}</span>
                  </div>
                  {item.id === 'custom' ? (
                    <span className="px-1.5 py-[1px] rounded-full bg-white/[0.08] text-[#c8cdd8] text-[9.5px] shrink-0">
                      自定义
                    </span>
                  ) : (
                    <span className="px-1.5 py-[1px] rounded-full bg-[#4ade80]/15 border border-[#4ade80]/30 text-[#4ade80] text-[9.5px] shrink-0">
                      已安装
                    </span>
                  )}
                </div>
                <div className="text-[11px] text-[#8d94a3] leading-snug">{item.description}</div>
                {item.version && (
                  <div className="text-[10px] font-mono text-[#70b8ff] truncate" title={item.version}>
                    {item.version}
                  </div>
                )}
                {item.resolvedPath && (
                  <div
                    className="text-[10px] font-mono text-[#666c7a] truncate"
                    title={item.resolvedPath}
                  >
                    {item.resolvedPath}
                  </div>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Uninstalled CLIs with One-Click Install */}
      {uninstalledItems.length > 0 && (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-[#8d94a3]">
              尚未安装 · 支持一键安装
            </div>
            <span className="text-[11px] text-[#7c8393]">
              安装后自动使用当前 npm 镜像源并移入上方列表
            </span>
          </div>
          <div className="space-y-2">
            {uninstalledItems.map((item) => {
              const isInstalling = installingId === item.id;
              return (
                <div
                  key={item.id}
                  className="px-3.5 py-2.5 rounded-xl bg-[#1a1d24] border border-dashed border-white/[0.12] flex flex-wrap items-center justify-between gap-3"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs font-semibold text-white">{item.name}</span>
                      {item.installCommand && (
                        <code className="px-1.5 py-0.5 rounded bg-[#111318] border border-white/[0.06] text-[10.5px] font-mono text-[#7dd3fc]">
                          {item.installCommand}
                        </code>
                      )}
                    </div>
                    <div className="text-[11px] text-[#8d94a3]">{item.description}</div>
                  </div>
                  <button
                    type="button"
                    disabled={installingId !== null || !item.installCommand}
                    onClick={() => void handleInstall(item)}
                    className="px-3 h-7 rounded-lg bg-[#2f7d4b] hover:bg-[#379258] disabled:opacity-50 text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer shrink-0"
                  >
                    {isInstalling ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Download className="w-3.5 h-3.5" />
                    )}
                    {isInstalling ? '安装中...' : '一键安装'}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {installNotice && (
        <div
          className={`p-3 rounded-xl border space-y-1.5 text-xs ${
            installNotice.ok
              ? 'bg-[#4ade80]/10 border-[#4ade80]/30 text-[#d8ffe5]'
              : 'bg-[#f75464]/10 border-[#f75464]/35 text-[#ffd6da]'
          }`}
        >
          <div className="flex items-center gap-1.5 font-medium">
            {installNotice.ok ? (
              <CheckCircle2 className="w-4 h-4 text-[#4ade80] shrink-0" />
            ) : (
              <XCircle className="w-4 h-4 text-[#ff8b96] shrink-0" />
            )}
            <span>{installNotice.message}</span>
          </div>
          {installNotice.output && (
            <pre className="p-2 rounded-lg bg-[#111317] border border-white/[0.06] text-[10.5px] font-mono-log text-[#cfd5e2] max-h-32 overflow-auto whitespace-pre-wrap break-all">
              {installNotice.output}
            </pre>
          )}
        </div>
      )}

      {/* Advanced CLI Invocation Options */}
      <div className="p-4 rounded-xl bg-[#21242c] border border-white/[0.08] space-y-3.5">
        <div className="flex items-center justify-between gap-2">
          <div>
            <div className="text-xs font-semibold text-white">调用参数与超时设置</div>
            <div className="text-[11px] text-[#8d94a3] mt-0.5">
              默认调用模式：<span className="font-mono text-[#c8cdd8]">{hint.defaultCmd}</span>
              {' · '}提示词通过 UTF-8 临时文件（<span className="font-mono text-[#70b8ff]">SERVICEDECK_PROMPT_FILE</span>）与标准输入安全传递，避免 Windows 命令行转义问题。
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div>
            <label className="block text-[11px] text-[#9aa0ae] mb-1">
              {draft.provider === 'custom'
                ? '自定义命令 / 可执行文件路径（必填）'
                : '可执行文件路径覆盖（留空使用 PATH 自动查找）'}
            </label>
            <input
              value={draft.command || ''}
              onChange={(e) => updateDraft({ command: e.target.value })}
              placeholder={
                draft.provider === 'custom'
                  ? '例如: my-ai-cli 或 C:\\tools\\agent.cmd'
                  : `留空默认使用 ${draft.provider}`
              }
              className="w-full h-8 px-2.5 rounded-lg bg-[#141518] border border-white/[0.09] focus:border-[#3574f0] text-xs font-mono text-white outline-none"
            />
          </div>

          <div>
            <label className="block text-[11px] text-[#9aa0ae] mb-1">
              附加参数（Extra Args，可选）
            </label>
            <input
              value={draft.extraArgs || ''}
              onChange={(e) => updateDraft({ extraArgs: e.target.value })}
              placeholder={hint.extraArgsPlaceholder}
              className="w-full h-8 px-2.5 rounded-lg bg-[#141518] border border-white/[0.09] focus:border-[#3574f0] text-xs font-mono text-white outline-none"
            />
          </div>
        </div>

        {draft.provider === 'custom' && (
          <div>
            <label className="block text-[11px] text-[#9aa0ae] mb-1">
              自定义参数模板（可选，支持 <span className="font-mono text-[#70b8ff]">{'{prompt_file}'}</span> 占位符；留空则通过 stdin 传入 prompt）
            </label>
            <input
              value={draft.customArgsTemplate || ''}
              onChange={(e) => updateDraft({ customArgsTemplate: e.target.value })}
              placeholder='例如: run --prompt-file "{prompt_file}"'
              className="w-full h-8 px-2.5 rounded-lg bg-[#141518] border border-white/[0.09] focus:border-[#3574f0] text-xs font-mono text-white outline-none"
            />
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <label className="flex items-center gap-2 text-xs text-[#c8cdd8]">
            <span className="text-[11px] text-[#9aa0ae]">默认执行超时（秒）:</span>
            <input
              type="number"
              min={10}
              max={900}
              value={draft.timeoutSec ?? 180}
              onChange={(e) =>
                updateDraft({
                  timeoutSec: Math.max(10, Math.min(900, Number(e.target.value) || 180)),
                })
              }
              className="w-24 h-7 px-2 rounded-md bg-[#141518] border border-white/[0.09] text-xs text-white outline-none"
            />
            <span className="text-[10.5px] text-[#7c8393]">（建议 120–300 秒）</span>
          </label>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={testing}
              onClick={() => void handleTest()}
              className="px-3 h-8 rounded-lg bg-[#282c35] hover:bg-[#323744] disabled:opacity-50 border border-white/[0.1] text-xs text-white flex items-center gap-1.5 cursor-pointer"
            >
              {testing ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[#56a8f5]" />
              ) : (
                <Play className="w-3.5 h-3.5 text-[#4ade80]" />
              )}
              {testing ? '测试调用中...' : '测试连通性'}
            </button>

            <button
              type="button"
              disabled={saving || (!dirty && !savedTip)}
              onClick={() => void handleSave()}
              className={`px-3.5 h-8 rounded-lg text-xs font-medium flex items-center gap-1.5 cursor-pointer transition-colors ${
                savedTip
                  ? 'bg-[#2f7d4b] text-white'
                  : dirty
                    ? 'bg-[#3574f0] hover:bg-[#4682f5] text-white'
                    : 'bg-[#282c35] text-[#7c8393] cursor-not-allowed'
              }`}
            >
              {saving ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : savedTip ? (
                <Check className="w-3.5 h-3.5" />
              ) : (
                <Save className="w-3.5 h-3.5" />
              )}
              {saving ? '保存中...' : savedTip ? '已保存' : '保存配置'}
            </button>
          </div>
        </div>
      </div>

      {/* Connectivity Test Output */}
      {testResult && (
        <div
          className={`p-3.5 rounded-xl border space-y-2 ${
            testResult.ok
              ? 'bg-[#4ade80]/8 border-[#4ade80]/30'
              : 'bg-[#f75464]/10 border-[#f75464]/35'
          }`}
        >
          <div className="flex items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-1.5 font-medium">
              {testResult.ok ? (
                <>
                  <CheckCircle2 className="w-4 h-4 text-[#4ade80]" />
                  <span className="text-[#4ade80]">CLI 调用成功</span>
                </>
              ) : (
                <>
                  <XCircle className="w-4 h-4 text-[#ff8b96]" />
                  <span className="text-[#ff8b96]">CLI 调用失败</span>
                </>
              )}
              <span className="text-[11px] font-mono text-[#9aa0ae]">
                ({testResult.cliUsed} · {(testResult.durationMs / 1000).toFixed(1)}s)
              </span>
            </div>
            {testResult.exitCode !== null && (
              <span className="text-[11px] font-mono text-[#8d94a3]">
                exit={testResult.exitCode}
              </span>
            )}
          </div>
          <div className="text-[11px] font-mono text-[#8d94a3] break-all">
            $ {testResult.command}
          </div>
          {testResult.error && (
            <div className="text-xs text-[#ffd6da] break-all">{testResult.error}</div>
          )}
          {testResult.output && (
            <pre className="p-2.5 rounded-lg bg-[#111317] border border-white/[0.06] text-[11px] font-mono-log text-[#dfe1e5] max-h-40 overflow-auto whitespace-pre-wrap break-all">
              {testResult.output}
            </pre>
          )}
        </div>
      )}
    </div>
  );
};
