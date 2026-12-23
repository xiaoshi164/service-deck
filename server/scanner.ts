import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';
import type {
  LaunchOption,
  ScannedServiceCandidate,
  ServiceConfig,
  UniAppServiceConfig,
} from '../shared/types.js';
import {
  analyzeFrontendProject,
  deduplicateCandidatePorts,
  detectNodePackageManager,
  formatNodeScriptCommand,
} from './frontendProjectAnalyzer.js';
import { detectProjectRuntimeRequirement } from './runtimeManager.js';
import {
  UNIAPP_CMD_PREFIX,
  UNIAPP_MP_READY_PATTERN,
  detectUniAppProject,
} from './uniapp.js';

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

export interface InspectedProjectEnvironments {
  springProfiles: string[];
  envFiles: string[];
  port?: number;
  portExplicit?: boolean;
  basePath?: string;
  entryUrl?: string;
  recommendedCommand?: string;
  framework?: string;
  uniapp?: UniAppServiceConfig;
  readyPattern?: string;
}

export function inspectProjectEnvironments(
  dirStr: string,
  command?: string,
  linux = false
): InspectedProjectEnvironments {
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
  let portExplicit = port !== undefined;
  let envFiles = scanEnvFiles(targetDir);
  if (envFiles.length === 0 && targetDir !== dirStr) {
    envFiles = scanEnvFiles(dirStr);
  }

  let nodeMeta = analyzeFrontendProject(targetDir, command, linux);
  if (!nodeMeta.hasPackageJson && targetDir !== dirStr) {
    nodeMeta = analyzeFrontendProject(dirStr, command, linux);
  }
  if (!port && nodeMeta.port) {
    port = nodeMeta.port;
    portExplicit = nodeMeta.portExplicit;
  }

  const uniappDetected = !linux ? detectUniAppProject(targetDir) || detectUniAppProject(dirStr) : null;
  let uniapp: UniAppServiceConfig | undefined;
  let readyPattern: string | undefined;
  let recommendedCommand = nodeMeta.recommendedCommand;
  let framework: string | undefined = nodeMeta.hasPackageJson ? nodeMeta.framework : undefined;

  if (uniappDetected) {
    framework = uniappDetected.frameworkLabel;
    uniapp = {
      projectKind: uniappDetected.projectKind,
      vueVersion: uniappDetected.vueVersion,
      platform: uniappDetected.recommendedPlatform,
      outputDir: uniappDetected.outputDir,
      autoOpenWeChatDevTools: uniappDetected.recommendedPlatform === 'mp-weixin',
    };
    if (uniappDetected.projectKind === 'hbuilderx') {
      const vueFlag = uniappDetected.vueVersion === '2' ? ' vue2' : '';
      recommendedCommand = `${UNIAPP_CMD_PREFIX} mp-weixin${vueFlag}`;
      port = undefined;
      portExplicit = false;
      readyPattern = UNIAPP_MP_READY_PATTERN;
    } else if (uniappDetected.projectKind === 'cli' && uniappDetected.hasMpWeixinScript) {
      const pm = detectNodePackageManager(dirStr);
      recommendedCommand = formatNodeScriptCommand(
        pm,
        uniappDetected.mpWeixinScriptName || 'dev:mp-weixin',
        linux
      );
      port = undefined;
      portExplicit = false;
      readyPattern = UNIAPP_MP_READY_PATTERN;
    } else if (uniappDetected.projectKind === 'native-mp') {
      recommendedCommand = `${UNIAPP_CMD_PREFIX} native-mp`;
      port = undefined;
      portExplicit = false;
      readyPattern = UNIAPP_MP_READY_PATTERN;
    }
  }

  return {
    springProfiles,
    envFiles,
    port,
    portExplicit,
    basePath: nodeMeta.basePath,
    entryUrl: nodeMeta.entryUrl,
    recommendedCommand,
    framework,
    uniapp,
    readyPattern,
  };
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
            portExplicit: Boolean(port),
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
            portExplicit: Boolean(port),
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
        const analyzed = analyzeFrontendProject(dir);
        if (analyzed.hasPackageJson && analyzed.chosenScript && analyzed.recommendedCommand) {
          const command = analyzed.recommendedCommand;
          const key = `${path.resolve(dir).toLowerCase()}::${command.toLowerCase()}`;
          const fwLabel =
            analyzed.framework !== 'node'
              ? `${analyzed.framework} (${analyzed.packageManager})`
              : `Node.js (${analyzed.packageManager})`;
          const baseSuffix =
            analyzed.basePath && analyzed.basePath !== '/'
              ? ` · publicPath: ${analyzed.basePath}`
              : '';
          candidates.push({
            tempId: `scan-${idx++}`,
            name: analyzed.packageName || path.basename(dir),
            type: 'node',
            cwd: dir,
            command,
            port: analyzed.port,
            portExplicit: analyzed.portExplicit,
            basePath: analyzed.basePath,
            entryUrl: analyzed.entryUrl,
            framework: analyzed.framework,
            springProfiles: [],
            springConfigFiles: [],
            envFiles,
            scripts: analyzed.scripts,
            requiredRuntime: detectProjectRuntimeRequirement(dir, 'node'),
            description: `${fwLabel}${baseSuffix} · scripts: ${analyzed.scripts.slice(0, 5).join(', ')}`,
            alreadyExists: existingKeys.has(key),
          });
        }
      } catch {
        // ignore invalid package.json
      }
    }

    // 3.5 HBuilderX uni-app project (manifest.json + pages.json without CLI package scripts)
    const uniappDetected = detectUniAppProject(dir);
    if (uniappDetected?.projectKind === 'hbuilderx') {
      const vueFlag = uniappDetected.vueVersion === '2' ? ' vue2' : '';
      const command = `${UNIAPP_CMD_PREFIX} mp-weixin${vueFlag}`;
      const key = `${path.resolve(dir).toLowerCase()}::${command.toLowerCase()}`;
      candidates.push({
        tempId: `scan-${idx++}`,
        name: uniappDetected.appName || path.basename(dir),
        type: 'node',
        cwd: dir,
        command,
        framework: uniappDetected.frameworkLabel,
        uniapp: {
          projectKind: 'hbuilderx',
          vueVersion: uniappDetected.vueVersion,
          platform: 'mp-weixin',
          outputDir: uniappDetected.outputDir,
          autoOpenWeChatDevTools: true,
        },
        springProfiles: [],
        springConfigFiles: [],
        envFiles,
        description: `${uniappDetected.frameworkLabel} · 微信小程序实时编译（独立内核，免装 HBuilderX）`,
        alreadyExists: existingKeys.has(key),
      });
    }

    // Recurse into subdirectories
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
      walk(path.join(dir, entry.name), depth + 1);
    }
  };

  walk(normalizedRoot, 0);
  return deduplicateCandidatePorts(candidates, existingServices);
}

