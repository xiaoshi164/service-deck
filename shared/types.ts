export type ServiceType = 'spring' | 'node' | 'custom';
export type RuntimeKind = 'java' | 'node' | 'maven' | 'gradle';

export type UniAppVueVersion = '2' | '3';
export type UniAppPlatform = 'mp-weixin' | 'h5';
export type UniAppProjectKind = 'hbuilderx' | 'cli' | 'native-mp';

export interface UniAppToolsConfig {
  wechatDevtoolsPath?: string;
  hbuilderxPath?: string;
}

export interface UniAppServiceConfig {
  projectKind: UniAppProjectKind;
  vueVersion?: UniAppVueVersion;
  platform: UniAppPlatform;
  outputDir?: string;
  autoOpenWeChatDevTools?: boolean;
}

export interface UniAppKernelInfo {
  id: 'vue3' | 'vue2';
  vueVersion: UniAppVueVersion;
  label: string;
  installed: boolean;
  source?: 'managed' | 'hbuilderx';
  kernelDir: string;
  version?: string;
  description: string;
  recommendedNodeMajor: number;
}

export interface WeChatDevToolsStatus {
  installed: boolean;
  cliPath?: string;
  installDir?: string;
  source?: 'configured' | 'detected';
}

export interface UniAppKernelInstallState {
  vueVersion: UniAppVueVersion;
  status: 'installing' | 'completed' | 'error';
  message: string;
  log: string;
  startedAt: number;
  finishedAt?: number;
}

export interface UniAppToolsStatus {
  wechatDevtools: WeChatDevToolsStatus;
  hbuilderxDir?: string;
  kernels: UniAppKernelInfo[];
  kernelsRootDir: string;
  activeInstall?: UniAppKernelInstallState | null;
}

export interface OpenWeChatDevToolsResult {
  ok: boolean;
  cliPath?: string;
  projectDir: string;
  message: string;
  error?: string;
}

export interface RuntimeInstall {
  id: string;
  kind: RuntimeKind;
  name: string;
  version: string;
  major: number;
  homeDir: string;
  executablePath: string;
  source: 'system' | 'detected' | 'manual' | 'managed';
}

export interface RuntimeRequirement {
  kind: RuntimeKind;
  major?: number;
  rawVersion: string;
  sourceFile: string;
  needsMaven?: boolean;
  needsGradle?: boolean;
}

export interface RuntimeCatalogItem {
  id: string;
  kind: RuntimeKind;
  label: string;
  version: string;
  major: number;
  description: string;
  urls: string[];
}

export interface RuntimeDownloadTask {
  taskId: string;
  catalogId: string;
  kind: RuntimeKind;
  label: string;
  targetDir: string;
  status: 'downloading' | 'extracting' | 'completed' | 'error';
  percent: number;
  downloadedBytes: number;
  totalBytes: number;
  message: string;
  result?: RuntimeInstall;
  bindServiceId?: string;
}

export interface EnvVarItem {
  key: string;
  value: string;
  enabled?: boolean;
  comment?: string;
  secret?: boolean;
  secretRef?: string;
  hasSecret?: boolean;
}

export interface EnvGroup {
  id: string;
  name: string;
  description?: string;
  color?: string;
  vars: EnvVarItem[];
}

export interface EnvPreset {
  id: string;
  name: string;
  color?: string;
  springProfile?: string;
  envFiles?: string[];
  envGroupIds?: string[];
  jvmArgs?: string;
  extraArgs?: string;
  port?: number;
  vars?: EnvVarItem[];
}

export type ScenarioStepKind = 'command' | 'log_assert' | 'delay' | 'ai_cli' | 'browser';

export type BrowserActionKind =
  | 'goto'
  | 'wait_selector'
  | 'fill'
  | 'click'
  | 'press'
  | 'wait'
  | 'assert_text'
  | 'assert_url'
  | 'screenshot';

export interface BrowserAction {
  id: string;
  kind: BrowserActionKind;
  label?: string;
  url?: string;
  selector?: string;
  value?: string;
  timeoutMs?: number;
  delayMs?: number;
}

export interface BrowserScreenshotArtifact {
  label: string;
  url: string;
  ts: number;
  pageUrl?: string;
}

