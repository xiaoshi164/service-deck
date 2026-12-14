import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, promises as fsPromises, readFileSync } from 'node:fs';
import { posix } from 'node:path';

const source = new URL('../shared/wsl-service.sh', import.meta.url);
const script = readFileSync(existsSync(source) ? source : new URL('../../shared/wsl-service.sh', import.meta.url), 'utf8')
  .replace(/\r\n/g, '\n');

export function windowsPathToWslPath(raw: string): string | undefined {
  let trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0')) return undefined;
  if (trimmed.startsWith('\\\\?\\')) {
    trimmed = trimmed.slice(4);
  }
  const match = /^([A-Za-z]):[\\/](.*)$/.exec(trimmed);
  if (!match) return undefined;
  const drive = match[1].toLowerCase();
  const rest = match[2];
  if (rest.includes(':')) return undefined;
  const parts: string[] = [];
  for (const segment of rest.replaceAll('\\', '/').split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return parts.length > 0 ? `/mnt/${drive}/${parts.join('/')}` : `/mnt/${drive}`;
}

export function normalizeWslCwd(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new Error('请输入 WSL 中的绝对路径（如 /home/user/app、/mnt/d/Projects/app）或 Windows 本地盘符路径（如 D:\\Projects\\app）');
  }
  if (trimmed.startsWith('/')) {
    return trimmed;
  }
  const converted = windowsPathToWslPath(trimmed);
  if (converted) return converted;
  throw new Error('请输入 WSL 中的绝对路径（如 /home/user/app、/mnt/d/Projects/app）或 Windows 本地盘符路径（如 D:\\Projects\\app）');
}

export function wslPathToWindowsPath(linuxPath: string): string | undefined {
  if (!linuxPath.startsWith('/') || linuxPath.includes('\0')) return undefined;
  const normalized = posix.normalize(linuxPath);
  const match = /^\/mnt\/([A-Za-z])(?:\/(.*))?$/.exec(normalized);
  if (!match) return undefined;
  const drive = match[1].toUpperCase();
  const rest = (match[2] || '').replace(/\/+$/, '');
  if (/[\\:]/.test(rest)) return undefined;
  return rest ? `${drive}:\\${rest.replaceAll('/', '\\')}` : `${drive}:\\`;
}

export function validateWslTarget(distro: unknown, cwd: string): asserts distro is string {
  if (typeof distro !== 'string' || !distro.trim() || distro !== distro.trim() || distro === '.' || distro === '..' ||
      /[\\/:\x00-\x1f\x7f]/.test(distro) || distro.startsWith('-')) {
    throw new Error('请输入有效的 WSL 发行版名称');
  }
  if (!cwd.startsWith('/') || cwd.includes('\0')) {
    throw new Error('请输入 WSL 中的绝对路径，如 /home/user/app 或 /mnt/d/Projects/app');
  }
}

export function wslHostPath(
  distro: string,
  linuxPath: string,
  host: 'wsl.localhost' | 'wsl$' = 'wsl.localhost',
): string {
  return `\\\\${host}\\${distro}${linuxPath.replaceAll('/', '\\')}`;
}

export function wslProjectPath(
  distro: unknown,
  cwd: string,
  host: 'wsl.localhost' | 'wsl$' = 'wsl.localhost',
): string {
  const normalizedCwd = normalizeWslCwd(cwd);
  validateWslTarget(distro, normalizedCwd);
  if (/[\\:]/.test(normalizedCwd)) throw new Error('项目路径须能从 Windows 浏览，请使用 Linux 路径');
  return wslHostPath(distro, posix.normalize(normalizedCwd), host);
}

export function wslProjectPathCandidates(distro: unknown, cwd: string): [string, string] {
  return [wslProjectPath(distro, cwd, 'wsl.localhost'), wslProjectPath(distro, cwd, 'wsl$')];
}

export async function resolveExistingWslDir(distro: unknown, cwd: string): Promise<string | undefined> {
  const normalizedCwd = normalizeWslCwd(cwd);
  validateWslTarget(distro, normalizedCwd);
  if (process.platform === 'win32') {
    const winPath = wslPathToWindowsPath(normalizedCwd);
    if (winPath) {
      const winStat = await fsPromises.stat(winPath).catch(() => undefined);
      if (winStat?.isDirectory()) return winPath;
    }
  }
  const [primary, legacy] = wslProjectPathCandidates(distro, normalizedCwd);
  const primaryStat = await fsPromises.stat(primary).catch(() => undefined);
  if (primaryStat?.isDirectory()) return primary;
  const legacyStat = await fsPromises.stat(legacy).catch(() => undefined);
  if (legacyStat?.isDirectory()) return legacy;
  return undefined;
}