export async function openNativeFolderDialog(initialPath?: string): Promise<string | null> {
  const customPicker = (globalThis as Record<string, unknown>).__servicedeckPickFolder as
    | ((initialPath?: string) => Promise<string | null>)
    | undefined;
  if (typeof customPicker === 'function') {
    return customPicker(initialPath);
  }

  const psScript = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$selected = $null
try {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class ServiceDeckFolderPicker {
  [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
  private class FileOpenDialog {}

  [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IFileDialog {
    [PreserveSig] int Show(IntPtr parent);
    void SetFileTypes();
    void SetFileTypeIndex();
    void GetFileTypeIndex();
    void Advise();
    void Unadvise();
    void SetOptions(uint fos);
    void GetOptions(out uint fos);
    void SetDefaultFolder(IShellItem psi);
    void SetFolder(IShellItem psi);
    void GetFolder(out IShellItem ppsi);
    void GetCurrentSelection(out IShellItem ppsi);
    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
    void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
    void SetOkButtonLabel();
    void SetFileNameLabel();
    void GetResult(out IShellItem ppsi);
    void AddPlace();
    void SetDefaultExtension();
    void Close();
    void SetClientGuid();
    void ClearClientData();
    void SetFilter();
  }

  [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IShellItem {
    void BindToHandler();
    void GetParent();
    void GetDisplayName(uint sigdnName, [MarshalAs(UnmanagedType.LPWStr)] out string ppszName);
    void GetAttributes();
    void Compare();
  }

  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = true)]
  private static extern int SHCreateItemFromParsingName(string pszPath, IntPtr pbc, [MarshalAs(UnmanagedType.LPStruct)] Guid riid, out IShellItem ppv);

  [DllImport("user32.dll")]
  private static extern IntPtr GetForegroundWindow();

  public static string Pick(string title, string initialPath) {
    var dialog = (IFileDialog)new FileOpenDialog();
    try {
      uint options;
      dialog.GetOptions(out options);
      dialog.SetOptions(options | 0x00000020u | 0x00000040u | 0x00000800u);
      if (!string.IsNullOrEmpty(title)) dialog.SetTitle(title);
      if (!string.IsNullOrEmpty(initialPath)) {
        IShellItem folder;
        if (SHCreateItemFromParsingName(initialPath, IntPtr.Zero, typeof(IShellItem).GUID, out folder) == 0 && folder != null) {
          dialog.SetFolder(folder);
          dialog.SetDefaultFolder(folder);
          Marshal.ReleaseComObject(folder);
        }
      }
      int hr = dialog.Show(GetForegroundWindow());
      if (hr != 0) return null;
      IShellItem item;
      dialog.GetResult(out item);
      if (item == null) return null;
      try {
        string path;
        item.GetDisplayName(0x80058000u, out path);
        return path;
      } finally {
        Marshal.ReleaseComObject(item);
      }
    } finally {
      Marshal.ReleaseComObject(dialog);
    }
  }
}
'@
  $selected = [ServiceDeckFolderPicker]::Pick('选择要扫描的项目根目录', $env:SERVICEDECK_PICKER_START)
} catch {
  Add-Type -AssemblyName System.Windows.Forms
  $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
  $dialog.Description = '选择要扫描的项目根目录'
  $dialog.ShowNewFolderButton = $false
  if ($env:SERVICEDECK_PICKER_START) { $dialog.SelectedPath = $env:SERVICEDECK_PICKER_START }
  $top = New-Object System.Windows.Forms.Form
  $top.TopMost = $true
  $top.MinimizeBox = $false
  $top.MaximizeBox = $false
  $result = $dialog.ShowDialog($top)
  $top.Dispose()
  if ($result -eq [System.Windows.Forms.DialogResult]::OK) {
    $selected = $dialog.SelectedPath
  }
}
if ($selected) {
  Write-Output $selected
}
`.trim();

  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  if (initialPath) {
    childEnv.SERVICEDECK_PICKER_START = initialPath;
  } else {
    delete childEnv.SERVICEDECK_PICKER_START;
  }

  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-STA', '-Command', psScript],
      {
        timeout: 120000,
        windowsHide: true,
        env: childEnv,
      }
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

export function inspectProjectLaunchOptions(dirStr: string, linux = false): LaunchOption[] {
  if (!dirStr?.trim() || !fs.existsSync(dirStr)) return [];
  const options: LaunchOption[] = [];
  const seenCmds = new Set<string>();
  const shellArg = (value: string) =>
    linux && !/^[\w./:@+-]+$/.test(value) ? "'" + value.replaceAll("'", "'\\''") + "'" : value;
  const pushOpt = (opt: LaunchOption) => {
    const key = linux ? opt.command : opt.command.toLowerCase();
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
    const wrapper = linux ? 'gradlew' : 'gradlew.bat';
    const gCmd = fs.existsSync(path.join(dirStr, wrapper)) ? (linux ? './gradlew' : '.\\gradlew.bat') : 'gradle';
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
        command: `${gCmd} ${shellArg(t)}`,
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
          command: `${gCmd} ${shellArg(gradlePath + ':bootRun')}`,
          category: 'module',
          buildTool: 'gradle',
          description: `子模块 ${m} 的 Spring Boot 启动`,
        });
      } else if (modHasApp) {
        pushOpt({
          label: `模块 · ${gradlePath}:run`,
          command: `${gCmd} ${shellArg(gradlePath + ':run')}`,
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
            command: `${gCmd} ${shellArg(gradlePath + ':' + t)}`,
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
        command: `java -jar ${shellArg(j.rel)}`,
        category: 'jar',
        buildTool: 'jar',
        description: '直接运行已打包的可执行 JAR',
      });
    }
  }

  // 2. Maven
  const pomPath = path.join(dirStr, 'pom.xml');
  if (fs.existsSync(pomPath)) {
    const wrapper = linux ? 'mvnw' : 'mvnw.cmd';
    const mCmd = fs.existsSync(path.join(dirStr, wrapper)) ? (linux ? './mvnw' : '.\\mvnw.cmd') : 'mvn';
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
          command: `${mCmd} -pl ${shellArg(m)} spring-boot:run`,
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
        command: `java -jar ${shellArg(j.rel)}`,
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
      const scripts = pkg.scripts || {};
      const pm = detectNodePackageManager(dirStr);
      const analyzed = analyzeFrontendProject(dirStr, undefined, linux);
      const entries = Object.entries(scripts);
      if (analyzed.chosenScript && Object.prototype.hasOwnProperty.call(scripts, analyzed.chosenScript)) {
        entries.sort(([a], [b]) =>
          a === analyzed.chosenScript ? -1 : b === analyzed.chosenScript ? 1 : 0
        );
      }
      for (const [k, v] of entries) {
        const cmd = formatNodeScriptCommand(pm, k, linux);
        pushOpt({
          label: k === analyzed.chosenScript ? `script · ${k} (推荐)` : `script · ${k}`,
          command: cmd,
          category: 'script',
          description: v,
        });
      }
    } catch {
      // ignore
    }
  }

  // 3.5. HBuilderX / uni-app launch options
  if (!linux) {
    const uniappDetected = detectUniAppProject(dirStr);
    if (uniappDetected?.projectKind === 'hbuilderx') {
      const vLabel = uniappDetected.vueVersion === '2' ? 'Vue 2' : 'Vue 3';
      const vueFlag = uniappDetected.vueVersion === '2' ? ' vue2' : '';
      pushOpt({
        label: `uni-app (${vLabel}) · 微信小程序 (推荐)`,
        command: `${UNIAPP_CMD_PREFIX} mp-weixin${vueFlag}`,
        category: 'script',
        description: `使用独立内核编译到 ${uniappDetected.outputDir} 并自动拉起微信开发者工具（免装 HBuilderX）`,
      });
      pushOpt({
        label: `uni-app (${vLabel}) · H5 浏览器`,
        command: `${UNIAPP_CMD_PREFIX} h5${vueFlag}`,
        category: 'script',
        description: '使用独立内核启动 H5 开发预览服务器（免装 HBuilderX）',
      });
    } else if (uniappDetected?.projectKind === 'native-mp') {
      pushOpt({
        label: '原生微信小程序 · 启动并打开微信开发者工具 (推荐)',
        command: `${UNIAPP_CMD_PREFIX} native-mp`,
        category: 'script',
        description: '直接托管并在启动就绪后自动拉起微信开发者工具打开当前项目目录',
      });
    }
  }

  return options;
}

export interface ProjectInspectionResult {
  options: LaunchOption[];
  springProfiles: string[];
  envFiles: string[];
  port?: number;
  portExplicit?: boolean;
  basePath?: string;
  entryUrl?: string;
  recommendedCommand?: string;
  framework?: string;
  uniapp?: UniAppServiceConfig;
  readyPattern?: string;
}

function emptyInspectionResult(): ProjectInspectionResult {
  return { options: [], springProfiles: [], envFiles: [] };
}

/**
 * Offload slow UNC / WSL 9P filesystem scans to a worker thread so the HTTP/WS
 * event loop stays responsive when scanning large directories over `\\wsl.localhost\`.
 */
export async function inspectProjectAsync(
  dirStr: string,
  command?: string,
  linux = false,
  includeLaunchOptions = true,
  timeoutMs = 15_000,
): Promise<ProjectInspectionResult> {
  const runSync = (): ProjectInspectionResult => {
    const options = includeLaunchOptions ? inspectProjectLaunchOptions(dirStr, linux) : [];
    const env = inspectProjectEnvironments(dirStr, command, linux);
    return { options, ...env };
  };

  if (!linux && !dirStr.startsWith('\\\\')) {
    return runSync();
  }

  const moduleUrl = import.meta.url;
  if (
    !moduleUrl.endsWith('.js') &&
    !moduleUrl.endsWith('.mjs') &&
    !moduleUrl.endsWith('.ts') &&
    !moduleUrl.endsWith('.mts')
  ) {
    return runSync();
  }

  return new Promise<ProjectInspectionResult>((resolve) => {
    const workerCode = `
      import { parentPort, workerData } from 'node:worker_threads';
      let mod;
      try {
        mod = await import(workerData.moduleUrl);
      } catch {
        parentPort.postMessage({ __loadError: true });
        process.exit(0);
      }
      try {
        const options = workerData.includeLaunchOptions
          ? mod.inspectProjectLaunchOptions(workerData.dirStr, workerData.linux)
          : [];
        const env = mod.inspectProjectEnvironments(workerData.dirStr, workerData.command, workerData.linux);
        parentPort.postMessage({ options, ...env });
      } catch {
        parentPort.postMessage({ options: [], springProfiles: [], envFiles: [] });
      }
    `;
    let settled = false;
    let timedOut = false;
    const finish = (result: ProjectInspectionResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    try {
      const worker = new Worker(workerCode, {
        eval: true,
        workerData: { moduleUrl, dirStr, command, linux, includeLaunchOptions },
      });
      const timer = setTimeout(() => {
        timedOut = true;
        void worker.terminate();
        finish(emptyInspectionResult());
      }, Math.max(1, timeoutMs));
      worker.once('message', (msg: ProjectInspectionResult | { __loadError: true }) => {
        clearTimeout(timer);
        if ('__loadError' in msg && msg.__loadError) {
          finish(runSync());
          return;
        }
        finish(msg as ProjectInspectionResult);
      });
      worker.once('error', () => {
        clearTimeout(timer);
        finish(timedOut ? emptyInspectionResult() : runSync());
      });
      worker.once('exit', (code) => {
        clearTimeout(timer);
        if (!settled && code !== 0) {
          finish(timedOut ? emptyInspectionResult() : runSync());
        }
      });
    } catch {
      finish(runSync());
    }
  });
}
