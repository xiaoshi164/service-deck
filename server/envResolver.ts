import fs from 'node:fs';
import path from 'node:path';
import type {
  AppConfig,
  EnvPreset,
  LoadedEnvFileInfo,
  ResolvedEnvEntry,
  ResolvedEnvPreview,
  RuntimeInstall,
  ServiceConfig,
} from '../shared/types.js';
import { matchBestRuntime } from './runtimeManager.js';

export function parseDotEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = content.split(/\r?\n/);
  for (const rawLine of lines) {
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
      val = val.replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\t/g, '\t');
    } else {
      // Strip inline comment if preceded by space
      const commentIdx = val.indexOf(' #');
      if (commentIdx !== -1) {
        val = val.slice(0, commentIdx).trim();
      }
    }
    if (key) {
      result[key] = val;
    }
  }
  return result;
}

export function readEnvFileSafe(cwd: string, filePath: string): {
  info: LoadedEnvFileInfo;
  vars: Record<string, string>;
} {
  const resolvedPath = path.isAbsolute(filePath) ? filePath : path.resolve(cwd, filePath);
  try {
    if (fs.existsSync(resolvedPath) && fs.statSync(resolvedPath).isFile()) {
      const content = fs.readFileSync(resolvedPath, 'utf-8');
      const vars = parseDotEnv(content);
      return {
        info: {
          path: filePath,
          resolvedPath,
          exists: true,
          count: Object.keys(vars).length,
        },
        vars,
      };
    }
  } catch {
    // ignore unreadable file
  }
  return {
    info: {
      path: filePath,
      resolvedPath,
      exists: false,
      count: 0,
    },
    vars: {},
  };
}

