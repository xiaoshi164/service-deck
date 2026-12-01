import React, { useState } from 'react';
import { Coffee, Cpu, FolderOpen, Hexagon, X } from 'lucide-react';
import type { ServiceConfig, ServiceType } from '../../shared/types';
import { api } from '../lib/api';

interface ServiceEditorModalProps {
  initial?: ServiceConfig | null;
  onClose: () => void;
  onSave: (payload: Partial<ServiceConfig>, existingId?: string) => Promise<void>;
}

export const ServiceEditorModal: React.FC<ServiceEditorModalProps> = ({
  initial,
  onClose,
  onSave,
}) => {
  const [name, setName] = useState(initial?.name || '');
  const [type, setType] = useState<ServiceType>(initial?.type || 'spring');
  const [cwd, setCwd] = useState(initial?.cwd || '');
  const [command, setCommand] = useState(initial?.command || 'mvn spring-boot:run');
  const [args, setArgs] = useState(initial?.args || '');
  const [port, setPort] = useState(initial?.port ? String(initial.port) : '');
  const [springBuildTool, setSpringBuildTool] = useState<
    'maven' | 'gradle' | 'jar' | 'custom'
  >(initial?.springBuildTool || 'maven');
  const [jvmArgs, setJvmArgs] = useState(initial?.jvmArgs || '');
  const [readyPattern, setReadyPattern] = useState(initial?.readyPattern || '');
  const [autoCreatePresets, setAutoCreatePresets] = useState(!initial);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  const handleTypeChange = (next: ServiceType) => {
    setType(next);
    if (!initial) {
      if (next === 'spring') {
        setCommand('mvn spring-boot:run');
        setPort('8080');
      } else if (next === 'node') {
        setCommand('npm run dev');
        setPort('5173');
      } else {
        setCommand('');
        setPort('');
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
        args: args.trim() || undefined,
        port: port ? Number(port) : undefined,
        springBuildTool: type === 'spring' ? springBuildTool : undefined,
        jvmArgs: type === 'spring' ? jvmArgs.trim() || undefined : undefined,
        readyPattern: readyPattern.trim() || undefined,
      };

      if (!initial && autoCreatePresets) {
        const basePort = port ? Number(port) : undefined;
        payload.presets = [
          {
            id: `preset-${Date.now()}-dev`,
            name: 'dev',
            color: '#57965C',
            springProfile: type === 'spring' ? 'dev' : undefined,
            envFiles: type === 'node' ? ['.env.development'] : [],
            port: basePort,
          },
          {
            id: `preset-${Date.now()}-test`,
            name: 'test',
            color: '#E5C07B',
            springProfile: type === 'spring' ? 'test' : undefined,
            envFiles: type === 'node' ? ['.env.test'] : [],
            port: basePort,
          },
          {
            id: `preset-${Date.now()}-prod`,
            name: 'prod',
            color: '#F75464',
            springProfile: type === 'spring' ? 'prod' : undefined,
            envFiles: type === 'node' ? ['.env.production'] : [],
            port: basePort,
          },
        ];
        payload.activePresetId = payload.presets[0].id;
      }

      await onSave(payload, initial?.id);
      onClose();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
      <div className="w-full max-w-xl bg-[#2b2d30] border border-[#43454a] rounded-lg shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between px-4 py-3 border-b border-[#393b40]">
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

        <form onSubmit={handleSubmit} className="p-4 space-y-3.5">
          {/* Service Type Selector */}
          <div className="grid grid-cols-3 gap-2">
            {(
              [
                { id: 'spring', label: 'Java / Spring Boot', icon: Coffee, color: 'text-[#6aab73]' },
                { id: 'node', label: 'Node.js / 前端', icon: Hexagon, color: 'text-[#e5c07b]' },
                { id: 'custom', label: '自定义命令', icon: Cpu, color: 'text-[#56a8f5]' },
              ] as const
            ).map((opt) => {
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

            <div className="col-span-2">
              <label className="block text-xs text-[#9da0a8] mb-1">启动命令 *</label>
              <input
                value={command}
                onChange={(e) => setCommand(e.target.value)}
                placeholder={
                  type === 'spring'
                    ? 'mvn spring-boot:run 或 java -jar target/app.jar'
                    : type === 'node'
                      ? 'pnpm dev 或 npm run dev'
                      : 'python app.py'
                }
                className="w-full h-8 px-2.5 rounded bg-[#1e1f22] border border-[#393b40] focus:border-[#3574f0] text-xs font-mono text-[#7ec787] outline-none"
              />
            </div>

            {type === 'spring' && (
              <>
                <div>
                  <label className="block text-xs text-[#9da0a8] mb-1">构建 / 运行方式</label>
                  <select
                    value={springBuildTool}
                    onChange={(e) =>
                      setSpringBuildTool(
                        e.target.value as 'maven' | 'gradle' | 'jar' | 'custom'
                      )
                    }
                    className="w-full h-8 px-2 rounded bg-[#1e1f22] border border-[#393b40] text-xs text-white outline-none"
                  >
                    <option value="maven">Maven (spring-boot:run)</option>
                    <option value="gradle">Gradle (bootRun)</option>
                    <option value="jar">可执行 JAR (java -jar)</option>
                    <option value="custom">自定义命令</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs text-[#9da0a8] mb-1">基础 JVM 参数 (VM Options)</label>
                  <input
                    value={jvmArgs}
                    onChange={(e) => setJvmArgs(e.target.value)}
                    placeholder="-Xms256m -Xmx1024m"
                    className="w-full h-8 px-2.5 rounded bg-[#1e1f22] border border-[#393b40] text-xs font-mono text-white outline-none"
                  />
                </div>
              </>
            )}

            <div className="col-span-2 sm:col-span-1">
              <label className="block text-xs text-[#9da0a8] mb-1">附加参数 (可选)</label>
              <input
                value={args}
                onChange={(e) => setArgs(e.target.value)}
                placeholder="附加启动参数"
                className="w-full h-8 px-2.5 rounded bg-[#1e1f22] border border-[#393b40] text-xs font-mono text-white outline-none"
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
                className="w-full h-8 px-2.5 rounded bg-[#1e1f22] border border-[#393b40] text-xs font-mono text-white outline-none"
              />
            </div>
          </div>

          {!initial && (
            <label className="flex items-center gap-2 text-xs text-[#c8cbd2] cursor-pointer pt-1">
              <input
                type="checkbox"
                checked={autoCreatePresets}
                onChange={(e) => setAutoCreatePresets(e.target.checked)}
                className="accent-[#3574f0]"
              />
              自动生成 dev / test / prod 三套预设环境（后续可在「环境与配置」标签页自由调整）
            </label>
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
