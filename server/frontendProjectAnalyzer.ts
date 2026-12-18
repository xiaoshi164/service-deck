import fs from 'node:fs';
import path from 'node:path';
import type { ScannedServiceCandidate, ServiceConfig } from '../shared/types.js';

function parseDotEnvLocal(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const cleaned = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eqIndex = cleaned.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = cleaned.slice(0, eqIndex).trim();
    let val = cleaned.slice(eqIndex + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    } else {
      const commentIdx = val.indexOf(' #');
      if (commentIdx !== -1) val = val.slice(0, commentIdx).trim();
    }
    if (key) result[key] = val;
  }
  return result;
}

export type FrontendFramework =
  | 'vue-cli'
  | 'vite'
  | 'webpack'
  | 'next'
  | 'nuxt'
  | 'cra'
  | 'angular'
  | 'umi'
  | 'node';

export type NodePackageManager = 'pnpm' | 'yarn' | 'bun' | 'npm';

export interface AnalyzedNodeProject {
  hasPackageJson: boolean;
  packageName?: string;
  packageManager: NodePackageManager;
  framework: FrontendFramework;
  isFrontendDevServer: boolean;
  scripts: string[];
  chosenScript?: string;
  recommendedCommand?: string;
  port?: number;
  portExplicit: boolean;
  basePath?: string;
  entryUrl?: string;
}

const NON_START_SCRIPT_RE =
  /^(?:pre|post)?(?:build|test|unit|e2e|lint|eslint|stylelint|prettier|format|typecheck|tsc|check|clean|prepare|install|ci|release|publish|deploy|commit|husky|cz|changelog|gen|codegen)(?:[:_-]|$)/i;

const DEV_SERVER_BODY_RE =
  /\b(?:vue-cli-service\s+serve|webpack-dev-server|webpack\s+serve|vite(?!\s+build)|next\s+dev|nuxt\s+dev|nuxi\s+dev|react-scripts\s+start|craco\s+start|ng\s+serve|umi\s+dev|quasar\s+dev|rspack\s+(?:dev|serve)|rsbuild\s+dev)\b/i;

