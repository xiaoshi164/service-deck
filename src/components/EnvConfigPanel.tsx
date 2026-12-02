import React, { useEffect, useState } from 'react';
import {
  Check,
  Download,
  FileCode2,
  FolderOpen,
  HardDrive,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Save,
  Trash2,
} from 'lucide-react';
import type {
  EnvPreset,
  EnvVarItem,
  ResolvedEnvPreview,
  RuntimeInstall,
  RuntimeKind,
  ServiceConfig,
} from '../../shared/types';
import { api } from '../lib/api';

interface EnvConfigPanelProps {
  service: ServiceConfig;
  installedRuntimes: RuntimeInstall[];
  isRunning: boolean;
  runningPresetId?: string;
  onUpdateService: (id: string, patch: Partial<ServiceConfig>) => Promise<void>;
  onStartWithPreset: (serviceId: string, presetId?: string) => void;
  onRestartWithPreset: (serviceId: string, presetId?: string) => void;
  onOpenRuntimeManager: (tab: 'installed' | 'download', kind?: RuntimeKind) => void;
  onPickRuntimeDirForService: (serviceId: string, kind?: RuntimeKind) => Promise<void>;
  onDetectRuntimeForService: (serviceId: string) => Promise<void>;
}

const PRESET_COLORS = ['#57965C', '#E5C07B', '#F75464', '#3574F0', '#C77DBB', '#2AACB8'];

function detectSpringToolFromCmd(cmd: string): 'maven' | 'gradle' | 'jar' | 'custom' {
  const c = cmd.toLowerCase();
  if (c.includes('mvn') || c.includes('mvnw')) return 'maven';
  if (c.includes('gradle') || c.includes('gradlew')) return 'gradle';
  if (c.includes('-jar')) return 'jar';
  return 'custom';
}

