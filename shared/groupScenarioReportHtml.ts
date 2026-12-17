import type { GroupScenarioRunRecord } from './types.js';

export function escapeHtml(input: string): string {
  return String(input ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatDuration(ms?: number): string {
  if (ms === undefined || ms < 0) return '-';
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatDateTime(ts?: number): string {
  if (!ts) return '-';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function buildReportFileName(run: GroupScenarioRunRecord): string {
  const safeName = (run.scenarioName || 'scenario-report')
    .replace(/[^a-zA-Z0-9_\u4e00-\u9fa5-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  const d = new Date(run.finishedAt || run.startedAt || Date.now());
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `ServiceDeck-测试报告-${safeName || 'report'}-${stamp}.html`;
}

export function renderGroupScenarioReportHtml(
  run: GroupScenarioRunRecord,
  embeddedImagesByUrl: Record<string, string> = {}
): string {
  const isPassed = run.status === 'passed';
  const isCancelled = run.status === 'cancelled';
  const statusLabel = isPassed
    ? '验收通过'
    : isCancelled
      ? '已手动终止'
      : '验收未通过';
  const statusClass = isPassed ? 'status-pass' : isCancelled ? 'status-warn' : 'status-fail';

  const totalCp = run.checkpoints.length;
  const passedCp = run.checkpoints.filter((c) => c.status === 'passed').length;
  const failedCp = run.checkpoints.filter((c) => c.status === 'failed').length;
  const modeLabel =
    run.mode === 'playwright_replay'
      ? `Playwright 确定性脚本回归（0 Token${
          run.playwrightAssertionsCount ? ` · 实测 ${run.playwrightAssertionsCount} 条硬断言` : ''
        }）`
      : run.mode === 'playwright_ai'
        ? `Playwright 确定性测试（AI 生成${
            run.playwrightAssertionsCount ? ` · 实测 ${run.playwrightAssertionsCount} 条硬断言` : ''
          }${run.playwrightHealAttempts ? ` · 自愈 ${run.playwrightHealAttempts} 次` : ''}）`
        : run.mode === 'frozen_replay'
          ? '固化链路回放（0 Token）'
          : 'AI 跨端全链路验证';

  const activeServicesHtml =
    run.activeServices.length > 0
      ? run.activeServices
          .map(
            (s) =>
              `<span class="chip chip-svc"><span class="dot"></span>${escapeHtml(s.serviceName)}${
                s.baseUrl ? ` <code>${escapeHtml(s.baseUrl)}</code>` : s.port ? ` <code>:${s.port}</code>` : ''
              }</span>`
          )
          .join('')
      : '<span class="muted">无记录</span>';

  const verdictBodyHtml = isPassed
    ? `<p class="verdict-desc">${escapeHtml(
        run.summary || `场景「${run.scenarioName}」全部业务节点验证通过。`
      )}</p>`
    : `
      <p class="verdict-desc"><strong>失败原因：</strong>${escapeHtml(
        run.failureReason || run.error || '业务场景验收未通过'
      )}</p>
      <div class="compare-grid">
        <div class="compare-card compare-expected">
          <div class="compare-title">预期业务表现 (Expected)</div>
          <div class="compare-text">${escapeHtml(
            run.expectedBehavior || `满足需求：${run.goal}`
          )}</div>
        </div>
        <div class="compare-card compare-actual">
          <div class="compare-title">实际发生现象 (Actual)</div>
          <div class="compare-text">${escapeHtml(
            run.actualBehavior || run.failureReason || '页面或接口实际表现与预期不符'
          )}</div>
        </div>
      </div>
      ${
        run.rootCauseAnalysis
          ? `<div class="root-cause">
              <div class="root-cause-title">AI 跨端联动根因定位</div>
              <pre>${escapeHtml(run.rootCauseAnalysis)}</pre>
            </div>`
          : ''
      }
    `;

  const screenshotsHtml =
    run.screenshots.length === 0
      ? `<div class="empty-box">本次测试未生成浏览器界面截图。</div>`
      : `<div class="gallery">
          ${run.screenshots
            .map((shot, idx) => {
              const dataUri = embeddedImagesByUrl[shot.url];
              const isFailShot =
                shot.label.includes('失败') || shot.label.includes('异常');
              const imgHtml = dataUri
                ? `<img src="${escapeHtml(dataUri)}" alt="${escapeHtml(shot.label)}" loading="lazy" data-shot-idx="${idx}" />`
                : `<div class="img-missing">截图文件未能内嵌（原路径：${escapeHtml(shot.url)}）</div>`;
              return `
                <figure class="shot-card${isFailShot ? ' shot-fail' : ''}" id="shot-${idx + 1}">
                  <div class="chrome-bar">
                    <span class="chrome-dots"><i></i><i></i><i></i></span>
                    <span class="chrome-url" title="${escapeHtml(shot.pageUrl || '')}">${escapeHtml(
                      shot.pageUrl || 'about:blank'
                    )}</span>
                    <span class="chrome-idx">#${idx + 1}</span>
                  </div>
                  <div class="shot-viewport${dataUri ? ' clickable' : ''}"${
                    dataUri ? ` onclick="openLightbox(${idx})"` : ''
                  }>
                    ${imgHtml}
                  </div>
                  <figcaption class="shot-caption">
                    <span class="shot-label">${escapeHtml(shot.label)}</span>
                    <span class="shot-time">${escapeHtml(formatDateTime(shot.ts))}</span>
                  </figcaption>
                </figure>
              `;
            })
            .join('')}
        </div>`;

  const checkpointsHtml =
    run.checkpoints.length === 0
      ? '<div class="empty-box">暂无验收节点明细。</div>'
      : `<div class="cp-list">
          ${run.checkpoints
            .map((cp, i) => {
              const cpCls =
                cp.status === 'passed'
                  ? 'cp-pass'
                  : cp.status === 'failed'
                    ? 'cp-fail'
                    : 'cp-other';
              const badge =
                cp.status === 'passed'
                  ? '✓ 通过'
                  : cp.status === 'failed'
                    ? '✕ 失败'
                    : escapeHtml(cp.status);
              const shotIdx = cp.screenshotUrl
                ? run.screenshots.findIndex((s) => s.url === cp.screenshotUrl)
                : -1;
              return `
                <div class="cp-item ${cpCls}">
                  <div class="cp-head">
                    <div class="cp-title">
                      <span class="cp-badge">${badge}</span>
                      <span>${i + 1}. ${escapeHtml(cp.title)}</span>
                    </div>
                    <div class="cp-meta">
                      ${
                        cp.serviceName
                          ? `<span class="chip">${escapeHtml(cp.serviceName)}</span>`
                          : ''
                      }
                      ${
                        shotIdx >= 0
                          ? `<a class="shot-link" href="#shot-${shotIdx + 1}">📸 截图 #${shotIdx + 1}</a>`
                          : ''
                      }
                      <span class="mono muted">${escapeHtml(formatDuration(cp.durationMs))}</span>
                    </div>
                  </div>
                  ${cp.detail ? `<div class="cp-detail">${escapeHtml(cp.detail)}</div>` : ''}
                  ${
                    cp.expected || cp.actual
                      ? `<div class="cp-diff">
                          ${cp.expected ? `<div><strong>预期：</strong>${escapeHtml(cp.expected)}</div>` : ''}
                          ${cp.actual ? `<div><strong>实际：</strong>${escapeHtml(cp.actual)}</div>` : ''}
                        </div>`
                      : ''
                  }
                </div>
              `;
            })
            .join('')}
        </div>`;

  const hasAnyError =
    run.browserNetworkErrors.length > 0 ||
    run.browserConsoleErrors.length > 0 ||
    run.correlatedBackendErrors.length > 0;

  const errorsHtml = !hasAnyError
    ? `<div class="ok-box">✓ 测试期间浏览器无 Console / HTTP 4xx-5xx 报错，组内后端服务无 ERROR 异常日志。</div>`
    : `<div class="err-list">
        ${run.browserNetworkErrors
          .map(
            (e) =>
              `<div class="err-row err-net"><span class="err-tag">前端网络</span><code>${escapeHtml(e)}</code></div>`
          )
          .join('')}
        ${run.browserConsoleErrors
          .map(
            (e) =>
              `<div class="err-row err-con"><span class="err-tag">Console</span><code>${escapeHtml(e)}</code></div>`
          )
          .join('')}
        ${run.correlatedBackendErrors
          .map(
            (e) =>
              `<div class="err-row err-back"><span class="err-tag">${escapeHtml(
                e.serviceName
              )}</span><code>${escapeHtml(e.line)}</code></div>`
          )
          .join('')}
      </div>`;

  const lightboxPayload = JSON.stringify(
    run.screenshots.map((s, idx) => ({
      idx: idx + 1,
      label: s.label,
      pageUrl: s.pageUrl || '',
      src: embeddedImagesByUrl[s.url] || '',
    }))
  ).replace(/</g, '\\u003c');

  return `<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(run.scenarioName)} · ServiceDeck 测试验收报告</title>
  <style>
    :root {
      --bg: #f4f6fa;
      --surface: #ffffff;
      --surface-2: #f8fafc;
      --border: #e2e8f0;
      --text: #0f172a;
      --text-2: #475569;
      --muted: #64748b;
      --accent: #2563eb;
      --pass-bg: #ecfdf5;
      --pass-bd: #86efac;
      --pass-fg: #166534;
      --fail-bg: #fef2f2;
      --fail-bd: #fca5a5;
      --fail-fg: #991b1b;
      --warn-bg: #fffbeb;
      --warn-bd: #fcd34d;
      --warn-fg: #92400e;
      --chrome-bg: #f1f5f9;
      --code-bg: #0f172a;
      --code-fg: #e2e8f0;
      --shadow: 0 4px 18px rgba(15, 23, 42, 0.06);
    }
    [data-theme="dark"] {
      --bg: #111319;
      --surface: #191d26;
      --surface-2: #13161e;
      --border: rgba(255, 255, 255, 0.1);
      --text: #f1f5f9;
      --text-2: #cbd5e1;
      --muted: #94a3b8;
      --accent: #60a5fa;
      --pass-bg: rgba(34, 197, 94, 0.12);
      --pass-bd: rgba(74, 222, 128, 0.35);
      --pass-fg: #86efac;
      --fail-bg: rgba(244, 63, 94, 0.14);
      --fail-bd: rgba(251, 113, 133, 0.4);
      --fail-fg: #fda4af;
      --warn-bg: rgba(245, 158, 11, 0.14);
      --warn-bd: rgba(252, 211, 77, 0.38);
      --warn-fg: #fde68a;
      --chrome-bg: #222735;
      --code-bg: #0b0d12;
      --code-fg: #cbd5e1;
      --shadow: 0 8px 28px rgba(0, 0, 0, 0.35);
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.6;
      -webkit-font-smoothing: antialiased;
    }
    .page { max-width: 1180px; margin: 0 auto; padding: 28px 20px 56px; }
    .topbar {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
      gap: 12px; margin-bottom: 18px;
    }
    .brand { display: flex; align-items: center; gap: 10px; }
    .brand-badge {
      width: 34px; height: 34px; border-radius: 10px;
      background: linear-gradient(135deg, #3b82f6, #1d4ed8);
      color: #fff; font-weight: 700; font-size: 14px;
      display: flex; align-items: center; justify-content: center;
      box-shadow: 0 4px 12px rgba(37, 99, 235, 0.3);
    }
    .brand-title { font-size: 13px; font-weight: 700; letter-spacing: 0.02em; }
    .brand-sub { font-size: 11px; color: var(--muted); }
    .actions { display: flex; gap: 8px; }
    .btn {
      border: 1px solid var(--border); background: var(--surface); color: var(--text);
      padding: 6px 12px; border-radius: 8px; font-size: 12px; cursor: pointer;
    }
    .btn:hover { border-color: var(--accent); }
    .card {
      background: var(--surface); border: 1px solid var(--border);
      border-radius: 14px; padding: 20px; margin-bottom: 18px; box-shadow: var(--shadow);
    }
    .verdict { border-width: 1.5px; }
    .status-pass { background: var(--pass-bg); border-color: var(--pass-bd); }
    .status-fail { background: var(--fail-bg); border-color: var(--fail-bd); }
    .status-warn { background: var(--warn-bg); border-color: var(--warn-bd); }
    .verdict-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; }
    .verdict-pill {
      display: inline-flex; align-items: center; gap: 6px; padding: 4px 12px;
      border-radius: 999px; font-size: 12.5px; font-weight: 700;
    }
    .status-pass .verdict-pill { background: var(--pass-fg); color: #fff; }
    .status-fail .verdict-pill { background: #dc2626; color: #fff; }
    .status-warn .verdict-pill { background: #d97706; color: #fff; }
    h1 { margin: 8px 0 6px; font-size: 22px; line-height: 1.3; }
    h2 { margin: 0 0 14px; font-size: 15px; display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .goal-box {
      margin: 12px 0; padding: 12px 14px; border-radius: 10px;
      background: var(--surface); border: 1px solid var(--border); font-size: 13px; color: var(--text-2);
    }
    .verdict-desc { margin: 10px 0 0; font-size: 13.5px; }
    .kpi-grid {
      display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
      gap: 10px; margin-top: 14px;
    }
    .kpi {
      background: var(--surface); border: 1px solid var(--border);
      border-radius: 10px; padding: 10px 12px;
    }
    .kpi-label { font-size: 11px; color: var(--muted); }
    .kpi-val { font-size: 15px; font-weight: 700; margin-top: 2px; }
    .chips { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
    .chip {
      display: inline-flex; align-items: center; gap: 6px; padding: 3px 9px;
      border-radius: 999px; font-size: 11.5px; background: var(--surface-2);
      border: 1px solid var(--border); color: var(--text-2);
    }
    .chip-svc .dot { width: 7px; height: 7px; border-radius: 50%; background: #22c55e; }
    .compare-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px; margin-top: 12px; }
    .compare-card { padding: 12px 14px; border-radius: 10px; background: var(--surface); border: 1px solid var(--border); }
    .compare-expected { border-left: 4px solid #22c55e; }
    .compare-actual { border-left: 4px solid #ef4444; }
    .compare-title { font-size: 11.5px; font-weight: 700; color: var(--muted); margin-bottom: 4px; }
    .compare-text { font-size: 13px; }
    .root-cause {
      margin-top: 12px; padding: 12px 14px; border-radius: 10px;
      background: var(--surface); border: 1px solid var(--border);
    }
    .root-cause-title { font-size: 12px; font-weight: 700; color: #d97706; margin-bottom: 6px; }
    .root-cause pre { margin: 0; white-space: pre-wrap; font-family: inherit; font-size: 12.5px; }
    .gallery { display: grid; grid-template-columns: repeat(auto-fit, minmax(440px, 1fr)); gap: 16px; }
    .shot-card {
      margin: 0; border-radius: 12px; overflow: hidden;
      border: 1px solid var(--border); background: var(--surface-2);
      break-inside: avoid;
    }
    .shot-fail { border-color: #ef4444; }
    .chrome-bar {
      display: flex; align-items: center; gap: 10px; padding: 7px 12px;
      background: var(--chrome-bg); border-bottom: 1px solid var(--border); font-size: 11px;
    }
    .chrome-dots { display: inline-flex; gap: 5px; }
    .chrome-dots i { width: 8px; height: 8px; border-radius: 50%; display: block; }
    .chrome-dots i:nth-child(1) { background: #f87171; }
    .chrome-dots i:nth-child(2) { background: #fbbf24; }
    .chrome-dots i:nth-child(3) { background: #4ade80; }
    .chrome-url {
      flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      font-family: ui-monospace, SFMono-Regular, Consolas, monospace; color: var(--muted);
    }
    .chrome-idx { font-weight: 700; color: var(--accent); font-family: ui-monospace, monospace; }
    .shot-viewport {
      background: #0b0d12; aspect-ratio: 16 / 10;
      display: flex; align-items: center; justify-content: center; overflow: hidden;
    }
    .shot-viewport.clickable { cursor: zoom-in; }
    .shot-viewport img { width: 100%; height: 100%; object-fit: contain; display: block; }
    .img-missing { padding: 24px; color: #94a3b8; font-size: 12px; text-align: center; }
    .shot-caption {
      padding: 10px 12px; display: flex; align-items: center; justify-content: space-between;
      gap: 10px; font-size: 12.5px; border-top: 1px solid var(--border); background: var(--surface);
    }
    .shot-label { font-weight: 600; }
    .shot-time { font-size: 11px; color: var(--muted); font-family: ui-monospace, monospace; white-space: nowrap; }
    .cp-list { display: flex; flex-direction: column; gap: 10px; }
    .cp-item {
      padding: 12px 14px; border-radius: 10px; border: 1px solid var(--border);
      background: var(--surface-2); break-inside: avoid;
    }
    .cp-fail { border-color: var(--fail-bd); background: var(--fail-bg); }
    .cp-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
    .cp-title { display: flex; align-items: center; gap: 8px; font-size: 13px; font-weight: 600; }
    .cp-badge { padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 700; }
    .cp-pass .cp-badge { background: var(--pass-bg); color: var(--pass-fg); border: 1px solid var(--pass-bd); }
    .cp-fail .cp-badge { background: #dc2626; color: #fff; }
    .cp-other .cp-badge { background: var(--warn-bg); color: var(--warn-fg); }
    .cp-meta { display: flex; align-items: center; gap: 8px; font-size: 11.5px; }
    .shot-link { color: var(--accent); text-decoration: none; font-weight: 600; }
    .shot-link:hover { text-decoration: underline; }
    .cp-detail { margin-top: 6px; font-size: 12px; color: var(--text-2); }
    .cp-diff { margin-top: 6px; font-size: 12px; padding-top: 6px; border-top: 1px dashed var(--border); }
    .ok-box {
      padding: 12px 14px; border-radius: 10px;
      background: var(--pass-bg); border: 1px solid var(--pass-bd); color: var(--pass-fg); font-size: 12.5px;
    }
    .empty-box {
      padding: 20px; border-radius: 10px; border: 1px dashed var(--border);
      color: var(--muted); text-align: center; font-size: 12.5px;
    }
    .err-list { display: flex; flex-direction: column; gap: 8px; }
    .err-row {
      display: flex; align-items: flex-start; gap: 8px; padding: 8px 10px;
      border-radius: 8px; border: 1px solid var(--fail-bd); background: var(--fail-bg);
      font-size: 12px; word-break: break-all;
    }
    .err-con { border-color: var(--warn-bd); background: var(--warn-bg); }
    .err-tag {
      padding: 1px 7px; border-radius: 6px; font-size: 11px; font-weight: 700;
      background: rgba(0,0,0,0.08); white-space: nowrap;
    }
    .err-row code { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11.5px; }
    details.raw-log { margin-top: 14px; }
    details.raw-log summary { cursor: pointer; font-size: 12.5px; color: var(--accent); font-weight: 600; }
    details.raw-log pre {
      margin: 10px 0 0; padding: 14px; border-radius: 10px;
      background: var(--code-bg); color: var(--code-fg);
      font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
      font-size: 11.5px; white-space: pre-wrap; overflow-x: auto; max-height: 420px;
    }
    .mono { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
    .muted { color: var(--muted); font-weight: 400; font-size: 12px; }
    .footer { text-align: center; font-size: 11.5px; color: var(--muted); margin-top: 24px; }
    .lightbox {
      position: fixed; inset: 0; z-index: 999; background: rgba(0,0,0,0.85);
      display: none; align-items: center; justify-content: center; padding: 20px;
    }
    .lightbox.open { display: flex; }
    .lb-box {
      max-width: 94vw; max-height: 92vh; background: #141720; color: #f8fafc;
      border-radius: 14px; overflow: hidden; border: 1px solid rgba(255,255,255,0.16);
      display: flex; flex-direction: column;
    }
    .lb-head {
      display: flex; align-items: center; justify-content: space-between; gap: 16px;
      padding: 10px 14px; background: #1d2230; font-size: 12.5px;
    }
    .lb-body { padding: 12px; display: flex; align-items: center; justify-content: center; overflow: auto; }
    .lb-body img { max-width: 88vw; max-height: 78vh; object-fit: contain; border-radius: 6px; }
    .lb-btn {
      background: rgba(255,255,255,0.1); color: #fff; border: 0;
      border-radius: 6px; padding: 4px 10px; cursor: pointer; font-size: 12px;
    }
    .lb-btn:hover { background: rgba(255,255,255,0.22); }
    @media (max-width: 640px) {
      .gallery { grid-template-columns: 1fr; }
    }
    @media print {
      body { background: #fff !important; color: #0f172a !important; }
      .actions, .lightbox { display: none !important; }
      .card { box-shadow: none !important; border: 1px solid #cbd5e1 !important; }
      .gallery { grid-template-columns: 1fr 1fr; }
    }
  </style>
</head>
<body>
  <div class="page">
    <div class="topbar">
      <div class="brand">
        <div class="brand-badge">SD</div>
        <div>
          <div class="brand-title">ServiceDeck 全链路验收测试报告</div>
          <div class="brand-sub">离线单文件图文报告 · 所有真实浏览器截图已内嵌 · 生成于 ${escapeHtml(formatDateTime(Date.now()))}</div>
        </div>
      </div>
      <div class="actions">
        <button class="btn" type="button" onclick="toggleTheme()">切换深浅主题</button>
        <button class="btn" type="button" onclick="window.print()">打印 / 另存 PDF</button>
      </div>
    </div>

    <section class="card verdict ${statusClass}">
      <div class="verdict-head">
        <span class="verdict-pill">${isPassed ? '✓' : isCancelled ? '■' : '✕'} ${statusLabel}</span>
        <span class="muted mono">Run ID: ${escapeHtml(run.runId)}</span>
      </div>
      <h1>${escapeHtml(run.scenarioName)}</h1>
      <div class="goal-box"><strong>测试需求：</strong>${escapeHtml(run.goal)}</div>
      ${run.expectedBehavior && run.status === 'passed' ? `<div class="goal-box"><strong>预期结果：</strong>${escapeHtml(run.expectedBehavior)}</div>` : ''}
      ${verdictBodyHtml}
      <div class="kpi-grid">
        <div class="kpi"><div class="kpi-label">所属服务分组</div><div class="kpi-val">${escapeHtml(run.groupName)}</div></div>
        <div class="kpi"><div class="kpi-label">执行模式</div><div class="kpi-val">${escapeHtml(modeLabel)}</div></div>
        <div class="kpi"><div class="kpi-label">验收节点</div><div class="kpi-val">${passedCp} / ${totalCp} 通过${failedCp > 0 ? ` (${failedCp} 失败)` : ''}</div></div>
        <div class="kpi"><div class="kpi-label">真实界面截图</div><div class="kpi-val">${run.screenshots.length} 张</div></div>
        <div class="kpi"><div class="kpi-label">总耗时</div><div class="kpi-val mono">${escapeHtml(formatDuration(run.durationMs))}</div></div>
        <div class="kpi"><div class="kpi-label">执行时间</div><div class="kpi-val mono" style="font-size:12.5px">${escapeHtml(formatDateTime(run.startedAt))}</div></div>
      </div>
      <div class="chips">${activeServicesHtml}</div>
    </section>

    <section class="card">
      <h2>
        <span>📸 真实浏览器界面截图留存（${run.screenshots.length} 张）</span>
        <span class="muted">点击任意截图可高清放大查看</span>
      </h2>
      ${screenshotsHtml}
    </section>

    <section class="card">
      <h2>
        <span>📋 业务验收节点明细（${totalCp} 步）</span>
        ${run.cliUsed ? `<span class="muted mono">CLI: ${escapeHtml(run.cliUsed)}</span>` : ''}
      </h2>
      ${checkpointsHtml}
    </section>

    <section class="card">
      <h2>
        <span>🔍 跨端异常监控与后端日志关联</span>
        <span class="muted mono">后端异常 ${run.correlatedBackendErrors.length} · 网络异常 ${run.browserNetworkErrors.length} · Console ${run.browserConsoleErrors.length}</span>
      </h2>
      ${errorsHtml}
      <details class="raw-log">
        <summary>展开完整自动化执行轨迹日志</summary>
        <pre>${escapeHtml(run.log || '(暂无执行日志)')}</pre>
      </details>
    </section>

    <div class="footer">Generated by ServiceDeck · 可直接发送给产品、测试或客户，双击在任意浏览器中离线打开查看</div>
  </div>

  <div class="lightbox" id="lightbox" onclick="closeLightbox()">
    <div class="lb-box" onclick="event.stopPropagation()">
      <div class="lb-head">
        <div>
          <strong id="lbTitle"></strong>
          <div id="lbUrl" class="mono" style="font-size:11px;color:#94a3b8;margin-top:2px"></div>
        </div>
        <div style="display:flex;gap:6px">
          <button class="lb-btn" type="button" onclick="stepLightbox(-1)">上一张</button>
          <button class="lb-btn" type="button" onclick="stepLightbox(1)">下一张</button>
          <button class="lb-btn" type="button" onclick="closeLightbox()">关闭 (ESC)</button>
        </div>
      </div>
      <div class="lb-body"><img id="lbImg" alt="" /></div>
    </div>
  </div>

  <script>
    const SHOTS = ${lightboxPayload};
    let curIdx = 0;
    function toggleTheme() {
      const root = document.documentElement;
      root.setAttribute('data-theme', root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark');
    }
    function openLightbox(idx) {
      if (!SHOTS[idx] || !SHOTS[idx].src) return;
      curIdx = idx;
      renderLightbox();
      document.getElementById('lightbox').classList.add('open');
    }
    function renderLightbox() {
      const s = SHOTS[curIdx];
      if (!s) return;
      document.getElementById('lbTitle').textContent = '#' + s.idx + ' · ' + s.label;
      document.getElementById('lbUrl').textContent = s.pageUrl || '';
      document.getElementById('lbImg').src = s.src;
    }
    function stepLightbox(delta) {
      if (!SHOTS.length) return;
      for (let i = 0; i < SHOTS.length; i++) {
        curIdx = (curIdx + delta + SHOTS.length) % SHOTS.length;
        if (SHOTS[curIdx] && SHOTS[curIdx].src) { renderLightbox(); return; }
      }
    }
    function closeLightbox() {
      document.getElementById('lightbox').classList.remove('open');
    }
    window.addEventListener('keydown', (e) => {
      if (!document.getElementById('lightbox').classList.contains('open')) return;
      if (e.key === 'Escape') closeLightbox();
      if (e.key === 'ArrowLeft') stepLightbox(-1);
      if (e.key === 'ArrowRight') stepLightbox(1);
    });
  </script>
</body>
</html>`;
}
