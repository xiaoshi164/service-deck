import React from 'react';
import { Plus, Sparkles } from 'lucide-react';

interface WelcomeDashboardProps {
  onInstallDemo: () => void;
  onAddService: () => void;
}

export function WelcomeDashboard({ onInstallDemo, onAddService }: WelcomeDashboardProps) {
  return (
    <div className="sd-panel-enter flex-1 flex flex-col items-center justify-center p-8 text-center">
      <div className="max-w-xl w-full rounded-[24px] bg-[var(--surface-2)] border border-[var(--border-subtle)] shadow-[var(--shadow-card)] px-8 py-10 flex flex-col items-center">
        <div className="w-20 h-20 rounded-[22px] overflow-hidden mb-5 bg-[var(--surface-3)] p-2 shadow-[var(--shadow-card)]">
          <img src="/logo.png" alt="ServiceDeck" className="w-full h-full object-contain" />
        </div>
        <h2 className="text-xl font-semibold text-[var(--text-primary)] mb-2 tracking-tight">
          欢迎使用 ServiceDeck
        </h2>
        <p className="text-xs text-[var(--text-secondary)] max-w-md mb-7 leading-relaxed">
          本地服务统一启动与实时日志管理：选好启动项和环境（dev / test / prod / .env / Spring Profile）即可一键运行，实时查看彩色、可搜索、可按级别过滤、可聚合的多服务日志。
        </p>
        <div className="flex flex-wrap justify-center gap-3 mb-7">
          <button
            type="button"
            onClick={onInstallDemo}
            className="sd-press sd-solid-cta px-5 h-9 rounded-full bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer shadow-sm"
          >
            <Sparkles className="w-4 h-4" />
            一键加载演示服务体验日志
          </button>
          <button
            type="button"
            onClick={onAddService}
            className="sd-press px-5 h-9 rounded-full bg-[var(--surface-3)] hover:bg-[var(--surface-hover)] text-[var(--text-primary)] text-xs font-medium flex items-center gap-1.5 cursor-pointer"
          >
            <Plus className="w-4 h-4 text-[var(--ok-text)]" />
            添加新服务
          </button>
        </div>
        <div className="flex items-center gap-5 text-[11px] text-[var(--text-muted)]">
          <span>
            <span className="kbd-cap">Ctrl+K</span> 快捷命令面板
          </span>
          <span>
            <span className="kbd-cap">Ctrl+F</span> 日志实时搜索
          </span>
        </div>
      </div>
    </div>
  );
}
