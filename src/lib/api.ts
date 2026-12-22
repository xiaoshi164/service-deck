import type {
  AiBrowserExploreResult,
  ActiveAuthCaptureInfo,
  AiCliConfig,
  AiCliProviderId,
  AppConfig,
  ConfigLoadWarning,
  DetectedAiCli,
  EnvGroup,
  ScenarioAnalysisEvent,
  GroupScenarioRunRecord,
  LaunchOption,
  LogEntry,
  McpCallRecord,
  McpClientStatus,
  McpConfig,
  McpGatewayClientInjectBatchItem,
  McpGatewayClientStatus,
  McpGatewayProbeResult,
  McpGatewaySummary,
  McpHubConfig,
  McpOnlineSearchItem,
  McpUpstreamServerStatus,
  OpenWeChatDevToolsResult,
  PlaywrightAuthRoleInfo,
  PortInfo,
  ResolvedEnvPreview,
  RuntimeCatalogItem,
  RuntimeDownloadTask,
  RuntimeInstall,
  RuntimeKind,
  RuntimeRequirement,
  ScenarioCommandSuggestion,
  ScenarioRunRecord,
  ScannedServiceCandidate,
  ServiceConfig,
  ServiceDependencyStatus,
  ServiceGroup,
  ServiceHttpProbeResult,
  ServiceRuntime,
  ServiceScenario,
  UniAppKernelInstallState,
  UniAppServiceConfig,
  UniAppToolsStatus,
  UniAppVueVersion,
  UpdateCheckResult,
  UpdateDownloadTask,
  WorkspaceFileContentResponse,
  WorkspaceFileSaveResponse,
  WorkspaceFileTreeResponse,
  WorkspaceLineBlameResponse,
  WorkspaceSearchRequest,
  WorkspaceSearchResponse,
} from '../../shared/types';

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) },
    ...init,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || `请求失败 (${res.status})`);
  }
  return data as T;
}

