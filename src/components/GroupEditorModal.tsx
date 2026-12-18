import React, { useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, Folder, GitBranch, Plus, Trash2, X } from 'lucide-react';
import type {
  EnvVarItem,
  ServiceConfig,
  ServiceGroup,
  ServiceGroupItem,
} from '../../shared/types';
import { EnvVarRow } from './EnvVarRow';

const GROUP_COLORS = ['#3574F0', '#57965C', '#C77DBB', '#E5C07B', '#2AACB8', '#F75464'];

interface GroupEditorModalProps {
  initial?: ServiceGroup | null;
  services: ServiceConfig[];
  onClose: () => void;
  onSave: (payload: Partial<ServiceGroup>, existingId?: string) => Promise<void>;
}

export const GroupEditorModal: React.FC<GroupEditorModalProps> = ({
  initial,
  services,
  onClose,
  onSave,
}) => {
  const [name, setName] = useState(initial?.name || '');
  const [description, setDescription] = useState(initial?.description || '');
  const [color, setColor] = useState(initial?.color || GROUP_COLORS[0]);
  const [launchMode, setLaunchMode] = useState<'sequential' | 'parallel'>(
    initial?.launchMode || 'parallel'
  );
  const [defaultPresetName, setDefaultPresetName] = useState(initial?.defaultPresetName || '');
  const [items, setItems] = useState<ServiceGroupItem[]>(initial?.items || []);
  const [vars, setVars] = useState<EnvVarItem[]>(initial?.vars || []);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const serviceMap = new Map(services.map((s) => [s.id, s]));

  const addService = (serviceId: string) => {
    if (!serviceId || items.some((it) => it.serviceId === serviceId)) return;
    setItems((prev) => [...prev, { serviceId, waitForReady: true, delayMs: 300 }]);
  };

  const moveItem = (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= items.length) return;
    const next = [...items];
    [next[idx], next[target]] = [next[target], next[idx]];
    setItems(next);
  };

  const addVarRow = () => {
    setVars((prev) => [...prev, { key: '', value: '', enabled: true }]);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setError('请输入分组名称');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const cleanedVars = vars
        .map((v) => ({ ...v, key: v.key.trim() }))
        .filter((v) => v.key.length > 0);
      await onSave(
        {
          name: name.trim(),
          description: description.trim() || undefined,
          color,
          launchMode,
          defaultPresetName: defaultPresetName.trim() || undefined,
          items,
          vars: cleanedVars,
        },
        initial?.id
      );
      onClose();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const unaddedServices = services.filter(
    (s) => !items.some((it) => it.serviceId === s.id)
  );

  return (
    <div
      className="sd-modal-backdrop fixed inset-0 z-50 flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="sd-modal-sheet w-full max-w-2xl max-h-[90vh] bg-[#2b2d30] border border-[#43454a] rounded-[22px] overflow-hidden flex flex-col"
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-[#393b40] shrink-0">
          <div className="flex items-center gap-2">
            <Folder className="w-4 h-4" style={{ color }} />
            <h2 className="text-sm font-semibold text-white">
              {initial ? `编辑自定义分组：${initial.name}` : '新建自定义分组'}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded hover:bg-[#393b40] text-[#9da0a8] hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-4 space-y-4 overflow-y-auto">
          <div className="grid grid-cols-2 gap-3">
            <div className="col-span-2 sm:col-span-1">
              <label className="block text-xs text-[#9da0a8] mb-1">分组名称 *</label>
              <input
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如: 商城核心后端 / 支付系统"
                className="w-full h-8 px-2.5 rounded bg-[#1e1f22] border border-[#393b40] focus:border-[#3574f0] text-xs text-white outline-none"
              />
            </div>

            <div className="col-span-2 sm:col-span-1">
              <label className="block text-xs text-[#9da0a8] mb-1">分组颜色</label>
              <div className="flex items-center gap-2 h-8">
                {GROUP_COLORS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    onClick={() => setColor(c)}
                    className={`w-5 h-5 rounded-full cursor-pointer transition-transform ${
                      color === c ? 'scale-115 ring-2 ring-white/80' : 'opacity-70 hover:opacity-100'
                    }`}
                    style={{ backgroundColor: c }}
                  />
                ))}
              </div>
            </div>

            <div>
              <label className="block text-xs text-[#9da0a8] mb-1">一键启动策略</label>
              <select
                value={launchMode}
                onChange={(e) => setLaunchMode(e.target.value as 'sequential' | 'parallel')}
                className="w-full h-8 px-2 rounded bg-[#1e1f22] border border-[#393b40] text-xs text-white outline-none"
              >
                <option value="sequential">按顺序/依赖启动（支持 TCP 端口就绪等待）</option>
                <option value="parallel">无依赖时并行同时启动</option>
              </select>
            </div>

            <div>
              <label className="block text-xs text-[#9da0a8] mb-1">默认统一环境名 (可选)</label>
              <input
                value={defaultPresetName}
                onChange={(e) => setDefaultPresetName(e.target.value)}
                placeholder="留空则按各服务当前环境，或填 dev / test"
                className="w-full h-8 px-2.5 rounded bg-[#1e1f22] border border-[#393b40] text-xs text-white outline-none"
              />
            </div>

            <div className="col-span-2">
              <label className="block text-xs text-[#9da0a8] mb-1">备注说明 (可选)</label>
              <input
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="例如: 订单与支付模块，共用测试库连接"
                className="w-full h-8 px-2.5 rounded bg-[#1e1f22] border border-[#393b40] text-xs text-white outline-none"
              />
            </div>
          </div>

          {/* Group Shared Environment Variables */}
          <div className="p-3 rounded-lg bg-[#212328] border border-[#393b40] space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className="text-xs font-medium text-[#e6e8ee]">
                  分组共享环境变量（该分组内所有服务启动时自动继承）
                </div>
                <div className="text-[11px] text-[#8d94a3]">
                  单个服务的专属变量或 .env 中如有同名 Key，会自动覆盖分组变量
                </div>
              </div>
              <button
                type="button"
                onClick={addVarRow}
                className="px-2.5 h-7 rounded bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-xs text-[#56a8f5] flex items-center gap-1 cursor-pointer shrink-0"
              >
                <Plus className="w-3 h-3" /> 添加变量
              </button>
            </div>

            {vars.length === 0 ? (
              <div className="text-[11px] text-[#7c8393] py-1">
                暂未设置分组变量（如 MYSQL_HOST、REDIS_HOST、NACOS_ADDR 等可按分组统一配置）
              </div>
            ) : (
              <div className="space-y-1.5 max-h-44 overflow-y-auto">
                {vars.map((item, idx) => (
                  <EnvVarRow
                    key={idx}
                    item={item}
                    keyPlaceholder="KEY (如 DB_PASSWORD)"
                    onChange={(nextItem) => {
                      const next = [...vars];
                      next[idx] = nextItem;
                      setVars(next);
                    }}
                    onDelete={() => setVars((prev) => prev.filter((_, i) => i !== idx))}
                  />
                ))}
              </div>
            )}
          </div>

          {/* Group Member Services */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <label className="text-xs text-[#9da0a8]">
                组内服务（可选，也可以先建空分组后续再添加）
              </label>
              <span className="text-[11px] text-[#7c8393]">已加入 {items.length} 个</span>
            </div>

            {unaddedServices.length > 0 && (
              <div className="flex flex-wrap gap-1.5 p-2 rounded-lg bg-[#1e1f22] border border-[#393b40]">
                <span className="text-[11px] text-[#7c8393] self-center mr-1">点击加入：</span>
                {unaddedServices.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => addService(s.id)}
                    className="px-2 py-0.5 rounded-md bg-[#282c35] hover:bg-[#3574f0] border border-white/[0.08] text-[11px] text-[#dfe1e5] hover:text-white flex items-center gap-1 cursor-pointer transition-colors"
                  >
                    <Plus className="w-3 h-3" />
                    <span>{s.name}</span>
                  </button>
                ))}
              </div>
            )}

            <div className="max-h-56 overflow-y-auto space-y-2">
              {items.map((item, idx) => {
                const svc = serviceMap.get(item.serviceId);
                const otherMembers = items.filter((m) => m.serviceId !== item.serviceId);
                const deps = item.dependsOn || [];
                const toggleDep = (depId: string) => {
                  const next = [...items];
                  const curDeps = item.dependsOn || [];
                  next[idx] = {
                    ...item,
                    dependsOn: curDeps.includes(depId)
                      ? curDeps.filter((id) => id !== depId)
                      : [...curDeps, depId],
                  };
                  setItems(next);
                };
                return (
                  <div
                    key={item.serviceId}
                    className="px-2.5 py-2 rounded-lg bg-[#1e1f22] border border-[#393b40] text-xs space-y-1.5"
                  >
                    <div className="flex items-center gap-2">
                      <span className="w-5 text-center text-[#8a8e98] font-mono">{idx + 1}.</span>
                      <span className="flex-1 font-medium text-[#dfe1e5] truncate">
                        {svc?.name || item.serviceId}
                        {svc?.port && (
                          <span className="ml-1.5 text-[10.5px] font-mono text-[#7c8393]">
                            :{svc.port}
                          </span>
                        )}
                      </span>
                      <label
                        className="flex items-center gap-1 text-[11px] text-[#9da0a8] cursor-pointer"
                        title="等待该服务的 TCP 端口连通或就绪日志后再继续下一步"
                      >
                        <input
                          type="checkbox"
                          checked={!!item.waitForReady}
                          onChange={(e) => {
                            const next = [...items];
                            next[idx] = { ...item, waitForReady: e.target.checked };
                            setItems(next);
                          }}
                          className="accent-[#3574f0]"
                        />
                        等待端口就绪
                      </label>
                      <button
                        type="button"
                        onClick={() => moveItem(idx, -1)}
                        disabled={idx === 0}
                        className="p-1 text-[#8a8e98] hover:text-white disabled:opacity-30 cursor-pointer"
                      >
                        <ArrowUp className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => moveItem(idx, 1)}
                        disabled={idx === items.length - 1}
                        className="p-1 text-[#8a8e98] hover:text-white disabled:opacity-30 cursor-pointer"
                      >
                        <ArrowDown className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setItems((prev) =>
                            prev
                              .filter((_, i) => i !== idx)
                              .map((m) => ({
                                ...m,
                                dependsOn: (m.dependsOn || []).filter((id) => id !== item.serviceId),
                              }))
                          )
                        }
                        className="p-1 text-[#8a8e98] hover:text-[#f75464] cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    {otherMembers.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1 pl-6">
                        <span className="text-[10.5px] text-[#7c8393] inline-flex items-center gap-1 mr-0.5">
                          <GitBranch className="w-3 h-3 text-[#56a8f5]" />
                          前置依赖:
                        </span>
                        {otherMembers.map((m) => {
                          const depSvc = serviceMap.get(m.serviceId);
                          const active = deps.includes(m.serviceId);
                          return (
                            <button
                              key={m.serviceId}
                              type="button"
                              onClick={() => toggleDep(m.serviceId)}
                              className={`px-1.5 py-[1px] rounded text-[10.5px] border cursor-pointer transition-colors ${
                                active
                                  ? 'bg-[#3574f0]/25 border-[#3574f0]/60 text-[#70b8ff] font-medium'
                                  : 'bg-[#16181d] border-white/[0.08] text-[#7c8393] hover:text-white'
                              }`}
                            >
                              {active ? '✓ ' : '+ '}
                              {depSvc?.name || m.serviceId}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {error && (
            <div className="p-2 rounded bg-[#f75464]/15 border border-[#f75464]/50 text-xs text-[#ff8b96]">
              {error}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2 border-t border-[#393b40]">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 h-8 rounded bg-[#313338] hover:bg-[#393b40] text-xs text-[#dfe1e5] cursor-pointer"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={saving}
              className="px-4 h-8 rounded bg-[#3574f0] hover:bg-[#4682f5] disabled:opacity-50 text-xs font-medium text-white cursor-pointer"
            >
              {saving ? '保存中...' : '保存分组'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
