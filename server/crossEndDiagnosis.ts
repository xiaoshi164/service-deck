import type {
  BrowserNetworkAnomaly,
  CorrelatedServiceError,
  CrossEndDiagnosisBundle,
  LogEntry,
  PageHtmlDigest,
  ServiceConfig,
  ServiceRuntime,
  ServiceRuntimeTruth,
} from '../shared/types.js';
import {
  buildEntryUrl,
  resolveEffectiveServiceBasePath,
} from './frontendProjectAnalyzer.js';
import { extractStartupEndpointInfo, UNCOMPILED_HTML_TEMPLATE_RE } from './readinessProbe.js';

export function collectStartupKeyLinesFromLogs(logs: LogEntry[], maxLines = 8): string[] {
  const out: string[] = [];
  for (const entry of logs) {
    if (entry.stream === 'system') continue;
    const ep = extractStartupEndpointInfo(entry.plain);
    if (ep.isKeyStartupLine) {
      const trimmed = entry.plain.trim().slice(0, 240);
      if (trimmed && !out.includes(trimmed)) {
        out.push(trimmed);
        if (out.length >= maxLines) break;
      }
    }
  }
  return out;
}

export function buildServiceRuntimeTruth(
  service: ServiceConfig,
  runtime: ServiceRuntime,
  logs: LogEntry[] = [],
  role?: string
): ServiceRuntimeTruth {
  const basePath = resolveEffectiveServiceBasePath(service);
  const configuredPort = runtime.configuredPort ?? service.port;
  const actualPort = runtime.actualPort ?? runtime.detectedPort;
  const effectivePort = actualPort ?? configuredPort;
  const entryUrl =
    runtime.entryUrl ||
    (effectivePort ? buildEntryUrl(effectivePort, basePath, '127.0.0.1') : undefined);
  const startupKeyLines =
    runtime.startupKeyLines && runtime.startupKeyLines.length > 0
      ? [...runtime.startupKeyLines]
      : collectStartupKeyLinesFromLogs(logs);

  return {
    serviceId: service.id,
    serviceName: service.name,
    role,
    configuredPort,
    actualPort,
    pid: runtime.wslDistro ? undefined : runtime.pid,
    portPidVerified: runtime.portPidVerified,
    basePath,
    entryUrl,
    startupKeyLines,
  };
}