export const EnvConfigPanel: React.FC<EnvConfigPanelProps> = ({
  service,
  installedRuntimes,
  isRunning,
  runningPresetId,
  onUpdateService,
  onStartWithPreset,
  onRestartWithPreset,
  onOpenRuntimeManager,
  onPickRuntimeDirForService,
  onDetectRuntimeForService,
}) => {
  const [presets, setPresets] = useState<EnvPreset[]>(service.presets || []);
  const [selectedPresetId, setSelectedPresetId] = useState<string>(
    service.activePresetId || service.presets?.[0]?.id || ''
  );
  const [baseVars, setBaseVars] = useState<EnvVarItem[]>(service.vars || []);
  const [preview, setPreview] = useState<ResolvedEnvPreview | null>(null);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [newPresetName, setNewPresetName] = useState('');
  const [addingPreset, setAddingPreset] = useState(false);
  const [detectingEnvs, setDetectingEnvs] = useState(false);
  const [detectEnvMsg, setDetectEnvMsg] = useState<string | null>(null);

  useEffect(() => {
    setPresets(service.presets || []);
    setSelectedPresetId(service.activePresetId || service.presets?.[0]?.id || '');
    setBaseVars(service.vars || []);
    setDirty(false);
  }, [service.id, service.updatedAt]);

  const loadPreview = async (presetId?: string) => {
    try {
      const res = await api.previewEnv(service.id, { presetId });
      setPreview(res);
    } catch {
      setPreview(null);
    }
  };

  useEffect(() => {
    void loadPreview(selectedPresetId || undefined);
  }, [service.id, selectedPresetId, service.updatedAt]);

  const currentPreset = presets.find((p) => p.id === selectedPresetId);

  const patchPreset = (patch: Partial<EnvPreset>) => {
    if (!currentPreset) return;
    setPresets((prev) =>
      prev.map((p) => (p.id === currentPreset.id ? { ...p, ...patch } : p))
    );
    setDirty(true);
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      await onUpdateService(service.id, {
        presets,
        activePresetId: selectedPresetId || undefined,
        vars: baseVars,
      });
      setDirty(false);
      await loadPreview(selectedPresetId || undefined);
    } finally {
      setSaving(false);
    }
  };

  const handleCreatePreset = () => {
    const name = newPresetName.trim();
    if (!name) return;
    const preset: EnvPreset = {
      id: `preset-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name,
      color: PRESET_COLORS[presets.length % PRESET_COLORS.length],
      springProfile: service.type === 'spring' ? name : undefined,
      envFiles: [],
      envGroupIds: [],
      vars: [],
    };
    const next = [...presets, preset];
    setPresets(next);
    setSelectedPresetId(preset.id);
    setNewPresetName('');
    setAddingPreset(false);
    setDirty(true);
  };

  const handleDeletePreset = (id: string) => {
    const next = presets.filter((p) => p.id !== id);
    setPresets(next);
    if (selectedPresetId === id) {
      setSelectedPresetId(next[0]?.id || '');
    }
    setDirty(true);
  };

  const handleDetectProjectEnvs = async () => {
    setDetectingEnvs(true);
    setDetectEnvMsg(null);
    try {
      const res = await api.inspectLaunchOptions(service.cwd, service.command);
      const existingNames = new Set(presets.map((p) => p.name.toLowerCase()));
      const added: EnvPreset[] = [];
      if (service.type === 'spring') {
        for (const prof of res.springProfiles || []) {
          if (existingNames.has(prof.toLowerCase())) continue;
          existingNames.add(prof.toLowerCase());
          added.push({
            id: `preset-${Date.now()}-${added.length}-${Math.random().toString(36).slice(2, 5)}`,
            name: prof,
            color: PRESET_COLORS[(presets.length + added.length) % PRESET_COLORS.length],
            springProfile: prof,
            envFiles: [],
            vars: [],
          });
        }
      } else if (service.type === 'node') {
        for (const ef of res.envFiles || []) {
          const cleanName = ef === '.env' ? 'default' : ef.replace(/^\.env\./, '');
          if (existingNames.has(cleanName.toLowerCase())) continue;
          existingNames.add(cleanName.toLowerCase());
          added.push({
            id: `preset-${Date.now()}-${added.length}-${Math.random().toString(36).slice(2, 5)}`,
            name: cleanName,
            color: PRESET_COLORS[(presets.length + added.length) % PRESET_COLORS.length],
            envFiles:
              ef === '.env' ? ['.env'] : ['.env', ef].filter((x) => (res.envFiles || []).includes(x)),
            vars: [],
          });
        }
      }
      if (added.length > 0) {
        const next = [...presets, ...added];
        setPresets(next);
        if (!selectedPresetId) setSelectedPresetId(added[0].id);
        setDirty(true);
        setDetectEnvMsg(`已从项目识别到 ${added.length} 个新环境：${added.map((a) => a.name).join('、')}（点击「保存配置」生效）`);
      } else {
        setDetectEnvMsg('未在项目目录中发现新的环境配置文件');
      }
    } catch {
      setDetectEnvMsg('扫描项目环境失败');
    } finally {
      setDetectingEnvs(false);
    }
  };

  const togglePresetEnvFile = (file: string) => {
    if (!currentPreset) return;
    const list = currentPreset.envFiles || [];
    const next = list.includes(file) ? list.filter((x) => x !== file) : [...list, file];
    patchPreset({ envFiles: next });
  };

  const addVarRow = (target: 'preset' | 'base') => {
    if (target === 'preset' && currentPreset) {
      patchPreset({
        vars: [...(currentPreset.vars || []), { key: '', value: '', enabled: true }],
      });
    } else if (target === 'base') {
      setBaseVars((prev) => [...prev, { key: '', value: '', enabled: true }]);
      setDirty(true);
    }
  };

  const javaRuntimes = installedRuntimes.filter((r) => r.kind === 'java');
  const nodeRuntimes = installedRuntimes.filter((r) => r.kind === 'node');
  const mavenRuntimes = installedRuntimes.filter((r) => r.kind === 'maven');
  const gradleRuntimes = installedRuntimes.filter((r) => r.kind === 'gradle');

  const detectedSpringTool = detectSpringToolFromCmd(service.command);
  const effectiveSpringTool =
    detectedSpringTool !== 'custom' ? detectedSpringTool : service.springBuildTool || 'custom';
  const showMavenSelector =
    (service.type === 'spring' &&
      (effectiveSpringTool === 'maven' || effectiveSpringTool === 'custom')) ||
    service.type === 'custom' ||
    Boolean(service.mavenRuntimeId);
  const showGradleSelector =
    (service.type === 'spring' &&
      (effectiveSpringTool === 'gradle' || effectiveSpringTool === 'custom')) ||
    service.type === 'custom' ||
    Boolean(service.gradleRuntimeId);
  const cmdLower = service.command.toLowerCase();
  const usesGradlew = cmdLower.includes('gradlew');
  const usesMvnw = cmdLower.includes('mvnw');
  const visibleSelectorCount =
    (service.type === 'spring' || service.type === 'custom' ? 1 : 0) +
    (showMavenSelector ? 1 : 0) +
    (showGradleSelector ? 1 : 0) +
    (service.type === 'node' || service.type === 'custom' ? 1 : 0);

  return (
    <div className="h-full overflow-y-auto p-4 space-y-4 bg-[#181a1f]">
      {/* Runtime Binding Card (JDK / Node / Maven / Gradle) */}
      <div className="bg-[#21242c] border border-white/[0.08] rounded-xl p-3.5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <HardDrive className="w-4 h-4 text-[#4ade80]" />
            <div>
              <h3 className="text-xs font-semibold text-white">
                运行环境绑定（自动识别项目需求 / 手动选目录 / 指定目录一键下载）
              </h3>
              <p className="text-[11px] text-[#8d94a3]">
                {service.requiredRuntime
                  ? `已自动识别项目需要：${service.requiredRuntime.kind.toUpperCase()} ${service.requiredRuntime.rawVersion}（来源：${service.requiredRuntime.sourceFile}）`
                  : '尚未识别到显式版本要求，默认自动匹配系统环境'}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => void onDetectRuntimeForService(service.id)}
              className="px-2.5 h-7 rounded-lg bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-xs text-[#e6e8ee] flex items-center gap-1 cursor-pointer"
            >
              <RefreshCw className="w-3 h-3 text-[#56a8f5]" />
              重新识别
            </button>
            <button
              type="button"
              onClick={() =>
                void onPickRuntimeDirForService(
                  service.id,
                  service.type === 'spring' ? 'java' : service.type === 'node' ? 'node' : undefined
                )
              }
              className="px-2.5 h-7 rounded-lg bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-xs text-[#e6e8ee] flex items-center gap-1 cursor-pointer"
            >
              <FolderOpen className="w-3.5 h-3.5 text-[#f0c674]" />
              选择本地目录
            </button>
            <button
              type="button"
              onClick={() =>
                onOpenRuntimeManager(
                  'download',
                  service.type === 'spring' ? 'java' : service.type === 'node' ? 'node' : undefined
                )
              }
              className="px-2.5 h-7 rounded-lg bg-[#3574f0] hover:bg-[#4682f5] text-xs text-white flex items-center gap-1 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              一键下载环境
            </button>
          </div>
        </div>

        <div
          className={`grid grid-cols-1 gap-2.5 ${
            visibleSelectorCount >= 3 ? 'md:grid-cols-3' : visibleSelectorCount === 2 ? 'md:grid-cols-2' : ''
          }`}
        >
          {(service.type === 'spring' || service.type === 'custom') && (
            <div>
              <label className="block text-[11px] text-[#8d94a3] mb-1">Java / JDK 版本</label>
              <select
                value={service.javaRuntimeId || 'auto'}
                onChange={(e) =>
                  void onUpdateService(service.id, {
                    javaRuntimeId: (e.target.value === 'auto'
                      ? null
                      : e.target.value) as unknown as string | undefined,
                  })
                }
                className="w-full h-7 px-2 rounded-lg bg-[#141518] border border-white/[0.09] text-xs text-white outline-none focus:border-[#3574f0]"
              >
                <option value="auto">自动匹配项目需求</option>
                <option value="system">使用系统默认 PATH</option>
                {service.javaRuntimeId &&
                  service.javaRuntimeId !== 'auto' &&
                  service.javaRuntimeId !== 'system' &&
                  !javaRuntimes.some((r) => r.id === service.javaRuntimeId) && (
                    <option value={service.javaRuntimeId}>
                      已绑定（未在列表中）· {service.javaRuntimeId}
                    </option>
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
              <label className="block text-[11px] text-[#8d94a3] mb-1">Maven 版本（可选）</label>
              <select
                value={service.mavenRuntimeId || 'auto'}
                onChange={(e) =>
                  void onUpdateService(service.id, {
                    mavenRuntimeId: (e.target.value === 'auto'
                      ? null
                      : e.target.value) as unknown as string | undefined,
                  })
                }
                className="w-full h-7 px-2 rounded-lg bg-[#141518] border border-white/[0.09] text-xs text-white outline-none focus:border-[#3574f0]"
              >
                <option value="auto">
                  {usesMvnw ? '自动匹配（沿用项目 mvnw）' : '自动匹配'}
                </option>
                <option value="system">使用系统默认 PATH</option>
                {service.mavenRuntimeId &&
                  service.mavenRuntimeId !== 'auto' &&
                  service.mavenRuntimeId !== 'system' &&
                  !mavenRuntimes.some((r) => r.id === service.mavenRuntimeId) && (
                    <option value={service.mavenRuntimeId}>
                      已绑定（未在列表中）· {service.mavenRuntimeId}
                    </option>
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
              <label className="block text-[11px] text-[#8d94a3] mb-1">Gradle 版本（可选）</label>
              <select
                value={service.gradleRuntimeId || 'auto'}
                onChange={(e) =>
                  void onUpdateService(service.id, {
                    gradleRuntimeId: (e.target.value === 'auto'
                      ? null
                      : e.target.value) as unknown as string | undefined,
                  })
                }
                className="w-full h-7 px-2 rounded-lg bg-[#141518] border border-white/[0.09] text-xs text-white outline-none focus:border-[#3574f0]"
              >
                <option value="auto">
                  {usesGradlew ? '自动匹配（沿用项目 gradlew）' : '自动匹配'}
                </option>
                <option value="system">使用系统默认 PATH</option>
                {service.gradleRuntimeId &&
                  service.gradleRuntimeId !== 'auto' &&
                  service.gradleRuntimeId !== 'system' &&
                  !gradleRuntimes.some((r) => r.id === service.gradleRuntimeId) && (
                    <option value={service.gradleRuntimeId}>
                      已绑定（未在列表中）· {service.gradleRuntimeId}
                    </option>
                  )}
                {gradleRuntimes.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name} · {r.homeDir}
                  </option>
                ))}
              </select>
            </div>
          )}

          {(service.type === 'node' || service.type === 'custom') && (
            <div>
              <label className="block text-[11px] text-[#8d94a3] mb-1">Node.js 版本</label>
              <select
                value={service.nodeRuntimeId || 'auto'}
                onChange={(e) =>
                  void onUpdateService(service.id, {
                    nodeRuntimeId: (e.target.value === 'auto'
                      ? null
                      : e.target.value) as unknown as string | undefined,
                  })
                }
                className="w-full h-7 px-2 rounded-lg bg-[#141518] border border-white/[0.09] text-xs text-white outline-none focus:border-[#3574f0]"
              >
                <option value="auto">自动匹配项目需求</option>
                <option value="system">使用系统默认 PATH</option>
                {service.nodeRuntimeId &&
                  service.nodeRuntimeId !== 'auto' &&
                  service.nodeRuntimeId !== 'system' &&
                  !nodeRuntimes.some((r) => r.id === service.nodeRuntimeId) && (
                    <option value={service.nodeRuntimeId}>
                      已绑定（未在列表中）· {service.nodeRuntimeId}
                    </option>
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

        {service.type === 'spring' && (usesGradlew || usesMvnw) && (
          <p className="text-[11px] text-[#8d94a3]">
            {usesGradlew
              ? '当前命令使用 gradlew Wrapper：「自动匹配」沿用项目 Wrapper；选定本地 Gradle 版本后，启动时会自动改用所选 Gradle 替代 Wrapper。'
              : '当前命令使用 mvnw Wrapper：「自动匹配」沿用项目 Wrapper；选定本地 Maven 版本后，启动时会自动改用所选 Maven 替代 Wrapper。'}
          </p>
        )}
      </div>

      {/* Top Bar: Presets Selector Cards */}
      <div className="bg-[#21242c] border border-white/[0.08] rounded-xl p-3.5 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-[#eef0f4]">预设环境配置 (Profiles / Environments)</h3>
            <p className="text-xs text-[#8a8e98]">
              选择不同环境一键切换环境变量、.env 文件、Spring Profile 与端口，启动时自动注入
            </p>
          </div>
          <div className="flex items-center gap-2">
            {dirty && (
              <button
                type="button"
                onClick={handleSave}
                disabled={saving}
                className="px-3 h-7 rounded bg-[#3574f0] hover:bg-[#4682f5] text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer"
              >
                <Save className="w-3.5 h-3.5" />
                {saving ? '保存中...' : '保存配置'}
              </button>
            )}
            {isRunning && selectedPresetId === runningPresetId && !dirty ? (
              <>
                <button
                  type="button"
                  disabled
                  className="px-3 h-7 rounded-lg bg-[#252832] border border-white/[0.06] text-[#7c8393] text-xs font-medium flex items-center gap-1.5 cursor-not-allowed"
                >
                  <Check className="w-3.5 h-3.5 text-[#4ade80]" />
                  当前环境已启动
                </button>
                <button
                  type="button"
                  onClick={() => onRestartWithPreset(service.id, selectedPresetId || undefined)}
                  className="px-2.5 h-7 rounded-lg bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-[#e6e8ee] text-xs flex items-center gap-1 cursor-pointer"
                >
                  <RotateCw className="w-3.5 h-3.5 text-[#56a8f5]" />
                  重启
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={async () => {
                  if (dirty) await handleSave();
                  if (isRunning) onRestartWithPreset(service.id, selectedPresetId || undefined);
                  else onStartWithPreset(service.id, selectedPresetId || undefined);
                }}
                className="px-3 h-7 rounded-lg bg-[#2f7d4b] hover:bg-[#379258] text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer"
              >
                {isRunning ? <RotateCw className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5 fill-current" />}
                {isRunning ? '应用此环境并重启' : '使用此环境启动'}
              </button>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {presets.map((p) => {
            const active = p.id === selectedPresetId;
            return (
              <div
                key={p.id}
                onClick={() => {
                  setSelectedPresetId(p.id);
                  if (service.activePresetId !== p.id && !dirty) {
                    void onUpdateService(service.id, { activePresetId: p.id });
                  }
                }}
                className={`group flex items-center gap-2 px-3 py-1.5 rounded-md border text-xs cursor-pointer transition-colors ${
                  active
                    ? 'bg-[#2e436e] border-[#3574f0] text-white'
                    : 'bg-[#1e1f22] border-[#393b40] text-[#c8cbd2] hover:border-[#5a5d65]'
                }`}
              >
                <span
                  className="w-2 h-2 rounded-full"
                  style={{ backgroundColor: p.color || '#57965C' }}
                />
                <span className="font-medium">{p.name}</span>
                {p.port && <span className="text-[11px] opacity-75">:{p.port}</span>}
                {active && <Check className="w-3 h-3 text-[#7ec787]" />}
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleDeletePreset(p.id);
                  }}
                  title="删除预设"
                  className="opacity-0 group-hover:opacity-100 p-0.5 hover:text-[#f75464] cursor-pointer"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              </div>
            );
          })}

          {addingPreset ? (
            <div className="flex items-center gap-1">
              <input
                autoFocus
                value={newPresetName}
                onChange={(e) => setNewPresetName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleCreatePreset();
                  if (e.key === 'Escape') setAddingPreset(false);
                }}
                placeholder="环境名 (如 staging)"
                className="h-7 px-2 rounded bg-[#1e1f22] border border-[#3574f0] text-xs text-white outline-none w-36"
              />
              <button
                type="button"
                onClick={handleCreatePreset}
                className="px-2 h-7 rounded bg-[#3574f0] text-white text-xs cursor-pointer"
              >
                确定
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setAddingPreset(true)}
                className="flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-dashed border-[#4e5157] hover:border-[#3574f0] text-xs text-[#9da0a8] hover:text-white cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                新增环境预设
              </button>
              <button
                type="button"
                disabled={detectingEnvs}
                onClick={() => void handleDetectProjectEnvs()}
                title="扫描当前项目中的 application-*.yml / .env.* 真实配置文件"
                className="flex items-center gap-1 px-2.5 py-1.5 rounded-md bg-[#1e1f22] hover:bg-[#282c35] border border-[#393b40] text-xs text-[#9da0a8] hover:text-white cursor-pointer"
              >
                <RefreshCw className={`w-3 h-3 text-[#56a8f5] ${detectingEnvs ? 'animate-spin' : ''}`} />
                识别项目环境
              </button>
            </div>
          )}
        </div>
        {presets.length === 0 && (
          <div className="text-[11px] text-[#7c8393]">
            当前项目未配置多环境预设（启动时使用项目默认配置）；如需按环境区分参数，可点击「识别项目环境」或「新增环境预设」。
          </div>
        )}
        {detectEnvMsg && (
          <div className="text-[11px] text-[#70b8ff]">{detectEnvMsg}</div>
        )}
      </div>

      {/* Preset Editor (left, when selected) + Base Vars & Live Preview (right, always visible) */}
      <div className={`grid grid-cols-1 gap-4 ${currentPreset ? 'xl:grid-cols-2' : ''}`}>
        {currentPreset && (
          <div className="bg-[#26282c] border border-[#393b40] rounded-lg p-3.5 space-y-3">
            <div className="text-xs font-semibold text-[#eef0f4] flex items-center gap-1.5">
              <span
                className="w-2.5 h-2.5 rounded-full"
                style={{ backgroundColor: currentPreset.color || '#57965C' }}
              />
              环境 [{currentPreset.name}] 专属参数
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="block text-[11px] text-[#8a8e98] mb-1">覆盖端口 (可选)</label>
                <input
                  type="number"
                  value={currentPreset.port ?? ''}
                  onChange={(e) =>
                    patchPreset({ port: e.target.value ? Number(e.target.value) : undefined })
                  }
                  placeholder={`默认 ${service.port || '未设置'}`}
                  className="w-full h-7 px-2 rounded bg-[#1e1f22] border border-[#393b40] focus:border-[#3574f0] text-xs text-white outline-none"
                />
              </div>

              {service.type === 'spring' && (
                <div>
                  <label className="block text-[11px] text-[#8a8e98] mb-1">
                    Spring Profile (`spring.profiles.active`)
                  </label>
                  <input
                    value={currentPreset.springProfile ?? ''}
                    onChange={(e) => patchPreset({ springProfile: e.target.value })}
                    placeholder="如 dev / test / prod"
                    className="w-full h-7 px-2 rounded bg-[#1e1f22] border border-[#393b40] focus:border-[#3574f0] text-xs text-white outline-none"
                  />
                </div>
              )}

              {service.type === 'spring' && (
                <div className="col-span-2">
                  <label className="block text-[11px] text-[#8a8e98] mb-1">
                    额外 JVM 参数 (追加到基础 JVM 参数后)
                  </label>
                  <input
                    value={currentPreset.jvmArgs ?? ''}
                    onChange={(e) => patchPreset({ jvmArgs: e.target.value })}
                    placeholder="例如: -Xmx1024m -Duser.timezone=GMT+8"
                    className="w-full h-7 px-2 rounded bg-[#1e1f22] border border-[#393b40] focus:border-[#3574f0] text-xs font-mono text-white outline-none"
                  />
                </div>
              )}

              <div className="col-span-2">
                <label className="block text-[11px] text-[#8a8e98] mb-1">
                  附加命令行参数 (Extra Args)
                </label>
                <input
                  value={currentPreset.extraArgs ?? ''}
                  onChange={(e) => patchPreset({ extraArgs: e.target.value })}
                  placeholder="例如: --mode test 或 --host"
                  className="w-full h-7 px-2 rounded bg-[#1e1f22] border border-[#393b40] focus:border-[#3574f0] text-xs font-mono text-white outline-none"
                />
              </div>
            </div>

            {/* .env Files Selector */}
            <div className="space-y-1.5 pt-1">
              <div className="text-[11px] text-[#8a8e98] flex items-center gap-1">
                <FileCode2 className="w-3.5 h-3.5 text-[#56a8f5]" />
                加载 .env 配置文件（按顺序覆盖）
              </div>
              {service.discoveredEnvFiles && service.discoveredEnvFiles.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {service.discoveredEnvFiles.map((f) => {
                    const checked = (currentPreset.envFiles || []).includes(f);
                    return (
                      <button
                        key={f}
                        type="button"
                        onClick={() => togglePresetEnvFile(f)}
                        className={`px-2 py-0.5 rounded text-[11px] font-mono border cursor-pointer ${
                          checked
                            ? 'bg-[#2e436e] border-[#3574f0] text-white'
                            : 'bg-[#1e1f22] border-[#393b40] text-[#9da0a8] hover:text-white'
                        }`}
                      >
                        {checked ? '✓ ' : '+ '}
                        {f}
                      </button>
                    );
                  })}
                </div>
              )}
              <input
                value={(currentPreset.envFiles || []).join(', ')}
                onChange={(e) =>
                  patchPreset({
                    envFiles: e.target.value
                      .split(',')
                      .map((x) => x.trim())
                      .filter(Boolean),
                  })
                }
                placeholder="输入相对/绝对 .env 路径，多个用逗号分隔，如 .env, .env.dev"
                className="w-full h-7 px-2 rounded bg-[#1e1f22] border border-[#393b40] focus:border-[#3574f0] text-xs font-mono text-white outline-none"
              />
            </div>

            {/* Preset Override Key-Value Vars */}
            <div className="space-y-1.5 pt-1">
              <div className="flex items-center justify-between">
                <span className="text-[11px] text-[#8a8e98]">该环境覆盖变量 (KEY=VALUE)</span>
                <button
                  type="button"
                  onClick={() => addVarRow('preset')}
                  className="text-[11px] text-[#56a8f5] hover:underline flex items-center gap-0.5 cursor-pointer"
                >
                  <Plus className="w-3 h-3" /> 添加变量
                </button>
              </div>
              <div className="space-y-1">
                {(currentPreset.vars || []).map((item, idx) => (
                  <div key={idx} className="flex items-center gap-1.5">
                    <input
                      value={item.key}
                      onChange={(e) => {
                        const next = [...(currentPreset.vars || [])];
                        next[idx] = { ...item, key: e.target.value };
                        patchPreset({ vars: next });
                      }}
                      placeholder="KEY"
                      className="w-2/5 h-7 px-2 rounded bg-[#1e1f22] border border-[#393b40] text-xs font-mono text-[#7ec787] outline-none"
                    />
                    <span className="text-[#6f737a]">=</span>
                    <input
                      value={item.value}
                      onChange={(e) => {
                        const next = [...(currentPreset.vars || [])];
                        next[idx] = { ...item, value: e.target.value };
                        patchPreset({ vars: next });
                      }}
                      placeholder="VALUE"
                      className="flex-1 h-7 px-2 rounded bg-[#1e1f22] border border-[#393b40] text-xs font-mono text-white outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        const next = (currentPreset.vars || []).filter((_, i) => i !== idx);
                        patchPreset({ vars: next });
                      }}
                      className="p-1 text-[#8a8e98] hover:text-[#f75464] cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

          {/* Right Column: Service Base Vars + Live Resolved Preview */}
          <div className="space-y-4">
            <div className="bg-[#26282c] border border-[#393b40] rounded-lg p-3.5 space-y-2.5">
              <div className="text-xs font-semibold text-[#eef0f4]">
                服务通用基础变量（所有环境共享）
              </div>
              <div className="flex items-center justify-between pt-1">
                <span className="text-[11px] text-[#8a8e98]">基础环境变量</span>
                <button
                  type="button"
                  onClick={() => addVarRow('base')}
                  className="text-[11px] text-[#56a8f5] hover:underline flex items-center gap-0.5 cursor-pointer"
                >
                  <Plus className="w-3 h-3" /> 添加基础变量
                </button>
              </div>
              <div className="space-y-1">
                {baseVars.map((item, idx) => (
                  <div key={idx} className="flex items-center gap-1.5">
                    <input
                      value={item.key}
                      onChange={(e) => {
                        const next = [...baseVars];
                        next[idx] = { ...item, key: e.target.value };
                        setBaseVars(next);
                        setDirty(true);
                      }}
                      placeholder="KEY"
                      className="w-2/5 h-7 px-2 rounded bg-[#1e1f22] border border-[#393b40] text-xs font-mono text-[#56a8f5] outline-none"
                    />
                    <span className="text-[#6f737a]">=</span>
                    <input
                      value={item.value}
                      onChange={(e) => {
                        const next = [...baseVars];
                        next[idx] = { ...item, value: e.target.value };
                        setBaseVars(next);
                        setDirty(true);
                      }}
                      placeholder="VALUE"
                      className="flex-1 h-7 px-2 rounded bg-[#1e1f22] border border-[#393b40] text-xs font-mono text-white outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        setBaseVars((prev) => prev.filter((_, i) => i !== idx));
                        setDirty(true);
                      }}
                      className="p-1 text-[#8a8e98] hover:text-[#f75464] cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            </div>

            {/* Live Effective Preview */}
            <div className="bg-[#26282c] border border-[#393b40] rounded-lg p-3.5 space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-[#eef0f4]">
                  最终生效命令与环境变量预览
                </span>
                <button
                  type="button"
                  onClick={() => void loadPreview(selectedPresetId || undefined)}
                  className="text-[11px] text-[#8a8e98] hover:text-white flex items-center gap-1 cursor-pointer"
                >
                  <RefreshCw className="w-3 h-3" /> 刷新预览
                </button>
              </div>
              {dirty && (
                <div className="text-[11px] text-[#e5c07b]">
                  提示：您有未保存的修改，点击右上角「保存配置」后预览将更新。
                </div>
              )}
              {preview && (
                <>
                  <div className="p-2 rounded bg-[#1b1c1f] border border-[#34363b] font-mono-log text-[11.5px] text-[#7ec787] break-all">
                    $ {preview.command}
                  </div>
                  {preview.loadedFiles.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {preview.loadedFiles.map((f) => (
                        <span
                          key={f.path}
                          className={`px-2 py-0.5 rounded text-[11px] font-mono ${
                            f.exists
                              ? 'bg-[#57965c]/20 text-[#7ec787]'
                              : 'bg-[#f75464]/20 text-[#ff8b96]'
                          }`}
                        >
                          {f.exists ? `✓ ${f.path} (${f.count} 项)` : `✗ ${f.path} (未找到)`}
                        </span>
                      ))}
                    </div>
                  )}
                  <div className="max-h-56 overflow-y-auto rounded border border-[#34363b] divide-y divide-[#2e3036]">
                    {preview.envEntries.map((ev) => (
                      <div
                        key={ev.key}
                        className="flex items-center gap-2 px-2.5 py-1 text-[11.5px] bg-[#1e1f22]"
                      >
                        <span className="font-mono text-[#56a8f5] shrink-0">{ev.key}</span>
                        <span className="text-[#6f737a]">=</span>
                        <span className="font-mono text-[#dfe1e5] truncate flex-1" title={ev.value}>
                          {ev.value}
                        </span>
                        <span className="text-[10px] px-1.5 py-0.2 rounded bg-[#2b2d30] text-[#8a8e98] shrink-0">
                          {ev.source}
                        </span>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>
          </div>
      </div>
    </div>
  );
};
