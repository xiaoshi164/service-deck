import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type {
  AppConfig,
  RuntimeCatalogItem,
  RuntimeDownloadTask,
  RuntimeInstall,
  RuntimeKind,
  RuntimeRequirement,
  ServiceType,
} from '../shared/types.js';
import { DATA_DIR } from './storage.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_RUNTIME_STORAGE_DIR = path.join(DATA_DIR, 'runtimes');

export const RUNTIME_CATALOG: RuntimeCatalogItem[] = [
  {
    id: 'jdk-8',
    kind: 'java',
    label: 'Eclipse Temurin JDK 8 (LTS)',
    version: '8',
    major: 8,
    description: '经典 Java 8 LTS，兼容 Spring Boot 2.x 与传统企业项目',
    urls: [
      'tuna-adoptium://8',
      'https://api.adoptium.net/v3/binary/latest/8/ga/windows/x64/jdk/hotspot/normal/eclipse',
    ],
  },
  {
    id: 'jdk-11',
    kind: 'java',
    label: 'Eclipse Temurin JDK 11 (LTS)',
    version: '11',
    major: 11,
    description: 'Java 11 LTS，适合 Spring Boot 2.x 过渡项目',
    urls: [
      'tuna-adoptium://11',
      'https://api.adoptium.net/v3/binary/latest/11/ga/windows/x64/jdk/hotspot/normal/eclipse',
    ],
  },
  {
    id: 'jdk-17',
    kind: 'java',
    label: 'Eclipse Temurin JDK 17 (LTS)',
    version: '17',
    major: 17,
    description: 'Java 17 LTS，Spring Boot 3.x 官方最低要求版本',
    urls: [
      'tuna-adoptium://17',
      'https://api.adoptium.net/v3/binary/latest/17/ga/windows/x64/jdk/hotspot/normal/eclipse',
    ],
  },
  {
    id: 'jdk-21',
    kind: 'java',
    label: 'Eclipse Temurin JDK 21 (LTS)',
    version: '21',
    major: 21,
    description: 'Java 21 最新长期支持版，支持虚拟线程与现代 Spring Boot 3.x',
    urls: [
      'tuna-adoptium://21',
      'https://api.adoptium.net/v3/binary/latest/21/ga/windows/x64/jdk/hotspot/normal/eclipse',
    ],
  },
  {
    id: 'node-18',
    kind: 'node',
    label: 'Node.js v18.20.8 (LTS)',
    version: '18.20.8',
    major: 18,
    description: 'Node 18 稳定版，适合旧版 Vue2 / Webpack / Nuxt 项目',
    urls: [
      'https://npmmirror.com/mirrors/node/v18.20.8/node-v18.20.8-win-x64.zip',
      'https://nodejs.org/dist/v18.20.8/node-v18.20.8-win-x64.zip',
    ],
  },
  {
    id: 'node-20',
    kind: 'node',
    label: 'Node.js v20.19.0 (LTS)',
    version: '20.19.0',
    major: 20,
    description: 'Node 20 LTS，主流前端框架与后端服务通用推荐版',
    urls: [
      'https://npmmirror.com/mirrors/node/v20.19.0/node-v20.19.0-win-x64.zip',
      'https://nodejs.org/dist/v20.19.0/node-v20.19.0-win-x64.zip',
    ],
  },
  {
    id: 'node-22',
    kind: 'node',
    label: 'Node.js v22.14.0 (LTS)',
    version: '22.14.0',
    major: 22,
    description: 'Node 22 LTS，支持 Vite 6 / React 19 / Next.js 15',
    urls: [
      'https://npmmirror.com/mirrors/node/v22.14.0/node-v22.14.0-win-x64.zip',
      'https://nodejs.org/dist/v22.14.0/node-v22.14.0-win-x64.zip',
    ],
  },
  {
    id: 'maven-3.9',
    kind: 'maven',
    label: 'Apache Maven 3.9.9',
    version: '3.9.9',
    major: 3,
    description: '绿色免安装 Maven，无全局 mvn 时也可直接运行 Spring Boot 项目',
    urls: [
      'https://mirrors.aliyun.com/apache/maven/maven-3/3.9.9/binaries/apache-maven-3.9.9-bin.zip',
      'https://mirrors.tuna.tsinghua.edu.cn/apache/maven/maven-3/3.9.9/binaries/apache-maven-3.9.9-bin.zip',
      'https://archive.apache.org/dist/maven/maven-3/3.9.9/binaries/apache-maven-3.9.9-bin.zip',
    ],
  },
  {
    id: 'gradle-9.9.3',
    kind: 'gradle',
    label: 'Gradle 9.9.3',
    version: '9.9.3',
    major: 9,
    description: '最新 Gradle 9.x，支持 JDK 17–25 与最新 Spring Boot 项目',
    urls: [
      'https://mirrors.cloud.tencent.com/gradle/gradle-9.9.3-bin.zip',
      'https://services.gradle.org/distributions/gradle-9.9.3-bin.zip',
    ],
  },
  {
    id: 'gradle-9.0.0',
    kind: 'gradle',
    label: 'Gradle 9.0.0',
    version: '9.0.0',
    major: 9,
    description: 'Gradle 9.0 正式版，需 JDK 17+，适合从 8.14 迁移的新项目',
    urls: [
      'https://mirrors.cloud.tencent.com/gradle/gradle-9.0.0-bin.zip',
      'https://services.gradle.org/distributions/gradle-9.0.0-bin.zip',
    ],
  },
  {
    id: 'gradle-8.14.8',
    kind: 'gradle',
    label: 'Gradle 8.14.8',
    version: '8.14.8',
    major: 8,
    description: 'Gradle 8.x 最终稳定维护版，支持 JDK 8–24 与 Spring Boot 3.x / 4.x',
    urls: [
      'https://mirrors.cloud.tencent.com/gradle/gradle-8.14.8-bin.zip',
      'https://services.gradle.org/distributions/gradle-8.14.8-bin.zip',
    ],
  },
  {
    id: 'gradle-8.13',
    kind: 'gradle',
    label: 'Gradle 8.13',
    version: '8.13',
    major: 8,
    description: 'Gradle 8.13，支持 JDK 23/24 工具链与现代 Spring Boot 3.x',
    urls: [
      'https://mirrors.cloud.tencent.com/gradle/gradle-8.13-bin.zip',
      'https://services.gradle.org/distributions/gradle-8.13-bin.zip',
    ],
  },
  {
    id: 'gradle-8.12.1',
    kind: 'gradle',
    label: 'Gradle 8.12.1',
    version: '8.12.1',
    major: 8,
    description: 'Gradle 8.12.1，支持 JDK 17 / 21 / 23 与 Spring Boot 3.4+',
    urls: [
      'https://mirrors.cloud.tencent.com/gradle/gradle-8.12.1-bin.zip',
      'https://services.gradle.org/distributions/gradle-8.12.1-bin.zip',
    ],
  },
  {
    id: 'gradle-8.11.1',
    kind: 'gradle',
    label: 'Gradle 8.11.1',
    version: '8.11.1',
    major: 8,
    description: 'Gradle 8.11.1，兼容 Spring Boot 3.3 / 3.4 与 Kotlin 2.0',
    urls: [
      'https://mirrors.cloud.tencent.com/gradle/gradle-8.11.1-bin.zip',
      'https://services.gradle.org/distributions/gradle-8.11.1-bin.zip',
    ],
  },
  {
    id: 'gradle-8.10.2',
    kind: 'gradle',
    label: 'Gradle 8.10.2',
    version: '8.10.2',
    major: 8,
    description: 'Gradle 8.10.2，支持 JDK 23，Spring Boot 3.3 / Android 常用稳定版',
    urls: [
      'https://mirrors.cloud.tencent.com/gradle/gradle-8.10.2-bin.zip',
      'https://services.gradle.org/distributions/gradle-8.10.2-bin.zip',
    ],
  },
  {
    id: 'gradle-8.8',
    kind: 'gradle',
    label: 'Gradle 8.8',
    version: '8.8',
    major: 8,
    description: 'Gradle 8.8，支持 JDK 22，兼容 Spring Boot 3.2 / 3.3 项目',
    urls: [
      'https://mirrors.cloud.tencent.com/gradle/gradle-8.8-bin.zip',
      'https://services.gradle.org/distributions/gradle-8.8-bin.zip',
    ],
  },
  {
    id: 'gradle-8.5',
    kind: 'gradle',
    label: 'Gradle 8.5',
    version: '8.5',
    major: 8,
    description: 'Gradle 8.5，首个完整支持 JDK 21 的经典 8.x 版本',
    urls: [
      'https://mirrors.cloud.tencent.com/gradle/gradle-8.5-bin.zip',
      'https://services.gradle.org/distributions/gradle-8.5-bin.zip',
    ],
  },
  {
    id: 'gradle-7.6.6',
    kind: 'gradle',
    label: 'Gradle 7.6.6',
    version: '7.6.6',
    major: 7,
    description: 'Gradle 7.x 最终稳定版，支持 JDK 8–19 与 Spring Boot 2.7 / 3.0',
    urls: [
      'https://mirrors.cloud.tencent.com/gradle/gradle-7.6.6-bin.zip',
      'https://services.gradle.org/distributions/gradle-7.6.6-bin.zip',
    ],
  },
  {
    id: 'gradle-7.4.2',
    kind: 'gradle',
    label: 'Gradle 7.4.2',
    version: '7.4.2',
    major: 7,
    description: '经典 Gradle 7.4，兼容 JDK 8 / 11 / 17 与传统 Spring Boot 2.x 项目',
    urls: [
      'https://mirrors.cloud.tencent.com/gradle/gradle-7.4.2-bin.zip',
      'https://services.gradle.org/distributions/gradle-7.4.2-bin.zip',
    ],
  },
  {
    id: 'gradle-6.9.4',
    kind: 'gradle',
    label: 'Gradle 6.9.4',
    version: '6.9.4',
    major: 6,
    description: 'Gradle 6.x 最终版，适合 JDK 8 / 11 传统老项目维护',
    urls: [
      'https://mirrors.cloud.tencent.com/gradle/gradle-6.9.4-bin.zip',
      'https://services.gradle.org/distributions/gradle-6.9.4-bin.zip',
    ],
  },
];

