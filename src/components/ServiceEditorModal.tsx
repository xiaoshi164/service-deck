import React, { useEffect, useState } from 'react';
import { Check, Coffee, Cpu, FolderOpen, HardDrive, Hexagon, RefreshCw, Sparkles, X } from 'lucide-react';
import type {
  LaunchOption,
  RuntimeInstall,
  ServiceConfig,
  ServiceGroup,
  ServiceType,
} from '../../shared/types';
import { api } from '../lib/api';

type SpringBuildTool = 'maven' | 'gradle' | 'jar' | 'custom';

const DEFAULT_SPRING_COMMANDS: Record<SpringBuildTool, string> = {
  maven: 'mvn spring-boot:run',
  gradle: '.\\gradlew.bat bootRun',
  jar: 'java -jar target/app.jar',
  custom: '',
};

const KNOWN_DEFAULT_SPRING_COMMANDS = new Set([
  '',
  'mvn spring-boot:run',
  '.\\mvnw.cmd spring-boot:run',
  './mvnw spring-boot:run',
  'gradle bootRun',
  '.\\gradlew.bat bootRun',
  './gradlew bootRun',
  'java -jar target/app.jar',
]);

function detectSpringToolFromCmd(cmd: string): SpringBuildTool {
  const c = cmd.toLowerCase();
  if (c.includes('mvn') || c.includes('mvnw')) return 'maven';
  if (c.includes('gradle') || c.includes('gradlew')) return 'gradle';
  if (c.includes('-jar')) return 'jar';
  return 'custom';
}

interface ServiceEditorModalProps {
  initial?: ServiceConfig | null;
  installedRuntimes?: RuntimeInstall[];
  groups?: ServiceGroup[];
  defaultGroupId?: string | null;
  onClose: () => void;
  onSave: (
    payload: Partial<ServiceConfig>,
    existingId?: string,
    targetGroupId?: string | null
  ) => Promise<void>;
}

