import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

const source = new URL('../shared/wsl-service.sh', import.meta.url);
const script = readFileSync(existsSync(source) ? source : new URL('../../shared/wsl-service.sh', import.meta.url), 'utf8')
  .replace(/\r\n/g, '\n');

export function validateWslTarget(distro: unknown, cwd: string): asserts distro is string {
  if (typeof distro !== 'string' || !distro.trim() || distro === '.' || distro === '..' ||
      /[\\/:\x00-\x1f\x7f]/.test(distro) || distro.startsWith('-')) {
    throw new Error('请输入有效的 WSL 发行版名称');
  }
  if (!cwd.startsWith('/') || cwd.includes('\0')) {
    throw new Error('请输入 WSL 中的绝对路径，如 /home/user/app 或 /mnt/d/Projects/app');
  }
}

export function wslHostPath(distro: string, linuxPath: string): string {
  return `\\\\wsl.localhost\\${distro}${linuxPath.replaceAll('/', '\\')}`;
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

  constructor(
    readonly distro: string,
    private readonly cwd: string,
    readonly port?: number,
  ) {
    validateWslTarget(distro, cwd);
    if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
      throw new Error('WSL 服务端口必须为 1–65535');
    }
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
