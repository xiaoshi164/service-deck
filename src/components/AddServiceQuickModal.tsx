import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  Coffee,
  Cpu,
  FolderOpen,
  Hexagon,
  Loader2,
  Pencil,
  Plus,
  Smartphone,
  X,
} from 'lucide-react';
import type {
  LaunchOption,
  ServiceConfig,
  ServiceGroup,
  ServiceType,
  UniAppServiceConfig,
} from '../../shared/types';
import { api } from '../lib/api';
import {
  normalizeWslInputPath,
  parseWslFolder,
  useWslDistros,
  windowsPathToWslPath,
  wslPathToWindowsPath,
} from '../lib/wsl';
import { ThemedSelect } from './FluidControls';
import { WslDistroField } from './WslDistroField';

export interface AddServicePrefill {
  cwd: string;
  name: string;
  type: ServiceType;
  command: string;
  port?: number;
  portExplicit?: boolean;
  portConflictWarning?: string;
  basePath?: string;
  springBuildTool?: 'maven' | 'gradle' | 'jar' | 'custom';
  readyPattern?: string;
  uniapp?: UniAppServiceConfig;
  groupId: string | null;
  wslDistro?: string;
}

const GROUP_COLORS = ['#3574F0', '#38BDF8', '#4ADE80', '#C77DBB', '#F0C674', '#FB7185'];

function normalizePathKey(p: string): string {
  return p.trim().replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
}

interface AddServiceQuickModalProps {
  groups: ServiceGroup[];
  services: ServiceConfig[];
  defaultGroupId?: string | null;
  onGroupCreated: (group: ServiceGroup) => void;
  onEditExistingService: (svc: ServiceConfig) => void;
  onClose: () => void;
  onProceed: (prefill: AddServicePrefill) => void;
}

function inferFromInspection(
  cwd: string,
  options: LaunchOption[],
  springProfiles: string[],
  envFiles: string[],
  port?: number,
  linux = false,
  meta?: {
    portExplicit?: boolean;
    basePath?: string;
    recommendedCommand?: string;
    uniapp?: UniAppServiceConfig;
    readyPattern?: string;
  },
): Omit<AddServicePrefill, 'groupId'> {
  const seg = cwd.split(/[\\/]/).filter(Boolean).pop() || 'my-service';
  if (meta?.uniapp && !linux) {
    return {
      cwd,
      name: seg,
      type: 'node',
      command:
        meta.recommendedCommand ||
        (meta.uniapp.projectKind === 'hbuilderx'
          ? `servicedeck-uniapp ${meta.uniapp.platform}${meta.uniapp.vueVersion === '2' ? ' vue2' : ''}`
          : meta.uniapp.projectKind === 'native-mp'
            ? 'servicedeck-uniapp native-mp'
            : options[0]?.command || ''),
      port: meta.uniapp.platform === 'mp-weixin' ? undefined : port,
      portExplicit: meta.uniapp.platform === 'mp-weixin' ? false : meta.portExplicit,
      readyPattern: meta.readyPattern,
      uniapp: meta.uniapp,
    };
  }
  const hasSpringOpt =
    springProfiles.length > 0 || options.some((o) => o.category !== 'script');
  const scriptOpts = options.filter((o) => o.category === 'script');
  const hasNodeOpt =
    Boolean(meta?.recommendedCommand) ||
    (!linux && envFiles.length > 0) ||
    scriptOpts.length > 0;

  if (hasSpringOpt && !hasNodeOpt) {
    const first = options.find((o) => o.category !== 'script');
    return {
      cwd,
      name: seg,
      type: 'spring',
      command: first?.command || 'mvn spring-boot:run',
      port: port ?? 8080,
      portExplicit: meta?.portExplicit ?? port !== undefined,
      springBuildTool: first?.buildTool || 'maven',
    };
  }
  if (hasNodeOpt) {
    const nonBuildRe =
      /^script\s*·\s*(?:pre|post)?(?:build|test|unit|e2e|lint|eslint|prettier|format|typecheck|tsc|clean|prepare|install)\b/i;
    const devScript =
      (meta?.recommendedCommand
        ? scriptOpts.find((o) => o.command === meta.recommendedCommand)
        : undefined) ||
      scriptOpts.find((o) => /^script\s*·\s*dev$/i.test(o.label)) ||
      scriptOpts.find((o) => /^script\s*·\s*serve$/i.test(o.label)) ||
      scriptOpts.find((o) => /^script\s*·\s*start$/i.test(o.label)) ||
      scriptOpts.find((o) => /\b(?:dev|serve|start)\b/i.test(o.label) && !nonBuildRe.test(o.label)) ||
      scriptOpts.find((o) => !nonBuildRe.test(o.label)) ||
      scriptOpts[0];
    const desc = devScript?.description || '';
    const scriptPortMatch = desc.match(/(?:--port|-p)(?:\s+|=)(\d{2,5})\b|\bPORT=(\d{2,5})\b/i);
    const matchedScriptPort = scriptPortMatch
      ? Number(scriptPortMatch[1] || scriptPortMatch[2])
      : undefined;
    const inferredPort =
      port ??
      matchedScriptPort ??
      (/\b(?:vue-cli-service\s+serve|webpack-dev-server|webpack\s+serve)\b/i.test(desc)
        ? 8080
        : /\bvite\b/i.test(desc)
          ? 5173
          : /\bnext\b/i.test(desc)
            ? 3000
            : undefined);
    return {
      cwd,
      name: seg,
      type: 'node',
      command: meta?.recommendedCommand || devScript?.command || '',
      port: inferredPort,
      portExplicit: meta?.portExplicit ?? Boolean(matchedScriptPort),
      basePath: meta?.basePath,
    };
  }
  return {
    cwd,
    name: seg,
    type: 'custom',
    command: options[0]?.command || '',
    port,
  };
}

