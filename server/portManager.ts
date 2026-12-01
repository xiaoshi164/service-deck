import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { PortInfo, ServiceConfig } from '../shared/types.js';

const execFileAsync = promisify(execFile);

async function getProcessNameMap(): Promise<Map<number, string>> {
  const map = new Map<number, string>();
  try {
    const { stdout } = await execFileAsync('tasklist', ['/FO', 'CSV', '/NH'], {
      timeout: 8000,
      windowsHide: true,
    });
    for (const line of stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const m = trimmed.match(/^"([^"]+)","(\d+)"/);
      if (m) {
        map.set(Number(m[2]), m[1]);
      }
    }
  } catch {
    // ignore
  }
  return map;
}

export async function listListeningPorts(services: ServiceConfig[]): Promise<PortInfo[]> {
  const [netstatRes, procMap] = await Promise.all([
    execFileAsync('netstat', ['-ano', '-p', 'TCP'], {
      timeout: 8000,
      windowsHide: true,
    }),
    getProcessNameMap(),
  ]);

  const servicePortMap = new Map<number, string[]>();
  for (const s of services) {
    const ports = new Set<number>();
    if (s.port) ports.add(s.port);
    for (const p of s.presets || []) {
      if (p.port) ports.add(p.port);
    }
    for (const port of ports) {
      const list = servicePortMap.get(port) || [];
      list.push(s.id);
      servicePortMap.set(port, list);
    }
  }

  const seen = new Set<string>();
  const results: PortInfo[] = [];

  for (const line of netstatRes.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('TCP')) continue;
    const cols = trimmed.split(/\s+/);
    if (cols.length < 5) continue;
    const [protocol, localAddr, , state, pidStr] = cols;
    if (state !== 'LISTENING') continue;

    const lastColon = localAddr.lastIndexOf(':');
    if (lastColon === -1) continue;
    const port = Number(localAddr.slice(lastColon + 1));
    const pid = Number(pidStr);
    if (!Number.isFinite(port) || !Number.isFinite(pid) || pid <= 0) continue;

    const dedupKey = `${port}:${pid}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    results.push({
      port,
      protocol,
      localAddress: localAddr.slice(0, lastColon),
      pid,
      processName: procMap.get(pid) || 'unknown',
      state,
      matchedServiceIds: servicePortMap.get(port) || [],
    });
  }

  results.sort((a, b) => {
    const aMatched = a.matchedServiceIds.length > 0 ? 0 : 1;
    const bMatched = b.matchedServiceIds.length > 0 ? 0 : 1;
    if (aMatched !== bMatched) return aMatched - bMatched;
    return a.port - b.port;
  });

  return results;
}

export async function killProcessTree(pid: number): Promise<void> {
  if (!Number.isFinite(pid) || pid <= 0) {
    throw new Error('无效的 PID');
  }
  try {
    await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      timeout: 8000,
      windowsHide: true,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    // Ignore "not found" error if already exited
    if (!msg.toLowerCase().includes('not found') && !msg.includes('找不到')) {
      throw err;
    }
  }
}

export async function getProcessMemoryMap(pids: number[]): Promise<Map<number, number>> {
  const result = new Map<number, number>();
  if (pids.length === 0) return result;
  try {
    const { stdout } = await execFileAsync('tasklist', ['/FO', 'CSV', '/NH'], {
      timeout: 6000,
      windowsHide: true,
    });
    const wanted = new Set(pids);
    for (const line of stdout.split(/\r?\n/)) {
      const m = line.trim().match(/^"[^"]+","(\d+)","[^"]*","[^"]*","([^"]+)"/);
      if (!m) continue;
      const pid = Number(m[1]);
      if (!wanted.has(pid)) continue;
      const kbStr = m[2].replace(/[^\d]/g, '');
      const kb = Number(kbStr);
      if (Number.isFinite(kb)) {
        result.set(pid, Math.round((kb / 1024) * 10) / 10);
      }
    }
  } catch {
    // ignore
  }
  return result;
}