export interface BrowserNetworkAnomaly {
  url: string;
  method?: string;
  status?: number | null;
  contentType?: string;
  resourceType?: string;
  errorText?: string;
  reason: 'http_error' | 'request_failed' | 'html_returned_for_asset';
}

export interface PageHtmlDigest {
  url: string;
  title: string;
  headHtml: string;
  bodyHtml: string;
  uncompiledTemplateTokens?: string[];
}

export interface ServiceRuntimeTruth {
  serviceId: string;
  serviceName: string;
  role?: string;
  configuredPort?: number;
  actualPort?: number;
  pid?: number;
  portPidVerified?: boolean;
  basePath?: string;
  entryUrl?: string;
  startupKeyLines: string[];
}

export interface CrossEndDiagnosisBundle {
  capturedAt: number;
  networkAnomalies: BrowserNetworkAnomaly[];
  pageHtmlDigest?: PageHtmlDigest;
  serviceRuntimeTruth: ServiceRuntimeTruth[];
  consoleErrors: string[];
  correlatedBackendErrors: CorrelatedServiceError[];
  deterministicHints?: string[];
}

export interface AiBrowserExploreResult {
  ok: boolean;
  passed: boolean;
  summary: string;
  recordedActions: BrowserAction[];
  screenshots: BrowserScreenshotArtifact[];
  browserConsoleErrors: string[];
  browserNetworkErrors: string[];
  networkAnomalies?: BrowserNetworkAnomaly[];
  pageHtmlDigest?: PageHtmlDigest;
  rounds: number;
  log: string;
  cliUsed: string;
  durationMs: number;
  error?: string;
}

export type AiCliProviderId = 'claude' | 'codex' | 'gemini' | 'opencode' | 'qoder' | 'custom';

export interface AiCliConfig {
  provider: AiCliProviderId;
  command?: string;
  extraArgs?: string;
  customArgsTemplate?: string;
  timeoutSec?: number;
}

export interface DetectedAiCli {
  id: AiCliProviderId;
  name: string;
  binary: string;
  description: string;
  installed: boolean;
  resolvedPath?: string;
  version?: string;
  installCommand?: string;
}

export interface ScenarioStep {
  id: string;
  name: string;
  kind: ScenarioStepKind;
  enabled?: boolean;
  command?: string;
  cwd?: string;
  timeoutMs?: number;
  expectOutputContains?: string;
  pattern?: string;
  useRegex?: boolean;
  sinceStepStart?: boolean;
  delayMs?: number;
  aiPrompt?: string;
  aiProvider?: AiCliProviderId;
  browserActions?: BrowserAction[];
  browserHeaded?: boolean;
  browserFailOnConsoleError?: boolean;
  browserFailOnNetworkError?: boolean;
}

export interface ServiceScenario {
  id: string;
  name: string;
  description?: string;
  presetId?: string;
  autoStartService?: boolean;
  stopAfterRun?: boolean;
  readyTimeoutMs?: number;
  steps: ScenarioStep[];
  createdAt: number;
  updatedAt: number;
}

export type ScenarioRunStatus = 'running' | 'passed' | 'failed' | 'cancelled';
export type ScenarioStepStatus =
  | 'pending'
  | 'running'
  | 'passed'
  | 'failed'
  | 'skipped'
  | 'cancelled';

export interface ScenarioStepResult {
  stepId: string;
  name: string;
  kind: ScenarioStepKind;
  status: ScenarioStepStatus;
  startedAt?: number;
  finishedAt?: number;
  durationMs?: number;
  exitCode?: number | null;
  command?: string;
  output?: string;
  matchedLogLine?: string;
  matchedLogEntryId?: number;
  screenshots?: BrowserScreenshotArtifact[];
  browserConsoleErrors?: string[];
  browserNetworkErrors?: string[];
  error?: string;
}

export interface ScenarioRunRecord {
  runId: string;
  serviceId: string;
  scenarioId: string;
  scenarioName: string;
  presetName?: string;
  status: ScenarioRunStatus;
  autoStarted?: boolean;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  steps: ScenarioStepResult[];
  serviceErrorLines?: string[];
  error?: string;
}

