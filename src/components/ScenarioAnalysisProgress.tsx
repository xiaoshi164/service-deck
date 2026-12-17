import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';

interface Progress {
  status: 'running' | 'completed' | 'cancelled' | 'failed';
  started: number;
  updated: number;
  messages: { at: number; text: string }[];
  bytes: number;
  lastOutput?: number;
  timeoutSec?: number;
}

export function useScenarioAnalysis() {
  const active = useRef<AbortController | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  useEffect(() => () => active.current?.abort(), []);

  const clear = () => {
    active.current?.abort();
    active.current = null;
    setProgress(null);
  };

  const finish = (status: Progress['status'], text: string) => {
    const at = Date.now();
    active.current = null;
    setProgress(p => p && { ...p, status, updated: at, messages: [...p.messages, { at, text }] });
  };

  const cancel = () => {
    active.current?.abort();
    finish('cancelled', '已取消分析，保留原有数据和配置');
  };

  const start = async (groupId: string, data: Parameters<typeof api.preflightGroupScenario>[1]) => {
    active.current?.abort();
    const request = new AbortController();
    active.current = request;
    const started = Date.now();
    setProgress({ status: 'running', started, updated: started, messages: [{ at: started, text: '正在发送测试需求与数据' }], bytes: 0 });
    try {
      const result = await api.preflightGroupScenario(groupId, data, request.signal, event => {
        if (request.signal.aborted) return;
        const at = Date.now();
        setProgress(p => {
          if (!p) return null;
          if (event.type === 'stage') return { ...p, updated: at, messages: [...p.messages, { at, text: event.message }] };
          if (event.type !== 'activity') return p;
          return {
            ...p, updated: at, bytes: event.bytes, timeoutSec: event.timeoutSec,
            lastOutput: p.bytes !== event.bytes || !p.lastOutput ? at : p.lastOutput,
          };
        });
      });
      if (request.signal.aborted) return;
      const { services, inputs } = result.preflight;
      finish('completed', '分析完成 · 建议使用 ' + services.filter(s => s.needed).length + ' 个服务，列出 ' + inputs.length + ' 项参数');
      return result;
    } catch (err) {
      if (request.signal.aborted) return;
      finish('failed', err instanceof Error ? err.message : String(err));
      throw err;
    }
  };
  return { progress, clear, start, cancel };
}

export function ScenarioAnalysisProgress({ progress: p, onCancel }: { progress: Progress; onCancel: () => void }) {
  const running = p.status === 'running';
  const [now, setNow] = useState(Date.now);
  const log = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [p.messages]);
  const seconds = (from: number) => Math.max(0, Math.floor(((running ? now : p.updated) - from) / 1000));
  const disconnected = running && seconds(p.updated) >= 8;
  const quiet = p.lastOutput ? seconds(p.lastOutput) : 0;
  return (
    <div className="rounded-lg border border-[var(--accent-ring)] p-3 bg-[var(--surface-1)] text-xs space-y-2">
      <div className="flex flex-wrap items-center gap-2 text-[var(--accent-text)]">
        <strong>分析过程</strong>
        <span className="tabular-nums">已用 {seconds(p.started)} 秒</span>
        {p.timeoutSec && <span>· CLI 输出 {p.bytes} 字节</span>}
        {running && p.timeoutSec && <span>· CLI 超时上限 {p.timeoutSec} 秒</span>}
        {running && <button type="button" onClick={onCancel} className="ml-auto text-[var(--err-text)] cursor-pointer">停止分析</button>}
      </div>
      <div ref={log} role="log" aria-label="分析进度" className="max-h-32 overflow-y-auto space-y-1 text-[var(--text-secondary)]">
        {p.messages.map(({ at, text }, index) => (
          <div key={index} className={index === p.messages.length - 1 ? (p.status === 'failed' ? 'text-[var(--err-text)]' : 'text-[var(--text-primary)]') : ''}>
            <span className="inline-block w-12 text-[var(--text-secondary)] tabular-nums">+{((at - p.started) / 1000).toFixed(1)}s</span>
            {text}
          </div>
        ))}
      </div>
      {disconnected ? (
        <p className="text-[var(--warn-text)]">已 {seconds(p.updated)} 秒未收到后端进度，暂时无法确认进程状态。可以停止后重试。</p>
      ) : running && p.lastOutput && (
        <p className={quiet >= 20 ? 'text-[var(--warn-text)]' : 'text-[var(--text-secondary)]'}>
          后端仍在响应 · {p.bytes ? '距上次 CLI 输出 ' + quiet + ' 秒' : '已等待首次 CLI 输出 ' + quiet + ' 秒'}
          {quiet >= 20 && '。部分 CLI 只在结束时输出，如等待过久可停止分析并检查 CLI 配置。'}
        </p>
      )}
    </div>
  );
}