export const api = {
  bootstrap: () =>
    request<{
      config: AppConfig;
      runtimes: Record<string, ServiceRuntime>;
      configWarning?: ConfigLoadWarning | null;
    }>('/api/bootstrap'),

  resetCorruptedConfig: () =>
    request<{
      config: AppConfig;
      runtimes: Record<string, ServiceRuntime>;
      backupPath: string | null;
      configWarning: null;
    }>('/api/config/reset-after-backup', {
      method: 'POST',
    }),

  installDemo: () =>
    request<{ config: AppConfig; runtimes: Record<string, ServiceRuntime> }>('/api/demo/install', {
      method: 'POST',
    }),

  // Services
  createService: (payload: Partial<ServiceConfig>) =>
    request<ServiceConfig>('/api/services', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  batchImportServices: (services: Partial<ServiceConfig>[]) =>
    request<{ created: ServiceConfig[]; config: AppConfig }>('/api/services/batch-import', {
      method: 'POST',
      body: JSON.stringify({ services }),
    }),

  updateService: (id: string, patch: Partial<ServiceConfig>) =>
    request<ServiceConfig>(`/api/services/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),

  deleteService: (id: string) =>
    request<{ ok: boolean }>(`/api/services/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  previewEnv: (id: string, body?: { presetId?: string; presetName?: string }) =>
    request<ResolvedEnvPreview>(`/api/services/${encodeURIComponent(id)}/preview-env`, {
      method: 'POST',
      body: JSON.stringify(body || {}),
    }),

  listWslDistros: () => request<{ distros: string[] }>('/api/wsl/distributions'),

  startService: (
    id: string,
    body?: { presetId?: string; presetName?: string; clearPreviousLogs?: boolean }
  ) =>
    request<ServiceRuntime>(`/api/services/${encodeURIComponent(id)}/start`, {
      method: 'POST',
      body: JSON.stringify(body || {}),
    }),

  stopService: (id: string) =>
    request<ServiceRuntime>(`/api/services/${encodeURIComponent(id)}/stop`, {
      method: 'POST',
    }),

  getServiceDeps: (id: string) =>
    request<ServiceDependencyStatus>(`/api/services/${encodeURIComponent(id)}/deps`),

  runServiceSetup: (
    id: string,
    body?: {
      command?: string;
      startAfter?: boolean;
      presetId?: string;
      presetName?: string;
      clearPreviousLogs?: boolean;
    }
  ) =>
    request<{
      ok: boolean;
      command: string;
      cwd: string;
      alreadyRunning?: boolean;
      runtime: ServiceRuntime;
    }>(`/api/services/${encodeURIComponent(id)}/setup`, {
      method: 'POST',
      body: JSON.stringify(body || {}),
    }),

  updateNpmRegistry: (npmRegistry: string | null) =>
    request<{ npmRegistry: string | null }>('/api/settings/npm-registry', {
      method: 'PUT',
      body: JSON.stringify({ npmRegistry }),
    }),

  restartService: (id: string, body?: { presetId?: string; presetName?: string }) =>
    request<ServiceRuntime>(`/api/services/${encodeURIComponent(id)}/restart`, {
      method: 'POST',
      body: JSON.stringify(body || {}),
    }),

  sendStdin: (id: string, input: string) =>
    request<{ ok: boolean }>(`/api/services/${encodeURIComponent(id)}/stdin`, {
      method: 'POST',
      body: JSON.stringify({ input }),
    }),

  probeServiceHttp: (
    id: string,
    body?: { path?: string; method?: string; expectedStatus?: number; timeoutMs?: number }
  ) =>
    request<ServiceHttpProbeResult>(`/api/services/${encodeURIComponent(id)}/probe-http`, {
      method: 'POST',
      body: JSON.stringify(body || {}),
    }),

  batchAction: (action: 'start' | 'stop' | 'restart', serviceIds: string[], presetName?: string) =>
    request<{ ok: boolean }>('/api/services/batch-action', {
      method: 'POST',
      body: JSON.stringify({ action, serviceIds, presetName }),
    }),

  // Logs
  getLogs: (id: string, options?: number | { limit?: number; afterId?: number }) => {
    const opts = typeof options === 'number' ? { limit: options } : options || {};
    const params = new URLSearchParams();
    if (opts.limit && opts.limit > 0) params.set('limit', String(opts.limit));
    if (opts.afterId && opts.afterId > 0) params.set('afterId', String(opts.afterId));
    const qs = params.toString();
    return request<{ entries: LogEntry[]; reset?: boolean }>(
      `/api/services/${encodeURIComponent(id)}/logs${qs ? `?${qs}` : ''}`
    );
  },

  clearLogs: (id: string) =>
    request<{ ok: boolean }>(`/api/services/${encodeURIComponent(id)}/logs/clear`, {
      method: 'POST',
    }),

  // Service Scenario Testing
  listScenarioRuns: (serviceId: string) =>
    request<{ runs: ScenarioRunRecord[] }>(
      `/api/services/${encodeURIComponent(serviceId)}/scenarios/runs`
    ),

  getScenarioSuggestions: (serviceId: string) =>
    request<{ commands: ScenarioCommandSuggestion[] }>(
      `/api/services/${encodeURIComponent(serviceId)}/scenarios/suggestions`
    ),

  runServiceScenario: (serviceId: string, scenarioId: string, body?: { presetId?: string }) =>
    request<{ run: ScenarioRunRecord }>(
      `/api/services/${encodeURIComponent(serviceId)}/scenarios/${encodeURIComponent(scenarioId)}/run`,
      {
        method: 'POST',
        body: JSON.stringify(body || {}),
      }
    ),

  cancelScenarioRun: (serviceId: string, runId: string) =>
    request<{ ok: boolean }>(
      `/api/services/${encodeURIComponent(serviceId)}/scenarios/runs/${encodeURIComponent(runId)}/cancel`,
      { method: 'POST' }
    ),

  // AI CLI Settings & Scenario AI Invocation
  getAiCliStatus: () =>
    request<{ config: AiCliConfig; detected: DetectedAiCli[] }>('/api/ai-cli/status'),

  updateAiCliConfig: (cfg: AiCliConfig) =>
    request<{ config: AiCliConfig }>('/api/ai-cli/config', {
      method: 'PUT',
      body: JSON.stringify(cfg),
    }),

  testAiCli: (cfg?: Partial<AiCliConfig>) =>
    request<{
      ok: boolean;
      cliUsed: string;
      command: string;
      exitCode: number | null;
      output: string;
      durationMs: number;
      error?: string;
    }>('/api/ai-cli/test', {
      method: 'POST',
      body: JSON.stringify(cfg || {}),
    }),

  installAiCli: (provider: AiCliProviderId) =>
    request<{
      ok: boolean;
      provider: AiCliProviderId;
      command: string;
      exitCode: number | null;
      output: string;
      durationMs: number;
      detected: DetectedAiCli[];
      error?: string;
    }>('/api/ai-cli/install', {
      method: 'POST',
      body: JSON.stringify({ provider }),
    }),

  aiDiagnoseService: (
    serviceId: string,
    body?: { provider?: AiCliProviderId; diagnosisText?: string }
  ) =>
    request<{
      ok: boolean;
      cliUsed: string;
      command: string;
      exitCode: number | null;
      output: string;
      durationMs: number;
      error?: string;
    }>(`/api/services/${encodeURIComponent(serviceId)}/diagnose-ai`, {
      method: 'POST',
      body: JSON.stringify(body || {}),
    }),

  aiAnalyzeServiceScenarios: (
    serviceId: string,
    body?: { focus?: string; provider?: AiCliProviderId }
  ) =>
    request<{
      summary: string;
      scenarios: ServiceScenario[];
      rawOutput: string;
      cliUsed: string;
      command: string;
      durationMs: number;
    }>(`/api/services/${encodeURIComponent(serviceId)}/scenarios/ai-analyze`, {
      method: 'POST',
      body: JSON.stringify(body || {}),
    }),

  aiGenerateServiceTestData: (
    serviceId: string,
    body: { prompt: string; provider?: AiCliProviderId }
  ) =>
    request<{
      ok: boolean;
      cliUsed: string;
      command: string;
      exitCode: number | null;
      output: string;
      durationMs: number;
      error?: string;
    }>(`/api/services/${encodeURIComponent(serviceId)}/scenarios/ai-testdata`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  aiExploreServiceBrowser: (
    serviceId: string,
    body: {
      goal: string;
      startUrl?: string;
      provider?: AiCliProviderId;
      headed?: boolean;
      maxRounds?: number;
      autoStartService?: boolean;
    }
  ) =>
    request<AiBrowserExploreResult>(
      `/api/services/${encodeURIComponent(serviceId)}/scenarios/ai-explore`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    ),

  getMultiLogs: (serviceIds: string[]) =>
    request<{ entries: LogEntry[] }>('/api/logs/multi', {
      method: 'POST',
      body: JSON.stringify({ serviceIds }),
    }),

  // Env Groups
  createEnvGroup: (payload: Partial<EnvGroup>) =>
    request<EnvGroup>('/api/env-groups', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateEnvGroup: (id: string, patch: Partial<EnvGroup>) =>
    request<EnvGroup>(`/api/env-groups/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),

  deleteEnvGroup: (id: string) =>
    request<{ ok: boolean }>(`/api/env-groups/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  // Service Groups
  createGroup: (payload: Partial<ServiceGroup>) =>
    request<ServiceGroup>('/api/groups', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateGroup: (id: string, patch: Partial<ServiceGroup>) =>
    request<ServiceGroup>(`/api/groups/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),

  deleteGroup: (id: string) =>
    request<{ ok: boolean }>(`/api/groups/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  startGroup: (id: string, presetName?: string, targetServiceId?: string) =>
    request<{ ok: boolean }>(`/api/groups/${encodeURIComponent(id)}/start`, {
      method: 'POST',
      body: JSON.stringify({
        ...(presetName ? { presetName } : {}),
        ...(targetServiceId ? { targetServiceId } : {}),
      }),
    }),

  stopGroup: (id: string) =>
    request<{ ok: boolean }>(`/api/groups/${encodeURIComponent(id)}/stop`, {
      method: 'POST',
    }),

  restartGroup: (id: string, presetName?: string) =>
    request<{ ok: boolean }>(`/api/groups/${encodeURIComponent(id)}/restart`, {
      method: 'POST',
      body: JSON.stringify({ presetName }),
    }),

  // Group AI Goal-Driven Scenarios
  preflightGroupScenario: async (
    groupId: string,
    body: { name?: string; goal: string; testData?: string; presetName?: string; provider?: AiCliProviderId },
    signal: AbortSignal,
    onProgress: (event: ScenarioAnalysisEvent) => void
  ) => {
    const response = await fetch(`/api/groups/${encodeURIComponent(groupId)}/scenarios/preflight`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, stream: true }),
      signal,
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || `分析请求失败 (${response.status})`);
    }
    if (!response.body) throw new Error('没有收到分析进度');
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let pending = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) throw new Error('分析连接已断开，未收到结果');
        const lines = (pending + value).split('\n');
        pending = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          const event: ScenarioAnalysisEvent = JSON.parse(line);
          if (event.type === 'error') throw new Error(event.error);
          if (event.type === 'result') return event;
          onProgress(event);
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  },

  listGroupScenarioRuns: (groupId: string) =>
    request<{ runs: GroupScenarioRunRecord[] }>(
      `/api/groups/${encodeURIComponent(groupId)}/scenarios/runs`
    ),

  runGroupScenario: (
    groupId: string,
    scenarioId: string,
    body?: {
      mode?: 'playwright_ai' | 'playwright_replay' | 'ai' | 'frozen_replay' | 'api_only';
      presetName?: string;
      headed?: boolean;
      inputValues?: Record<string, string>;
      requiredServiceIds?: string[];
      envOverrides?: Array<{ serviceId: string; key: string; value: string }>;
      stopStartedServicesAfterRun?: boolean;
      provider?: AiCliProviderId;
      playwrightSpecOverride?: string;
    }
  ) =>
    request<{ run: GroupScenarioRunRecord }>(
      `/api/groups/${encodeURIComponent(groupId)}/scenarios/${encodeURIComponent(scenarioId)}/run`,
      {
        method: 'POST',
        body: JSON.stringify(body || {}),
      }
    ),

  cancelGroupScenarioRun: (groupId: string, runId: string) =>
    request<{ ok: boolean }>(
      `/api/groups/${encodeURIComponent(groupId)}/scenarios/runs/${encodeURIComponent(runId)}/cancel`,
      { method: 'POST' }
    ),

  listGroupAuthStates: (groupId: string) =>
    request<{ roles: PlaywrightAuthRoleInfo[]; activeCapture: ActiveAuthCaptureInfo | null }>(
      `/api/groups/${encodeURIComponent(groupId)}/scenarios/auth-states`
    ),

  deleteGroupAuthState: (groupId: string, role: string) =>
    request<{ ok: boolean }>(
      `/api/groups/${encodeURIComponent(groupId)}/scenarios/auth-states/${encodeURIComponent(role)}`,
      { method: 'DELETE' }
    ),

  startGroupAuthCapture: (
    groupId: string,
    body: {
      role: string;
      serviceId?: string;
      startUrl?: string;
      presetName?: string;
    }
  ) =>
    request<{ session: ActiveAuthCaptureInfo }>(
      `/api/groups/${encodeURIComponent(groupId)}/scenarios/auth-states/capture/start`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    ),

  finishGroupAuthCapture: (
    groupId: string,
    body: {
      sessionId: string;
      action: 'save' | 'cancel';
    }
  ) =>
    request<{ ok: boolean; cancelled?: boolean; role?: PlaywrightAuthRoleInfo }>(
      `/api/groups/${encodeURIComponent(groupId)}/scenarios/auth-states/capture/finish`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    ),

  // Scanner & System
  scanDirectory: (path: string) =>
    request<{ candidates: ScannedServiceCandidate[] }>('/api/scan', {
      method: 'POST',
      body: JSON.stringify({ path }),
    }),

  pickFolder: (wslDistro?: string) =>
    request<{ path: string | null }>('/api/system/pick-folder', {
      method: 'POST',
      body: JSON.stringify({ wslDistro }),
    }),

  inspectLaunchOptions: (path: string, command?: string, wslDistro?: string) =>
    request<{
      options: LaunchOption[];
      springProfiles: string[];
      envFiles: string[];
      port?: number;
      portExplicit?: boolean;
      basePath?: string;
      entryUrl?: string;
      recommendedCommand?: string;
      framework?: string;
      uniapp?: UniAppServiceConfig;
      readyPattern?: string;
    }>('/api/system/inspect-launch-options', {
      method: 'POST',
      body: JSON.stringify({ path, command, wslDistro }),
    }),

  // uni-app & WeChat DevTools
  getUniAppStatus: () => request<UniAppToolsStatus>('/api/uniapp/status'),

  updateUniAppConfig: (patch: {
    wechatDevtoolsPath?: string | null;
    hbuilderxPath?: string | null;
  }) =>
    request<UniAppToolsStatus>('/api/uniapp/config', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),

  installUniAppKernel: (vueVersion: UniAppVueVersion) =>
    request<{ ok: boolean; task: UniAppKernelInstallState }>('/api/uniapp/kernels/install', {
      method: 'POST',
      body: JSON.stringify({ vueVersion }),
    }),

  openWeChatDevTools: (serviceId: string) =>
    request<OpenWeChatDevToolsResult>(
      `/api/services/${encodeURIComponent(serviceId)}/open-wechat-devtools`,
      { method: 'POST' }
    ),

  // Desktop frameless window controls
  getWindowState: () =>
    request<{ isDesktop: boolean; isMaximized: boolean }>('/api/window/state'),

  minimizeWindow: () =>
    request<{ ok: boolean }>('/api/window/minimize', { method: 'POST' }),

  toggleMaximizeWindow: () =>
    request<{ ok: boolean; isMaximized: boolean }>('/api/window/toggle-maximize', {
      method: 'POST',
    }),

  closeWindow: () =>
    request<{ ok: boolean }>('/api/window/close', { method: 'POST' }),

  startWindowDragging: () =>
    request<{ ok: boolean }>('/api/window/start-dragging', { method: 'POST' }),

  // Ports
  listPorts: () =>
    request<{ ports: PortInfo[]; effectivePorts?: Record<string, number> }>('/api/ports'),

  killPortPid: (pid: number) =>
    request<{ ok: boolean }>('/api/ports/kill', {
      method: 'POST',
      body: JSON.stringify({ pid }),
    }),

  // Runtime Manager (JDK / Node / Maven)
  listRuntimes: () =>
    request<{
      installed: RuntimeInstall[];
      catalog: RuntimeCatalogItem[];
      storageDir: string;
      activeTasks: RuntimeDownloadTask[];
    }>('/api/runtimes'),

  rescanRuntimes: () =>
    request<{ installed: RuntimeInstall[]; storageDir: string }>('/api/runtimes/rescan', {
      method: 'POST',
    }),

  setRuntimeStorageDir: (path: string) =>
    request<{ storageDir: string; installed: RuntimeInstall[] }>('/api/runtimes/storage-dir', {
      method: 'PUT',
      body: JSON.stringify({ path }),
    }),

  addRuntimeDir: (payload: { path: string; kind?: RuntimeKind; bindServiceId?: string }) =>
    request<{ added: RuntimeInstall; installed: RuntimeInstall[] }>('/api/runtimes/add-dir', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  deleteRuntime: (id: string, deleteFiles = false) =>
    request<{ installed: RuntimeInstall[] }>(
      `/api/runtimes/${encodeURIComponent(id)}${deleteFiles ? '?deleteFiles=true' : ''}`,
      {
        method: 'DELETE',
      }
    ),

  downloadRuntime: (payload: { catalogId: string; targetDir?: string; bindServiceId?: string }) =>
    request<{ ok: boolean; targetDir: string }>('/api/runtimes/download', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  detectServiceRuntime: (serviceId: string) =>
    request<{ service: ServiceConfig; requiredRuntime?: RuntimeRequirement }>(
      `/api/services/${encodeURIComponent(serviceId)}/detect-runtime`,
      { method: 'POST' }
    ),

  refreshServiceEnvs: (serviceId: string) =>
    request<{
      service: ServiceConfig;
      addedNames: string[];
      totalPresets: number;
      springProfiles: string[];
      envFiles: string[];
    }>(`/api/services/${encodeURIComponent(serviceId)}/refresh-envs`, { method: 'POST' }),

  // MCP Server
  getMcpStatus: () =>
    request<{
      config: McpConfig;
      port: number;
      endpoint: string;
      authToken?: string;
      toolCount: number;
      recentCalls: McpCallRecord[];
    }>('/api/mcp/status'),

  updateMcpConfig: (patch: McpConfig) =>
    request<{ config: McpConfig }>('/api/mcp/config', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),

  listMcpClients: () =>
    request<{ clients: McpClientStatus[]; exePath?: string | null }>('/api/mcp/clients'),

  installMcpClient: (clientId: McpClientStatus['id'], transport: 'http' | 'stdio' = 'http') =>
    request<{ ok: boolean; client: McpClientStatus; message: string }>('/api/mcp/install-client', {
      method: 'POST',
      body: JSON.stringify({ clientId, transport }),
    }),

  uninstallMcpClient: (clientId: McpClientStatus['id']) =>
    request<{ ok: boolean; client: McpClientStatus; message?: string }>(
      '/api/mcp/uninstall-client',
      {
        method: 'POST',
        body: JSON.stringify({ clientId }),
      }
    ),

  // Secrets (OS Credential Manager)
  revealSecret: (secretRef: string) =>
    request<{ value: string }>('/api/secrets/reveal', {
      method: 'POST',
      body: JSON.stringify({ secretRef }),
    }),

  // Online Updater
  getUpdateStatus: () =>
    request<{
      currentVersion: string;
      check: UpdateCheckResult | null;
      task: UpdateDownloadTask;
    }>('/api/update/status'),

  checkForUpdates: (force = false) =>
    request<UpdateCheckResult>(`/api/update/check${force ? '?force=true' : ''}`),

  downloadUpdate: (payload?: { useMirror?: boolean }) =>
    request<UpdateDownloadTask>('/api/update/download', {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    }),

  applyUpdate: () =>
    request<{ ok: boolean; mode: string }>('/api/update/apply', {
      method: 'POST',
    }),

  openUpdateFolder: () =>
    request<{ ok: boolean }>('/api/update/open-folder', {
      method: 'POST',
    }),

  // Service Workspace Files
  openServiceFolder: (serviceId: string, file?: string) =>
    request<{ ok: boolean }>(
      `/api/services/${encodeURIComponent(serviceId)}/files/open-folder${file ? '?path=' + encodeURIComponent(file) : ''}`,
      { method: 'POST' }
    ),

  getServiceFileTree: (
    serviceId: string,
    includeIgnored = false,
    options?: { dir?: string; lazy?: boolean }
  ) => {
    const params = new URLSearchParams();
    if (includeIgnored) params.set('includeIgnored', 'true');
    if (options?.lazy) params.set('lazy', 'true');
    if (options?.dir !== undefined) params.set('dir', options.dir);
    const qs = params.toString();
    return request<WorkspaceFileTreeResponse>(
      `/api/services/${encodeURIComponent(serviceId)}/files/tree${qs ? `?${qs}` : ''}`
    );
  },

  getServiceFileContent: (serviceId: string, relPath: string) =>
    request<WorkspaceFileContentResponse>(
      `/api/services/${encodeURIComponent(serviceId)}/files/content?path=${encodeURIComponent(relPath)}`
    ),

  getServiceFileLineBlame: (
    serviceId: string,
    relPath: string,
    line: number,
    signal?: AbortSignal
  ) =>
    request<WorkspaceLineBlameResponse>(
      `/api/services/${encodeURIComponent(serviceId)}/files/blame?path=${encodeURIComponent(
        relPath
      )}&line=${encodeURIComponent(String(line))}`,
      { signal }
    ),

  saveServiceFileContent: (
    serviceId: string,
    payload: { path: string; content: string; createIfMissing?: boolean }
  ) =>
    request<WorkspaceFileSaveResponse>(
      `/api/services/${encodeURIComponent(serviceId)}/files/content`,
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      }
    ),

  searchWorkspace: (payload: WorkspaceSearchRequest, signal?: AbortSignal) =>
    request<WorkspaceSearchResponse>('/api/workspace/search', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    }),

  // Unified MCP Gateway Hub
  getMcpHub: () =>
    request<{
      hub: McpHubConfig;
      gateway: McpGatewaySummary;
      statuses: Record<string, McpUpstreamServerStatus>;
      clients: McpGatewayClientStatus[];
    }>('/api/mcp-hub'),

  getMcpHubClients: () =>
    request<{
      clients: McpGatewayClientStatus[];
      gateway: McpGatewaySummary;
    }>('/api/mcp-hub/clients'),

  injectMcpGatewayToClient: (clientId: string) =>
    request<{
      ok: boolean;
      client: McpGatewayClientStatus;
      clients: McpGatewayClientStatus[];
      message: string;
    }>(`/api/mcp-hub/clients/${encodeURIComponent(clientId)}/inject`, {
      method: 'POST',
    }),

  removeMcpGatewayFromClient: (clientId: string) =>
    request<{
      ok: boolean;
      client: McpGatewayClientStatus;
      clients: McpGatewayClientStatus[];
      message: string;
    }>(`/api/mcp-hub/clients/${encodeURIComponent(clientId)}/inject`, {
      method: 'DELETE',
    }),

  injectMcpGatewayToClientsBatch: (payload?: {
    clientIds?: string[];
    onlyDetected?: boolean;
  }) =>
    request<{
      ok: boolean;
      injectedCount: number;
      failedCount: number;
      results: McpGatewayClientInjectBatchItem[];
      clients: McpGatewayClientStatus[];
    }>('/api/mcp-hub/clients/inject-all', {
      method: 'POST',
      body: JSON.stringify(payload || {}),
    }),

  pingMcpHubGateway: () =>
    request<McpGatewayProbeResult>('/api/mcp-hub/gateway/ping', {
      method: 'POST',
    }),

  updateMcpHub: (hub: McpHubConfig) =>
    request<{
      hub: McpHubConfig;
      gateway: McpGatewaySummary;
      statuses: Record<string, McpUpstreamServerStatus>;
    }>('/api/mcp-hub', {
      method: 'PUT',
      body: JSON.stringify(hub),
    }),

  importMcpHubFromClients: (clientIds?: string[]) =>
    request<{
      ok: boolean;
      importedCount: number;
      skippedCount: number;
      hub: McpHubConfig;
      gateway: McpGatewaySummary;
      statuses: Record<string, McpUpstreamServerStatus>;
    }>('/api/mcp-hub/import', {
      method: 'POST',
      body: JSON.stringify({ clientIds }),
    }),

  testMcpHubServer: (serverId: string) =>
    request<{
      ok: boolean;
      status: McpUpstreamServerStatus;
      gateway: McpGatewaySummary;
    }>(`/api/mcp-hub/servers/${encodeURIComponent(serverId)}/test`, {
      method: 'POST',
    }),

  refreshMcpHubGateway: () =>
    request<{
      ok: boolean;
      gateway: McpGatewaySummary;
      statuses: Record<string, McpUpstreamServerStatus>;
    }>('/api/mcp-hub/refresh', {
      method: 'POST',
    }),

  searchOnlineMcpRegistry: (q: string, source: 'all' | 'registry' | 'npm' = 'all') =>
    request<{
      query: string;
      items: McpOnlineSearchItem[];
      warnings?: string[];
    }>(`/api/mcp-hub/search?q=${encodeURIComponent(q)}&source=${encodeURIComponent(source)}`),
};