export interface ScenarioCommandSuggestion {
  label: string;
  command: string;
  description: string;
}

export interface ServiceConfig {
  id: string;
  name: string;
  type: ServiceType;
  category?: string;
  cwd: string;
  wslDistro?: string;
  command: string;
  args?: string;
  port?: number;
  basePath?: string;
  springBuildTool?: 'maven' | 'gradle' | 'jar' | 'custom';
  jvmArgs?: string;
  springConfigFiles?: string[];
  discoveredEnvFiles?: string[];
  envGroupIds: string[];
  vars: EnvVarItem[];
  presets: EnvPreset[];
  activePresetId?: string;
  readyPattern?: string;
  requiredRuntime?: RuntimeRequirement;
  javaRuntimeId?: string;
  nodeRuntimeId?: string;
  mavenRuntimeId?: string;
  gradleRuntimeId?: string;
  setupCommand?: string;
  autoSetupOnMissing?: boolean;
  uniapp?: UniAppServiceConfig;
  scenarios?: ServiceScenario[];
  createdAt: number;
  updatedAt: number;
}

export interface ServiceGroupItem {
  serviceId: string;
  presetId?: string;
  delayMs?: number;
  waitForReady?: boolean;
  dependsOn?: string[];
}

export interface GroupScenarioParamItem {
  key: string;
  label?: string;
  value: string;
  secret?: boolean;
  description?: string;
}

export interface PlaywrightAuthRoleInfo {
  role: string;
  filePath?: string;
  updatedAt: number;
  cookieCount: number;
  originCount: number;
  bytes: number;
}

export interface ActiveAuthCaptureInfo {
  sessionId: string;
  groupId: string;
  role: string;
  targetUrl: string;
  startedAt: number;
}

export interface ServiceGroup {
  id: string;
  name: string;
  description?: string;
  color?: string;
  defaultPresetName?: string;
  launchMode: 'sequential' | 'parallel';
  items: ServiceGroupItem[];
  vars?: EnvVarItem[];
  scenarios?: GroupScenario[];
  scenarioParams?: GroupScenarioParamItem[];
}

export interface GroupScenarioInputField {
  key: string;
  label: string;
  description?: string;
  defaultValue?: string;
  value?: string;
  required?: boolean;
}

export interface GroupScenarioServicePlan {
  serviceId: string;
  serviceName: string;
  needed: boolean;
  reason: string;
  role?: string;
  alreadyRunning?: boolean;
  activePort?: number;
  baseUrl?: string;
  startOrder?: number;
}

export interface GroupScenarioConnectivityCheck {
  id: string;
  status: 'ok' | 'warn' | 'error';
  title: string;
  detail: string;
  suggestedEnvOverride?: {
    serviceId: string;
    key: string;
    value: string;
  };
  applyOverride?: boolean;
}

export type ScenarioAnalysisEvent =
  | { type: 'stage'; message: string }
  | { type: 'activity'; bytes: number; timeoutSec: number }
  | { type: 'error'; error: string }
  | { type: 'result'; suggestedName: string; preflight: GroupScenarioPreflight };

export interface VerifiedBackendEndpoint {
  serviceId: string;
  serviceName: string;
  method: string;
  path: string;
  file: string;
  line: number;
  summary?: string;
}

export interface VerifiedFrontendApiCall {
  serviceId: string;
  serviceName: string;
  method?: string;
  path: string;
  file: string;
  line: number;
}

export interface VerifiedFrontendRoute {
  serviceId: string;
  serviceName: string;
  routePath: string;
  fullEntryPath?: string;
  routerMode?: 'hash' | 'history';
  title?: string;
  component?: string;
  file: string;
}

export interface GroupScenarioSourceVerification {
  status: 'verified' | 'frontend_missing_ui' | 'unmatched';
  matchedBackendEndpoints: VerifiedBackendEndpoint[];
  matchedFrontendApis: VerifiedFrontendApiCall[];
  matchedFrontendRoutes: VerifiedFrontendRoute[];
  missingInFrontendEndpoints: string[];
  warningMessage?: string;
  suggestApiOnlyFallback?: boolean;
}

