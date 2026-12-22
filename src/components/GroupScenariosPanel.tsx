import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookmarkCheck,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Code2,
  Download,
  Eye,
  FlaskConical,
  FolderPlus,
  Layers,
  Loader2,
  Maximize2,
  PanelLeftClose,
  PanelLeftOpen,
  Play,
  Plus,
  RefreshCw,
  Rocket,
  Save,
  Settings,
  Sparkles,
  Square,
  Terminal,
  Trash2,
  X,
  XCircle,
  Zap,
} from 'lucide-react';
import type {
  BrowserScreenshotArtifact,
  GroupScenario,
  GroupScenarioConnectivityCheck,
  GroupScenarioExpectedOutcome,
  GroupScenarioParamItem,
  GroupScenarioPreflight,
  GroupScenarioRunMode,
  GroupScenarioRunRecord,
  ServiceConfig,
  ServiceGroup,
  ServiceRuntime,
} from '../../shared/types';
import { api } from '../lib/api';
import { useLiveLogs, type LiveLogStore } from '../lib/liveLogs';
import { exportGroupScenarioReportHtml } from '../lib/exportGroupScenarioReport';
import {
  CreateScenarioModal,
  type CreateScenarioSelection,
} from './CreateScenarioModal';
import { ScenarioAnalysisProgress, useScenarioAnalysis } from './ScenarioAnalysisProgress';
import { ScenarioBrowserActivity } from './ScenarioBrowserActivity';
import { ScenarioAuthVaultCard } from './ScenarioAuthVaultCard';

interface GroupScenariosPanelProps {
  groups: ServiceGroup[];
  selectedGroup: ServiceGroup | null;
  services: ServiceConfig[];
  runtimes: Record<string, ServiceRuntime>;
  effectivePorts?: Record<string, number>;
  logStore: LiveLogStore;
  runsByGroup: Record<string, GroupScenarioRunRecord[]>;
  aiCliLabel: string | null;
  globalSidebarCollapsed?: boolean;
  onToggleGlobalSidebar?: () => void;
  onSelectGroup: (groupId: string) => void;
  onCreateGroup: () => void;
  onGroupCreated?: (group: ServiceGroup) => void;
  onAddServiceToGroup: (groupId: string) => void;
  onOpenAiCliSettings: () => void;
  onSaveGroupScenarios: (groupId: string, scenarios: GroupScenario[]) => Promise<void>;
  onSaveGroupScenarioParams: (groupId: string, params: GroupScenarioParamItem[]) => Promise<void>;
  onRunStarted: (run: GroupScenarioRunRecord) => void;
  onJumpToConsole: (groupId: string) => void;
  onShowToast: (msg: string, isError?: boolean) => void;
}

