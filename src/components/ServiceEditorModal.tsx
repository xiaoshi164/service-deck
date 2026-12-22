import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Coffee,
  Cpu,
  Download,
  Eye,
  FolderOpen,
  HardDrive,
  Hexagon,
  Loader2,
  Package,
  Plus,
  RefreshCw,
  Rocket,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type {
  EnvPreset,
  EnvVarItem,
  LaunchOption,
  ResolvedEnvPreview,
  RuntimeInstall,
  RuntimeKind,
  ServiceConfig,
  ServiceDependencyStatus,
  ServiceGroup,
  ServiceType,
  UniAppPlatform,
  UniAppProjectKind,
  UniAppServiceConfig,
  UniAppVueVersion,
} from '../../shared/types';
import { api } from '../lib/api';
import { useLiveLogs, type LiveLogStore } from '../lib/liveLogs';
import {
  normalizeWslInputPath,
  parseWslFolder,
  useWslDistros,
  windowsPathToWslPath,
  wslPathToWindowsPath,
} from '../lib/wsl';
import type { AddServicePrefill } from './AddServiceQuickModal';
import { EnvVarRow } from './EnvVarRow';
import { SlidingSegmentedControl } from './FluidControls';
import { WslDistroField } from './WslDistroField';

type SpringBuildTool = 'maven' | 'gradle' | 'jar' | 'custom';
type EditorSectionTab = 'launch' | 'env' | 'deps';

const PRESET_COLORS = ['#57965C', '#E5C07B', '#F75464', '#3574F0', '#C77DBB', '#2AACB8'];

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
  prefill?: AddServicePrefill | null;
  initialTab?: EditorSectionTab;
  installedRuntimes?: RuntimeInstall[];
  groups?: ServiceGroup[];
  services?: ServiceConfig[];
  defaultGroupId?: string | null;
  depStatus?: ServiceDependencyStatus | null;
  isPreparing?: boolean;
  logStore: LiveLogStore;
  npmRegistry?: string | null;
  onRefreshRuntimes?: () => Promise<void>;
  onRunServiceSetup?: (
    serviceId: string,
    opts?: { command?: string; startAfter?: boolean }
  ) => Promise<void>;
  onOpenRuntimeManager?: (tab: 'installed' | 'download', kind?: RuntimeKind) => void;
  onDeleteService?: (svc: ServiceConfig) => void;
  onClose: () => void;
  onSave: (
    payload: Partial<ServiceConfig>,
    existingId?: string,
    targetGroupId?: string | null,
    opts?: { runSetupAfterCreate?: boolean }
  ) => Promise<void>;
}

