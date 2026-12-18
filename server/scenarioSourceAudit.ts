import fs from 'node:fs';
import path from 'node:path';
import type {
  GroupScenarioSourceVerification,
  ServiceConfig,
  VerifiedBackendEndpoint,
  VerifiedFrontendApiCall,
  VerifiedFrontendRoute,
} from '../shared/types.js';
import {
  isServiceFrontendDevServer,
  resolveEffectiveServiceBasePath,
} from './frontendProjectAnalyzer.js';

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'target',
  '.next',
  '.nuxt',
  '.output',
  'coverage',
  '.cache',
  '.idea',
  '.vscode',
  'vendor',
  '__pycache__',
]);

const GENERIC_GOAL_STOPWORDS = new Set([
  '测试',
  '验证',
  '场景',
  '跨端',
  '跨服务',
  '全链路',
  '业务',
  '流程',
  '功能',
  '页面',
  '界面',
  '前端',
  '后端',
  '服务端',
  '客户端',
  '移动端',
  '管理端',
  '管理后台',
  '后台',
  '门户',
  '小程序',
  '接口',
  '请求',
  '响应',
  '数据',
  '状态',
  '结果',
  '预期',
  '断言',
  '打开',
  '访问',
  '进入',
  '点击',
  '输入',
  '填写',
  '提交',
  '保存',
  '确认',
  '取消',
  '查询',
  '列表',
  '详情',
  '新增',
  '创建',
  '修改',
  '编辑',
  '删除',
  '登录',
  '登出',
  '账号',
  '密码',
  '用户',
  '管理员',
  '成功',
  '失败',
  '异常',
  '报错',
  '错误',
  '提示',
  '显示',
  '展示',
  '跳转',
  '返回',
  '确保',
  '没有',
  '正常',
  '完成',
  '进行',
  '通过',
  '系统',
  '模块',
  '服务',
]);

function walkSourceFiles(
  rootDir: string,
  allowedExts: Set<string>,
  maxFiles = 260,
  excludeTestDirs = true
): string[] {
  const results: string[] = [];
  if (!rootDir || !fs.existsSync(rootDir)) return results;

  const queue: string[] = [];
  const srcDir = path.join(rootDir, 'src');
  const pubDir = path.join(rootDir, 'public');
  if (fs.existsSync(srcDir)) queue.push(srcDir);
  if (fs.existsSync(pubDir)) queue.push(pubDir);
  if (queue.length === 0) queue.push(rootDir);
  else {
    // Also include top-level files in rootDir (e.g. app.py, main.go, server.js, index.html)
    try {
      for (const ent of fs.readdirSync(rootDir, { withFileTypes: true })) {
        if (ent.isFile() && allowedExts.has(path.extname(ent.name).toLowerCase())) {
          results.push(path.join(rootDir, ent.name));
        }
      }
    } catch {
      // ignore
    }
  }

  while (queue.length > 0 && results.length < maxFiles) {
    const dir = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (results.length >= maxFiles) break;
      if (ent.name.startsWith('.')) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        const lower = ent.name.toLowerCase();
        if (SKIP_DIRS.has(lower)) continue;
        if (excludeTestDirs && (lower === 'test' || lower === 'tests' || lower === '__tests__')) {
          continue;
        }
        queue.push(full);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (allowedExts.has(ext)) {
          results.push(full);
        }
      }
    }
  }
  return results;
}

function joinApiPaths(prefix: string, sub: string): string {
  const p = (prefix || '').trim().replace(/\/+$/, '');
  const s = (sub || '').trim();
  if (!p && !s) return '/';
  if (!p) return s.startsWith('/') ? s : `/${s}`;
  if (!s || s === '/') return p.startsWith('/') ? p : `/${p}`;
  const full = `${p}/${s.replace(/^\/+/, '')}`;
  return full.startsWith('/') ? full : `/${full}`;
}

function normalizeEndpointForMatch(rawPath: string): string {
  let s = (rawPath || '').trim();
  if (/^https?:\/\//i.test(s)) {
    try {
      s = new URL(s).pathname;
    } catch {
      // keep raw
    }
  }
  s = s.split(/[?#]/, 1)[0];
  // Replace template interpolations `${...}` or path params `{id}` / `:id` with `*`
  s = s.replace(/\$\{[^}]+\}/g, '*').replace(/\{[^}]+\}/g, '*').replace(/:[A-Za-z_][\w]*/g, '*');
  s = s.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  if (!s.startsWith('/')) s = `/${s}`;
  return s.toLowerCase();
}

function extractTailSegments(normPath: string): string[] {
  return normPath
    .split('/')
    .filter((seg) => seg && seg !== '*' && seg !== 'api' && !/^v\d+$/.test(seg));
}

