export type ServiceType = 'spring' | 'node' | 'custom';

export interface EnvVarItem {
  key: string;
  value: string;
  enabled?: boolean;
  comment?: string;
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

export interface ServiceConfig {
  id: string;
  name: string;
  type: ServiceType;
  category?: string;
  cwd: string;
  command: string;
  args?: string;
  port?: number;
  springBuildTool?: 'maven' | 'gradle' | 'jar' | 'custom';
  jvmArgs?: string;
  springConfigFiles?: string[];
  discoveredEnvFiles?: string[];
  envGroupIds: string[];
  vars: EnvVarItem[];
  presets: EnvPreset[];
  activePresetId?: string;
  readyPattern?: string;
  createdAt: number;
  updatedAt: number;
}

export interface ServiceGroupItem {
  serviceId: string;
  presetId?: string;
  delayMs?: number;
  waitForReady?: boolean;
}

export interface ServiceGroup {
  id: string;
  name: string;
  description?: string;
  color?: string;
  defaultPresetName?: string;
  launchMode: 'sequential' | 'parallel';
  items: ServiceGroupItem[];
}

export interface AppConfig {
  version: number;
  services: ServiceConfig[];
  envGroups: EnvGroup[];
  groups: ServiceGroup[];
  globalPresetNames: string[];
  recentScanPaths: string[];
}

export type ServiceRuntimeStatus = 'stopped' | 'starting' | 'running' | 'stopping' | 'error';

export interface ServiceRuntime {
  serviceId: string;
  status: ServiceRuntimeStatus;
  pid?: number;
  startedAt?: number;
  stoppedAt?: number;
  exitCode?: number | null;
  activePresetId?: string;
  activePresetName?: string;
  detectedPort?: number;
  detectedUrls: string[];
  errorCount: number;
  warnCount: number;
  logCount: number;
  memoryMb?: number;
  resolvedCommand?: string;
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
  springProfile?: string;
  presetName?: string;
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
  springBuildTool?: 'maven' | 'gradle' | 'jar' | 'custom';
  springProfiles: string[];
  springConfigFiles: string[];
  envFiles: string[];
  scripts?: string[];
  description: string;
  alreadyExists?: boolean;
}

export type WsServerMessage =
  | { type: 'snapshot'; runtimes: Record<string, ServiceRuntime> }
  | { type: 'status'; runtime: ServiceRuntime }
  | { type: 'logs'; serviceId: string; entries: LogEntry[] }
  | { type: 'logs_cleared'; serviceId: string }
  | { type: 'config_updated'; config: AppConfig };