export interface GroupScenarioPreflight {
  summary: string;
  services: GroupScenarioServicePlan[];
  connectivityChecks: GroupScenarioConnectivityCheck[];
  inputs: GroupScenarioInputField[];
  suggestedStartServiceId?: string;
  suggestedStartUrl?: string;
  suggestedExpectedResult?: string;
  suggestedExpectedOutcome?: GroupScenarioExpectedOutcome;
  suggestedRunMode?: GroupScenarioRunMode;
  sourceVerification?: GroupScenarioSourceVerification;
  analyzedAt: number;
  cliUsed?: string;
}

export interface GroupScenarioFrozenAction {
  id: string;
  serviceId?: string;
  kind: BrowserActionKind;
  label?: string;
  url?: string;
  selector?: string;
  value?: string;
  timeoutMs?: number;
  delayMs?: number;
}

export type GroupScenarioRunMode =
  | 'playwright_ai'
  | 'playwright_replay'
  | 'ai'
  | 'frozen_replay'
  | 'api_only';

export type GroupScenarioExpectedOutcome = 'positive' | 'auth_denial' | 'fault_injection';

export interface GroupScenario {
  id: string;
  name: string;
  goal: string;
  expectedOutcome?: GroupScenarioExpectedOutcome;
  expectedResult?: string;
  presetName?: string;
  startServiceId?: string;
  startUrl?: string;
  preflight?: GroupScenarioPreflight;
  requiredServiceIds?: string[];
  testData?: string;
  inputValues?: Record<string, string>;
  customParams?: GroupScenarioParamItem[];
  frozenActions?: GroupScenarioFrozenAction[];
  playwrightSpec?: string;
  playwrightSpecUpdatedAt?: number;
  stopStartedServicesAfterRun?: boolean;
  headed?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface GroupScenarioCheckpoint {
  id: string;
  title: string;
  serviceId?: string;
  serviceName?: string;
  status: 'pending' | 'running' | 'passed' | 'failed';
  detail?: string;
  expected?: string;
  actual?: string;
  screenshotUrl?: string;
  screenshotLabel?: string;
  durationMs?: number;
}

export interface CorrelatedServiceError {
  serviceId: string;
  serviceName: string;
  ts: number;
  level: string;
  line: string;
}

export interface GroupScenarioRunRecord {
  runId: string;
  groupId: string;
  groupName: string;
  scenarioId: string;
  scenarioName: string;
  goal: string;
  mode: GroupScenarioRunMode;
  status: ScenarioRunStatus;
  phaseLabel?: string;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  startedServiceIds: string[];
  activeServices: Array<{
    serviceId: string;
    serviceName: string;
    port?: number;
    configuredPort?: number;
    actualPort?: number;
    basePath?: string;
    entryUrl?: string;
    baseUrl?: string;
  }>;
  checkpoints: GroupScenarioCheckpoint[];
  recordedActions: GroupScenarioFrozenAction[];
  screenshots: BrowserScreenshotArtifact[];
  browserConsoleErrors: string[];
  browserNetworkErrors: string[];
  correlatedBackendErrors: CorrelatedServiceError[];
  diagnosisBundle?: CrossEndDiagnosisBundle;
  playwrightSpec?: string;
  playwrightAssertionsCount?: number;
  playwrightHealAttempts?: number;
  authStateRoles?: string[];
  summary?: string;
  failureReason?: string;
  expectedBehavior?: string;
  actualBehavior?: string;
  rootCauseAnalysis?: string;
  log: string;
  cliUsed?: string;
  error?: string;
}

export interface McpConfig {
  enabled: boolean;
  mode: 'readonly' | 'full';
  modeConfirmedByUser?: boolean;
}

export interface ConfigLoadWarning {
  kind: 'parse_error' | 'read_error';
  path: string;
  message: string;
  recoveryHint: string;
}

export interface McpCallRecord {
  id: number;
  ts: number;
  tool: string;
  summary: string;
  ok: boolean;
  durationMs: number;
  error?: string;
}

export type McpServerTransport = 'stdio' | 'http';

export interface ManagedMcpServer {
  id: string;
  name: string;
  description?: string;
  transport: McpServerTransport;
  enabled: boolean;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  enabledTools?: string[];
  targetClientIds?: string[];
  updatedAt?: number;
}

export interface McpHubConfig {
  servers: ManagedMcpServer[];
  enabledClientIds?: string[];
}

export interface McpHubClientInfo {
  id: string;
  name: string;
  category: 'cli' | 'ide';
  format: 'json_mcpServers' | 'codex_toml' | 'opencode_json';
  configPath: string;
  dirExists: boolean;
  fileExists: boolean;
  existingServerNames: string[];
}

export interface McpHubSyncClientResult {
  clientId: string;
  clientName: string;
  configPath: string;
  ok: boolean;
  writtenCount: number;
  removedCount: number;
  error?: string;
}

export interface AppConfig {
  version: number;
  services: ServiceConfig[];
  envGroups: EnvGroup[];
  groups: ServiceGroup[];
  globalPresetNames: string[];
  recentScanPaths: string[];
  runtimeStorageDir?: string;
  customRuntimes: RuntimeInstall[];
  mcp?: McpConfig;
  mcpHub?: McpHubConfig;
  aiCli?: AiCliConfig;
  npmRegistry?: string;
  uniapp?: UniAppToolsConfig;
}

export type DependencyHealth = 'ok' | 'missing' | 'outdated' | 'unknown';

export interface ServiceDependencyStatus {
  serviceId: string;
  status: DependencyHealth;
  kind: 'node' | 'maven' | 'gradle' | 'custom' | 'none';
  packageManager?: 'pnpm' | 'yarn' | 'bun' | 'npm' | 'maven' | 'gradle';
  suggestedCommand?: string;
  effectiveCommand?: string;
  reason?: string;
  workspaceRoot?: string;
  isRunningSetup?: boolean;
}

export type ServiceRuntimeStatus = 'stopped' | 'starting' | 'running' | 'stopping' | 'error';

export type ServiceReadinessStatus = 'pending' | 'ready' | 'timeout' | 'failed';
export type ServiceReadinessMethod = 'tcp' | 'http' | 'regex' | 'process';

export interface ServiceReadinessInfo {
  status: ServiceReadinessStatus;
  method: ServiceReadinessMethod;
  durationMs?: number;
  reason?: string;
}

export interface ServiceHttpProbeResult {
  ok: boolean;
  url: string;
  method: string;
  status: number | null;
  expectedStatus: number | null;
  latencyMs: number;
  bodyMatch: boolean | null;
  bodyPreview: string;
  error: string | null;
}

export interface ServiceRuntime {
  wslDistro?: string;
  serviceId: string;
  status: ServiceRuntimeStatus;
  readiness?: ServiceReadinessInfo;
  pid?: number;
  startedAt?: number;
  readyAt?: number;
  startupDurationMs?: number;
  prevStartupDurationMs?: number;
  stoppedAt?: number;
  exitCode?: number | null;
  activePresetId?: string;
  activePresetName?: string;
  configuredPort?: number;
  actualPort?: number;
  portPidVerified?: boolean;
  detectedPort?: number;
  entryUrl?: string;
  detectedUrls: string[];
  startupKeyLines?: string[];
  errorCount: number;
  warnCount: number;
  logCount: number;
  memoryMb?: number;
  resolvedCommand?: string;
  lastError?: string;
  preparing?: boolean;
}

export type LogLevel = 'ERROR' | 'WARN' | 'INFO' | 'DEBUG' | 'PLAIN' | 'SYSTEM';

export interface LogEntry {
  id: number;
  serviceId: string;
  ts: number;
  stream: 'stdout' | 'stderr' | 'system';
  level: LogLevel;
  raw: string;
  plain: string;
}

export interface ResolvedEnvEntry {
  key: string;
  value: string;
  source: string;
  secret?: boolean;
}

export interface McpClientStatus {
  id: 'cursor' | 'claude' | 'codex' | 'windsurf';
  name: string;
  description: string;
  configPath: string;
  dirExists: boolean;
  fileExists: boolean;
  installed: boolean;
  transport?: 'http' | 'stdio' | null;
}

export interface LoadedEnvFileInfo {
  path: string;
  resolvedPath: string;
  exists: boolean;
  count: number;
}

export interface ResolvedEnvPreview {
  command: string;
  cwd: string;
  port?: number;
  basePath?: string;
  entryUrl?: string;
  springProfile?: string;
  presetName?: string;
  resolvedRuntimes?: {
    java?: RuntimeInstall;
    node?: RuntimeInstall;
    maven?: RuntimeInstall;
    gradle?: RuntimeInstall;
  };
  envEntries: ResolvedEnvEntry[];
  loadedFiles: LoadedEnvFileInfo[];
}

export interface PortInfo {
  port: number;
  protocol: string;
  localAddress: string;
  pid: number;
  processName: string;
  state: string;
  matchedServiceIds: string[];
}

export interface ScannedServiceCandidate {
  tempId: string;
  name: string;
  type: ServiceType;
  cwd: string;
  command: string;
  args?: string;
  port?: number;
  portExplicit?: boolean;
  portConflictWarning?: string;
  basePath?: string;
  entryUrl?: string;
  framework?: string;
  uniapp?: UniAppServiceConfig;
  springBuildTool?: 'maven' | 'gradle' | 'jar' | 'custom';
  springProfiles: string[];
  springConfigFiles: string[];
  envFiles: string[];
  scripts?: string[];
  requiredRuntime?: RuntimeRequirement;
  description: string;
  alreadyExists?: boolean;
}

export interface LaunchOption {
  label: string;
  command: string;
  category: 'task' | 'module' | 'mainClass' | 'jar' | 'script';
  buildTool?: 'maven' | 'gradle' | 'jar' | 'custom';
  description?: string;
}

export interface UpdateAssetInfo {
  name: string;
  size: number;
  downloadUrl: string;
  sha256?: string;
}

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  releaseName: string;
  releaseNotes: string;
  publishedAt?: string;
  releaseUrl: string;
  installKind: 'installed' | 'dev';
  canSelfUpdate: boolean;
  currentExePath?: string;
  setupAsset?: UpdateAssetInfo;
  checkedAt: number;
}