export function normalizeBasePath(raw?: string | null): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  let s = String(raw).trim();
  if (!s) return undefined;
  s = s.replace(/^['"`]|['"`]$/g, '').trim();
  if (!s) return undefined;

  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      s = u.pathname || '/';
    } catch {
      return undefined;
    }
  }

  s = s.split(/[?#]/, 1)[0].trim();
  if (!s || s === '.' || s === './' || s === '/') {
    return '/';
  }
  s = s.replace(/\\/g, '/').replace(/^\.\//, '');
  s = s.replace(/\/{2,}/g, '/');
  if (!s.startsWith('/')) s = `/${s}`;
  if (s.length > 1 && !s.endsWith('/')) s = `${s}/`;
  return s;
}

export function buildEntryUrl(port: number, basePath?: string | null, host = '127.0.0.1'): string {
  const norm = normalizeBasePath(basePath) || '/';
  return `http://${host}:${port}${norm}`;
}

/**
 * Joins a service baseUrl / entryUrl (which may already include a non-root basePath like
 * `http://127.0.0.1:5174/adsm_asp/`) with a relative path without losing or duplicating basePath.
 */
export function joinServiceEntryUrl(baseUrl: string, rawPath?: string): string {
  const trimmedPath = (rawPath || '').trim();
  const rawBase = (baseUrl || '').trim();
  if (!rawBase) return trimmedPath;

  let parsedBase: URL;
  try {
    parsedBase = new URL(rawBase);
  } catch {
    const cleanBase = rawBase.replace(/\/+$/, '');
    if (!trimmedPath || trimmedPath === '/') return `${cleanBase}/`;
    if (/^https?:\/\//i.test(trimmedPath)) return trimmedPath;
    return trimmedPath.startsWith('/') ? `${cleanBase}${trimmedPath}` : `${cleanBase}/${trimmedPath}`;
  }

  if (/^https?:\/\//i.test(trimmedPath)) {
    return trimmedPath;
  }

  const origin = parsedBase.origin;
  const basePrefix = (parsedBase.pathname || '/').replace(/\/+$/, ''); // '' for root, '/adsm_asp' for sub-path

  if (!trimmedPath || trimmedPath === '/') {
    return `${origin}${basePrefix}/`;
  }
  if (trimmedPath.startsWith('#') || trimmedPath.startsWith('?')) {
    return `${origin}${basePrefix}/${trimmedPath}`;
  }
  if (trimmedPath.startsWith('/#') || trimmedPath.startsWith('/?')) {
    return `${origin}${basePrefix}${trimmedPath}`;
  }

  const rel = trimmedPath.startsWith('/') ? trimmedPath : `/${trimmedPath}`;
  if (basePrefix && (rel === basePrefix || rel.startsWith(`${basePrefix}/`))) {
    return `${origin}${rel === basePrefix ? `${basePrefix}/` : rel}`;
  }
  return `${origin}${basePrefix}${rel}`;
}

/**
 * Strip JS/TS comments without mangling `http://...` inside string literals.
 */
export function stripJsCommentsSafe(source: string): string {
  let out = '';
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch;
      i++;
      while (i < len) {
        const c = source[i];
        out += c;
        if (c === '\\' && i + 1 < len) {
          out += source[i + 1];
          i += 2;
          continue;
        }
        i++;
        if (c === quote) break;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i++;
      }
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function findMatchingBrace(text: string, openIdx: number): number {
  let depth = 0;
  let i = openIdx;
  const len = text.length;
  while (i < len) {
    const ch = text[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch;
      i++;
      while (i < len) {
        if (text[i] === '\\') {
          i += 2;
          continue;
        }
        if (text[i] === q) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function extractNamedObjectBlock(cleanJs: string, propName: string): string | undefined {
  const re = new RegExp(`\\b${propName}\\s*:\\s*\\{`, 'g');
  const m = re.exec(cleanJs);
  if (!m) return undefined;
  const openIdx = cleanJs.indexOf('{', m.index);
  if (openIdx === -1) return undefined;
  const closeIdx = findMatchingBrace(cleanJs, openIdx);
  if (closeIdx === -1) return undefined;
  return cleanJs.slice(openIdx + 1, closeIdx);
}

function stripNestedObjectBlock(block: string, nestedPropName: string): string {
  let cur = block;
  const re = new RegExp(`\\b${nestedPropName}\\s*:\\s*\\{`);
  for (let guard = 0; guard < 5; guard++) {
    const m = re.exec(cur);
    if (!m) break;
    const openIdx = cur.indexOf('{', m.index);
    if (openIdx === -1) break;
    const closeIdx = findMatchingBrace(cur, openIdx);
    if (closeIdx === -1) break;
    cur = cur.slice(0, m.index) + cur.slice(closeIdx + 1);
  }
  return cur;
}

function loadProjectEnvVars(dir: string): Record<string, string> {
  const merged: Record<string, string> = {};
  // Load base -> specific so .env.development.local wins over .env
  for (const name of ['.env', '.env.local', '.env.development', '.env.development.local']) {
    const full = path.join(dir, name);
    if (!fs.existsSync(full)) continue;
    try {
      const parsed = parseDotEnvLocal(fs.readFileSync(full, 'utf-8'));
      Object.assign(merged, parsed);
    } catch {
      // ignore
    }
  }
  return merged;
}

export function detectNodePackageManager(dir: string): NodePackageManager {
  if (fs.existsSync(path.join(dir, 'pnpm-lock.yaml'))) return 'pnpm';
  if (fs.existsSync(path.join(dir, 'yarn.lock'))) return 'yarn';
  if (fs.existsSync(path.join(dir, 'bun.lockb')) || fs.existsSync(path.join(dir, 'bun.lock'))) {
    return 'bun';
  }
  const pkgPath = path.join(dir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as { packageManager?: string };
      const pm = (pkg.packageManager || '').toLowerCase();
      if (pm.startsWith('pnpm@')) return 'pnpm';
      if (pm.startsWith('yarn@')) return 'yarn';
      if (pm.startsWith('bun@')) return 'bun';
    } catch {
      // ignore
    }
  }
  return 'npm';
}

export function formatNodeScriptCommand(
  pm: NodePackageManager,
  scriptName: string,
  linux = false
): string {
  const safeScript =
    linux && !/^[\w./:@+-]+$/.test(scriptName)
      ? "'" + scriptName.replaceAll("'", "'\\''") + "'"
      : !linux && /\s/.test(scriptName)
        ? `"${scriptName}"`
        : scriptName;
  if (pm === 'pnpm') return `pnpm ${safeScript}`;
  if (pm === 'yarn') return `yarn ${safeScript}`;
  if (pm === 'bun') return `bun run ${safeScript}`;
  return `npm run ${safeScript}`;
}

function readFirstExisting(dir: string, names: string[]): { name: string; content: string } | null {
  for (const name of names) {
    const full = path.join(dir, name);
    if (!fs.existsSync(full)) continue;
    try {
      if (fs.statSync(full).isFile()) {
        return { name, content: fs.readFileSync(full, 'utf-8') };
      }
    } catch {
      // ignore
    }
  }
  return null;
}

function detectFramework(
  dir: string,
  deps: Record<string, string>,
  scripts: Record<string, string>
): FrontendFramework {
  const scriptValues = Object.values(scripts).join(' \n ');
  const hasFile = (names: string[]) => names.some((n) => fs.existsSync(path.join(dir, n)));

  if (
    deps['@vue/cli-service'] ||
    /\bvue-cli-service\b/.test(scriptValues) ||
    hasFile(['vue.config.js', 'vue.config.cjs', 'vue.config.mjs', 'vue.config.ts'])
  ) {
    return 'vue-cli';
  }
  if (
    deps['vite'] ||
    /\bvite\b/.test(scriptValues) ||
    hasFile(['vite.config.ts', 'vite.config.js', 'vite.config.mjs', 'vite.config.mts'])
  ) {
    return 'vite';
  }
  if (deps['next'] || /\bnext\s+(?:dev|start)\b/.test(scriptValues) || hasFile(['next.config.js', 'next.config.mjs', 'next.config.ts'])) {
    return 'next';
  }
  if (deps['nuxt'] || /\bnuxt\b|\bnuxi\s+dev\b/.test(scriptValues) || hasFile(['nuxt.config.ts', 'nuxt.config.js'])) {
    return 'nuxt';
  }
  if (deps['react-scripts'] || deps['@craco/craco'] || /\b(?:react-scripts|craco)\s+start\b/.test(scriptValues)) {
    return 'cra';
  }
  if (deps['@angular/cli'] || deps['@angular/core'] || /\bng\s+serve\b/.test(scriptValues) || hasFile(['angular.json'])) {
    return 'angular';
  }
  if (deps['umi'] || deps['@umijs/max'] || /\bumi\s+dev\b/.test(scriptValues) || hasFile(['.umirc.ts', '.umirc.js'])) {
    return 'umi';
  }
  if (
    deps['webpack-dev-server'] ||
    /\b(?:webpack-dev-server|webpack\s+serve)\b/.test(scriptValues) ||
    hasFile(['webpack.config.js', 'webpack.dev.js', 'build/webpack.dev.conf.js'])
  ) {
    return 'webpack';
  }
  return 'node';
}

function pickStartScript(
  framework: FrontendFramework,
  scripts: Record<string, string>,
  commandOverride?: string
): string | undefined {
  const names = Object.keys(scripts);
  if (names.length === 0) return undefined;

  if (commandOverride) {
    const m = commandOverride.match(/(?:npm\s+run|pnpm(?:\s+run)?|yarn|bun\s+run)\s+['"]?([A-Za-z0-9:._-]+)['"]?/i);
    if (m && Object.prototype.hasOwnProperty.call(scripts, m[1])) {
      return m[1];
    }
    if (
      /^\s*npm\s+start\b/i.test(commandOverride) &&
      Object.prototype.hasOwnProperty.call(scripts, 'start')
    ) {
      return 'start';
    }
  }

  const preferredByFramework: Record<FrontendFramework, string[]> = {
    'vue-cli': ['serve', 'dev', 'start', 'serve:dev', 'dev:serve', 'dev:client', 'dev:web'],
    vite: ['dev', 'serve', 'start', 'dev:client', 'dev:web', 'preview'],
    webpack: ['dev', 'serve', 'start', 'dev:client', 'dev:server'],
    next: ['dev', 'start', 'serve'],
    nuxt: ['dev', 'start', 'serve'],
    cra: ['start', 'dev', 'serve'],
    angular: ['start', 'serve', 'dev'],
    umi: ['dev', 'start', 'serve'],
    node: ['dev', 'serve', 'start', 'dev:server', 'dev:client'],
  };

  for (const cand of preferredByFramework[framework]) {
    if (Object.prototype.hasOwnProperty.call(scripts, cand)) {
      return cand;
    }
  }

  // Match any non-blacklisted script whose body launches a dev server
  for (const name of names) {
    if (NON_START_SCRIPT_RE.test(name)) continue;
    if (DEV_SERVER_BODY_RE.test(scripts[name] || '')) {
      return name;
    }
  }

  // Match prefixed dev/serve/start scripts such as dev:h5, serve:test, start:local
  for (const name of names) {
    if (NON_START_SCRIPT_RE.test(name)) continue;
    if (/^(?:dev|serve|start)(?:[:_-]|$)/i.test(name)) {
      return name;
    }
  }

  // Any remaining non-build/test/lint script
  const runnable = names.find((n) => !NON_START_SCRIPT_RE.test(n));
  return runnable;
}

function parsePortValue(raw: string | number | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
  return Number.isInteger(n) && n > 0 && n <= 65535 ? n : undefined;
}

function extractPortFromScriptBody(body: string, envVars: Record<string, string>): number | undefined {
  if (!body) return undefined;
  const flagMatch = body.match(/(?:--port|-p)(?:\s+|=)(\d{2,5})\b/i);
  if (flagMatch) {
    const p = parsePortValue(flagMatch[1]);
    if (p) return p;
  }
  const envAssign = body.match(/\b(?:PORT|VITE_PORT|VUE_APP_PORT)\s*=\s*(\d{2,5})\b/);
  if (envAssign) {
    const p = parsePortValue(envAssign[1]);
    if (p) return p;
  }
  const envRef = body.match(/(?:--port|-p)(?:\s+|=)\$(?:\{)?([A-Z0-9_]+)(?:\})?/i);
  if (envRef && envVars[envRef[1]]) {
    const p = parsePortValue(envVars[envRef[1]]);
    if (p) return p;
  }
  return undefined;
}

function extractPortFromJsServerBlock(
  block: string,
  envVars: Record<string, string>
): number | undefined {
  const withoutProxy = stripNestedObjectBlock(block, 'proxy');
  // Match port: process.env.PORT || 8090 or Number(process.env.VUE_APP_PORT) || 8090
  const envFallback = withoutProxy.match(
    /\bport\s*:\s*(?:Number\s*\(\s*|parseInt\s*\(\s*)?process\.env\.([A-Za-z0-9_]+)\s*(?:,\s*10\s*)?\)?\s*(?:\|\||\?\?)\s*['"]?(\d{2,5})['"]?/
  );
  if (envFallback) {
    return parsePortValue(envVars[envFallback[1]]) ?? parsePortValue(envFallback[2]);
  }
  const envOnly = withoutProxy.match(
    /\bport\s*:\s*(?:Number\s*\(\s*|parseInt\s*\(\s*)?process\.env\.([A-Za-z0-9_]+)\s*(?:,\s*10\s*)?\)?/
  );
  if (envOnly && envVars[envOnly[1]]) {
    const p = parsePortValue(envVars[envOnly[1]]);
    if (p) return p;
  }
  const direct = withoutProxy.match(/\bport\s*:\s*['"]?(\d{2,5})['"]?\b/);
  if (direct) {
    return parsePortValue(direct[1]);
  }
  return undefined;
}

function evalSimpleStringExpr(
  expr: string,
  envVars: Record<string, string>,
  constMap: Map<string, string>
): string | undefined {
  const t = expr.trim().replace(/[,;]+$/, '').trim();
  if (!t) return undefined;

  // String literal
  const lit = t.match(/^(['"`])([^'"`$]*)\1$/);
  if (lit) return lit[2];

  // process.env.KEY || '/fallback'
  const envOr = t.match(/^process\.env\.([A-Za-z0-9_]+)\s*(?:\|\||\?\?)\s*(['"`])([^'"`$]*)\2$/);
  if (envOr) {
    const v = envVars[envOr[1]];
    return v !== undefined && v.trim() !== '' ? v.trim() : envOr[3];
  }

  // import.meta.env.KEY || '/fallback'
  const metaEnvOr = t.match(/^import\.meta\.env\.([A-Za-z0-9_]+)\s*(?:\|\||\?\?)\s*(['"`])([^'"`$]*)\2$/);
  if (metaEnvOr) {
    const v = envVars[metaEnvOr[1]];
    return v !== undefined && v.trim() !== '' ? v.trim() : metaEnvOr[3];
  }

  // process.env.KEY
  const envDirect = t.match(/^(?:process\.env|import\.meta\.env)\.([A-Za-z0-9_]+)$/);
  if (envDirect && envVars[envDirect[1]]) {
    return envVars[envDirect[1]];
  }

  // Identifier bound to a top-level const
  if (/^[A-Za-z_$][\w$]*$/.test(t) && constMap.has(t)) {
    return constMap.get(t);
  }
  return undefined;
}

function extractConfigStringPropInDevMode(
  cleanJs: string,
  propNames: string[],
  envVars: Record<string, string>
): string | undefined {
  // Collect simple top-level string constants like `const publicPath = '/adsm_asp'`
  const constMap = new Map<string, string>();
  for (const cm of cleanJs.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^\r\n;]+)/g)) {
    const val = evalDevConditionalOrSimpleExpr(cm[2], envVars, constMap);
    if (val !== undefined) constMap.set(cm[1], val);
  }

  for (const prop of propNames) {
    // 1. Property assignment: prop: <expr>
    const propRe = new RegExp(`\\b${prop}\\s*:\\s*([^,\\r\\n}]+(?:\\?[^,\\r\\n}]+)?)`, 'g');
    let m: RegExpExecArray | null;
    while ((m = propRe.exec(cleanJs)) !== null) {
      const resolved = evalDevConditionalOrSimpleExpr(m[1], envVars, constMap);
      if (resolved !== undefined) return resolved;
    }
    // 2. Shorthand property `{ publicPath }` when const publicPath exists
    if (constMap.has(prop)) {
      const shorthandRe = new RegExp(`[\\{,]\\s*${prop}\\s*[,}]`);
      if (shorthandRe.test(cleanJs)) {
        return constMap.get(prop);
      }
    }
  }
  return undefined;
}

function evalDevConditionalOrSimpleExpr(
  rawExpr: string,
  envVars: Record<string, string>,
  constMap: Map<string, string>
): string | undefined {
  const expr = rawExpr.trim();
  const qIdx = expr.indexOf('?');
  if (qIdx !== -1 && expr[qIdx + 1] !== '?') {
    const cond = expr.slice(0, qIdx).trim();
    const rest = expr.slice(qIdx + 1);
    const colonIdx = rest.indexOf(':');
    if (colonIdx !== -1) {
      const truthyExpr = rest.slice(0, colonIdx).trim();
      const falsyExpr = rest.slice(colonIdx + 1).trim();
      // Determine whether condition evaluates true or false in local dev mode (NODE_ENV = 'development')
      const isProdEq =
        /(?:NODE_ENV|mode)\s*===?\s*['"]production['"]/.test(cond) ||
        /['"]production['"]\s*===?\s*(?:process\.env\.)?(?:NODE_ENV|mode)/.test(cond) ||
        /\bisProd(?:uction)?\b/i.test(cond);
      const isProdNeq =
        /(?:NODE_ENV|mode)\s*!==?\s*['"]production['"]/.test(cond) ||
        /(?:NODE_ENV|mode)\s*===?\s*['"]development['"]/.test(cond) ||
        /\bisDev(?:elopment)?\b/i.test(cond);
      if (isProdEq) {
        return evalSimpleStringExpr(falsyExpr, envVars, constMap);
      }
      if (isProdNeq) {
        return evalSimpleStringExpr(truthyExpr, envVars, constMap);
      }
    }
  }
  return evalSimpleStringExpr(expr, envVars, constMap);
}

function inspectConfigFilesForPortAndBase(
  dir: string,
  framework: FrontendFramework,
  envVars: Record<string, string>
): { port?: number; basePath?: string } {
  let port: number | undefined;
  let basePath: string | undefined;

  // 1. Vue CLI: vue.config.{js,cjs,mjs,ts}
  const vueCfg = readFirstExisting(dir, [
    'vue.config.js',
    'vue.config.cjs',
    'vue.config.mjs',
    'vue.config.ts',
  ]);
  if (vueCfg) {
    const clean = stripJsCommentsSafe(vueCfg.content);
    const devServerBlock = extractNamedObjectBlock(clean, 'devServer');
    if (devServerBlock) {
      port = extractPortFromJsServerBlock(devServerBlock, envVars);
    }
    if (!port) {
      const assign = clean.match(/\bdevServer\.port\s*=\s*['"]?(\d{2,5})['"]?/);
      if (assign) port = parsePortValue(assign[1]);
    }
    const rawPublicPath = extractConfigStringPropInDevMode(clean, ['publicPath', 'baseUrl'], envVars);
    if (rawPublicPath !== undefined) {
      basePath = normalizeBasePath(rawPublicPath);
    }
  }

  // 2. Vite: vite.config.{ts,js,mjs,mts}
  const viteCfg = readFirstExisting(dir, [
    'vite.config.ts',
    'vite.config.js',
    'vite.config.mjs',
    'vite.config.mts',
  ]);
  if (viteCfg) {
    const clean = stripJsCommentsSafe(viteCfg.content);
    if (!port) {
      const serverBlock = extractNamedObjectBlock(clean, 'server');
      if (serverBlock) {
        port = extractPortFromJsServerBlock(serverBlock, envVars);
      }
    }
    if (!basePath) {
      const rawBase = extractConfigStringPropInDevMode(clean, ['base'], envVars);
      if (rawBase !== undefined) {
        basePath = normalizeBasePath(rawBase);
      }
    }
  }

  // 3. Webpack / Vue CLI 2: webpack.config.*, webpack.dev.*, config/index.js
  const wpCfg = readFirstExisting(dir, [
    'webpack.dev.js',
    'webpack.config.dev.js',
    'webpack.config.js',
    'webpack.config.cjs',
    'webpack.config.ts',
    'build/webpack.dev.conf.js',
    'config/index.js',
  ]);
  if (wpCfg) {
    const clean = stripJsCommentsSafe(wpCfg.content);
    if (!port) {
      const dsBlock =
        extractNamedObjectBlock(clean, 'devServer') || extractNamedObjectBlock(clean, 'dev');
      if (dsBlock) {
        port = extractPortFromJsServerBlock(dsBlock, envVars);
      }
    }
    if (!basePath) {
      const devBlock = extractNamedObjectBlock(clean, 'dev');
      if (devBlock) {
        const rawAssetsPath = extractConfigStringPropInDevMode(
          devBlock,
          ['assetsPublicPath', 'publicPath'],
          envVars
        );
        if (rawAssetsPath !== undefined) basePath = normalizeBasePath(rawAssetsPath);
      }
      if (!basePath) {
        const outBlock = extractNamedObjectBlock(clean, 'output');
        if (outBlock) {
          const rawPub = extractConfigStringPropInDevMode(outBlock, ['publicPath'], envVars);
          if (rawPub !== undefined) basePath = normalizeBasePath(rawPub);
        }
      }
    }
  }

  // 4. Next.js / Nuxt / Umi / Angular
  if (!basePath && framework === 'next') {
    const nextCfg = readFirstExisting(dir, ['next.config.js', 'next.config.mjs', 'next.config.ts']);
    if (nextCfg) {
      const clean = stripJsCommentsSafe(nextCfg.content);
      const rawBase = extractConfigStringPropInDevMode(clean, ['basePath'], envVars);
      if (rawBase !== undefined) basePath = normalizeBasePath(rawBase);
    }
  }
  if (!basePath && framework === 'nuxt') {
    const nuxtCfg = readFirstExisting(dir, ['nuxt.config.ts', 'nuxt.config.js']);
    if (nuxtCfg) {
      const clean = stripJsCommentsSafe(nuxtCfg.content);
      const rawBase = extractConfigStringPropInDevMode(clean, ['baseURL'], envVars);
      if (rawBase !== undefined) basePath = normalizeBasePath(rawBase);
    }
  }
  if (framework === 'umi') {
    const umiCfg = readFirstExisting(dir, [
      '.umirc.ts',
      '.umirc.js',
      'config/config.ts',
      'config/config.js',
    ]);
    if (umiCfg && !basePath) {
      const clean = stripJsCommentsSafe(umiCfg.content);
      const rawBase = extractConfigStringPropInDevMode(clean, ['base', 'publicPath'], envVars);
      if (rawBase !== undefined) basePath = normalizeBasePath(rawBase);
    }
  }
  if (framework === 'angular' && !port) {
    const ngJson = readFirstExisting(dir, ['angular.json']);
    if (ngJson) {
      const pm = ngJson.content.match(/"port"\s*:\s*(\d{2,5})/);
      if (pm) port = parsePortValue(pm[1]);
    }
  }

  return { port, basePath };
}

function defaultPortForFramework(framework: FrontendFramework, scriptBody: string): number | undefined {
  if (framework === 'vue-cli' || framework === 'webpack') return 8080;
  if (framework === 'vite') return 5173;
  if (framework === 'next' || framework === 'nuxt' || framework === 'cra') return 3000;
  if (framework === 'angular') return 4200;
  if (framework === 'umi') return 8000;
  if (/\b(?:vue-cli-service\s+serve|webpack-dev-server|webpack\s+serve)\b/i.test(scriptBody)) {
    return 8080;
  }
  if (/\bvite\b/i.test(scriptBody)) return 5173;
  if (/\bnext\b/i.test(scriptBody)) return 3000;
  return undefined;
}

export function analyzeFrontendProject(
  dir: string,
  commandOverride?: string,
  linux = false
): AnalyzedNodeProject {
  const pkgPath = path.join(dir, 'package.json');
  const pm = detectNodePackageManager(dir);
  if (!fs.existsSync(pkgPath)) {
    return {
      hasPackageJson: false,
      packageManager: pm,
      framework: 'node',
      isFrontendDevServer: false,
      scripts: [],
      portExplicit: false,
    };
  }

  let pkg: {
    name?: string;
    homepage?: string;
    scripts?: Record<string, string>;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  } = {};
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
  } catch {
    return {
      hasPackageJson: false,
      packageManager: pm,
      framework: 'node',
      isFrontendDevServer: false,
      scripts: [],
      portExplicit: false,
    };
  }

  const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
  const scriptNames = Object.keys(scripts);
  const allDeps: Record<string, string> = {
    ...(pkg.dependencies || {}),
    ...(pkg.devDependencies || {}),
  };
  const envVars = loadProjectEnvVars(dir);
  const framework = detectFramework(dir, allDeps, scripts);
  const chosenScript = pickStartScript(framework, scripts, commandOverride);
  const scriptBody = chosenScript ? scripts[chosenScript] || '' : '';
  const recommendedCommand = chosenScript
    ? formatNodeScriptCommand(pm, chosenScript, linux)
    : undefined;

  // 1. Port priority: CLI flag in commandOverride/script -> .env* -> config file -> framework default
  let port =
    (commandOverride ? extractPortFromScriptBody(commandOverride, envVars) : undefined) ??
    extractPortFromScriptBody(scriptBody, envVars);
  let portExplicit = port !== undefined;

  if (!port) {
    const envPort =
      parsePortValue(envVars.PORT) ??
      parsePortValue(envVars.VITE_PORT) ??
      parsePortValue(envVars.VUE_APP_PORT) ??
      parsePortValue(envVars.DEV_SERVER_PORT) ??
      parsePortValue(envVars.SERVER_PORT);
    if (envPort) {
      port = envPort;
      portExplicit = true;
    }
  }

  const cfgMeta = inspectConfigFilesForPortAndBase(dir, framework, envVars);
  if (!port && cfgMeta.port) {
    port = cfgMeta.port;
    portExplicit = true;
  }
  if (!port) {
    port = defaultPortForFramework(framework, scriptBody);
    portExplicit = false;
  }

  // 2. Base path priority: config file -> env PUBLIC_URL / BASE_URL -> package.json homepage
  let basePath = cfgMeta.basePath;
  if (!basePath) {
    const envBase = envVars.PUBLIC_URL || envVars.BASE_URL || envVars.VITE_BASE_URL || envVars.VUE_APP_PUBLIC_PATH;
    if (envBase) basePath = normalizeBasePath(envBase);
  }
  if (!basePath && typeof pkg.homepage === 'string' && pkg.homepage.trim()) {
    basePath = normalizeBasePath(pkg.homepage);
  }

  const isFrontendDevServer =
    framework !== 'node' || DEV_SERVER_BODY_RE.test(scriptBody) || DEV_SERVER_BODY_RE.test(commandOverride || '');

  const entryUrl = port && isFrontendDevServer ? buildEntryUrl(port, basePath) : undefined;

  return {
    hasPackageJson: true,
    packageName: typeof pkg.name === 'string' && pkg.name.trim() ? pkg.name.trim() : undefined,
    packageManager: pm,
    framework,
    isFrontendDevServer,
    scripts: scriptNames,
    chosenScript,
    recommendedCommand,
    port,
    portExplicit,
    basePath,
    entryUrl,
  };
}

export function isServiceFrontendDevServer(service: Pick<ServiceConfig, 'type' | 'cwd' | 'command' | 'basePath'>): boolean {
  if (DEV_SERVER_BODY_RE.test(service.command || '')) return true;
  if (service.type !== 'node') return false;
  if (service.basePath && service.basePath !== '/') return true;
  if (!service.cwd || !fs.existsSync(service.cwd)) return false;
  return analyzeFrontendProject(service.cwd, service.command).isFrontendDevServer;
}

export function resolveEffectiveServiceBasePath(
  service: Pick<ServiceConfig, 'type' | 'cwd' | 'command' | 'basePath'>
): string | undefined {
  if (service.basePath && service.basePath.trim()) {
    return normalizeBasePath(service.basePath);
  }
  if (service.type !== 'node' || !service.cwd || !fs.existsSync(service.cwd)) {
    return undefined;
  }
  return analyzeFrontendProject(service.cwd, service.command).basePath;
}

/**
 * Detect and resolve duplicate ports across a batch of scanned service candidates and existing services.
 * - Implicit framework-default ports (portExplicit === false) are automatically shifted to the next free port.
 * - Explicit duplicate ports emit a clear warning and allocate a conflict-free port for later duplicates in the same scan batch.
 */
export function deduplicateCandidatePorts(
  candidates: ScannedServiceCandidate[],
  existingServices: ServiceConfig[]
): ScannedServiceCandidate[] {
  const occupied = new Map<number, string>();
  for (const svc of existingServices) {
    if (svc.port && !occupied.has(svc.port)) {
      occupied.set(svc.port, svc.name);
    }
  }

  const nextAvailablePort = (start: number): number => {
    let p = Math.max(1024, start + 1);
    while (occupied.has(p) && p < 65535) p++;
    return p;
  };

  return candidates.map((cand) => {
    if (!cand.port || cand.alreadyExists) {
      if (cand.port && !occupied.has(cand.port)) {
        occupied.set(cand.port, cand.name);
      }
      return cand;
    }

    const holder = occupied.get(cand.port);
    if (!holder) {
      occupied.set(cand.port, cand.name);
      return cand;
    }

    const originalPort = cand.port;
    const allocated = nextAvailablePort(originalPort);
    occupied.set(allocated, cand.name);
    const warning = cand.portExplicit
      ? `配置端口 :${originalPort} 与服务「${holder}」重复，已分配无冲突端口 :${allocated}`
      : `默认端口 :${originalPort} 与服务「${holder}」冲突，已自动顺延为 :${allocated}`;

    return {
      ...cand,
      port: allocated,
      entryUrl: cand.basePath || cand.entryUrl ? buildEntryUrl(allocated, cand.basePath) : cand.entryUrl,
      portConflictWarning: warning,
      description: `${cand.description} · ⚠ ${warning}`,
    };
  });
}