export const ServiceEditorModal: React.FC<ServiceEditorModalProps> = ({
  initial,
  installedRuntimes = [],
  groups = [],
  defaultGroupId = null,
  onClose,
  onSave,
}) => {
  const initialSpringTool: SpringBuildTool = (() => {
    if (initial?.command) {
      const detected = detectSpringToolFromCmd(initial.command);
      if (detected !== 'custom') return detected;
    }
    return initial?.springBuildTool || 'maven';
  })();

  const [name, setName] = useState(initial?.name || '');
  const [type, setType] = useState<ServiceType>(initial?.type || 'spring');
  const [cwd, setCwd] = useState(initial?.cwd || '');
  const [command, setCommand] = useState(initial?.command || DEFAULT_SPRING_COMMANDS.maven);
  const [args, setArgs] = useState(initial?.args || '');
  const [port, setPort] = useState(initial?.port ? String(initial.port) : '');
  const [springBuildTool, setSpringBuildTool] = useState<SpringBuildTool>(initialSpringTool);
  const [jvmArgs, setJvmArgs] = useState(initial?.jvmArgs || '');
  const [readyPattern, setReadyPattern] = useState(initial?.readyPattern || '');
  const [setupCommand, setSetupCommand] = useState(initial?.setupCommand || '');
  const [autoSetupOnMissing, setAutoSetupOnMissing] = useState<boolean>(
    initial ? Boolean(initial.autoSetupOnMissing) : false
  );
  const [javaRuntimeId, setJavaRuntimeId] = useState<string>(initial?.javaRuntimeId || 'auto');
  const [mavenRuntimeId, setMavenRuntimeId] = useState<string>(initial?.mavenRuntimeId || 'auto');
  const [gradleRuntimeId, setGradleRuntimeId] = useState<string>(initial?.gradleRuntimeId || 'auto');
  const [nodeRuntimeId, setNodeRuntimeId] = useState<string>(initial?.nodeRuntimeId || 'auto');
  const [selectedGroupId, setSelectedGroupId] = useState<string>(defaultGroupId || '');
  const [launchOptions, setLaunchOptions] = useState<LaunchOption[]>([]);
  const [detectedProfiles, setDetectedProfiles] = useState<string[]>([]);
  const [detectedEnvFiles, setDetectedEnvFiles] = useState<string[]>([]);
  const [scanningLaunchOpts, setScanningLaunchOpts] = useState(false);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const loadLaunchOptions = async (dirPath: string, cmdText?: string) => {
    const trimmed = dirPath.trim();
    if (!trimmed) {
      setLaunchOptions([]);
      setDetectedProfiles([]);
      setDetectedEnvFiles([]);
      return;
    }
    setScanningLaunchOpts(true);
    try {
      const res = await api.inspectLaunchOptions(trimmed, cmdText);
      setLaunchOptions(res.options || []);
      setDetectedProfiles(res.springProfiles || []);
      setDetectedEnvFiles(res.envFiles || []);
    } catch {
      setLaunchOptions([]);
      setDetectedProfiles([]);
      setDetectedEnvFiles([]);
    } finally {
      setScanningLaunchOpts(false);
    }
  };

  useEffect(() => {
    const trimmed = cwd.trim();
    if (!trimmed) {
      setLaunchOptions([]);
      setDetectedProfiles([]);
      setDetectedEnvFiles([]);
      return;
    }
    const timer = setTimeout(() => {
      void loadLaunchOptions(trimmed, command);
    }, 260);
    return () => clearTimeout(timer);
  }, [cwd, command]);

  const javaRuntimes = installedRuntimes.filter((r) => r.kind === 'java');
  const mavenRuntimes = installedRuntimes.filter((r) => r.kind === 'maven');
  const gradleRuntimes = installedRuntimes.filter((r) => r.kind === 'gradle');
  const nodeRuntimes = installedRuntimes.filter((r) => r.kind === 'node');

  const cmdLower = command.toLowerCase();
  const usesGradlew = cmdLower.includes('gradlew');
  const usesMvnw = cmdLower.includes('mvnw');

  const showMavenSelector =
    (type === 'spring' && (springBuildTool === 'maven' || springBuildTool === 'custom')) ||
    type === 'custom' ||
    mavenRuntimeId !== 'auto';
  const showGradleSelector =
    (type === 'spring' && (springBuildTool === 'gradle' || springBuildTool === 'custom')) ||
    type === 'custom' ||
    gradleRuntimeId !== 'auto';

  const handleTypeChange = (next: ServiceType) => {
    setType(next);
    if (!initial) {
      if (next === 'spring') {
        setSpringBuildTool('maven');
        setCommand(DEFAULT_SPRING_COMMANDS.maven);
        setPort('8080');
      } else if (next === 'node') {
        setCommand('npm run dev');
        setPort('5173');
        setAutoSetupOnMissing(true);
      } else {
        setCommand('');
        setPort('');
        setAutoSetupOnMissing(false);
      }
    }
  };

  const handleSpringToolChange = (next: SpringBuildTool) => {
    setSpringBuildTool(next);
    const trimmed = command.trim();
    if (KNOWN_DEFAULT_SPRING_COMMANDS.has(trimmed) && DEFAULT_SPRING_COMMANDS[next]) {
      setCommand(DEFAULT_SPRING_COMMANDS[next]);
    }
  };

  const handleCommandChange = (val: string) => {
    setCommand(val);
    if (type === 'spring') {
      const detected = detectSpringToolFromCmd(val);
      if (detected !== 'custom' && detected !== springBuildTool) {
        setSpringBuildTool(detected);
      }
    }
  };

  const handlePickFolder = async () => {
    const res = await api.pickFolder();
    if (res.path) {
      setCwd(res.path);
      if (!name) {
        const seg = res.path.split(/[\\/]/).filter(Boolean).pop();
        if (seg) setName(seg);
      }
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !cwd.trim() || !command.trim()) {
      setError('请填写服务名称、工作目录和启动命令');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const payload: Partial<ServiceConfig> = {
        name: name.trim(),
        type,
        cwd: cwd.trim(),
        command: command.trim(),
        args: (args.trim() || null) as unknown as string | undefined,
        port: port ? Number(port) : undefined,
        springBuildTool: type === 'spring' ? springBuildTool : undefined,
        jvmArgs: (type === 'spring' ? jvmArgs.trim() || null : null) as unknown as
          | string
          | undefined,
        readyPattern: (readyPattern.trim() || null) as unknown as string | undefined,
        setupCommand: (setupCommand.trim() || null) as unknown as string | undefined,
        autoSetupOnMissing,
        javaRuntimeId: (type === 'spring' || type === 'custom'
          ? javaRuntimeId === 'auto'
            ? null
            : javaRuntimeId
          : null) as unknown as string | undefined,
        mavenRuntimeId: (type === 'spring' || type === 'custom'
          ? mavenRuntimeId === 'auto'
            ? null
            : mavenRuntimeId
          : null) as unknown as string | undefined,
        gradleRuntimeId: (type === 'spring' || type === 'custom'
          ? gradleRuntimeId === 'auto'
            ? null
            : gradleRuntimeId
          : null) as unknown as string | undefined,
        nodeRuntimeId: (type === 'node' || type === 'custom'
          ? nodeRuntimeId === 'auto'
            ? null
            : nodeRuntimeId
          : null) as unknown as string | undefined,
      };

      if (!initial) {
        const basePort = port ? Number(port) : undefined;
        const presetColors = ['#57965C', '#E5C07B', '#F75464', '#3574F0', '#C77DBB', '#2AACB8'];
        if (type === 'spring' && detectedProfiles.length > 0) {
          payload.presets = detectedProfiles.map((prof, i) => ({
            id: `preset-${Date.now()}-${i}`,
            name: prof,
            color: presetColors[i % presetColors.length],
            springProfile: prof,
            port: basePort,
          }));
          payload.activePresetId = payload.presets[0].id;
        } else if (type === 'node' && detectedEnvFiles.length > 0) {
          payload.presets = detectedEnvFiles.map((ef, i) => ({
            id: `preset-${Date.now()}-${i}`,
            name: ef === '.env' ? 'default' : ef.replace(/^\.env\./, ''),
            color: presetColors[i % presetColors.length],
            envFiles:
              ef === '.env'
                ? ['.env']
                : ['.env', ef].filter((x) => detectedEnvFiles.includes(x)),
            port: basePort,
          }));
          payload.activePresetId = payload.presets[0].id;
          payload.discoveredEnvFiles = detectedEnvFiles;
        } else {
          payload.presets = [];
          payload.activePresetId = undefined;
        }
      }

      await onSave(payload, initial?.id, !initial ? selectedGroupId || null : undefined);
      onClose();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
      <div className="w-full max-w-xl max-h-[90vh] bg-[#2b2d30] border border-[#43454a] rounded-lg shadow-2xl overflow-hidden flex flex-col">
        <div className="flex items-center justify-between px-4 py-3 border-b border-[#393b40] shrink-0">
          <h2 className="text-sm font-semibold text-white">
            {initial ? `编辑服务：${initial.name}` : '新建服务启动项'}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded hover:bg-[#393b40] text-[#9da0a8] hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-4 space-y-3.5 overflow-y-auto">
          {/* Service Type Selector (isolates Java vs Node when editing an existing typed project) */}
          {(() => {
            const allTypeOpts = [
              { id: 'spring' as const, label: 'Java / Spring Boot', icon: Coffee, color: 'text-[#6aab73]' },
              { id: 'node' as const, label: 'Node.js / 前端', icon: Hexagon, color: 'text-[#e5c07b]' },
              { id: 'custom' as const, label: '自定义命令', icon: Cpu, color: 'text-[#56a8f5]' },
            ];
            const visibleTypeOpts =
              initial?.type === 'spring'
                ? allTypeOpts.filter((o) => o.id === 'spring' || o.id === 'custom')
                : initial?.type === 'node'
                  ? allTypeOpts.filter((o) => o.id === 'node' || o.id === 'custom')
                  : allTypeOpts;
            return (
              <div className={`grid gap-2 ${visibleTypeOpts.length === 2 ? 'grid-cols-2' : 'grid-cols-3'}`}>
                {visibleTypeOpts.map((opt) => {
                  const Icon = opt.icon;
                  const active = type === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => handleTypeChange(opt.id)}
                      className={`flex items-center justify-center gap-1.5 py-2 rounded-md border text-xs font-medium cursor-pointer ${
                        active
                          ? 'bg-[#2e436e] border-[#3574f0] text-white'
                          : 'bg-[#1e1f22] border-[#393b40] text-[#9da0a8] hover:text-white'
                      }`}
                    >
                      <Icon className={`w-3.5 h-3.5 ${opt.color}`} />
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            );
          })()}

          <div className="grid grid-cols-2 gap-3">
            <div className="col-span-2 sm:col-span-1">
              <label className="block text-xs text-[#9da0a8] mb-1">服务名称 *</label>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如: order-service"
                className="w-full h-8 px-2.5 rounded bg-[#1e1f22] border border-[#393b40] focus:border-[#3574f0] text-xs text-white outline-none"
              />
            </div>

            <div className="col-span-2 sm:col-span-1">
              <label className="block text-xs text-[#9da0a8] mb-1">默认端口（用于端口冲突检测）</label>
              <input
                type="number"
                value={port}
                onChange={(e) => setPort(e.target.value)}
                placeholder="例如: 8080"
                className="w-full h-8 px-2.5 rounded bg-[#1e1f22] border border-[#393b40] focus:border-[#3574f0] text-xs text-white outline-none"
              />
            </div>

            <div className="col-span-2">
              <label className="block text-xs text-[#9da0a8] mb-1">项目工作目录 (Working Directory) *</label>
              <div className="flex gap-1.5">
                <input
                  value={cwd}
                  onChange={(e) => setCwd(e.target.value)}
                  placeholder="D:\Projects\my-service"
                  className="flex-1 h-8 px-2.5 rounded bg-[#1e1f22] border border-[#393b40] focus:border-[#3574f0] text-xs font-mono text-white outline-none"
                />
                <button
                  type="button"
                  onClick={handlePickFolder}
                  className="px-2.5 h-8 rounded bg-[#313338] hover:bg-[#393b40] border border-[#43454a] text-xs text-[#dfe1e5] flex items-center gap-1 cursor-pointer"
                >
                  <FolderOpen className="w-3.5 h-3.5 text-[#e5c07b]" />
                  浏览
                </button>
              </div>
            </div>

            {type === 'spring' && (
              <>
                <div className="col-span-2 sm:col-span-1">
                  <label className="block text-xs text-[#9da0a8] mb-1">构建 / 运行方式</label>
                  <select
                    value={springBuildTool}
                    onChange={(e) =>
                      handleSpringToolChange(e.target.value as SpringBuildTool)
                    }
                    className="w-full h-8 px-2 rounded bg-[#1e1f22] border border-[#393b40] focus:border-[#3574f0] text-xs text-white outline-none"
                  >
                    <option value="maven">Maven (spring-boot:run)</option>
                    <option value="gradle">Gradle (bootRun)</option>
                    <option value="jar">可执行 JAR (java -jar)</option>
                    <option value="custom">自定义命令</option>
                  </select>
                </div>
                <div className="col-span-2 sm:col-span-1">
                  <label className="block text-xs text-[#9da0a8] mb-1">基础 JVM 参数 (VM Options)</label>
                  <input
                    value={jvmArgs}
                    onChange={(e) => setJvmArgs(e.target.value)}
                    placeholder="-Xms256m -Xmx1024m"
                    className="w-full h-8 px-2.5 rounded bg-[#1e1f22] border border-[#393b40] focus:border-[#3574f0] text-xs font-mono text-white outline-none"
                  />
                </div>
              </>
            )}

            <div className="col-span-2">
              <div className="flex items-center justify-between gap-2 mb-1">
                <label className="text-xs text-[#9da0a8]">启动命令 *</label>
                {type === 'spring' && (
                  <div className="flex items-center gap-1">
                    {springBuildTool === 'maven' && (
                      <>
                        <button
                          type="button"
                          onClick={() => handleCommandChange('mvn spring-boot:run')}
                          className="px-1.5 py-0.5 rounded bg-[#1e1f22] hover:bg-[#313338] border border-[#393b40] text-[10px] font-mono text-[#c8cbd2] cursor-pointer"
                        >
                          mvn
                        </button>
                        <button
                          type="button"
                          onClick={() => handleCommandChange('.\\mvnw.cmd spring-boot:run')}
                          className="px-1.5 py-0.5 rounded bg-[#1e1f22] hover:bg-[#313338] border border-[#393b40] text-[10px] font-mono text-[#c8cbd2] cursor-pointer"
                        >
                          mvnw Wrapper
                        </button>
                      </>
                    )}
                    {springBuildTool === 'gradle' && (
                      <>
                        <button
                          type="button"
                          onClick={() => handleCommandChange('.\\gradlew.bat bootRun')}
                          className="px-1.5 py-0.5 rounded bg-[#1e1f22] hover:bg-[#313338] border border-[#393b40] text-[10px] font-mono text-[#c8cbd2] cursor-pointer"
                        >
                          gradlew Wrapper
                        </button>
                        <button
                          type="button"
                          onClick={() => handleCommandChange('gradle bootRun')}
                          className="px-1.5 py-0.5 rounded bg-[#1e1f22] hover:bg-[#313338] border border-[#393b40] text-[10px] font-mono text-[#c8cbd2] cursor-pointer"
                        >
                          gradle
                        </button>
                      </>
                    )}
                    {springBuildTool === 'jar' && (
                      <button
                        type="button"
                        onClick={() => handleCommandChange('java -jar target/app.jar')}
                        className="px-1.5 py-0.5 rounded bg-[#1e1f22] hover:bg-[#313338] border border-[#393b40] text-[10px] font-mono text-[#c8cbd2] cursor-pointer"
                      >
                        java -jar
                      </button>
                    )}
                  </div>
                )}
              </div>
              <input
                value={command}
                onChange={(e) => handleCommandChange(e.target.value)}
                placeholder={
                  type === 'spring'
                    ? springBuildTool === 'gradle'
                      ? '.\\gradlew.bat bootRun 或 gradle bootRun'
                      : springBuildTool === 'jar'
                        ? 'java -jar target/app.jar'
                        : 'mvn spring-boot:run 或 .\\mvnw.cmd spring-boot:run'
                    : type === 'node'
                      ? 'pnpm dev 或 npm run dev'
                      : 'python app.py'
                }
                className="w-full h-8 px-2.5 rounded bg-[#1e1f22] border border-[#393b40] focus:border-[#3574f0] text-xs font-mono text-[#7ec787] outline-none"
              />

              {/* Auto-discovered launch options for current project directory (clean card list) */}
              {cwd.trim() &&
                (() => {
                  const visibleLaunchOptions = launchOptions.filter((opt) => {
                    if (type === 'spring') return opt.category !== 'script';
                    if (type === 'node') return opt.category === 'script';
                    return true;
                  });
                  const categoryMeta: Record<
                    LaunchOption['category'],
                    { label: string; cls: string }
                  > = {
                    task: {
                      label: '任务',
                      cls: 'bg-[#3574f0]/18 text-[#70b8ff] border-[#3574f0]/35',
                    },
                    module: {
                      label: '模块',
                      cls: 'bg-[#c77dbb]/18 text-[#c77dbb] border-[#c77dbb]/35',
                    },
                    mainClass: {
                      label: '启动类',
                      cls: 'bg-[#4ade80]/15 text-[#4ade80] border-[#4ade80]/30',
                    },
                    jar: {
                      label: 'JAR',
                      cls: 'bg-[#f0c674]/15 text-[#f0c674] border-[#f0c674]/35',
                    },
                    script: {
                      label: '脚本',
                      cls: 'bg-[#38bdf8]/15 text-[#38bdf8] border-[#38bdf8]/35',
                    },
                  };
                  return (
                    <div className="mt-2 p-2.5 rounded-lg bg-[#1c1e24] border border-[#393b40] space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[11px] text-[#9da0a8] flex items-center gap-1">
                          <Sparkles className="w-3 h-3 text-[#56a8f5]" />
                          {scanningLaunchOpts
                            ? '正在扫描当前项目可用的启动方式...'
                            : visibleLaunchOptions.length > 0
                              ? `当前项目检测到 ${visibleLaunchOptions.length} 种启动方式（点击选择）`
                              : '未在项目目录中检测到额外的模块 / 任务 / 启动类'}
                        </span>
                        <button
                          type="button"
                          onClick={() => void loadLaunchOptions(cwd, command)}
                          disabled={scanningLaunchOpts}
                          className="text-[10.5px] text-[#56a8f5] hover:underline flex items-center gap-0.5 cursor-pointer"
                        >
                          <RefreshCw
                            className={`w-3 h-3 ${scanningLaunchOpts ? 'animate-spin' : ''}`}
                          />
                          刷新
                        </button>
                      </div>
                      {visibleLaunchOptions.length > 0 && (
                        <div className="max-h-44 overflow-y-auto space-y-1.5 pr-0.5">
                          {visibleLaunchOptions.map((opt) => {
                            const active = command.trim() === opt.command.trim();
                            const badge = categoryMeta[opt.category];
                            return (
                              <button
                                key={opt.command}
                                type="button"
                                onClick={() => {
                                  setCommand(opt.command);
                                  if (opt.buildTool) {
                                    setSpringBuildTool(opt.buildTool);
                                  } else if (type === 'spring') {
                                    const detected = detectSpringToolFromCmd(opt.command);
                                    if (detected !== 'custom') setSpringBuildTool(detected);
                                  }
                                }}
                                title={`${opt.command}${opt.description ? `\n${opt.description}` : ''}`}
                                className={`w-full px-2.5 py-2 rounded-lg border flex items-center gap-2.5 text-left cursor-pointer transition-colors ${
                                  active
                                    ? 'bg-[#3574f0]/20 border-[#3574f0] text-white'
                                    : 'bg-[#141518] border-white/[0.08] text-[#d5d8e0] hover:border-[#3574f0]/55 hover:bg-white/[0.03]'
                                }`}
                              >
                                <span
                                  className={`shrink-0 w-12 text-center py-0.5 rounded border text-[10px] font-medium ${badge.cls}`}
                                >
                                  {badge.label}
                                </span>
                                <div className="flex-1 min-w-0">
                                  <div className="text-xs font-medium truncate">{opt.label}</div>
                                  <div className="text-[10.5px] font-mono text-[#7c8393] truncate mt-0.5">
                                    {opt.command}
                                  </div>
                                </div>
                                {active && (
                                  <span className="shrink-0 inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-[#4ade80]/15 text-[#4ade80] text-[10px] font-medium">
                                    <Check className="w-3 h-3" /> 已选
                                  </span>
                                )}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })()}
            </div>

            {!initial && groups.length > 0 && (
              <div className="col-span-2">
                <label className="block text-xs text-[#9da0a8] mb-1">归属自定义分组（可选）</label>
                <select
                  value={selectedGroupId}
                  onChange={(e) => setSelectedGroupId(e.target.value)}
                  className="w-full h-8 px-2 rounded bg-[#1e1f22] border border-[#393b40] focus:border-[#3574f0] text-xs text-white outline-none"
                >
                  <option value="">不加入分组（放在未分组服务）</option>
                  {groups.map((g) => (
                    <option key={g.id} value={g.id}>
                      {g.name} ({g.items.length} 个服务)
                    </option>
                  ))}
                </select>
              </div>
            )}

            {/* Runtime Version Selectors directly inside Create/Edit Service Modal */}
            <div className="col-span-2 p-3 rounded-lg bg-[#212328] border border-[#393b40] space-y-2">
              <div className="flex items-center gap-1.5 text-xs font-medium text-[#e6e8ee]">
                <HardDrive className="w-3.5 h-3.5 text-[#4ade80]" />
                <span>指定运行环境版本</span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {(type === 'spring' || type === 'custom') && (
                  <div className={!showMavenSelector && !showGradleSelector && type === 'spring' ? 'sm:col-span-2' : ''}>
                    <label className="block text-[11px] text-[#9da0a8] mb-1">Java / JDK 版本</label>
                    <select
                      value={javaRuntimeId}
                      onChange={(e) => setJavaRuntimeId(e.target.value)}
                      className="w-full h-8 px-2 rounded bg-[#1e1f22] border border-[#393b40] focus:border-[#3574f0] text-xs text-white outline-none"
                    >
                      <option value="auto">自动匹配项目需求</option>
                      <option value="system">使用系统默认 PATH</option>
                      {javaRuntimeId !== 'auto' &&
                        javaRuntimeId !== 'system' &&
                        !javaRuntimes.some((r) => r.id === javaRuntimeId) && (
                          <option value={javaRuntimeId}>已绑定 · {javaRuntimeId}</option>
                        )}
                      {javaRuntimes.map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.name} · {r.homeDir}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {showMavenSelector && (
                  <div>
                    <label className="block text-[11px] text-[#9da0a8] mb-1">Maven 版本（可选）</label>
                    <select
                      value={mavenRuntimeId}
                      onChange={(e) => setMavenRuntimeId(e.target.value)}
                      className="w-full h-8 px-2 rounded bg-[#1e1f22] border border-[#393b40] focus:border-[#3574f0] text-xs text-white outline-none"
                    >
                      <option value="auto">
                        {usesMvnw ? '自动匹配（沿用项目 mvnw）' : '自动匹配'}
                      </option>
                      <option value="system">使用系统默认 PATH</option>
                      {mavenRuntimeId !== 'auto' &&
                        mavenRuntimeId !== 'system' &&
                        !mavenRuntimes.some((r) => r.id === mavenRuntimeId) && (
                          <option value={mavenRuntimeId}>已绑定 · {mavenRuntimeId}</option>
                        )}
                      {mavenRuntimes.map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.name} · {r.homeDir}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {showGradleSelector && (
                  <div>
                    <label className="block text-[11px] text-[#9da0a8] mb-1">Gradle 版本（可选）</label>
                    <select
                      value={gradleRuntimeId}
                      onChange={(e) => setGradleRuntimeId(e.target.value)}
                      className="w-full h-8 px-2 rounded bg-[#1e1f22] border border-[#393b40] focus:border-[#3574f0] text-xs text-white outline-none"
                    >
                      <option value="auto">
                        {usesGradlew ? '自动匹配（沿用项目 gradlew）' : '自动匹配'}
                      </option>
                      <option value="system">使用系统默认 PATH</option>
                      {gradleRuntimeId !== 'auto' &&
                        gradleRuntimeId !== 'system' &&
                        !gradleRuntimes.some((r) => r.id === gradleRuntimeId) && (
                          <option value={gradleRuntimeId}>已绑定 · {gradleRuntimeId}</option>
                        )}
                      {gradleRuntimes.map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.name} · {r.homeDir}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {(type === 'node' || type === 'custom') && (
                  <div className={type === 'node' ? 'sm:col-span-2' : ''}>
                    <label className="block text-[11px] text-[#9da0a8] mb-1">Node.js 版本</label>
                    <select
                      value={nodeRuntimeId}
                      onChange={(e) => setNodeRuntimeId(e.target.value)}
                      className="w-full h-8 px-2 rounded bg-[#1e1f22] border border-[#393b40] focus:border-[#3574f0] text-xs text-white outline-none"
                    >
                      <option value="auto">自动匹配项目需求</option>
                      <option value="system">使用系统默认 PATH</option>
                      {nodeRuntimeId !== 'auto' &&
                        nodeRuntimeId !== 'system' &&
                        !nodeRuntimes.some((r) => r.id === nodeRuntimeId) && (
                          <option value={nodeRuntimeId}>已绑定 · {nodeRuntimeId}</option>
                        )}
                      {nodeRuntimes.map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.name} · {r.homeDir}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>

              {type === 'spring' && (usesGradlew || usesMvnw) && (
                <p className="text-[11px] text-[#8d94a3] leading-relaxed">
                  {usesGradlew
                    ? '提示：当前命令使用 gradlew Wrapper，「自动匹配」将沿用项目自带 Wrapper；指定具体 Gradle 版本后，启动时会自动改用所选本地 Gradle。'
                    : '提示：当前命令使用 mvnw Wrapper，「自动匹配」将沿用项目自带 Wrapper；指定具体 Maven 版本后，启动时会自动改用所选本地 Maven。'}
                </p>
              )}
            </div>

            <div className="col-span-2 sm:col-span-1">
              <label className="block text-xs text-[#9da0a8] mb-1">附加参数 (可选)</label>
              <input
                value={args}
                onChange={(e) => setArgs(e.target.value)}
                placeholder="附加启动参数"
                className="w-full h-8 px-2.5 rounded bg-[#1e1f22] border border-[#393b40] focus:border-[#3574f0] text-xs font-mono text-white outline-none"
              />
            </div>

            <div className="col-span-2 sm:col-span-1">
              <label className="block text-xs text-[#9da0a8] mb-1">
                就绪日志正则 (编排组顺序启动用)
              </label>
              <input
                value={readyPattern}
                onChange={(e) => setReadyPattern(e.target.value)}
                placeholder="如 Started .*Application"
                className="w-full h-8 px-2.5 rounded bg-[#1e1f22] border border-[#393b40] focus:border-[#3574f0] text-xs font-mono text-white outline-none"
              />
            </div>

            <div className="col-span-2 p-3 rounded-lg bg-[#212328] border border-[#393b40] space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="text-xs font-medium text-[#dfe1e5]">
                  依赖安装 / 环境准备命令（可选）
                </label>
                <label className="flex items-center gap-1.5 text-[11px] text-[#c8cdd8] cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={autoSetupOnMissing}
                    onChange={(e) => setAutoSetupOnMissing(e.target.checked)}
                    className="accent-[#3574f0] cursor-pointer"
                  />
                  <span>启动时若缺少 node_modules 自动先执行准备命令</span>
                </label>
              </div>
              <input
                value={setupCommand}
                onChange={(e) => setSetupCommand(e.target.value)}
                placeholder="留空自动识别（pnpm / yarn / bun / npm install 或 mvn compile）；也可填复合命令如 pnpm install && pnpm run build:types"
                className="w-full h-8 px-2.5 rounded bg-[#1e1f22] border border-[#393b40] focus:border-[#3574f0] text-xs font-mono text-white outline-none"
              />
            </div>
          </div>

          {!initial &&
            ((type === 'spring' && detectedProfiles.length > 0) ||
              (type === 'node' && detectedEnvFiles.length > 0)) && (
              <div className="px-3 py-2 rounded-lg bg-[#212328] border border-[#393b40] text-[11px] text-[#9da0a8]">
                {type === 'spring'
                  ? `已从项目配置自动识别到 ${detectedProfiles.length} 个环境：${detectedProfiles.join('、')}（创建时自动生成）`
                  : `已从项目目录自动识别到 ${detectedEnvFiles.length} 个环境文件：${detectedEnvFiles.join('、')}（创建时自动生成）`}
              </div>
            )}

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
              {saving ? '保存中...' : initial ? '保存修改' : '创建服务'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
