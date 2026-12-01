import React, { useState } from 'react';
import { ArrowDown, ArrowUp, Plus, Trash2, X } from 'lucide-react';
import type { ServiceConfig, ServiceGroup, ServiceGroupItem } from '../../shared/types';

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
  const [launchMode, setLaunchMode] = useState<'sequential' | 'parallel'>(
    initial?.launchMode || 'sequential'
  );
  const [defaultPresetName, setDefaultPresetName] = useState(initial?.defaultPresetName || 'dev');
  const [items, setItems] = useState<ServiceGroupItem[]>(initial?.items || []);
  const [pickServiceId, setPickServiceId] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const serviceMap = new Map(services.map((s) => [s.id, s]));

  const addItem = () => {
    if (!pickServiceId) return;
    if (items.some((it) => it.serviceId === pickServiceId)) return;
    setItems((prev) => [
      ...prev,
      { serviceId: pickServiceId, waitForReady: true, delayMs: 300 },
    ]);
    setPickServiceId('');
  };

  const moveItem = (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= items.length) return;
    const next = [...items];
    [next[idx], next[target]] = [next[target], next[idx]];
    setItems(next);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setError('请输入编排组名称');
      return;
    }
    if (items.length === 0) {
      setError('请至少添加一个服务');
      return;
    }
    setSaving(true);
    try {
      await onSave(
        {
          name: name.trim(),
          description: description.trim() || undefined,
          launchMode,
          defaultPresetName: defaultPresetName.trim() || undefined,
          items,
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
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
      <div className="w-full max-w-xl bg-[#2b2d30] border border-[#43454a] rounded-lg shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between px-4 py-3 border-b border-[#393b40]">
          <h2 className="text-sm font-semibold text-white">
            {initial ? `编辑服务编排组：${initial.name}` : '新建服务编排组'}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded hover:bg-[#393b40] text-[#9da0a8] hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-4 space-y-3.5">
          <div className="grid grid-cols-2 gap-3">
            <div className="col-span-2">
              <label className="block text-xs text-[#9da0a8] mb-1">编排组名称 *</label>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如: 本地全栈开发环境"
                className="w-full h-8 px-2.5 rounded bg-[#1e1f22] border border-[#393b40] focus:border-[#3574f0] text-xs text-white outline-none"
              />
            </div>

            <div>
              <label className="block text-xs text-[#9da0a8] mb-1">启动策略</label>
              <select
                value={launchMode}
                onChange={(e) => setLaunchMode(e.target.value as 'sequential' | 'parallel')}
                className="w-full h-8 px-2 rounded bg-[#1e1f22] border border-[#393b40] text-xs text-white outline-none"
              >
                <option value="sequential">按顺序依次启动（支持等待前一个就绪）</option>
                <option value="parallel">并行同时启动</option>
              </select>
            </div>

            <div>
              <label className="block text-xs text-[#9da0a8] mb-1">默认统一环境名 (可选)</label>
              <input
                value={defaultPresetName}
                onChange={(e) => setDefaultPresetName(e.target.value)}
                placeholder="如 dev / test"
                className="w-full h-8 px-2.5 rounded bg-[#1e1f22] border border-[#393b40] text-xs text-white outline-none"
              />
            </div>

            <div className="col-span-2">
              <label className="block text-xs text-[#9da0a8] mb-1">备注说明</label>
              <input
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="例如: 先启认证和订单后端，再启前端管理后台"
                className="w-full h-8 px-2.5 rounded bg-[#1e1f22] border border-[#393b40] text-xs text-white outline-none"
              />
            </div>
          </div>

          {/* Add Service to Group */}
          <div className="space-y-2">
            <label className="block text-xs text-[#9da0a8]">编排服务列表（按顺序启动）</label>
            <div className="flex gap-2">
              <select
                value={pickServiceId}
                onChange={(e) => setPickServiceId(e.target.value)}
                className="flex-1 h-8 px-2 rounded bg-[#1e1f22] border border-[#393b40] text-xs text-white outline-none"
              >
                <option value="">选择要加入的服务...</option>
                {unaddedServices.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name} ({s.type})
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={addItem}
                disabled={!pickServiceId}
                className="px-3 h-8 rounded bg-[#3574f0] disabled:opacity-40 text-white text-xs flex items-center gap-1 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" /> 添加
              </button>
            </div>

            <div className="max-h-52 overflow-y-auto space-y-1.5">
              {items.map((item, idx) => {
                const svc = serviceMap.get(item.serviceId);
                return (
                  <div
                    key={item.serviceId}
                    className="flex items-center gap-2 px-2.5 py-2 rounded bg-[#1e1f22] border border-[#393b40] text-xs"
                  >
                    <span className="w-5 text-center text-[#8a8e98] font-mono">{idx + 1}.</span>
                    <span className="flex-1 font-medium text-[#dfe1e5] truncate">
                      {svc?.name || item.serviceId}
                    </span>
                    {launchMode === 'sequential' && (
                      <label className="flex items-center gap-1 text-[11px] text-[#9da0a8] cursor-pointer">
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
                        等待就绪
                      </label>
                    )}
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
                      onClick={() => setItems((prev) => prev.filter((_, i) => i !== idx))}
                      className="p-1 text-[#8a8e98] hover:text-[#f75464] cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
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
              {saving ? '保存中...' : '保存编排组'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