function endpointsLikelyMatch(backendPath: string, frontendPath: string): boolean {
  const bNorm = normalizeEndpointForMatch(backendPath);
  const fNorm = normalizeEndpointForMatch(frontendPath);
  if (bNorm === fNorm && bNorm !== '/') return true;
  if (bNorm.length > 3 && fNorm.endsWith(bNorm)) return true;
  if (fNorm.length > 3 && bNorm.endsWith(fNorm)) return true;

  const bSegs = extractTailSegments(bNorm);
  const fSegs = extractTailSegments(fNorm);
  if (bSegs.length === 0 || fSegs.length === 0) return false;

  // Match last 2 non-generic segments, or last 1 distinct camelCase/multi-word segment (>= 7 chars)
  if (bSegs.length >= 2 && fSegs.length >= 2) {
    const bLast2 = `${bSegs[bSegs.length - 2]}/${bSegs[bSegs.length - 1]}`;
    const fLast2 = `${fSegs[fSegs.length - 2]}/${fSegs[fSegs.length - 1]}`;
    if (bLast2 === fLast2) return true;
  }
  const bLast = bSegs[bSegs.length - 1];
  const fLast = fSegs[fSegs.length - 1];
  if (
    bLast === fLast &&
    bLast.length >= 7 &&
    !['list', 'detail', 'create', 'update', 'delete', 'remove', 'export', 'import', 'status', 'config'].includes(
      bLast
    )
  ) {
    return true;
  }
  return false;
}

