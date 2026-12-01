import React, { useState } from 'react';
import { Coffee, FolderOpen, FolderSearch, Hexagon, Loader2, X } from 'lucide-react';
import type { ScannedServiceCandidate, ServiceConfig } from '../../shared/types';
import { api } from '../lib/api';

interface WorkspaceScannerModalProps {
  recentPaths: string[];
  onClose: () => void;
  onImported: () => Promise<void>;
}

const COLORS = ['#57965C', '#E5C07B', '#F75464', '#3574F0', '#C77DBB'];

export const WorkspaceScannerModal: React.FC<WorkspaceScannerModalProps> = ({
  recentPaths,
  onClose,
  onImported,
}) => {
  const [dirPath, setDirPath] = useState(recentPaths[0] || '');
  const [scanning, setScanning] = useState(false);
  const [importing, setImporting] = useState(false);
  const [candidates, setCandidates] = useState<ScannedServiceCandidate[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [scriptOverrides, setScriptOverrides] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [scannedOnce, setScannedOnce] = useState(false);

  const handleScan = async (targetPath?: string) => {
    const p = (targetPath ?? dirPath).trim();
    if (!p) {
      setError('请先选择或输入项目目录');
      return;
    }
    setScanning(true);
    setError('');
    try {
      const res = await api.scanDirectory(p);
      setCandidates(res.candidates);
      setScannedOnce(true);
      setSelectedIds(
        new Set(res.candidates.filter((c) => !c.alreadyExists).map((c) => c.tempId))
      );
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setScanning(false);
    }
  };

  const handlePickFolder = async () => {
    const res = await api.pickFolder();
    if (res.path) {
      setDirPath(res.path);
      void handleScan(res.path);
    }
  };

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleImport = async () => {
    const chosen = candidates.filter((c) => selectedIds.has(c.tempId));
    if (chosen.length === 0) return;
    setImporting(true);
    try {
      const services: Partial<ServiceConfig>[] = chosen.map((c, idx) => {
        const now = Date.now() + idx;
        let cmd = c.command;
        const customScript = scriptOverrides[c.tempId];
        if (c.type === 'node' && customScript) {
          const pm = cmd.startsWith('pnpm') ? 'pnpm' : cmd.startsWith('yarn') ? 'yarn' : 'npm';
          cmd = pm === 'npm' ? `npm run ${customScript}` : `${pm} ${customScript}`;
        }

        // Auto-build environment presets from discovered Spring profiles or .env.* files
        const presets = [];
        if (c.type === 'spring') {
          const profileNames =
            c.springProfiles.length > 0 ? c.springProfiles : ['dev', 'test', 'prod'];
          for (let i = 0; i < profileNames.length; i++) {
            const prof = profileNames[i];
            presets.push({
              id: `preset-${now}-${i}`,
              name: prof,
              color: COLORS[i % COLORS.length],
              springProfile: prof,
              port: c.port,
            });
          }
        } else if (c.type === 'node') {
          if (c.envFiles.length > 0) {
            c.envFiles.forEach((ef, i) => {
              const cleanName = ef === '.env' ? 'default' : ef.replace(/^\.env\./, '');
              presets.push({
                id: `preset-${now}-${i}`,
                name: cleanName,
                color: COLORS[i % COLORS.length],
                envFiles: ef === '.env' ? ['.env'] : ['.env', ef].filter((x) => c.envFiles.includes(x)),
                port: c.port,
              });
            });
          } else {
            ['dev', 'test', 'prod'].forEach((n, i) => {
              presets.push({
                id: `preset-${now}-${i}`,
                name: n,
                color: COLORS[i % COLORS.length],
                port: c.port,
              });
            });
          }
        }

        return {
          name: c.name,
          type: c.type,
          cwd: c.cwd,
          command: cmd,
          port: c.port,
          springBuildTool: c.springBuildTool,
          springConfigFiles: c.springConfigFiles,
          discoveredEnvFiles: c.envFiles,
          requiredRuntime: c.requiredRuntime,
          presets,
          activePresetId: presets[0]?.id,
          envGroupIds: [],
          vars: [],
        };
      });

      await api.batchImportServices(services);
      await onImported();
      onClose();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
      <div className="w-full max-w-2xl bg-[#2b2d30] border border-[#43454a] rounded-lg shadow-2xl overflow-hidden flex flex-col max-h-[85vh]">
        <div className="flex items-center justify-between px-4 py-3 border-b border-[#393b40]">
          <div className="flex items-center gap-2">
            <FolderSearch className="w-4 h-4 text-[#56a8f5]" />
            <h2 className="text-sm font-semibold text-white">自动扫描工作区发现服务启动项</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded hover:bg-[#393b40] text-[#9da0a8] hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 space-y-3 flex-1 overflow-y-auto min-h-0">
          <div className="text-xs text-[#9da0a8]">
            自动识别目录内的 <span className="text-[#6aab73]">Spring Boot (pom.xml / build.gradle + application-*.yml)</span> 与{' '}
            <span className="text-[#e5c07b]">Node.js / 前端 (package.json + .env.*)</span>，一键导入并自动生成可切换的环境预设。
          </div>

          <div className="flex gap-2">
            <input
              value={dirPath}
              onChange={(e) => setDirPath(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleScan();
              }}
              placeholder="输入项目根目录路径，如 D:\Projects"
              className="flex-1 h-8 px-2.5 rounded bg-[#1e1f22] border border-[#393b40] focus:border-[#3574f0] text-xs font-mono text-white outline-none"
            />
            <button
              type="button"
              onClick={handlePickFolder}
              className="px-3 h-8 rounded bg-[#313338] hover:bg-[#393b40] border border-[#43454a] text-xs text-[#dfe1e5] flex items-center gap-1 cursor-pointer"
            >
              <FolderOpen className="w-3.5 h-3.5 text-[#e5c07b]" />
              选择目录
            </button>
            <button
              type="button"
              onClick={() => void handleScan()}
              disabled={scanning}
              className="px-3.5 h-8 rounded bg-[#3574f0] hover:bg-[#4682f5] disabled:opacity-50 text-xs font-medium text-white flex items-center gap-1.5 cursor-pointer"
            >
              {scanning && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              开始扫描
            </button>
          </div>

          {recentPaths.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] text-[#6f737a]">最近扫描:</span>
              {recentPaths.map((rp) => (
                <button
                  key={rp}
                  type="button"
                  onClick={() => {
                    setDirPath(rp);
                    void handleScan(rp);
                  }}
                  className="px-2 py-0.5 rounded bg-[#1e1f22] hover:bg-[#34363c] border border-[#393b40] text-[11px] font-mono text-[#9da0a8] hover:text-white cursor-pointer"
                >
                  {rp}
                </button>
              ))}
            </div>
          )}

          {error && (
            <div className="p-2.5 rounded bg-[#f75464]/15 border border-[#f75464]/50 text-xs text-[#ff8b96]">
              {error}
            </div>
          )}

          {/* Results */}
          {scannedOnce && candidates.length === 0 && !scanning && (
            <div className="py-10 text-center text-xs text-[#8a8e98]">
              该目录下未检测到 pom.xml / build.gradle / package.json 项目
            </div>
          )}

          {candidates.length > 0 && (
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs text-[#9da0a8]">
                <span>共发现 {candidates.length} 个可启动服务</span>
                <button
                  type="button"
                  onClick={() =>
                    setSelectedIds(
                      selectedIds.size === candidates.length
                        ? new Set()
                        : new Set(candidates.map((c) => c.tempId))
                    )
                  }
                  className="text-[#56a8f5] hover:underline cursor-pointer"
                >
                  {selectedIds.size === candidates.length ? '取消全选' : '全选'}
                </button>
              </div>

              <div className="space-y-1.5">
                {candidates.map((c) => {
                  const checked = selectedIds.has(c.tempId);
                  return (
                    <div
                      key={c.tempId}
                      onClick={() => toggleSelect(c.tempId)}
                      className={`p-2.5 rounded-md border cursor-pointer transition-colors ${
                        checked
                          ? 'bg-[#2e436e]/40 border-[#3574f0]'
                          : 'bg-[#1e1f22] border-[#393b40] hover:border-[#4e5157]'
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => {}}
                          className="accent-[#3574f0]"
                        />
                        {c.type === 'spring' ? (
                          <Coffee className="w-4 h-4 text-[#6aab73] shrink-0" />
                        ) : (
                          <Hexagon className="w-4 h-4 text-[#e5c07b] shrink-0" />
                        )}
                        <span className="font-medium text-xs text-white">{c.name}</span>
                        {c.port && (
                          <span className="px-1.5 py-0 rounded bg-[#2b2d30] text-[10px] text-[#9da0a8] font-mono">
                            :{c.port}
                          </span>
                        )}
                        {c.alreadyExists && (
                          <span className="px-1.5 py-0 rounded bg-[#e5c07b]/20 text-[#e5c07b] text-[10px]">
                            已存在
                          </span>
                        )}
                        <span className="flex-1" />
                        {c.type === 'node' && c.scripts && c.scripts.length > 1 && (
                          <select
                            value={scriptOverrides[c.tempId] || ''}
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) =>
                              setScriptOverrides((prev) => ({
                                ...prev,
                                [c.tempId]: e.target.value,
                              }))
                            }
                            className="h-6 px-1.5 rounded bg-[#2b2d30] border border-[#43454a] text-[11px] text-[#dfe1e5] outline-none"
                          >
                            <option value="">默认 ({c.command})</option>
                            {c.scripts.map((sc) => (
                              <option key={sc} value={sc}>
                                script: {sc}
                              </option>
                            ))}
                          </select>
                        )}
                      </div>
                      <div className="mt-1 pl-6 text-[11px] text-[#8a8e98] font-mono truncate">
                        {c.cwd} · <span className="text-[#7ec787]">{c.command}</span>
                      </div>
                      {(c.springProfiles.length > 0 || c.envFiles.length > 0 || c.requiredRuntime) && (
                        <div className="mt-1.5 pl-6 flex flex-wrap gap-1">
                          {c.requiredRuntime && (
                            <span className="px-1.5 py-0 rounded bg-[#c77dbb]/20 text-[#e1a6d8] text-[10px] font-mono">
                              需要 {c.requiredRuntime.kind.toUpperCase()} {c.requiredRuntime.rawVersion} ({c.requiredRuntime.sourceFile})
                            </span>
                          )}
                          {c.springProfiles.map((p) => (
                            <span
                              key={p}
                              className="px-1.5 py-0 rounded bg-[#57965c]/20 text-[#7ec787] text-[10px]"
                            >
                              profile: {p}
                            </span>
                          ))}
                          {c.envFiles.map((f) => (
                            <span
                              key={f}
                              className="px-1.5 py-0 rounded bg-[#3574f0]/20 text-[#70b8ff] text-[10px] font-mono"
                            >
                              {f}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        <div className="flex items-center justify-between px-4 py-3 border-t border-[#393b40] bg-[#26282c]">
          <span className="text-xs text-[#9da0a8]">已勾选 {selectedIds.size} 个启动项</span>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 h-8 rounded bg-[#313338] hover:bg-[#393b40] text-xs text-[#dfe1e5] cursor-pointer"
            >
              关闭
            </button>
            <button
              type="button"
              disabled={selectedIds.size === 0 || importing}
              onClick={handleImport}
              className="px-4 h-8 rounded bg-[#3574f0] hover:bg-[#4682f5] disabled:opacity-40 text-xs font-medium text-white cursor-pointer"
            >
              {importing ? '导入中...' : `一键导入 (${selectedIds.size})`}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
