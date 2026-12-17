import React, { useMemo, useState } from 'react';
import {
  Check,
  Coffee,
  Cpu,
  FlaskConical,
  FolderPlus,
  Hexagon,
  Layers,
  Loader2,
  Search,
  Server,
  Sparkles,
  X,
} from 'lucide-react';
import type { ServiceConfig, ServiceGroup, ServiceRuntime } from '../../shared/types';
import { api } from '../lib/api';
import { SlidingSegmentedControl } from './FluidControls';

export interface CreateScenarioSelection {
  groupId: string;
  name: string;
  goal: string;
  serviceIds: string[];
}

interface CreateScenarioModalProps {
  groups: ServiceGroup[];
  selectedGroupId: string | null;
  services: ServiceConfig[];
  runtimes: Record<string, ServiceRuntime>;
  effectivePorts?: Record<string, number>;
  onClose: () => void;
  onGroupCreated?: (group: ServiceGroup) => void;
  onCreateGroupModal?: () => void;
  onConfirm: (selection: CreateScenarioSelection) => void;
  onShowToast?: (msg: string, isError?: boolean) => void;
}

const ServiceIcon: React.FC<{ type: ServiceConfig['type'] }> = ({ type }) => {
  if (type === 'spring') return <Coffee className="w-3.5 h-3.5 text-[var(--ok-text)] shrink-0" />;
  if (type === 'node') return <Hexagon className="w-3.5 h-3.5 text-[var(--warn-text)] shrink-0" />;
  return <Cpu className="w-3.5 h-3.5 text-[var(--accent-text)] shrink-0" />;
};