function parseMajorVersion(raw: string): number | undefined {
  const cleaned = raw.trim().replace(/^v/i, '');
  if (cleaned.startsWith('1.8')) return 8;
  if (cleaned.startsWith('1.7')) return 7;
  const m = cleaned.match(/(\d{1,2})/);
  return m ? Number(m[1]) : undefined;
}

export function detectProjectRuntimeRequirement(
  dir: string,
  type?: ServiceType
): RuntimeRequirement | undefined {
  if (!dir || !fs.existsSync(dir)) return undefined;

  // 1. Java / Spring Boot detection
  const pomPath = path.join(dir, 'pom.xml');
  const gradleKts = path.join(dir, 'build.gradle.kts');
  const gradleGroovy = path.join(dir, 'build.gradle');
  const javaVerFile = path.join(dir, '.java-version');

  if (type === 'spring' || fs.existsSync(pomPath) || fs.existsSync(gradleKts) || fs.existsSync(gradleGroovy)) {
    const hasMvnw = fs.existsSync(path.join(dir, 'mvnw.cmd')) || fs.existsSync(path.join(dir, 'mvnw'));
    const hasGradlew = fs.existsSync(path.join(dir, 'gradlew.bat')) || fs.existsSync(path.join(dir, 'gradlew'));
    const hasGradleFile = fs.existsSync(gradleKts) || fs.existsSync(gradleGroovy);
    const needsMaven = fs.existsSync(pomPath) && !hasMvnw;
    const needsGradle = hasGradleFile && !hasGradlew;

    if (fs.existsSync(javaVerFile)) {
      try {
        const raw = fs.readFileSync(javaVerFile, 'utf-8').trim();
        const major = parseMajorVersion(raw);
        if (major) {
          return { kind: 'java', major, rawVersion: raw, sourceFile: '.java-version', needsMaven, needsGradle };
        }
      } catch {
        // ignore
      }
    }

    if (fs.existsSync(pomPath)) {
      try {
        const pom = fs.readFileSync(pomPath, 'utf-8');
        const patterns = [
          /<java\.version>\s*([^<\s]+)\s*<\/java\.version>/,
          /<maven\.compiler\.release>\s*([^<\s]+)\s*<\/maven\.compiler\.release>/,
          /<maven\.compiler\.source>\s*([^<\s]+)\s*<\/maven\.compiler\.source>/,
          /<maven\.compiler\.target>\s*([^<\s]+)\s*<\/maven\.compiler\.target>/,
        ];
        for (const re of patterns) {
          const m = pom.match(re);
          if (m && !m[1].startsWith('$')) {
            const major = parseMajorVersion(m[1]);
            if (major) {
              return { kind: 'java', major, rawVersion: m[1], sourceFile: 'pom.xml', needsMaven };
            }
          }
        }
        // Fallback: infer from Spring Boot parent version
        const sbMatch = pom.match(/spring-boot-starter-parent[\s\S]*?<version>\s*(\d+)\.\d+/);
        if (sbMatch) {
          const sbMajor = Number(sbMatch[1]);
          const inferred = sbMajor >= 3 ? 17 : 8;
          return {
            kind: 'java',
            major: inferred,
            rawVersion: `${inferred}+ (Spring Boot ${sbMajor}.x)`,
            sourceFile: 'pom.xml',
            needsMaven,
          };
        }
      } catch {
        // ignore
      }
    }

    const gradlePath = fs.existsSync(gradleKts) ? gradleKts : fs.existsSync(gradleGroovy) ? gradleGroovy : null;
    if (gradlePath) {
      try {
        const text = fs.readFileSync(gradlePath, 'utf-8');
        const patterns = [
          /JavaLanguageVersion\.of\(\s*(\d+)\s*\)/,
          /jvmToolchain\(\s*(\d+)\s*\)/,
          /sourceCompatibility\s*=\s*['"]?([0-9._]+)['"]?/,
          /JavaVersion\.VERSION_(\d+)(?:_(\d+))?/,
        ];
        for (const re of patterns) {
          const m = text.match(re);
          if (m) {
            const raw = m[2] ? `${m[1]}.${m[2]}` : m[1];
            const major = parseMajorVersion(raw);
            if (major) {
              return {
                kind: 'java',
                major,
                rawVersion: raw,
                sourceFile: path.basename(gradlePath),
                needsMaven: false,
              };
            }
          }
        }
      } catch {
        // ignore
      }
    }

    if (type === 'spring') {
      return { kind: 'java', rawVersion: '任意 JDK', sourceFile: '项目类型', needsMaven };
    }
  }

  // 2. Node.js detection
  const nvmrc = path.join(dir, '.nvmrc');
  const nodeVerFile = path.join(dir, '.node-version');
  const pkgPath = path.join(dir, 'package.json');

  if (type === 'node' || fs.existsSync(pkgPath) || fs.existsSync(nvmrc)) {
    for (const vf of [nvmrc, nodeVerFile]) {
      if (fs.existsSync(vf)) {
        try {
          const raw = fs.readFileSync(vf, 'utf-8').trim();
          const major = parseMajorVersion(raw);
          if (major) {
            return { kind: 'node', major, rawVersion: raw, sourceFile: path.basename(vf) };
          }
        } catch {
          // ignore
        }
      }
    }

    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
        const engNode = pkg?.engines?.node;
        if (typeof engNode === 'string' && engNode.trim()) {
          const major = parseMajorVersion(engNode);
          return {
            kind: 'node',
            major,
            rawVersion: engNode.trim(),
            sourceFile: 'package.json (engines.node)',
          };
        }
      } catch {
        // ignore
      }
    }

    if (type === 'node') {
      return { kind: 'node', rawVersion: '任意 Node.js', sourceFile: 'package.json' };
    }
  }

  return undefined;
}