export const ServiceEditorModal: React.FC<ServiceEditorModalProps> = ({
  initial,
  prefill,
  initialTab = 'launch',
  installedRuntimes = [],
  groups = [],
  services = [],
  defaultGroupId = null,
  depStatus: externalDepStatus = null,
  isPreparing = false,
  logStore,
  npmRegistry,
  onRefreshRuntimes,
  onRunServiceSetup,
  onOpenRuntimeManager,
  onDeleteService,
  onClose,
  onSave,
}) => {
  const initialType: ServiceType = initial?.type || prefill?.type || 'spring';
  const initialCommand =
    initial?.command ||
    prefill?.command ||
    (initialType === 'spring' ? DEFAULT_SPRING_COMMANDS.maven : '');

  const initialSpringTool: SpringBuildTool = (() => {
    if (initialCommand) {
      const detected = detectSpringToolFromCmd(initialCommand);
      if (detected !== 'custom') return detected;
    }
    return initial?.springBuildTool || prefill?.springBuildTool || 'maven';
  })();

  const existingGroupId = useMemo(() => {
    if (initial) {
      const found = groups.find((g) => g.items.some((it) => it.serviceId === initial.id));
      return found?.id || '';
    }
    return prefill?.groupId || defaultGroupId || '';
  }, [initial, groups, prefill?.groupId, defaultGroupId]);

  const [sectionTab, setSectionTab] = useState<EditorSectionTab>(initialTab);
  const [name, setName] = useState(initial?.name || prefill?.name || '');
  const [type, setType] = useState<ServiceType>(initialType);
  const [cwd, setCwd] = useState(initial?.cwd || prefill?.cwd || '');
  const [useWsl, setUseWsl] = useState(Boolean(initial?.wslDistro || prefill?.wslDistro));
  const pastedWsl = parseWslFolder(cwd);
  const effectiveUseWsl = useWsl || Boolean(pastedWsl);
  const {
    distro: wslDistro, setDistro: setWslDistro, distros, unavailable: distroListUnavailable,
  } = useWslDistros(effectiveUseWsl, initial?.wslDistro || prefill?.wslDistro);
  const normalizedWsl = effectiveUseWsl ? normalizeWslInputPath(cwd) : undefined;
  const effectiveDistro = pastedWsl?.distro || (useWsl ? wslDistro.trim() : '');
  const effectiveCwd = effectiveUseWsl ? (normalizedWsl?.cwd ?? cwd.trim()) : cwd.trim();
  const mappedWindowsDir =
    effectiveUseWsl && effectiveCwd.startsWith('/') ? wslPathToWindowsPath(effectiveCwd) : undefined;
  const [envFilePath, setEnvFilePath] = useState('');
  const [command, setCommand] = useState(initialCommand);
  const [args, setArgs] = useState(initial?.args || '');
  const [port, setPort] = useState(
    initial?.port ? String(initial.port) : prefill?.port ? String(prefill.port) : ''
  );
  const [basePath, setBasePath] = useState(
    initial?.basePath || (prefill?.basePath && prefill.basePath !== '/' ? prefill.basePath : '')
  );
  const [springBuildTool, setSpringBuildTool] = useState<SpringBuildTool>(initialSpringTool);
  const [jvmArgs, setJvmArgs] = useState(initial?.jvmArgs || '');
  const [readyPattern, setReadyPattern] = useState(
    initial?.readyPattern || prefill?.readyPattern || ''
  );
  const [uniappCfg, setUniappCfg] = useState<UniAppServiceConfig | undefined>(
    initial?.uniapp || prefill?.uniapp
  );
  const [setupCommand, setSetupCommand] = useState(initial?.setupCommand || '');
  const [autoSetupOnMissing, setAutoSetupOnMissing] = useState<boolean>(
    initial ? Boolean(initial.autoSetupOnMissing) : initialType === 'node'
  );
  const [runSetupAfterCreate, setRunSetupAfterCreate] = useState(false);
  const [javaRuntimeId, setJavaRuntimeId] = useState<string>(initial?.javaRuntimeId || 'auto');
  const [mavenRuntimeId, setMavenRuntimeId] = useState<string>(initial?.mavenRuntimeId || 'auto');
  const [gradleRuntimeId, setGradleRuntimeId] = useState<string>(initial?.gradleRuntimeId || 'auto');
  const [nodeRuntimeId, setNodeRuntimeId] = useState<string>(initial?.nodeRuntimeId || 'auto');
  const [selectedGroupId, setSelectedGroupId] = useState<string>(existingGroupId);

  // Environment Presets & Variables
  const [presets, setPresets] = useState<EnvPreset[]>(initial?.presets || []);
  const [selectedPresetId, setSelectedPresetId] = useState<string>(
    initial?.activePresetId || initial?.presets?.[0]?.id || ''
  );
  const [baseVars, setBaseVars] = useState<EnvVarItem[]>(initial?.vars || []);
  const [addingPreset, setAddingPreset] = useState(false);
  const [newPresetName, setNewPresetName] = useState('');
  const [refreshingEnvs, setRefreshingEnvs] = useState(false);
  const [envTip, setEnvTip] = useState<string | null>(null);
  const [showEnvPreview, setShowEnvPreview] = useState(false);
  const [envPreview, setEnvPreview] = useState<ResolvedEnvPreview | null>(null);

  // Launch Options & Dependency Inspection
  const [launchOptions, setLaunchOptions] = useState<LaunchOption[]>([]);
  const [detectedProfiles, setDetectedProfiles] = useState<string[]>([]);
  const [detectedEnvFiles, setDetectedEnvFiles] = useState<string[]>(
    initial?.discoveredEnvFiles || []
  );
  const [scanningLaunchOpts, setScanningLaunchOpts] = useState(false);
  const [launchScanError, setLaunchScanError] = useState('');
  const launchScanId = useRef(0);
  const canScan = Boolean(effectiveCwd && (!effectiveUseWsl || (effectiveDistro && effectiveCwd.startsWith('/'))));
  const [localDepStatus, setLocalDepStatus] = useState<ServiceDependencyStatus | null>(
    externalDepStatus
  );
  const [runningSetup, setRunningSetup] = useState(false);
  const [pickingRuntimeDir, setPickingRuntimeDir] = useState(false);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setLocalDepStatus(externalDepStatus);
  }, [externalDepStatus]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const topSettings = document.querySelector('[data-top-modal="settings"]');
      if (topSettings && !topSettings.closest('.sd-presence-exit')) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  useEffect(() => {
    if (!initial?.id) return;
    let cancelled = false;
    void api
      .getServiceDeps(initial.id)
      .then((res) => {
        if (!cancelled) setLocalDepStatus(res);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [initial?.id, isPreparing]);

  useEffect(() => {
    if (!initial?.id || !showEnvPreview) return;
    let cancelled = false;
    void api
      .previewEnv(initial.id, { presetId: selectedPresetId || undefined })
      .then((res) => {
        if (!cancelled) setEnvPreview(res);
      })
      .catch(() => {
        if (!cancelled) setEnvPreview(null);
      });
    return () => {
      cancelled = true;
    };
  }, [initial?.id, selectedPresetId, showEnvPreview]);

  const loadLaunchOptions = async (dirPath: string, cmdText?: string) => {
    const folder = parseWslFolder(dirPath);
    const scanUseWsl = useWsl || Boolean(folder);
    const scanDistro = folder?.distro || (useWsl ? wslDistro.trim() : undefined);
    const normalized = scanUseWsl ? normalizeWslInputPath(dirPath) : undefined;
    const trimmed = scanUseWsl ? (normalized?.cwd ?? dirPath.trim()) : dirPath.trim();
    const scanId = ++launchScanId.current;
    setLaunchScanError('');
    if (!trimmed || (scanUseWsl && (!scanDistro || !trimmed.startsWith('/')))) {
      setLaunchOptions([]);
      setDetectedProfiles([]);
      setScanningLaunchOpts(false);
      return;
    }
    setScanningLaunchOpts(true);
    try {
      const res = await api.inspectLaunchOptions(trimmed, cmdText, scanUseWsl ? scanDistro : undefined);
      if (scanId !== launchScanId.current) return;
      setLaunchOptions(res.options || []);
      setDetectedProfiles(res.springProfiles || []);
      const nextEnvFiles = res.envFiles || [];
      setDetectedEnvFiles(nextEnvFiles);

      if (!initial) {
        const scriptCmds = (res.options || [])
          .filter((o) => o.category === 'script')
          .map((o) => o.command);
        if (
          res.recommendedCommand &&
          (!command.trim() ||
            (command.trim() === 'npm run dev' &&
              scriptCmds.length > 0 &&
              !scriptCmds.includes('npm run dev')))
        ) {
          setCommand(res.recommendedCommand);
        }
        if (!port && res.port) {
          setPort(String(res.port));
        }
        if (!basePath && res.basePath && res.basePath !== '/') {
          setBasePath(res.basePath);
        }
      }

      if (!initial && presets.length === 0) {
        const basePort = port ? Number(port) : res.port;
        if (type === 'spring' && (res.springProfiles || []).length > 0) {
          const seeded: EnvPreset[] = res.springProfiles.map((prof, i) => ({
            id: `preset-${Date.now()}-${i}`,
            name: prof,
            color: PRESET_COLORS[i % PRESET_COLORS.length],
            springProfile: prof,
            port: basePort,
            envFiles: [],
            vars: [],
          }));
          setPresets(seeded);
          setSelectedPresetId(seeded[0].id);
        } else if (nextEnvFiles.length > 0) {
          const seeded: EnvPreset[] = nextEnvFiles.map((ef, i) => ({
            id: `preset-${Date.now()}-${i}`,
            name: ef === '.env' ? 'default' : ef.replace(/^\.env\./, ''),
            color: PRESET_COLORS[i % PRESET_COLORS.length],
            envFiles:
              ef === '.env' ? ['.env'] : ['.env', ef].filter((x) => nextEnvFiles.includes(x)),
            vars: [],
          }));
          setPresets(seeded);
          setSelectedPresetId(seeded[0].id);
        }
      }
    } catch (error) {
      if (scanId === launchScanId.current) {
        setLaunchOptions([]);
        setDetectedProfiles([]);
        if (scanUseWsl) setLaunchScanError((error as Error).message);
      }
    } finally {
      if (scanId === launchScanId.current) setScanningLaunchOpts(false);
    }
  };

  useEffect(() => {
    const timer = setTimeout(() => {
      void loadLaunchOptions(cwd, command);
    }, 220);
    return () => {
      clearTimeout(timer);
      launchScanId.current++;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cwd, command, useWsl, wslDistro]);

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

  const currentPreset = presets.find((p) => p.id === selectedPresetId) || null;

  const patchPreset = (patch: Partial<EnvPreset>) => {
    if (!currentPreset) return;
    setPresets((prev) =>
      prev.map((p) => (p.id === currentPreset.id ? { ...p, ...patch } : p))
    );
  };

  const handleTypeChange = (next: ServiceType) => {
    setType(next);
    if (!initial) {
      if (next === 'spring') {
        setSpringBuildTool('maven');
        if (!command.trim() || command === 'npm run dev') {
          setCommand(DEFAULT_SPRING_COMMANDS.maven);
        }
        if (!port) setPort('8080');
      } else if (next === 'node') {
        if (KNOWN_DEFAULT_SPRING_COMMANDS.has(command.trim())) {
          const recScript = launchOptions.find((o) => o.category === 'script');
          setCommand(recScript?.command || '');
        }
        setAutoSetupOnMissing(true);
      } else {
        setAutoSetupOnMissing(false);
      }
    }
  };

  const handleSpringToolChange = (next: SpringBuildTool) => {
    setSpringBuildTool(next);
    const trimmed = command.trim();
    if (KNOWN_DEFAULT_SPRING_COMMANDS.has(trimmed) && DEFAULT_SPRING_COMMANDS[next]) {
      const detected = useWsl ? launchOptions.find((option) => option.buildTool === next) : undefined;
      setCommand(detected?.command || (useWsl && next === 'gradle' ? 'gradle bootRun' : DEFAULT_SPRING_COMMANDS[next]));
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

  const applyWslFolder = (path: string): boolean => {
    const folder = parseWslFolder(path);
    if (folder) {
      setUseWsl(true);
      setWslDistro(folder.distro);
      setCwd(folder.cwd);
      return true;
    }
    if (effectiveUseWsl) {
      const mapped = windowsPathToWslPath(path);
      if (mapped) {
        setUseWsl(true);
        setCwd(mapped);
        return true;
      }
    }
    return false;
  };

  const handlePickFolder = async (target: 'windows' | 'wsl' = 'windows') => {
    try {
      const { path } = await api.pickFolder(target === 'wsl' ? effectiveDistro : undefined);
      if (!path) return;
      if (!applyWslFolder(path)) {
        if (effectiveUseWsl) {
          setError('请选择 Windows 本地盘符目录或 WSL 发行版内的目录');
          return;
        }
        setCwd(path);
      }
      setError('');
      if (!name) {
        const seg = path.split(/[\\/]/).filter(Boolean).pop();
        if (seg) setName(seg);
      }
    } catch (error) {
      setError((error as Error).message);
    }
  };

  // Safe local runtime picker: binds into modal state so clicking Save never overwrites it!
  const handlePickRuntimeDirInsideModal = async () => {
    setPickingRuntimeDir(true);
    setError('');
    try {
      const picked = await api.pickFolder();
      if (!picked.path) return;
      const targetKind: RuntimeKind | undefined =
        type === 'node' ? 'node' : type === 'spring' ? 'java' : undefined;
      const res = await api.addRuntimeDir({
        path: picked.path,
        kind: targetKind,
      });
      await onRefreshRuntimes?.();
      if (res.added.kind === 'java') setJavaRuntimeId(res.added.id);
      else if (res.added.kind === 'node') setNodeRuntimeId(res.added.id);
      else if (res.added.kind === 'maven') setMavenRuntimeId(res.added.id);
      else if (res.added.kind === 'gradle') setGradleRuntimeId(res.added.id);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPickingRuntimeDir(false);
    }
  };

  const handleCreatePreset = () => {
    const pName = newPresetName.trim();
    if (!pName) return;
    const preset: EnvPreset = {
      id: `preset-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: pName,
      color: PRESET_COLORS[presets.length % PRESET_COLORS.length],
      springProfile: type === 'spring' ? pName : undefined,
      envFiles: [],
      envGroupIds: [],
      vars: [],
    };
    setPresets((prev) => [...prev, preset]);
    setSelectedPresetId(preset.id);
    setNewPresetName('');
    setAddingPreset(false);
  };

  const handleDeletePreset = (id: string) => {
    const next = presets.filter((p) => p.id !== id);
    setPresets(next);
    if (selectedPresetId === id) {
      setSelectedPresetId(next[0]?.id || '');
    }
  };

  // Non-destructive refresh: inspects current cwd draft and merges newly discovered presets without losing modal edits
  const handleRefreshEnvsInsideModal = async () => {
    if (!canScan) {
      setEnvTip(effectiveUseWsl ? '请先选择发行版和 Linux 项目目录' : '请先填写项目工作目录');
      return;
    }
    setRefreshingEnvs(true);
    setEnvTip(null);
    try {
      const res = await api.inspectLaunchOptions(
        effectiveCwd,
        command,
        effectiveUseWsl ? effectiveDistro : undefined
      );
      setLaunchOptions(res.options || []);
      setDetectedProfiles(res.springProfiles || []);
      setDetectedEnvFiles(res.envFiles || []);
      const existingNames = new Set(presets.map((p) => p.name.toLowerCase()));
      const added: EnvPreset[] = [];
      const addEnvFilePresets = () => {
        for (const ef of res.envFiles || []) {
          const cleanName = ef === '.env' ? 'default' : ef.replace(/^\.env\./, '');
          if (!cleanName || existingNames.has(cleanName.toLowerCase())) continue;
          existingNames.add(cleanName.toLowerCase());
          added.push({
            id: `preset-${Date.now()}-${added.length}-${Math.random().toString(36).slice(2, 5)}`,
            name: cleanName,
            color: PRESET_COLORS[(presets.length + added.length) % PRESET_COLORS.length],
            envFiles:
              ef === '.env'
                ? ['.env']
                : ['.env', ef].filter((x) => (res.envFiles || []).includes(x)),
            vars: [],
          });
        }
      };
      if (type === 'spring') {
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
        if ((res.springProfiles || []).length === 0 && (res.envFiles || []).length > 0) {
          addEnvFilePresets();
        }
      } else {
        addEnvFilePresets();
      }
      if (added.length > 0) {
        setPresets((prev) => [...prev, ...added]);
        if (!selectedPresetId) setSelectedPresetId(added[0].id);
        setEnvTip(`已发现并合并 ${added.length} 个新环境：${added.map((a) => a.name).join('、')}（点击右下角保存生效）`);
      } else {
        setEnvTip(`已重新扫描目录，未发现新的环境预设（当前共 ${presets.length} 个）`);
      }
    } catch (error) {
      setEnvTip((error as Error).message || '扫描项目环境失败');
    } finally {
      setRefreshingEnvs(false);
    }
  };

  const handleInstallDeps = async () => {
    if (!initial?.id || !onRunServiceSetup) return;
    setRunningSetup(true);
    try {
      await onRunServiceSetup(initial.id, {
        command: setupCommand.trim() || undefined,
      });
    } finally {
      setRunningSetup(false);
    }
  };

  const togglePresetEnvFile = (file: string) => {
    if (!currentPreset) return;
    const list = currentPreset.envFiles || [];
    const next = list.includes(file) ? list.filter((x) => x !== file) : [...list, file];
    patchPreset({ envFiles: next });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const wslFolder = parseWslFolder(cwd);
    const targetIsWsl = useWsl || Boolean(wslFolder);
    const targetDistro = wslFolder?.distro ?? wslDistro.trim();
    const normalized = targetIsWsl ? normalizeWslInputPath(cwd) : undefined;
    const projectDir = targetIsWsl ? (normalized?.cwd ?? cwd.trim()) : cwd.trim();
    if (!name.trim() || !projectDir || !command.trim()) {
      setSectionTab('launch');
      setError('请填写服务名称、工作目录和启动命令');
      return;
    }
    if (targetIsWsl && (!targetDistro || !projectDir.startsWith('/'))) {
      setSectionTab('launch');
      setError('请选择或填写 WSL 发行版，并输入本地盘符路径（如 D:\\Projects\\app）或 Linux 绝对路径');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const payload: Partial<ServiceConfig> = {
        name: name.trim(),
        type,
        cwd: projectDir,
        wslDistro: (targetIsWsl ? targetDistro : null) as string | undefined,
        command: command.trim(),
        args: (args.trim() || null) as unknown as string | undefined,
        port: port ? Number(port) : undefined,
        basePath: (type !== 'spring' && basePath.trim() ? basePath.trim() : null) as unknown as
          | string
          | undefined,
        springBuildTool: type === 'spring' ? springBuildTool : undefined,
        jvmArgs: (type === 'spring' ? jvmArgs.trim() || null : null) as unknown as
          | string
          | undefined,
        readyPattern: (readyPattern.trim() || null) as unknown as string | undefined,
        setupCommand: (setupCommand.trim() || null) as unknown as string | undefined,
        autoSetupOnMissing,
        uniapp: (uniappCfg ?? null) as unknown as UniAppServiceConfig | undefined,
        presets,
        activePresetId: selectedPresetId || presets[0]?.id || undefined,
        vars: baseVars,
        discoveredEnvFiles: detectedEnvFiles.length > 0 ? detectedEnvFiles : undefined,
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

      await onSave(payload, initial?.id, selectedGroupId || null, {
        runSetupAfterCreate: !targetIsWsl && !initial && runSetupAfterCreate,
      });
      onClose();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const visibleLaunchOptions = launchOptions.filter((opt) => {
    if (type === 'spring') return opt.category !== 'script';
    if (type === 'node') return opt.category === 'script';
    return true;
  });

  const categoryMeta: Record<LaunchOption['category'], { label: string; cls: string }> = {
    task: { label: '任务', cls: 'bg-[#3574f0]/18 text-[#70b8ff] border-[#3574f0]/35' },
    module: { label: '模块', cls: 'bg-[#c77dbb]/18 text-[#c77dbb] border-[#c77dbb]/35' },
    mainClass: { label: '启动类', cls: 'bg-[#4ade80]/15 text-[#4ade80] border-[#4ade80]/30' },
    jar: { label: 'JAR', cls: 'bg-[#f0c674]/15 text-[#f0c674] border-[#f0c674]/35' },
    script: { label: '脚本', cls: 'bg-[#38bdf8]/15 text-[#38bdf8] border-[#38bdf8]/35' },
  };

  const allTypeOpts = [
    { id: 'spring' as const, label: 'Java / Spring Boot', icon: Coffee, color: 'text-[#6aab73]' },
    { id: 'node' as const, label: 'Node.js / 前端', icon: Hexagon, color: 'text-[#e5c07b]' },
    { id: 'custom' as const, label: '自定义命令', icon: Cpu, color: 'text-[#56a8f5]' },
  ];

  const groupPortConflict = useMemo(() => {
    const pNum = Number(port);
    if (!selectedGroupId || !Number.isInteger(pNum) || pNum <= 0) return null;
    const grp = groups.find((g) => g.id === selectedGroupId);
    if (!grp) return null;
    const holder = grp.items
      .map((it) => services.find((s) => s.id === it.serviceId))
      .find((s): s is ServiceConfig => Boolean(s && s.id !== initial?.id && s.port === pNum));
    if (!holder) return null;
    const used = new Set<number>();
    for (const s of services) {
      if (s.id !== initial?.id && s.port) used.add(s.port);
    }
    let nextFree = pNum + 1;
    while (used.has(nextFree) && nextFree < 65535) nextFree++;
    return { holderName: holder.name, conflictPort: pNum, suggestedPort: nextFree };
  }, [port, selectedGroupId, groups, services, initial?.id]);

  const availableEnvFiles = useMemo(() => {
    const set = new Set<string>(detectedEnvFiles);
    if (currentPreset?.envFiles) {
      for (const f of currentPreset.envFiles) set.add(f);
    }
    return Array.from(set);
  }, [detectedEnvFiles, currentPreset?.envFiles]);

  const setupServiceIds = useMemo(
    () => initial?.id && sectionTab === 'deps' ? [initial.id] : [],
    [initial?.id, sectionTab]
  );
  const setupTailLogs = useLiveLogs(logStore, setupServiceIds, false, 12);

  return (
    <div
      className="sd-modal-backdrop fixed inset-0 z-50 flex items-center justify-center p-4"
      onClick={onClose}
    >
      <form
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSubmit}
        className="sd-modal-sheet w-full max-w-3xl h-[86vh] max-h-[780px] bg-[#181a1f] border border-white/[0.12] rounded-[22px] overflow-hidden flex flex-col"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-4 py-3 bg-[#21242c] border-b border-white/[0.08] shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            {type === 'spring' ? (
              <Coffee className="w-4 h-4 text-[#6aab73] shrink-0" />
            ) : type === 'node' ? (
              <Hexagon className="w-4 h-4 text-[#f0c674] shrink-0" />
            ) : (
              <Cpu className="w-4 h-4 text-[#56a8f5] shrink-0" />
            )}
            <div className="min-w-0">
              <h2 className="text-[13.5px] font-semibold text-white truncate">
                {initial ? `编辑服务 · ${initial.name}` : '编辑新服务配置'}
              </h2>
              {cwd && (
                <div className="text-[10.5px] font-mono text-[#8d94a3] truncate">{cwd}</div>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-md hover:bg-white/[0.08] text-[#9da0a8] hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Clean 3-Tab Sliding Navigation Bar */}
        <div className="shrink-0 px-4 py-2 bg-[#1c1e25] border-b border-white/[0.07] flex items-center">
          <SlidingSegmentedControl
            value={sectionTab}
            onChange={setSectionTab}
            ariaLabel="编辑服务分区切换"
            buttonClassName="px-3.5 py-1.5 text-xs"
            options={[
              {
                value: 'launch',
                label: (
                  <>
                    <Rocket className="w-3.5 h-3.5 text-[#56a8f5]" />
                    <span>启动与运行环境</span>
                  </>
                ),
              },
              {
                value: 'env',
                label: (
                  <>
                    <SlidersHorizontal className="w-3.5 h-3.5 text-[#38bdf8]" />
                    <span>环境预设与变量</span>
                    {presets.length > 0 && (
                      <span className="px-1.5 py-[0.5px] rounded-full bg-white/10 text-[10px] font-mono">
                        {presets.length}
                      </span>
                    )}
                  </>
                ),
              },
              {
                value: 'deps',
                label: (
                  <>
                    <Package className="w-3.5 h-3.5 text-[#4ade80]" />
                    <span>依赖与环境准备</span>
                    {isPreparing || runningSetup ? (
                      <Loader2 className="w-3 h-3 text-[#56a8f5] animate-spin" />
                    ) : localDepStatus?.status === 'missing' ? (
                      <span className="px-1.5 py-[0.5px] rounded-full bg-[#f0c674]/20 text-[#f0c674] text-[10px]">
                        缺依赖
                      </span>
                    ) : null}
                  </>
                ),
              },
            ]}
          />
        </div>

        {/* Tab Body */}
        <div className="p-4 overflow-y-auto flex-1 min-h-0">
          <div key={sectionTab} className="sd-substage-enter space-y-3.5">
          {sectionTab === 'launch' && (
            <>
              {/* Basic Info */}
              <div className="p-3.5 rounded-xl bg-[#21242c] border border-white/[0.08] space-y-3">
                <div className="grid grid-cols-3 gap-2">
                  {allTypeOpts.map((opt) => {
                    const Icon = opt.icon;
                    const active = type === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => handleTypeChange(opt.id)}
                        className={`flex items-center justify-center gap-1.5 py-2 rounded-lg border text-xs font-medium cursor-pointer transition-colors ${
                          active
                            ? 'bg-[#3574f0]/20 border-[#3574f0] text-white'
                            : 'bg-[#14161c] border-white/[0.08] text-[#9da0a8] hover:text-white'
                        }`}
                      >
                        <Icon className={`w-3.5 h-3.5 ${opt.color}`} />
                        {opt.label}
                      </button>
                    );
                  })}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[11px] text-[#9aa0ae] mb-1">服务名称 *</label>
                    <input
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      placeholder="例如: admin-portal"
                      className="w-full h-8 px-2.5 rounded-lg bg-[#141518] border border-white/[0.09] focus:border-[#3574f0] text-xs text-white outline-none"
                    />
                  </div>

                  <div>
                    <label className="block text-[11px] text-[#9aa0ae] mb-1">所属分组</label>
                    <select
                      value={selectedGroupId}
                      onChange={(e) => setSelectedGroupId(e.target.value)}
                      className="w-full h-8 px-2 rounded-lg bg-[#141518] border border-white/[0.09] focus:border-[#3574f0] text-xs text-white outline-none"
                    >
                      <option value="">暂不分组（根目录）</option>
                      {groups.map((g) => (
                        <option key={g.id} value={g.id}>
                          {g.name} ({g.items.length} 个服务)
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label htmlFor="service-execution-target" className="block text-[11px] text-[#9aa0ae] mb-1">执行环境</label>
                    <select
                      id="service-execution-target"
                      value={effectiveUseWsl ? 'wsl' : 'windows'}
                      onChange={(e) => {
                        const nextWsl = e.target.value === 'wsl';
                        setUseWsl(nextWsl);
                        if (nextWsl) {
                          const mapped = windowsPathToWslPath(cwd);
                          if (mapped) setCwd(mapped);
                        } else {
                          const mappedWin = wslPathToWindowsPath(effectiveCwd);
                          if (mappedWin) setCwd(mappedWin);
                          else if (pastedWsl) setCwd('');
                        }
                        setSectionTab('launch');
                      }}
                      className="w-full h-8 px-2 rounded-lg bg-[#141518] border border-white/[0.09] focus:border-[#3574f0] text-xs text-white outline-none"
                    >
                      <option value="windows">Windows</option>
                      <option value="wsl">WSL</option>
                    </select>
                  </div>

                  {effectiveUseWsl && (
                    <WslDistroField
                      value={pastedWsl?.distro ?? wslDistro}
                      distros={distros}
                      unavailable={distroListUnavailable}
                      onChange={(name) => {
                        setUseWsl(true);
                        if (pastedWsl) setCwd(pastedWsl.cwd);
                        setWslDistro(name);
                      }}
                    />
                  )}

                  <div className="sm:col-span-2">
                    <label className="block text-[11px] text-[#9aa0ae] mb-1">项目工作目录 *</label>
                    <div className="flex gap-1.5">
                      <input
                        value={cwd}
                        onChange={(e) => setCwd(e.target.value)}
                        onBlur={() => applyWslFolder(cwd)}
                        placeholder={
                          effectiveUseWsl
                            ? 'D:\\Projects\\my-service 或 /mnt/d/... 或 /home/user/...'
                            : 'D:\\Projects\\my-service'
                        }
                        className="flex-1 h-8 px-2.5 rounded-lg bg-[#141518] border border-white/[0.09] focus:border-[#3574f0] text-xs font-mono text-white outline-none"
                      />
                      {effectiveUseWsl ? (
                        <>
                          <button
                            type="button"
                            onClick={() => void handlePickFolder('windows')}
                            title="选择 Windows 本地项目目录，将自动映射为 /mnt/<盘符>/... 在 WSL 中运行"
                            className="px-2.5 h-8 rounded-lg bg-[#282c35] hover:bg-[#323744] border border-white/[0.09] text-xs text-[#dfe1e5] flex items-center gap-1 cursor-pointer shrink-0"
                          >
                            <FolderOpen className="w-3.5 h-3.5 text-[#f0c674]" />
                            本地目录
                          </button>
                          <button
                            type="button"
                            disabled={!effectiveDistro}
                            onClick={() => void handlePickFolder('wsl')}
                            title="浏览 WSL 发行版内部文件系统（如 /home/...）"
                            className="px-2.5 h-8 rounded-lg bg-[#282c35] hover:bg-[#323744] border border-white/[0.09] text-xs text-[#c8cdd8] flex items-center gap-1 cursor-pointer shrink-0 disabled:opacity-50"
                          >
                            WSL 目录
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          onClick={() => void handlePickFolder('windows')}
                          className="px-2.5 h-8 rounded-lg bg-[#282c35] hover:bg-[#323744] border border-white/[0.09] text-xs text-[#dfe1e5] flex items-center gap-1 cursor-pointer shrink-0"
                        >
                          <FolderOpen className="w-3.5 h-3.5 text-[#f0c674]" />
                          浏览
                        </button>
                      )}
                    </div>
                    {effectiveUseWsl && normalizedWsl?.mappedFromWindows && (
                      <p className="mt-1 text-[11px] text-[#70b8ff] font-mono break-all">
                        将自动映射为 WSL 路径：{normalizedWsl.cwd}
                      </p>
                    )}
                    {effectiveUseWsl && !normalizedWsl?.mappedFromWindows && mappedWindowsDir && (
                      <p className="mt-1 text-[11px] text-[#8d94a3] break-all">
                        对应本地目录：<span className="font-mono text-[#c8cdd8]">{mappedWindowsDir}</span>（文件浏览、代码搜索和打开目录将直接访问本地）
                      </p>
                    )}
                  </div>

                  <div>
                    <label className="block text-[11px] text-[#9aa0ae] mb-1">
                      {useWsl ? '默认端口（用于 WSL 就绪检测）' : '默认端口（用于端口冲突检测）'}
                    </label>
                    <input
                      type="number"
                      value={port}
                      onChange={(e) => setPort(e.target.value)}
                      placeholder="自动从配置识别，如 8080 / 5173"
                      className="w-full h-8 px-2.5 rounded-lg bg-[#141518] border border-white/[0.09] focus:border-[#3574f0] text-xs font-mono text-white outline-none"
                    />
                    {groupPortConflict && (
                      <div className="mt-1.5 px-2 py-1 rounded-md bg-[#f0c674]/12 border border-[#f0c674]/35 text-[11px] text-[#f0c674] flex items-center justify-between gap-2">
                        <span>
                          端口 :{groupPortConflict.conflictPort} 与同组「{groupPortConflict.holderName}」重复
                        </span>
                        <button
                          type="button"
                          onClick={() => setPort(String(groupPortConflict.suggestedPort))}
                          className="px-1.5 py-0.5 rounded bg-[#f0c674]/20 hover:bg-[#f0c674]/30 text-white font-mono cursor-pointer shrink-0"
                        >
                          改用 :{groupPortConflict.suggestedPort}
                        </button>
                      </div>
                    )}
                  </div>
                  {type !== 'spring' && (
                    <div>
                      <label className="block text-[11px] text-[#9aa0ae] mb-1">
                        前端路径前缀 (publicPath / base，可选)
                      </label>
                      <input
                        value={basePath}
                        onChange={(e) => setBasePath(e.target.value)}
                        placeholder="默认 /，如 /adsm_asp/"
                        className="w-full h-8 px-2.5 rounded-lg bg-[#141518] border border-white/[0.09] focus:border-[#3574f0] text-xs font-mono text-white outline-none"
                      />
                    </div>
                  )}
                </div>
              </div>

              {/* Launch Mode & Startup Command */}
              <div className="p-3.5 rounded-xl bg-[#21242c] border border-white/[0.08] space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-semibold text-white">启动方式与启动命令</div>
                    <div className="text-[11px] text-[#8d94a3]">
                      自动扫描项目脚本和启动命令，点击即可选用
                    </div>
                  </div>
                  {canScan && (
                    <button
                      type="button"
                      disabled={scanningLaunchOpts}
                      onClick={() => void loadLaunchOptions(cwd, command)}
                      className="px-2 h-6 rounded-md bg-[#14161c] hover:bg-[#2c303b] border border-white/[0.09] text-[10.5px] text-[#70b8ff] flex items-center gap-1 cursor-pointer"
                    >
                      <RefreshCw
                        className={`w-3 h-3 ${scanningLaunchOpts ? 'animate-spin' : ''}`}
                      />
                      重新扫描
                    </button>
                  )}
                </div>
                {launchScanError && <p className="text-[11px] text-[#f0c674]">{launchScanError}</p>}

                {type === 'spring' && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11px] text-[#9aa0ae] mb-1">
                        构建 / 运行方式
                      </label>
                      <select
                        value={springBuildTool}
                        onChange={(e) =>
                          handleSpringToolChange(e.target.value as SpringBuildTool)
                        }
                        className="w-full h-8 px-2 rounded-lg bg-[#141518] border border-white/[0.09] focus:border-[#3574f0] text-xs text-white outline-none"
                      >
                        <option value="maven">Maven (spring-boot:run)</option>
                        <option value="gradle">Gradle (bootRun)</option>
                        <option value="jar">可执行 JAR (java -jar)</option>
                        <option value="custom">自定义命令</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] text-[#9aa0ae] mb-1">
                        基础 JVM 参数 (VM Options)
                      </label>
                      <input
                        value={jvmArgs}
                        onChange={(e) => setJvmArgs(e.target.value)}
                        placeholder="-Xms256m -Xmx1024m"
                        className="w-full h-8 px-2.5 rounded-lg bg-[#141518] border border-white/[0.09] focus:border-[#3574f0] text-xs font-mono text-white outline-none"
                      />
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <div className="sm:col-span-2">
                    <label className="block text-[11px] text-[#9aa0ae] mb-1">启动命令 *</label>
                    <input
                      value={command}
                      onChange={(e) => handleCommandChange(e.target.value)}
                      placeholder={type === 'spring' ? 'mvn spring-boot:run' : 'pnpm dev'}
                      className="w-full h-8 px-2.5 rounded-lg bg-[#141518] border border-white/[0.09] focus:border-[#3574f0] text-xs font-mono text-[#7ec787] outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-[#9aa0ae] mb-1">
                      附加参数（可选）
                    </label>
                    <input
                      value={args}
                      onChange={(e) => setArgs(e.target.value)}
                      placeholder="附加启动参数"
                      className="w-full h-8 px-2.5 rounded-lg bg-[#141518] border border-white/[0.09] focus:border-[#3574f0] text-xs font-mono text-white outline-none"
                    />
                  </div>
                </div>

                {canScan && visibleLaunchOptions.length > 0 && (
                  <div className="space-y-1.5 pt-1">
                    <div className="text-[10.5px] text-[#8d94a3] flex items-center gap-1">
                      <Sparkles className="w-3 h-3 text-[#56a8f5]" />
                      检测到 {visibleLaunchOptions.length} 种可用启动方式（点击切换）：
                    </div>
                    <div className="max-h-40 overflow-y-auto space-y-1.5 pr-0.5">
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
                            className={`w-full px-2.5 py-2 rounded-lg border flex items-center gap-2.5 text-left cursor-pointer transition-colors ${
                              active
                                ? 'bg-[#3574f0]/20 border-[#3574f0] text-white'
                                : 'bg-[#141518] border-white/[0.08] text-[#d5d8e0] hover:border-[#3574f0]/55'
                            }`}
                          >
                            <span
                              className={`shrink-0 w-12 text-center py-0.5 rounded border text-[10px] font-medium ${badge.cls}`}
                            >
                              {badge.label}
                            </span>
                            <div className="flex-1 min-w-0">
                              <div className="text-xs font-medium truncate">{opt.label}</div>
                              <div className="text-[10.5px] font-mono text-[#7c8393] truncate">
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
                  </div>
                )}
              </div>

              {/* Runtime Version Binding */}
              {!useWsl && <div className="p-3.5 rounded-xl bg-[#21242c] border border-white/[0.08] space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <HardDrive className="w-3.5 h-3.5 text-[#4ade80]" />
                    <span className="text-xs font-semibold text-white">运行环境版本绑定</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={pickingRuntimeDir}
                      onClick={() => void handlePickRuntimeDirInsideModal()}
                      className="px-2 h-6 rounded-md bg-[#14161c] hover:bg-[#2c303b] disabled:opacity-50 border border-white/[0.09] text-[10.5px] text-[#c8cdd8] hover:text-white flex items-center gap-1 cursor-pointer"
                    >
                      <FolderOpen className="w-3 h-3 text-[#f0c674]" />
                      {pickingRuntimeDir ? '识别中...' : '指定本地目录'}
                    </button>
                    {onOpenRuntimeManager && (
                      <button
                        type="button"
                        onClick={() =>
                          onOpenRuntimeManager('installed', type === 'node' ? 'node' : 'java')
                        }
                        className="px-2 h-6 rounded-md bg-[#14161c] hover:bg-[#2c303b] border border-white/[0.09] text-[10.5px] text-[#70b8ff] hover:text-white flex items-center gap-1 cursor-pointer"
                      >
                        <Download className="w-3 h-3" />
                        下载 / 管理运行时
                      </button>
                    )}
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  {(type === 'spring' || type === 'custom') && (
                    <div>
                      <label className="block text-[11px] text-[#9aa0ae] mb-1">
                        Java / JDK 版本
                      </label>
                      <select
                        value={javaRuntimeId}
                        onChange={(e) => setJavaRuntimeId(e.target.value)}
                        className="w-full h-8 px-2 rounded-lg bg-[#141518] border border-white/[0.09] focus:border-[#3574f0] text-xs text-white outline-none"
                      >
                        <option value="auto">自动匹配项目需求</option>
                        <option value="system">使用系统默认 PATH</option>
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
                      <label className="block text-[11px] text-[#9aa0ae] mb-1">Maven 版本</label>
                      <select
                        value={mavenRuntimeId}
                        onChange={(e) => setMavenRuntimeId(e.target.value)}
                        className="w-full h-8 px-2 rounded-lg bg-[#141518] border border-white/[0.09] focus:border-[#3574f0] text-xs text-white outline-none"
                      >
                        <option value="auto">
                          {usesMvnw ? '自动匹配（沿用 mvnw）' : '自动匹配'}
                        </option>
                        <option value="system">使用系统默认 PATH</option>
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
                      <label className="block text-[11px] text-[#9aa0ae] mb-1">Gradle 版本</label>
                      <select
                        value={gradleRuntimeId}
                        onChange={(e) => setGradleRuntimeId(e.target.value)}
                        className="w-full h-8 px-2 rounded-lg bg-[#141518] border border-white/[0.09] focus:border-[#3574f0] text-xs text-white outline-none"
                      >
                        <option value="auto">
                          {usesGradlew ? '自动匹配（沿用 gradlew）' : '自动匹配'}
                        </option>
                        <option value="system">使用系统默认 PATH</option>
                        {gradleRuntimes.map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.name} · {r.homeDir}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                  {(type === 'node' || type === 'custom') && (
                    <div>
                      <label className="block text-[11px] text-[#9aa0ae] mb-1">Node.js 版本</label>
                      <select
                        value={nodeRuntimeId}
                        onChange={(e) => setNodeRuntimeId(e.target.value)}
                        className="w-full h-8 px-2 rounded-lg bg-[#141518] border border-white/[0.09] focus:border-[#3574f0] text-xs text-white outline-none"
                      >
                        <option value="auto">自动匹配项目需求</option>
                        <option value="system">使用系统默认 PATH</option>
                        {nodeRuntimes.map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.name} · {r.homeDir}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                  <div>
                    <label className="block text-[11px] text-[#9aa0ae] mb-1">
                      就绪日志正则（编排组顺序启动用）
                    </label>
                    <input
                      value={readyPattern}
                      onChange={(e) => setReadyPattern(e.target.value)}
                      placeholder="如 Started .*Application 或 ready in"
                      className="w-full h-8 px-2.5 rounded-lg bg-[#141518] border border-white/[0.09] focus:border-[#3574f0] text-xs font-mono text-white outline-none"
                    />
                  </div>

                  {/* uni-app / WeChat Mini Program Integration Card */}
                  {!effectiveUseWsl && type !== 'spring' && (
                    <div className="pt-2 border-t border-white/[0.06] space-y-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <div>
                          <div className="text-[11.5px] font-medium text-[#e6e8ee]">
                            uni-app / 微信小程序编译与微信开发者工具联动
                          </div>
                          <div className="text-[10.5px] text-[#8d94a3]">
                            支持 HBuilderX 工程免装 HBuilderX 独立编译，就绪后自动拉起微信开发者工具
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            if (uniappCfg) {
                              setUniappCfg(undefined);
                            } else {
                              setUniappCfg({
                                projectKind: 'hbuilderx',
                                vueVersion: '3',
                                platform: 'mp-weixin',
                                outputDir: 'unpackage/dist/dev/mp-weixin',
                                autoOpenWeChatDevTools: true,
                              });
                              if (!command.trim()) {
                                setCommand('servicedeck-uniapp mp-weixin');
                              }
                              if (!readyPattern.trim()) {
                                setReadyPattern(
                                  'Build complete|Watching for changes|DONE\\s+Build complete|编译成功|ready in \\d+'
                                );
                              }
                            }
                          }}
                          className={`px-2.5 h-6 rounded-full text-[11px] font-medium cursor-pointer shrink-0 ${
                            uniappCfg
                              ? 'bg-[#4ade80]/20 text-[#4ade80] border border-[#4ade80]/40'
                              : 'bg-[#141518] text-[#9aa0ae] border border-white/[0.1] hover:text-white'
                          }`}
                        >
                          {uniappCfg ? '已启用' : '启用联动'}
                        </button>
                      </div>

                      {uniappCfg && (
                        <div className="p-2.5 rounded-xl bg-[#181a20] border border-white/[0.08] space-y-2">
                          <div className="grid grid-cols-3 gap-2">
                            <div>
                              <label className="block text-[10.5px] text-[#8d94a3] mb-1">工程类型</label>
                              <select
                                value={uniappCfg.projectKind}
                                onChange={(e) => {
                                  const kind = e.target.value as UniAppProjectKind;
                                  const nextOut =
                                    kind === 'cli'
                                      ? `dist/dev/${uniappCfg.platform}`
                                      : kind === 'native-mp'
                                        ? '.'
                                        : `unpackage/dist/dev/${uniappCfg.platform}`;
                                  setUniappCfg({ ...uniappCfg, projectKind: kind, outputDir: nextOut });
                                  if (kind === 'hbuilderx') {
                                    setCommand(
                                      `servicedeck-uniapp ${uniappCfg.platform}${uniappCfg.vueVersion === '2' ? ' vue2' : ''}`
                                    );
                                  }
                                }}
                                className="w-full h-7 px-2 rounded-lg bg-[#141518] border border-white/[0.09] text-[11px] text-white outline-none"
                              >
                                <option value="hbuilderx">HBuilderX (独立内核)</option>
                                <option value="cli">uni-app CLI</option>
                                <option value="native-mp">原生微信小程序</option>
                              </select>
                            </div>
                            <div>
                              <label className="block text-[10.5px] text-[#8d94a3] mb-1">Vue 版本</label>
                              <select
                                value={uniappCfg.vueVersion || '3'}
                                disabled={uniappCfg.projectKind === 'native-mp'}
                                onChange={(e) => {
                                  const v = e.target.value as UniAppVueVersion;
                                  setUniappCfg({ ...uniappCfg, vueVersion: v });
                                  if (
                                    uniappCfg.projectKind === 'hbuilderx' &&
                                    command.trim().toLowerCase().startsWith('servicedeck-uniapp')
                                  ) {
                                    setCommand(
                                      `servicedeck-uniapp ${uniappCfg.platform}${v === '2' ? ' vue2' : ''}`
                                    );
                                  }
                                }}
                                className="w-full h-7 px-2 rounded-lg bg-[#141518] border border-white/[0.09] text-[11px] text-white outline-none disabled:opacity-40"
                              >
                                <option value="3">Vue 3 (Vite)</option>
                                <option value="2">Vue 2 (Webpack)</option>
                              </select>
                            </div>
                            <div>
                              <label className="block text-[10.5px] text-[#8d94a3] mb-1">目标平台</label>
                              <select
                                value={uniappCfg.platform}
                                onChange={(e) => {
                                  const plat = e.target.value as UniAppPlatform;
                                  const nextOut =
                                    uniappCfg.projectKind === 'cli'
                                      ? `dist/dev/${plat}`
                                      : uniappCfg.projectKind === 'native-mp'
                                        ? '.'
                                        : `unpackage/dist/dev/${plat}`;
                                  setUniappCfg({
                                    ...uniappCfg,
                                    platform: plat,
                                    outputDir: nextOut,
                                    autoOpenWeChatDevTools: plat === 'mp-weixin',
                                  });
                                  if (
                                    uniappCfg.projectKind === 'hbuilderx' &&
                                    command.trim().toLowerCase().startsWith('servicedeck-uniapp')
                                  ) {
                                    setCommand(
                                      `servicedeck-uniapp ${plat}${uniappCfg.vueVersion === '2' ? ' vue2' : ''}`
                                    );
                                  }
                                }}
                                className="w-full h-7 px-2 rounded-lg bg-[#141518] border border-white/[0.09] text-[11px] text-white outline-none"
                              >
                                <option value="mp-weixin">微信小程序</option>
                                <option value="h5">H5 浏览器</option>
                              </select>
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center gap-2">
                            <div className="flex-1 min-w-[200px]">
                              <label className="block text-[10.5px] text-[#8d94a3] mb-1">
                                小程序产物目录（相对项目路径）
                              </label>
                              <input
                                value={uniappCfg.outputDir || ''}
                                onChange={(e) =>
                                  setUniappCfg({ ...uniappCfg, outputDir: e.target.value })
                                }
                                placeholder="unpackage/dist/dev/mp-weixin"
                                className="w-full h-7 px-2 rounded-lg bg-[#141518] border border-white/[0.09] text-[11px] font-mono text-white outline-none"
                              />
                            </div>
                            {uniappCfg.platform === 'mp-weixin' && (
                              <label className="inline-flex items-center gap-1.5 text-[11px] text-[#c8cdd8] pt-4 cursor-pointer select-none">
                                <input
                                  type="checkbox"
                                  checked={Boolean(uniappCfg.autoOpenWeChatDevTools)}
                                  onChange={(e) =>
                                    setUniappCfg({
                                      ...uniappCfg,
                                      autoOpenWeChatDevTools: e.target.checked,
                                    })
                                  }
                                  className="rounded border-white/20"
                                />
                                <span>编译就绪后自动拉起微信开发者工具</span>
                              </label>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>}
            </>
          )}

          {sectionTab === 'env' && (
            <>
              <div className="p-3.5 rounded-xl bg-[#21242c] border border-[#38bdf8]/30 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-semibold text-white">
                      环境预设与配置文件（.env / Spring Profile）
                    </div>
                    <div className="text-[11px] text-[#8d94a3]">
                      重新扫描项目目录可合并新环境，并保留已有预设
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={refreshingEnvs}
                      onClick={() => void handleRefreshEnvsInsideModal()}
                      className="px-2.5 h-7 rounded-lg bg-[#14161c] hover:bg-[#2c303b] disabled:opacity-50 border border-white/[0.1] text-xs text-[#e6e8ee] flex items-center gap-1 cursor-pointer"
                    >
                      <RefreshCw
                        className={`w-3.5 h-3.5 text-[#38bdf8] ${refreshingEnvs ? 'animate-spin' : ''}`}
                      />
                      刷新环境
                    </button>
                    <button
                      type="button"
                      onClick={() => setAddingPreset((v) => !v)}
                      className="px-2.5 h-7 rounded-lg bg-[#14161c] hover:bg-[#2c303b] border border-white/[0.1] text-xs text-[#c8cdd8] hover:text-white flex items-center gap-1 cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      新建环境
                    </button>
                  </div>
                </div>

                {addingPreset && (
                  <div className="flex items-center gap-2">
                    <input
                      autoFocus
                      value={newPresetName}
                      onChange={(e) => setNewPresetName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          handleCreatePreset();
                        }
                      }}
                      placeholder="输入环境名称，如 staging / local"
                      className="flex-1 h-7 px-2.5 rounded-lg bg-[#141518] border border-white/[0.1] text-xs text-white outline-none"
                    />
                    <button
                      type="button"
                      onClick={handleCreatePreset}
                      className="px-3 h-7 rounded-lg bg-[#3574f0] hover:bg-[#4682f5] text-xs text-white cursor-pointer"
                    >
                      添加
                    </button>
                  </div>
                )}

                {envTip && (
                  <div className="text-[11px] text-[#7dd3fc] bg-[#38bdf8]/10 border border-[#38bdf8]/25 rounded-lg px-2.5 py-1.5">
                    {envTip}
                  </div>
                )}

                {presets.length > 0 ? (
                  <>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {presets.map((p) => {
                        const active = p.id === selectedPresetId;
                        return (
                          <div
                            key={p.id}
                            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-xs cursor-pointer transition-colors ${
                              active
                                ? 'bg-[#3574f0]/22 border-[#3574f0] text-white'
                                : 'bg-[#14161c] border-white/[0.08] text-[#c8cdd8] hover:border-white/[0.18]'
                            }`}
                            onClick={() => setSelectedPresetId(p.id)}
                          >
                            <span
                              className="w-2 h-2 rounded-full"
                              style={{ backgroundColor: p.color || '#4ade80' }}
                            />
                            <span className="font-medium">{p.name}</span>
                            {p.port && (
                              <span className="text-[10.5px] font-mono text-[#8d94a3]">
                                :{p.port}
                              </span>
                            )}
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleDeletePreset(p.id);
                              }}
                              title="删除该环境预设"
                              className="ml-0.5 text-[#7c8393] hover:text-[#ff8b96] cursor-pointer"
                            >
                              <X className="w-3 h-3" />
                            </button>
                          </div>
                        );
                      })}
                    </div>

                    {currentPreset && (
                      <div className="p-3 rounded-lg bg-[#14161c] border border-white/[0.07] space-y-2.5">
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                          {type === 'spring' && (
                            <div>
                              <label className="block text-[10.5px] text-[#8d94a3] mb-1">
                                Spring Active Profile
                              </label>
                              <input
                                value={currentPreset.springProfile || ''}
                                onChange={(e) => patchPreset({ springProfile: e.target.value })}
                                placeholder={detectedProfiles.join(', ') || 'dev / test / prod'}
                                className="w-full h-7 px-2 rounded bg-[#1b1e25] border border-white/[0.09] text-xs font-mono text-white outline-none"
                              />
                            </div>
                          )}
                          <div>
                            <label className="block text-[10.5px] text-[#8d94a3] mb-1">
                              该环境覆盖端口（可选）
                            </label>
                            <input
                              type="number"
                              value={currentPreset.port ?? ''}
                              onChange={(e) =>
                                patchPreset({
                                  port: e.target.value ? Number(e.target.value) : undefined,
                                })
                              }
                              placeholder="留空继承默认端口"
                              className="w-full h-7 px-2 rounded bg-[#1b1e25] border border-white/[0.09] text-xs font-mono text-white outline-none"
                            />
                          </div>
                        </div>

                        {availableEnvFiles.length > 0 && (
                          <div className="flex flex-wrap items-center gap-3 text-[11px] text-[#cfd5e2]">
                            <span className="text-[#8d94a3]">加载 .env 文件:</span>
                            {availableEnvFiles.map((file) => {
                              const checked = (currentPreset.envFiles || []).includes(file);
                              return (
                                <label
                                  key={file}
                                  className="inline-flex items-center gap-1 cursor-pointer font-mono"
                                >
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={() => togglePresetEnvFile(file)}
                                    className="accent-[#3574f0]"
                                  />
                                  <span>{file}</span>
                                </label>
                              );
                            })}
                          </div>
                        )}
                        {useWsl && (
                          <div className="flex items-center gap-2">
                            <input
                              aria-label="WSL .env 文件路径"
                              value={envFilePath}
                              onChange={(e) => setEnvFilePath(e.target.value)}
                              placeholder=".env.local"
                              className="min-w-0 flex-1 h-7 px-2 rounded-md bg-[#141518] border border-white/[0.09] text-xs text-white"
                            />
                            <button
                              type="button"
                              disabled={!envFilePath.trim()}
                              onClick={() => {
                                const files = currentPreset.envFiles || [];
                                const file = envFilePath.trim();
                                if (!files.includes(file)) patchPreset({ envFiles: [...files, file] });
                                setEnvFilePath('');
                              }}
                              className="text-xs text-[#70b8ff] disabled:opacity-50 cursor-pointer"
                            >添加 .env 文件</button>
                          </div>
                        )}

                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between">
                            <span className="text-[10.5px] text-[#8d94a3]">
                              环境「{currentPreset.name}」专属环境变量
                            </span>
                            <button
                              type="button"
                              onClick={() =>
                                patchPreset({
                                  vars: [
                                    ...(currentPreset.vars || []),
                                    { key: '', value: '', enabled: true },
                                  ],
                                })
                              }
                              className="text-[10.5px] text-[#70b8ff] hover:underline flex items-center gap-0.5 cursor-pointer"
                            >
                              <Plus className="w-3 h-3" /> 添加变量
                            </button>
                          </div>
                          {(currentPreset.vars || []).map((v, idx) => (
                            <EnvVarRow
                              key={`pv-${currentPreset.id}-${idx}`}
                              item={v}
                              showEnabledToggle
                              onChange={(next) => {
                                const list = [...(currentPreset.vars || [])];
                                list[idx] = next;
                                patchPreset({ vars: list });
                              }}
                              onDelete={() => {
                                const list = (currentPreset.vars || []).filter((_, i) => i !== idx);
                                patchPreset({ vars: list });
                              }}
                            />
                          ))}
                        </div>
                      </div>
                    )}
                  </>
                ) : (
                  <div className="text-[11px] text-[#7c8393]">
                    暂无环境预设，可点击右上角「刷新环境」自动扫描或「新建环境」手动添加。
                  </div>
                )}

                {/* Service-wide Base Env Vars */}
                <div className="space-y-1.5 pt-1 border-t border-white/[0.06]">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] text-[#9aa0ae]">
                      通用环境变量（所有环境生效，{baseVars.length} 项）
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        setBaseVars((prev) => [...prev, { key: '', value: '', enabled: true }])
                      }
                      className="text-[10.5px] text-[#70b8ff] hover:underline flex items-center gap-0.5 cursor-pointer"
                    >
                      <Plus className="w-3 h-3" /> 添加通用变量
                    </button>
                  </div>
                  {baseVars.map((v, idx) => (
                    <EnvVarRow
                      key={`bv-${idx}`}
                      item={v}
                      showEnabledToggle
                      onChange={(next) =>
                        setBaseVars((prev) => prev.map((it, i) => (i === idx ? next : it)))
                      }
                      onDelete={() => setBaseVars((prev) => prev.filter((_, i) => i !== idx))}
                    />
                  ))}
                </div>
              </div>

              {/* Restored Resolved Env Preview for Existing Services */}
              {initial?.id && (
                <div className="p-3 rounded-xl bg-[#21242c] border border-white/[0.08] space-y-2">
                  <button
                    type="button"
                    onClick={() => setShowEnvPreview((v) => !v)}
                    className="w-full flex items-center justify-between text-xs text-[#c8cdd8] hover:text-white cursor-pointer"
                  >
                    <span className="inline-flex items-center gap-1.5 font-medium">
                      <Eye className="w-3.5 h-3.5 text-[#38bdf8]" />
                      查看已保存的最终生效环境变量预览
                    </span>
                    {showEnvPreview ? (
                      <ChevronDown className="w-3.5 h-3.5" />
                    ) : (
                      <ChevronRight className="w-3.5 h-3.5" />
                    )}
                  </button>
                  {showEnvPreview && envPreview && (
                    <div className="p-2.5 rounded-lg bg-[#111318] border border-white/[0.06] max-h-44 overflow-y-auto space-y-1 font-mono text-[11px]">
                      <div className="text-[#8d94a3]">$ {envPreview.command}</div>
                      {envPreview.envEntries.length === 0 ? (
                        <div className="text-[#666c7a]">无附加注入变量（使用系统环境）</div>
                      ) : (
                        envPreview.envEntries.map((ent) => (
                          <div key={ent.key} className="flex items-baseline gap-2 break-all">
                            <span className="text-[#7ec787] shrink-0">{ent.key}=</span>
                            <span className="text-[#dfe1e5] flex-1">
                              {ent.secret ? '••••••••' : ent.value}
                            </span>
                            <span className="text-[10px] text-[#7c8393] shrink-0">{ent.source}</span>
                          </div>
                        ))
                      )}
                    </div>
                  )}
                </div>
              )}
            </>
          )}

          {sectionTab === 'deps' && useWsl && (
            <p className="text-xs text-[#c8cdd8]">请在 {wslDistro || '选定的 WSL 发行版'} 中安装服务的运行时和依赖。</p>
          )}
          {sectionTab === 'deps' && !useWsl && (
            <div className="p-3.5 rounded-xl bg-[#21242c] border border-[#4ade80]/30 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-semibold text-white">依赖管理与环境准备</span>
                    {localDepStatus && localDepStatus.status !== 'unknown' && (
                      <span
                        className={`px-2 py-[1px] rounded-full text-[10px] border ${
                          localDepStatus.status === 'ok'
                            ? 'bg-[#4ade80]/15 border-[#4ade80]/30 text-[#4ade80]'
                            : localDepStatus.status === 'missing'
                              ? 'bg-[#f0c674]/15 border-[#f0c674]/35 text-[#f0c674]'
                              : 'bg-[#38bdf8]/15 border-[#38bdf8]/35 text-[#7dd3fc]'
                        }`}
                      >
                        {localDepStatus.status === 'ok'
                          ? '依赖就绪'
                          : localDepStatus.status === 'missing'
                            ? '缺少依赖'
                            : '依赖有更新'}
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] text-[#8d94a3] mt-0.5">
                    {localDepStatus?.reason ||
                      '留空自动探测包管理器（pnpm / yarn / bun / npm / maven）'}
                    {npmRegistry ? ` · 镜像源: ${npmRegistry}` : ''}
                  </div>
                </div>

                {initial?.id && onRunServiceSetup && (
                  <button
                    type="button"
                    disabled={
                      runningSetup ||
                      isPreparing ||
                      (!setupCommand.trim() && !localDepStatus?.effectiveCommand)
                    }
                    onClick={() => void handleInstallDeps()}
                    className="px-3 h-7 rounded-lg bg-[#2f7d4b] hover:bg-[#379258] disabled:opacity-50 text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer shrink-0"
                  >
                    {runningSetup || isPreparing ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Package className="w-3.5 h-3.5" />
                    )}
                    {runningSetup || isPreparing
                      ? '正在安装依赖...'
                      : `一键安装依赖 (${setupCommand.trim() || localDepStatus?.effectiveCommand || 'install'})`}
                  </button>
                )}
              </div>

              <div className="space-y-2.5">
                <div>
                  <label className="block text-[11px] text-[#9aa0ae] mb-1">
                    自定义准备命令（留空按 lockfile / pom.xml 自动识别）
                  </label>
                  <input
                    value={setupCommand}
                    onChange={(e) => setSetupCommand(e.target.value)}
                    placeholder="留空自动识别，如 pnpm install"
                    className="w-full h-8 px-2.5 rounded-lg bg-[#141518] border border-white/[0.09] focus:border-[#3574f0] text-xs font-mono text-white outline-none"
                  />
                </div>

                <label className="flex items-center gap-2 text-xs text-[#cfd5e2] cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={autoSetupOnMissing}
                    onChange={(e) => setAutoSetupOnMissing(e.target.checked)}
                    className="accent-[#3574f0] cursor-pointer"
                  />
                  <span>启动服务前若缺少依赖（如无 node_modules），自动安装后再启动</span>
                </label>

                {!initial && (
                  <label className="flex items-center gap-2 text-xs text-[#7ec787] cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={runSetupAfterCreate}
                      onChange={(e) => setRunSetupAfterCreate(e.target.checked)}
                      className="accent-[#4ade80] cursor-pointer"
                    />
                    <span>点击「创建服务」后立即在后台执行一次依赖安装</span>
                  </label>
                )}
              </div>

              {/* Inline Live Setup Output Tail so user doesn't have to close modal to see progress */}
              {initial?.id && (isPreparing || runningSetup || setupTailLogs.length > 0) && (
                <div className="space-y-1">
                  <div className="text-[10.5px] text-[#8d94a3] flex items-center justify-between">
                    <span>最近控制台 / 依赖安装输出</span>
                    {(isPreparing || runningSetup) && (
                      <span className="text-[#70b8ff] inline-flex items-center gap-1">
                        <Loader2 className="w-3 h-3 animate-spin" /> 实时输出中...
                      </span>
                    )}
                  </div>
                  <div className="p-2.5 rounded-lg bg-[#101217] border border-white/[0.06] max-h-44 overflow-y-auto font-mono text-[11px] text-[#cfd5e2] space-y-0.5">
                    {setupTailLogs.map((l) => (
                      <div key={l.id} className="break-all leading-relaxed">
                        {l.plain}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {error && (
            <div className="p-2.5 rounded-lg bg-[#f75464]/15 border border-[#f75464]/50 text-xs text-[#ff8b96]">
              {error}
            </div>
          )}
          </div>
        </div>

        {/* Footer */}
        <div className="px-4 py-3 bg-[#16181f] border-t border-white/[0.08] flex items-center justify-between gap-2 shrink-0">
          <div>
            {initial && onDeleteService && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onDeleteService(initial);
                }}
                className="px-3 h-8 rounded-lg bg-[#472128] hover:bg-[#5e2a34] border border-[#f75464]/25 text-[#ff8b96] text-xs flex items-center gap-1.5 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                删除服务
              </button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 h-8 rounded-lg bg-[#282c35] hover:bg-[#323744] text-xs text-[#dfe1e5] cursor-pointer"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={saving}
              className="px-4 h-8 rounded-lg bg-[#3574f0] hover:bg-[#4682f5] disabled:opacity-50 text-xs font-medium text-white cursor-pointer"
            >
              {saving ? '保存中...' : initial ? '保存修改' : '创建服务'}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
};
