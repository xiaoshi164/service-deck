import React, { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  Globe,
  KeyRound,
  Loader2,
  Lock,
  Plus,
  Save,
  ShieldCheck,
  Trash2,
  UserCheck,
  X,
} from 'lucide-react';
import type {
  ActiveAuthCaptureInfo,
  GroupScenarioParamItem,
  PlaywrightAuthRoleInfo,
  ServiceConfig,
  ServiceGroup,
} from '../../shared/types';
import { api } from '../lib/api';

interface ScenarioAuthVaultCardProps {
  group: ServiceGroup;
  groupMemberServices: ServiceConfig[];
  effectivePorts?: Record<string, number>;
  defaultServiceId?: string;
  customParams: GroupScenarioParamItem[];
  onChangeCustomParams: (next: GroupScenarioParamItem[]) => void;
  onSaveGroupParams: (groupId: string, next: GroupScenarioParamItem[]) => Promise<void>;
  onShowToast: (msg: string, isError?: boolean) => void;
}

function normalizeParams(items?: GroupScenarioParamItem[]): GroupScenarioParamItem[] {
  return (items || []).map((it) => ({
    key: it.key || '',
    label: it.label || '',
    value: it.value || '',
    secret: Boolean(it.secret),
    description: it.description || '',
  }));
}

function serializeParamsForDiff(items: GroupScenarioParamItem[]): string {
  return JSON.stringify(
    items
      .map((it) => ({
        key: it.key.trim(),
        label: (it.label || '').trim(),
        value: it.value,
        secret: Boolean(it.secret),
      }))
      .filter((it) => it.key || it.value)
  );
}