async function probeJavaExecutable(exePath: string): Promise<{ version: string; major: number } | null> {
  try {
    const res = await execFileAsync(exePath, ['-version'], {
      timeout: 5000,
      windowsHide: true,
    });
    const out = `${res.stderr || ''}\n${res.stdout || ''}`;
    const m = out.match(/version\s+"([^"]+)"/i);
    if (!m) return null;
    const version = m[1];
    const major = parseMajorVersion(version) || 0;
    return { version, major };
  } catch {
    return null;
  }
}

async function probeNodeExecutable(exePath: string): Promise<{ version: string; major: number } | null> {
  try {
    const res = await execFileAsync(exePath, ['-v'], {
      timeout: 5000,
      windowsHide: true,
    });
    const raw = (res.stdout || '').trim().replace(/^v/i, '');
    if (!raw) return null;
    const major = parseMajorVersion(raw) || 0;
    return { version: raw, major };
  } catch {
    return null;
  }
}

async function probeMavenExecutable(exePath: string): Promise<{ version: string; major: number } | null> {
  try {
    const res = await execFileAsync('cmd.exe', ['/d', '/s', '/c', `""${exePath}" -v"`], {
      timeout: 6000,
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
    const out = `${res.stdout || ''}\n${res.stderr || ''}`;
    const m = out.match(/Apache Maven\s+([0-9.]+)/i);
    if (!m) return null;
    const version = m[1];
    const major = parseMajorVersion(version) || 3;
    return { version, major };
  } catch {
    return null;
  }
}

async function probeGradleExecutable(exePath: string): Promise<{ version: string; major: number } | null> {
  try {
    const res = await execFileAsync('cmd.exe', ['/d', '/s', '/c', `""${exePath}" -v"`], {
      timeout: 8000,
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
    const out = `${res.stdout || ''}\n${res.stderr || ''}`;
    const m = out.match(/Gradle\s+([0-9.]+)/i);
    if (!m) return null;
    const version = m[1];
    const major = parseMajorVersion(version) || 8;
    return { version, major };
  } catch {
    return null;
  }
}

function normalizeDirForId(dir: string): string {
  const raw = path.resolve(dir).replace(/\//g, '\\').toLowerCase();
  const trimmed = raw.replace(/\\+$/, '');
  return trimmed.endsWith(':') ? `${trimmed}\\` : trimmed;
}

function fnv1a64(bytes: Uint8Array, offset: bigint): bigint {
  let h = offset;
  const prime = 0x00000100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const b of bytes) {
    h ^= BigInt(b);
    h = (h * prime) & mask;
  }
  return h;
}

export function makeRuntimeId(kind: RuntimeKind, dir: string): string {
  const norm = normalizeDirForId(dir);
  const bytes = Buffer.from(norm, 'utf-8');
  const h1 = fnv1a64(bytes, 0xcbf29ce484222325n);
  const rev = Uint8Array.from(bytes).reverse();
  const h2 = fnv1a64(rev, 0x84222325cbf29ce4n);
  const part1 = h1.toString(16).padStart(16, '0');
  const part2 = ((h2 >> 32n) & 0xffffffffn).toString(16).padStart(8, '0');
  return `rt-${kind}-${part1}${part2}`;
}

export async function inspectRuntimeDirectory(
  inputDir: string,
  preferredKind?: RuntimeKind,
  source: RuntimeInstall['source'] = 'manual'
): Promise<RuntimeInstall | null> {
  if (!inputDir) return null;
  let dir = path.resolve(inputDir);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return null;

  // If user selected the `bin` subfolder directly, step up to parent home directory
  if (path.basename(dir).toLowerCase() === 'bin') {
    const parent = path.dirname(dir);
    if (fs.existsSync(parent)) dir = parent;
  }

  const kindsToTry: RuntimeKind[] = preferredKind
    ? [
        preferredKind,
        ...(['java', 'node', 'maven', 'gradle'] as RuntimeKind[]).filter((k) => k !== preferredKind),
      ]
    : ['java', 'node', 'maven', 'gradle'];

  for (const kind of kindsToTry) {
    if (kind === 'java') {
      const javaExe = path.join(dir, 'bin', 'java.exe');
      if (fs.existsSync(javaExe)) {
        const info = await probeJavaExecutable(javaExe);
        if (info) {
          return {
            id: makeRuntimeId('java', dir),
            kind: 'java',
            name: `JDK ${info.major} (${info.version})`,
            version: info.version,
            major: info.major,
            homeDir: dir,
            executablePath: javaExe,
            source,
          };
        }
      }
    } else if (kind === 'node') {
      const nodeExe = fs.existsSync(path.join(dir, 'node.exe'))
        ? path.join(dir, 'node.exe')
        : fs.existsSync(path.join(dir, 'bin', 'node.exe'))
          ? path.join(dir, 'bin', 'node.exe')
          : null;
      if (nodeExe) {
        const info = await probeNodeExecutable(nodeExe);
        if (info) {
          const nodeHome = path.dirname(nodeExe);
          return {
            id: makeRuntimeId('node', nodeHome),
            kind: 'node',
            name: `Node.js v${info.version}`,
            version: info.version,
            major: info.major,
            homeDir: nodeHome,
            executablePath: nodeExe,
            source,
          };
        }
      }
    } else if (kind === 'maven') {
      const mvnCmd = path.join(dir, 'bin', 'mvn.cmd');
      if (fs.existsSync(mvnCmd)) {
        const info = await probeMavenExecutable(mvnCmd);
        const version = info?.version || '3.x';
        return {
          id: makeRuntimeId('maven', dir),
          kind: 'maven',
          name: `Maven ${version}`,
          version,
          major: info?.major || 3,
          homeDir: dir,
          executablePath: mvnCmd,
          source,
        };
      }
    } else if (kind === 'gradle') {
      const gradleBat = path.join(dir, 'bin', 'gradle.bat');
      if (fs.existsSync(gradleBat)) {
        const info = await probeGradleExecutable(gradleBat);
        const version = info?.version || '8.x';
        return {
          id: makeRuntimeId('gradle', dir),
          kind: 'gradle',
          name: `Gradle ${version}`,
          version,
          major: info?.major || 8,
          homeDir: dir,
          executablePath: gradleBat,
          source,
        };
      }
    }
  }
  return null;
}

function listImmediateSubdirs(parentDir: string): string[] {
  try {
    if (!fs.existsSync(parentDir)) return [];
    return fs
      .readdirSync(parentDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(parentDir, d.name));
  } catch {
    return [];
  }
}

async function whereExecutable(cmd: string): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync('where', [cmd], {
      timeout: 4000,
      windowsHide: true,
    });
    return stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s && fs.existsSync(s));
  } catch {
    return [];
  }
}

const RUNTIME_CACHE_TTL_MS = 15_000;
const MAX_RUNTIME_PROBE_CONCURRENCY = 6;

interface RuntimeCacheEntry {
  entries: RuntimeInstall[];
  scannedAt: number;
}

const cachedByStorage = new Map<string, RuntimeCacheEntry>();
const inFlightScans = new Map<string, Promise<RuntimeInstall[]>>();
let cacheGeneration = 0;

const discoveryStats = {
  scanCount: 0,
  coalescedCount: 0,
  cacheHitCount: 0,
};

export function getRuntimeDiscoveryStats(): {
  scanCount: number;
  coalescedCount: number;
  cacheHitCount: number;
} {
  return { ...discoveryStats };
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) break;
      results[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return results;
}

async function scanAutoRuntimes(storageDir: string): Promise<RuntimeInstall[]> {
  const candidateJobs: Array<{ dir: string; kind: RuntimeKind; source: RuntimeInstall['source'] }> = [];
  const seenDirs = new Set<string>();
  const addCandidate = (dir: string | undefined, kind: RuntimeKind, source: RuntimeInstall['source']) => {
    if (!dir) return;
    const norm = path.resolve(dir).toLowerCase();
    const key = `${kind}::${norm}`;
    if (seenDirs.has(key)) return;
    seenDirs.add(key);
    candidateJobs.push({ dir: path.resolve(dir), kind, source });
  };

  // 1. System PATH executables
  const [javaBins, nodeBins, mvnBins, gradleBins] = await Promise.all([
    whereExecutable('java.exe'),
    whereExecutable('node.exe'),
    whereExecutable('mvn.cmd'),
    whereExecutable('gradle.bat'),
  ]);
  for (const jb of javaBins) addCandidate(path.dirname(path.dirname(jb)), 'java', 'system');
  for (const nb of nodeBins) addCandidate(path.dirname(nb), 'node', 'system');
  for (const mb of mvnBins) addCandidate(path.dirname(path.dirname(mb)), 'maven', 'system');
  for (const gb of gradleBins) addCandidate(path.dirname(path.dirname(gb)), 'gradle', 'system');

  // 2. Environment variables
  if (process.env.JAVA_HOME) addCandidate(process.env.JAVA_HOME, 'java', 'system');
  if (process.env.MAVEN_HOME) addCandidate(process.env.MAVEN_HOME, 'maven', 'system');
  if (process.env.M2_HOME) addCandidate(process.env.M2_HOME, 'maven', 'system');
  if (process.env.GRADLE_HOME) addCandidate(process.env.GRADLE_HOME, 'gradle', 'system');

  // 3. Common Windows JDK & Node locations (including IDEA ~/.jdks & nvm!)
  const userHome = os.homedir();
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const appData = process.env.APPDATA || '';
  const localAppData = process.env.LOCALAPPDATA || '';

  const jdkParents = [
    path.join(userHome, '.jdks'),
    path.join(programFiles, 'Java'),
    path.join(programFiles, 'Eclipse Adoptium'),
    path.join(programFiles, 'Zulu'),
    path.join(programFiles, 'BellSoft'),
    path.join(programFiles, 'Amazon Corretto'),
    path.join(programFiles, 'Microsoft'),
  ];
  for (const parent of jdkParents) {
    for (const sub of listImmediateSubdirs(parent)) {
      addCandidate(sub, 'java', 'detected');
    }
  }

  // Node locations (nvm, Program Files, fnm)
  addCandidate(path.join(programFiles, 'nodejs'), 'node', 'detected');
  const nvmParents = [
    process.env.NVM_HOME || '',
    path.join(appData, 'nvm'),
    path.join(localAppData, 'nvm'),
    path.join(userHome, '.nvm'),
  ].filter(Boolean);
  for (const parent of nvmParents) {
    for (const sub of listImmediateSubdirs(parent)) {
      addCandidate(sub, 'node', 'detected');
    }
  }

  // Common local Gradle install paths
  for (const parent of [
    'C:\\Gradle',
    path.join(programFiles, 'Gradle'),
    path.join(userHome, 'scoop', 'apps', 'gradle'),
  ]) {
    for (const sub of listImmediateSubdirs(parent)) {
      addCandidate(sub, 'gradle', 'detected');
    }
  }

  // 4. Managed storage directory (check both direct subdirs and nested extracted dirs)
  if (fs.existsSync(storageDir)) {
    for (const sub of listImmediateSubdirs(storageDir)) {
      const name = path.basename(sub).toLowerCase();
      const guessedKind: RuntimeKind = name.includes('node')
        ? 'node'
        : name.includes('maven') || name.includes('mvn')
          ? 'maven'
          : name.includes('gradle')
            ? 'gradle'
            : 'java';
      addCandidate(sub, guessedKind, 'managed');
      for (const nested of listImmediateSubdirs(sub)) {
        addCandidate(nested, guessedKind, 'managed');
      }
    }
  }

  const probed = await mapWithConcurrency(
    candidateJobs,
    MAX_RUNTIME_PROBE_CONCURRENCY,
    (job) => inspectRuntimeDirectory(job.dir, job.kind, job.source)
  );
  return probed.filter((r): r is RuntimeInstall => r !== null);
}

export async function discoverAllRuntimes(
  config: AppConfig,
  forceRefresh = false
): Promise<RuntimeInstall[]> {
  const storageDir = config.runtimeStorageDir || DEFAULT_RUNTIME_STORAGE_DIR;
  const storageKey = normalizeDirForId(storageDir);

  if (forceRefresh) {
    cacheGeneration += 1;
    cachedByStorage.delete(storageKey);
    inFlightScans.delete(storageKey);
  } else {
    const cached = cachedByStorage.get(storageKey);
    if (cached && Date.now() - cached.scannedAt < RUNTIME_CACHE_TTL_MS) {
      discoveryStats.cacheHitCount += 1;
      return mergeCustomAndDetected(config.customRuntimes || [], cached.entries);
    }

    const existing = inFlightScans.get(storageKey);
    if (existing) {
      discoveryStats.coalescedCount += 1;
      const detected = await existing;
      return mergeCustomAndDetected(config.customRuntimes || [], detected);
    }
  }

  discoveryStats.scanCount += 1;
  const scanGen = cacheGeneration;
  const scanPromise = scanAutoRuntimes(storageDir).then((detected) => {
    if (scanGen === cacheGeneration) {
      cachedByStorage.set(storageKey, { entries: detected, scannedAt: Date.now() });
    }
    return detected;
  });
  inFlightScans.set(storageKey, scanPromise);
  try {
    const detected = await scanPromise;
    return mergeCustomAndDetected(config.customRuntimes || [], detected);
  } finally {
    if (inFlightScans.get(storageKey) === scanPromise) {
      inFlightScans.delete(storageKey);
    }
  }
}

function mergeCustomAndDetected(
  custom: RuntimeInstall[],
  detected: RuntimeInstall[]
): RuntimeInstall[] {
  const byKey = new Map<string, RuntimeInstall>();
  for (const r of detected) {
    byKey.set(`${r.kind}::${normalizeDirForId(r.homeDir)}`, r);
  }
  for (const c of custom) {
    if (fs.existsSync(c.homeDir)) {
      const normalized: RuntimeInstall = {
        ...c,
        id: makeRuntimeId(c.kind, c.homeDir),
      };
      byKey.set(`${c.kind}::${normalizeDirForId(c.homeDir)}`, normalized);
    }
  }
  return Array.from(byKey.values()).sort((a, b) => {
    if (a.kind !== b.kind) return a.kind.localeCompare(b.kind);
    return b.major - a.major || b.version.localeCompare(a.version);
  });
}

export function invalidateRuntimeCache(): void {
  cacheGeneration += 1;
  cachedByStorage.clear();
  inFlightScans.clear();
}

export function matchBestRuntime(
  allRuntimes: RuntimeInstall[],
  kind: RuntimeKind,
  preferredId?: string,
  requiredMajor?: number
): RuntimeInstall | undefined {
  const candidates = allRuntimes.filter((r) => r.kind === kind);
  if (candidates.length === 0) return undefined;

  if (preferredId && preferredId !== 'auto' && preferredId !== 'system') {
    const exact = candidates.find((r) => r.id === preferredId);
    if (exact) return exact;
  }

  if (preferredId === 'system') {
    return candidates.find((r) => r.source === 'system');
  }

  if (requiredMajor) {
    const sameMajor = candidates.find((r) => r.major === requiredMajor);
    if (sameMajor) return sameMajor;
    // For Java 17+, newer LTS like 21 also works if exact 17 isn't installed
    if (kind === 'java' && requiredMajor >= 17) {
      const newer = candidates.find((r) => r.major >= requiredMajor);
      if (newer) return newer;
    }
    return undefined;
  }

  return candidates.find((r) => r.source === 'system') || candidates[0];
}

// Resolve latest Windows x64 zip from Tsinghua TUNA Adoptium mirror
async function resolveTunaAdoptiumUrl(major: string): Promise<string | null> {
  const indexUrl = `https://mirrors.tuna.tsinghua.edu.cn/Adoptium/${major}/jdk/x64/windows/`;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    const res = await fetch(indexUrl, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    const html = await res.text();
    const matches = Array.from(html.matchAll(/href="(OpenJDK[^"]*_jdk_x64_windows_hotspot_[^"]+\.zip)"/gi));
    if (matches.length === 0) return null;
    const latestFile = matches[matches.length - 1][1];
    return `${indexUrl}${latestFile}`;
  } catch {
    return null;
  }
}

async function extractZipWindows(zipPath: string, destDir: string): Promise<void> {
  fs.mkdirSync(destDir, { recursive: true });
  try {
    // Windows 10/11 built-in bsdtar extracts zip ~5x faster than PowerShell Expand-Archive
    await execFileAsync('tar.exe', ['-xf', zipPath, '-C', destDir], {
      timeout: 180000,
      windowsHide: true,
    });
  } catch {
    // Fallback to PowerShell Expand-Archive
    await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `Expand-Archive -Path '${zipPath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`,
      ],
      { timeout: 240000, windowsHide: true }
    );
  }
}

