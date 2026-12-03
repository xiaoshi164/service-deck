import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { LaunchOption, ScannedServiceCandidate, ServiceConfig } from '../shared/types.js';
import { detectProjectRuntimeRequirement } from './runtimeManager.js';

const execFileAsync = promisify(execFile);

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.idea',
  '.vscode',
  'dist',
  'build',
  'target',
  'out',
  '.next',
  '.nuxt',
  '.turbo',
  '__pycache__',
  'venv',
  '.venv',
  'coverage',
]);

function extractPortFromYmlOrProps(content: string): number | undefined {
  // Match server.port=8080
  const propsMatch = content.match(/^\s*server\.port\s*[:=]\s*(\d{2,5})/m);
  if (propsMatch) return Number(propsMatch[1]);
  // Match YAML server:\n  port: 8080
  const ymlMatch = content.match(/server\s*:\s*(?:\r?\n[ \t]+[^\r\n]*)*?\r?\n[ \t]+port\s*:\s*(\d{2,5})/);
  if (ymlMatch) return Number(ymlMatch[1]);
  return undefined;
}

function scanSpringResources(projectDir: string): {
  profiles: string[];
  configFiles: string[];
  port?: number;
} {
  const resourcesDir = path.join(projectDir, 'src', 'main', 'resources');
  const profiles = new Set<string>();
  const configFiles: string[] = [];
  let port: number | undefined;

  if (!fs.existsSync(resourcesDir)) {
    return { profiles: [], configFiles: [] };
  }

  try {
    const entries = fs.readdirSync(resourcesDir);
    for (const file of entries) {
      const m = file.match(/^(application|bootstrap)(?:-([a-zA-Z0-9_.-]+))?\.(ya?ml|properties)$/);
      if (!m) continue;
      configFiles.push(`src/main/resources/${file}`);
      if (m[2]) {
        profiles.add(m[2]);
      }
      try {
        const text = fs.readFileSync(path.join(resourcesDir, file), 'utf-8');
        if (!port) {
          const foundPort = extractPortFromYmlOrProps(text);
          if (foundPort) port = foundPort;
        }
        if (file.endsWith('.yml') || file.endsWith('.yaml')) {
          for (const pm of text.matchAll(/^\s*on-profile\s*:\s*([a-zA-Z0-9_., -]+)$/gm)) {
            for (const part of pm[1].split(',')) {
              const cleaned = part.trim().replace(/^['"]|['"]$/g, '');
              if (cleaned && !/[!&|]/.test(cleaned)) {
                profiles.add(cleaned);
              }
            }
          }
        }
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }

  return {
    profiles: Array.from(profiles).sort(),
    configFiles,
    port,
  };
}

export function inspectProjectEnvironments(
  dirStr: string,
  command?: string
): { springProfiles: string[]; envFiles: string[]; port?: number } {
  if (!dirStr?.trim() || !fs.existsSync(dirStr)) {
    return { springProfiles: [], envFiles: [] };
  }

  let targetDir = dirStr;
  if (command) {
    const gradleMod = command.match(/(?:^|\s):([A-Za-z0-9_.:-]+):[A-Za-z0-9_-]+/);
    const mavenMod = command.match(/(?:^|\s)-pl\s+([A-Za-z0-9_./\\-]+)/);
    const modRel = gradleMod
      ? gradleMod[1].replace(/:/g, path.sep)
      : mavenMod
        ? mavenMod[1].trim()
        : '';
    if (modRel) {
      const cand = path.join(dirStr, modRel);
      if (fs.existsSync(cand) && fs.statSync(cand).isDirectory()) {
        targetDir = cand;
      }
    }
  }

  let { profiles: springProfiles, port } = scanSpringResources(targetDir);
  if (springProfiles.length === 0 && targetDir !== dirStr) {
    const rootRes = scanSpringResources(dirStr);
    springProfiles = rootRes.profiles;
    if (!port) port = rootRes.port;
  }
  let envFiles = scanEnvFiles(targetDir);
  if (envFiles.length === 0 && targetDir !== dirStr) {
    envFiles = scanEnvFiles(dirStr);
  }
  if (!port) {
    port = detectNodeProjectPort(targetDir, command);
    if (!port && targetDir !== dirStr) {
      port = detectNodeProjectPort(dirStr, command);
    }
  }
  return { springProfiles, envFiles, port };
}

function detectNodeProjectPort(dir: string, command?: string): number | undefined {
  const pkgPath = path.join(dir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as {
        scripts?: Record<string, string>;
      };
      const scripts = pkg.scripts || {};
      const scriptNames = Object.keys(scripts);
      let chosen: string | undefined;
      if (command) {
        const m = command.match(/(?:npm\s+run|pnpm|yarn)\s+([A-Za-z0-9:_-]+)/i);
        if (m && scripts[m[1]]) chosen = m[1];
      }
      if (!chosen) {
        const preferred = ['dev', 'start', 'serve', 'dev:server', 'dev:client', 'preview'];
        chosen = preferred.find((s) => Boolean(scripts[s])) || scriptNames[0];
      }
      if (chosen && scripts[chosen]) {
        const body = scripts[chosen];
        const portMatch = body.match(/(?:--port|-p|PORT=)\s*(\d{2,5})/i);
        if (portMatch) {
          const p = Number(portMatch[1]);
          if (p > 0 && p <= 65535) return p;
        }
        if (/\bvite\b/i.test(body)) return 5173;
        if (/\bnext\b/i.test(body)) return 3000;
      }
    } catch {
      // ignore invalid package.json
    }
  }
  // Check .env / .env.development for PORT=xxxx
  for (const envName of ['.env.development', '.env.local', '.env']) {
    const ep = path.join(dir, envName);
    if (!fs.existsSync(ep)) continue;
    try {
      const text = fs.readFileSync(ep, 'utf-8');
      const m = text.match(/^\s*(?:PORT|VITE_PORT)\s*=\s*(\d{2,5})\b/m);
      if (m) {
        const p = Number(m[1]);
        if (p > 0 && p <= 65535) return p;
      }
    } catch {
      // ignore
    }
  }
  return undefined;
}

function scanEnvFiles(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => /^\.env($|\.)/.test(f) && !f.endsWith('.example') && !f.endsWith('.sample'))
      .sort();
  } catch {
    return [];
  }
}

function detectNodePackageManager(dir: string): 'pnpm' | 'yarn' | 'npm' {
  if (fs.existsSync(path.join(dir, 'pnpm-lock.yaml'))) return 'pnpm';
  if (fs.existsSync(path.join(dir, 'yarn.lock'))) return 'yarn';
  return 'npm';
}

function parseMavenArtifactId(pomContent: string): string | undefined {
  // Remove <parent>...</parent> block first so we get project's own artifactId
  const withoutParent = pomContent.replace(/<parent>[\s\S]*?<\/parent>/g, '');
  const m = withoutParent.match(/<artifactId>\s*([^<\s]+)\s*<\/artifactId>/);
  return m?.[1];
}

function isSpringPom(pomContent: string): boolean {
  return (
    pomContent.includes('spring-boot') ||
    pomContent.includes('org.springframework.boot')
  );
}

function isPomAggregatorOnly(pomContent: string): boolean {
  const withoutParent = pomContent.replace(/<parent>[\s\S]*?<\/parent>/g, '');
  return /<packaging>\s*pom\s*<\/packaging>/.test(withoutParent);
}

export function scanWorkspaceDirectory(
  rootDir: string,
  existingServices: ServiceConfig[],
  maxDepth = 4
): ScannedServiceCandidate[] {
  const normalizedRoot = path.resolve(rootDir);
  if (!fs.existsSync(normalizedRoot) || !fs.statSync(normalizedRoot).isDirectory()) {
    throw new Error(`目录不存在或无法访问: ${normalizedRoot}`);
  }

  const candidates: ScannedServiceCandidate[] = [];
  const existingKeys = new Set(
    existingServices.map((s) => `${path.resolve(s.cwd).toLowerCase()}::${s.command.trim().toLowerCase()}`)
  );

  let idx = 1;

  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    const fileNames = new Set(entries.filter((e) => e.isFile()).map((e) => e.name));
    const envFiles = scanEnvFiles(dir);

    // 1. Check Maven pom.xml
    if (fileNames.has('pom.xml')) {
      try {
        const pomText = fs.readFileSync(path.join(dir, 'pom.xml'), 'utf-8');
        if (!isPomAggregatorOnly(pomText) && (isSpringPom(pomText) || fs.existsSync(path.join(dir, 'src', 'main', 'java')))) {
          const artifactId = parseMavenArtifactId(pomText) || path.basename(dir);
          const { profiles, configFiles, port } = scanSpringResources(dir);
          const hasMvnw = fileNames.has('mvnw.cmd') || fileNames.has('mvnw');
          const command = hasMvnw ? '.\\mvnw.cmd spring-boot:run' : 'mvn spring-boot:run';
          const key = `${path.resolve(dir).toLowerCase()}::${command.toLowerCase()}`;

          candidates.push({
            tempId: `scan-${idx++}`,
            name: artifactId,
            type: 'spring',
            cwd: dir,
            command,
            port: port || 8080,
            springBuildTool: 'maven',
            springProfiles: profiles,
            springConfigFiles: configFiles,
            envFiles,
            requiredRuntime: detectProjectRuntimeRequirement(dir, 'spring'),
            description: `Maven Spring Boot${profiles.length ? ` · Profiles: ${profiles.join(', ')}` : ''}`,
            alreadyExists: existingKeys.has(key),
          });
        }
      } catch {
        // ignore
      }
    }

    // 2. Check Gradle build.gradle / build.gradle.kts
    if (fileNames.has('build.gradle') || fileNames.has('build.gradle.kts')) {
      try {
        const gradleFile = fileNames.has('build.gradle.kts') ? 'build.gradle.kts' : 'build.gradle';
        const content = fs.readFileSync(path.join(dir, gradleFile), 'utf-8');
        if (content.includes('spring-boot') || content.includes('org.springframework.boot')) {
          const { profiles, configFiles, port } = scanSpringResources(dir);
          const hasGradlew = fileNames.has('gradlew.bat') || fileNames.has('gradlew');
          const command = hasGradlew ? '.\\gradlew.bat bootRun' : 'gradle bootRun';
          const key = `${path.resolve(dir).toLowerCase()}::${command.toLowerCase()}`;

          candidates.push({
            tempId: `scan-${idx++}`,
            name: path.basename(dir),
            type: 'spring',
            cwd: dir,
            command,
            port: port || 8080,
            springBuildTool: 'gradle',
            springProfiles: profiles,
            springConfigFiles: configFiles,
            envFiles,
            requiredRuntime: detectProjectRuntimeRequirement(dir, 'spring'),
            description: `Gradle Spring Boot${profiles.length ? ` · Profiles: ${profiles.join(', ')}` : ''}`,
            alreadyExists: existingKeys.has(key),
          });
        }
      } catch {
        // ignore
      }
    }

    // 3. Check Node.js package.json
    if (fileNames.has('package.json')) {
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf-8'));
        const scriptsObj: Record<string, string> = pkg.scripts || {};
        const scriptNames = Object.keys(scriptsObj);
        const preferredOrder = ['dev', 'start', 'serve', 'dev:server', 'dev:client', 'preview'];
        const chosenScript =
          preferredOrder.find((s) => scriptNames.includes(s)) || scriptNames[0];

        if (chosenScript) {
          const pm = detectNodePackageManager(dir);
          const command = pm === 'npm' ? `npm run ${chosenScript}` : `${pm} ${chosenScript}`;
          const scriptBody = scriptsObj[chosenScript] || '';
          const portMatch = scriptBody.match(/(?:--port|-p|PORT=)\s*(\d{2,5})/i);
          const guessedPort = portMatch
            ? Number(portMatch[1])
            : scriptBody.includes('vite')
              ? 5173
              : scriptBody.includes('next')
                ? 3000
                : undefined;

          const key = `${path.resolve(dir).toLowerCase()}::${command.toLowerCase()}`;
          candidates.push({
            tempId: `scan-${idx++}`,
            name: pkg.name || path.basename(dir),
            type: 'node',
            cwd: dir,
            command,
            port: guessedPort,
            springProfiles: [],
            springConfigFiles: [],
            envFiles,
            scripts: scriptNames,
            requiredRuntime: detectProjectRuntimeRequirement(dir, 'node'),
            description: `Node.js (${pm}) · scripts: ${scriptNames.slice(0, 5).join(', ')}`,
            alreadyExists: existingKeys.has(key),
          });
        }
      } catch {
        // ignore invalid package.json
      }
    }

    // Recurse into subdirectories
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
      walk(path.join(dir, entry.name), depth + 1);
    }
  };

  walk(normalizedRoot, 0);
  return candidates;
}

