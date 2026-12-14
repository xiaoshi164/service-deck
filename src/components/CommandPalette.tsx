import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Coffee,
  Cpu,
  FileSearch,
  Hexagon,
  Layers,
  Network,
  Pencil,
  Play,
  Plus,
  Route,
  Search,
  Square,
} from 'lucide-react';
import type {
  AppConfig,
  ServiceConfig,
  ServiceRuntime,
  WorkspaceSearchMode,
} from '../../shared/types';
import type { ActiveTarget } from './TopRunBar';

interface CommandPaletteProps {
  config: AppConfig;
  runtimes: Record<string, ServiceRuntime>;
  onClose: () => void;
  onSelectTarget: (t: ActiveTarget) => void;
  onStartService: (id: string) => void;
  onStopService: (id: string) => void;
  onStartGroup: (id: string) => void;
  onEditService: (svc: ServiceConfig) => void;
  onOpenPortManager: () => void;
  onOpenNewService: () => void;
  onOpenNewGroup: () => void;
  onOpenCodeSearch: (mode: WorkspaceSearchMode) => void;
}

interface PaletteItem {
  id: string;
  label: string;
  sublabel?: string;
  group: string;
  icon: React.ReactNode;
  badge?: string;
  action: () => void;
  secondaryAction?: {
    label: string;
    icon: React.ReactNode;
    onClick: () => void;
  };
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  config,
  runtimes,
  onClose,
  onSelectTarget,
  onStartService,
  onStopService,
  onStartGroup,
  onEditService,
  onOpenPortManager,
  onOpenNewService,
  onOpenNewGroup,
  onOpenCodeSearch,
}) => {
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const items = useMemo<PaletteItem[]>(() => {
    const list: PaletteItem[] = [];

    for (const grp of config.groups) {
      list.push({
        id: `grp:${grp.id}`,
        label: grp.name,
        sublabel: `${grp.items.length} 个服务 · ${grp.launchMode === 'sequential' ? '顺序编排' : '并行编排'}`,
        group: '服务编排组',
        icon: <Layers className="w-4 h-4 text-[#c77dbb]" />,
        badge: grp.defaultPresetName,
        action: () => {
          onSelectTarget({ kind: 'group', id: grp.id });
          onClose();
        },
        secondaryAction: {
          label: '启动组',
          icon: <Play className="w-3 h-3 fill-current" />,
          onClick: () => {
            onStartGroup(grp.id);
            onClose();
          },
        },
      });
    }

    for (const svc of config.services) {
      const rt = runtimes[svc.id];
      const running = rt?.status === 'running' || rt?.status === 'starting';
      const activePreset = svc.presets.find((p) => p.id === svc.activePresetId);
      list.push({
        id: `svc:${svc.id}`,
        label: svc.name,
        sublabel: svc.command,
        group: '服务列表',
        icon:
          svc.type === 'spring' ? (
            <Coffee className="w-4 h-4 text-[#6aab73]" />
          ) : svc.type === 'node' ? (
            <Hexagon className="w-4 h-4 text-[#f0c674]" />
          ) : (
            <Cpu className="w-4 h-4 text-[#56a8f5]" />
          ),
        badge: rt?.activePresetName || activePreset?.name,
        action: () => {
          onSelectTarget({ kind: 'service', id: svc.id });
          onClose();
        },
        secondaryAction: running
          ? {
              label: '停止',
              icon: <Square className="w-3 h-3 fill-current" />,
              onClick: () => {
                onStopService(svc.id);
                onClose();
              },
            }
          : {
              label: '启动',
              icon: <Play className="w-3 h-3 fill-current" />,
              onClick: () => {
                onStartService(svc.id);
                onClose();
              },
            },
      });
      list.push({
        id: `edit:${svc.id}`,
        label: `编辑服务 · ${svc.name}`,
        sublabel: '配置启动方式、运行环境、环境预设与依赖安装',
        group: '服务管理',
        icon: <Pencil className="w-3.5 h-3.5 text-[#70b8ff]" />,
        action: () => {
          onClose();
          onEditService(svc);
        },
      });
    }

    list.push(
      {
        id: 'act:search-text',
        label: '全局全文搜索 (Find in Files)',
        sublabel: '按关键字或正则搜索项目源码并实时预览 (Ctrl+Shift+F)',
        group: '代码检索',
        icon: <Search className="w-4 h-4 text-[#56a8f5]" />,
        badge: 'Ctrl+Shift+F',
        action: () => {
          onClose();
          onOpenCodeSearch('text');
        },
      },
      {
        id: 'act:search-endpoints',
        label: '搜索接口路径 (Endpoints)',
        sublabel: '按接口 URL 智能匹配 Spring / Express / NestJS / FastAPI / Gin 路由 (Ctrl+Shift+E)',
        group: '代码检索',
        icon: <Route className="w-4 h-4 text-[#4ade80]" />,
        badge: 'Ctrl+Shift+E',
        action: () => {
          onClose();
          onOpenCodeSearch('endpoints');
        },
      },
      {
        id: 'act:search-files',
        label: '快速定位文件 (Go to File)',
        sublabel: '跨服务按文件名或驼峰缩写快速打开文件 (Ctrl+P)',
        group: '代码检索',
        icon: <FileSearch className="w-4 h-4 text-[#f0c674]" />,
        badge: 'Ctrl+P',
        action: () => {
          onClose();
          onOpenCodeSearch('files');
        },
      },
      {
        id: 'act:new',
        label: '添加新服务',
        sublabel: '选择项目目录与所属分组后打开编辑服务',
        group: '快捷操作',
        icon: <Plus className="w-4 h-4 text-[#4ade80]" />,
        action: () => {
          onClose();
          onOpenNewService();
        },
      },
      {
        id: 'act:new-group',
        label: '新建自定义分组',
        sublabel: '在左侧栏创建服务分组，方便归类与一键启停',
        group: '快捷操作',
        icon: <Layers className="w-4 h-4 text-[#c77dbb]" />,
        action: () => {
          onClose();
          onOpenNewGroup();
        },
      },
      {
        id: 'act:ports',
        label: '端口占用检测与一键释放',
        sublabel: '查看本机监听端口并清理冲突进程',
        group: '快捷操作',
        icon: <Network className="w-4 h-4 text-[#38bdf8]" />,
        action: () => {
          onClose();
          onOpenPortManager();
        },
      }
    );

    const q = query.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (it) =>
        it.label.toLowerCase().includes(q) ||
        (it.sublabel || '').toLowerCase().includes(q) ||
        it.group.toLowerCase().includes(q)
    );
  }, [
    config,
    runtimes,
    query,
    onClose,
    onSelectTarget,
    onStartService,
    onStopService,
    onStartGroup,
    onEditService,
    onOpenPortManager,
    onOpenNewService,
    onOpenNewGroup,
    onOpenCodeSearch,
  ]);

  useEffect(() => {
    setCursor(0);
  }, [query]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      onClose();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setCursor((c) => (items.length ? (c + 1) % items.length : 0));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setCursor((c) => (items.length ? (c - 1 + items.length) % items.length : 0));
    } else if (e.key === 'Enter' && items[cursor]) {
      e.preventDefault();
      items[cursor].action();
    }
  };

  return (
    <div
      className="sd-modal-backdrop fixed inset-0 z-50 flex items-start justify-center pt-[13vh] px-4"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
        className="sd-modal-sheet w-full max-w-xl rounded-[22px] bg-[var(--surface-2)] border border-[var(--border-subtle)] overflow-hidden"
      >
        <div className="flex items-center gap-2.5 px-4 h-12 border-b border-white/[0.08]">
          <Search className="w-4 h-4 text-[#56a8f5] shrink-0" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="快速切换服务、编排组或执行操作..."
            className="flex-1 bg-transparent text-sm text-white placeholder-[#666c7a] outline-none"
          />
          <span className="kbd-cap">ESC</span>
        </div>

        <div className="max-h-[52vh] overflow-y-auto py-1.5">
          {items.length === 0 ? (
            <div className="py-10 text-center text-xs text-[#666c7a]">没有匹配的启动项或命令</div>
          ) : (
            items.map((item, idx) => {
              const active = idx === cursor;
              const prevGroup = idx > 0 ? items[idx - 1].group : null;
              return (
                <React.Fragment key={item.id}>
                  {item.group !== prevGroup && (
                    <div className="px-3.5 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-[#666c7a]">
                      {item.group}
                    </div>
                  )}
                  <div
                    onMouseEnter={() => setCursor(idx)}
                    onClick={item.action}
                    className={`mx-1.5 px-2.5 py-2 rounded-lg flex items-center gap-2.5 cursor-pointer transition-colors ${
                      active ? 'bg-[#3574f0]/22 text-white' : 'text-[#d5d8e0] hover:bg-white/[0.04]'
                    }`}
                  >
                    <div className="shrink-0">{item.icon}</div>
                    <div className="flex-1 min-w-0">
                      <div className="text-[13px] font-medium truncate">{item.label}</div>
                      {item.sublabel && (
                        <div className="text-[11px] text-[#7c8393] font-mono truncate">
                          {item.sublabel}
                        </div>
                      )}
                    </div>
                    {item.badge && (
                      <span className="px-1.5 py-0.5 rounded bg-white/[0.06] border border-white/[0.08] text-[10px] text-[#9aa0ae]">
                        {item.badge}
                      </span>
                    )}
                    {item.secondaryAction && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          item.secondaryAction!.onClick();
                        }}
                        className="px-2 py-1 rounded-md bg-white/[0.08] hover:bg-[#3574f0] text-[11px] text-white flex items-center gap-1 cursor-pointer transition-colors"
                      >
                        {item.secondaryAction.icon}
                        <span>{item.secondaryAction.label}</span>
                      </button>
                    )}
                  </div>
                </React.Fragment>
              );
            })
          )}
        </div>

        <div className="px-3.5 py-2 border-t border-white/[0.06] bg-[#1c1e24] flex items-center justify-between text-[11px] text-[#7c8393]">
          <div className="flex items-center gap-3">
            <span>
              <span className="kbd-cap">↑↓</span> 选择
            </span>
            <span>
              <span className="kbd-cap">Enter</span> 跳转查看日志
            </span>
          </div>
          <span>ServiceDeck 命令面板</span>
        </div>
      </div>
    </div>
  );
};