const activeTasks = new Map<string, RuntimeDownloadTask>();

export function getActiveDownloadTasks(): RuntimeDownloadTask[] {
  return Array.from(activeTasks.values());
}

export function resolveCatalogItem(catalogId: string): RuntimeCatalogItem | undefined {
  const exact = RUNTIME_CATALOG.find((c) => c.id === catalogId);
  if (exact) return exact;
  if (catalogId.startsWith('gradle-')) {
    const ver = catalogId.slice('gradle-'.length).trim().replace(/^v/i, '');
    if (/^\d+\.\d+(?:\.\d+)?$/.test(ver)) {
      const major = Number(ver.split('.')[0]);
      return {
        id: `gradle-${ver}`,
        kind: 'gradle',
        label: `Gradle ${ver}`,
        version: ver,
        major,
        description: `自定义指定 Gradle ${ver} 绿色发行版`,
        urls: [
          `https://mirrors.cloud.tencent.com/gradle/gradle-${ver}-bin.zip`,
          `https://services.gradle.org/distributions/gradle-${ver}-bin.zip`,
        ],
      };
    }
  }
  return undefined;
}

export async function downloadAndInstallRuntime(options: {
  catalogId: string;
  targetDir: string;
  bindServiceId?: string;
  onProgress: (task: RuntimeDownloadTask) => void;
  onInstalled: (runtime: RuntimeInstall, bindServiceId?: string) => void;
}): Promise<RuntimeDownloadTask> {
  const item = resolveCatalogItem(options.catalogId);
  if (!item) {
    throw new Error(`未找到下载项: ${options.catalogId}`);
  }

  const targetDir = path.resolve(options.targetDir || DEFAULT_RUNTIME_STORAGE_DIR);
  fs.mkdirSync(targetDir, { recursive: true });

  const taskId = `dl-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const task: RuntimeDownloadTask = {
    taskId,
    catalogId: item.id,
    kind: item.kind,
    label: item.label,
    targetDir,
    status: 'downloading',
    percent: 0,
    downloadedBytes: 0,
    totalBytes: 0,
    message: `正在连接镜像源下载 ${item.label}...`,
    bindServiceId: options.bindServiceId,
  };
  activeTasks.set(taskId, task);
  options.onProgress({ ...task });

  const tmpZip = path.join(targetDir, `.${item.id}-${Date.now()}.zip`);

  try {
    // Expand custom mirror protocols
    const resolvedUrls: string[] = [];
    for (const u of item.urls) {
      if (u.startsWith('tuna-adoptium://')) {
        const major = u.replace('tuna-adoptium://', '');
        const resolved = await resolveTunaAdoptiumUrl(major);
        if (resolved) resolvedUrls.push(resolved);
      } else {
        resolvedUrls.push(u);
      }
    }

    let downloaded = false;
    let lastError = '无法连接到下载源';

    for (const url of resolvedUrls) {
      try {
        task.message = `正在下载 (${new URL(url).hostname})...`;
        task.percent = 0;
        task.downloadedBytes = 0;
        options.onProgress({ ...task });

        const res = await fetch(url, { redirect: 'follow' });
        if (!res.ok || !res.body) {
          lastError = `HTTP ${res.status} (${new URL(url).hostname})`;
          continue;
        }

        const total = Number(res.headers.get('content-length') || 0);
        task.totalBytes = total;

        const fileStream = fs.createWriteStream(tmpZip);
        const reader = res.body.getReader();
        let received = 0;
        let lastEmit = 0;

        const nodeReadable = new Readable({
          async read() {
            try {
              const { done, value } = await reader.read();
              if (done) {
                this.push(null);
                return;
              }
              received += value.byteLength;
              task.downloadedBytes = received;
              if (total > 0) {
                task.percent = Math.min(99, Math.round((received / total) * 100));
              }
              const now = Date.now();
              if (now - lastEmit > 250) {
                lastEmit = now;
                const mb = (received / 1024 / 1024).toFixed(1);
                const totalMb = total > 0 ? ` / ${(total / 1024 / 1024).toFixed(1)} MB` : ' MB';
                task.message = `正在下载 ${item.label} (${mb}${totalMb})`;
                options.onProgress({ ...task });
              }
              this.push(Buffer.from(value));
            } catch (err) {
              this.destroy(err instanceof Error ? err : new Error(String(err)));
            }
          },
        });

        await pipeline(nodeReadable, fileStream);
        downloaded = true;
        break;
      } catch (err: unknown) {
        lastError = err instanceof Error ? err.message : String(err);
        try {
          if (fs.existsSync(tmpZip)) fs.unlinkSync(tmpZip);
        } catch {
          // ignore
        }
      }
    }

    if (!downloaded) {
      throw new Error(`下载失败: ${lastError}`);
    }

    // Extract archive
    task.status = 'extracting';
    task.percent = 99;
    task.message = `下载完成，正在解压到 ${targetDir}...`;
    options.onProgress({ ...task });

    const extractSlot = path.join(targetDir, item.id);
    if (fs.existsSync(extractSlot)) {
      fs.rmSync(extractSlot, { recursive: true, force: true });
    }
    await extractZipWindows(tmpZip, extractSlot);
    try {
      fs.unlinkSync(tmpZip);
    } catch {
      // ignore
    }

    // Locate extracted runtime home directory
    let installed = await inspectRuntimeDirectory(extractSlot, item.kind, 'managed');
    if (!installed) {
      for (const sub of listImmediateSubdirs(extractSlot)) {
        installed = await inspectRuntimeDirectory(sub, item.kind, 'managed');
        if (installed) break;
      }
    }

    if (!installed) {
      throw new Error(`解压完成但未在 ${extractSlot} 中检测到有效的 ${item.kind} 可执行文件`);
    }

    invalidateRuntimeCache();
    task.status = 'completed';
    task.percent = 100;
    task.result = installed;
    task.message = `已安装 ${installed.name}，可直接使用！`;
    options.onInstalled(installed, options.bindServiceId);
    options.onProgress({ ...task });
    return { ...task };
  } catch (err: unknown) {
    try {
      if (fs.existsSync(tmpZip)) fs.unlinkSync(tmpZip);
    } catch {
      // ignore
    }
    task.status = 'error';
    task.message = err instanceof Error ? err.message : String(err);
    options.onProgress({ ...task });
    return { ...task };
  }
}