export async function openNativeFolderDialog(): Promise<string | null> {
  const customPicker = (globalThis as Record<string, unknown>).__servicedeckPickFolder as
    | (() => Promise<string | null>)
    | undefined;
  if (typeof customPicker === 'function') {
    return customPicker();
  }

  const psScript = `
Add-Type -AssemblyName System.Windows.Forms
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = '选择要扫描的项目根目录'
$dialog.ShowNewFolderButton = $false
$top = New-Object System.Windows.Forms.Form
$top.TopMost = $true
$top.MinimizeBox = $false
$top.MaximizeBox = $false
$result = $dialog.ShowDialog($top)
$top.Dispose()
if ($result -eq [System.Windows.Forms.DialogResult]::OK) {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  Write-Output $dialog.SelectedPath
}
`.trim();

  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-STA', '-Command', psScript],
      { timeout: 120000, windowsHide: true }
    );
    const selected = stdout.trim();
    return selected || null;
  } catch {
    return null;
  }
}

function collectSpringMainClasses(baseDir: string, limit = 12): Array<{ simple: string; fqn: string }> {
  const results: Array<{ simple: string; fqn: string }> = [];
  const seen = new Set<string>();
  let visited = 0;

  const walkSrc = (dir: string) => {
    if (visited >= 500 || results.length >= limit) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (visited >= 500 || results.length >= limit) break;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walkSrc(full);
      } else if (entry.isFile() && (entry.name.endsWith('.java') || entry.name.endsWith('.kt'))) {
        visited++;
        let content = '';
        try {
          content = fs.readFileSync(full, 'utf-8');
        } catch {
          continue;
        }
        if (
          !content.includes('@SpringBootApplication') &&
          !content.includes('SpringApplication.run(') &&
          !content.includes('runApplication<')
        ) {
          continue;
        }
        const pkg = content.match(/^\s*package\s+([a-zA-Z0-9_.]+)\s*;?/m)?.[1]?.trim() || '';
        const simple =
          content.match(/\bclass\s+([A-Za-z0-9_]+)/m)?.[1]?.trim() ||
          path.basename(entry.name, path.extname(entry.name));
        if (!simple) continue;
        const fqn = pkg ? `${pkg}.${simple}` : simple;
        if (!seen.has(fqn)) {
          seen.add(fqn);
          results.push({ simple, fqn });
        }
      }
    }
  };

  for (const sub of ['src/main/java', 'src/main/kotlin']) {
    const src = path.join(baseDir, sub);
    if (fs.existsSync(src)) walkSrc(src);
  }
  return results;
}

