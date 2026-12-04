import React, { useEffect, useState } from 'react';
import { Folder, GitBranch, Plus, Save, SlidersHorizontal } from 'lucide-react';
import type { EnvVarItem, ServiceConfig, ServiceGroup, ServiceRuntime } from '../../shared/types';
import { EnvVarRow } from './EnvVarRow';

interface GroupConfigPanelProps {
  group: ServiceGroup;
  services: ServiceConfig[];
  runtimes?: Record<string, ServiceRuntime>;
  effectivePorts?: Record<string, number>;
  onSaveGroup: (id: string, patch: Partial<ServiceGroup>) => Promise<void>;
}

export const GroupConfigPanel: React.FC<GroupConfigPanelProps> = ({
  group,
  services,
  runtimes,
  effectivePorts,
  onSaveGroup,
}) => {
  const [vars, setVars] = useState<EnvVarItem[]>(group.vars || []);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setVars(group.vars || []);
    setDirty(false);
  }, [group.id, group.vars]);

  const serviceMap = new Map(services.map((s) => [s.id, s]));
  const memberServices = group.items
    .map((it) => serviceMap.get(it.serviceId))
    .filter((s): s is ServiceConfig => Boolean(s));
  const unaddedServices = services.filter(
    (s) => !group.items.some((it) => it.serviceId === s.id)
  );

  const handleSaveVars = async () => {
    setSaving(true);
    try {
      const cleaned = vars
        .map((v) => ({ ...v, key: v.key.trim() }))
        .filter((v) => v.key.length > 0);
      await onSaveGroup(group.id, { vars: cleaned });
      setDirty(false);
    } finally {
      setSaving(false);
    }
  };

  const handleAddMember = async (serviceId: string) => {
    if (group.items.some((it) => it.serviceId === serviceId)) return;
    await onSaveGroup(group.id, {
      items: [...group.items, { serviceId, waitForReady: true, delayMs: 300 }],
    });
  };

  const handleRemoveMember = async (serviceId: string) => {
    await onSaveGroup(group.id, {
      items: group.items
        .filter((it) => it.serviceId !== serviceId)
        .map((it) => ({
          ...it,
          dependsOn: (it.dependsOn || []).filter((id) => id !== serviceId),
        })),
    });
  };

  const handleToggleDep = async (serviceId: string, depId: string) => {
    await onSaveGroup(group.id, {
      items: group.items.map((it) => {
        if (it.serviceId !== serviceId) return it;
        const cur = it.dependsOn || [];
        return {
          ...it,
          dependsOn: cur.includes(depId) ? cur.filter((d) => d !== depId) : [...cur, depId],
        };
      }),
    });
  };

  return (
    <div className="h-full overflow-y-auto p-4 space-y-4 bg-[#181a1f]">
      {/* Group Shared Env Vars Card */}
      <div className="bg-[#21242c] border border-white/[0.08] rounded-xl p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <SlidersHorizontal className="w-4 h-4 text-[#f0c674]" />
            <div>
              <h3 className="text-xs font-semibold text-white">
                分组共享环境变量（{group.name}）
              </h3>
              <p className="text-[11px] text-[#8d94a3]">
                该分组内的所有服务在启动时都会自动继承以下环境变量（单服务自身的 .env 或覆盖变量优先级更高）
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setVars((prev) => [...prev, { key: '', value: '', enabled: true }]);
                setDirty(true);
              }}
              className="px-2.5 h-7 rounded-lg bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-xs text-[#56a8f5] flex items-center gap-1 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              添加变量
            </button>
            {dirty && (
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSaveVars()}
                className="px-3 h-7 rounded-lg bg-[#3574f0] hover:bg-[#4682f5] disabled:opacity-50 text-xs font-medium text-white flex items-center gap-1.5 cursor-pointer"
              >
                <Save className="w-3.5 h-3.5" />
                {saving ? '保存中...' : '保存变量'}
              </button>
            )}
          </div>
        </div>

        {vars.length === 0 ? (
          <div className="py-5 text-center rounded-lg border border-dashed border-white/[0.1] text-xs text-[#7c8393]">
            暂未配置分组变量 — 点击右上角「添加变量」为该组服务统一注入数据库、网关、密钥等环境变量
          </div>
        ) : (
          <div className="space-y-1.5">
            {vars.map((item, idx) => (
              <EnvVarRow
                key={idx}
                item={item}
                showEnabledToggle
                keyPlaceholder="KEY (如 DB_PASSWORD)"
                onChange={(nextItem) => {
                  const next = [...vars];
                  next[idx] = nextItem;
                  setVars(next);
                  setDirty(true);
                }}
                onDelete={() => {
                  setVars((prev) => prev.filter((_, i) => i !== idx));
                  setDirty(true);
                }}
              />
            ))}
          </div>
        )}
      </div>

      {/* Group Member Management Card */}
      <div className="bg-[#21242c] border border-white/[0.08] rounded-xl p-4 space-y-3">
        <div className="flex items-center gap-2">
          <Folder className="w-4 h-4" style={{ color: group.color || '#56a8f5' }} />
          <div>
            <h3 className="text-xs font-semibold text-white">
              组内服务成员 ({memberServices.length})
            </h3>
            <p className="text-[11px] text-[#8d94a3]">
              可自由将服务加入或移出本分组；移出分组不会删除服务本身
            </p>
          </div>
        </div>

        {memberServices.length > 0 ? (
          <div className="space-y-2">
            {memberServices.map((svc, idx) => {
              const grpItem = group.items.find((it) => it.serviceId === svc.id);
              const deps = grpItem?.dependsOn || [];
              const otherMembers = memberServices.filter((o) => o.id !== svc.id);
              return (
                <div
                  key={svc.id}
                  className="px-3 py-2 rounded-lg bg-[#141518] border border-white/[0.07] text-xs space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="text-[#7c8393] font-mono w-5">{idx + 1}.</span>
                      <span className="font-medium text-white truncate">{svc.name}</span>
                      {(() => {
                        const rt = runtimes?.[svc.id];
                        const isLive = rt?.status === 'running' || rt?.status === 'starting';
                        const shownPort =
                          (isLive ? rt?.detectedPort : undefined) ??
                          effectivePorts?.[svc.id] ??
                          svc.port;
                        return shownPort ? (
                          <span className="px-1.5 py-[1px] rounded bg-white/[0.06] font-mono text-[10.5px] text-[#70b8ff]">
                            :{shownPort}
                          </span>
                        ) : null;
                      })()}
                      <span className="text-[11px] font-mono text-[#7c8393] truncate">
                        {svc.command}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleRemoveMember(svc.id)}
                      className="px-2 py-0.5 rounded bg-[#472128]/70 hover:bg-[#5e2a34] text-[#ff8b96] text-[11px] cursor-pointer shrink-0"
                    >
                      移出分组
                    </button>
                  </div>
                  {otherMembers.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1 pl-7">
                      <span className="text-[10.5px] text-[#7c8393] inline-flex items-center gap-1 mr-0.5">
                        <GitBranch className="w-3 h-3 text-[#56a8f5]" />
                        等待前置依赖端口就绪:
                      </span>
                      {otherMembers.map((other) => {
                        const active = deps.includes(other.id);
                        return (
                          <button
                            key={other.id}
                            type="button"
                            onClick={() => void handleToggleDep(svc.id, other.id)}
                            className={`px-1.5 py-[1px] rounded text-[10.5px] border cursor-pointer transition-colors ${
                              active
                                ? 'bg-[#3574f0]/25 border-[#3574f0]/60 text-[#70b8ff] font-medium'
                                : 'bg-[#1c1e24] border-white/[0.08] text-[#7c8393] hover:text-white'
                            }`}
                          >
                            {active ? '✓ ' : '+ '}
                            {other.name}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <div className="py-3 text-center text-xs text-[#7c8393]">
            该分组下还没有服务，点击下方服务即可加入
          </div>
        )}

        {unaddedServices.length > 0 && (
          <div className="pt-2 border-t border-white/[0.06] space-y-1.5">
            <div className="text-[11px] text-[#8d94a3]">点击加入现有服务：</div>
            <div className="flex flex-wrap gap-1.5">
              {unaddedServices.map((svc) => (
                <button
                  key={svc.id}
                  type="button"
                  onClick={() => void handleAddMember(svc.id)}
                  className="px-2.5 py-1 rounded-lg bg-[#282c35] hover:bg-[#3574f0] border border-white/[0.08] text-xs text-[#e6e8ee] hover:text-white flex items-center gap-1 cursor-pointer transition-colors"
                >
                  <Plus className="w-3 h-3" />
                  <span>{svc.name}</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
