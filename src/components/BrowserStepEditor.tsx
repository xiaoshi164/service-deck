import React from 'react';
import {
  ArrowDown,
  ArrowUp,
  Camera,
  Compass,
  Eye,
  Plus,
  Trash2,
} from 'lucide-react';
import type {
  BrowserAction,
  BrowserActionKind,
  ScenarioStep,
} from '../../shared/types';

interface BrowserStepEditorProps {
  step: ScenarioStep;
  onPatchStep: (patch: Partial<ScenarioStep>) => void;
  onOpenAiExplore?: () => void;
}

const ACTION_OPTIONS: Array<{ kind: BrowserActionKind; label: string }> = [
  { kind: 'goto', label: '打开页面 (goto)' },
  { kind: 'wait_selector', label: '等待元素 (wait)' },
  { kind: 'fill', label: '输入文本 (fill)' },
  { kind: 'click', label: '点击元素 (click)' },
  { kind: 'press', label: '按键 (press)' },
  { kind: 'wait', label: '等待延时 (ms)' },
  { kind: 'assert_text', label: '断言文本 (assert)' },
  { kind: 'assert_url', label: '断言 URL' },
  { kind: 'screenshot', label: '页面截图' },
];

function makeAction(kind: BrowserActionKind): BrowserAction {
  const id = `act-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  if (kind === 'goto') return { id, kind, url: '/' };
  if (kind === 'wait_selector') return { id, kind, selector: '#app', timeoutMs: 10_000 };
  if (kind === 'fill') return { id, kind, selector: 'placeholder=请输入', value: '' };
  if (kind === 'click') return { id, kind, selector: 'text=提交' };
  if (kind === 'press') return { id, kind, value: 'Enter' };
  if (kind === 'wait') return { id, kind, delayMs: 800 };
  if (kind === 'assert_text') return { id, kind, value: '' };
  if (kind === 'assert_url') return { id, kind, url: '/' };
  return { id, kind: 'screenshot', label: '页面截图' };
}

export const BrowserStepEditor: React.FC<BrowserStepEditorProps> = ({
  step,
  onPatchStep,
  onOpenAiExplore,
}) => {
  const actions = step.browserActions || [];

  const setActions = (next: BrowserAction[]) => {
    onPatchStep({ browserActions: next });
  };

  const patchAction = (id: string, patch: Partial<BrowserAction>) => {
    setActions(actions.map((a) => (a.id === id ? { ...a, ...patch } : a)));
  };

  const moveAction = (idx: number, delta: -1 | 1) => {
    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= actions.length) return;
    const copy = [...actions];
    const [moved] = copy.splice(idx, 1);
    copy.splice(nextIdx, 0, moved);
    setActions(copy);
  };

  const deleteAction = (id: string) => {
    setActions(actions.filter((a) => a.id !== id));
  };

  const applyTemplate = (preset: 'smoke' | 'login') => {
    const now = Date.now();
    if (preset === 'smoke') {
      setActions([
        { id: `act-${now}-1`, kind: 'goto', url: '/' },
        { id: `act-${now}-2`, kind: 'wait', delayMs: 600 },
        { id: `act-${now}-3`, kind: 'screenshot', label: '首页加载截图' },
      ]);
    } else {
      setActions([
        { id: `act-${now}-1`, kind: 'goto', url: '/login' },
        { id: `act-${now}-2`, kind: 'fill', selector: 'placeholder=用户名', value: 'admin' },
        { id: `act-${now}-3`, kind: 'fill', selector: 'placeholder=密码', value: '123456' },
        { id: `act-${now}-4`, kind: 'click', selector: 'text=登录' },
        { id: `act-${now}-5`, kind: 'wait', delayMs: 1000 },
        { id: `act-${now}-6`, kind: 'screenshot', label: '登录后页面截图' },
      ]);
    }
  };

  return (
    <div className="space-y-2.5 pl-7">
      {/* Options & Quick Templates */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#c8cdd8]">
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-1 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={step.browserHeaded === true}
              onChange={(e) => onPatchStep({ browserHeaded: e.target.checked })}
              className="accent-[#38bdf8] cursor-pointer"
            />
            <Eye className="w-3 h-3 text-[#38bdf8]" />
            <span>显示浏览器窗口（调试）</span>
          </label>
          <label className="flex items-center gap-1 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={step.browserFailOnConsoleError === true}
              onChange={(e) => onPatchStep({ browserFailOnConsoleError: e.target.checked })}
              className="accent-[#38bdf8] cursor-pointer"
            />
            <span>Console 报错判失败</span>
          </label>
          <label className="flex items-center gap-1 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={step.browserFailOnNetworkError === true}
              onChange={(e) => onPatchStep({ browserFailOnNetworkError: e.target.checked })}
              className="accent-[#38bdf8] cursor-pointer"
            />
            <span>HTTP 4xx/5xx 判失败</span>
          </label>
        </div>

        <div className="flex items-center gap-1 flex-wrap">
          {onOpenAiExplore && (
            <button
              type="button"
              onClick={onOpenAiExplore}
              className="px-2 py-0.5 rounded bg-gradient-to-r from-[#0ea5e9]/30 to-[#6d4aff]/30 hover:from-[#0ea5e9]/45 hover:to-[#6d4aff]/45 border border-[#38bdf8]/40 text-[10.5px] text-white font-medium flex items-center gap-1 cursor-pointer"
            >
              <Compass className="w-3 h-3 text-[#7dd3fc]" />
              AI 探索生成动作
            </button>
          )}
          <span className="text-[10.5px] text-[#7c8393]">模板:</span>
          <button
            type="button"
            onClick={() => applyTemplate('smoke')}
            className="px-1.5 py-0.5 rounded bg-white/[0.05] hover:bg-[#38bdf8]/20 border border-white/[0.08] text-[10.5px] text-[#bae6fd] cursor-pointer"
          >
            首页冒烟+截图
          </button>
          <button
            type="button"
            onClick={() => applyTemplate('login')}
            className="px-1.5 py-0.5 rounded bg-white/[0.05] hover:bg-[#38bdf8]/20 border border-white/[0.08] text-[10.5px] text-[#bae6fd] cursor-pointer"
          >
            登录表单流程
          </button>
        </div>
      </div>

      {/* Action Rows */}
      <div className="space-y-1.5">
        {actions.map((act, idx) => (
          <div
            key={act.id}
            className="p-2 rounded-md bg-[#111317] border border-white/[0.07] flex flex-wrap items-center gap-1.5"
          >
            <span className="text-[10.5px] font-mono text-[#666c7a] w-5 shrink-0">
              {idx + 1}.
            </span>
            <select
              value={act.kind}
              onChange={(e) => {
                const nextKind = e.target.value as BrowserActionKind;
                patchAction(act.id, { kind: nextKind });
              }}
              className="h-7 px-1.5 rounded bg-[#1b1e25] border border-white/[0.09] text-[11px] text-[#7dd3fc] outline-none shrink-0"
            >
              {ACTION_OPTIONS.map((opt) => (
                <option key={opt.kind} value={opt.kind}>
                  {opt.label}
                </option>
              ))}
            </select>

            {act.kind === 'goto' && (
              <input
                value={act.url ?? ''}
                onChange={(e) => patchAction(act.id, { url: e.target.value })}
                placeholder="相对路径如 / 或 /login（自动拼接服务地址），或完整 http://..."
                className="flex-1 min-w-[200px] h-7 px-2 rounded bg-[#181a1f] border border-white/[0.08] text-xs font-mono text-white outline-none"
              />
            )}

            {(act.kind === 'wait_selector' || act.kind === 'click') && (
              <input
                value={act.selector ?? ''}
                onChange={(e) => patchAction(act.id, { selector: e.target.value })}
                placeholder="CSS 选择器如 #submit-btn 或 text=登录 或 placeholder=搜索"
                className="flex-1 min-w-[200px] h-7 px-2 rounded bg-[#181a1f] border border-white/[0.08] text-xs font-mono text-white outline-none"
              />
            )}

            {act.kind === 'fill' && (
              <>
                <input
                  value={act.selector ?? ''}
                  onChange={(e) => patchAction(act.id, { selector: e.target.value })}
                  placeholder="选择器如 #username 或 placeholder=用户名"
                  className="flex-1 min-w-[140px] h-7 px-2 rounded bg-[#181a1f] border border-white/[0.08] text-xs font-mono text-white outline-none"
                />
                <input
                  value={act.value ?? ''}
                  onChange={(e) => patchAction(act.id, { value: e.target.value })}
                  placeholder="要填入的文本"
                  className="flex-1 min-w-[120px] h-7 px-2 rounded bg-[#181a1f] border border-white/[0.08] text-xs text-white outline-none"
                />
              </>
            )}

            {act.kind === 'press' && (
              <input
                value={act.value ?? 'Enter'}
                onChange={(e) => patchAction(act.id, { value: e.target.value })}
                placeholder="按键名如 Enter / Tab / Escape"
                className="flex-1 min-w-[140px] h-7 px-2 rounded bg-[#181a1f] border border-white/[0.08] text-xs font-mono text-white outline-none"
              />
            )}

            {act.kind === 'wait' && (
              <div className="flex items-center gap-1.5 flex-1">
                <input
                  type="number"
                  min={0}
                  step={200}
                  value={act.delayMs ?? 1000}
                  onChange={(e) =>
                    patchAction(act.id, { delayMs: Math.max(0, Number(e.target.value) || 0) })
                  }
                  className="w-24 h-7 px-2 rounded bg-[#181a1f] border border-white/[0.08] text-xs text-white outline-none"
                />
                <span className="text-[11px] text-[#8d94a3]">毫秒</span>
              </div>
            )}

            {act.kind === 'assert_text' && (
              <>
                <input
                  value={act.value ?? ''}
                  onChange={(e) => patchAction(act.id, { value: e.target.value })}
                  placeholder="期望页面包含的文本（必填）"
                  className="flex-1 min-w-[150px] h-7 px-2 rounded bg-[#181a1f] border border-white/[0.08] text-xs text-[#4ade80] outline-none"
                />
                <input
                  value={act.selector ?? ''}
                  onChange={(e) => patchAction(act.id, { selector: e.target.value || undefined })}
                  placeholder="限定区域选择器（留空检查整页）"
                  className="w-44 h-7 px-2 rounded bg-[#181a1f] border border-white/[0.08] text-xs font-mono text-white outline-none"
                />
              </>
            )}

            {act.kind === 'assert_url' && (
              <input
                value={act.url ?? act.value ?? ''}
                onChange={(e) => patchAction(act.id, { url: e.target.value })}
                placeholder="期望当前 URL 包含的片段，如 /dashboard"
                className="flex-1 min-w-[200px] h-7 px-2 rounded bg-[#181a1f] border border-white/[0.08] text-xs font-mono text-[#4ade80] outline-none"
              />
            )}

            {act.kind === 'screenshot' && (
              <div className="flex items-center gap-1.5 flex-1 min-w-[160px]">
                <Camera className="w-3.5 h-3.5 text-[#38bdf8] shrink-0" />
                <input
                  value={act.label ?? ''}
                  onChange={(e) => patchAction(act.id, { label: e.target.value })}
                  placeholder="截图说明，如：提交订单成功页"
                  className="flex-1 h-7 px-2 rounded bg-[#181a1f] border border-white/[0.08] text-xs text-white outline-none"
                />
              </div>
            )}

            <div className="flex items-center gap-0.5 shrink-0 ml-auto">
              <button
                type="button"
                disabled={idx === 0}
                onClick={() => moveAction(idx, -1)}
                className="p-1 rounded hover:bg-white/[0.08] disabled:opacity-25 text-[#9aa0ae] hover:text-white cursor-pointer"
              >
                <ArrowUp className="w-3 h-3" />
              </button>
              <button
                type="button"
                disabled={idx === actions.length - 1}
                onClick={() => moveAction(idx, 1)}
                className="p-1 rounded hover:bg-white/[0.08] disabled:opacity-25 text-[#9aa0ae] hover:text-white cursor-pointer"
              >
                <ArrowDown className="w-3 h-3" />
              </button>
              <button
                type="button"
                onClick={() => deleteAction(act.id)}
                className="p-1 rounded hover:bg-[#5e2a34] text-[#9aa0ae] hover:text-[#ff8b96] cursor-pointer"
              >
                <Trash2 className="w-3 h-3" />
              </button>
            </div>
          </div>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
        {(
          [
            { kind: 'goto', label: '+ 打开页面' },
            { kind: 'fill', label: '+ 输入' },
            { kind: 'click', label: '+ 点击' },
            { kind: 'assert_text', label: '+ 断言文本' },
            { kind: 'assert_url', label: '+ 断言 URL' },
            { kind: 'screenshot', label: '+ 截图' },
            { kind: 'wait', label: '+ 等待' },
          ] as Array<{ kind: BrowserActionKind; label: string }>
        ).map((btn) => (
          <button
            key={btn.kind}
            type="button"
            onClick={() => setActions([...actions, makeAction(btn.kind)])}
            className="px-2 h-6 rounded bg-[#1c2028] hover:bg-[#38bdf8]/20 border border-white/[0.08] text-[11px] text-[#bae6fd] hover:text-white flex items-center gap-0.5 cursor-pointer"
          >
            <Plus className="w-3 h-3" />
            {btn.label.replace(/^\+\s*/, '')}
          </button>
        ))}
      </div>

      <div className="text-[10.5px] text-[#7c8393]">
        直连本机 Edge / Chrome（免装 Playwright），支持 CSS 选择器、<span className="font-mono text-[#7dd3fc]">text=按钮文案</span>、<span className="font-mono text-[#7dd3fc]">placeholder=占位符</span>，失败时自动截屏并采集 Console/网络报错。
      </div>
    </div>
  );
};