export interface UpdateDownloadTask {
  status: 'idle' | 'downloading' | 'ready' | 'applying' | 'error';
  variant?: 'setup';
  version?: string;
  assetName?: string;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  savedPath?: string;
  sha256?: string;
  message: string;
}

export interface WorkspaceFileEntry {
  name: string;
  path: string;
  isDir: boolean;
  size?: number;
  mtimeMs?: number;
  children?: WorkspaceFileEntry[];
  /** Present in lazy directory mode when children are not yet loaded */
  hasChildren?: boolean;
}

export interface WorkspaceFileTreeResponse {
  root: string;
  dir?: string;
  lazy?: boolean;
  truncated: boolean;
  entries: WorkspaceFileEntry[];
}

export interface WorkspaceFileContentResponse {
  path: string;
  size: number;
  mtimeMs: number;
  isBinary: boolean;
  encoding?: 'utf-8' | 'gb18030';
  content?: string;
}

export interface WorkspaceFileSaveResponse {
  ok: boolean;
  path: string;
  size: number;
  mtimeMs: number;
}

export interface WorkspaceLineBlameResponse {
  isGitRepo: boolean;
  available: boolean;
  commit?: string;
  author?: string;
  authorMail?: string;
  authorTimeMs?: number;
  summary?: string;
  uncommitted?: boolean;
}