export const CreateScenarioModal: React.FC<CreateScenarioModalProps> = ({
  groups,
  selectedGroupId,
  services,
  runtimes,
  effectivePorts,
  onClose,
  onGroupCreated,
  onCreateGroupModal,
  onConfirm,
  onShowToast,
}) => {
  const defaultGroupId =
    (selectedGroupId && groups.some((g) => g.id === selectedGroupId) ? selectedGroupId : null) ||
    groups[0]?.id ||
    '';

  const [mode, setMode] = useState<'group' | 'services'>(groups.length > 0 ? 'group' : 'services');
  const [pickedGroupId, setPickedGroupId] = useState<string>(defaultGroupId);

  const pickedGroup = useMemo(
    () => groups.find((g) => g.id === pickedGroupId) || null,
    [groups, pickedGroupId]
  );

  // Services checked inside the selected group (mode === 'group')
  const [groupCheckedIds, setGroupCheckedIds] = useState<Set<string>>(() => {
    const grp = groups.find((g) => g.id === defaultGroupId);
    return new Set((grp?.items || []).map((it) => it.serviceId));
  });

  // Services checked freely across all services (mode === 'services')
  const [freeCheckedIds, setFreeCheckedIds] = useState<Set<string>>(() => {
    const grp = groups.find((g) => g.id === defaultGroupId);
    if (grp && grp.items.length > 0) {
      return new Set(grp.items.map((it) => it.serviceId));
    }
    return new Set(services.slice(0, 3).map((s) => s.id));
  });

  const [serviceSearch, setServiceSearch] = useState('');
  const [newGroupName, setNewGroupName] = useState('');
  const [scenarioName, setScenarioName] = useState('');
  const [scenarioGoal, setScenarioGoal] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const serviceMap = useMemo(() => new Map(services.map((s) => [s.id, s])), [services]);

  const pickedGroupServices = useMemo(() => {
    if (!pickedGroup) return [];
    return pickedGroup.items
      .map((it) => serviceMap.get(it.serviceId))
      .filter((s): s is ServiceConfig => Boolean(s));
  }, [pickedGroup, serviceMap]);

  const filteredAllServices = useMemo(() => {
    const q = serviceSearch.trim().toLowerCase();
    if (!q) return services;
    return services.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.command.toLowerCase().includes(q) ||
        s.cwd.toLowerCase().includes(q)
    );
  }, [services, serviceSearch]);

  // Detect if freeCheckedIds already belong to an existing group (exact match or subset)
  const matchingExistingGroup = useMemo(() => {
    if (freeCheckedIds.size === 0) return null;
    const exact = groups.find(
      (g) =>
        g.items.length === freeCheckedIds.size &&
        g.items.every((it) => freeCheckedIds.has(it.serviceId))
    );
    return exact || null;
  }, [freeCheckedIds, groups]);

  const suggestedNewGroupName = useMemo(() => {
    const picked = services.filter((s) => freeCheckedIds.has(s.id));
    if (picked.length === 0) return '自定义场景分组';
    if (picked.length === 1) return `${picked[0].name} 场景组`;
    return `${picked[0].name} 等 ${picked.length} 服务`;
  }, [freeCheckedIds, services]);

  const handleSelectGroup = (gid: string) => {
    setPickedGroupId(gid);
    const grp = groups.find((g) => g.id === gid);
    setGroupCheckedIds(new Set((grp?.items || []).map((it) => it.serviceId)));
  };

  const toggleGroupService = (sid: string) => {
    setGroupCheckedIds((prev) => {
      const next = new Set(prev);
      if (next.has(sid)) next.delete(sid);
      else next.add(sid);
      return next;
    });
  };

  const toggleFreeService = (sid: string) => {
    setFreeCheckedIds((prev) => {
      const next = new Set(prev);
      if (next.has(sid)) next.delete(sid);
      else next.add(sid);
      return next;
    });
  };

  const canSubmit =
    mode === 'group'
      ? Boolean(pickedGroup && pickedGroupServices.length > 0 && groupCheckedIds.size > 0)
      : freeCheckedIds.size > 0;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit || submitting) return;

    if (mode === 'group' && pickedGroup) {
      onConfirm({
        groupId: pickedGroup.id,
        name: scenarioName.trim(),
        goal: scenarioGoal.trim(),
        serviceIds: Array.from(groupCheckedIds),
      });
      return;
    }

    // mode === 'services'
    const chosenIds = Array.from(freeCheckedIds);
    if (matchingExistingGroup && !newGroupName.trim()) {
      onConfirm({
        groupId: matchingExistingGroup.id,
        name: scenarioName.trim(),
        goal: scenarioGoal.trim(),
        serviceIds: chosenIds,
      });
      return;
    }

    setSubmitting(true);
    try {
      const groupTitle = newGroupName.trim() || suggestedNewGroupName;
      const created = await api.createGroup({
        name: groupTitle,
        description: '由新建业务场景向导按所选服务自动创建',
        color: '#5b7cfa',
        launchMode: 'parallel',
        items: chosenIds.map((serviceId) => ({
          serviceId,
          waitForReady: true,
          delayMs: 300,
        })),
      });
      onGroupCreated?.(created);
      onShowToast?.(`已按所选服务自动创建分组「${created.name}」`);
      onConfirm({
        groupId: created.id,
        name: scenarioName.trim(),
        goal: scenarioGoal.trim(),
        serviceIds: chosenIds,
      });
    } catch (err: unknown) {
      onShowToast?.(
        `创建测试分组失败: ${err instanceof Error ? err.message : String(err)}`,
        true
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="sd-modal-backdrop fixed inset-0 z-[70] flex items-center justify-center p-4"
      onClick={onClose}
    >
      <form
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => void handleSubmit(e)}
        className="sd-modal-sheet w-full max-w-2xl max-h-[88vh] rounded-[22px] bg-[var(--surface-1)] border border-[var(--border-subtle)] overflow-hidden flex flex-col"
      >
        {/* Modal Header */}
        <div className="shrink-0 px-5 py-3.5 bg-[var(--surface-2)] border-b border-[var(--border-subtle)] flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-xl bg-[var(--primary-container)] text-[var(--on-primary-container)] flex items-center justify-center shrink-0">
              <FlaskConical className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h2 className="text-[14px] font-semibold text-[var(--text-primary)] truncate">
                新建业务需求测试场景
              </h2>
              <p className="text-[11px] text-[var(--text-secondary)] truncate">
                选择要测试的服务分组，或直接勾选任意服务组合快速开始
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="sd-press w-7 h-7 rounded-full hover:bg-[var(--surface-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] flex items-center justify-center cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 min-h-0 overflow-y-auto p-5 space-y-4">
          {/* Mode Switcher */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <SlidingSegmentedControl
              value={mode}
              onChange={setMode}
              ariaLabel="选择场景目标来源"
              buttonClassName="px-3.5 py-1.5 text-xs"
              options={[
                {
                  value: 'group',
                  label: (
                    <>
                      <Layers className="w-3.5 h-3.5" />
                      <span>按服务分组 ({groups.length})</span>
                    </>
                  ),
                },
                {
                  value: 'services',
                  label: (
                    <>
                      <Server className="w-3.5 h-3.5" />
                      <span>按服务自由选择 ({services.length})</span>
                    </>
                  ),
                },
              ]}
            />

            {mode === 'group' && onCreateGroupModal && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onCreateGroupModal();
                }}
                className="sd-press px-2.5 h-7 rounded-full bg-[var(--surface-2)] hover:bg-[var(--surface-hover)] text-[11px] text-[var(--accent-text)] inline-flex items-center gap-1 cursor-pointer"
              >
                <FolderPlus className="w-3.5 h-3.5" />
                <span>管理/新建分组</span>
              </button>
            )}
          </div>

          {/* Mode 1: Pick Existing Group + Refine Services Inside Group */}
          {mode === 'group' ? (
            <div className="space-y-3">
              {groups.length === 0 ? (
                <div className="p-5 rounded-[16px] bg-[var(--surface-2)] border border-dashed border-[var(--border-strong)] text-center space-y-2.5">
                  <div className="text-xs text-[var(--text-secondary)]">
                    当前还没有服务分组，可以直接切换到「按服务自由选择」勾选服务自动建组
                  </div>
                  <button
                    type="button"
                    onClick={() => setMode('services')}
                    className="sd-press px-4 h-8 rounded-full bg-[var(--accent-text)] hover:opacity-90 text-[var(--surface-2)] text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <Server className="w-3.5 h-3.5" />
                    <span>去选择服务</span>
                  </button>
                </div>
              ) : (
                <>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-44 overflow-y-auto pr-0.5">
                    {groups.map((g) => {
                      const active = g.id === pickedGroupId;
                      return (
                        <button
                          key={g.id}
                          type="button"
                          onClick={() => handleSelectGroup(g.id)}
                          className={`sd-card-fluid p-3 rounded-[16px] border text-left cursor-pointer flex items-start justify-between gap-2 ${
                            active
                              ? 'bg-[var(--primary-container)] border-[var(--accent)] text-[var(--on-primary-container)]'
                              : 'bg-[var(--surface-2)] border-[var(--border-subtle)] hover:border-[var(--border-strong)] text-[var(--text-primary)]'
                          }`}
                        >
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex items-center gap-1.5">
                              <span
                                className="w-2.5 h-2.5 rounded-full shrink-0"
                                style={{ backgroundColor: g.color || 'var(--accent)' }}
                              />
                              <span className="text-xs font-semibold truncate">{g.name}</span>
                            </div>
                            <div className="text-[11px] text-[var(--text-secondary)] flex items-center gap-2">
                              <span>{g.items.length} 个服务</span>
                              <span>·</span>
                              <span>{g.scenarios?.length || 0} 个场景</span>
                            </div>
                          </div>
                          {active && (
                            <span className="w-5 h-5 rounded-full bg-[var(--accent-text)] text-[var(--surface-2)] flex items-center justify-center shrink-0">
                              <Check className="w-3 h-3" />
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>

                  {/* Services within selected group */}
                  {pickedGroup && (
                    <div className="p-3.5 rounded-[16px] bg-[var(--surface-2)] border border-[var(--border-subtle)] space-y-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11.5px] font-semibold text-[var(--text-primary)]">
                          参与本场景的服务（{groupCheckedIds.size}/{pickedGroupServices.length}）
                        </span>
                        {pickedGroupServices.length > 0 && (
                          <button
                            type="button"
                            onClick={() =>
                              setGroupCheckedIds(
                                groupCheckedIds.size === pickedGroupServices.length
                                  ? new Set()
                                  : new Set(pickedGroupServices.map((s) => s.id))
                              )
                            }
                            className="text-[11px] text-[var(--accent-text)] hover:underline cursor-pointer"
                          >
                            {groupCheckedIds.size === pickedGroupServices.length ? '清空' : '全选'}
                          </button>
                        )}
                      </div>

                      {pickedGroupServices.length === 0 ? (
                        <div className="text-xs text-[var(--text-muted)] flex items-center justify-between gap-2">
                          <span>该分组内暂无服务，可切到「按服务自由选择」直接勾选服务</span>
                          <button
                            type="button"
                            onClick={() => setMode('services')}
                            className="text-[var(--accent-text)] hover:underline cursor-pointer shrink-0"
                          >
                            去选服务 →
                          </button>
                        </div>
                      ) : (
                        <div className="flex flex-wrap gap-1.5">
                          {pickedGroupServices.map((svc) => {
                            const checked = groupCheckedIds.has(svc.id);
                            const rt = runtimes[svc.id];
                            const port = rt?.detectedPort ?? effectivePorts?.[svc.id] ?? svc.port;
                            return (
                              <button
                                key={svc.id}
                                type="button"
                                onClick={() => toggleGroupService(svc.id)}
                                className={`sd-press px-2.5 py-1.5 rounded-full text-xs inline-flex items-center gap-1.5 border cursor-pointer ${
                                  checked
                                    ? 'bg-[var(--primary-container)] border-[var(--accent)] text-[var(--on-primary-container)] font-medium'
                                    : 'bg-[var(--surface-3)] border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                                }`}
                              >
                                <ServiceIcon type={svc.type} />
                                <span>{svc.name}</span>
                                {port && (
                                  <span className="font-mono text-[10.5px] opacity-75">:{port}</span>
                                )}
                                {checked && <Check className="w-3 h-3 text-[var(--accent)]" />}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          ) : (
            /* Mode 2: Pick Any Services Freely */
            <div className="space-y-3">
              {services.length === 0 ? (
                <div className="p-5 rounded-[16px] bg-[var(--surface-2)] border border-dashed border-[var(--border-strong)] text-center text-xs text-[var(--text-secondary)]">
                  当前还没有添加任何服务，请先点击顶部「+ 服务」添加项目服务。
                </div>
              ) : (
                <>
                  <div className="flex items-center gap-2">
                    <div className="flex-1 flex items-center gap-1.5 px-3 h-8 rounded-full bg-[var(--surface-2)] border border-[var(--border-subtle)] focus-within:border-[var(--accent)]">
                      <Search className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
                      <input
                        value={serviceSearch}
                        onChange={(e) => setServiceSearch(e.target.value)}
                        placeholder="搜索服务名称、启动命令或目录..."
                        className="bg-transparent text-xs text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none flex-1 min-w-0"
                      />
                    </div>
                    <span className="text-[11px] text-[var(--text-secondary)] shrink-0 tabular-nums">
                      已选 <strong className="text-[var(--text-primary)]">{freeCheckedIds.size}</strong> 项
                    </span>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-48 overflow-y-auto pr-0.5">
                    {filteredAllServices.map((svc) => {
                      const checked = freeCheckedIds.has(svc.id);
                      const rt = runtimes[svc.id];
                      const isRun = rt?.status === 'running' || rt?.status === 'starting';
                      const port = rt?.detectedPort ?? effectivePorts?.[svc.id] ?? svc.port;
                      return (
                        <button
                          key={svc.id}
                          type="button"
                          onClick={() => toggleFreeService(svc.id)}
                          className={`sd-press px-3 py-2 rounded-[14px] border text-left flex items-center gap-2 cursor-pointer ${
                            checked
                              ? 'bg-[var(--primary-container)] border-[var(--accent)] text-[var(--on-primary-container)] font-medium'
                              : 'bg-[var(--surface-2)] border-[var(--border-subtle)] hover:border-[var(--border-strong)] text-[var(--text-primary)]'
                          }`}
                        >
                          <div className="w-6 h-6 rounded-lg bg-[var(--surface-3)] flex items-center justify-center shrink-0 relative">
                            <ServiceIcon type={svc.type} />
                            {isRun && (
                              <span className="absolute -bottom-0.5 -right-0.5 w-2 h-2 rounded-full bg-[var(--ok-text)] ring-2 ring-[var(--surface-2)]" />
                            )}
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="text-xs truncate">{svc.name}</div>
                            <div className="text-[10px] text-[var(--text-muted)] font-mono truncate">
                              {port ? `:${port} · ` : ''}
                              {svc.type}
                            </div>
                          </div>
                          <span
                            className={`w-4 h-4 rounded-full border flex items-center justify-center shrink-0 ${
                              checked
                                ? 'bg-[var(--accent-text)] border-[var(--accent-text)] text-[var(--surface-2)]'
                                : 'border-[var(--border-strong)]'
                            }`}
                          >
                            {checked && <Check className="w-2.5 h-2.5" />}
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  {/* Auto-Group Name Hint */}
                  <div className="p-3 rounded-[16px] bg-[var(--surface-2)] border border-[var(--border-subtle)] space-y-1.5">
                    {matchingExistingGroup && !newGroupName.trim() ? (
                      <div className="text-[11.5px] text-[var(--ok-text)] flex items-center gap-1.5">
                        <Check className="w-3.5 h-3.5 shrink-0" />
                        <span>
                          所选服务与现有分组「<strong>{matchingExistingGroup.name}</strong>」完全一致，将直接归入该分组
                        </span>
                      </div>
                    ) : (
                      <div className="text-[11px] text-[var(--text-secondary)]">
                        将自动按所选服务创建测试分组（留空默认命名：<span className="font-medium text-[var(--text-primary)]">{suggestedNewGroupName}</span>）
                      </div>
                    )}
                    <input
                      value={newGroupName}
                      onChange={(e) => setNewGroupName(e.target.value)}
                      placeholder={
                        matchingExistingGroup
                          ? `留空则复用「${matchingExistingGroup.name}」，或输入新分组名`
                          : `自定义分组名称（可选，默认：${suggestedNewGroupName}）`
                      }
                      className="w-full h-8 px-3 rounded-xl bg-[var(--surface-3)] border border-[var(--border-subtle)] focus:border-[var(--accent)] text-xs text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none"
                    />
                  </div>
                </>
              )}
            </div>
          )}

          {/* Optional Quick Scenario Name & Goal */}
          <div className="pt-2 border-t border-[var(--border-subtle)] space-y-2.5">
            <div className="text-[11.5px] font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5 text-[var(--accent-text)]" />
              <span>场景基本信息（可选，也可进入工作台后再填写）</span>
            </div>
            <input
              value={scenarioName}
              onChange={(e) => setScenarioName(e.target.value)}
              placeholder="场景名称，例如：买家登录下单与通知校验（可留空由 AI 自动命名）"
              className="w-full h-8 px-3 rounded-xl bg-[var(--surface-2)] border border-[var(--border-subtle)] focus:border-[var(--accent)] text-xs text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none"
            />
            <textarea
              rows={2}
              value={scenarioGoal}
              onChange={(e) => setScenarioGoal(e.target.value)}
              placeholder="用自然语言描述你想验证的业务流程（可选）..."
              className="w-full px-3 py-2 rounded-xl bg-[var(--surface-2)] border border-[var(--border-subtle)] focus:border-[var(--accent)] text-xs text-[var(--text-primary)] placeholder-[var(--text-muted)] outline-none resize-none"
            />
          </div>
        </div>

        {/* Footer */}
        <div className="shrink-0 px-5 py-3 bg-[var(--surface-2)] border-t border-[var(--border-subtle)] flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="sd-press px-4 h-8 rounded-full bg-[var(--surface-3)] hover:bg-[var(--surface-hover)] text-xs font-medium text-[var(--text-primary)] cursor-pointer"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={!canSubmit || submitting}
            className="sd-press px-4 h-8 rounded-full bg-[var(--accent-text)] hover:opacity-90 disabled:opacity-45 disabled:cursor-not-allowed text-[var(--surface-2)] text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer shadow-sm"
          >
            {submitting ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <FlaskConical className="w-3.5 h-3.5" />
            )}
            <span>{submitting ? '正在创建...' : '确定并进入配置'}</span>
          </button>
        </div>
      </form>
    </div>
  );
};