function formatDuration(ms?: number): string {
  if (ms === undefined || ms < 0) return '';
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export const GroupScenariosPanel: React.FC<GroupScenariosPanelProps> = ({
  groups,
  selectedGroup,
  services,
  runtimes,
  effectivePorts,
  logStore,
  runsByGroup,
  aiCliLabel,
  globalSidebarCollapsed = false,
  onToggleGlobalSidebar,
  onSelectGroup,
  onCreateGroup,
  onGroupCreated,
  onAddServiceToGroup,
  onOpenAiCliSettings,
  onSaveGroupScenarios,
  onSaveGroupScenarioParams,
  onRunStarted,
  onJumpToConsole,
  onShowToast,
}) => {
  const scenarios = useMemo(() => selectedGroup?.scenarios || [], [selectedGroup]);
  const groupRuns = useMemo(
    () => (selectedGroup ? runsByGroup[selectedGroup.id] || [] : []),
    [selectedGroup, runsByGroup]
  );

  const [selectedScenarioId, setSelectedScenarioId] = useState<string | null>(null);
  const [isCreatingNew, setIsCreatingNew] = useState(false);
  const [viewMode, setViewMode] = useState<'setup' | 'report'>('setup');

  // Draft form state
  const [draftName, setDraftName] = useState('');
  const [draftGoal, setDraftGoal] = useState('');
  const [draftExpectedOutcome, setDraftExpectedOutcome] = useState<
    '' | GroupScenarioExpectedOutcome
  >('');
  const [expectedResult, setExpectedResult] = useState('');
  const [draftStartServiceId, setDraftStartServiceId] = useState('');
  const [draftStartUrl, setDraftStartUrl] = useState('/');
  const [draftPlaywrightSpec, setDraftPlaywrightSpec] = useState('');
  const [showSpecEditor, setShowSpecEditor] = useState(false);
  const [draftPreflight, setDraftPreflight] = useState<GroupScenarioPreflight | null>(null);
  const [selectedServiceIds, setSelectedServiceIds] = useState<Set<string>>(new Set());
  const [overrideToggleMap, setOverrideToggleMap] = useState<Record<string, boolean>>({});
  const [inputValues, setInputValues] = useState<Record<string, string>>({});
  const [customParams, setCustomParams] = useState<GroupScenarioParamItem[]>([]);
  const [headed, setHeaded] = useState(true);
  const [stopAfterRun, setStopAfterRun] = useState(false);

  const [testData, setTestData] = useState('');
  const analysis = useScenarioAnalysis();
  const analyzing = analysis.progress?.status === 'running';
  const [startingRun, setStartingRun] = useState(false);
  const [saving, setSaving] = useState(false);
  const [exportingReport, setExportingReport] = useState(false);
  const [showRawLog, setShowRawLog] = useState(false);
  const [lightboxShot, setLightboxShot] = useState<BrowserScreenshotArtifact | null>(null);
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const pendingCreateInitRef = useRef<CreateScenarioSelection | null>(null);
  const panelRootRef = useRef<HTMLDivElement | null>(null);
  const [panelWidth, setPanelWidth] = useState<number>(1000);
  const [scenarioListOverride, setScenarioListOverride] = useState<boolean | null>(() => {
    try {
      const saved = window.localStorage.getItem('servicedeck.scenarios.listCollapsed');
      if (saved === 'true') return true;
      if (saved === 'false') return false;
    } catch {
      // ignore storage errors
    }
    return null;
  });

  const setScenarioListCollapsedState = (collapsed: boolean) => {
    setScenarioListOverride(collapsed);
    try {
      window.localStorage.setItem('servicedeck.scenarios.listCollapsed', collapsed ? 'true' : 'false');
    } catch {
      // ignore storage errors
    }
  };

  useEffect(() => {
    const el = panelRootRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        setPanelWidth(entry.contentRect.width);
      }
    });
    ro.observe(el);
    setPanelWidth(el.clientWidth || 1000);
    return () => ro.disconnect();
  }, [selectedGroup?.id]);

  const isTightContainer = panelWidth > 0 && panelWidth < 720;
  const scenarioListCollapsed =
    scenarioListOverride !== null ? scenarioListOverride : isTightContainer;

  const serviceMap = useMemo(() => new Map(services.map((s) => [s.id, s])), [services]);

  const groupMemberServices = useMemo(() => {
    if (!selectedGroup) return [];
    return selectedGroup.items
      .map((it) => serviceMap.get(it.serviceId))
      .filter((s): s is ServiceConfig => Boolean(s));
  }, [selectedGroup, serviceMap]);

  const applyNewScenarioSelection = (sel: CreateScenarioSelection) => {
    setIsCreatingNew(true);
    setSelectedScenarioId(null);
    setHeaded(true);
    setStopAfterRun(false);
    setDraftName(sel.name);
    analysis.clear();
    setTestData('');
    setDraftGoal(sel.goal);
    setDraftExpectedOutcome('');
    setExpectedResult('');
    setDraftStartServiceId('');
    setDraftStartUrl('/');
    setDraftPlaywrightSpec('');
    setShowSpecEditor(false);
    setDraftPreflight(null);
    setSelectedServiceIds(new Set(sel.serviceIds));
    setOverrideToggleMap({});
    setInputValues({});
    setCustomParams([]);
    setViewMode('setup');
  };

  // Sync selection when switching groups
  useEffect(() => {
    if (!selectedGroup) return;
    if (pendingCreateInitRef.current && pendingCreateInitRef.current.groupId === selectedGroup.id) {
      const pending = pendingCreateInitRef.current;
      pendingCreateInitRef.current = null;
      applyNewScenarioSelection(pending);
      return;
    }
    const list = selectedGroup.scenarios || [];
    if (list.length === 0) {
      applyNewScenarioSelection({
        groupId: selectedGroup.id, name: '', goal: '',
        serviceIds: selectedGroup.items.map((it) => it.serviceId),
      });
    } else {
      loadScenarioIntoDraft(list[0], selectedGroup.id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedGroup?.id]);

  const loadScenarioIntoDraft = (scn: GroupScenario, gid?: string) => {
    setIsCreatingNew(false);
    setSelectedScenarioId(scn.id);
    setDraftName(scn.name);
    analysis.clear();
    setTestData(scn.testData || '');
    setDraftGoal(scn.goal);
    setDraftExpectedOutcome(scn.expectedOutcome || '');
    setExpectedResult(scn.expectedResult || '');
    setDraftStartServiceId(scn.startServiceId || scn.preflight?.suggestedStartServiceId || '');
    setDraftStartUrl(scn.startUrl || scn.preflight?.suggestedStartUrl || '/');
    setDraftPlaywrightSpec(scn.playwrightSpec || '');
    setShowSpecEditor(false);
    setDraftPreflight(scn.preflight || null);
    setHeaded(scn.headed ?? true);
    setStopAfterRun(Boolean(scn.stopStartedServicesAfterRun));

    if (scn.requiredServiceIds) {
      const savedIds = new Set(scn.requiredServiceIds);
      setSelectedServiceIds(new Set(groupMemberServices.filter(s => savedIds.has(s.id)).map(s => s.id)));
    } else if (scn.preflight?.services?.length) {
      setSelectedServiceIds(
        new Set(scn.preflight.services.filter((s) => s.needed).map((s) => s.serviceId))
      );
    } else if (selectedGroup) {
      setSelectedServiceIds(new Set(selectedGroup.items.map((it) => it.serviceId)));
    }

    const ovMap: Record<string, boolean> = {};
    for (const c of scn.preflight?.connectivityChecks || []) {
      if (c.suggestedEnvOverride) {
        ovMap[c.id] = c.applyOverride !== false;
      }
    }
    setOverrideToggleMap(ovMap);

    const iv: Record<string, string> = {};
    for (const f of scn.preflight?.inputs || []) {
      iv[f.key] = scn.inputValues?.[f.key] ?? f.value ?? f.defaultValue ?? '';
    }
    if (scn.inputValues) {
      for (const [k, v] of Object.entries(scn.inputValues)) {
        iv[k] = v;
      }
    }
    setInputValues(iv);
    setCustomParams(scn.customParams || []);

    const runsForGid = runsByGroup[gid || selectedGroup?.id || ''] || [];
    const hasRunForScn = runsForGid.some((r) => r.scenarioId === scn.id);
    setViewMode(hasRunForScn ? 'report' : 'setup');
  };

  const toggleService = (id: string) => {
    setSelectedServiceIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleStartCreateNew = () => {
    setCreateModalOpen(true);
  };

  const handleConfirmCreateModal = (sel: CreateScenarioSelection) => {
    setCreateModalOpen(false);
    if (selectedGroup && sel.groupId === selectedGroup.id) {
      applyNewScenarioSelection(sel);
    } else {
      pendingCreateInitRef.current = sel;
      onSelectGroup(sel.groupId);
    }
  };

  const activeScenario = useMemo(
    () => (isCreatingNew ? null : scenarios.find((s) => s.id === selectedScenarioId) || null),
    [isCreatingNew, scenarios, selectedScenarioId]
  );

  const runsForActiveScenario = useMemo(() => {
    if (!activeScenario) return [];
    return groupRuns.filter((r) => r.scenarioId === activeScenario.id);
  }, [activeScenario, groupRuns]);

  const latestRun = runsForActiveScenario[0] || null;
  const isRunningNow = latestRun?.status === 'running';
  const showBrowserActivity = latestRun?.mode === 'ai' || latestRun?.mode === 'frozen_replay';

  const launchDisabled = startingRun || isRunningNow || saving || analyzing || !draftGoal.trim();
  const retryLastRun = () => {
    if (!latestRun) return;
    void handleLaunchRun(latestRun.mode, latestRun.mode === 'playwright_replay' ? latestRun.playwrightSpec : undefined);
  };

  // Automatically switch to live report view when a run starts
  useEffect(() => {
    if (isRunningNow) {
      setViewMode('report');
    }
  }, [isRunningNow, latestRun?.runId]);

  const applySuggestions = (plan: GroupScenarioPreflight, reset = false) => {
    // Compare with the previous suggestions, not with the last saved user values.
    const previous = draftPreflight;
    const keepEntry = !reset && draftStartServiceId !== (previous?.suggestedStartServiceId ?? '');
    const entry = keepEntry ? draftStartServiceId : plan.suggestedStartServiceId || '';
    setDraftStartServiceId(entry);
    if (reset || draftStartUrl === (previous?.suggestedStartUrl ?? '/')) {
      setDraftStartUrl(plan.suggestedStartUrl || '/');
    }
    if (reset || draftExpectedOutcome === (previous?.suggestedExpectedOutcome ?? '')) {
      setDraftExpectedOutcome(plan.suggestedExpectedOutcome || '');
    }
    if (reset || expectedResult === (previous?.suggestedExpectedResult ?? '')) {
      setExpectedResult(plan.suggestedExpectedResult || '');
    }
    const ids = new Set(plan.services.filter(s => s.needed).map(s => s.serviceId));
    if (entry) ids.add(entry);
    setSelectedServiceIds(ids);

    const inputs = [...plan.inputs];
    const values: Record<string, string> = {};
    for (const field of inputs) values[field.key] = field.defaultValue ?? '';
    if (!reset) {
      for (const old of previous?.inputs || []) {
        const value = inputValues[old.key];
        if (value === undefined || value === (old.defaultValue ?? '')) continue;
        if (!inputs.some(f => f.key === old.key)) inputs.push({ ...old, required: false });
        values[old.key] = value;
      }
    }
    setInputValues(values);
    setDraftPreflight({ ...plan, inputs });
  };

  const handlePreflight = async () => {
    if (!selectedGroup) return;
    if (!draftGoal.trim()) {
      onShowToast('请先输入自然语言业务测试需求', true);
      return;
    }
    if (groupMemberServices.length === 0) {
      onShowToast('当前分组内还没有服务，请先向分组添加服务', true);
      return;
    }
    try {
      const res = await analysis.start(selectedGroup.id, {
        goal: draftGoal.trim(),
        name: draftName.trim() || undefined,
        testData: testData.trim() || undefined,
      });
      if (!res) return;
      if (!draftName.trim() && res.suggestedName) {
        setDraftName(res.suggestedName);
      }
      applySuggestions(res.preflight);
      const ovMap: Record<string, boolean> = {};
      for (const c of res.preflight.connectivityChecks) {
        if (c.suggestedEnvOverride) {
          ovMap[c.id] = c.applyOverride !== false;
        }
      }
      setOverrideToggleMap(ovMap);
      onShowToast('已生成测试建议，请确认参数、入口和预期结果');
    } catch (err: unknown) {
      onShowToast(
        `检查服务与参数失败: ${err instanceof Error ? err.message : String(err)}`,
        true
      );
    }
  };

  const persistCurrentScenario = async (): Promise<GroupScenario | null> => {
    if (!selectedGroup) return null;
    const goal = draftGoal.trim();
    if (!goal) {
      onShowToast('请输入业务测试需求描述', true);
      return null;
    }
    const now = Date.now();
    const syncedPreflight: GroupScenarioPreflight | undefined = draftPreflight
      ? {
          ...draftPreflight,
          services: draftPreflight.services.map((s) => ({
            ...s,
            needed: selectedServiceIds.has(s.serviceId),
          })),
          connectivityChecks: draftPreflight.connectivityChecks.map((c) =>
            c.suggestedEnvOverride
              ? { ...c, applyOverride: overrideToggleMap[c.id] !== false }
              : c
          ),
          inputs: draftPreflight.inputs.map((f) => ({
            ...f,
            value: inputValues[f.key] ?? f.defaultValue ?? '',
          })),
        }
      : undefined;

    const id =
      activeScenario?.id || `gscn-${now}-${Math.random().toString(36).slice(2, 6)}`;
    const nextScenario: GroupScenario = {
      id,
      name: (draftName.trim() || goal.slice(0, 22)).trim(),
      goal,
      expectedOutcome: draftExpectedOutcome || undefined,
      expectedResult: expectedResult.trim() || undefined,
      testData: testData.trim() || undefined,
      presetName: activeScenario?.presetName,
      requiredServiceIds: Array.from(selectedServiceIds),
      startServiceId: draftStartServiceId || undefined,
      startUrl: draftStartUrl.trim() || '/',
      preflight: syncedPreflight,
      inputValues,
      customParams: customParams
        .map((p) => ({
          key: p.key.trim(),
          label: p.label?.trim() || undefined,
          value: p.value,
          secret: Boolean(p.secret),
        }))
        .filter((p) => p.key.length > 0),
      frozenActions: activeScenario?.frozenActions,
      playwrightSpec: draftPlaywrightSpec.trim() || activeScenario?.playwrightSpec,
      playwrightSpecUpdatedAt:
        draftPlaywrightSpec.trim() && draftPlaywrightSpec.trim() !== (activeScenario?.playwrightSpec || '').trim()
          ? now
          : activeScenario?.playwrightSpecUpdatedAt,
      headed,
      stopStartedServicesAfterRun: stopAfterRun,
      createdAt: activeScenario?.createdAt || now,
      updatedAt: now,
    };

    const existing = selectedGroup.scenarios || [];
    const nextList = existing.some((s) => s.id === id)
      ? existing.map((s) => (s.id === id ? nextScenario : s))
      : [nextScenario, ...existing];

    setSaving(true);
    try {
      await onSaveGroupScenarios(selectedGroup.id, nextList);
      setIsCreatingNew(false);
      setSelectedScenarioId(id);
      return nextScenario;
    } finally {
      setSaving(false);
    }
  };

  const handleLaunchRun = async (mode: GroupScenarioRunMode, specOverride?: string) => {
    if (!selectedGroup) return;
    if (groupMemberServices.length === 0) {
      onShowToast('当前分组内没有可运行的服务', true);
      return;
    }
    if (selectedServiceIds.size === 0) {
      onShowToast('请至少选择一个参与测试的服务', true);
      return;
    }
    if (draftStartServiceId && !selectedServiceIds.has(draftStartServiceId)) {
      onShowToast('请勾选入口服务，或将入口切换为自动识别', true);
      return;
    }
    if (mode === 'ai' || mode === 'playwright_ai') {
      const missing = draftPreflight?.inputs.filter(f =>
        f.required && !inputValues[f.key]?.trim() &&
        ![...customParams, ...(selectedGroup.scenarioParams || [])].some(p => p.key.trim() === f.key && p.value.trim())
      );
      if (missing?.length) {
        onShowToast('请补充必填参数：' + missing.map(f => f.label).join('、'), true);
        setViewMode('setup');
        return;
      }
    }
    setStartingRun(true);
    try {
      const saved = await persistCurrentScenario();
      if (!saved) return;

      const envOverrides = (saved.preflight?.connectivityChecks || [])
        .filter((c) => c.suggestedEnvOverride && overrideToggleMap[c.id] !== false)
        .map((c) => c.suggestedEnvOverride!);

      const { run } = await api.runGroupScenario(selectedGroup.id, saved.id, {
        mode,
        headed,
        inputValues,
        requiredServiceIds: saved.requiredServiceIds,
        envOverrides: envOverrides.length > 0 ? envOverrides : undefined,
        stopStartedServicesAfterRun: stopAfterRun,
        playwrightSpecOverride: specOverride,
      });
      onRunStarted(run);
      setViewMode('report');
    } catch (err: unknown) {
      onShowToast(
        `启动场景测试失败: ${err instanceof Error ? err.message : String(err)}`,
        true
      );
    } finally {
      setStartingRun(false);
    }
  };

  const handleSavePlaywrightSpecFromRun = async (specCode?: string) => {
    if (!selectedGroup || !activeScenario) return;
    const code = (specCode ?? latestRun?.playwrightSpec ?? draftPlaywrightSpec).trim();
    if (!code) {
      onShowToast('没有可固化的 Playwright 测试脚本', true);
      return;
    }
    const now = Date.now();
    const updated: GroupScenario = {
      ...activeScenario,
      playwrightSpec: code,
      playwrightSpecUpdatedAt: now,
      updatedAt: now,
    };
    const nextList = scenarios.map((s) => (s.id === updated.id ? updated : s));
    await onSaveGroupScenarios(selectedGroup.id, nextList);
    setDraftPlaywrightSpec(code);
    onShowToast('已固化 Playwright 确定性脚本，下次可直接 0-Token 极速回归！');
  };

  const handleFreezeRunActions = async () => {
    if (!selectedGroup || !activeScenario || !latestRun) return;
    if (!latestRun.recordedActions.length) {
      onShowToast('本次运行没有可固化的浏览器动作记录', true);
      return;
    }
    const updated: GroupScenario = {
      ...activeScenario,
      frozenActions: latestRun.recordedActions,
      updatedAt: Date.now(),
    };
    const nextList = scenarios.map((s) => (s.id === updated.id ? updated : s));
    await onSaveGroupScenarios(selectedGroup.id, nextList);
    onShowToast(`已固化 ${latestRun.recordedActions.length} 个跨端动作，下次可零追问一键回归！`);
  };

  const handleDeleteScenario = async (scn: GroupScenario) => {
    if (!selectedGroup) return;
    if (!window.confirm(`确定删除测试场景「${scn.name}」吗？`)) return;
    const nextList = scenarios.filter((s) => s.id !== scn.id);
    await onSaveGroupScenarios(selectedGroup.id, nextList);
    if (selectedScenarioId === scn.id) {
      if (nextList[0]) {
        loadScenarioIntoDraft(nextList[0]);
      } else {
        handleStartCreateNew();
      }
    }
  };

  const handleCopyFailureBundle = (run: GroupScenarioRunRecord) => {
    const failedCp = run.checkpoints.at(-1)?.status === 'failed' ? run.checkpoints.at(-1) : undefined;
    const bundle = run.diagnosisBundle;
    const truthLines = (bundle?.serviceRuntimeTruth || []).map(
      (st) =>
        `- [${st.serviceName}] configuredPort=${st.configuredPort ?? '未设'}, actualPort=${st.actualPort ?? '未知'}, pidVerified=${String(st.portPidVerified ?? 'n/a')}, basePath=${st.basePath || '/'}, entryUrl=${st.entryUrl || '未知'}${
          st.startupKeyLines.length > 0 ? ` | 启动输出: ${st.startupKeyLines.slice(-3).join(' / ')}` : ''
        }`
    );
    const anomalyLines = (bundle?.networkAnomalies || []).map(
      (a) =>
        `- [${a.reason}] ${a.method || 'GET'} ${a.url} (status=${a.status ?? a.errorText ?? '?'}, content-type=${a.contentType || 'n/a'}, resource=${a.resourceType || '?'})`
    );
    const digest = bundle?.pageHtmlDigest;
    const digestBlock = digest
      ? [
          `## 首屏页面 HTML 摘要 (<head> / <body> 前 2KB)`,
          `- 当前 URL: ${digest.url || '(空)'}`,
          `- document.title: ${digest.title || '(空)'}`,
          digest.uncompiledTemplateTokens?.length
            ? `- 未编译模板占位符: ${digest.uncompiledTemplateTokens.join(', ')}`
            : '',
          digest.headHtml ? `### <head> 摘要\n\`\`\`html\n${digest.headHtml}\n\`\`\`` : '',
          digest.bodyHtml ? `### <body> 摘要\n\`\`\`html\n${digest.bodyHtml}\n\`\`\`` : '',
        ]
          .filter(Boolean)
          .join('\n')
      : '';

    const lines = [
      `# ServiceDeck 跨服务场景测试故障诊断包`,
      `- 所属分组：${run.groupName}`,
      `- 测试场景：${run.scenarioName}`,
      `- 业务需求：${run.goal}`,
      `- 执行模式：${run.mode}`,
      `- 失败节点：${failedCp?.title || run.phaseLabel || '未知节点'}`,
      `- 失败原因：${run.failureReason || run.error || '未知异常'}`,
      ``,
      `## 预期表现 vs 实际现象`,
      `- 预期表现：${run.expectedBehavior || '符合业务测试需求'}`,
      `- 实际发生：${run.actualBehavior || run.failureReason || '未通过断言'}`,
      ``,
      `## AI 跨端根因分析`,
      run.rootCauseAnalysis || '无额外分析',
      ``,
      truthLines.length > 0 ? `## 服务运行时真相 (PID 校验与真实入口)\n${truthLines.join('\n')}` : '',
      anomalyLines.length > 0
        ? `## 浏览器 Network 异常明细 (>=400 / 请求失败 / 资源返回 text/html)\n${anomalyLines.join('\n')}`
        : run.browserNetworkErrors.length > 0
          ? `## 浏览器失败接口请求\n${run.browserNetworkErrors.map((e) => `- ${e}`).join('\n')}`
          : '',
      digestBlock,
      run.browserConsoleErrors.length > 0
        ? `## 浏览器 Console 报错\n${run.browserConsoleErrors.map((e) => `- ${e}`).join('\n')}`
        : '',
      run.correlatedBackendErrors.length > 0
        ? `## 同一时刻组内后端服务异常日志\n${run.correlatedBackendErrors
            .map((e) => `[${e.serviceName}] ${e.level}: ${e.line}`)
            .join('\n')}`
        : '',
    ]
      .filter(Boolean)
      .join('\n');

    void navigator.clipboard.writeText(lines);
    onShowToast('已复制完整跨端故障诊断包，可直接粘贴给 AI 修复代码');
  };

  const handleExportHtmlReport = async (run: GroupScenarioRunRecord) => {
    setExportingReport(true);
    try {
      const res = await exportGroupScenarioReportHtml(run);
      onShowToast(
        `已导出离线 HTML 图文报告（内嵌 ${res.embeddedCount}/${res.totalShots} 张高清截图）：${res.fileName}`
      );
    } catch (err: unknown) {
      onShowToast(
        `导出图文报告失败: ${err instanceof Error ? err.message : String(err)}`,
        true
      );
    } finally {
      setExportingReport(false);
    }
  };

  const liveGroupIds = useMemo(
    () => latestRun?.status === 'running' ? selectedGroup?.items.map((it) => it.serviceId) ?? [] : [],
    [latestRun?.status, selectedGroup?.items]
  );
  const liveMergedGroupLogs = useLiveLogs(logStore, liveGroupIds, true, 10);

  // Empty state if user has no groups yet
  if (groups.length === 0 || !selectedGroup) {
    return (
      <div className="flex-1 flex flex-col bg-[var(--surface-0)] min-h-0">
        {onToggleGlobalSidebar && (
          <div className="shrink-0 px-4 py-2 bg-[var(--surface-2)] border-b border-[var(--border-subtle)] flex items-center">
            <button
              type="button"
              onClick={onToggleGlobalSidebar}
              className="h-[30px] px-2.5 rounded-lg bg-[var(--surface-3)] hover:bg-[var(--surface-hover)] border border-[var(--border-subtle)] text-[var(--text-primary)] text-[12px] inline-flex items-center gap-1.5 cursor-pointer"
            >
              {globalSidebarCollapsed ? (
                <>
                  <PanelLeftOpen className="w-3.5 h-3.5 text-[var(--accent-text)]" />
                  <span>展开服务树</span>
                </>
              ) : (
                <>
                  <PanelLeftClose className="w-3.5 h-3.5" />
                  <span>收起服务树</span>
                </>
              )}
            </button>
          </div>
        )}
        <div className="flex-1 flex flex-col items-center justify-center p-8 text-center">
          <div className="w-14 h-14 rounded-2xl bg-[var(--primary-container)] border border-[var(--accent-ring)] flex items-center justify-center mb-4">
            <FlaskConical className="w-7 h-7 text-[var(--accent-text)]" />
          </div>
          <h2 className="text-base font-semibold text-[var(--text-primary)] mb-2">
            分组级 AI 全链路场景测试
          </h2>
          <p className="text-xs text-[var(--text-secondary)] max-w-md mb-6 leading-relaxed">
            将同一业务下的后端 API、管理端、H5 端等服务归入同一个分组，直接用自然语言描述测试需求（例如「测试用户报名及权限范围控制」），AI 将自动分析依赖、检查连通性、拉起缺失服务并驱动真实浏览器完成跨端验收与截图留证。
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2.5">
            {services.length > 0 && (
              <button
                type="button"
                onClick={handleStartCreateNew}
                className="sd-press px-4 h-9 rounded-full bg-[var(--accent-text)] hover:opacity-90 text-[var(--surface-2)] text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer shadow-sm"
              >
                <Plus className="w-4 h-4" />
                新建业务需求场景（选择服务）
              </button>
            )}
            <button
              type="button"
              onClick={onCreateGroup}
              className={`sd-press px-4 h-9 rounded-full text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer ${
                services.length > 0
                  ? 'bg-[var(--surface-2)] hover:bg-[var(--surface-hover)] border border-[var(--border-subtle)] text-[var(--text-primary)]'
                  : 'bg-[var(--accent-text)] hover:opacity-90 text-[var(--surface-2)] shadow-sm'
              }`}
            >
              <FolderPlus className="w-4 h-4" />
              新建服务分组
            </button>
          </div>
        </div>
        {createModalOpen && (
          <CreateScenarioModal
            groups={groups}
            selectedGroupId={null}
            services={services}
            runtimes={runtimes}
            effectivePorts={effectivePorts}
            onClose={() => setCreateModalOpen(false)}
            onGroupCreated={onGroupCreated}
            onCreateGroupModal={onCreateGroup}
            onConfirm={handleConfirmCreateModal}
            onShowToast={onShowToast}
          />
        )}
      </div>
    );
  }

  return (
    <div ref={panelRootRef} className="flex-1 flex min-h-0 overflow-hidden bg-[var(--surface-0)]">
      {/* Left Scenario List Sub-Sidebar (Smooth Dock Collapse/Expand) */}
      <div
        aria-hidden={scenarioListCollapsed}
        style={{
          width: scenarioListCollapsed ? '0px' : '238px',
          opacity: scenarioListCollapsed ? 0 : 1,
          transform: scenarioListCollapsed ? 'translateX(-8px)' : 'none',
          pointerEvents: scenarioListCollapsed ? 'none' : undefined,
        }}
        className="sd-sidebar-dock shrink-0 min-h-0 overflow-hidden flex"
      >
        <div className="w-[238px] shrink-0 bg-[var(--surface-1)] border-r border-[var(--border-subtle)] flex flex-col min-h-0">
          <div className="p-3 border-b border-[var(--border-subtle)] space-y-2.5">
            {/* Group Selector */}
            <div>
              <div className="flex items-center justify-between gap-1 mb-1">
                <span className="text-[10.5px] uppercase tracking-wider text-[var(--text-secondary)] font-semibold">
                  当前测试服务分组
                </span>
                <span className="text-[10.5px] text-[var(--text-muted)] font-mono tabular-nums">
                  {scenarios.length} 场景
                </span>
              </div>
              <div className="relative">
                <select
                  value={selectedGroup.id}
                  onChange={(e) => onSelectGroup(e.target.value)}
                  className="w-full h-[30px] pl-2.5 pr-7 rounded-lg bg-[var(--bg-input)] border border-[var(--border-strong)] text-[12px] font-medium text-[var(--text-primary)] outline-none focus:border-[var(--accent)] appearance-none cursor-pointer"
                >
                  {groups.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name}（{g.items.length} 个服务）
                    </option>
                  ))}
                </select>
                <ChevronDown className="w-3.5 h-3.5 text-[var(--text-secondary)] absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              </div>
            </div>

            {/* AI CLI Readiness Pill */}
            <button
              type="button"
              onClick={onOpenAiCliSettings}
              className={`w-full px-2.5 py-1.5 rounded-lg border text-[11.5px] flex items-center justify-between gap-1.5 cursor-pointer transition-colors ${
                aiCliLabel
                  ? 'bg-[var(--ok-container)] border-[var(--ok-text)]/35 text-[var(--ok-text)] hover:bg-[var(--ok-text)]/20'
                  : 'bg-[var(--warn-container)] border-[var(--warn-text)]/35 text-[var(--warn-text)] hover:bg-[var(--warn-text)]/20'
              }`}
            >
              <span className="truncate flex items-center gap-1.5">
                <Sparkles className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">
                  {aiCliLabel
                    ? `CLI: ${aiCliLabel} · 关联 ${groupMemberServices.length} 服务`
                    : '未配置 AI CLI · 点击配置'}
                </span>
              </span>
              <Settings className="w-3 h-3 shrink-0 opacity-75" />
            </button>

            <button
              type="button"
              onClick={handleStartCreateNew}
              className="w-full h-[30px] rounded-lg bg-[var(--accent-text)] hover:opacity-90 text-[var(--surface-2)] text-[12px] font-medium flex items-center justify-center gap-1.5 cursor-pointer shadow-sm"
            >
              <Plus className="w-3.5 h-3.5" />
              新建业务需求场景
            </button>
          </div>

          {/* Scenario Items */}
          <div className="flex-1 overflow-y-auto p-2 space-y-1">
            {isCreatingNew && (
              <div className="p-2.5 rounded-lg bg-[var(--primary-container)] border border-[var(--accent-ring)] text-[var(--text-primary)]">
                <div className="flex items-center gap-1.5 text-[12px] font-semibold">
                  <Sparkles className="w-3.5 h-3.5 text-[var(--accent-text)]" />
                  <span className="truncate">{draftName.trim() || '新建需求测试场景...'}</span>
                </div>
                <div className="text-[11px] text-[var(--text-secondary)] mt-1 line-clamp-2">
                  {draftGoal.trim() || '描述要操作的页面和预期结果，直接启动浏览器测试'}
                </div>
              </div>
            )}

            {scenarios.map((scn) => {
              const isSelected = !isCreatingNew && selectedScenarioId === scn.id;
              const scnRun = groupRuns.find((r) => r.scenarioId === scn.id);
              const hasFrozen = Boolean(scn.frozenActions && scn.frozenActions.length > 0);
              const hasPwSpec = Boolean(scn.playwrightSpec && scn.playwrightSpec.trim());

              return (
                <div
                  key={scn.id}
                  onClick={() => loadScenarioIntoDraft(scn)}
                  className={`group p-2.5 rounded-lg border cursor-pointer transition-colors ${
                    isSelected
                      ? 'bg-[var(--primary-container)] border-[var(--accent-ring)] text-[var(--text-primary)]'
                      : 'bg-[var(--surface-3)] border-[var(--border-subtle)] text-[var(--text-primary)] hover:bg-[var(--surface-hover)]'
                  }`}
                >
                  <div className="flex items-start justify-between gap-1.5">
                    <span className="text-[12px] font-medium leading-snug line-clamp-1">
                      {scn.name}
                    </span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleDeleteScenario(scn);
                      }}
                      title="删除该场景"
                      className="opacity-0 group-hover:opacity-100 p-0.5 rounded hover:bg-[var(--err-container)] text-[var(--text-secondary)] hover:text-[var(--err-text)] cursor-pointer shrink-0"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                  <div className="text-[11px] text-[var(--text-secondary)] mt-1 line-clamp-2 leading-relaxed">
                    {scn.goal}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 mt-2">
                    {scnRun?.status === 'running' && (
                      <span className="px-1.5 py-[1px] rounded bg-[var(--primary-container)] text-[var(--accent-text)] text-[10px] inline-flex items-center gap-1">
                        <Loader2 className="w-2.5 h-2.5 animate-spin" />
                        执行中
                      </span>
                    )}
                    {scnRun?.status === 'passed' && (
                      <span className="px-1.5 py-[1px] rounded bg-[var(--ok-container)] text-[var(--ok-text)] text-[10px] font-medium">
                        ✓ 通过
                      </span>
                    )}
                    {scnRun?.status === 'failed' && (
                      <span className="px-1.5 py-[1px] rounded bg-[var(--err-container)] text-[var(--err-text)] text-[10px] font-medium">
                        ✕ 未通过
                      </span>
                    )}
                    {hasPwSpec && (
                      <span className="px-1.5 py-[1px] rounded bg-[var(--primary-container)] text-[var(--accent-text)] text-[10px]">
                        Playwright 脚本
                      </span>
                    )}
                    {hasFrozen && (
                      <span className="px-1.5 py-[1px] rounded bg-[var(--primary-container)] text-[var(--accent-text)] text-[10px]">
                        💾 已固化({scn.frozenActions!.length}步)
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* Right Main Area */}
      <div className="flex-1 flex flex-col min-w-0 min-h-0">
        {/* Top Sub-Header */}
        <div className="shrink-0 px-4 py-2 bg-[var(--surface-2)] border-b border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            {onToggleGlobalSidebar && (
              <button
                type="button"
                onClick={onToggleGlobalSidebar}
                title={globalSidebarCollapsed ? '展开左侧全局服务树' : '收起左侧全局服务树'}
                className="h-[30px] px-2.5 rounded-lg bg-[var(--surface-3)] hover:bg-[var(--surface-hover)] border border-[var(--border-subtle)] text-[var(--text-primary)] text-[12px] inline-flex items-center gap-1.5 cursor-pointer shrink-0 whitespace-nowrap"
              >
                {globalSidebarCollapsed ? (
                  <>
                    <PanelLeftOpen className="w-3.5 h-3.5 text-[var(--accent-text)]" />
                    <span>展开服务树</span>
                  </>
                ) : (
                  <>
                    <PanelLeftClose className="w-3.5 h-3.5" />
                    <span>收起服务树</span>
                  </>
                )}
              </button>
            )}

            <button
              type="button"
              onClick={() => setScenarioListCollapsedState(!scenarioListCollapsed)}
              title={scenarioListCollapsed ? '展开左侧场景列表' : '收起左侧场景列表'}
              aria-expanded={!scenarioListCollapsed}
              className="sd-press h-[30px] px-2.5 rounded-lg bg-[var(--surface-3)] hover:bg-[var(--surface-hover)] border border-[var(--border-subtle)] text-[var(--text-primary)] text-[12px] inline-flex items-center gap-1.5 cursor-pointer shrink-0 whitespace-nowrap"
            >
              {scenarioListCollapsed ? (
                <>
                  <PanelLeftOpen className="w-3.5 h-3.5 text-[var(--accent-text)]" />
                  <span>场景列表 ({scenarios.length})</span>
                </>
              ) : (
                <>
                  <PanelLeftClose className="w-3.5 h-3.5 text-[var(--text-secondary)]" />
                  <span>收起列表</span>
                </>
              )}
            </button>

            {scenarioListCollapsed ? (
              <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                <div className="relative">
                  <select
                    aria-label="当前测试服务分组"
                    value={selectedGroup.id}
                    onChange={(e) => onSelectGroup(e.target.value)}
                    className="h-[30px] pl-2.5 pr-7 rounded-lg bg-[var(--bg-input)] border border-[var(--border-strong)] text-[12px] font-medium text-[var(--text-primary)] outline-none focus:border-[var(--accent)] appearance-none cursor-pointer max-w-[180px]"
                  >
                    {groups.map((g) => (
                      <option key={g.id} value={g.id}>
                        {g.name}（{g.items.length}）
                      </option>
                    ))}
                  </select>
                  <ChevronDown className="w-3.5 h-3.5 text-[var(--text-secondary)] absolute right-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                </div>
                <button
                  type="button"
                  onClick={handleStartCreateNew}
                  className="h-[30px] px-2.5 rounded-lg bg-[var(--accent-text)] hover:opacity-90 text-[var(--surface-2)] text-[12px] font-medium inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>新建</span>
                </button>
              </div>
            ) : (
              <div className="flex items-center gap-2 min-w-0">
                <Layers className="w-4 h-4 text-[var(--accent-text)] shrink-0" />
                <span className="text-[12.5px] font-semibold text-[var(--text-primary)] truncate">
                  {selectedGroup.name}
                </span>
                <span className="text-[var(--text-muted)]">/</span>
                <span className="text-[12.5px] text-[var(--text-secondary)] truncate">
                  {isCreatingNew ? '新建业务需求测试' : activeScenario?.name || '场景详情'}
                </span>
              </div>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {latestRun && !isCreatingNew && (
              <div className="flex items-center bg-[var(--bg-input)] p-0.5 rounded-lg border border-[var(--border-subtle)]">
                <button
                  type="button"
                  onClick={() => setViewMode('setup')}
                  className={`px-2.5 h-[26px] rounded-md text-[12px] cursor-pointer transition-colors whitespace-nowrap ${
                    viewMode === 'setup'
                      ? 'bg-[var(--primary-container)] text-[var(--text-primary)] font-medium'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  需求与参数
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode('report')}
                  className={`px-2.5 h-[26px] rounded-md text-[12px] inline-flex items-center gap-1 cursor-pointer transition-colors whitespace-nowrap ${
                    viewMode === 'report'
                      ? 'bg-[var(--primary-container)] text-[var(--text-primary)] font-medium'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <span>{isRunningNow ? '正在执行' : '测试过程与报告'}</span>
                  {latestRun.screenshots.length > 0 && (
                    <span className="px-1 rounded bg-[var(--surface-3)] text-[10px] font-mono">
                      📸{latestRun.screenshots.length}
                    </span>
                  )}
                </button>
              </div>
            )}

            <button
              type="button"
              onClick={() => onJumpToConsole(selectedGroup.id)}
              className="h-[30px] px-2.5 rounded-lg bg-[var(--surface-3)] hover:bg-[var(--surface-hover)] border border-[var(--border-subtle)] text-[var(--text-primary)] text-[12px] inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <Terminal className="w-3.5 h-3.5" />
              <span>分组控制台</span>
            </button>
          </div>
        </div>

        {/* Warning if group has 0 services */}
        {groupMemberServices.length === 0 ? (
          <div className="flex-1 flex flex-col items-center justify-center p-8 text-center">
            <AlertTriangle className="w-8 h-8 text-[var(--warn-text)] mb-3" />
            <div className="text-sm font-semibold text-[var(--text-primary)] mb-1">
              分组「{selectedGroup.name}」内还没有添加服务
            </div>
            <p className="text-xs text-[var(--text-secondary)] max-w-md mb-4">
              请先把后端 API、管理端或 H5 前端等服务添加到当前分组，AI 才能自动读取组内服务目录与端口配置。
            </p>
            <button
              type="button"
              onClick={() => onAddServiceToGroup(selectedGroup.id)}
              className="px-4 h-8 rounded-lg bg-[var(--accent-text)] hover:opacity-90 text-[var(--surface-2)] text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              添加服务到此分组
            </button>
          </div>
        ) : viewMode === 'setup' || !latestRun ? (
          /* ================================================================
             VIEW 1: REQUIREMENT INPUT & AI PREFLIGHT READINESS WORKBENCH
             ================================================================ */
          <div className="flex-1 overflow-y-auto p-5 space-y-4">
            {/* Goal & Name Card */}
            <div className="rounded-xl bg-[var(--surface-2)] border border-[var(--border-subtle)] p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs font-semibold text-[var(--text-primary)] flex items-center gap-2">
                  <Sparkles className="w-4 h-4 text-[var(--accent-text)]" />
                  <span>让 AI 操作浏览器 · 已选 {selectedServiceIds.size} 个服务</span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {groupMemberServices.map((svc) => {
                    const rt = runtimes[svc.id];
                    const running = rt?.status === 'running';
                    return (
                      <label
                        key={svc.id}
                        className={`cursor-pointer px-2 py-0.5 rounded-full text-[10.5px] border inline-flex items-center gap-1 ${
                          running
                            ? 'bg-[var(--ok-container)] border-[var(--ok-text)]/35 text-[var(--ok-text)]'
                            : 'bg-[var(--surface-3)] border-[var(--border-subtle)] text-[var(--text-secondary)]'
                        }`}
                      >
                        <input type="checkbox" checked={selectedServiceIds.has(svc.id)}
                          onChange={() => toggleService(svc.id)} className="accent-[var(--accent)]" />
                        <span
                          className={`w-1.5 h-1.5 rounded-full ${
                            running ? 'bg-[var(--ok-text)]' : 'bg-[var(--text-muted)]'
                          }`}
                        />
                        {svc.name}
                        {(() => {
                          const isLive = rt?.status === 'running' || rt?.status === 'starting';
                          const shownPort =
                            (isLive ? rt?.detectedPort : undefined) ??
                            effectivePorts?.[svc.id] ??
                            svc.port;
                          return shownPort ? (
                            <span className="font-mono opacity-75">:{shownPort}</span>
                          ) : null;
                        })()}
                      </label>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-wrap items-end justify-between gap-2.5">
                <div className="flex-1 min-w-[200px]">
                  <label className="block text-[11.5px] text-[var(--text-secondary)] mb-1">
                    场景名称（留空可由 AI 自动提炼）
                  </label>
                  <input
                    disabled={analyzing}
                    value={draftName}
                    onChange={(e) => setDraftName(e.target.value)}
                    placeholder="例如：用户报名及权限范围控制"
                    className="w-full h-[32px] px-2.5 rounded-lg bg-[var(--bg-input)] border border-[var(--border-strong)] focus:border-[var(--accent)] text-[12.5px] text-[var(--text-primary)] outline-none"
                  />
                </div>
                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={saving || startingRun || analyzing || !draftGoal.trim()}
                    onClick={() =>
                      void persistCurrentScenario().then((s) => {
                        if (s) onShowToast('场景已保存到当前分组');
                      })
                    }
                    className="h-[32px] px-3 rounded-lg bg-[var(--surface-3)] hover:bg-[var(--surface-hover)] disabled:opacity-40 border border-[var(--border-subtle)] text-[12px] text-[var(--text-primary)] inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                  >
                    <Save className="w-3.5 h-3.5 shrink-0" />
                    <span>保存草稿</span>
                  </button>
                </div>
              </div>

              <div>
                <textarea
                  rows={4}
                  disabled={analyzing}
                  aria-label="测试需求"
                  value={draftGoal}
                  onChange={(e) => setDraftGoal(e.target.value)}
                  placeholder="直接用自然语言描述你想验证的跨端业务场景。例如：我想测试用户报名及权限范围控制的场景——先在管理端创建一个仅限内部员工报名的活动，再到 H5 端分别验证外部访客被拦截、内部员工报名成功，并在管理端核对报名名单。"
                  className="w-full min-h-[92px] p-3 rounded-lg bg-[var(--bg-input)] border border-[var(--border-strong)] focus:border-[var(--accent)] text-[12.5px] text-[var(--text-primary)] leading-relaxed outline-none resize-y"
                />
                {!draftGoal.trim() && (
                  <div className="flex flex-wrap items-center gap-1.5 mt-2">
                    <span className="text-[11px] text-[var(--text-secondary)]">快捷示例：</span>
                    {[
                      '测试用户报名及权限范围控制：管理端建内部活动 → H5 校验访客拦截与员工报名成功',
                      '检查组内各前端页面能否正常打开、核心列表接口无 500 报错并留存首屏截图',
                    ].map((sample) => (
                      <button
                        key={sample}
                        type="button"
                        onClick={() => setDraftGoal(sample)}
                        className="px-2 py-0.5 rounded-md bg-[var(--surface-3)] hover:bg-[var(--surface-hover)] border border-[var(--border-subtle)] text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                      >
                        {sample.slice(0, 28)}...
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <label className="block space-y-1.5 text-xs text-[var(--text-primary)]">
                <span>我的测试数据 <span className="text-[var(--text-secondary)]">· 会交给 AI 并随场景保存，请勿粘贴密码或令牌</span></span>
                <textarea
                  rows={3}
                  aria-label="我的测试数据"
                  disabled={analyzing}
                  value={testData}
                  onChange={e => setTestData(e.target.value)}
                  placeholder="粘贴文本或 JSON，例如订单号 A1024、测试用户 test01、商品 SKU-88、购买数量 2"
                  className="block w-full px-3 py-2 rounded-lg bg-[var(--bg-input)] border border-[var(--border-strong)] focus:border-[var(--accent)] text-[12.5px] text-[var(--text-primary)] leading-relaxed outline-none resize-y"
                />
              </label>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <label className="inline-flex items-center gap-2 text-xs text-[var(--text-primary)] cursor-pointer">
                  <input type="checkbox" checked={headed} onChange={(e) => setHeaded(e.target.checked)} className="accent-[var(--accent)]" />
                  <Eye className="w-4 h-4 text-[var(--accent-text)]" />
                  显示浏览器窗口
                </label>
                <div className="flex flex-wrap items-center gap-2">
                  {!aiCliLabel && (
                    <button type="button" onClick={onOpenAiCliSettings} className="text-xs text-[var(--warn-text)] cursor-pointer">
                      检查 AI CLI 配置
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={launchDisabled}
                    onClick={() => void handlePreflight()}
                    className="h-9 px-4 rounded-lg border border-[var(--accent-ring)] bg-[var(--primary-container)] hover:bg-[var(--accent-soft)] disabled:opacity-50 text-[var(--on-primary-container)] text-xs inline-flex items-center gap-2 cursor-pointer"
                  >
                    <Sparkles className="w-4 h-4" />
                    {analyzing ? '分析中…' : draftPreflight ? '重新生成测试建议' : 'AI 生成参数、入口与预期'}
                  </button>
                  <button
                    type="button"
                    disabled={launchDisabled}
                    onClick={() => void handleLaunchRun('ai')}
                    className="h-9 px-4 rounded-lg bg-[var(--accent-text)] hover:opacity-90 disabled:opacity-45 text-[var(--surface-2)] text-xs font-semibold inline-flex items-center gap-2 cursor-pointer"
                  >
                    {startingRun ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4 fill-current" />}
                    AI 直接操作浏览器
                  </button>
                </div>
              </div>
              {analysis.progress && (
                <ScenarioAnalysisProgress progress={analysis.progress} onCancel={analysis.cancel} />
              )}
              <p className="text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                AI 会根据需求和测试数据填写下方建议。你可以修改后再运行，也可以直接运行。
                <br />
                运行时会启动所选服务并提交真实请求。请使用测试账号，页面和错误信息会交给 AI CLI 分析。录制的登录态仅用于 Playwright。
              </p>
            </div>

            {/* Preflight Results Cards (① Services, ② Connectivity, ③ Inputs) */}
            {draftPreflight && (
              <div className="space-y-4">
                {/* Summary Strip */}
                <div className="px-4 py-2.5 rounded-xl bg-[var(--primary-container)] border border-[var(--accent-ring)] flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="text-[var(--text-primary)] leading-relaxed">
                    <strong className="text-[var(--text-primary)] font-semibold mr-1.5">本次要验证的内容</strong>
                    {draftPreflight.summary}
                  </div>
                  {draftPreflight.cliUsed && (
                    <span className="px-2 py-0.5 rounded bg-[var(--surface-3)] text-[10.5px] font-mono text-[var(--text-secondary)]">
                      {draftPreflight.cliUsed}
                    </span>
                  )}
                </div>

                {/* Bi-Directional Source Audit Warning Banner */}
                {draftPreflight.sourceVerification?.status === 'frontend_missing_ui' && (
                  <div className="p-3.5 rounded-xl bg-[var(--warn-container)] border border-[var(--warn-text)]/35 flex flex-wrap items-center justify-between gap-3 text-xs">
                    <div className="space-y-1 flex-1 min-w-0">
                      <div className="font-semibold text-[var(--warn-text)] flex items-center gap-1.5">
                        <AlertTriangle className="w-4 h-4 shrink-0" />
                        <span>前端未找到对应页面/接口调用（请确认分支或服务归属）</span>
                      </div>
                      <div className="text-[11.5px] text-[var(--text-primary)] leading-relaxed">
                        {draftPreflight.sourceVerification.warningMessage}
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={launchDisabled}
                      onClick={() => void handleLaunchRun('api_only')}
                      className="h-8 px-3.5 rounded-lg bg-[var(--surface-1)] hover:bg-[var(--surface-hover)] border border-[var(--border-strong)] text-[var(--warn-text)] text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer shrink-0"
                    >
                      <Code2 className="w-3.5 h-3.5" />
                      降级运行纯接口测试
                    </button>
                  </div>
                )}

                {/* Card ①: Needed Services & Live Status */}
                <div className="rounded-xl bg-[var(--surface-2)] border border-[var(--border-subtle)] p-4 space-y-3">
                  <div className="text-xs font-semibold text-[var(--text-primary)] flex items-center justify-between">
                    <span>建议参与测试的服务</span>
                    <span className="text-[11px] font-normal text-[var(--text-secondary)]">
                      已勾选 {selectedServiceIds.size} / {draftPreflight.services.length} 个服务
                    </span>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                    {draftPreflight.services.map((sp) => {
                      const liveRt = runtimes[sp.serviceId];
                      const isLive = liveRt?.status === 'running';
                      const checked = selectedServiceIds.has(sp.serviceId);
                      const port = liveRt?.detectedPort || sp.activePort;

                      return (
                        <label
                          key={sp.serviceId}
                          className={`p-3 rounded-lg border flex items-start gap-2.5 cursor-pointer transition-colors ${
                            checked
                              ? 'bg-[var(--surface-1)] border-[var(--accent-ring)]'
                              : 'bg-[var(--surface-1)] border-[var(--border-subtle)] opacity-65'
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleService(sp.serviceId)}
                            className="mt-0.5 accent-[var(--accent)] cursor-pointer"
                          />
                          <div className="flex-1 min-w-0">
                            <div className="flex flex-wrap items-center justify-between gap-1.5">
                              <span className="text-xs font-semibold text-[var(--text-primary)] truncate">
                                {sp.serviceName}
                                {port ? (
                                  <span className="ml-1 font-mono text-[11px] text-[var(--accent-text)]">
                                    :{port}
                                  </span>
                                ) : null}
                              </span>
                              {isLive ? (
                                <span className="px-1.5 py-[1px] rounded bg-[var(--ok-container)] text-[var(--ok-text)] text-[10px] font-medium">
                                  ✓ 已在运行（直接复用）
                                </span>
                              ) : checked ? (
                                <span className="px-1.5 py-[1px] rounded bg-[var(--warn-container)] text-[var(--warn-text)] text-[10px] font-medium">
                                  ⚡ 待按序拉起 (#{sp.startOrder || 1})
                                </span>
                              ) : (
                                <span className="px-1.5 py-[1px] rounded bg-[var(--surface-3)] text-[var(--text-secondary)] text-[10px]">
                                  — 本次跳过
                                </span>
                              )}
                            </div>
                            <div className="text-[11px] text-[var(--text-secondary)] mt-1 leading-relaxed">
                              {sp.reason}
                            </div>
                          </div>
                        </label>
                      );
                    })}
                  </div>
                </div>

                {/* Card ②: Service Connectivity & Env Self-Check */}
                {draftPreflight.connectivityChecks.length > 0 && (
                  <div className="rounded-xl bg-[var(--surface-2)] border border-[var(--border-subtle)] p-4 space-y-2.5">
                    <div className="text-xs font-semibold text-[var(--text-primary)]">
                      端口与代理配置检查
                    </div>
                    <div className="space-y-2">
                      {draftPreflight.connectivityChecks.map((chk: GroupScenarioConnectivityCheck) => (
                        <div
                          key={chk.id}
                          className={`p-3 rounded-lg border text-xs flex flex-wrap items-start justify-between gap-3 ${
                            chk.status === 'warn'
                              ? 'bg-[var(--warn-container)] border-[var(--warn-text)]/35'
                              : chk.status === 'error'
                                ? 'bg-[var(--err-container)] border-[var(--err-text)]/35'
                                : 'bg-[var(--ok-container)] border-[var(--ok-text)]/35'
                          }`}
                        >
                          <div className="space-y-0.5 min-w-0 flex-1">
                            <div className="font-medium text-[var(--text-primary)] flex items-center gap-1.5">
                              {chk.status === 'ok' ? (
                                <CheckCircle2 className="w-3.5 h-3.5 text-[var(--ok-text)] shrink-0" />
                              ) : (
                                <AlertTriangle className="w-3.5 h-3.5 text-[var(--warn-text)] shrink-0" />
                              )}
                              <span>{chk.title}</span>
                            </div>
                            <div className="text-[11px] text-[var(--text-secondary)] pl-5">{chk.detail}</div>
                          </div>

                          {chk.suggestedEnvOverride && (
                            <label className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-[var(--bg-input)] border border-[var(--border-strong)] text-[11px] text-[var(--warn-text)] cursor-pointer shrink-0">
                              <input
                                type="checkbox"
                                checked={overrideToggleMap[chk.id] !== false}
                                onChange={(e) =>
                                  setOverrideToggleMap((prev) => ({
                                    ...prev,
                                    [chk.id]: e.target.checked,
                                  }))
                                }
                                className="accent-[var(--accent)]"
                              />
                              <span className="font-mono">
                                临时覆盖 {chk.suggestedEnvOverride.key}={chk.suggestedEnvOverride.value}
                              </span>
                            </label>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Execution Entry, Expected Outcome & Runtime Options Card (Always Accessible) */}
            <fieldset disabled={analyzing} className="min-w-0 rounded-xl bg-[var(--surface-2)] border border-[var(--border-subtle)] p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--text-primary)]">
                <strong>所需参数、入口与预期结果</strong>
                {draftPreflight && (
                  <button type="button" className="cursor-pointer text-[var(--accent-text)] hover:underline"
                    onClick={() => applySuggestions(draftPreflight, true)}>
                    恢复 AI 建议
                  </button>
                )}
              </div>
              {draftPreflight && (
                <p className="text-[11.5px] text-[var(--text-secondary)]">
                  {draftPreflight.inputs.length
                    ? '带 * 的参数必填。固定值随场景保存。临时参数只保存模板，每次运行生成新编号，结束后释放。请勿输入密码或令牌。'
                    : '本次分析没有建议额外参数。'}
                </p>
              )}
              {draftPreflight && draftPreflight.inputs.length > 0 && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pb-2 border-b border-[var(--border-subtle)]">
                  {draftPreflight.inputs.map((inp) => (
                    <div key={inp.key} className="space-y-1">
                      <div className="flex items-center justify-between gap-1 text-[11px] font-medium text-[var(--text-primary)]">
                        <span>{inp.label}{inp.required && <span className="text-[var(--err-text)] ml-1">*</span>}</span>
                        <label className="flex items-center gap-1 text-[var(--accent-text)] cursor-pointer">
                          <input type="checkbox" className="accent-[var(--accent)]"
                            checked={(inputValues[inp.key] ?? '').includes('{{runId}}')}
                            onChange={e => {
                              const enabled = e.target.checked;
                              setInputValues(prev => {
                                const value = prev[inp.key] || '';
                                return { ...prev, [inp.key]: enabled
                                  ? value + '{{runId}}'
                                  : value.replaceAll('{{runId}}', '') };
                              });
                            }} />
                          每轮生成
                        </label>
                      </div>
                      <input
                        aria-label={inp.label}
                        aria-required={inp.required}
                        value={inputValues[inp.key] ?? ''}
                        onChange={(e) =>
                          setInputValues((prev) => ({ ...prev, [inp.key]: e.target.value }))
                        }
                        placeholder={inp.defaultValue || inp.description || '请输入...'}
                        className="w-full h-8 px-2.5 rounded-lg bg-[var(--bg-input)] border border-[var(--border-strong)] focus:border-[var(--accent)] text-xs text-[var(--text-primary)] outline-none"
                      />
                      {inp.description && (
                        <div className="text-[10.5px] text-[var(--text-secondary)]">{inp.description}</div>
                      )}
                    </div>
                  ))}
                </div>
              )}

              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div className="space-y-1">
                  <label className="block text-[11px] font-medium text-[var(--text-primary)]">
                    测试入口服务（可手动指定）
                  </label>
                  <select
                    aria-label="测试入口服务"
                    value={draftStartServiceId}
                    onChange={(e) => {
                      const id = e.target.value;
                      setDraftStartServiceId(id);
                      if (id) setSelectedServiceIds(prev => new Set(prev).add(id));
                    }}
                    className="w-full h-8 px-2.5 rounded-lg bg-[var(--bg-input)] border border-[var(--border-strong)] focus:border-[var(--accent)] text-xs text-[var(--text-primary)] outline-none cursor-pointer"
                  >
                    <option value="">自动选择入口</option>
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
                <div className="space-y-1">
                  <label className="block text-[11px] font-medium text-[var(--text-primary)]">
                    入口路径
                  </label>
                  <input
                    aria-label="入口路径"
                    value={draftStartUrl}
                    onChange={(e) => setDraftStartUrl(e.target.value)}
                    placeholder="/"
                    className="w-full h-8 px-2.5 rounded-lg bg-[var(--bg-input)] border border-[var(--border-strong)] focus:border-[var(--accent)] text-xs text-[var(--text-primary)] font-mono outline-none"
                  />
                </div>
                <div className="space-y-1">
                  <label className="block text-[11px] font-medium text-[var(--text-primary)]">
                    验证类型
                  </label>
                  <select
                    aria-label="验证类型"
                    value={draftExpectedOutcome}
                    onChange={(e) =>
                      setDraftExpectedOutcome(
                        (e.target.value || '') as '' | GroupScenarioExpectedOutcome
                      )
                    }
                    className="w-full h-8 px-2.5 rounded-lg bg-[var(--bg-input)] border border-[var(--border-strong)] focus:border-[var(--accent)] text-xs text-[var(--text-primary)] outline-none cursor-pointer"
                  >
                    <option value="">自动识别（默认要求正向跑通且离开登录页）</option>
                    <option value="positive">正向业务闭环（终态禁留登录墙 + 禁 5xx/异常）</option>
                    <option value="auth_denial">权限拦截 / 登录拒绝验证（允许停留在登录墙/403）</option>
                    <option value="fault_injection">故障注入 / 异常降级验证（允许预期的 5xx）</option>
                  </select>
                </div>
              </div>

              <label className="block space-y-1 text-[11px] font-medium text-[var(--text-primary)]">
                <span>预期结果 · 可手动修改，运行时按此验证</span>
                <textarea
                  aria-label="预期结果"
                  rows={3}
                  value={expectedResult}
                  onChange={e => setExpectedResult(e.target.value)}
                  placeholder="例如：提交后页面显示支付成功，订单列表中该订单状态变为已支付。"
                  className="block w-full px-3 py-2 rounded-lg bg-[var(--bg-input)] border border-[var(--border-strong)] focus:border-[var(--accent)] text-xs leading-relaxed outline-none resize-y"
                />
              </label>
              <div className="pt-2 border-t border-[var(--border-subtle)] flex flex-wrap items-center gap-5 text-xs text-[var(--text-secondary)]">
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={stopAfterRun}
                    onChange={(e) => setStopAfterRun(e.target.checked)}
                    className="accent-[var(--accent)]"
                  />
                  <span>测试完成后自动关闭本次新拉起的服务</span>
                </label>
              </div>
            </fieldset>

            {/* Feature 1 + 2 + 3: Group Shared Account Vault, Custom Scenario Secret Params & Manual Auth Capture */}
            <ScenarioAuthVaultCard
              group={selectedGroup}
              groupMemberServices={groupMemberServices}
              effectivePorts={effectivePorts}
              defaultServiceId={draftStartServiceId || draftPreflight?.suggestedStartServiceId}
              customParams={customParams}
              onChangeCustomParams={setCustomParams}
              onSaveGroupParams={onSaveGroupScenarioParams}
              onShowToast={onShowToast}
            />

            {/* Optional Saved Playwright Deterministic Script Drawer */}
            {(draftPlaywrightSpec.trim() || activeScenario?.playwrightSpec) && (
              <div className="rounded-xl bg-[var(--surface-2)] border border-[var(--accent-ring)] p-4 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => setShowSpecEditor((v) => !v)}
                    className="text-xs font-semibold text-[var(--accent-text)] inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <Code2 className="w-4 h-4" />
                    <span>
                      已固化的 Playwright 确定性测试脚本 (.spec.mjs · 0 Token 回归)
                    </span>
                    {showSpecEditor ? (
                      <ChevronDown className="w-3.5 h-3.5" />
                    ) : (
                      <ChevronRight className="w-3.5 h-3.5" />
                    )}
                  </button>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={launchDisabled}
                      onClick={() =>
                        void handleLaunchRun(
                          'playwright_replay',
                          draftPlaywrightSpec.trim() || activeScenario?.playwrightSpec
                        )
                      }
                      className="h-7 px-3 rounded-lg bg-[var(--primary-container)] hover:bg-[var(--accent-ring)] border border-[var(--accent-ring)] text-[var(--accent-text)] text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Zap className="w-3 h-3 text-[var(--accent-text)]" />
                      直接跑此脚本
                    </button>
                  </div>
                </div>
                {showSpecEditor && (
                  <textarea
                    rows={12}
                    value={draftPlaywrightSpec}
                    onChange={(e) => setDraftPlaywrightSpec(e.target.value)}
                    spellCheck={false}
                    className="w-full p-3 rounded-lg bg-[var(--log-bg)] border border-[var(--border-strong)] focus:border-[var(--accent)] font-mono text-[11px] text-[var(--text-primary)] leading-relaxed outline-none resize-y"
                  />
                )}
              </div>
            )}

            {/* Launch Action Footer */}
            <div className="rounded-xl bg-[var(--surface-2)] border border-[var(--border-subtle)] p-4 flex flex-wrap items-center justify-between gap-3">
              <div className="text-[11.5px] text-[var(--text-secondary)]">
                回放执行已保存的断言。修改预期后，请重新生成脚本或让 AI 直接操作浏览器。
              </div>
              <div className="flex flex-wrap items-center gap-2.5">
                {(draftPlaywrightSpec.trim() || activeScenario?.playwrightSpec) && (
                  <button
                    type="button"
                    disabled={launchDisabled}
                    onClick={() =>
                      void handleLaunchRun(
                        'playwright_replay',
                        draftPlaywrightSpec.trim() || activeScenario?.playwrightSpec
                      )
                    }
                    className="h-9 px-4 rounded-lg bg-[var(--primary-container)] hover:bg-[var(--accent-ring)] disabled:opacity-45 border border-[var(--accent-ring)] text-[var(--accent-text)] text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <Zap className="w-3.5 h-3.5 text-[var(--accent-text)]" />
                    Playwright 脚本回归 (0 Token)
                  </button>
                )}
                {activeScenario?.frozenActions && activeScenario.frozenActions.length > 0 && (
                  <button
                    type="button"
                    disabled={launchDisabled}
                    onClick={() => void handleLaunchRun('frozen_replay')}
                    className="h-9 px-3.5 rounded-lg bg-[var(--primary-container)] hover:bg-[var(--accent-ring)] disabled:opacity-45 border border-[var(--accent-ring)] text-[var(--accent-text)] text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <Zap className="w-3.5 h-3.5 text-[var(--accent-text)]" />
                    CDP 固化回放 ({activeScenario.frozenActions.length}步)
                  </button>
                )}
                <button
                  type="button"
                  disabled={launchDisabled}
                  onClick={() => void handleLaunchRun('api_only')}
                  title="不打开浏览器等待页面元素，直接针对组内后端真实 HTTP 接口执行契约测试与断言"
                  className="h-9 px-3.5 rounded-lg bg-[var(--surface-1)] hover:bg-[var(--surface-hover)] border border-[var(--border-strong)] disabled:opacity-45 text-[var(--text-primary)] text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Code2 className="w-3.5 h-3.5 text-[var(--accent-text)]" />
                  纯接口测试
                </button>
                <button
                  type="button"
                  disabled={launchDisabled}
                  onClick={() => void handleLaunchRun('playwright_ai')}
                  className="h-9 px-4 rounded-lg bg-[var(--surface-3)] hover:bg-[var(--surface-hover)] border border-[var(--border-strong)] disabled:opacity-45 text-[var(--text-primary)] text-xs font-medium inline-flex items-center gap-2 cursor-pointer"
                >
                  {startingRun ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      正在启动测试...
                    </>
                  ) : (
                    <>
                      <Rocket className="w-4 h-4" />
                      生成并运行 Playwright 脚本
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>
        ) : (
          /* ================================================================
             VIEW 2 & 3: LIVE EXECUTION + SCREENSHOT GALLERY + PASS/FAIL REPORT
             ================================================================ */
          <div key={latestRun.runId} className="flex-1 overflow-y-auto p-5 space-y-4">
            {/* Verdict / Live Progress Banner */}
            {latestRun.status === 'running' ? (
              <div className="rounded-xl bg-[var(--primary-container)] border border-[var(--accent-ring)] p-4 flex flex-wrap items-center justify-between gap-3">
                <div className="space-y-1.5 min-w-0 flex-1">
                  <div className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
                    <Loader2 className="w-4 h-4 text-[var(--accent-text)] animate-spin shrink-0" />
                    <span>{latestRun.phaseLabel || '正在执行跨服务全链路测试...'}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {latestRun.activeServices.map((ep) => (
                      <span
                        key={ep.serviceId}
                        className="px-2 py-0.5 rounded bg-[var(--surface-3)] text-[11px] text-[var(--text-primary)] font-mono"
                      >
                        ✓ {ep.serviceName} {ep.baseUrl || ''}
                      </span>
                    ))}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    void api.cancelGroupScenarioRun(selectedGroup.id, latestRun.runId)
                  }
                  className="h-8 px-3.5 rounded-lg bg-[var(--err-container)] hover:bg-[var(--err-text)]/20 border border-[var(--err-text)]/35 text-[var(--err-text)] text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Square className="w-3 h-3 fill-current" />
                  终止本次测试
                </button>
              </div>
            ) : latestRun.status === 'passed' ? (
              <div className="rounded-xl bg-[var(--ok-container)] border border-[var(--ok-text)]/35 p-4 space-y-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1 flex-1 min-w-0">
                    <div className="flex items-center gap-2 text-sm font-semibold text-[var(--ok-text)]">
                      <CheckCircle2 className="w-5 h-5 text-[var(--ok-text)] shrink-0" />
                      <span>
                        全链路需求验收通过（耗时 {formatDuration(latestRun.durationMs)} · 留存{' '}
                        {latestRun.screenshots.length} 张真实界面截图）
                      </span>
                    </div>
                    <p className="text-xs text-[var(--ok-text)] leading-relaxed pl-7">
                      {latestRun.summary || `场景「${latestRun.scenarioName}」全部业务节点验证通过。`}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <button
                      type="button"
                      disabled={exportingReport}
                      onClick={() => void handleExportHtmlReport(latestRun)}
                      title="导出单文件离线 HTML 验收报告（内嵌全部真实浏览器截图，可直接发送给产品/测试/客户双击打开）"
                      className="h-8 px-3 rounded-lg bg-[var(--primary-container)] hover:bg-[var(--accent-ring)] disabled:opacity-50 border border-[var(--accent-ring)] text-[var(--accent-text)] text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      {exportingReport ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Download className="w-3.5 h-3.5 text-[var(--accent-text)]" />
                      )}
                      {exportingReport ? '正在打包截图...' : '导出图文报告 (.html)'}
                    </button>
                    {latestRun.playwrightSpec &&
                      latestRun.playwrightSpec.trim() !==
                        (activeScenario?.playwrightSpec || '').trim() && (
                        <button
                          type="button"
                          onClick={() =>
                            void handleSavePlaywrightSpecFromRun(latestRun.playwrightSpec)
                          }
                          className="h-8 px-3 rounded-lg bg-[var(--primary-container)] hover:bg-[var(--accent-ring)] border border-[var(--accent-ring)] text-[var(--accent-text)] text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                        >
                          <BookmarkCheck className="w-3.5 h-3.5 text-[var(--accent-text)]" />
                          {activeScenario?.playwrightSpec
                            ? '更新 Playwright 回归脚本'
                            : '固化 Playwright 脚本（0 Token 回归）'}
                        </button>
                      )}
                    {latestRun.recordedActions.length > 0 &&
                      JSON.stringify(latestRun.recordedActions) !==
                        JSON.stringify(activeScenario?.frozenActions || []) && (
                        <button
                          type="button"
                          onClick={() => void handleFreezeRunActions()}
                          className="h-8 px-3 rounded-lg bg-[var(--primary-container)] hover:bg-[var(--accent-ring)] border border-[var(--accent-ring)] text-[var(--accent-text)] text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                        >
                          <BookmarkCheck className="w-3.5 h-3.5 text-[var(--accent-text)]" />
                          {activeScenario?.frozenActions?.length
                            ? `更新固化链路 (${latestRun.recordedActions.length}步)`
                            : `固化此链路（下次一键回归）`}
                        </button>
                      )}
                    {(latestRun.playwrightSpec || activeScenario?.playwrightSpec) && (
                      <button
                        type="button"
                        onClick={() =>
                          void handleLaunchRun(
                            'playwright_replay',
                            latestRun.playwrightSpec || activeScenario?.playwrightSpec
                          )
                        }
                        className="h-8 px-3 rounded-lg bg-[var(--surface-3)] hover:bg-[var(--surface-hover)] border border-[var(--border-strong)] text-[var(--text-primary)] text-xs inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <Zap className="w-3.5 h-3.5 text-[var(--accent-text)]" />
                        0-Token 回归
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={launchDisabled}
                      onClick={retryLastRun}
                      className="h-8 px-3 rounded-lg bg-[var(--accent-text)] hover:opacity-90 text-[var(--surface-2)] text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <Play className="w-3.5 h-3.5 fill-current" />
                      按原方式重测
                    </button>
                  </div>
                </div>
              </div>
            ) : (
              /* FAILURE VERDICT & FULL ROOT-CAUSE ATTRIBUTION CARD (ARTBOARD ④) */
              <div className="rounded-xl bg-[var(--err-container)] border border-[var(--err-text)]/35 p-4 space-y-3.5">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1 flex-1 min-w-0">
                    <div className="flex items-center gap-2 text-sm font-semibold text-[var(--err-text)]">
                      <XCircle className="w-5 h-5 text-[var(--err-text)] shrink-0" />
                      <span>
                        {latestRun.status === 'cancelled' ? '测试已手动终止' : '场景测试未通过'}：
                        {latestRun.failureReason || latestRun.error || '断言未满足'}
                      </span>
                    </div>
                    <div className="text-[11px] text-[var(--err-text)] pl-7">
                      耗时 {formatDuration(latestRun.durationMs)} · 截图 {latestRun.screenshots.length} 张 · 网络异常 {latestRun.browserNetworkErrors.length} 条 · 服务异常 {latestRun.correlatedBackendErrors.length} 条
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <button
                      type="button"
                      disabled={exportingReport}
                      onClick={() => void handleExportHtmlReport(latestRun)}
                      title="导出单文件离线 HTML 故障验收报告（内嵌失败瞬间截图与后端异常堆栈）"
                      className="h-8 px-3 rounded-lg bg-[var(--primary-container)] hover:bg-[var(--accent-ring)] disabled:opacity-50 border border-[var(--accent-ring)] text-[var(--accent-text)] text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      {exportingReport ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Download className="w-3.5 h-3.5 text-[var(--accent-text)]" />
                      )}
                      {exportingReport ? '正在打包截图...' : '导出图文报告 (.html)'}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleCopyFailureBundle(latestRun)}
                      className="h-8 px-3 rounded-lg bg-[var(--err-text)] hover:opacity-90 text-[var(--surface-2)] text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer shadow"
                    >
                      <Copy className="w-3.5 h-3.5" />
                      复制完整故障包给 AI 修复
                    </button>
                    <button
                      type="button"
                      disabled={launchDisabled}
                      onClick={retryLastRun}
                      className="h-8 px-3 rounded-lg bg-[var(--surface-3)] hover:bg-[var(--surface-hover)] border border-[var(--border-strong)] text-[var(--text-primary)] text-xs inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      按原方式重测
                    </button>
                  </div>
                </div>

                {/* Expected vs Actual Side-by-Side */}
                {(latestRun.expectedBehavior || latestRun.actualBehavior) && (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 pt-1">
                    <div className="p-3 rounded-lg bg-[var(--surface-1)] border border-[var(--ok-text)]/35">
                      <div className="text-[10.5px] font-semibold text-[var(--ok-text)] mb-1">
                        预期业务表现 (Expected)
                      </div>
                      <div className="text-xs text-[var(--text-primary)] leading-relaxed">
                        {latestRun.expectedBehavior || `满足需求：${latestRun.goal}`}
                      </div>
                    </div>
                    <div className="p-3 rounded-lg bg-[var(--surface-1)] border border-[var(--err-text)]/35">
                      <div className="text-[10.5px] font-semibold text-[var(--err-text)] mb-1">
                        实际发生现象 (Actual)
                      </div>
                      <div className="text-xs text-[var(--err-text)] leading-relaxed">
                        {latestRun.actualBehavior || latestRun.failureReason}
                      </div>
                    </div>
                  </div>
                )}

                {/* AI Cross-End Root Cause Conclusion */}
                {latestRun.rootCauseAnalysis && (
                  <div className="p-3 rounded-lg bg-[var(--surface-1)] border border-[var(--border-strong)] space-y-1">
                    <div className="text-[11px] font-semibold text-[var(--warn-text)] flex items-center gap-1.5">
                      <Sparkles className="w-3.5 h-3.5" />
                      <span>原因分析 · 请结合现场证据核对</span>
                    </div>
                    <pre className="text-xs text-[var(--text-primary)] whitespace-pre-wrap font-sans leading-relaxed">
                      {latestRun.rootCauseAnalysis}
                    </pre>
                  </div>
                )}

                {/* First-Hand Cross-End Evidence Digest (Network Anomalies + HTML Head + Runtime Entry Truth) */}
                {latestRun.diagnosisBundle &&
                  (latestRun.diagnosisBundle.networkAnomalies.length > 0 ||
                    Boolean(latestRun.diagnosisBundle.pageHtmlDigest?.headHtml)) && (
                    <details className="p-3 rounded-lg bg-[var(--surface-1)] border border-[var(--border-subtle)] text-xs space-y-2">
                      <summary className="cursor-pointer font-medium text-[var(--text-primary)]">
                        现场一手证据：Network 异常 ({latestRun.diagnosisBundle.networkAnomalies.length}) · 页面 HTML 摘要 · 服务真实入口
                      </summary>
                      {latestRun.diagnosisBundle.serviceRuntimeTruth.length > 0 && (
                        <div className="text-[11px] text-[var(--text-secondary)] font-mono space-y-0.5">
                          {latestRun.diagnosisBundle.serviceRuntimeTruth.map((st) => (
                            <div key={st.serviceId}>
                              [{st.serviceName}] configured=:{st.configuredPort ?? '-'} actual=:{st.actualPort ?? '-'} entry={st.entryUrl || '-'}
                            </div>
                          ))}
                        </div>
                      )}
                      {latestRun.diagnosisBundle.networkAnomalies.length > 0 && (
                        <div className="text-[11px] text-[var(--err-text)] font-mono space-y-0.5">
                          {latestRun.diagnosisBundle.networkAnomalies.slice(0, 8).map((a, idx) => (
                            <div key={`${a.url}-${idx}`} className="break-all">
                              [{a.reason}] {a.status ?? a.errorText ?? ''} {a.url} ({a.contentType || 'n/a'})
                            </div>
                          ))}
                        </div>
                      )}
                      {latestRun.diagnosisBundle.pageHtmlDigest?.headHtml && (
                        <pre className="p-2 rounded bg-[var(--log-bg)] border border-[var(--border-subtle)] text-[10.5px] font-mono text-[var(--text-secondary)] whitespace-pre-wrap break-all max-h-40 overflow-y-auto">
                          {latestRun.diagnosisBundle.pageHtmlDigest.headHtml}
                        </pre>
                      )}
                    </details>
                  )}
              </div>
            )}

            {latestRun.status !== 'failed' && latestRun.expectedBehavior && (
              <div className="whitespace-pre-wrap text-xs text-[var(--text-secondary)]">
                预期结果 · {latestRun.expectedBehavior}
              </div>
            )}
            {showBrowserActivity && (
              <ScenarioBrowserActivity run={latestRun} onPreview={setLightboxShot} />
            )}
            <details open={!showBrowserActivity} className="rounded-xl bg-[var(--surface-2)] border border-[var(--border-subtle)] p-4 space-y-3">
              <summary className="cursor-pointer text-xs text-[var(--text-primary)]">
                查看全部截图（{latestRun.screenshots.length}） · 按操作时间排列
              </summary>
              {latestRun.screenshots.length === 0 ? (
                <div className="py-8 rounded-lg bg-[var(--bg-input)] border border-dashed border-[var(--border-subtle)] text-center text-xs text-[var(--text-secondary)]">
                  {latestRun.status === 'running'
                    ? '正在等待首个页面加载完成后自动截取真实界面画面...'
                    : '本次运行未生成界面截图（可能在服务启动准备阶段即已中断）'}
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
                  {latestRun.screenshots.map((shot, idx) => (
                    <div
                      key={`${shot.url}-${idx}`}
                      onClick={() => setLightboxShot(shot)}
                      className="group rounded-xl overflow-hidden bg-[var(--surface-1)] border border-[var(--border-strong)] hover:border-[var(--accent-ring)] cursor-pointer transition-all shadow-md"
                    >
                      {/* Browser Chrome Top Bar */}
                      <div className="px-3 py-1.5 bg-[var(--surface-3)] border-b border-[var(--border-subtle)] flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="w-2 h-2 rounded-full bg-[var(--err-text)]" />
                          <span className="w-2 h-2 rounded-full bg-[var(--warn-text)]" />
                          <span className="w-2 h-2 rounded-full bg-[var(--ok-text)]" />
                          <span className="ml-1.5 text-[10.5px] font-mono text-[var(--text-secondary)] truncate">
                            {shot.pageUrl || 'about:blank'}
                          </span>
                        </div>
                        <Maximize2 className="w-3 h-3 text-[var(--text-secondary)] group-hover:text-[var(--text-primary)] shrink-0" />
                      </div>
                      <div className="aspect-[16/10] bg-[var(--surface-0)] overflow-hidden relative">
                        <img
                          src={shot.url}
                          alt={shot.label}
                          className="w-full h-full object-contain"
                          loading="lazy"
                        />
                      </div>
                      <div className="px-3 py-2 flex items-center justify-between gap-2 bg-[var(--surface-1)]">
                        <span className="text-xs font-medium text-[var(--text-primary)] truncate">
                          #{idx + 1} · {shot.label}
                        </span>
                        <span className="text-[10.5px] font-mono text-[var(--text-secondary)] shrink-0">
                          {new Date(shot.ts).toLocaleTimeString()}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </details>

            {/* Checkpoints + Correlated Multi-Service Errors Split */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              {/* Checkpoints Timeline */}
              <div className="rounded-xl bg-[var(--surface-2)] border border-[var(--border-subtle)] p-4 space-y-2.5">
                <div className="text-xs font-semibold text-[var(--text-primary)]">
                  业务验收节点明细 ({latestRun.checkpoints.length})
                </div>
                <div className="space-y-2">
                  {latestRun.checkpoints.map((cp, i) => (
                    <div
                      key={cp.id}
                      className={`p-3 rounded-lg border text-xs ${
                        cp.status === 'failed'
                          ? 'bg-[var(--err-container)] border-[var(--err-text)]/35'
                          : cp.status === 'running'
                            ? 'bg-[var(--primary-container)] border-[var(--accent-ring)]'
                            : 'bg-[var(--bg-input)] border-[var(--border-subtle)]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="font-medium text-[var(--text-primary)] flex items-center gap-1.5 min-w-0">
                          {cp.status === 'passed' ? (
                            <CheckCircle2 className="w-3.5 h-3.5 text-[var(--ok-text)] shrink-0" />
                          ) : cp.status === 'failed' ? (
                            <XCircle className="w-3.5 h-3.5 text-[var(--err-text)] shrink-0" />
                          ) : (
                            <Loader2 className="w-3.5 h-3.5 text-[var(--accent-text)] animate-spin shrink-0" />
                          )}
                          <span className="truncate">
                            {i + 1}. {cp.title}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          {cp.serviceName && (
                            <span className="px-1.5 py-[1px] rounded bg-[var(--surface-3)] text-[10px] text-[var(--text-secondary)]">
                              {cp.serviceName}
                            </span>
                          )}
                          {cp.durationMs !== undefined && (
                            <span className="text-[10.5px] font-mono text-[var(--text-secondary)]">
                              {formatDuration(cp.durationMs)}
                            </span>
                          )}
                        </div>
                      </div>
                      {cp.screenshotUrl && (
                        <button type="button" className="mt-1 pl-5 text-[11px] text-[var(--accent-text)] cursor-pointer"
                          onClick={() => setLightboxShot(latestRun.screenshots.find(shot => shot.url === cp.screenshotUrl) ?? null)}>
                          查看此步截图
                        </button>
                      )}
                      {cp.detail && (
                        <div className="text-[11px] text-[var(--text-secondary)] mt-1 pl-5 leading-relaxed">
                          {cp.detail}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>

              {/* Correlated Backend Stacktraces & Browser Network/Console Errors */}
              <div className="rounded-xl bg-[var(--surface-2)] border border-[var(--border-subtle)] p-4 space-y-3">
                <div className="text-xs font-semibold text-[var(--text-primary)] flex items-center justify-between">
                  <span>跨端异常监控（网络请求 · Console · 组内后端报错堆栈）</span>
                  <span className="text-[10.5px] font-mono text-[var(--text-secondary)]">
                    后端异常 {latestRun.correlatedBackendErrors.length} · 接口异常{' '}
                    {latestRun.browserNetworkErrors.length}
                  </span>
                </div>

                {latestRun.correlatedBackendErrors.length === 0 &&
                latestRun.browserNetworkErrors.length === 0 &&
                latestRun.browserConsoleErrors.length === 0 ? (
                  <div className="p-3 rounded-lg bg-[var(--bg-input)] border border-[var(--border-subtle)] text-[11.5px] text-[var(--ok-text)]">
                    暂未采集到浏览器或服务错误。
                  </div>
                ) : (
                  <div className="space-y-2 max-h-[280px] overflow-y-auto">
                    {latestRun.browserNetworkErrors.map((ne, idx) => (
                      <div
                        key={`net-${idx}`}
                        className="p-2 rounded bg-[var(--err-container)] border border-[var(--err-text)]/35 font-mono text-[11px] text-[var(--err-text)] break-all"
                      >
                        [前端网络请求] {ne}
                      </div>
                    ))}
                    {latestRun.browserConsoleErrors.map((ce, idx) => (
                      <div
                        key={`con-${idx}`}
                        className="p-2 rounded bg-[var(--warn-container)] border border-[var(--warn-text)]/35 font-mono text-[11px] text-[var(--warn-text)] break-all"
                      >
                        [浏览器 Console] {ce}
                      </div>
                    ))}
                    {latestRun.correlatedBackendErrors.map((be, idx) => (
                      <div
                        key={`back-${idx}`}
                        className="p-2 rounded bg-[var(--err-container)] border border-[var(--err-text)]/35 font-mono text-[11px] text-[var(--err-text)] break-all"
                      >
                        <span className="text-[var(--err-text)] font-semibold">[{be.serviceName}]</span>{' '}
                        {be.line}
                      </div>
                    ))}
                  </div>
                )}

                {/* Live Group Log Tail while running OR Expandable Execution Trace */}
                {latestRun.status === 'running' && liveMergedGroupLogs.length > 0 && (
                  <div className="pt-2 border-t border-[var(--border-subtle)]">
                    <div className="text-[10.5px] text-[var(--text-secondary)] mb-1">
                      组内服务实时日志流（最新 {liveMergedGroupLogs.length} 行）：
                    </div>
                    <div className="p-2.5 rounded-lg bg-[var(--log-bg)] font-mono text-[10.5px] text-[var(--text-secondary)] max-h-[150px] overflow-y-auto space-y-0.5">
                      {liveMergedGroupLogs.map((entry) => (
                        <div key={entry.id} className="truncate">
                          <span className="text-[var(--accent-text)]">
                            [{serviceMap.get(entry.serviceId)?.name || entry.serviceId}]
                          </span>{' '}
                          {entry.plain}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {latestRun.playwrightSpec && (
                  <div className="pt-2 border-t border-[var(--border-subtle)] space-y-1.5">
                    <button
                      type="button"
                      onClick={() => setShowSpecEditor((v) => !v)}
                      className="text-[11px] text-[var(--accent-text)] hover:underline inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Code2 className="w-3.5 h-3.5" />
                      <span>
                        {showSpecEditor
                          ? '收起本次执行的 Playwright 脚本'
                          : `查看本次执行的 Playwright 确定性脚本（运行期实测 ${
                              latestRun.playwrightAssertionsCount ?? 0
                            } 条 expect 硬断言）`}
                      </span>
                    </button>
                    {showSpecEditor && (
                      <pre className="p-3 rounded-lg bg-[var(--log-bg)] border border-[var(--accent-ring)] font-mono text-[11px] text-[var(--text-primary)] whitespace-pre-wrap max-h-[260px] overflow-y-auto">
                        {latestRun.playwrightSpec}
                      </pre>
                    )}
                  </div>
                )}

                <button
                  type="button"
                  onClick={() => setShowRawLog((v) => !v)}
                  className="text-[11px] text-[var(--accent-text)] hover:underline inline-flex items-center gap-1 cursor-pointer"
                >
                  {showRawLog ? (
                    <ChevronDown className="w-3.5 h-3.5" />
                  ) : (
                    <ChevronRight className="w-3.5 h-3.5" />
                  )}
                  <span>{showRawLog ? '收起详细自动化执行轨迹' : '展开详细自动化执行轨迹'}</span>
                </button>
                {showRawLog && (
                  <pre className="p-3 rounded-lg bg-[var(--log-bg)] border border-[var(--border-subtle)] font-mono text-[11px] text-[var(--text-primary)] whitespace-pre-wrap max-h-[240px] overflow-y-auto">
                    {latestRun.log || '(暂无输出)'}
                  </pre>
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Full-Resolution Screenshot Lightbox Modal */}
      {lightboxShot && (
        <div
          onClick={() => setLightboxShot(null)}
          className="sd-modal-backdrop fixed inset-0 z-50 flex items-center justify-center p-6"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="sd-modal-sheet max-w-5xl w-full rounded-[22px] overflow-hidden bg-[var(--surface-1)] border border-[var(--border-strong)] flex flex-col max-h-[90vh]"
          >
            <div className="px-4 py-2.5 bg-[var(--surface-3)] border-b border-[var(--border-strong)] flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-xs font-semibold text-[var(--text-primary)] truncate">
                  {lightboxShot.label}
                </div>
                <div className="text-[11px] font-mono text-[var(--text-secondary)] truncate">
                  {lightboxShot.pageUrl || ''}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setLightboxShot(null)}
                className="p-1.5 rounded-lg hover:bg-[var(--surface-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex-1 overflow-auto bg-[var(--surface-0)] p-3 flex items-center justify-center">
              <img
                src={lightboxShot.url}
                alt={lightboxShot.label}
                className="max-w-full max-h-[78vh] object-contain rounded"
              />
            </div>
          </div>
        </div>
      )}
      {createModalOpen && (
        <CreateScenarioModal
          groups={groups}
          selectedGroupId={selectedGroup.id}
          services={services}
          runtimes={runtimes}
          effectivePorts={effectivePorts}
          onClose={() => setCreateModalOpen(false)}
          onGroupCreated={onGroupCreated}
          onCreateGroupModal={onCreateGroup}
          onConfirm={handleConfirmCreateModal}
          onShowToast={onShowToast}
        />
      )}
    </div>
  );
};