export type WorkspaceSearchMode = 'text' | 'endpoints' | 'files';

export interface WorkspaceSearchRequest {
  mode: WorkspaceSearchMode;
  query: string;
  serviceIds?: string[];
  caseSensitive?: boolean;
  wholeWord?: boolean;
  regex?: boolean;
  fileMask?: string;
  includeIgnored?: boolean;
  httpMethod?: string;
  maxResults?: number;
}

export interface WorkspaceSearchMatch {
  serviceId: string;
  serviceName: string;
  path: string;
  fileName: string;
  line?: number;
  column?: number;
  matchLength?: number;
  lineText?: string;
  httpMethod?: string;
  endpointPath?: string;
  endpointKind?: 'definition' | 'client';
  framework?: string;
  size?: number;
  mtimeMs?: number;
  score?: number;
}

export interface WorkspaceSearchResponse {
  mode: WorkspaceSearchMode;
  query: string;
  matches: WorkspaceSearchMatch[];
  truncated: boolean;
  scannedFiles: number;
  scannedServices: number;
  durationMs: number;
}

export interface McpToolSchemaIssue {
  path: string;
  severity: 'fixed' | 'error';
  message: string;
}

export interface McpUpstreamToolInfo {
  name: string;
  exposedName: string;
  /** Unshortened `${prefix}__${name}` when exposedName was auto-shortened */
  fullExposedName?: string;
  /** True when exposedName was auto-shortened to stay within client 64-char limits */
  nameShortened?: boolean;
  description?: string;
  inputSchema?: Record<string, unknown>;
  /** False when the tool's inputSchema is incompatible/invalid and isolated from exposure */
  schemaValid?: boolean;
  /** Schema normalization fixes or validation errors detected for this tool */
  schemaIssues?: McpToolSchemaIssue[];
  /** Concise reason why this tool was isolated from client exposure */
  isolatedReason?: string;
}

