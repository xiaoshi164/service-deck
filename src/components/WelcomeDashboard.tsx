import React from 'react';
import { Plus, Sparkles } from 'lucide-react';

interface WelcomeDashboardProps {
  onInstallDemo: () => void;
  onAddService: () => void;
}

export function WelcomeDashboard({ onInstallDemo, onAddService }: WelcomeDashboardProps) {
  return (
    <div className="flex-1 flex flex-col items-center justify-center p-8 text-center bg-radial from-[#1e2436]/40 via-[#141518] to-[#141518]">
      <div className="w-20 h-20 rounded-2xl overflow-hidden mb-5 shadow-2xl shadow-[#3574f0]/25 ring-1 ring-white/15">
        <img src="/logo.png" alt="ServiceDeck" className="w-full h-full object-cover" />
      </div>
      <h2 className="text-xl font-semibold text-white mb-2 tracking-tight">
        欢迎使用 ServiceDeck
      </h2>
      <p className="text-xs text-[#9aa0ae] max-w-lg mb-7 leading-relaxed">
        本地服务统一启动与实时日志管理：选好启动项和环境（dev / test / prod / .env / Spring Profile）即可一键运行，实时查看彩色、可搜索、可按级别过滤、可聚合的多服务日志。
      </p>
      <div className="flex flex-wrap justify-center gap-3 mb-8">
        <button
          type="button"
          onClick={onInstallDemo}
          className="px-4 h-9 rounded-lg bg-gradient-to-b from-[#3c7df5] to-[#2e68d8] hover:from-[#4b89fa] hover:to-[#3574f0] text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer shadow-lg shadow-[#3574f0]/25"
        >
          <Sparkles className="w-4 h-4" />
          一键加载演示服务体验日志
        </button>
        <button
          type="button"
          onClick={onAddService}
          className="px-4 h-9 rounded-lg bg-[#23262f] hover:bg-[#2c303b] border border-white/[0.1] text-[#e6e8ee] text-xs font-medium flex items-center gap-1.5 cursor-pointer"
        >
          <Plus className="w-4 h-4 text-[#4ade80]" />
          添加新服务
        </button>
      </div>
      <div className="flex items-center gap-5 text-[11px] text-[#666c7a]">
        <span>
          <span className="kbd-cap">Ctrl+K</span> 快捷命令面板
        </span>
        <span>
          <span className="kbd-cap">Ctrl+F</span> 日志实时搜索
        </span>
      </div>
    </div>
  );
}