export function analyzeDeterministicCrossEndHints(params: {
  networkAnomalies: BrowserNetworkAnomaly[];
  pageHtmlDigest?: PageHtmlDigest;
  serviceRuntimeTruth: ServiceRuntimeTruth[];
  consoleErrors: string[];
}): string[] {
  const { networkAnomalies, pageHtmlDigest, serviceRuntimeTruth, consoleErrors } = params;
  const hints: string[] = [];

  const headAndBody = `${pageHtmlDigest?.headHtml || ''}\n${pageHtmlDigest?.bodyHtml || ''}`;
  const detectedTokens = new Set<string>(pageHtmlDigest?.uncompiledTemplateTokens || []);
  for (const m of headAndBody.matchAll(/(?:<%=|&lt;%=)[\s\S]*?(?:%>|%&gt;)|%PUBLIC_URL%/gi)) {
    if (m[0]) {
      detectedTokens.add(m[0].replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').trim());
    }
  }
  const hasUncompiledTemplate =
    detectedTokens.size > 0 || UNCOMPILED_HTML_TEMPLATE_RE.test(headAndBody);

  const encodedTemplate404 = networkAnomalies.filter((a) =>
    /%3C%25|%3c%25|<%=|BASE_URL|PUBLIC_URL/i.test(a.url)
  );
  const htmlForAssets = networkAnomalies.filter((a) => a.reason === 'html_returned_for_asset');
  const asset404s = networkAnomalies.filter(
    (a) =>
      a.reason === 'http_error' &&
      a.status === 404 &&
      (a.resourceType === 'script' ||
        a.resourceType === 'stylesheet' ||
        /\.(?:m?js|css)(?:[?#]|$)/i.test(a.url))
  );
  const hasUnexpectedTokenLt = consoleErrors.some((e) =>
    /Unexpected token\s*['"`]?<|SyntaxError.*'</i.test(e)
  );

  // Match page URL against serviceRuntimeTruth to detect missing publicPath / basePath or port mismatch
  let matchedMissingBasePathService: ServiceRuntimeTruth | undefined;
  let pageParsed: URL | null = null;
  if (pageHtmlDigest?.url) {
    try {
      pageParsed = new URL(pageHtmlDigest.url);
    } catch {
      pageParsed = null;
    }
  }

  if (pageParsed) {
    const pagePort = Number(pageParsed.port) || (pageParsed.protocol === 'https:' ? 443 : 80);
    for (const st of serviceRuntimeTruth) {
      if (
        st.configuredPort &&
        st.actualPort &&
        st.configuredPort !== st.actualPort &&
        pagePort === st.configuredPort
      ) {
        hints.push(
          `端口顺延未同步：当前浏览器访问端口 :${pagePort} 是服务「${st.serviceName}」的旧配置端口，但该服务实际已顺延监听 :${st.actualPort}（真实入口 ${st.entryUrl || `http://127.0.0.1:${st.actualPort}/`}），可能误命中其它占用 :${pagePort} 的进程。`
        );
      }

      const normBase = st.basePath && st.basePath !== '/' ? st.basePath.replace(/\/+$/, '') : '';
      const svcPort = st.actualPort ?? st.configuredPort;
      if (normBase && svcPort === pagePort) {
        const pathname = pageParsed.pathname || '/';
        if (pathname !== normBase && !pathname.startsWith(`${normBase}/`)) {
          matchedMissingBasePathService = st;
        }
      }
    }
  }

  if (!matchedMissingBasePathService) {
    // Also check if any frontend service in the group has a non-root basePath while uncompiled HTML occurred
    if (hasUncompiledTemplate || encodedTemplate404.length > 0 || htmlForAssets.length > 0) {
      matchedMissingBasePathService = serviceRuntimeTruth.find(
        (st) => st.basePath && st.basePath !== '/'
      );
    }
  }

  if (
    matchedMissingBasePathService &&
    (hasUncompiledTemplate ||
      encodedTemplate404.length > 0 ||
      htmlForAssets.length > 0 ||
      asset404s.length > 0 ||
      hasUnexpectedTokenLt ||
      Boolean(pageParsed))
  ) {
    const st = matchedMissingBasePathService;
    const tokenNote =
      detectedTokens.size > 0
        ? `，页面 HTML <head>/<body> 暴露未编译模板语法 (${Array.from(detectedTokens).slice(0, 3).join(', ')})`
        : '';
    const netNote =
      encodedTemplate404.length > 0 || asset404s.length > 0 || htmlForAssets.length > 0
        ? `，静态资源出现 ${
            htmlForAssets.length > 0 ? 'script/css 返回 text/html' : 'HTTP 404'
          }`
        : '';
    hints.push(
      `缺少前端 publicPath 路径前缀「${st.basePath}」：服务「${st.serviceName}」配置了路径前缀 ${st.basePath}（真实启动入口为 ${st.entryUrl}），但当前访问了缺少该前缀的地址 ${pageHtmlDigest?.url || '(裸根路径)'}，导致命中了 Dev Server 未编译的原始 public/index.html 静态回退${tokenNote}${netNote}。请改为访问包含 publicPath 的完整入口 ${st.entryUrl}。`
    );
  } else if (hasUncompiledTemplate || encodedTemplate404.length > 0) {
    const tokenStr = Array.from(detectedTokens).slice(0, 3).join(', ') || '<%= BASE_URL %>';
    hints.push(
      `命中未编译的原始 public/index.html 模板（检测到 ${tokenStr} 未被构建器替换）：通常是因为前端服务配置了非根 publicPath / base 路径前缀，而浏览器访问了缺少 publicPath 前缀的裸根路径，导致静态脚本 URL 变成 404 或返回 text/html（引发 SyntaxError: Unexpected token '<' 与白屏）。请检查服务启动日志中的 Local 完整入口地址（含 publicPath）。`
    );
  } else if (htmlForAssets.length > 0 || hasUnexpectedTokenLt) {
    const sampleUrl = htmlForAssets[0]?.url || asset404s[0]?.url || '';
    hints.push(
      `静态脚本/样式资源返回了 text/html 而非 JS/CSS${sampleUrl ? ` (${sampleUrl})` : ''}：浏览器将回退 HTML 当作脚本解析从而触发 SyntaxError: Unexpected token '<'。请检查前端 publicPath / base 路径前缀是否缺失，或静态资源路径是否被路由回退拦截。`
    );
  }

  return hints;
}

export function buildCrossEndDiagnosisBundle(params: {
  networkAnomalies?: BrowserNetworkAnomaly[];
  pageHtmlDigest?: PageHtmlDigest;
  serviceRuntimeTruth?: ServiceRuntimeTruth[];
  consoleErrors?: string[];
  correlatedBackendErrors?: CorrelatedServiceError[];
}): CrossEndDiagnosisBundle {
  const networkAnomalies = (params.networkAnomalies || []).slice(0, 40);
  const pageHtmlDigest = params.pageHtmlDigest
    ? {
        url: params.pageHtmlDigest.url || '',
        title: params.pageHtmlDigest.title || '',
        headHtml: (params.pageHtmlDigest.headHtml || '').slice(0, 2048),
        bodyHtml: (params.pageHtmlDigest.bodyHtml || '').slice(0, 2048),
        uncompiledTemplateTokens:
          params.pageHtmlDigest.uncompiledTemplateTokens &&
          params.pageHtmlDigest.uncompiledTemplateTokens.length > 0
            ? params.pageHtmlDigest.uncompiledTemplateTokens.slice(0, 10)
            : undefined,
      }
    : undefined;
  const serviceRuntimeTruth = params.serviceRuntimeTruth || [];
  const consoleErrors = (params.consoleErrors || []).slice(0, 30);
  const correlatedBackendErrors = (params.correlatedBackendErrors || []).slice(0, 20);

  const deterministicHints = analyzeDeterministicCrossEndHints({
    networkAnomalies,
    pageHtmlDigest,
    serviceRuntimeTruth,
    consoleErrors,
  });

  return {
    capturedAt: Date.now(),
    networkAnomalies,
    pageHtmlDigest,
    serviceRuntimeTruth,
    consoleErrors,
    correlatedBackendErrors,
    deterministicHints: deterministicHints.length > 0 ? deterministicHints : undefined,
  };
}

export function formatCrossEndDiagnosisForPrompt(bundle: CrossEndDiagnosisBundle): string {
  const lines: string[] = ['## 跨端故障一手证据诊断包 (Cross-End Diagnosis Bundle)'];

  if (bundle.deterministicHints && bundle.deterministicHints.length > 0) {
    lines.push('### 确定性特征命中提示（高置信度一手证据）');
    for (const h of bundle.deterministicHints) {
      lines.push(`- ⚡ ${h}`);
    }
  }

  if (bundle.serviceRuntimeTruth.length > 0) {
    lines.push('### 服务运行时真相 (Runtime Truth · PID 核验与完整入口)');
    for (const st of bundle.serviceRuntimeTruth) {
      const portInfo = `configuredPort=${st.configuredPort ?? '未设'}, actualPort=${st.actualPort ?? '未知'}, pidVerified=${
        st.portPidVerified === true ? 'true' : st.portPidVerified === false ? 'false' : 'n/a'
      }`;
      const entryInfo = `basePath=${st.basePath || '/'}, entryUrl=${st.entryUrl || '未知'}`;
      const keyLog =
        st.startupKeyLines.length > 0
          ? `\n  启动关键日志: ${st.startupKeyLines.slice(-4).join(' | ')}`
          : '';
      lines.push(
        `- [${st.serviceName}] (${st.role || 'service'}) ${portInfo} | ${entryInfo}${keyLog}`
      );
    }
  }

  if (bundle.networkAnomalies.length > 0) {
    lines.push('### 浏览器 Network 异常清单 (>=400 / 请求失败 / 静态资源返回 text/html)');
    for (const a of bundle.networkAnomalies.slice(-15)) {
      const tag =
        a.reason === 'html_returned_for_asset'
          ? '[ASSET_RETURNED_HTML]'
          : a.reason === 'request_failed'
            ? `[FAILED:${a.errorText || 'ERR'}]`
            : `[HTTP_${a.status ?? '?'}]`;
      lines.push(
        `- ${tag} ${a.method || 'GET'} ${a.url} (resource=${a.resourceType || '?'}, content-type=${
          a.contentType || 'n/a'
        })`
      );
    }
  }

  if (bundle.pageHtmlDigest) {
    const d = bundle.pageHtmlDigest;
    lines.push('### 当前页面 HTML 摘要 (<head> 与 <body> 前 2KB)');
    lines.push(`- 当前页面 URL: ${d.url || '(空)'}`);
    lines.push(`- document.title: ${d.title || '(空)'}`);
    if (d.uncompiledTemplateTokens && d.uncompiledTemplateTokens.length > 0) {
      lines.push(`- 发现未编译模板占位符: ${d.uncompiledTemplateTokens.join(', ')}`);
    }
    if (d.headHtml) {
      lines.push(`- <head> 前 2KB:\n\`\`\`html\n${d.headHtml.slice(0, 2048)}\n\`\`\``);
    }
    if (d.bodyHtml) {
      lines.push(`- <body> 前 2KB:\n\`\`\`html\n${d.bodyHtml.slice(0, 2048)}\n\`\`\``);
    }
  }

  if (bundle.consoleErrors.length > 0) {
    lines.push('### 浏览器 Console 报错');
    for (const c of bundle.consoleErrors.slice(-10)) {
      lines.push(`- ${c}`);
    }
  }

  if (bundle.correlatedBackendErrors.length > 0) {
    lines.push('### 同一时段服务端真实 ERROR 日志');
    for (const b of bundle.correlatedBackendErrors.slice(-8)) {
      lines.push(`- [${b.serviceName}] ${b.line}`);
    }
  }

  return lines.join('\n');
}

export function synthesizeRootCauseFromBundle(
  failureReason: string,
  bundle?: CrossEndDiagnosisBundle
): string {
  const parts: string[] = [];
  if (bundle?.deterministicHints && bundle.deterministicHints.length > 0) {
    parts.push(...bundle.deterministicHints);
  }
  if (failureReason && !parts.some((p) => p.includes(failureReason))) {
    parts.push(failureReason);
  }
  if (bundle && bundle.networkAnomalies.length > 0 && parts.length < 3) {
    const sample = bundle.networkAnomalies
      .slice(0, 4)
      .map(
        (a) =>
          `${a.reason === 'html_returned_for_asset' ? 'HTML回退污染资源' : `HTTP ${a.status ?? a.errorText}`} ${a.url}${
            a.contentType ? ` (${a.contentType})` : ''
          }`
      )
      .join('；');
    parts.push(`Network 异常证据：${sample}`);
  }
  if (bundle && bundle.correlatedBackendErrors.length > 0) {
    const backendLines = bundle.correlatedBackendErrors
      .slice(-3)
      .map((e) => `[${e.serviceName}] ${e.line}`)
      .join('\n');
    parts.push(`关联后端异常日志：\n${backendLines}`);
  }
  return parts.join('\n');
}