export function resolveWslHostPathSync(distro: unknown, cwd: string, filePath?: string): string {
  const normalizedCwd = normalizeWslCwd(cwd);
  validateWslTarget(distro, normalizedCwd);
  let targetLinuxPath = normalizedCwd;
  if (filePath !== undefined) {
    const trimmedFile = filePath.trim();
    if (!trimmedFile || trimmedFile.includes('\0')) {
      throw new Error('无效的 WSL 文件路径');
    }
    const winFile = windowsPathToWslPath(trimmedFile);
    if (winFile) {
      targetLinuxPath = winFile;
    } else {
      if (trimmedFile.includes('\\')) throw new Error('无效的 WSL 文件路径');
      targetLinuxPath = posix.resolve(normalizedCwd, trimmedFile);
    }
  }
  const normalizedTarget = posix.normalize(targetLinuxPath);
  const winPath = process.platform === 'win32' ? wslPathToWindowsPath(normalizedTarget) : undefined;
  if (winPath && existsSync(winPath)) {
    return winPath;
  }
  const primary = wslHostPath(distro, normalizedTarget, 'wsl.localhost');
  if (existsSync(primary)) return primary;
  const legacy = wslHostPath(distro, normalizedTarget, 'wsl$');
  if (existsSync(legacy)) return legacy;
  return winPath ?? primary;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function bootstrap(body: string): string {
  // bash -s reads this single line, leaving the rest of stdin for the service.
  return `eval $'${body.replaceAll('\\', '\\\\').replaceAll("'", "\\'").replaceAll('\n', '\\n').replaceAll('\r', '\\r')}'\n`;
}

function decode(data: Buffer): string {
  const utf16 = (data[0] === 0xff && data[1] === 0xfe) || data.includes(0);
  return data.toString(utf16 ? 'utf16le' : 'utf8').replace(/^\uFEFF/, '').trim();
}

function capture(args: string[], input?: string, timeout = 10_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('wsl.exe', args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('WSL command timed out'));
    }, timeout);
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.stdin.on('error', () => {});
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const output = decode(Buffer.concat(stdout));
      if (code === 0) resolve(output);
      else reject(new Error(decode(Buffer.concat(stderr)) || output || `WSL exited (${code})`));
    });
    child.stdin.end(input);
  });
}

export async function listWslDistros(): Promise<string[]> {
  return (await capture(['--list', '--quiet'])).split(/\r?\n/).map((name) => name.trim()).filter(Boolean);
}

export class WslService {
  private readonly token = randomBytes(16).toString('hex');
  private readonly args: string[];
  private readonly cwd: string;

  constructor(
    readonly distro: string,
    cwd: string,
    readonly port?: number,
  ) {
    const normalizedCwd = normalizeWslCwd(cwd);
    validateWslTarget(distro, normalizedCwd);
    if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
      throw new Error('WSL 服务端口必须为 1–65535');
    }
    this.cwd = normalizedCwd;
    this.args = ['--distribution', distro, '--exec', 'bash', '-s'];
  }

  launchInput(command: string, env: NodeJS.ProcessEnv): string {
    const environment = Object.entries(env).map(([key, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || value?.includes('\0')) {
        throw new Error(`WSL 环境变量无效: ${key}`);
      }
      return `export ${shellQuote(`${key}=${value ?? ''}`)}`;
    }).join('\n');
    return this.input('start', `service_command=${shellQuote(command.replace(/\r\n/g, '\n'))}\nenv_script=${shellQuote(environment)}\n`);
  }

  private input(action: string, launch = ''): string {
    const vars = `action=${action}\ntoken=${this.token}\nport=${this.port ?? ''}\nworkdir=${shellQuote(this.cwd)}\n`;
    return bootstrap(vars + launch + script);
  }

  async prepare(): Promise<void> {
    await capture(this.args, this.input('prepare'));
  }

  launch(input: string): ChildProcess {
    const child = spawn('wsl.exe', this.args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.on('error', () => {});
    child.stdin.write(input, 'utf8');
    return child;
  }

  async status(): Promise<{ pid?: number; memoryMb: number; listening: boolean } | undefined> {
    const output = await capture(this.args, this.input('status'), 5_000);
    if (!/^\d+ \d+ [01]$/.test(output)) return undefined;
    const [pid, rss, listening] = output.split(' ').map(Number);
    return { pid: pid || undefined, memoryMb: Math.round(rss / 1024), listening: listening === 1 };
  }

  async stop(): Promise<void> {
    await capture(this.args, this.input('stop'), 7_000);
  }

  async discard(): Promise<void> {
    await capture(this.args, this.input('discard'));
  }
}
