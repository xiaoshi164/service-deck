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
    <section className="rounded-xl bg-[var(--surface-2)] border border-[var(--border-strong)] p-3 flex flex-wrap gap-4 text-xs">
      <div className="flex-[2_1_360px] min-w-0 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <strong className="text-[var(--text-primary)] whitespace-nowrap">{running ? '浏览器最新画面' : '最后一次截图'}</strong>
          <span className="truncate text-[var(--text-secondary)]">{shot?.pageUrl}</span>
        </div>
        {shot ? (
          <button type="button" onClick={() => onPreview(shot)}
            className="block w-full cursor-zoom-in rounded-lg overflow-hidden bg-[var(--surface-0)]">
            <img src={shot.url} alt={shot.label} className="w-full max-h-[42vh] object-contain" />
            <span className="block px-2 py-1.5 truncate text-[var(--text-secondary)]">
              {new Date(shot.ts).toLocaleTimeString()} · {shot.label}
            </span>
          </button>
        ) : (
          <div className="rounded-lg bg-[var(--surface-0)] text-center py-8 text-[var(--text-secondary)]">
            {running ? '等待浏览器打开入口页面…' : '未采集到浏览器截图'}
          </div>
        )}
      </div>
      <div className="flex-[1_1_240px] min-w-0 space-y-2 break-words">
        <div className="text-[var(--accent-text)] font-medium">
          {run.mode === 'ai' ? 'AI 直接操作' : '动作回放'} · 已完成 {actions.length} 个动作
        </div>
        {checkpoint && (
          <div className="space-y-1 text-[var(--text-primary)]">
            <div>{checkpoint.serviceName && checkpoint.serviceName + ' · '}{checkpoint.title}</div>
            {checkpoint.detail && <p className={checkpoint.status === 'failed' ? 'text-[var(--err-text)]' : 'text-[var(--text-secondary)]'}>{checkpoint.detail}</p>}
          </div>
        )}
        <ol className="space-y-1.5 text-[var(--text-secondary)]">
          {actions.slice(-5).reverse().map((action, index) => (
            <li key={action.id} className="flex gap-2">
              <span className="text-[var(--ok-text)]">✓</span>
              <span className="shrink-0">{actions.length - index}. {actionNames[action.kind]}</span>
              <span className="font-mono truncate">{action.selector || run.activeServices.find(s => s.serviceId === action.serviceId)?.serviceName}</span>
            </li>
          ))}
        </ol>
        {(network || backend || consoleError) && (
          <div className="border-t border-[var(--border-strong)] pt-2 space-y-1.5 text-[var(--err-text)] break-all">
            <div className="text-[var(--warn-text)]">本次运行的异常记录</div>
            {network && <p>网络 · {network}</p>}
            {consoleError && <p>控制台 · {consoleError}</p>}
            {backend && <p>{backend.serviceName} · {backend.line}</p>}
          </div>
        )}
      </div>
    </section>
  );
}
