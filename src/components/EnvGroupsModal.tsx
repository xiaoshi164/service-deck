import React, { useState } from 'react';
import { ClipboardPaste, Plus, Save, SlidersHorizontal, Trash2, X } from 'lucide-react';
import type { EnvGroup, EnvVarItem } from '../../shared/types';

interface EnvGroupsModalProps {
  groups: EnvGroup[];
  onClose: () => void;
  onCreate: (payload: Partial<EnvGroup>) => Promise<EnvGroup>;
  onUpdate: (id: string, patch: Partial<EnvGroup>) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
}

const COLORS = ['#3574F0', '#57965C', '#E5C07B', '#C77DBB', '#2AACB8', '#F75464'];

export const EnvGroupsModal: React.FC<EnvGroupsModalProps> = ({
  groups,
  onClose,
  onCreate,
  onUpdate,
  onDelete,
}) => {
  const [selectedId, setSelectedId] = useState<string>(groups[0]?.id || '');
  const selected = groups.find((g) => g.id === selectedId);

  const [name, setName] = useState(selected?.name || '');
  const [description, setDescription] = useState(selected?.description || '');
  const [color, setColor] = useState(selected?.color || '#3574F0');
  const [vars, setVars] = useState<EnvVarItem[]>(selected?.vars || []);
  const [showPasteBox, setShowPasteBox] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [saving, setSaving] = useState(false);

  const selectGroup = (g: EnvGroup) => {
    setSelectedId(g.id);
    setName(g.name);
    setDescription(g.description || '');
    setColor(g.color || '#3574F0');
    setVars(g.vars || []);
    setShowPasteBox(false);
  };

  const handleNew = async () => {
    const created = await onCreate({
      name: `环境变量组 ${groups.length + 1}`,
      color: COLORS[groups.length % COLORS.length],
      vars: [{ key: 'API_URL', value: 'http://127.0.0.1:8080', enabled: true }],
    });
    selectGroup(created);
  };

  const handleSave = async () => {
    if (!selectedId || !name.trim()) return;
    setSaving(true);
    try {
      await onUpdate(selectedId, {
        name: name.trim(),
        description: description.trim() || undefined,
        color,
        vars: vars.filter((v) => v.key.trim()),
      });
    } finally {
      setSaving(false);
    }
  };

  const handleBulkPaste = () => {
    const parsed: EnvVarItem[] = [];
    for (const rawLine of pasteText.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const idx = line.indexOf('=');
      if (idx <= 0) continue;
      const key = line.slice(0, idx).trim();
      const value = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
      if (key) parsed.push({ key, value, enabled: true });
    }
    if (parsed.length > 0) {
      setVars((prev) => [...prev, ...parsed]);
    }
    setPasteText('');
    setShowPasteBox(false);
  };

  return (
    <div className="sd-modal-backdrop fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="sd-modal-sheet w-full max-w-3xl h-[75vh] bg-[#2b2d30] border border-[#43454a] rounded-[22px] overflow-hidden flex flex-col">
        <div className="flex items-center justify-between px-4 py-3 border-b border-[#393b40]">
          <div className="flex items-center gap-2">
            <SlidersHorizontal className="w-4 h-4 text-[#e5c07b]" />
            <h2 className="text-sm font-semibold text-white">全局环境变量组（可被任意服务或环境复用）</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded hover:bg-[#393b40] text-[#9da0a8] hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex flex-1 min-h-0">
          {/* Left Group List */}
          <div className="w-56 border-r border-[#393b40] bg-[#242529] flex flex-col">
            <div className="p-2 border-b border-[#34363b]">
              <button
                type="button"
                onClick={handleNew}
                className="w-full h-7 rounded bg-[#3574f0] hover:bg-[#4682f5] text-white text-xs font-medium flex items-center justify-center gap-1 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" /> 新建变量组
              </button>
            </div>
            <div className="flex-1 overflow-y-auto py-1">
              {groups.map((g) => (
                <div
                  key={g.id}
                  onClick={() => selectGroup(g)}
                  className={`group flex items-center gap-2 px-3 py-2 text-xs cursor-pointer ${
                    g.id === selectedId
                      ? 'bg-[#2e436e] text-white'
                      : 'text-[#dfe1e5] hover:bg-[#313338]'
                  }`}
                >
                  <span
                    className="w-2.5 h-2.5 rounded-full shrink-0"
                    style={{ backgroundColor: g.color || '#3574F0' }}
                  />
                  <span className="truncate flex-1">{g.name}</span>
                  <span className="text-[10px] text-[#8a8e98]">{g.vars.length}</span>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      void onDelete(g.id).then(() => {
                        const rest = groups.filter((x) => x.id !== g.id);
                        if (rest[0]) selectGroup(rest[0]);
                        else setSelectedId('');
                      });
                    }}
                    className="opacity-0 group-hover:opacity-100 p-0.5 text-[#9da0a8] hover:text-[#f75464] cursor-pointer"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>
              ))}
            </div>
          </div>

          {/* Right Editor */}
          <div className="flex-1 p-4 overflow-y-auto space-y-3">
            {!selectedId ? (
              <div className="h-full flex items-center justify-center text-xs text-[#6f737a]">
                请选择或新建一个全局环境变量组
              </div>
            ) : (
              <>
                <div className="grid grid-cols-3 gap-2.5">
                  <div className="col-span-2">
                    <label className="block text-[11px] text-[#9da0a8] mb-1">组名称</label>
                    <input
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      className="w-full h-8 px-2.5 rounded bg-[#1e1f22] border border-[#393b40] focus:border-[#3574f0] text-xs text-white outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-[#9da0a8] mb-1">标签颜色</label>
                    <div className="flex items-center gap-1.5 h-8">
                      {COLORS.map((c) => (
                        <button
                          key={c}
                          type="button"
                          onClick={() => setColor(c)}
                          style={{ backgroundColor: c }}
                          className={`w-5 h-5 rounded-full cursor-pointer ${
                            color === c ? 'ring-2 ring-white ring-offset-2 ring-offset-[#2b2d30]' : ''
                          }`}
                        />
                      ))}
                    </div>
                  </div>
                  <div className="col-span-3">
                    <label className="block text-[11px] text-[#9da0a8] mb-1">说明</label>
                    <input
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                      placeholder="例如: 本地 MySQL / Redis / RabbitMQ 公共连接配置"
                      className="w-full h-8 px-2.5 rounded bg-[#1e1f22] border border-[#393b40] focus:border-[#3574f0] text-xs text-white outline-none"
                    />
                  </div>
                </div>

                <div className="flex items-center justify-between pt-1">
                  <span className="text-xs font-medium text-[#dfe1e5]">变量列表 ({vars.length})</span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setShowPasteBox((v) => !v)}
                      className="text-xs text-[#e5c07b] hover:underline flex items-center gap-1 cursor-pointer"
                    >
                      <ClipboardPaste className="w-3.5 h-3.5" /> 批量粘贴 .env
                    </button>
                    <button
                      type="button"
                      onClick={() => setVars((prev) => [...prev, { key: '', value: '', enabled: true }])}
                      className="text-xs text-[#56a8f5] hover:underline flex items-center gap-1 cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" /> 添加行
                    </button>
                  </div>
                </div>

                {showPasteBox && (
                  <div className="p-2.5 rounded bg-[#1e1f22] border border-[#43454a] space-y-2">
                    <textarea
                      rows={4}
                      value={pasteText}
                      onChange={(e) => setPasteText(e.target.value)}
                      placeholder="粘贴 KEY=VALUE 格式内容（每行一条）..."
                      className="w-full bg-transparent text-xs font-mono text-white outline-none resize-none"
                    />
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setShowPasteBox(false)}
                        className="px-2.5 py-1 rounded bg-[#313338] text-xs text-[#9da0a8] cursor-pointer"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        onClick={handleBulkPaste}
                        className="px-2.5 py-1 rounded bg-[#3574f0] text-xs text-white cursor-pointer"
                      >
                        解析并追加
                      </button>
                    </div>
                  </div>
                )}

                <div className="space-y-1.5">
                  {vars.map((v, idx) => (
                    <div key={idx} className="flex items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={v.enabled !== false}
                        onChange={(e) => {
                          const next = [...vars];
                          next[idx] = { ...v, enabled: e.target.checked };
                          setVars(next);
                        }}
                        className="accent-[#3574f0] cursor-pointer"
                      />
                      <input
                        value={v.key}
                        onChange={(e) => {
                          const next = [...vars];
                          next[idx] = { ...v, key: e.target.value };
                          setVars(next);
                        }}
                        placeholder="KEY"
                        className="w-2/5 h-7 px-2 rounded bg-[#1e1f22] border border-[#393b40] text-xs font-mono text-[#7ec787] outline-none"
                      />
                      <span className="text-[#6f737a]">=</span>
                      <input
                        value={v.value}
                        onChange={(e) => {
                          const next = [...vars];
                          next[idx] = { ...v, value: e.target.value };
                          setVars(next);
                        }}
                        placeholder="VALUE"
                        className="flex-1 h-7 px-2 rounded bg-[#1e1f22] border border-[#393b40] text-xs font-mono text-white outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => setVars((prev) => prev.filter((_, i) => i !== idx))}
                        className="p-1 text-[#8a8e98] hover:text-[#f75464] cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>

        <div className="flex justify-end gap-2 px-4 py-3 border-t border-[#393b40] bg-[#26282c]">
          <button
            type="button"
            onClick={onClose}
            className="px-3.5 h-8 rounded bg-[#313338] hover:bg-[#393b40] text-xs text-[#dfe1e5] cursor-pointer"
          >
            关闭
          </button>
          {selectedId && (
            <button
              type="button"
              onClick={handleSave}
              disabled={saving}
              className="px-4 h-8 rounded bg-[#3574f0] hover:bg-[#4682f5] text-xs font-medium text-white flex items-center gap-1.5 cursor-pointer"
            >
              <Save className="w-3.5 h-3.5" />
              {saving ? '保存中...' : '保存当前变量组'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