function formatShortTime(ts?: number): string {
  if (!ts) return '';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export const ScenarioAuthVaultCard: React.FC<ScenarioAuthVaultCardProps> = ({
  group,
  groupMemberServices,
  effectivePorts,
  defaultServiceId,
  customParams,
  onChangeCustomParams,
  onSaveGroupParams,
  onShowToast,
}) => {
  const [expanded, setExpanded] = useState(false);
  const [groupDraftParams, setGroupDraftParams] = useState<GroupScenarioParamItem[]>(() =>
    normalizeParams(group.scenarioParams)
  );
  const [savingGroupParams, setSavingGroupParams] = useState(false);
  const [revealedKeys, setRevealedKeys] = useState<Record<string, boolean>>({});

  // Auth states (Feature 3)
  const [roles, setRoles] = useState<PlaywrightAuthRoleInfo[]>([]);
  const [activeCapture, setActiveCapture] = useState<ActiveAuthCaptureInfo | null>(null);
  const [captureRole, setCaptureRole] = useState('buyer');
  const [captureServiceId, setCaptureServiceId] = useState(defaultServiceId || '');
  const [capturePath, setCapturePath] = useState('/');
  const [captureBusy, setCaptureBusy] = useState(false);

  useEffect(() => {
    setGroupDraftParams(normalizeParams(group.scenarioParams));
    setCaptureServiceId(defaultServiceId || '');
  }, [group.id, group.scenarioParams, defaultServiceId]);

  const loadAuthStates = async () => {
    try {
      const res = await api.listGroupAuthStates(group.id);
      setRoles(res.roles || []);
      setActiveCapture(res.activeCapture || null);
      if (res.activeCapture) setExpanded(true);
    } catch {
      // ignore transient fetch errors
    }
  };

  useEffect(() => {
    void loadAuthStates();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [group.id]);

  const isGroupParamsDirty = useMemo(() => {
    return (
      serializeParamsForDiff(groupDraftParams) !==
      serializeParamsForDiff(normalizeParams(group.scenarioParams))
    );
  }, [groupDraftParams, group.scenarioParams]);

  const handleSaveGroupVault = async () => {
    const cleaned = groupDraftParams
      .map((it) => ({
        key: it.key.trim(),
        label: it.label?.trim() || undefined,
        value: it.value,
        secret: Boolean(it.secret),
      }))
      .filter((it) => it.key.length > 0);
    setSavingGroupParams(true);
    try {
      await onSaveGroupParams(group.id, cleaned);
      setGroupDraftParams(normalizeParams(cleaned));
      onShowToast('已保存分组共享测试账号与参数（组内所有场景自动继承）');
    } catch (err: unknown) {
      onShowToast(
        `保存分组参数失败: ${err instanceof Error ? err.message : String(err)}`,
        true
      );
    } finally {
      setSavingGroupParams(false);
    }
  };

  const handleStartCapture = async () => {
    const role = captureRole.trim();
    if (!role) {
      onShowToast('请先输入角色名称（如 buyer / admin）', true);
      return;
    }
    setCaptureBusy(true);
    try {
      const res = await api.startGroupAuthCapture(group.id, {
        role,
        serviceId: captureServiceId || defaultServiceId || undefined,
        startUrl: capturePath.trim() || '/',
      });
      setActiveCapture(res.session);
      setExpanded(true);
      onShowToast(`已打开浏览器窗口（角色：${res.session.role}），完成登录后点击「保存角色态」`);
    } catch (err: unknown) {
      onShowToast(
        `打开人工登录浏览器失败: ${err instanceof Error ? err.message : String(err)}`,
        true
      );
    } finally {
      setCaptureBusy(false);
    }
  };

  const handleFinishCapture = async (action: 'save' | 'cancel') => {
    if (!activeCapture) return;
    setCaptureBusy(true);
    try {
      const res = await api.finishGroupAuthCapture(group.id, {
        sessionId: activeCapture.sessionId,
        action,
      });
      setActiveCapture(null);
      await loadAuthStates();
      if (action === 'save' && res.role) {
        onShowToast(
          `已保存角色「${res.role.role}」登录态（${res.role.cookieCount} Cookies · ${res.role.originCount} LocalStorage），后续自动测试将免登录直接复用！`
        );
      } else {
        onShowToast('已取消人工登录录制');
      }
    } catch (err: unknown) {
      onShowToast(
        `${action === 'save' ? '保存登录态' : '取消录制'}失败: ${
          err instanceof Error ? err.message : String(err)
        }`,
        true
      );
      await loadAuthStates();
    } finally {
      setCaptureBusy(false);
    }
  };

  const handleDeleteRole = async (roleName: string) => {
    try {
      await api.deleteGroupAuthState(group.id, roleName);
      await loadAuthStates();
      onShowToast(`已清除角色「${roleName}」的缓存登录态`);
    } catch (err: unknown) {
      onShowToast(`清除登录态失败: ${err instanceof Error ? err.message : String(err)}`, true);
    }
  };

  const toggleReveal = (id: string) => {
    setRevealedKeys((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const configuredGroupCount = (group.scenarioParams || []).filter((p) => p.key.trim()).length;
  const configuredCustomCount = customParams.filter((p) => p.key.trim()).length;

  return (
    <div className="rounded-xl bg-[#1b1e26] border border-white/[0.08] p-4 space-y-3">
      {/* Header / Summary Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="text-xs font-semibold text-white inline-flex items-center gap-1.5 cursor-pointer"
        >
          {expanded ? (
            <ChevronDown className="w-3.5 h-3.5 text-[#8d94a3]" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 text-[#8d94a3]" />
          )}
          <ShieldCheck className="w-4 h-4 text-[#4ade80]" />
          <span>测试账号库、自定义敏感参数与人工登录态录制（真实业务项目推荐）</span>
        </button>

        <div className="flex flex-wrap items-center gap-1.5 text-[10.5px]">
          {roles.length > 0 && (
            <span className="px-2 py-0.5 rounded-full bg-[#4ade80]/15 border border-[#4ade80]/30 text-[#86efac]">
              已录登录态: {roles.map((r) => r.role).join(', ')}
            </span>
          )}
          {configuredGroupCount > 0 && (
            <span className="px-2 py-0.5 rounded-full bg-[#3574f0]/18 border border-[#3574f0]/35 text-[#93c5fd]">
              分组共享参数 {configuredGroupCount} 项
            </span>
          )}
          {configuredCustomCount > 0 && (
            <span className="px-2 py-0.5 rounded-full bg-[#a855f7]/18 border border-[#a855f7]/35 text-[#d8b4fe]">
              本场景自定义 {configuredCustomCount} 项
            </span>
          )}
          {!expanded && roles.length === 0 && configuredGroupCount === 0 && configuredCustomCount === 0 && (
            <span className="text-[#7c8393]">点击展开配置账号密码（脱敏注入）或录制验证码/SSO登录态</span>
          )}
        </div>
      </div>

      {/* Active Capture Banner (always visible even if collapsed) */}
      {activeCapture && (
        <div className="p-3 rounded-lg bg-[#1a2b3c] border border-[#38bdf8]/45 flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-0.5 min-w-0 flex-1">
            <div className="text-xs font-semibold text-[#e0f2fe] flex items-center gap-1.5">
              <Loader2 className="w-3.5 h-3.5 text-[#38bdf8] animate-spin shrink-0" />
              <span>
                人工登录录制中（角色：{activeCapture.role} · {activeCapture.targetUrl}）
              </span>
            </div>
            <div className="text-[11px] text-[#bae6fd]">
              请在弹出的真实浏览器窗口中完成登录（支持图形验证码 / 短信验证码 / 扫码 / 企业 SSO），进入业务主页后点击右侧「完成并保存角色态」。
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={captureBusy}
              onClick={() => void handleFinishCapture('save')}
              className="h-8 px-3.5 rounded-lg bg-[#2f8853] hover:bg-[#389d61] disabled:opacity-50 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
            >
              <CheckCircle2 className="w-3.5 h-3.5" />
              我已完成登录，保存角色态
            </button>
            <button
              type="button"
              disabled={captureBusy}
              onClick={() => void handleFinishCapture('cancel')}
              className="h-8 px-2.5 rounded-lg bg-[#2a2e39] hover:bg-[#373c4a] border border-white/[0.1] text-[#cbd5e1] text-xs inline-flex items-center gap-1 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
              取消
            </button>
          </div>
        </div>
      )}

      {expanded && (
        <div className="space-y-4 pt-2 border-t border-white/[0.06]">
          {/* Feature 3: Manual Login Capture & Saved Playwright storageState Roles */}
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-[11.5px] font-semibold text-[#e2e8f0] flex items-center gap-1.5">
                <UserCheck className="w-3.5 h-3.5 text-[#4ade80]" />
                <span>① 人工登录录制角色态 (Playwright storageState · 跳过验证码 / 短信 / SSO)</span>
              </div>
              {roles.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {roles.map((r) => (
                    <span
                      key={r.role}
                      title={`更新于 ${formatShortTime(r.updatedAt)} · ${r.cookieCount} Cookies · ${r.originCount} Origins`}
                      className="px-2 py-0.5 rounded-md bg-[#12161e] border border-[#4ade80]/30 text-[11px] text-[#bbf7d0] inline-flex items-center gap-1.5"
                    >
                      <span className="font-mono font-medium">{r.role}</span>
                      <span className="text-[10px] text-[#86efac]/70">
                        {r.cookieCount}c/{r.originCount}ls · {formatShortTime(r.updatedAt)}
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleDeleteRole(r.role)}
                        title={`删除角色 ${r.role} 缓存登录态`}
                        className="text-[#9aa0ae] hover:text-[#ff8b96] cursor-pointer"
                      >
                        <Trash2 className="w-3 h-3" />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-12 gap-2 items-end">
              <div className="md:col-span-3 space-y-1">
                <label className="block text-[10.5px] text-[#8d94a3]">
                  角色标识（如 buyer / admin）
                </label>
                <div className="flex items-center gap-1">
                  <input
                    value={captureRole}
                    onChange={(e) => setCaptureRole(e.target.value)}
                    placeholder="buyer"
                    className="w-full h-8 px-2.5 rounded-lg bg-[#12141a] border border-white/[0.1] focus:border-[#3574f0] text-xs font-mono text-white outline-none"
                  />
                </div>
              </div>
              <div className="md:col-span-4 space-y-1">
                <label className="block text-[10.5px] text-[#8d94a3]">登录入口服务</label>
                <select
                  value={captureServiceId}
                  onChange={(e) => setCaptureServiceId(e.target.value)}
                  className="w-full h-8 px-2.5 rounded-lg bg-[#12141a] border border-white/[0.1] focus:border-[#3574f0] text-xs text-white outline-none cursor-pointer"
                >
                  <option value="">自动选择前端服务</option>
                  {groupMemberServices.map((svc) => (
                    <option key={svc.id} value={svc.id}>
                      {svc.name}
                      {effectivePorts?.[svc.id] || svc.port
                        ? ` (:${effectivePorts?.[svc.id] || svc.port})`
                        : ''}
                    </option>
                  ))}
                </select>
              </div>
              <div className="md:col-span-2 space-y-1">
                <label className="block text-[10.5px] text-[#8d94a3]">登录路径或完整URL</label>
                <input
                  value={capturePath}
                  onChange={(e) => setCapturePath(e.target.value)}
                  placeholder="/login 或 /"
                  className="w-full h-8 px-2.5 rounded-lg bg-[#12141a] border border-white/[0.1] focus:border-[#3574f0] text-xs font-mono text-white outline-none"
                />
              </div>
              <div className="md:col-span-3">
                <button
                  type="button"
                  disabled={captureBusy || Boolean(activeCapture)}
                  onClick={() => void handleStartCapture()}
                  className="w-full h-8 px-3 rounded-lg bg-[#1d3557] hover:bg-[#274775] disabled:opacity-45 border border-[#60a5fa]/40 text-[#dbeafe] text-xs font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  {captureBusy ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Globe className="w-3.5 h-3.5 text-[#93c5fd]" />
                  )}
                  打开浏览器手动登录
                </button>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-[10.5px] text-[#7c8393]">
              <span>快捷角色：</span>
              {['buyer', 'admin', 'operator'].map((r) => (
                <button
                  key={r}
                  type="button"
                  onClick={() => setCaptureRole(r)}
                  className="px-1.5 py-0.5 rounded bg-white/[0.04] hover:bg-white/[0.09] text-[#b4bfd6] font-mono cursor-pointer"
                >
                  {r}
                </button>
              ))}
              <span className="ml-1">
                · 录制后的登录态会保存在本机工作区，Playwright 测试自动复用 `sd.createAuthenticatedContext(browser, role)`。
              </span>
            </div>
          </div>

          {/* Feature 2: Group-Level Shared Test Accounts / Parameters Vault */}
          <div className="space-y-2 pt-3 border-t border-white/[0.06]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-[11.5px] font-semibold text-[#e2e8f0] flex items-center gap-1.5">
                <KeyRound className="w-3.5 h-3.5 text-[#70b8ff]" />
                <span>② 分组级共享测试账号与公共参数（同组所有场景自动继承，勾选「敏感」绝不写入脚本源码）</span>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() =>
                    setGroupDraftParams((prev) => [
                      ...prev,
                      { key: 'test_username', label: '测试账号', value: '', secret: false },
                      { key: 'test_password', label: '测试密码', value: '', secret: true },
                    ])
                  }
                  className="h-7 px-2.5 rounded-md bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.08] text-[11px] text-[#cbd5e1] inline-flex items-center gap-1 cursor-pointer"
                >
                  <Plus className="w-3 h-3" />
                  添加一组账号密码
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setGroupDraftParams((prev) => [
                      ...prev,
                      { key: '', label: '', value: '', secret: false },
                    ])
                  }
                  className="h-7 px-2.5 rounded-md bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.08] text-[11px] text-[#cbd5e1] inline-flex items-center gap-1 cursor-pointer"
                >
                  <Plus className="w-3 h-3" />
                  新增参数
                </button>
                {isGroupParamsDirty && (
                  <button
                    type="button"
                    disabled={savingGroupParams}
                    onClick={() => void handleSaveGroupVault()}
                    className="h-7 px-3 rounded-md bg-[#3574f0] hover:bg-[#4582f7] disabled:opacity-50 text-white text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Save className="w-3 h-3" />
                    {savingGroupParams ? '保存中...' : '保存分组参数'}
                  </button>
                )}
              </div>
            </div>

            {groupDraftParams.length === 0 ? (
              <div className="text-[11px] text-[#7c8393] px-2.5 py-2 rounded-lg bg-[#12141a]/60 border border-dashed border-white/[0.07]">
                暂无分组共享参数。真实项目建议在这里维护测试账号密码或租户 ID，所有场景通过 <code className="font-mono text-[#93c5fd]">sd.inputs[&quot;key&quot;]</code> 自动读取。
              </div>
            ) : (
              <div className="space-y-1.5">
                {groupDraftParams.map((item, idx) => {
                  const rowId = `grp-${idx}`;
                  const isHidden = Boolean(item.secret) && !revealedKeys[rowId];
                  return (
                    <div key={rowId} className="grid grid-cols-12 gap-1.5 items-center">
                      <input
                        value={item.key}
                        onChange={(e) =>
                          setGroupDraftParams((prev) =>
                            prev.map((p, i) => (i === idx ? { ...p, key: e.target.value } : p))
                          )
                        }
                        placeholder="参数Key (如 buyer_pass)"
                        className="col-span-3 h-7 px-2 rounded bg-[#12141a] border border-white/[0.1] text-[11px] font-mono text-white outline-none focus:border-[#3574f0]"
                      />
                      <input
                        value={item.label || ''}
                        onChange={(e) =>
                          setGroupDraftParams((prev) =>
                            prev.map((p, i) => (i === idx ? { ...p, label: e.target.value } : p))
                          )
                        }
                        placeholder="中文说明 (可选)"
                        className="col-span-3 h-7 px-2 rounded bg-[#12141a] border border-white/[0.1] text-[11px] text-[#cbd5e1] outline-none focus:border-[#3574f0]"
                      />
                      <div className="col-span-4 relative flex items-center">
                        <input
                          type={isHidden ? 'password' : 'text'}
                          value={item.value}
                          onChange={(e) =>
                            setGroupDraftParams((prev) =>
                              prev.map((p, i) => (i === idx ? { ...p, value: e.target.value } : p))
                            )
                          }
                          placeholder={item.secret ? '敏感值（脱敏注入运行时）' : '参数值'}
                          className="w-full h-7 pl-2 pr-7 rounded bg-[#12141a] border border-white/[0.1] text-[11px] font-mono text-white outline-none focus:border-[#3574f0]"
                        />
                        {item.secret && (
                          <button
                            type="button"
                            onClick={() => toggleReveal(rowId)}
                            className="absolute right-1.5 text-[#8d94a3] hover:text-white cursor-pointer"
                            title={isHidden ? '显示明文' : '隐藏明文'}
                          >
                            {isHidden ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" />}
                          </button>
                        )}
                      </div>
                      <label className="col-span-1 inline-flex items-center justify-center gap-1 text-[10.5px] text-[#9aa0ae] cursor-pointer" title="标记为敏感凭据：不发给 AI 明文，也不写死到脚本源码">
                        <input
                          type="checkbox"
                          checked={Boolean(item.secret)}
                          onChange={(e) =>
                            setGroupDraftParams((prev) =>
                              prev.map((p, i) =>
                                i === idx ? { ...p, secret: e.target.checked } : p
                              )
                            )
                          }
                          className="accent-[#3574f0]"
                        />
                        <Lock className="w-3 h-3 text-[#f0c674]" />
                      </label>
                      <div className="col-span-1 flex justify-end">
                        <button
                          type="button"
                          onClick={() =>
                            setGroupDraftParams((prev) => prev.filter((_, i) => i !== idx))
                          }
                          className="p-1 rounded hover:bg-[#5e2a34] text-[#8d94a3] hover:text-[#ff8b96] cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Feature 1: Scenario-Specific Custom Parameters (Overrides Group Params) */}
          <div className="space-y-2 pt-3 border-t border-white/[0.06]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-[11.5px] font-semibold text-[#e2e8f0] flex items-center gap-1.5">
                <Lock className="w-3.5 h-3.5 text-[#d8b4fe]" />
                <span>③ 当前场景专属补充参数（AI 没分析出来时可随时手加，同名项优先覆盖分组参数）</span>
              </div>
              <button
                type="button"
                onClick={() =>
                  onChangeCustomParams([
                    ...customParams,
                    { key: '', label: '', value: '', secret: false },
                  ])
                }
                className="h-7 px-2.5 rounded-md bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.08] text-[11px] text-[#cbd5e1] inline-flex items-center gap-1 cursor-pointer"
              >
                <Plus className="w-3 h-3" />
                添加场景参数
              </button>
            </div>

            {customParams.length === 0 ? (
              <div className="text-[11px] text-[#7c8393] px-2.5 py-2 rounded-lg bg-[#12141a]/60 border border-dashed border-white/[0.07]">
                当前场景无额外覆盖参数，将直接继承上方分组共享参数。如需单独指定本场景的测试账号、订单号或优惠券，点右上角「添加场景参数」。
              </div>
            ) : (
              <div className="space-y-1.5">
                {customParams.map((item, idx) => {
                  const rowId = `scn-${idx}`;
                  const isHidden = Boolean(item.secret) && !revealedKeys[rowId];
                  return (
                    <div key={rowId} className="grid grid-cols-12 gap-1.5 items-center">
                      <input
                        value={item.key}
                        onChange={(e) =>
                          onChangeCustomParams(
                            customParams.map((p, i) =>
                              i === idx ? { ...p, key: e.target.value } : p
                            )
                          )
                        }
                        placeholder="参数Key (如 coupon_code)"
                        className="col-span-3 h-7 px-2 rounded bg-[#12141a] border border-white/[0.1] text-[11px] font-mono text-white outline-none focus:border-[#3574f0]"
                      />
                      <input
                        value={item.label || ''}
                        onChange={(e) =>
                          onChangeCustomParams(
                            customParams.map((p, i) =>
                              i === idx ? { ...p, label: e.target.value } : p
                            )
                          )
                        }
                        placeholder="中文说明 (可选)"
                        className="col-span-3 h-7 px-2 rounded bg-[#12141a] border border-white/[0.1] text-[11px] text-[#cbd5e1] outline-none focus:border-[#3574f0]"
                      />
                      <div className="col-span-4 relative flex items-center">
                        <input
                          type={isHidden ? 'password' : 'text'}
                          value={item.value}
                          onChange={(e) =>
                            onChangeCustomParams(
                              customParams.map((p, i) =>
                                i === idx ? { ...p, value: e.target.value } : p
                              )
                            )
                          }
                          placeholder={item.secret ? '敏感值（脱敏注入运行时）' : '参数值'}
                          className="w-full h-7 pl-2 pr-7 rounded bg-[#12141a] border border-white/[0.1] text-[11px] font-mono text-white outline-none focus:border-[#3574f0]"
                        />
                        {item.secret && (
                          <button
                            type="button"
                            onClick={() => toggleReveal(rowId)}
                            className="absolute right-1.5 text-[#8d94a3] hover:text-white cursor-pointer"
                            title={isHidden ? '显示明文' : '隐藏明文'}
                          >
                            {isHidden ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" />}
                          </button>
                        )}
                      </div>
                      <label className="col-span-1 inline-flex items-center justify-center gap-1 text-[10.5px] text-[#9aa0ae] cursor-pointer" title="标记为敏感凭据：不发给 AI 明文，也不写死到脚本源码">
                        <input
                          type="checkbox"
                          checked={Boolean(item.secret)}
                          onChange={(e) =>
                            onChangeCustomParams(
                              customParams.map((p, i) =>
                                i === idx ? { ...p, secret: e.target.checked } : p
                              )
                            )
                          }
                          className="accent-[#3574f0]"
                        />
                        <Lock className="w-3 h-3 text-[#f0c674]" />
                      </label>
                      <div className="col-span-1 flex justify-end">
                        <button
                          type="button"
                          onClick={() =>
                            onChangeCustomParams(customParams.filter((_, i) => i !== idx))
                          }
                          className="p-1 rounded hover:bg-[#5e2a34] text-[#8d94a3] hover:text-[#ff8b96] cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