export type McpUpstreamConnectionState = 'idle' | 'connecting' | 'connected' | 'error' | 'disabled';

export interface McpUpstreamServerStatus {
  serverId: string;
  serverName: string;
  prefix: string;
  state: McpUpstreamConnectionState;
  tools: McpUpstreamToolInfo[];
  isolatedToolCount?: number;
  lastCheckedAt?: number;
  latencyMs?: number;
  error?: string;
  errorDetail?: string;
  suggestion?: string;
}

export type McpGatewayClientConnectionState =
  | 'ready'
  | 'needs_update'
  | 'gateway_disabled'
  | 'gateway_unreachable'
  | 'not_installed';

export interface McpGatewayClientStatus {
  id: string;
  name: string;
  category: 'cli' | 'ide';
  format: 'json_mcpServers' | 'codex_toml' | 'opencode_json';
  configPath: string;
  detected: boolean;
  fileExists: boolean;
  installed: boolean;
  enabledInClient: boolean;
  transport: 'http' | 'stdio' | null;
  configuredUrl?: string;
  urlMatches: boolean;
  tokenMatches: boolean;
  connectionState: McpGatewayClientConnectionState;
  statusNote: string;
  otherServerCount: number;
}

export interface McpGatewayClientInjectBatchItem {
  clientId: string;
  clientName: string;
  ok: boolean;
  message?: string;
  error?: string;
}

export interface McpGatewayProbeStep {
  id: string;
  label: string;
  status: 'pass' | 'warn' | 'fail';
  detail?: string;
  durationMs?: number;
}

export interface McpGatewayIsolatedToolDiag {
  serverId: string;
  serverName: string;
  toolName: string;
  exposedName: string;
  issuePath: string;
  reason: string;
}

export interface McpGatewayProbeResult {
  ok: boolean;
  endpoint: string;
  statusCode?: number;
  latencyMs: number;
  serverVersion?: string;
  totalTools?: number;
  error?: string;
  checkedAt: number;
  steps?: McpGatewayProbeStep[];
  isolatedTools?: McpGatewayIsolatedToolDiag[];
}

export interface McpGatewaySummary {
  enabled: boolean;
  endpoint: string;
  authToken: string;
  builtinToolCount: number;
  upstreamToolCount: number;
  connectedServerCount: number;
  enabledServerCount: number;
  recentCallCount?: number;
  lastCallAt?: number;
}

export interface McpOnlineSearchItem {
  id: string;
  source: 'registry' | 'npm';
  name: string;
  title: string;
  description: string;
  version?: string;
  homepageUrl?: string;
  transport: McpServerTransport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  requiresConfig?: boolean;
  configHint?: string;
}

export type WsServerMessage =
  | { type: 'snapshot'; runtimes: Record<string, ServiceRuntime> }
  | { type: 'status'; runtime: ServiceRuntime }
  | { type: 'logs'; serviceId: string; entries: LogEntry[] }
  | { type: 'logs_cleared'; serviceId: string }
  | { type: 'config_updated'; config: AppConfig }
  | { type: 'runtime_download'; task: RuntimeDownloadTask }
  | { type: 'app_update'; task: UpdateDownloadTask }
  | { type: 'scenario_run'; run: ScenarioRunRecord }
  | { type: 'group_scenario_run'; run: GroupScenarioRunRecord };