function extractSpringAnnotationPath(line: string): string | undefined {
  const named = line.match(/\b(?:value|path)\s*=\s*(?:\{\s*)?"([^"]*)"/);
  if (named) return named[1];
  const direct = line.match(/@\w+Mapping\s*\(\s*(?:\{\s*)?"([^"]*)"/);
  if (direct) return direct[1];
  if (/@\w+Mapping\b/.test(line) && !line.includes('(')) return '';
  if (/@\w+Mapping\s*\(\s*\)/.test(line)) return '';
  return undefined;
}

export function scanBackendServiceEndpoints(svc: ServiceConfig): VerifiedBackendEndpoint[] {
  if (!svc.cwd || !fs.existsSync(svc.cwd)) return [];
  const exts = new Set(['.java', '.kt', '.ts', '.js', '.mjs', '.cjs', '.py', '.go']);
  const files = walkSourceFiles(svc.cwd, exts, 250, true);
  const endpoints: VerifiedBackendEndpoint[] = [];

  for (const file of files) {
    let content: string;
    try {
      const stat = fs.statSync(file);
      if (stat.size > 512_000) continue;
      content = fs.readFileSync(file, 'utf-8');
    } catch {
      continue;
    }
    const relFile = path.relative(svc.cwd, file).replace(/\\/g, '/');
    const ext = path.extname(file).toLowerCase();
    const lines = content.split(/\r?\n/);

    if (ext === '.java' || ext === '.kt') {
      if (!/@(?:RestController|Controller|RequestMapping|GetMapping|PostMapping|PutMapping|DeleteMapping|PatchMapping)\b/.test(content)) {
        continue;
      }
      let classPrefix = '';
      let recentSummary: string | undefined;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        const opMatch =
          line.match(/@ApiOperation\s*\(\s*(?:value\s*=\s*)?"([^"]+)"/) ||
          line.match(/@Operation\s*\([^)]*summary\s*=\s*"([^"]+)"/);
        if (opMatch) {
          recentSummary = opMatch[1].trim();
        } else {
          const docMatch = line.match(/^(?:\/\/|\*+|\/\*\*+)\s*([^@*/][^*\r\n]{1,60})/);
          if (docMatch && /[\u4e00-\u9fa5A-Za-z]/.test(docMatch[1])) {
            const candidate = docMatch[1].replace(/\*+\/\s*$/, '').trim();
            if (candidate && !candidate.startsWith('author') && !candidate.startsWith('date')) {
              recentSummary = candidate;
            }
          }
        }

        if (/\bclass\s+\w+/.test(line)) {
          // Check up to 6 lines above class declaration for @RequestMapping
          for (let k = Math.max(0, i - 6); k <= i; k++) {
            if (/@RequestMapping\b/.test(lines[k])) {
              const p = extractSpringAnnotationPath(lines[k]);
              if (p !== undefined) classPrefix = p;
            }
          }
          recentSummary = undefined;
          continue;
        }

        const methodMap = line.match(/@(Get|Post|Put|Delete|Patch|Request)Mapping\b/);
        if (methodMap) {
          // Ensure this isn't the class-level @RequestMapping right before `class Foo`
          const nextLines = lines.slice(i, Math.min(lines.length, i + 4)).join(' ');
          if (/\bclass\s+\w+/.test(nextLines)) continue;

          let subPath = extractSpringAnnotationPath(line);
          if (subPath === undefined && i + 1 < lines.length) {
            subPath = extractSpringAnnotationPath(`${line} ${lines[i + 1].trim()}`);
          }
          if (subPath !== undefined) {
            let httpMethod = methodMap[1].toUpperCase();
            if (httpMethod === 'REQUEST') {
              const rm = nextLines.match(/RequestMethod\.(GET|POST|PUT|DELETE|PATCH)/);
              httpMethod = rm ? rm[1] : 'ANY';
            }
            endpoints.push({
              serviceId: svc.id,
              serviceName: svc.name,
              method: httpMethod,
              path: joinApiPaths(classPrefix, subPath),
              file: relFile,
              line: i + 1,
              summary: recentSummary,
            });
            recentSummary = undefined;
          }
        }
      }
    } else if (ext === '.py') {
      for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(
          /@[\w.]+\.(get|post|put|delete|patch|route)\s*\(\s*['"](\/[^'"]*)['"]/i
        );
        if (m) {
          endpoints.push({
            serviceId: svc.id,
            serviceName: svc.name,
            method: m[1].toUpperCase() === 'ROUTE' ? 'ANY' : m[1].toUpperCase(),
            path: m[2],
            file: relFile,
            line: i + 1,
          });
        }
      }
    } else if (ext === '.go') {
      for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(/\.(GET|POST|PUT|DELETE|PATCH)\s*\(\s*"(\/[^"]*)"/);
        if (m) {
          endpoints.push({
            serviceId: svc.id,
            serviceName: svc.name,
            method: m[1].toUpperCase(),
            path: m[2],
            file: relFile,
            line: i + 1,
          });
        }
      }
    } else {
      // JS / TS (Express / Fastify / Koa / NestJS)
      let nestPrefix = '';
      const ctrlMatch = content.match(/@Controller\s*\(\s*['"`]([^'"`]*)['"`]\s*\)/);
      if (ctrlMatch) nestPrefix = ctrlMatch[1];

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const expMatch = line.match(
          /\b(?:app|router|server|fastify)\s*\.\s*(get|post|put|delete|patch)\s*\(\s*['"`](\/[^'"`]*)['"`]/i
        );
        if (expMatch) {
          endpoints.push({
            serviceId: svc.id,
            serviceName: svc.name,
            method: expMatch[1].toUpperCase(),
            path: expMatch[2],
            file: relFile,
            line: i + 1,
          });
          continue;
        }
        if (nestPrefix || /@(?:Get|Post|Put|Delete|Patch)\s*\(/.test(line)) {
          const nestM = line.match(/@(Get|Post|Put|Delete|Patch)\s*\(\s*(?:['"`]([^'"`]*)['"`])?\s*\)/);
          if (nestM && (nestPrefix || nestM[2])) {
            endpoints.push({
              serviceId: svc.id,
              serviceName: svc.name,
              method: nestM[1].toUpperCase(),
              path: joinApiPaths(nestPrefix, nestM[2] || ''),
              file: relFile,
              line: i + 1,
            });
          }
        }
      }
    }
  }

  return endpoints;
}

export interface FrontendViewSummary {
  file: string;
  chineseTerms: string[];
  testIds: string[];
  snippet: string;
}

export interface FrontendSourceScanResult {
  filesScanned: number;
  routerMode?: 'hash' | 'history';
  basePath?: string;
  routes: VerifiedFrontendRoute[];
  apiCalls: VerifiedFrontendApiCall[];
  views: FrontendViewSummary[];
}

export function scanFrontendServiceSources(svc: ServiceConfig): FrontendSourceScanResult {
  if (!svc.cwd || !fs.existsSync(svc.cwd)) {
    return { filesScanned: 0, routes: [], apiCalls: [], views: [] };
  }

  const basePath = resolveEffectiveServiceBasePath(svc);
  const exts = new Set(['.vue', '.tsx', '.jsx', '.ts', '.js', '.mjs', '.html']);
  const files = walkSourceFiles(svc.cwd, exts, 300, true);

  let routerMode: 'hash' | 'history' | undefined;
  const routes: VerifiedFrontendRoute[] = [];
  const apiCalls: VerifiedFrontendApiCall[] = [];
  const views: FrontendViewSummary[] = [];
  const seenRoutes = new Set<string>();
  const seenApis = new Set<string>();

  for (const file of files) {
    let content: string;
    try {
      const stat = fs.statSync(file);
      if (stat.size > 512_000) continue;
      content = fs.readFileSync(file, 'utf-8');
    } catch {
      continue;
    }
    const relFile = path.relative(svc.cwd, file).replace(/\\/g, '/');
    const lowerRel = relFile.toLowerCase();
    const ext = path.extname(file).toLowerCase();

    // 1. Detect router mode
    if (
      /\bcreateWebHashHistory\s*\(|mode\s*:\s*['"]hash['"]|<HashRouter\b|\bcreateHashRouter\s*\(/.test(
        content
      )
    ) {
      routerMode = 'hash';
    } else if (
      /\bcreateWebHistory\s*\(|mode\s*:\s*['"]history['"]|<BrowserRouter\b|\bcreateBrowserRouter\s*\(/.test(
        content
      )
    ) {
      if (!routerMode) routerMode = 'history';
    } else if (/\bnew\s+VueRouter\s*\(/.test(content) && !/mode\s*:\s*['"]history['"]/.test(content)) {
      // Vue Router v3 defaults to hash mode when `mode` is omitted
      routerMode = 'hash';
    }

    // 2. Extract routes from router files or JSX <Route path="...">
    const isRouterFile =
      lowerRel.includes('router') ||
      lowerRel.includes('routes') ||
      lowerRel.endsWith('app.tsx') ||
      lowerRel.endsWith('app.jsx');
    if (isRouterFile) {
      const lines = content.split(/\r?\n/);
      let currentParentPrefix = '';
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const pathMatch =
          line.match(/\bpath\s*:\s*['"`]([^'"`]+)['"`]/) ||
          line.match(/<Route[^>]*\bpath=["']([^"']+)["']/);
        if (!pathMatch) continue;
        const rawRoute = pathMatch[1].trim();
        if (!rawRoute || rawRoute === '*' || rawRoute.startsWith(':')) continue;

        let routePath = rawRoute;
        if (rawRoute.startsWith('/')) {
          if (!rawRoute.includes(':') && rawRoute !== '/') {
            currentParentPrefix = rawRoute.replace(/\/+$/, '');
          }
        } else if (currentParentPrefix) {
          routePath = `${currentParentPrefix}/${rawRoute}`;
        } else {
          routePath = `/${rawRoute}`;
        }

        const windowText = lines.slice(Math.max(0, i - 2), Math.min(lines.length, i + 7)).join(' ');
        const titleMatch =
          windowText.match(/\btitle\s*:\s*['"`]([^'"`]+)['"`]/) ||
          windowText.match(/\blabel\s*:\s*['"`]([^'"`]+)['"`]/) ||
          windowText.match(/\bname\s*:\s*['"`]([^'"`]+)['"`]/);
        const compMatch =
          windowText.match(/import\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/) ||
          windowText.match(/\bcomponent\s*:\s*([A-Za-z0-9_$]+)/);

        if (!seenRoutes.has(routePath)) {
          seenRoutes.add(routePath);
          routes.push({
            serviceId: svc.id,
            serviceName: svc.name,
            routePath,
            title: titleMatch?.[1]?.trim(),
            component: compMatch?.[1]?.trim(),
            file: relFile,
          });
        }
      }
    }

    // 3. Extract frontend API client calls
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      // Pattern A: Axios config object `url: '/...'`
      const urlProp = line.match(/\burl\s*:\s*['"`](\/[A-Za-z0-9_${}/.:-]+)['"`]/);
      if (urlProp) {
        const p = urlProp[1];
        const near = lines.slice(Math.max(0, i - 2), Math.min(lines.length, i + 4)).join(' ');
        const methodM = near.match(/\bmethod\s*:\s*['"`](get|post|put|delete|patch)['"`]/i);
        const key = `${(methodM?.[1] || 'ANY').toUpperCase()} ${p}`;
        if (!seenApis.has(key)) {
          seenApis.add(key);
          apiCalls.push({
            serviceId: svc.id,
            serviceName: svc.name,
            method: methodM?.[1]?.toUpperCase(),
            path: p,
            file: relFile,
            line: i + 1,
          });
        }
      }

      // Pattern B: axios/http/request.get('/...') or fetch('/...')
      const callMatch =
        line.match(
          /\b(?:axios|http|request|service|api|client|\$http)\s*\.\s*(get|post|put|delete|patch)\s*(?:<[^>]*>)?\s*\(\s*['"`](\/[A-Za-z0-9_${}/.:-]+)['"`]/i
        ) || line.match(/\b(fetch)\s*\(\s*['"`](\/[A-Za-z0-9_${}/.:-]+)['"`]/i);
      if (callMatch) {
        const method = callMatch[1].toLowerCase() === 'fetch' ? undefined : callMatch[1].toUpperCase();
        const p = callMatch[2];
        const key = `${method || 'ANY'} ${p}`;
        if (!seenApis.has(key)) {
          seenApis.add(key);
          apiCalls.push({
            serviceId: svc.id,
            serviceName: svc.name,
            method,
            path: p,
            file: relFile,
            line: i + 1,
          });
        }
      }

      // Pattern C: Explicit `/api/...` or `/v1/...` literal
      for (const lit of line.matchAll(/['"`](\/(?:api|v\d+)\/[A-Za-z0-9_${}/.:-]+)['"`]/g)) {
        const p = lit[1];
        const key = `ANY ${p}`;
        if (!seenApis.has(key) && ![...seenApis].some((k) => k.endsWith(` ${p}`))) {
          seenApis.add(key);
          apiCalls.push({
            serviceId: svc.id,
            serviceName: svc.name,
            path: p,
            file: relFile,
            line: i + 1,
          });
        }
      }
    }

    // 4. Extract UI view terms & interactive template snippets from .vue / .tsx / .jsx / .html
    if (ext === '.vue' || ext === '.tsx' || ext === '.jsx' || ext === '.html') {
      const chineseMatches = [...new Set(content.match(/[\u4e00-\u9fa5]{2,14}/g) || [])].slice(0, 80);
      const testIds = [
        ...new Set([...content.matchAll(/data-testid=["'`]([^"'`]+)["'`]/g)].map((m) => m[1])),
      ].slice(0, 30);
      let templatePart = content;
      if (ext === '.vue') {
        const tplMatch = content.match(/<template[^>]*>([\s\S]*?)<\/template>/i);
        if (tplMatch) templatePart = tplMatch[1];
      }
      const keyLines = templatePart
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(
          (l) =>
            l.length > 0 &&
            l.length <= 180 &&
            /(?:data-testid|placeholder=|label=|<button|<el-button|<van-button|<a-button|@click|onClick|v-model|<input|<el-input|<van-field)/i.test(
              l
            )
        )
        .slice(0, 22)
        .join('\n');

      views.push({
        file: relFile,
        chineseTerms: chineseMatches,
        testIds,
        snippet: keyLines.slice(0, 1400),
      });
    }
  }

  const effectiveMode = routerMode || (routes.length > 0 ? 'history' : undefined);
  for (const r of routes) {
    r.routerMode = effectiveMode;
    r.fullEntryPath =
      effectiveMode === 'hash'
        ? r.routePath === '/'
          ? '/#/'
          : `/#${r.routePath}`
        : r.routePath;
  }

  return {
    filesScanned: files.length,
    routerMode: effectiveMode,
    basePath,
    routes,
    apiCalls,
    views,
  };
}

function extractGoalFeatures(goal: string): {
  explicitPaths: string[];
  englishTokens: string[];
  chineseTerms: string[];
} {
  const explicitPaths = [
    ...new Set(
      [...goal.matchAll(/(?:^|[\s'"`（(])(\/[A-Za-z0-9_/-]{3,})/g)].map((m) => m[1].trim())
    ),
  ];

  const rawEnglish = [...new Set(goal.match(/[A-Za-z][A-Za-z0-9_-]{3,}/g) || [])].filter(
    (w) =>
      !/^(?:http|https|localhost|true|false|json|html|post|get|put|delete|patch|test|spec|page|null|code)$/i.test(
        w
      )
  );
  const englishTokens: string[] = [];
  for (const w of rawEnglish) {
    englishTokens.push(w.toLowerCase());
    // Also split camelCase if >= 2 words, e.g. entryExternalCarApply -> externalcar, carapply
    const parts = w
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .toLowerCase()
      .split(/[\s_-]+/)
      .filter((p) => p.length >= 3);
    if (parts.length >= 2) {
      for (let i = 0; i < parts.length - 1; i++) {
        englishTokens.push(`${parts[i]}${parts[i + 1]}`);
      }
    }
  }

  // Extract domain-specific Chinese terms from goal
  const rawChinese = goal.match(/[\u4e00-\u9fa5]{2,12}/g) || [];
  const chineseTerms: string[] = [];
  for (const chunk of rawChinese) {
    if (GENERIC_GOAL_STOPWORDS.has(chunk)) continue;
    // Strip leading/trailing action verbs/nouns like 测试/验证/页面/功能/接口/流程/申请成功
    const cleaned = chunk
      .replace(/^(?:测试|验证|检查|打开|进入|访问|点击|提交|填写|创建|新增|查询|查看|在|从|并|且|或)+/, '')
      .replace(/(?:页面|界面|功能|接口|流程|场景|列表|按钮|表单|模块|服务|系统|成功|失败|正常)+$/, '');
    if (cleaned.length >= 2 && !GENERIC_GOAL_STOPWORDS.has(cleaned)) {
      chineseTerms.push(cleaned);
      // Add 2~4 char prefix if phrase is long (e.g. "外部车辆入场申请" -> "外部车辆", "入场申请")
      if (cleaned.length >= 6) {
        const head4 = cleaned.slice(0, 4);
        const tail4 = cleaned.slice(-4);
        if (!GENERIC_GOAL_STOPWORDS.has(head4)) chineseTerms.push(head4);
        if (!GENERIC_GOAL_STOPWORDS.has(tail4)) chineseTerms.push(tail4);
      }
    }
  }

  return {
    explicitPaths,
    englishTokens: [...new Set(englishTokens)],
    chineseTerms: [...new Set(chineseTerms)],
  };
}

export interface FullGroupSourceAudit {
  verification: GroupScenarioSourceVerification;
  frontendScans: Map<string, FrontendSourceScanResult>;
  backendEndpoints: VerifiedBackendEndpoint[];
  recommendedStartServiceId?: string;
  recommendedStartUrl?: string;
  promptAuditSection: string;
}

export function verifyGroupScenarioSources(
  goal: string,
  services: Array<{ svc: ServiceConfig; role: string }>
): FullGroupSourceAudit {
  const backendEndpoints: VerifiedBackendEndpoint[] = [];
  const frontendScans = new Map<string, FrontendSourceScanResult>();
  const allFrontendRoutes: VerifiedFrontendRoute[] = [];
  const allFrontendApis: VerifiedFrontendApiCall[] = [];

  for (const { svc, role } of services) {
    const isFront =
      role === 'frontend' ||
      role === 'admin' ||
      role === 'h5' ||
      (svc.type === 'node' && isServiceFrontendDevServer(svc));
    if (isFront) {
      const scan = scanFrontendServiceSources(svc);
      frontendScans.set(svc.id, scan);
      allFrontendRoutes.push(...scan.routes);
      allFrontendApis.push(...scan.apiCalls);
    } else {
      const eps = scanBackendServiceEndpoints(svc);
      backendEndpoints.push(...eps);
    }
  }

  const features = extractGoalFeatures(goal);
  const matchedBackendEndpoints: VerifiedBackendEndpoint[] = [];

  for (const ep of backendEndpoints) {
    const epPathLower = ep.path.toLowerCase();
    const epCompact = epPathLower.replace(/[^a-z0-9]/g, '');
    const summaryText = ep.summary || '';

    const pathExplicitHit = features.explicitPaths.some((p) => endpointsLikelyMatch(ep.path, p));
    const tokenHit = features.englishTokens.some(
      (tok) => tok.length >= 5 && (epPathLower.includes(tok) || epCompact.includes(tok))
    );
    const chineseHit =
      summaryText.length > 0 &&
      features.chineseTerms.some((term) => term.length >= 2 && summaryText.includes(term));

    if (pathExplicitHit || tokenHit || chineseHit) {
      matchedBackendEndpoints.push(ep);
    }
  }

  // Match frontend APIs against matchedBackendEndpoints OR goal features
  const matchedFrontendApis: VerifiedFrontendApiCall[] = [];
  const missingInFrontendEndpoints: string[] = [];

  for (const ep of matchedBackendEndpoints) {
    const frontHits = allFrontendApis.filter((fa) => endpointsLikelyMatch(ep.path, fa.path));
    if (frontHits.length > 0) {
      for (const h of frontHits) {
        if (!matchedFrontendApis.includes(h)) matchedFrontendApis.push(h);
      }
    } else {
      missingInFrontendEndpoints.push(`${ep.method} ${ep.path} (${ep.serviceName})`);
    }
  }

  for (const fa of allFrontendApis) {
    if (matchedFrontendApis.includes(fa)) continue;
    const pLower = fa.path.toLowerCase();
    const pCompact = pLower.replace(/[^a-z0-9]/g, '');
    if (
      features.explicitPaths.some((p) => endpointsLikelyMatch(p, fa.path)) ||
      features.englishTokens.some((t) => t.length >= 5 && (pLower.includes(t) || pCompact.includes(t)))
    ) {
      matchedFrontendApis.push(fa);
    }
  }

  // Match frontend routes & views against goal features
  const matchedFrontendRoutes: VerifiedFrontendRoute[] = [];
  let matchedViewCount = 0;

  for (const r of allFrontendRoutes) {
    const rLower = `${r.routePath} ${r.title || ''} ${r.component || ''}`.toLowerCase();
    const rCompact = rLower.replace(/[^a-z0-9\u4e00-\u9fa5]/g, '');
    const hit =
      features.chineseTerms.some((t) => (r.title || '').includes(t) || rLower.includes(t)) ||
      features.englishTokens.some((t) => t.length >= 4 && (rLower.includes(t) || rCompact.includes(t)));
    if (hit) {
      matchedFrontendRoutes.push(r);
    }
  }

  for (const scan of frontendScans.values()) {
    for (const v of scan.views) {
      const joined = v.chineseTerms.join(' ');
      const fileLower = v.file.toLowerCase();
      if (
        features.chineseTerms.some((t) => joined.includes(t)) ||
        features.englishTokens.some((t) => t.length >= 5 && fileLower.includes(t))
      ) {
        matchedViewCount++;
      }
    }
  }

  const totalFrontendFiles = Array.from(frontendScans.values()).reduce(
    (acc, s) => acc + s.filesScanned,
    0
  );
  const hasFrontendServices = frontendScans.size > 0 && totalFrontendFiles > 0;

  // Check if goal explicitly mentioned an API path that doesn't exist in frontend either
  for (const expPath of features.explicitPaths) {
    if (
      hasFrontendServices &&
      !allFrontendApis.some((fa) => endpointsLikelyMatch(expPath, fa.path)) &&
      !allFrontendRoutes.some((r) => r.routePath.toLowerCase() === expPath.toLowerCase())
    ) {
      const label = `接口 ${expPath}`;
      if (!missingInFrontendEndpoints.some((x) => x.includes(expPath))) {
        missingInFrontendEndpoints.push(label);
      }
    }
  }

  let status: GroupScenarioSourceVerification['status'] = 'unmatched';
  let warningMessage: string | undefined;
  let suggestApiOnlyFallback = false;

  if (
    hasFrontendServices &&
    (matchedBackendEndpoints.length > 0 || features.explicitPaths.length > 0) &&
    matchedFrontendApis.length === 0 &&
    matchedFrontendRoutes.length === 0 &&
    matchedViewCount === 0
  ) {
    status = 'frontend_missing_ui';
    suggestApiOnlyFallback = true;
    const epDesc = missingInFrontendEndpoints.slice(0, 3).join('、') || '目标业务接口';
    warningMessage = `前端未找到对应页面/接口调用（请确认分支或服务归属）：后端或需求包含 ${epDesc}，但组内前端源码中未检索到对应的 API 请求、路由或页面文案。建议确认前端分支，或降级为「纯接口测试」模式。`;
  } else if (
    matchedFrontendApis.length > 0 ||
    matchedFrontendRoutes.length > 0 ||
    matchedViewCount > 0 ||
    (!hasFrontendServices && matchedBackendEndpoints.length > 0)
  ) {
    status = 'verified';
  }

  const bestRoute = matchedFrontendRoutes[0];
  const recommendedStartServiceId =
    bestRoute?.serviceId || matchedFrontendApis[0]?.serviceId;
  const recommendedStartUrl = bestRoute?.fullEntryPath || bestRoute?.routePath;

  // Format concise source audit context for AI prompts
  const sectionLines: string[] = ['## 前后端源码双向核验结果（真实代码扫描，严禁编造不存在的页面或路由）'];
  if (warningMessage) {
    sectionLines.push(`- ⚠ 核验告警: ${warningMessage}`);
  }
  for (const [sid, scan] of frontendScans.entries()) {
    const svcName = services.find((s) => s.svc.id === sid)?.svc.name || sid;
    const routeSample = scan.routes
      .slice(0, 18)
      .map((r) => `${r.fullEntryPath || r.routePath}${r.title ? `(${r.title})` : ''}`)
      .join(', ');
    const apiSample = scan.apiCalls
      .slice(0, 18)
      .map((a) => `${a.method ? `${a.method} ` : ''}${a.path}`)
      .join(', ');
    sectionLines.push(
      `- 前端「${svcName}」: 路由模式=${scan.routerMode || '默认'}, basePath=${scan.basePath || '/'}${
        routeSample ? ` | 真实路由=[${routeSample}]` : ''
      }${apiSample ? ` | 已实现API调用=[${apiSample}]` : ''}`
    );
  }
  if (backendEndpoints.length > 0) {
    const epList = (matchedBackendEndpoints.length > 0 ? matchedBackendEndpoints : backendEndpoints)
      .slice(0, 20)
      .map((e) => `${e.method} ${e.path}${e.summary ? `(${e.summary})` : ''} [${e.serviceName}]`)
      .join(', ');
    sectionLines.push(`- 后端真实接口: [${epList}]`);
  }

  return {
    verification: {
      status,
      matchedBackendEndpoints: matchedBackendEndpoints.slice(0, 20),
      matchedFrontendApis: matchedFrontendApis.slice(0, 20),
      matchedFrontendRoutes: matchedFrontendRoutes.slice(0, 20),
      missingInFrontendEndpoints: missingInFrontendEndpoints.slice(0, 15),
      warningMessage,
      suggestApiOnlyFallback,
    },
    frontendScans,
    backendEndpoints,
    recommendedStartServiceId,
    recommendedStartUrl,
    promptAuditSection: sectionLines.join('\n'),
  };
}

/**
 * Validate or repair an AI-suggested startUrl against scanned frontend routes & routerMode (e.g. hash `#/path`).
 */
export function resolveVerifiedFrontendStartUrl(
  rawSuggestedUrl: string | undefined,
  scan: FrontendSourceScanResult | undefined,
  recommendedUrl?: string
): string {
  const candidate = (rawSuggestedUrl || '').trim();
  if (!scan || scan.routes.length === 0) {
    if (candidate && (/^\/(?![\\/])/.test(candidate) || candidate.startsWith('/#'))) {
      return candidate;
    }
    return '/';
  }

  // Normalize candidate by stripping leading `/#` if present to compare against routePath
  const cleanCandidate = candidate.startsWith('/#')
    ? candidate.slice(2) || '/'
    : candidate.startsWith('#')
      ? candidate.slice(1) || '/'
      : candidate || '/';
  const normCandidate = cleanCandidate.startsWith('/') ? cleanCandidate : `/${cleanCandidate}`;

  const exactRoute = scan.routes.find(
    (r) => r.routePath.toLowerCase() === normCandidate.toLowerCase()
  );
  if (exactRoute) {
    return exactRoute.fullEntryPath || exactRoute.routePath;
  }

  // If AI suggested `/` and root exists or hash mode applies
  if (normCandidate === '/') {
    if (recommendedUrl) return recommendedUrl;
    return scan.routerMode === 'hash' ? '/#/' : '/';
  }

  // AI hallucinated a route not in `scan.routes`! Fall back to recommendedUrl or root entry
  if (recommendedUrl) {
    return recommendedUrl;
  }
  return scan.routerMode === 'hash' ? '/#/' : '/';
}

/**
 * Collect rich frontend UI & router/API hints for Vue (.vue), React (.tsx/.jsx), and static HTML/JS apps.
 */
export function collectEnhancedFrontendUiHints(
  svc: ServiceConfig,
  isPrimary = false,
  goal = ''
): string {
  if (!svc.cwd || !fs.existsSync(svc.cwd)) return '';
  const parts: string[] = [];
  let primaryHtmlSnippet = '';
  let primaryJsSnippet = '';

  const basePath = resolveEffectiveServiceBasePath(svc);
  if (basePath && basePath !== '/') {
    parts.push(`前端路径前缀(publicPath/base)="${basePath}"`);
  }

  // 1. Static HTML hints (preserves full backward compatibility with static SPA fixtures)
  for (const f of [path.join(svc.cwd, 'public', 'index.html'), path.join(svc.cwd, 'index.html')]) {
    if (!fs.existsSync(f)) continue;
    try {
      const html = fs.readFileSync(f, 'utf-8');
      const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      const title = titleMatch ? titleMatch[1].trim() : '';
      const testIds = [...html.matchAll(/data-testid=["']([^"']+)["']/g)]
        .map((m) => m[1])
        .slice(0, 45);
      const quickAccounts: string[] = [];
      for (const m of html.matchAll(
        /data-quick-user=["']([^"']+)["'][^>]*data-quick-pass=["']([^"']+)["']/g
      )) {
        quickAccounts.push(`${m[1]}/${m[2]}`);
      }
      for (const m of html.matchAll(/data-fill=["']([^"']+)["']/g)) {
        quickAccounts.push(m[1]);
      }
      if (title) parts.push(`页面标题="${title}"`);
      if (testIds.length > 0) parts.push(`静态data-testid=[${testIds.join(', ')}]`);
      if (quickAccounts.length > 0) {
        parts.push(`内置测试账号=[${quickAccounts.slice(0, 8).join(', ')}]`);
      }
      if (isPrimary) {
        const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
        const compactBody = (bodyMatch ? bodyMatch[1] : html)
          .replace(/<script[\s\S]*?<\/script>/gi, '')
          .replace(/\s+/g, ' ')
          .trim();
        // Only inline raw index.html body when it actually contains UI beyond a bare `<div id="app"></div>`
        if (compactBody.length > 120 || testIds.length > 0) {
          primaryHtmlSnippet = compactBody.slice(0, 2200);
        }
      }
      break;
    } catch {
      // ignore
    }
  }

  // 2. Classic entry JS/TSX hints
  for (const jf of [
    path.join(svc.cwd, 'public', 'app.js'),
    path.join(svc.cwd, 'public', 'main.js'),
    path.join(svc.cwd, 'src', 'App.tsx'),
    path.join(svc.cwd, 'src', 'App.jsx'),
  ]) {
    if (!fs.existsSync(jf)) continue;
    try {
      const js = fs.readFileSync(jf, 'utf-8');
      const dynTestIds = [
        ...new Set([...js.matchAll(/data-testid=["'`]([^"'`]+)["'`]/g)].map((m) => m[1])),
      ].slice(0, 25);
      const apiRoutes = [
        ...new Set([...js.matchAll(/['"`](\/api\/[a-zA-Z0-9_/${}-]+)['"`]/g)].map((m) => m[1])),
      ].slice(0, 20);
      if (dynTestIds.length > 0) parts.push(`动态data-testid=[${dynTestIds.join(', ')}]`);
      if (apiRoutes.length > 0) parts.push(`入口前端接口=[${apiRoutes.join(', ')}]`);
      if (isPrimary) {
        const keyLines = js
          .split(/\r?\n/)
          .filter((line) =>
            /(data-testid|addEventListener|api\(|fetch\(|quick-user|data-fill|checkout|order|login|APPROVED|PENDING|showToast)/i.test(
              line
            )
          )
          .map((l) => l.trim())
          .slice(0, 60)
          .join('\n');
        primaryJsSnippet = keyLines.slice(0, 2200);
      }
      break;
    } catch {
      // ignore
    }
  }

  // 3. Multi-file Vue / React Router, API, and View component scan
  const scan = scanFrontendServiceSources(svc);
  if (scan.routerMode) {
    parts.push(`路由模式=${scan.routerMode}`);
  }
  if (scan.routes.length > 0) {
    const routeList = scan.routes
      .slice(0, 22)
      .map((r) => `${r.fullEntryPath || r.routePath}${r.title ? `(${r.title})` : ''}`)
      .join(', ');
    parts.push(`前端真实路由=[${routeList}]`);
  }
  if (scan.apiCalls.length > 0) {
    const apiList = scan.apiCalls
      .slice(0, 22)
      .map((a) => `${a.method ? `${a.method} ` : ''}${a.path}`)
      .join(', ');
    parts.push(`源码API请求=[${apiList}]`);
  }
  const allViewTestIds = [
    ...new Set(scan.views.flatMap((v) => v.testIds)),
  ].slice(0, 35);
  if (allViewTestIds.length > 0) {
    parts.push(`组件data-testid=[${allViewTestIds.join(', ')}]`);
  }

  let viewSnippets = '';
  if (isPrimary && scan.views.length > 0) {
    const features = extractGoalFeatures(goal);
    const scoredViews = scan.views
      .filter((v) => v.snippet.length > 0)
      .map((v) => {
        let score = 0;
        const joinedTerms = v.chineseTerms.join(' ');
        const lowerFile = v.file.toLowerCase();
        if (/login|signin|auth/.test(lowerFile)) score += 2;
        for (const t of features.chineseTerms) {
          if (joinedTerms.includes(t)) score += 5;
        }
        for (const tok of features.englishTokens) {
          if (tok.length >= 4 && lowerFile.includes(tok)) score += 4;
        }
        return { v, score };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, 4);

    if (scoredViews.length > 0) {
      viewSnippets = scoredViews
        .map(({ v }) => `[${v.file}]\n${v.snippet}`)
        .join('\n---\n')
        .slice(0, 2400);
    }
  }

  let summary = parts.join(' | ');
  if (primaryHtmlSnippet) {
    summary += `\n  入口HTML结构节选: ${primaryHtmlSnippet}`;
  }
  if (primaryJsSnippet) {
    summary += `\n  入口JS关键交互逻辑:\n${primaryJsSnippet}`;
  }
  if (viewSnippets) {
    summary += `\n  匹配前端组件模板节选:\n${viewSnippets}`;
  }
  return summary;
}
