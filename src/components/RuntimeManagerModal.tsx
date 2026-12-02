import React, { useEffect, useState } from 'react';
import {
  Check,
  Coffee,
  Download,
  FolderOpen,
  HardDrive,
  Hexagon,
  Link2Off,
  Loader2,
  Package,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import type {
  RuntimeCatalogItem,
  RuntimeDownloadTask,
  RuntimeInstall,
  RuntimeKind,
  ServiceConfig,
} from '../../shared/types';
import { api } from '../lib/api';

interface RuntimeManagerModalProps {
  installed: RuntimeInstall[];
  catalog: RuntimeCatalogItem[];
  storageDir: string;
  downloadTasks: Record<string, RuntimeDownloadTask>;
  services: ServiceConfig[];
  initialTab?: 'installed' | 'download';
  initialFilterKind?: RuntimeKind | 'all';
  initialServiceId?: string | null;
  embedded?: boolean;
  onClose: () => void;
  onRefresh: () => Promise<void>;
  onBindToService?: (serviceId: string, runtime: RuntimeInstall) => Promise<void>;
  onUnbindFromService?: (serviceId: string, kind: RuntimeKind) => Promise<void>;
}

const SOURCE_LABELS: Record<RuntimeInstall['source'], string> = {
  system: '系统 PATH',
  detected: '本机自动识别',
  manual: '手动指定目录',
  managed: '已下载托管',
};

function KindIcon({ kind }: { kind: RuntimeKind }) {
  if (kind === 'java') return <Coffee className="w-4 h-4 text-[#6aab73] shrink-0" />;
  if (kind === 'node') return <Hexagon className="w-4 h-4 text-[#f0c674] shrink-0" />;
  if (kind === 'gradle') return <Package className="w-4 h-4 text-[#38bdf8] shrink-0" />;
  return <Package className="w-4 h-4 text-[#56a8f5] shrink-0" />;
}

export const RuntimeManagerModal: React.FC<RuntimeManagerModalProps> = ({
  installed,
  catalog,
  storageDir,
  downloadTasks,
  services,
  initialTab = 'installed',
  initialFilterKind = 'all',
  initialServiceId = null,
  embedded = false,
  onClose,
  onRefresh,
  onBindToService,
  onUnbindFromService,
}) => {
  const [tab, setTab] = useState<'installed' | 'download'>(initialTab);
  const [kindFilter, setKindFilter] = useState<RuntimeKind | 'all'>(initialFilterKind);
  const [selectedServiceId, setSelectedServiceId] = useState<string>(
    initialServiceId || services[0]?.id || ''
  );
  const [dirInput, setDirInput] = useState(storageDir);
  const [savingDir, setSavingDir] = useState(false);
  const [rescanning, setRescanning] = useState(false);
  const [manualDir, setManualDir] = useState('');
  const [addingManual, setAddingManual] = useState(false);
  const [customGradleVer, setCustomGradleVer] = useState('');
  const [message, setMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    setDirInput(storageDir);
  }, [storageDir]);

  // Always resolve the LIVE ServiceConfig from latest `services` so bound state updates immediately
  const bindService = services.find((s) => s.id === selectedServiceId) || null;

  const handlePickStorageDir = async () => {
    const res = await api.pickFolder();
    if (res.path) {
      setDirInput(res.path);
      setSavingDir(true);
      setMessage(null);
      try {
        await api.setRuntimeStorageDir(res.path);
        await onRefresh();
        setMessage({ type: 'ok', text: `已将下载存放目录更新为：${res.path}` });
      } catch (err: unknown) {
        setMessage({ type: 'err', text: err instanceof Error ? err.message : String(err) });
      } finally {
        setSavingDir(false);
      }
    }
  };

  const handleSaveStorageDir = async () => {
    if (!dirInput.trim()) return;
    setSavingDir(true);
    setMessage(null);
    try {
      await api.setRuntimeStorageDir(dirInput.trim());
      await onRefresh();
      setMessage({ type: 'ok', text: `已保存环境下载目录：${dirInput.trim()}` });
    } catch (err: unknown) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSavingDir(false);
    }
  };

  const handlePickManualRuntimeDir = async () => {
    const res = await api.pickFolder();
    if (!res.path) return;
    setManualDir(res.path);
    await submitManualDir(res.path);
  };

  const submitManualDir = async (dirPath: string) => {
    if (!dirPath.trim()) return;
    setAddingManual(true);
    setMessage(null);
    try {
      const res = await api.addRuntimeDir({
        path: dirPath.trim(),
        kind: kindFilter === 'all' ? undefined : kindFilter,
        bindServiceId: bindService?.id,
      });
      await onRefresh();
      setManualDir('');
      setMessage({
        type: 'ok',
        text: `已识别并添加 ${res.added.name}${bindService ? `，并已绑定到「${bindService.name}」` : ''}`,
      });
    } catch (err: unknown) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setAddingManual(false);
    }
  };

  const handleRescan = async () => {
    setRescanning(true);
    try {
      await api.rescanRuntimes();
      await onRefresh();
      setMessage({ type: 'ok', text: '已重新扫描本机环境变量、~/.jdks、nvm 与托管目录' });
    } finally {
      setRescanning(false);
    }
  };

  const handleStartDownload = async (item: RuntimeCatalogItem) => {
    setMessage(null);
    try {
      await api.downloadRuntime({
        catalogId: item.id,
        targetDir: dirInput.trim() || storageDir,
        bindServiceId: bindService?.id,
      });
    } catch (err: unknown) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleDownloadCustomGradle = async () => {
    const ver = customGradleVer.trim().replace(/^v/i, '');
    if (!/^\d+\.\d+(?:\.\d+)?$/.test(ver)) {
      setMessage({ type: 'err', text: '请输入合法的 Gradle 版本号，例如 8.7、7.5.1 或 9.4.1' });
      return;
    }
    setMessage(null);
    try {
      await api.downloadRuntime({
        catalogId: `gradle-${ver}`,
        targetDir: dirInput.trim() || storageDir,
        bindServiceId: bindService?.id,
      });
      setCustomGradleVer('');
    } catch (err: unknown) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : String(err) });
    }
  };

  const allowedKindsForBindService: Set<RuntimeKind> | null =
    bindService?.type === 'spring'
      ? new Set<RuntimeKind>(['java', 'maven', 'gradle'])
      : bindService?.type === 'node'
        ? new Set<RuntimeKind>(['node'])
        : null;

  useEffect(() => {
    if (allowedKindsForBindService && kindFilter !== 'all' && !allowedKindsForBindService.has(kindFilter)) {
      setKindFilter('all');
    }
  }, [bindService?.id, bindService?.type]);

  const filteredInstalled = installed.filter((r) => {
    if (allowedKindsForBindService && !allowedKindsForBindService.has(r.kind)) return false;
    return kindFilter === 'all' || r.kind === kindFilter;
  });
  const filteredCatalog = catalog.filter((c) => {
    if (allowedKindsForBindService && !allowedKindsForBindService.has(c.kind)) return false;
    return kindFilter === 'all' || c.kind === kindFilter;
  });

  const taskByCatalogId = new Map<string, RuntimeDownloadTask>();
  for (const t of Object.values(downloadTasks)) {
    taskByCatalogId.set(t.catalogId, t);
  }

  const inner = (
    <div
      className={
        embedded
          ? 'h-full w-full flex flex-col overflow-hidden bg-[#181a1f]'
          : 'w-full max-w-3xl max-h-[88vh] popover-surface rounded-xl overflow-hidden flex flex-col'
      }
    >
      {/* Header */}
      {!embedded && (
        <div className="flex items-center justify-between px-4 py-3 border-b border-white/[0.08] bg-[#21242c]">
          <div className="flex items-center gap-2 min-w-0">
            <HardDrive className="w-4 h-4 text-[#38bdf8] shrink-0" />
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-white">
                运行环境管理中心（JDK / Node.js / Maven / Gradle）
              </h2>
              <p className="text-[11px] text-[#8d94a3] truncate">
                {bindService
                  ? `当前目标项目：「${bindService.name}」${
                      bindService.requiredRuntime
                        ? ` · 检测到需要 ${bindService.requiredRuntime.kind.toUpperCase()} ${bindService.requiredRuntime.rawVersion}`
                        : ''
                    }`
                  : '选择下方目标项目即可一键为指定项目绑定任意版本'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-md hover:bg-white/[0.08] text-[#9aa0ae] hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

        {/* Target Project Selector Strip */}
        {services.length > 0 && (
          <div className="px-4 py-2 bg-[#1c2029] border-b border-white/[0.07] flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 flex-1 min-w-[220px]">
              <span className="text-[11px] font-medium text-[#70b8ff] shrink-0">
                为指定项目选用版本：
              </span>
              <select
                value={selectedServiceId}
                onChange={(e) => {
                  setSelectedServiceId(e.target.value);
                  setMessage(null);
                }}
                className="flex-1 max-w-sm h-7 px-2.5 rounded-lg bg-[#141518] border border-[#3574f0]/40 focus:border-[#3574f0] text-xs text-white outline-none"
              >
                <option value="">（仅管理全局环境，不绑定项目）</option>
                {services.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.type.toUpperCase()})
                  </option>
                ))}
              </select>
            </div>
            {bindService && (
              <div className="flex items-center gap-1.5 text-[10.5px] text-[#9aa0ae] flex-wrap">
                {bindService.javaRuntimeId && (
                  <span className="px-2 py-0.5 rounded bg-[#4ade80]/12 border border-[#4ade80]/30 text-[#4ade80]">
                    JDK:{' '}
                    {installed.find((r) => r.id === bindService.javaRuntimeId)?.name ||
                      bindService.javaRuntimeId}
                  </span>
                )}
                {bindService.nodeRuntimeId && (
                  <span className="px-2 py-0.5 rounded bg-[#f0c674]/12 border border-[#f0c674]/30 text-[#f0c674]">
                    Node:{' '}
                    {installed.find((r) => r.id === bindService.nodeRuntimeId)?.name ||
                      bindService.nodeRuntimeId}
                  </span>
                )}
                {bindService.mavenRuntimeId && (
                  <span className="px-2 py-0.5 rounded bg-[#3574f0]/15 border border-[#3574f0]/35 text-[#70b8ff]">
                    Maven:{' '}
                    {installed.find((r) => r.id === bindService.mavenRuntimeId)?.name ||
                      bindService.mavenRuntimeId}
                  </span>
                )}
                {bindService.gradleRuntimeId && (
                  <span className="px-2 py-0.5 rounded bg-[#38bdf8]/15 border border-[#38bdf8]/35 text-[#38bdf8]">
                    Gradle:{' '}
                    {installed.find((r) => r.id === bindService.gradleRuntimeId)?.name ||
                      bindService.gradleRuntimeId}
                  </span>
                )}
                {!bindService.javaRuntimeId &&
                  !bindService.nodeRuntimeId &&
                  !bindService.mavenRuntimeId &&
                  !bindService.gradleRuntimeId && (
                    <span className="text-[#7c8393]">当前：自动匹配项目需求</span>
                  )}
              </div>
            )}
          </div>
        )}

        {/* Download Storage Directory Setting Bar */}
        <div className="px-4 py-2.5 bg-[#191b20] border-b border-white/[0.07] space-y-1.5">
          <div className="flex items-center justify-between text-[11px] text-[#9aa0ae]">
            <span>环境下载存放目录（一键下载的绿色 JDK / Node / Maven / Gradle 将直接解压到此目录并使用）</span>
          </div>
          <div className="flex gap-1.5">
            <input
              value={dirInput}
              onChange={(e) => setDirInput(e.target.value)}
              placeholder="例如: D:\DevTools\runtimes"
              className="flex-1 h-7 px-2.5 rounded-lg bg-[#141518] border border-white/[0.09] focus:border-[#3574f0] text-xs font-mono text-[#e6e8ee] outline-none"
            />
            <button
              type="button"
              onClick={handlePickStorageDir}
              className="px-2.5 h-7 rounded-lg bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-xs text-[#e6e8ee] flex items-center gap-1 cursor-pointer"
            >
              <FolderOpen className="w-3.5 h-3.5 text-[#f0c674]" />
              选择文件夹
            </button>
            <button
              type="button"
              onClick={handleSaveStorageDir}
              disabled={savingDir || dirInput === storageDir}
              className="px-2.5 h-7 rounded-lg bg-[#3574f0] disabled:opacity-35 hover:bg-[#4682f5] text-xs text-white cursor-pointer"
            >
              保存路径
            </button>
          </div>
        </div>

        {/* Tabs & Kind Filter */}
        <div className="px-4 py-2 border-b border-white/[0.07] flex flex-wrap items-center justify-between gap-2 bg-[#1e2027]">
          <div className="flex items-center bg-[#141518] p-0.5 rounded-lg border border-white/[0.07]">
            <button
              type="button"
              onClick={() => setTab('installed')}
              className={`px-3 py-1 rounded-md text-xs cursor-pointer transition-colors ${
                tab === 'installed'
                  ? 'bg-[#3574f0]/30 text-white font-medium'
                  : 'text-[#8d94a3] hover:text-white'
              }`}
            >
              本地已有环境 ({installed.length})
            </button>
            <button
              type="button"
              onClick={() => setTab('download')}
              className={`px-3 py-1 rounded-md text-xs flex items-center gap-1.5 cursor-pointer transition-colors ${
                tab === 'download'
                  ? 'bg-[#3574f0]/30 text-white font-medium'
                  : 'text-[#8d94a3] hover:text-white'
              }`}
            >
              <Download className="w-3.5 h-3.5" />
              一键下载到指定目录
            </button>
          </div>

          <div className="flex items-center gap-1">
            {(
              [
                { id: 'all', label: '全部' },
                { id: 'java', label: 'JDK' },
                { id: 'node', label: 'Node.js' },
                { id: 'maven', label: 'Maven' },
                { id: 'gradle', label: 'Gradle' },
              ] as const
            )
              .filter(
                (k) =>
                  k.id === 'all' ||
                  !allowedKindsForBindService ||
                  allowedKindsForBindService.has(k.id)
              )
              .map((k) => (
              <button
                key={k.id}
                type="button"
                onClick={() => setKindFilter(k.id)}
                className={`px-2 py-0.5 rounded-md text-[11px] border cursor-pointer ${
                  kindFilter === k.id
                    ? 'bg-[#3574f0]/25 border-[#3574f0]/50 text-white'
                    : 'border-transparent text-[#8d94a3] hover:bg-white/[0.05] hover:text-white'
                }`}
              >
                {k.label}
              </button>
            ))}
          </div>
        </div>

        {/* Feedback Banner */}
        {message && (
          <div
            className={`mx-4 mt-3 px-3 py-2 rounded-lg text-xs border ${
              message.type === 'ok'
                ? 'bg-[#4ade80]/12 border-[#4ade80]/35 text-[#4ade80]'
                : 'bg-[#f75464]/15 border-[#f75464]/40 text-[#ff8b96]'
            }`}
          >
            {message.text}
          </div>
        )}

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4 space-y-3 min-h-0">
          {tab === 'installed' ? (
            <>
              {/* Add Existing Local Directory Strip */}
              <div className="p-3 rounded-xl bg-[#181a1f] border border-white/[0.08] space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-[#e6e8ee]">
                    手动添加本机已有的 JDK / Node / Maven / Gradle 目录
                  </span>
                  <button
                    type="button"
                    onClick={handleRescan}
                    disabled={rescanning}
                    className="text-[11px] text-[#56a8f5] hover:underline flex items-center gap-1 cursor-pointer"
                  >
                    <RefreshCw className={`w-3 h-3 ${rescanning ? 'animate-spin' : ''}`} />
                    重新扫描本机
                  </button>
                </div>
                <div className="flex gap-1.5">
                  <input
                    value={manualDir}
                    onChange={(e) => setManualDir(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void submitManualDir(manualDir);
                    }}
                    placeholder="输入或选择 JDK / Node / Maven / Gradle 根目录（如 C:\Java\jdk-17 或 C:\Gradle\gradle-8.12.1）"
                    className="flex-1 h-7 px-2.5 rounded-lg bg-[#141518] border border-white/[0.08] focus:border-[#3574f0] text-xs font-mono text-white outline-none"
                  />
                  <button
                    type="button"
                    onClick={handlePickManualRuntimeDir}
                    disabled={addingManual}
                    className="px-2.5 h-7 rounded-lg bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-xs text-[#e6e8ee] flex items-center gap-1 cursor-pointer"
                  >
                    <FolderOpen className="w-3.5 h-3.5 text-[#f0c674]" />
                    选择目录并识别
                  </button>
                  <button
                    type="button"
                    onClick={() => void submitManualDir(manualDir)}
                    disabled={!manualDir.trim() || addingManual}
                    className="px-2.5 h-7 rounded-lg bg-[#3574f0] disabled:opacity-35 text-xs text-white flex items-center gap-1 cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    添加
                  </button>
                </div>
              </div>

              {/* Installed List */}
              {filteredInstalled.length === 0 ? (
                <div className="py-10 text-center space-y-2">
                  <div className="text-xs text-[#8d94a3]">
                    本机暂未检测到该类型的运行环境
                  </div>
                  <button
                    type="button"
                    onClick={() => setTab('download')}
                    className="px-3 py-1.5 rounded-lg bg-[#3574f0] text-white text-xs cursor-pointer"
                  >
                    前往一键下载绿色版
                  </button>
                </div>
              ) : (
                <div className="space-y-1.5">
                  {filteredInstalled.map((rt) => {
                    const isBound =
                      !!bindService &&
                      ((rt.kind === 'java' && bindService.javaRuntimeId === rt.id) ||
                        (rt.kind === 'node' && bindService.nodeRuntimeId === rt.id) ||
                        (rt.kind === 'maven' && bindService.mavenRuntimeId === rt.id) ||
                        (rt.kind === 'gradle' && bindService.gradleRuntimeId === rt.id));

                    return (
                      <div
                        key={rt.id}
                        className={`p-3 rounded-xl border flex items-center gap-3 ${
                          isBound
                            ? 'bg-[#3574f0]/15 border-[#3574f0]/50'
                            : 'bg-[#1a1c22] border-white/[0.07]'
                        }`}
                      >
                        <KindIcon kind={rt.kind} />
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-xs font-semibold text-white">{rt.name}</span>
                            <span className="px-1.5 py-[1px] rounded bg-white/[0.06] text-[10px] text-[#9aa0ae]">
                              {SOURCE_LABELS[rt.source]}
                            </span>
                            {isBound && (
                              <span className="px-1.5 py-[1px] rounded bg-[#4ade80]/15 text-[#4ade80] text-[10px] font-medium inline-flex items-center gap-0.5">
                                <Check className="w-3 h-3" /> 当前项目已选用
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] font-mono text-[#7c8393] truncate mt-0.5">
                            {rt.homeDir}
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0">
                          {bindService && onBindToService && !isBound && (
                            <button
                              type="button"
                              onClick={async () => {
                                setMessage(null);
                                try {
                                  await onBindToService(bindService.id, rt);
                                  setMessage({
                                    type: 'ok',
                                    text: `已将 ${rt.name} 绑定到「${bindService.name}」`,
                                  });
                                } catch (err: unknown) {
                                  setMessage({
                                    type: 'err',
                                    text: err instanceof Error ? err.message : String(err),
                                  });
                                }
                              }}
                              className="px-2.5 h-7 rounded-lg bg-[#2f7d4b] hover:bg-[#379258] text-white text-xs cursor-pointer"
                            >
                              选用此版本
                            </button>
                          )}
                          {bindService && onUnbindFromService && isBound && (
                            <button
                              type="button"
                              onClick={async () => {
                                setMessage(null);
                                try {
                                  await onUnbindFromService(bindService.id, rt.kind);
                                  setMessage({
                                    type: 'ok',
                                    text: `已恢复「${bindService.name}」为自动匹配模式`,
                                  });
                                } catch (err: unknown) {
                                  setMessage({
                                    type: 'err',
                                    text: err instanceof Error ? err.message : String(err),
                                  });
                                }
                              }}
                              title="取消固定绑定，恢复自动匹配项目需求"
                              className="px-2 h-7 rounded-lg bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-[#c8cdd8] text-[11px] inline-flex items-center gap-1 cursor-pointer"
                            >
                              <Link2Off className="w-3 h-3" />
                              取消绑定
                            </button>
                          )}
                          {(rt.source === 'manual' || rt.source === 'managed') && (
                            <button
                              type="button"
                              onClick={async () => {
                                const isManaged = rt.source === 'managed';
                                const confirmed = window.confirm(
                                  isManaged
                                    ? `确定彻底删除已下载环境「${rt.name}」吗？\n将同时从磁盘删除：\n${rt.homeDir}`
                                    : `确定从列表中移除「${rt.name}」的记录吗？（不会删除你本机原有文件）`
                                );
                                if (!confirmed) return;
                                setMessage(null);
                                try {
                                  await api.deleteRuntime(rt.id, isManaged);
                                  await onRefresh();
                                  setMessage({
                                    type: 'ok',
                                    text: isManaged
                                      ? `已彻底删除 ${rt.name} 及其下载目录`
                                      : `已移除 ${rt.name} 的记录`,
                                  });
                                } catch (err: unknown) {
                                  setMessage({
                                    type: 'err',
                                    text: err instanceof Error ? err.message : String(err),
                                  });
                                }
                              }}
                              title={
                                rt.source === 'managed'
                                  ? '彻底删除已下载的环境文件'
                                  : '从列表中移除记录（不删除本机原文件）'
                              }
                              className="px-2 h-7 rounded-lg bg-[#472128]/70 hover:bg-[#5e2a34] text-[#ff8b96] text-[11px] inline-flex items-center gap-1 cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                              <span>{rt.source === 'managed' ? '删除文件' : '移除'}</span>
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          ) : (
            /* One-Click Download Catalog */
            <div className="space-y-3">
              {(!allowedKindsForBindService || allowedKindsForBindService.has('gradle')) &&
                (kindFilter === 'all' || kindFilter === 'gradle') && (
                <div className="p-3 rounded-xl bg-[#181a1f] border border-[#38bdf8]/25 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-[#e6e8ee] flex items-center gap-1.5">
                      <Package className="w-3.5 h-3.5 text-[#38bdf8]" />
                      下载任意 Gradle 版本（腾讯云镜像优先，支持所有官方历史版本）
                    </span>
                  </div>
                  <div className="flex gap-1.5">
                    <input
                      value={customGradleVer}
                      onChange={(e) => setCustomGradleVer(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void handleDownloadCustomGradle();
                      }}
                      placeholder="输入任意版本号，例如: 8.7 / 7.5.1 / 9.4.1"
                      className="flex-1 h-7 px-2.5 rounded-lg bg-[#141518] border border-white/[0.08] focus:border-[#38bdf8] text-xs font-mono text-white outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => void handleDownloadCustomGradle()}
                      disabled={!customGradleVer.trim()}
                      className="px-3 h-7 rounded-lg bg-[#3574f0] hover:bg-[#4682f5] disabled:opacity-35 text-xs text-white flex items-center gap-1.5 cursor-pointer"
                    >
                      <Download className="w-3.5 h-3.5" />
                      {bindService ? '下载并绑定' : '下载该版本'}
                    </button>
                  </div>
                  {Object.values(downloadTasks)
                    .filter(
                      (t) =>
                        t.kind === 'gradle' &&
                        !catalog.some((c) => c.id === t.catalogId)
                    )
                    .map((t) => {
                      const busy = t.status === 'downloading' || t.status === 'extracting';
                      return (
                        <div key={t.taskId} className="space-y-1 pt-1">
                          <div className="flex items-center justify-between text-[11px]">
                            <span
                              className={
                                t.status === 'error'
                                  ? 'text-[#ff8b96]'
                                  : t.status === 'completed'
                                    ? 'text-[#4ade80]'
                                    : 'text-[#70b8ff]'
                              }
                            >
                              {t.label}：{t.message}
                            </span>
                            {busy && <span className="font-mono text-[#9aa0ae]">{t.percent}%</span>}
                          </div>
                          {busy && (
                            <div className="h-1.5 rounded-full bg-white/[0.08] overflow-hidden">
                              <div
                                className="h-full bg-gradient-to-r from-[#3574f0] to-[#4ade80] transition-all duration-200"
                                style={{ width: `${Math.max(4, t.percent)}%` }}
                              />
                            </div>
                          )}
                        </div>
                      );
                    })}
                </div>
              )}

              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
              {filteredCatalog.map((item) => {
                const existing = installed.find((r) => {
                  if (r.kind !== item.kind) return false;
                  if (item.kind === 'gradle' || item.kind === 'maven') {
                    return r.version === item.version;
                  }
                  return r.major === item.major;
                });
                const task = taskByCatalogId.get(item.id);
                const isBusy =
                  task?.status === 'downloading' || task?.status === 'extracting';
                const isReqMatch =
                  bindService?.requiredRuntime?.kind === item.kind &&
                  bindService?.requiredRuntime?.major === item.major;

                return (
                  <div
                    key={item.id}
                    className={`p-3 rounded-xl border flex flex-col justify-between gap-2.5 ${
                      isReqMatch
                        ? 'bg-[#3574f0]/12 border-[#3574f0]/55'
                        : 'bg-[#1a1c22] border-white/[0.07]'
                    }`}
                  >
                    <div className="space-y-1">
                      <div className="flex items-center gap-2">
                        <KindIcon kind={item.kind} />
                        <span className="text-xs font-semibold text-white flex-1">
                          {item.label}
                        </span>
                        {isReqMatch && (
                          <span className="px-1.5 py-0.5 rounded bg-[#3574f0] text-white text-[10px] font-medium">
                            项目推荐
                          </span>
                        )}
                        {existing && !isBusy && (
                          <span className="px-1.5 py-0.5 rounded bg-[#4ade80]/15 text-[#4ade80] text-[10px] inline-flex items-center gap-0.5">
                            <Check className="w-3 h-3" /> 已有{' '}
                            {item.kind === 'gradle' || item.kind === 'maven'
                              ? `v${existing.version}`
                              : `v${existing.major}`}
                          </span>
                        )}
                      </div>
                      <p className="text-[11px] text-[#8d94a3] leading-relaxed">
                        {item.description}
                      </p>
                    </div>

                    {task && (
                      <div className="space-y-1">
                        <div className="flex items-center justify-between text-[10.5px]">
                          <span
                            className={
                              task.status === 'error'
                                ? 'text-[#ff8b96]'
                                : task.status === 'completed'
                                  ? 'text-[#4ade80]'
                                  : 'text-[#70b8ff]'
                            }
                          >
                            {task.message}
                          </span>
                          {isBusy && (
                            <span className="font-mono text-[#9aa0ae]">{task.percent}%</span>
                          )}
                        </div>
                        {isBusy && (
                          <div className="h-1.5 rounded-full bg-white/[0.08] overflow-hidden">
                            <div
                              className="h-full bg-gradient-to-r from-[#3574f0] to-[#4ade80] transition-all duration-200"
                              style={{ width: `${Math.max(4, task.percent)}%` }}
                            />
                          </div>
                        )}
                      </div>
                    )}

                    <div className="flex items-center justify-end gap-2">
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleStartDownload(item)}
                        className="px-3 h-7 rounded-lg bg-[#282c35] hover:bg-[#3574f0] disabled:opacity-45 border border-white/[0.09] text-xs text-white flex items-center gap-1.5 cursor-pointer transition-colors"
                      >
                        {isBusy ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Download className="w-3.5 h-3.5" />
                        )}
                        <span>
                          {isBusy
                            ? task?.status === 'extracting'
                              ? '解压中...'
                              : '下载中...'
                            : existing
                              ? '重新下载到指定目录'
                              : bindService
                                ? '下载并立即绑定'
                                : '一键下载'}
                        </span>
                      </button>
                    </div>
                  </div>
                );
              })}
              </div>
            </div>
          )}
        </div>
      </div>
  );

  if (embedded) return inner;
  return (
    <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-[2px] flex items-center justify-center p-4">
      {inner}
    </div>
  );
};