export function resolveServiceExecution(
  service: ServiceConfig,
  config: AppConfig,
  presetIdOverride?: string,
  presetNameOverride?: string,
  allRuntimes: RuntimeInstall[] = []
): {
  preview: ResolvedEnvPreview;
  spawnEnv: NodeJS.ProcessEnv;
  preset?: EnvPreset;
} {
  let preset: EnvPreset | undefined;
  if (presetIdOverride) {
    preset = service.presets.find((p) => p.id === presetIdOverride);
  } else if (presetNameOverride) {
    preset = service.presets.find(
      (p) => p.name.toLowerCase() === presetNameOverride.toLowerCase()
    );
  }
  if (!preset && service.activePresetId) {
    preset = service.presets.find((p) => p.id === service.activePresetId);
  }

  const groupMap = new Map(config.envGroups.map((g) => [g.id, g]));
  const mergedMap = new Map<string, ResolvedEnvEntry>();
  const loadedFiles: LoadedEnvFileInfo[] = [];

  const setVar = (key: string, value: string, source: string) => {
    const trimmed = key.trim();
    if (!trimmed) return;
    mergedMap.set(trimmed, { key: trimmed, value, source });
  };

  // 1. Service base global env groups
  for (const gid of service.envGroupIds || []) {
    const group = groupMap.get(gid);
    if (!group) continue;
    for (const v of group.vars) {
      if (v.enabled === false) continue;
      setVar(v.key, v.value, `全局组: ${group.name}`);
    }
  }

  // 2. Service base vars
  for (const v of service.vars || []) {
    if (v.enabled === false) continue;
    setVar(v.key, v.value, '服务基础配置');
  }

  // 3. Preset env groups
  if (preset?.envGroupIds) {
    for (const gid of preset.envGroupIds) {
      const group = groupMap.get(gid);
      if (!group) continue;
      for (const v of group.vars) {
        if (v.enabled === false) continue;
        setVar(v.key, v.value, `环境[${preset.name}] · 全局组: ${group.name}`);
      }
    }
  }

  // 4. Preset .env files
  if (preset?.envFiles) {
    for (const ef of preset.envFiles) {
      if (!ef.trim()) continue;
      const { info, vars } = readEnvFileSafe(service.cwd, ef.trim());
      loadedFiles.push(info);
      for (const [k, val] of Object.entries(vars)) {
        setVar(k, val, `文件: ${ef.trim()}`);
      }
    }
  }

  // 5. Preset override vars
  if (preset?.vars) {
    for (const v of preset.vars) {
      if (v.enabled === false) continue;
      setVar(v.key, v.value, `环境覆盖: ${preset.name}`);
    }
  }

  // Effective port & Spring profile
  const effectivePort = preset?.port ?? service.port;
  const springProfile = preset?.springProfile?.trim() || undefined;

  if (effectivePort) {
    if (service.type === 'node' && !mergedMap.has('PORT')) {
      setVar('PORT', String(effectivePort), '端口配置');
    }
  }

  if (service.type === 'spring') {
    setVar('SPRING_OUTPUT_ANSI_ENABLED', 'ALWAYS', '内置日志彩色支持');
    if (springProfile) {
      setVar('SPRING_PROFILES_ACTIVE', springProfile, `Spring Profile (${springProfile})`);
    }
    if (effectivePort) {
      setVar('SERVER_PORT', String(effectivePort), '端口配置');
    }
  } else {
    if (!mergedMap.has('FORCE_COLOR')) {
      setVar('FORCE_COLOR', '1', '内置日志彩色支持');
    }
  }

  if (preset?.name && !mergedMap.has('APP_ENV')) {
    setVar('APP_ENV', preset.name, `预设环境: ${preset.name}`);
  }

  // Resolve bound / auto-matched runtimes (JDK / Node / Maven / Gradle) before building command
  const resolvedRuntimes: {
    java?: RuntimeInstall;
    node?: RuntimeInstall;
    maven?: RuntimeInstall;
    gradle?: RuntimeInstall;
  } = {};
  const pathPrefixes: string[] = [];

  const detectedTool = detectSpringTool(service.command);
  const effectiveSpringTool =
    detectedTool !== 'custom' ? detectedTool : service.springBuildTool || 'custom';
  const cmdLower = service.command.toLowerCase();

  if (
    service.type === 'spring' ||
    service.javaRuntimeId ||
    service.mavenRuntimeId ||
    service.gradleRuntimeId
  ) {
    if (service.type === 'spring' || service.javaRuntimeId) {
      const javaRt = matchBestRuntime(
        allRuntimes,
        'java',
        service.javaRuntimeId,
        service.requiredRuntime?.kind === 'java' ? service.requiredRuntime.major : undefined
      );
      if (javaRt) {
        resolvedRuntimes.java = javaRt;
        setVar('JAVA_HOME', javaRt.homeDir, `运行环境: ${javaRt.name}`);
        pathPrefixes.push(path.join(javaRt.homeDir, 'bin'));
      }
    }

    const needsMaven =
      (effectiveSpringTool === 'maven' && !cmdLower.includes('mvnw')) ||
      !!service.mavenRuntimeId;
    if (needsMaven) {
      const mvnRt = matchBestRuntime(allRuntimes, 'maven', service.mavenRuntimeId);
      if (mvnRt) {
        resolvedRuntimes.maven = mvnRt;
        setVar('MAVEN_HOME', mvnRt.homeDir, `运行环境: ${mvnRt.name}`);
        pathPrefixes.push(path.join(mvnRt.homeDir, 'bin'));
      }
    }

    const needsGradle =
      (effectiveSpringTool === 'gradle' && !cmdLower.includes('gradlew')) ||
      !!service.gradleRuntimeId;
    if (needsGradle) {
      const gradleRt = matchBestRuntime(allRuntimes, 'gradle', service.gradleRuntimeId);
      if (gradleRt) {
        resolvedRuntimes.gradle = gradleRt;
        setVar('GRADLE_HOME', gradleRt.homeDir, `运行环境: ${gradleRt.name}`);
        pathPrefixes.push(path.join(gradleRt.homeDir, 'bin'));
      }
    }
  }

  if (service.type === 'node' || service.nodeRuntimeId) {
    const nodeRt = matchBestRuntime(
      allRuntimes,
      'node',
      service.nodeRuntimeId,
      service.requiredRuntime?.kind === 'node' ? service.requiredRuntime.major : undefined
    );
    if (nodeRt) {
      resolvedRuntimes.node = nodeRt;
      pathPrefixes.push(nodeRt.homeDir);
    }
  }

  // Build final command string (replace wrapper when user explicitly binds a local Maven/Gradle version)
  const explicitMaven = Boolean(
    service.mavenRuntimeId &&
      service.mavenRuntimeId !== 'auto' &&
      service.mavenRuntimeId !== 'system'
  );
  const explicitGradle = Boolean(
    service.gradleRuntimeId &&
      service.gradleRuntimeId !== 'auto' &&
      service.gradleRuntimeId !== 'system'
  );

  let baseCommand = service.command.trim();
  if (explicitMaven && resolvedRuntimes.maven) {
    baseCommand = replaceLeadingWrapper(
      baseCommand,
      ['.\\mvnw.cmd', './mvnw.cmd', 'mvnw.cmd', '.\\mvnw', './mvnw', 'mvnw'],
      resolvedRuntimes.maven.executablePath
    );
  }
  if (explicitGradle && resolvedRuntimes.gradle) {
    baseCommand = replaceLeadingWrapper(
      baseCommand,
      ['.\\gradlew.bat', './gradlew.bat', 'gradlew.bat', '.\\gradlew', './gradlew', 'gradlew'],
      resolvedRuntimes.gradle.executablePath
    );
  }

  const parts: string[] = [baseCommand];
  if (service.args?.trim()) {
    parts.push(service.args.trim());
  }

  const combinedJvmArgs = [service.jvmArgs?.trim(), preset?.jvmArgs?.trim()]
    .filter(Boolean)
    .join(' ');

  if (service.type === 'spring') {
    // Prioritize actual command syntax to prevent Maven/Gradle flag mismatch
    const detected = detectSpringTool(service.command);
    const tool = detected !== 'custom' ? detected : service.springBuildTool || 'custom';
    if (tool === 'jar') {
      // Inject JVM args before -jar if present
      const fullCmd = parts.join(' ');
      const jvmWithEncoding = `-Dfile.encoding=UTF-8 ${combinedJvmArgs}`.trim();
      const jarIdx = fullCmd.indexOf(' -jar ');
      let rebuilt = fullCmd;
      if (jarIdx !== -1 && jvmWithEncoding) {
        rebuilt = `${fullCmd.slice(0, jarIdx)} ${jvmWithEncoding}${fullCmd.slice(jarIdx)}`;
      }
      const springArgs: string[] = [];
      if (springProfile && !rebuilt.includes('spring.profiles.active')) {
        springArgs.push(`--spring.profiles.active=${springProfile}`);
      }
      if (effectivePort && !rebuilt.includes('server.port')) {
        springArgs.push(`--server.port=${effectivePort}`);
      }
      if (preset?.extraArgs?.trim()) {
        springArgs.push(preset.extraArgs.trim());
      }
      parts.length = 0;
      parts.push([rebuilt, ...springArgs].filter(Boolean).join(' '));
    } else if (tool === 'maven') {
      const jvmWithEncoding = `-Dfile.encoding=UTF-8 ${combinedJvmArgs}`.trim();
      const joined = parts.join(' ');
      if (jvmWithEncoding && !joined.includes('spring-boot.run.jvmArguments')) {
        parts.push(`"-Dspring-boot.run.jvmArguments=${jvmWithEncoding}"`);
      }
      if (springProfile && !joined.includes('spring-boot.run.profiles')) {
        parts.push(`-Dspring-boot.run.profiles=${springProfile}`);
      }
      if (
        effectivePort &&
        !joined.includes('spring-boot.run.arguments') &&
        !joined.includes('server.port')
      ) {
        parts.push(`"-Dspring-boot.run.arguments=--server.port=${effectivePort}"`);
      }
      if (preset?.extraArgs?.trim()) {
        parts.push(preset.extraArgs.trim());
      }
    } else if (tool === 'gradle') {
      const joined = parts.join(' ');
      const explicitJava = Boolean(
        service.javaRuntimeId &&
          service.javaRuntimeId !== 'auto' &&
          service.javaRuntimeId !== 'system'
      );
      if (resolvedRuntimes.java) {
        if (!joined.includes('org.gradle.java.home')) {
          parts.push(`"-Dorg.gradle.java.home=${resolvedRuntimes.java.homeDir}"`);
        }
        if (!joined.includes('org.gradle.java.installations.paths')) {
          parts.push(`"-Porg.gradle.java.installations.paths=${resolvedRuntimes.java.homeDir}"`);
        }
        if (explicitJava && !joined.includes('org.gradle.java.installations.auto-detect')) {
          parts.push('-Porg.gradle.java.installations.auto-detect=false');
        }
      }
      const bootArgs: string[] = [];
      if (springProfile && !joined.includes('spring.profiles.active')) {
        bootArgs.push(`--spring.profiles.active=${springProfile}`);
      }
      if (effectivePort && !joined.includes('server.port')) {
        bootArgs.push(`--server.port=${effectivePort}`);
      }
      if (bootArgs.length > 0 && !joined.includes('--args=')) {
        parts.push(`--args="${bootArgs.join(' ')}"`);
      }
      if (preset?.extraArgs?.trim()) {
        parts.push(preset.extraArgs.trim());
      }
    } else {
      if (preset?.extraArgs?.trim()) {
        parts.push(preset.extraArgs.trim());
      }
    }
  } else {
    if (preset?.extraArgs?.trim()) {
      parts.push(preset.extraArgs.trim());
    }
  }

  const finalCommand = parts.join(' ').trim();

  const envEntries = Array.from(mergedMap.values());

  const setEnvCaseInsensitive = (envObj: NodeJS.ProcessEnv, key: string, value: string) => {
    const lower = key.toLowerCase();
    for (const existingKey of Object.keys(envObj)) {
      if (existingKey.toLowerCase() === lower) {
        delete envObj[existingKey];
      }
    }
    envObj[key] = value;
  };

  const spawnEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const entry of envEntries) {
    setEnvCaseInsensitive(spawnEnv, entry.key, entry.value);
  }

  if (pathPrefixes.length > 0) {
    const existingPathKey = Object.keys(spawnEnv).find((k) => k.toLowerCase() === 'path');
    const currentPath = (existingPathKey ? spawnEnv[existingPathKey] : '') || '';
    const newPath = [...pathPrefixes, currentPath].filter(Boolean).join(path.delimiter);
    setEnvCaseInsensitive(spawnEnv, 'PATH', newPath);
  }

  return {
    preview: {
      command: finalCommand,
      cwd: service.cwd,
      port: effectivePort,
      springProfile,
      presetName: preset?.name,
      resolvedRuntimes,
      envEntries,
      loadedFiles,
    },
    spawnEnv,
    preset,
  };
}

function detectSpringTool(command: string): 'maven' | 'gradle' | 'jar' | 'custom' {
  const c = command.toLowerCase();
  if (c.includes('mvn') || c.includes('mvnw')) return 'maven';
  if (c.includes('gradle') || c.includes('gradlew')) return 'gradle';
  if (c.includes('-jar')) return 'jar';
  return 'custom';
}

function replaceLeadingWrapper(command: string, prefixes: string[], replacementExe: string): string {
  const trimmed = command.trim();
  const lower = trimmed.toLowerCase();
  for (const p of prefixes) {
    if (lower === p) return `"${replacementExe}"`;
    if (lower.startsWith(p)) {
      const rest = trimmed.slice(p.length);
      if (/^\s/.test(rest)) {
        return `"${replacementExe}"${rest}`;
      }
    }
  }
  return trimmed;
}
