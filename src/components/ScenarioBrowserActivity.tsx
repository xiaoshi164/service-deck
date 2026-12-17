import { actionNames } from '../../shared/scenarioActions';
import type { BrowserScreenshotArtifact, GroupScenarioRunRecord } from '../../shared/types';

export function ScenarioBrowserActivity({ run, onPreview }: {
  run: GroupScenarioRunRecord;
  onPreview: (shot: BrowserScreenshotArtifact) => void;
}) {
  const shot = run.screenshots.at(-1);
  const checkpoint = run.checkpoints.at(-1);
  const running = run.status === 'running';
  const actions = run.recordedActions;
  const network = run.browserNetworkErrors.find((line) => /^HTTP 5\d\d\b/.test(line)) ?? run.browserNetworkErrors.at(-1);
  const backend = run.correlatedBackendErrors.at(-1);
  const consoleError = run.browserConsoleErrors.at(-1);

  return (
    <section className="rounded-xl bg-[#1b1e26] border border-white/10 p-3 flex flex-wrap gap-4 text-xs">
      <div className="flex-[2_1_360px] min-w-0 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <strong className="text-white whitespace-nowrap">{running ? '浏览器最新画面' : '最后一次截图'}</strong>
          <span className="truncate text-[#9aa0ae]">{shot?.pageUrl}</span>
        </div>
        {shot ? (
          <button type="button" onClick={() => onPreview(shot)}
            className="block w-full cursor-zoom-in rounded-lg overflow-hidden bg-[#101217]">
            <img src={shot.url} alt={shot.label} className="w-full max-h-[42vh] object-contain" />
            <span className="block px-2 py-1.5 truncate text-[#b4bfd6]">
              {new Date(shot.ts).toLocaleTimeString()} · {shot.label}
            </span>
          </button>
        ) : (
          <div className="rounded-lg bg-[#101217] text-center py-8 text-[#9aa0ae]">
            {running ? '等待浏览器打开入口页面…' : '未采集到浏览器截图'}
          </div>
        )}
      </div>
      <div className="flex-[1_1_240px] min-w-0 space-y-2 break-words">
        <div className="text-[#93c5fd] font-medium">
          {run.mode === 'ai' ? 'AI 直接操作' : '动作回放'} · 已完成 {actions.length} 个动作
        </div>
        {checkpoint && (
          <div className="space-y-1 text-white">
            <div>{checkpoint.serviceName && checkpoint.serviceName + ' · '}{checkpoint.title}</div>
            {checkpoint.detail && <p className={checkpoint.status === 'failed' ? 'text-[#ff9aa4]' : 'text-[#b4bfd6]'}>{checkpoint.detail}</p>}
          </div>
        )}
        <ol className="space-y-1.5 text-[#b4bfd6]">
          {actions.slice(-5).reverse().map((action, index) => (
            <li key={action.id} className="flex gap-2">
              <span className="text-[#86efac]">✓</span>
              <span className="shrink-0">{actions.length - index}. {actionNames[action.kind]}</span>
              <span className="font-mono truncate">{action.selector || run.activeServices.find(s => s.serviceId === action.serviceId)?.serviceName}</span>
            </li>
          ))}
        </ol>
        {(network || backend || consoleError) && (
          <div className="border-t border-white/10 pt-2 space-y-1.5 text-[#ffb4bc] break-all">
            <div className="text-[#f0c674]">本次运行的异常记录</div>
            {network && <p>网络 · {network}</p>}
            {consoleError && <p>控制台 · {consoleError}</p>}
            {backend && <p>{backend.serviceName} · {backend.line}</p>}
          </div>
        )}
      </div>
    </section>
  );
}
