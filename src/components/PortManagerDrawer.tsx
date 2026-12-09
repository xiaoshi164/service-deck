import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, Network, RefreshCw, Search, Skull, X } from 'lucide-react';
import type { PortInfo, ServiceConfig, ServiceRuntime } from '../../shared/types';
import { api } from '../lib/api';
import { useI18n } from '../lib/i18n';

interface PortManagerDrawerProps {
  services: ServiceConfig[];
  runtimes?: Record<string, ServiceRuntime>;
  initialFilterPort?: number;
  embedded?: boolean;
  onClose: () => void;
  onPortsChanged?: (ports: PortInfo[], effectivePorts?: Record<string, number>) => void;
}

export const PortManagerDrawer: React.FC<PortManagerDrawerProps> = ({
  services,
  runtimes,
  initialFilterPort,
  embedded = false,
  onClose,
  onPortsChanged,
}) => {
  const { tr } = useI18n();
  const [ports, setPorts] = useState<PortInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState(initialFilterPort ? String(initialFilterPort) : '');
  const [onlyMatched, setOnlyMatched] = useState(!initialFilterPort);
  const [killingPid, setKillingPid] = useState<number | null>(null);
  const [error, setError] = useState('');

  const serviceMap = useMemo(
    () => new Map(services.map((s) => [s.id, s])),
    [services]
  );

  const fetchPorts = async () => {
    setLoading(true);
    setError('');
    try {
      const res = await api.listPorts();
      setPorts(res.ports);
      onPortsChanged?.(res.ports, res.effectivePorts);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void fetchPorts();
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return ports.filter((p) => {
      if (onlyMatched && p.matchedServiceIds.length === 0) return false;
      if (!q) return true;
      return (
        String(p.port).includes(q) ||
        String(p.pid).includes(q) ||
        p.processName.toLowerCase().includes(q)
      );
    });
  }, [ports, query, onlyMatched]);

  const handleKill = async (p: PortInfo) => {
    setKillingPid(p.pid);
    setError('');
    try {
      await api.killPortPid(p.pid);
      setTimeout(() => void fetchPorts(), 450);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setKillingPid(null);
    }
  };

  const inner = (
    <div
      className={
        embedded
          ? 'w-full h-full bg-[#181a1f] flex flex-col overflow-hidden'
          : 'w-full max-w-2xl h-full bg-[#242529] border-l border-[#393b40] shadow-2xl flex flex-col'
      }
    >
      <div className="flex items-center justify-between px-4 py-3 border-b border-[#393b40] bg-[#2b2d30]">
        <div className="flex items-center gap-2">
          <Network className="w-4 h-4 text-[#2aacb8]" />
          <h2 className="text-sm font-semibold text-white">
            {tr('端口占用检测与一键释放', 'Listening Ports & Conflict Release')}
          </h2>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void fetchPorts()}
            disabled={loading}
            className="px-2.5 h-7 rounded bg-[#313338] hover:bg-[#393b40] border border-[#43454a] text-xs text-[#dfe1e5] flex items-center gap-1 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            {tr('刷新', 'Refresh')}
          </button>
          {!embedded && (
            <button
              type="button"
              onClick={onClose}
              className="p-1 rounded hover:bg-[#393b40] text-[#9da0a8] hover:text-white cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

        <div className="p-3 border-b border-[#34363b] flex items-center gap-2">
          <div className="flex-1 flex items-center gap-1.5 px-2.5 h-8 rounded bg-[#1e1f22] border border-[#393b40] focus-within:border-[#3574f0]">
            <Search className="w-3.5 h-3.5 text-[#6f737a]" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={tr(
                '搜索端口号、进程名或 PID (如 8080 / java / node)...',
                'Filter by port, process name, or PID (e.g. 8080 / java / node)...'
              )}
              className="bg-transparent text-xs text-white placeholder-[#6f737a] outline-none flex-1"
            />
          </div>
          <label className="flex items-center gap-1.5 text-xs text-[#c8cbd2] cursor-pointer select-none">
            <input
              type="checkbox"
              checked={onlyMatched}
              onChange={(e) => setOnlyMatched(e.target.checked)}
              className="accent-[#3574f0]"
            />
            {tr('仅看服务相关端口', 'Service ports only')}
          </label>
        </div>

        {error && (
          <div className="mx-3 mt-2 p-2 rounded bg-[#f75464]/15 border border-[#f75464]/50 text-xs text-[#ff8b96]">
            {error}
          </div>
        )}

        <div className="flex-1 overflow-y-auto min-h-0">
          <table className="w-full text-left border-collapse text-xs">
            <thead className="sticky top-0 bg-[#2b2d30] border-b border-[#393b40] text-[#8a8e98]">
              <tr>
                <th className="py-2 px-3 font-medium">端口</th>
                <th className="py-2 px-3 font-medium">PID</th>
                <th className="py-2 px-3 font-medium">进程名称</th>
                <th className="py-2 px-3 font-medium">关联服务</th>
                <th className="py-2 px-3 font-medium text-right">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.06]">
              {filtered.map((p) => {
                const matchedServices = p.matchedServiceIds
                  .map((id) => {
                    const svc = serviceMap.get(id);
                    if (!svc) return null;
                    const rt = runtimes?.[id];
                    const isOwnedRunning =
                      rt?.status === 'running' || rt?.status === 'starting';
                    return { id, name: svc.name, isOwnedRunning };
                  })
                  .filter(Boolean) as { id: string; name: string; isOwnedRunning: boolean }[];
                const hasConflict = matchedServices.some((m) => !m.isOwnedRunning);
                const hasRunning = matchedServices.some((m) => m.isOwnedRunning);
                return (
                  <tr
                    key={`${p.port}-${p.pid}`}
                    className={`hover:bg-white/[0.04] ${
                      hasConflict
                        ? 'bg-[#e5c07b]/[0.06]'
                        : hasRunning
                          ? 'bg-[#4ade80]/[0.04]'
                          : ''
                    }`}
                  >
                    <td className="py-2 px-3 font-mono font-semibold text-[#56a8f5]">
                      :{p.port}
                    </td>
                    <td className="py-2 px-3 font-mono text-[#9da0a8]">{p.pid}</td>
                    <td className="py-2 px-3 font-mono text-[#dfe1e5]">{p.processName}</td>
                    <td className="py-2 px-3">
                      {matchedServices.length > 0 ? (
                        <div className="flex flex-wrap gap-1">
                          {matchedServices.map((m) =>
                            m.isOwnedRunning ? (
                              <span
                                key={m.id}
                                title={tr('ServiceDeck 正在运行此服务', 'Running via ServiceDeck')}
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#4ade80]/15 border border-[#4ade80]/35 text-[#4ade80] text-[10px]"
                              >
                                <CheckCircle2 className="w-3 h-3" />
                                {tr('运行中', 'Running')} · {m.name}
                              </span>
                            ) : (
                              <span
                                key={m.id}
                                title={tr('此服务尚未启动，但端口已被占用', 'Port occupied while service is stopped')}
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#e5c07b]/20 text-[#e5c07b] text-[10px]"
                              >
                                <AlertTriangle className="w-3 h-3" />
                                {tr('冲突', 'Conflict')} · {m.name}
                              </span>
                            )
                          )}
                        </div>
                      ) : (
                        <span className="text-[#5e626b]">—</span>
                      )}
                    </td>
                    <td className="py-2 px-3 text-right">
                      <button
                        type="button"
                        disabled={killingPid === p.pid}
                        onClick={() => void handleKill(p)}
                        className="px-2 py-1 rounded bg-[#4a2328] hover:bg-[#692f37] disabled:opacity-40 text-[#ff8b96] text-[11px] inline-flex items-center gap-1 cursor-pointer"
                      >
                        <Skull className="w-3 h-3" />
                        {killingPid === p.pid ? '释放中...' : '一键释放'}
                      </button>
                    </td>
                  </tr>
                );
              })}
              {!loading && filtered.length === 0 && (
                <tr>
                  <td colSpan={5} className="py-10 text-center text-[#6f737a]">
                    <div>{tr('没有匹配的监听端口', 'No matching listening ports')}</div>
                    {onlyMatched && ports.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setOnlyMatched(false)}
                        className="mt-2.5 px-3 py-1 rounded-md bg-[#3574f0]/15 hover:bg-[#3574f0]/25 border border-[#3574f0]/35 text-[#70b8ff] text-xs cursor-pointer transition-colors"
                      >
                        {tr(
                          `显示全部 ${ports.length} 个本机监听端口`,
                          `Show all ${ports.length} listening ports`
                        )}
                      </button>
                    )}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
  );

  if (embedded) return inner;
  return (
    <div className="sd-modal-backdrop fixed inset-0 z-50 flex justify-end">
      <div className="sd-drawer-sheet h-full flex">{inner}</div>
    </div>
  );
};