export const AddServiceQuickModal: React.FC<AddServiceQuickModalProps> = ({
  groups,
  services,
  defaultGroupId = null,
  onGroupCreated,
  onEditExistingService,
  onClose,
  onProceed,
}) => {
  const [cwd, setCwd] = useState('');
  const [useWsl, setUseWsl] = useState(false);
  const pastedWsl = parseWslFolder(cwd);
  const isWsl = useWsl || Boolean(pastedWsl);
  const recentDistro = [...services].reverse().find((service) => service.wslDistro)?.wslDistro;
  const { distro, setDistro, distros, unavailable } = useWslDistros(isWsl, '', recentDistro);
  const [selectedGroupId, setSelectedGroupId] = useState<string>(defaultGroupId || '');
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [newGroupName, setNewGroupName] = useState('');
  const [savingGroup, setSavingGroup] = useState(false);
  const [inspection, setInspection] = useState<{
    key: string;
    result?: Awaited<ReturnType<typeof api.inspectLaunchOptions>>;
    error?: string;
  }>();
  const [error, setError] = useState('');
  const normalizedWsl = isWsl ? normalizeWslInputPath(cwd) : undefined;
  const wslDistro = pastedWsl?.distro || (useWsl ? distro.trim() : undefined);
  const projectDir = isWsl ? (normalizedWsl?.cwd ?? cwd.trim()) : cwd.trim();
  const mappedWindowsDir = isWsl && projectDir.startsWith('/') ? wslPathToWindowsPath(projectDir) : undefined;
  const canScan = Boolean(projectDir && (!isWsl || (wslDistro && projectDir.startsWith('/'))));
  const scanKey = JSON.stringify([projectDir, wslDistro]);
  const currentInspection = inspection?.key === scanKey ? inspection : undefined;
  const inspected = currentInspection?.result;
  const inspecting = canScan && !currentInspection;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  useEffect(() => {
    if (!canScan) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const result = await api.inspectLaunchOptions(projectDir, undefined, wslDistro);
        if (!cancelled) setInspection({ key: scanKey, result });
      } catch (err) {
        if (!cancelled) setInspection({ key: scanKey, error: (err as Error).message });
      }
    }, 220);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [canScan, projectDir, scanKey, wslDistro]);

  const duplicateService = useMemo(() => {
    if (!canScan) return undefined;
    return services.find((s) => isWsl
      ? s.wslDistro?.toLowerCase() === wslDistro?.toLowerCase()
        && s.cwd.replace(/\/+$/, '') === projectDir.replace(/\/+$/, '')
      : !s.wslDistro && normalizePathKey(s.cwd) === normalizePathKey(projectDir));
  }, [canScan, isWsl, wslDistro, projectDir, services]);

  const handlePickFolder = async (target: 'windows' | 'wsl' = 'windows') => {
    try {
      const res = await api.pickFolder(target === 'wsl' ? wslDistro : undefined);
      if (res.path) {
        const pickedWsl = parseWslFolder(res.path);
        if (pickedWsl) {
          setUseWsl(true);
          setDistro(pickedWsl.distro);
          setCwd(pickedWsl.cwd);
        } else if (isWsl) {
          const mapped = windowsPathToWslPath(res.path);
          if (!mapped) {
            setError('请选择 Windows 本地盘符目录或 WSL 发行版内的目录');
            return;
          }
          setCwd(mapped);
        } else {
          setCwd(res.path);
        }
        setError('');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleInlineCreateGroup = async () => {
    const gName = newGroupName.trim();
    if (!gName) return;
    setSavingGroup(true);
    setError('');
    try {
      const created = await api.createGroup({
        name: gName,
        color: GROUP_COLORS[groups.length % GROUP_COLORS.length],
        launchMode: 'parallel',
        items: [],
      });
      onGroupCreated(created);
      setSelectedGroupId(created.id);
      setNewGroupName('');
      setCreatingGroup(false);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingGroup(false);
    }
  };

  const rawInferred = canScan
    ? inferFromInspection(
        projectDir,
        inspected?.options || [],
        inspected?.springProfiles || [],
        inspected?.envFiles || [],
        inspected?.port,
        isWsl,
        {
          portExplicit: inspected?.portExplicit,
          basePath: inspected?.basePath,
          recommendedCommand: inspected?.recommendedCommand,
          uniapp: inspected?.uniapp,
          readyPattern: inspected?.readyPattern,
        },
      )
    : null;

  const selectedGroup = groups.find((g) => g.id === selectedGroupId);

  const inferred = useMemo(() => {
    if (!rawInferred || !rawInferred.port || !selectedGroup) return rawInferred;
    const groupSvcs = selectedGroup.items
      .map((it) => services.find((s) => s.id === it.serviceId))
      .filter((s): s is ServiceConfig => Boolean(s));
    const holder = groupSvcs.find((s) => s.port === rawInferred.port);
    if (!holder) return rawInferred;

    const usedPorts = new Set<number>();
    for (const s of services) {
      if (s.port) usedPorts.add(s.port);
    }
    let nextFree = rawInferred.port + 1;
    while (usedPorts.has(nextFree) && nextFree < 65535) nextFree++;

    if (!rawInferred.portExplicit) {
      return {
        ...rawInferred,
        port: nextFree,
        portConflictWarning: `同组默认端口 :${rawInferred.port} 已被「${holder.name}」使用，已自动分配 :${nextFree}`,
      };
    }
    return {
      ...rawInferred,
      portConflictWarning: `配置端口 :${rawInferred.port} 与同组「${holder.name}」重复，建议在编辑页调整为 :${nextFree}`,
    };
  }, [rawInferred, selectedGroup, services]);

  const envCount =
    (inspected?.springProfiles.length || 0) + (inspected?.envFiles.length || 0);

  const handleContinue = (e: React.FormEvent) => {
    e.preventDefault();
    if (!inferred) {
      setError(
        isWsl
          ? '请选择 WSL 发行版，并选择或输入本地盘符路径（如 D:\\Projects\\app）或 Linux 绝对路径'
          : '请先选择或填写项目目录'
      );
      return;
    }
    if (isWsl && inspecting) return;
    onProceed({
      ...inferred,
      wslDistro,
      groupId: selectedGroupId || null,
    });
  };

  return (
    <div
      className="sd-modal-backdrop fixed inset-0 z-50 flex items-center justify-center p-4"
      onClick={onClose}
    >
      <form
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleContinue}
        className="sd-modal-sheet w-full max-w-[580px] bg-[#1c1e24] border border-white/[0.12] rounded-[22px] overflow-hidden flex flex-col"
      >
        {/* Header */}
        <div className="px-4 py-3 bg-[#21242c] border-b border-white/[0.08] flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="w-7 h-7 rounded-lg bg-[#3574f0]/20 border border-[#3574f0]/40 text-[#70b8ff] flex items-center justify-center">
              <Plus className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-[13.5px] font-semibold text-white">添加新服务</h2>
              <p className="text-[11px] text-[#8d94a3]">
                选好项目目录与所属分组后，直接打开编辑服务
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-md hover:bg-white/[0.08] text-[#9aa0ae] hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Single-Page Body: Directory + Group */}
        <div className="p-4 space-y-3.5 max-h-[75vh] overflow-y-auto">
          {/* Project Directory */}
          <div className="p-3.5 rounded-xl bg-[#21242c] border border-white/[0.08] space-y-2.5">
            <div className="grid grid-cols-2 gap-2">
              <div className="text-[11px] text-[#9aa0ae]">
                <label htmlFor="quick-execution-target">执行环境</label>
                <div className="mt-1">
                  <ThemedSelect
                    id="quick-execution-target"
                    value={isWsl ? 'wsl' : 'windows'}
                    options={[
                      { value: 'windows', label: 'Windows' },
                      { value: 'wsl', label: 'WSL' },
                    ]}
                    onChange={(nextVal) => {
                      const nextWsl = nextVal === 'wsl';
                      setUseWsl(nextWsl);
                      if (nextWsl) {
                        const mapped = windowsPathToWslPath(cwd);
                        if (mapped) setCwd(mapped);
                      } else {
                        const mappedWin = wslPathToWindowsPath(projectDir);
                        setCwd(mappedWin ?? (pastedWsl || cwd.trim().startsWith('/') ? '' : cwd));
                      }
                      setError('');
                    }}
                  />
                </div>
              </div>
              {isWsl && (
                <WslDistroField
                  value={pastedWsl?.distro ?? distro}
                  distros={distros}
                  unavailable={unavailable}
                  onChange={(name) => {
                    setUseWsl(true);
                    if (pastedWsl) setCwd(pastedWsl.cwd);
                    setDistro(name);
                  }}
                />
              )}
            </div>
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="quick-project-dir" className="text-xs font-semibold text-white">项目目录 *</label>
              {inspecting ? (
                <span className="inline-flex items-center gap-1 text-[10.5px] text-[#70b8ff]">
                  <Loader2 className="w-3 h-3 animate-spin" />
                  正在识别项目结构...
                </span>
              ) : inspected && (inspected.options.length > 0 || envCount > 0) ? (
                <span className="px-2 py-[1px] rounded-full bg-[#4ade80]/15 border border-[#4ade80]/30 text-[#4ade80] text-[10px]">
                  已自动识别项目结构
                </span>
              ) : null}
            </div>

            <div className="flex gap-2">
              <input
                id="quick-project-dir"
                autoFocus
                value={cwd}
                onChange={(e) => {
                  setCwd(e.target.value);
                  setError('');
                }}
                onBlur={() => {
                  if (isWsl && normalizedWsl?.mappedFromWindows) {
                    setCwd(normalizedWsl.cwd);
                  } else if (pastedWsl) {
                    setUseWsl(true);
                    setDistro(pastedWsl.distro);
                    setCwd(pastedWsl.cwd);
                  }
                }}
                placeholder={isWsl ? 'D:\\Projects\\my-service 或 /mnt/d/... 或 /home/user/...' : 'D:\\Projects\\my-service'}
                className="flex-1 h-8 px-2.5 rounded-lg bg-[#141518] border border-white/[0.09] focus:border-[#3574f0] text-xs font-mono text-white outline-none"
              />
              {isWsl ? (
                <>
                  <button
                    type="button"
                    onClick={() => void handlePickFolder('windows')}
                    title="选择 Windows 本地项目目录，将自动映射为 /mnt/<盘符>/... 在 WSL 中运行"
                    className="px-2.5 h-8 rounded-lg bg-[#282c35] hover:bg-[#323744] border border-white/[0.1] text-xs text-[#e6e8ee] flex items-center gap-1.5 cursor-pointer shrink-0"
                  >
                    <FolderOpen className="w-3.5 h-3.5 text-[#f0c674]" />
                    本地目录
                  </button>
                  <button
                    type="button"
                    disabled={!wslDistro}
                    onClick={() => void handlePickFolder('wsl')}
                    title="浏览 WSL 发行版内部文件系统（如 /home/...）"
                    className="px-2.5 h-8 rounded-lg bg-[#282c35] hover:bg-[#323744] border border-white/[0.1] text-xs text-[#c8cdd8] flex items-center gap-1.5 cursor-pointer shrink-0 disabled:opacity-50"
                  >
                    WSL 目录
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => void handlePickFolder('windows')}
                  className="px-3 h-8 rounded-lg bg-[#282c35] hover:bg-[#323744] border border-white/[0.1] text-xs text-[#e6e8ee] flex items-center gap-1.5 cursor-pointer shrink-0"
                >
                  <FolderOpen className="w-3.5 h-3.5 text-[#f0c674]" />
                  选择目录...
                </button>
              )}
            </div>
            {isWsl && normalizedWsl?.mappedFromWindows && (
              <p className="text-[11px] text-[#70b8ff] font-mono break-all">
                将自动映射为 WSL 路径：{normalizedWsl.cwd}
              </p>
            )}
            {isWsl && !normalizedWsl?.mappedFromWindows && mappedWindowsDir && (
              <p className="text-[11px] text-[#8d94a3] break-all">
                对应本地目录：<span className="font-mono text-[#c8cdd8]">{mappedWindowsDir}</span>（文件浏览、代码搜索和打开目录将直接访问本地）
              </p>
            )}
            {isWsl && currentInspection?.error && (
              <p className="text-[11px] text-[#f0c674]">{currentInspection.error}。也可以继续手动设置启动命令。</p>
            )}

            {duplicateService && (
              <div className="px-2.5 py-2 rounded-lg bg-[#f0c674]/12 border border-[#f0c674]/35 flex items-center justify-between gap-2 text-[11px] text-[#f0c674]">
                <span className="inline-flex items-center gap-1.5 min-w-0">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">
                    该目录已存在服务「{duplicateService.name}」
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => onEditExistingService(duplicateService)}
                  className="px-2 py-0.5 rounded bg-[#f0c674]/20 hover:bg-[#f0c674]/30 text-white inline-flex items-center gap-1 shrink-0 cursor-pointer"
                >
                  <Pencil className="w-3 h-3" />
                  直接编辑该服务
                </button>
              </div>
            )}

            {inferred && (
              <div className="px-2.5 py-2 rounded-lg bg-[#14161c] border border-white/[0.06] flex flex-wrap items-center gap-1.5 text-[11px]">
                <span className="px-2 py-0.5 rounded bg-white/[0.05] border border-white/[0.08] inline-flex items-center gap-1 text-[#e6e8ee]">
                  {inferred.uniapp ? (
                    <>
                      <Smartphone className="w-3 h-3 text-[var(--ok-text)]" />
                      {inferred.uniapp.projectKind === 'hbuilderx'
                        ? `uni-app (HBuilderX · Vue ${inferred.uniapp.vueVersion || '3'})`
                        : inferred.uniapp.projectKind === 'native-mp'
                          ? '原生微信小程序'
                          : `uni-app CLI (Vue ${inferred.uniapp.vueVersion || '3'})`}
                    </>
                  ) : inferred.type === 'spring' ? (
                    <>
                      <Coffee className="w-3 h-3 text-[#6aab73]" />
                      Java / Spring Boot
                    </>
                  ) : inferred.type === 'node' ? (
                    <>
                      <Hexagon className="w-3 h-3 text-[#f0c674]" />
                      Node.js / 前端
                    </>
                  ) : (
                    <>
                      <Cpu className="w-3 h-3 text-[#56a8f5]" />
                      自定义命令
                    </>
                  )}
                </span>
                {inferred.uniapp && (
                  <span className="px-2 py-0.5 rounded bg-[var(--ok-container)] border border-[var(--ok-text)]/30 text-[var(--ok-text)]">
                    {inferred.uniapp.platform === 'mp-weixin' ? '微信小程序' : 'H5'}
                  </span>
                )}
                {inspected && inspected.options.length > 0 && (
                  <span className="px-2 py-0.5 rounded bg-white/[0.05] border border-white/[0.08] font-mono text-[#c8cdd8]">
                    {inspected.options.length} 种启动方式
                  </span>
                )}
                {envCount > 0 && (
                  <span className="px-2 py-0.5 rounded bg-[#4ade80]/12 border border-[#4ade80]/30 text-[#4ade80]">
                    {envCount} 个环境配置
                  </span>
                )}
                {inferred.basePath && inferred.basePath !== '/' && (
                  <span className="px-2 py-0.5 rounded bg-[#38bdf8]/12 border border-[#38bdf8]/30 font-mono text-[#70b8ff]">
                    前缀 {inferred.basePath}
                  </span>
                )}
                {inferred.port && (
                  <span className="px-2 py-0.5 rounded bg-white/[0.05] border border-white/[0.08] font-mono text-[#c8cdd8]">
                    :{inferred.port}
                  </span>
                )}
              </div>
            )}
            {inferred?.portConflictWarning && (
              <div className="px-2.5 py-1.5 rounded-lg bg-[#f0c674]/12 border border-[#f0c674]/35 text-[11px] text-[#f0c674] flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                <span>{inferred.portConflictWarning}</span>
              </div>
            )}
          </div>

          {/* Group Selector + Inline Quick Create */}
          <div className="p-3.5 rounded-xl bg-[#21242c] border border-white/[0.08] space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-white">所属分组（可选）</span>
              <button
                type="button"
                onClick={() => setCreatingGroup((v) => !v)}
                className="px-2 h-6 rounded-md bg-[#16181e] hover:bg-[#2c303b] border border-white/[0.09] text-[10.5px] text-[#c8cdd8] hover:text-white flex items-center gap-1 cursor-pointer"
              >
                <Plus className="w-3 h-3" />
                新建分组
              </button>
            </div>

            {creatingGroup && (
              <div className="flex items-center gap-2">
                <input
                  autoFocus
                  value={newGroupName}
                  onChange={(e) => setNewGroupName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void handleInlineCreateGroup();
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      setCreatingGroup(false);
                    }
                  }}
                  placeholder="输入新分组名称，回车立即创建并选中..."
                  className="flex-1 h-7 px-2.5 rounded-lg bg-[#141518] border border-[#3574f0]/60 text-xs text-white outline-none"
                />
                <button
                  type="button"
                  disabled={savingGroup || !newGroupName.trim()}
                  onClick={() => void handleInlineCreateGroup()}
                  className="px-2.5 h-7 rounded-lg bg-[#3574f0] hover:bg-[#4682f5] disabled:opacity-50 text-xs text-white cursor-pointer"
                >
                  {savingGroup ? '创建中...' : '创建'}
                </button>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {groups.map((g) => {
                const active = selectedGroupId === g.id;
                return (
                  <button
                    key={g.id}
                    type="button"
                    onClick={() => setSelectedGroupId(g.id)}
                    className={`px-3 py-2.5 rounded-lg border text-left flex items-center justify-between gap-2 cursor-pointer transition-colors ${
                      active
                        ? 'bg-[#3574f0]/18 border-[#3574f0] ring-1 ring-[#3574f0]/40 text-white'
                        : 'bg-[#14161c] border-white/[0.08] text-[#d5d8e0] hover:border-white/[0.18]'
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className="w-2.5 h-2.5 rounded-sm shrink-0"
                        style={{ backgroundColor: g.color || '#3574f0' }}
                      />
                      <div className="min-w-0">
                        <div className="text-xs font-medium truncate">{g.name}</div>
                        <div className="text-[10.5px] text-[#8d94a3]">
                          {g.items.length} 个服务
                        </div>
                      </div>
                    </div>
                    {active && <Check className="w-3.5 h-3.5 text-[#70b8ff] shrink-0" />}
                  </button>
                );
              })}

              <button
                type="button"
                onClick={() => setSelectedGroupId('')}
                className={`px-3 py-2.5 rounded-lg border text-left flex items-center justify-between gap-2 cursor-pointer transition-colors ${
                  selectedGroupId === ''
                    ? 'bg-[#3574f0]/18 border-[#3574f0] ring-1 ring-[#3574f0]/40 text-white'
                    : 'bg-[#14161c] border-white/[0.08] text-[#d5d8e0] hover:border-white/[0.18]'
                }`}
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span className="w-2.5 h-2.5 rounded-sm bg-[#6c7385] shrink-0" />
                  <div className="min-w-0">
                    <div className="text-xs font-medium">暂不分组</div>
                    <div className="text-[10.5px] text-[#8d94a3]">放入默认根目录</div>
                  </div>
                </div>
                {selectedGroupId === '' && (
                  <Check className="w-3.5 h-3.5 text-[#70b8ff] shrink-0" />
                )}
              </button>
            </div>
          </div>

          {error && (
            <div className="px-3 py-2 rounded-lg bg-[#f75464]/15 border border-[#f75464]/45 text-xs text-[#ff8b96]">
              {error}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-4 py-3 bg-[#16181f] border-t border-white/[0.08] flex items-center justify-between gap-3">
          <span className="text-[11px] text-[#8d94a3] truncate">
            已选分组：
            <strong className="text-white ml-1">{selectedGroup?.name || '暂不分组'}</strong>
          </span>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 h-8 rounded-lg bg-[#282c35] hover:bg-[#323744] text-xs text-[#dfe1e5] cursor-pointer"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={isWsl && inspecting}
              className="px-4 h-8 rounded-lg bg-[#3574f0] hover:bg-[#4682f5] text-xs font-medium text-white flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <span>确定并打开编辑服务</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </form>
    </div>
  );
};
