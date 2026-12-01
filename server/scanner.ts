import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ScannedServiceCandidate, ServiceConfig } from '../shared/types.js';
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
      if (!port) {
        try {
          const text = fs.readFileSync(path.join(resourcesDir, file), 'utf-8');
          const foundPort = extractPortFromYmlOrProps(text);
          if (foundPort) port = foundPort;
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
  }

  return {
    profiles: Array.from(profiles),
    configFiles,
    port,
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