function extractGradleCustomTasks(buildText: string): string[] {
  const ignore = new Set([
    'clean', 'test', 'check', 'build', 'jar', 'bootjar', 'compilejava', 'compilekotlin',
    'processresources', 'javadoc', 'wrapper', 'assemble', 'classes', 'testclasses',
  ]);
  const out: string[] = [];
  const seen = new Set<string>();
  const regexes = [
    /tasks\.register(?:<[^>]+>)?\(\s*['"]([A-Za-z0-9_.-]+)['"]/g,
    /^\s*task\s+([A-Za-z0-9_.-]+)\s*(?:\(|\{)/gm,
    /val\s+([A-Za-z0-9_.-]+)\s+by\s+tasks\.registering/g,
  ];
  for (const re of regexes) {
    for (const m of buildText.matchAll(re)) {
      const name = m[1].trim();
      if (ignore.has(name.toLowerCase())) continue;
      if (!seen.has(name)) {
        seen.add(name);
        out.push(name);
      }
    }
  }
  return out;
}

function extractGradleSubmodules(settingsText: string): string[] {
  const mods: string[] = [];
  const seen = new Set<string>();
  for (const lineMatch of settingsText.matchAll(/^\s*include\b([^\r\n]+)/gm)) {
    for (const strMatch of lineMatch[1].matchAll(/['"]([^'"]+)['"]/g)) {
      const raw = strMatch[1].trim().replace(/^:/, '');
      if (raw && !seen.has(raw)) {
        seen.add(raw);
        mods.push(raw);
      }
    }
  }
  return mods;
}

function collectExecutableJars(dir: string, relPrefix: string): Array<{ name: string; rel: string }> {
  if (!fs.existsSync(dir)) return [];
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => {
        const l = name.toLowerCase();
        return (
          l.endsWith('.jar') &&
          !l.endsWith('-plain.jar') &&
          !l.endsWith('-sources.jar') &&
          !l.endsWith('-javadoc.jar') &&
          !l.endsWith('.original')
        );
      })
      .sort()
      .map((name) => ({ name, rel: `${relPrefix}/${name}` }));
  } catch {
    return [];
  }
}

export function inspectProjectLaunchOptions(dirStr: string): LaunchOption[] {
  if (!dirStr?.trim() || !fs.existsSync(dirStr)) return [];
  const options: LaunchOption[] = [];
  const seenCmds = new Set<string>();
  const pushOpt = (opt: LaunchOption) => {
    const key = opt.command.toLowerCase();
    if (!seenCmds.has(key)) {
      seenCmds.add(key);
      options.push(opt);
    }
  };

  const readIfExists = (p: string) => {
    try {
      return fs.existsSync(p) ? fs.readFileSync(p, 'utf-8') : '';
    } catch {
      return '';
    }
  };

  // 1. Gradle
  const gradleKts = path.join(dirStr, 'build.gradle.kts');
  const gradleGroovy = path.join(dirStr, 'build.gradle');
  const settingsKts = path.join(dirStr, 'settings.gradle.kts');
  const settingsGroovy = path.join(dirStr, 'settings.gradle');
  if (
    fs.existsSync(gradleKts) ||
    fs.existsSync(gradleGroovy) ||
    fs.existsSync(settingsKts) ||
    fs.existsSync(settingsGroovy)
  ) {
    const gCmd = fs.existsSync(path.join(dirStr, 'gradlew.bat')) ? '.\\gradlew.bat' : 'gradle';
    const rootBuild = readIfExists(gradleKts) || readIfExists(gradleGroovy);
    if (rootBuild.includes('org.springframework.boot') || rootBuild.includes('spring-boot')) {
      pushOpt({
        label: 'bootRun (默认)',
        command: `${gCmd} bootRun`,
        category: 'task',
        buildTool: 'gradle',
        description: 'Spring Boot 默认启动任务',
      });
    }
    if (
      rootBuild.includes("'application'") ||
      rootBuild.includes('"application"') ||
      rootBuild.includes('application {')
    ) {
      pushOpt({
        label: 'run (Application 插件)',
        command: `${gCmd} run`,
        category: 'task',
        buildTool: 'gradle',
        description: 'Gradle application 插件运行任务',
      });
    }
    for (const t of extractGradleCustomTasks(rootBuild)) {
      pushOpt({
        label: `Task · ${t}`,
        command: `${gCmd} ${t}`,
        category: 'task',
        buildTool: 'gradle',
        description: '来自 build.gradle 自定义任务',
      });
    }

    const settingsText = readIfExists(settingsKts) || readIfExists(settingsGroovy);
    for (const m of extractGradleSubmodules(settingsText)) {
      const gradlePath = `:${m.replace(/[/\\]/g, ':')}`;
      const modDir = path.join(dirStr, m.replace(/:/g, path.sep));
      const modBuild =
        readIfExists(path.join(modDir, 'build.gradle.kts')) ||
        readIfExists(path.join(modDir, 'build.gradle'));
      const modHasBoot =
        modBuild.includes('org.springframework.boot') ||
        modBuild.includes('spring-boot') ||
        modBuild.includes('bootRun');
      const modHasApp =
        modBuild.includes("'application'") ||
        modBuild.includes('"application"') ||
        modBuild.includes('application {');
      if (modHasBoot || collectSpringMainClasses(modDir, 1).length > 0) {
        pushOpt({
          label: `模块 · ${gradlePath}:bootRun`,
          command: `${gCmd} ${gradlePath}:bootRun`,
          category: 'module',
          buildTool: 'gradle',
          description: `子模块 ${m} 的 Spring Boot 启动`,
        });
      } else if (modHasApp) {
        pushOpt({
          label: `模块 · ${gradlePath}:run`,
          command: `${gCmd} ${gradlePath}:run`,
          category: 'module',
          buildTool: 'gradle',
          description: `子模块 ${m} 的 run 任务`,
        });
      }
      for (const t of extractGradleCustomTasks(modBuild)) {
        const tl = t.toLowerCase();
        if (tl.includes('run') || tl.includes('start') || tl.includes('boot') || tl.includes('serve')) {
          pushOpt({
            label: `模块任务 · ${gradlePath}:${t}`,
            command: `${gCmd} ${gradlePath}:${t}`,
            category: 'task',
            buildTool: 'gradle',
            description: `来自子模块 ${m}`,
          });
        }
      }
    }

    for (const { simple, fqn } of collectSpringMainClasses(dirStr, 12)) {
      pushOpt({
        label: `启动类 · ${simple}`,
        command: `${gCmd} bootRun -Pservicedeck.mainClass=${fqn}`,
        category: 'mainClass',
        buildTool: 'gradle',
        description: fqn,
      });
    }

    for (const j of collectExecutableJars(path.join(dirStr, 'build', 'libs'), 'build/libs')) {
      pushOpt({
        label: `JAR · ${j.name}`,
        command: `java -jar ${j.rel}`,
        category: 'jar',
        buildTool: 'jar',
        description: '直接运行已打包的可执行 JAR',
      });
    }
  }

  // 2. Maven
  const pomPath = path.join(dirStr, 'pom.xml');
  if (fs.existsSync(pomPath)) {
    const mCmd = fs.existsSync(path.join(dirStr, 'mvnw.cmd')) ? '.\\mvnw.cmd' : 'mvn';
    const pom = readIfExists(pomPath);
    if (pom.includes('spring-boot') || pom.includes('org.springframework.boot')) {
      pushOpt({
        label: 'spring-boot:run (默认)',
        command: `${mCmd} spring-boot:run`,
        category: 'task',
        buildTool: 'maven',
        description: 'Maven Spring Boot 默认启动',
      });
    }
    for (const mm of pom.matchAll(/<module>\s*([^<\s]+)\s*<\/module>/g)) {
      const m = mm[1].trim();
      if (m) {
        pushOpt({
          label: `模块 · ${m} (spring-boot:run)`,
          command: `${mCmd} -pl ${m} spring-boot:run`,
          category: 'module',
          buildTool: 'maven',
          description: '来自 pom.xml <modules>',
        });
      }
    }
    for (const { simple, fqn } of collectSpringMainClasses(dirStr, 12)) {
      pushOpt({
        label: `启动类 · ${simple}`,
        command: `${mCmd} spring-boot:run -Dspring-boot.run.main-class=${fqn}`,
        category: 'mainClass',
        buildTool: 'maven',
        description: fqn,
      });
    }
    for (const j of collectExecutableJars(path.join(dirStr, 'target'), 'target')) {
      pushOpt({
        label: `JAR · ${j.name}`,
        command: `java -jar ${j.rel}`,
        category: 'jar',
        buildTool: 'jar',
        description: '直接运行 target 目录下的可执行 JAR',
      });
    }
  }

  // 3. Node.js
  const pkgPath = path.join(dirStr, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as { scripts?: Record<string, string> };
      const pm = detectNodePackageManager(dirStr);
      for (const [k, v] of Object.entries(pkg.scripts || {})) {
        const cmd = pm === 'yarn' ? `yarn ${k}` : pm === 'pnpm' ? `pnpm ${k}` : `npm run ${k}`;
        pushOpt({
          label: `script · ${k}`,
          command: cmd,
          category: 'script',
          description: v,
        });
      }
    } catch {
      // ignore
    }
  }

  return options;
}
