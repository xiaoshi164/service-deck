import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { PortInfo, ServiceConfig, ServiceRuntime } from '../shared/types.js';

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

export async function getAlivePids(pids: number[]): Promise<number[]> {
  const unique = Array.from(new Set(pids.filter((p) => Number.isFinite(p) && p > 0)));
  if (unique.length === 0) return [];
  try {
    const { stdout } = await execFileAsync('tasklist', ['/FO', 'CSV', '/NH'], {
      timeout: 8000,
      windowsHide: true,
    });
    const runningSet = new Set<number>();
    for (const line of stdout.split(/\r?\n/)) {
      const m = line.trim().match(/^"[^"]+","(\d+)"/);
      if (m) runningSet.add(Number(m[1]));
    }
    return unique.filter((p) => runningSet.has(p));
  } catch {
    // Fallback to process.kill(pid, 0) probe
    return unique.filter((p) => {
      try {
        process.kill(p, 0);
        return true;
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException)?.code;
        return code === 'EPERM';
      }
    });
  }
}

export async function listDescendantPids(rootPids: number[]): Promise<number[]> {
  const roots = Array.from(new Set(rootPids.filter((p) => Number.isFinite(p) && p > 0)));
  if (roots.length === 0) return [];

  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId),$($_.ParentProcessId)" }',
      ],
      { timeout: 8000, windowsHide: true }
    );

    const childrenByParent = new Map<number, number[]>();
    for (const line of stdout.split(/\r?\n/)) {
      const parts = line.trim().split(',');
      if (parts.length !== 2) continue;
      const pid = Number(parts[0]);
      const ppid = Number(parts[1]);
      if (!Number.isFinite(pid) || !Number.isFinite(ppid) || pid <= 0) continue;
      const list = childrenByParent.get(ppid) || [];
      list.push(pid);
      childrenByParent.set(ppid, list);
    }

    const visited = new Set<number>();
    const postOrder: number[] = [];

    const dfs = (pid: number) => {
      if (visited.has(pid)) return;
      visited.add(pid);
      const children = childrenByParent.get(pid) || [];
      for (const child of children) {
        dfs(child);
      }
      postOrder.push(pid);
    };

    for (const r of roots) dfs(r);
    return postOrder;
  } catch {
    return roots;
  }
}

export async function listListeningPorts(
  services: ServiceConfig[],
  runtimes?: Record<string, ServiceRuntime>,
  trackedPidsByService?: Map<string, Set<number>>,
  effectivePorts?: Record<string, number>
): Promise<PortInfo[]> {
  const [netstatRes, procMap] = await Promise.all([
    execFileAsync('netstat', ['-ano', '-p', 'TCP'], {
      timeout: 8000,
      windowsHide: true,
    }),
    getProcessNameMap(),
  ]);

  const servicePortMap = new Map<number, Set<string>>();
  const pidToServiceIds = new Map<number, Set<string>>();
  const addPortMapping = (port: number, sid: string) => {
    if (!Number.isFinite(port) || port <= 0) return;
    let set = servicePortMap.get(port);
    if (!set) {
      set = new Set<string>();
      servicePortMap.set(port, set);
    }
    set.add(sid);
  };
  const addPidMapping = (pid: number, sid: string) => {
    if (!Number.isFinite(pid) || pid <= 0) return;
    let set = pidToServiceIds.get(pid);
    if (!set) {
      set = new Set<string>();
      pidToServiceIds.set(pid, set);
    }
    set.add(sid);
  };

  for (const s of services) {
    const rt = runtimes?.[s.id];
    if (s.wslDistro || rt?.wslDistro) continue;
    const isLive = rt && (rt.status === 'running' || rt.status === 'starting');
    if (isLive) {
      if (rt.pid) addPidMapping(rt.pid, s.id);
      const tracked = trackedPidsByService?.get(s.id);
      if (tracked) {
        for (const tpid of tracked) addPidMapping(tpid, s.id);
      }
      if (rt.detectedPort) {
        addPortMapping(rt.detectedPort, s.id);
      } else {
        const eff = effectivePorts?.[s.id] ?? s.port;
        if (eff) addPortMapping(eff, s.id);
      }
    } else if (effectivePorts) {
      const eff = effectivePorts[s.id];
      if (eff) addPortMapping(eff, s.id);
    } else {
      if (s.port) addPortMapping(s.port, s.id);
      for (const p of s.presets || []) {
        if (p.port) addPortMapping(p.port, s.id);
      }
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

    const matchedSet = new Set<string>();
    const byPid = pidToServiceIds.get(pid);
    if (byPid) {
      for (const id of byPid) matchedSet.add(id);
    }
    const byPort = servicePortMap.get(port);
    if (byPort) {
      for (const id of byPort) matchedSet.add(id);
    }

    results.push({
      port,
      protocol,
      localAddress: localAddr.slice(0, lastColon),
      pid,
      processName: procMap.get(pid) || 'unknown',
      state,
      matchedServiceIds: Array.from(matchedSet),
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

function isProcessGoneMessage(msg: string): boolean {
  const lower = msg.toLowerCase();
  return (
    lower.includes('not found') ||
    lower.includes('no running instance') ||
    msg.includes('找不到') ||
    msg.includes('没有找到')
  );
}

async function runTaskkill(pid: number, tree: boolean): Promise<string | null> {
  try {
    const args = tree ? ['/PID', String(pid), '/T', '/F'] : ['/PID', String(pid), '/F'];
    await execFileAsync('taskkill', args, {
      timeout: 8000,
      windowsHide: true,
    });
    return null;
  } catch (err: unknown) {
    const stderr = (err as { stderr?: string })?.stderr || '';
    const stdout = (err as { stdout?: string })?.stdout || '';
    const msg = `${stderr} ${stdout} ${err instanceof Error ? err.message : String(err)}`.trim();
    if (isProcessGoneMessage(msg)) return null;
    return msg;
  }
}

async function runStopProcessFallback(pids: number[]): Promise<string | null> {
  if (pids.length === 0) return null;
  try {
    await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `Stop-Process -Id ${pids.join(',')} -Force -ErrorAction Stop`,
      ],
      { timeout: 8000, windowsHide: true }
    );
    return null;
  } catch (err: unknown) {
    const stderr = (err as { stderr?: string })?.stderr || '';
    const msg = `${stderr} ${err instanceof Error ? err.message : String(err)}`.trim();
    if (isProcessGoneMessage(msg) || msg.includes('Cannot find a process')) return null;
    return msg;
  }
}

export interface TerminateTreeResult {
  ok: boolean;
  trackedPids: number[];
  survivingPids: number[];
  error?: string;
}

export async function terminateProcessTreeVerified(
  seedPids: number[],
  timeoutMs = Number(process.env.SERVICEDECK_STOP_TIMEOUT_MS || 5000)
): Promise<TerminateTreeResult> {
  const expanded = await listDescendantPids(seedPids);
  const allPids = Array.from(new Set([...expanded, ...seedPids])).filter(
    (p) => Number.isFinite(p) && p > 0
  );
  if (allPids.length === 0) {
    return { ok: true, trackedPids: [], survivingPids: [] };
  }

  const errors: string[] = [];

  // 1. Try taskkill /T /F on each seed root first
  for (const pid of seedPids) {
    if (!Number.isFinite(pid) || pid <= 0) continue;
    const err = await runTaskkill(pid, true);
    if (err) errors.push(`taskkill(${pid}): ${err}`);
  }

  // 2. Check for any surviving descendants and terminate leaves-first
  let surviving = await getAlivePids(allPids);
  if (surviving.length > 0) {
    for (const pid of surviving) {
      const err = await runTaskkill(pid, false);
      if (err) errors.push(`taskkill(${pid}): ${err}`);
    }
    surviving = await getAlivePids(allPids);
  }

  // 3. Fallback to PowerShell Stop-Process if still alive
  if (surviving.length > 0) {
    const fbErr = await runStopProcessFallback(surviving);
    if (fbErr) errors.push(`Stop-Process: ${fbErr}`);
  }

  // 4. Poll until all tracked PIDs actually exit or timeout expires
  const deadline = Date.now() + Math.max(300, timeoutMs);
  while (true) {
    surviving = await getAlivePids(allPids);
    if (surviving.length === 0) {
      return { ok: true, trackedPids: allPids, survivingPids: [] };
    }
    if (Date.now() >= deadline) {
      const reason =
        errors.length > 0
          ? errors[0]
          : `等待进程退出超时 (${timeoutMs}ms)`;
      return {
        ok: false,
        trackedPids: allPids,
        survivingPids: surviving,
        error: `以下进程未能终止 PID=[${surviving.join(', ')}]: ${reason}`,
      };
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

export async function killProcessTree(pid: number): Promise<void> {
  if (!Number.isFinite(pid) || pid <= 0) {
    throw new Error('无效的 PID');
  }
  const res = await terminateProcessTreeVerified([pid]);
  if (!res.ok) {
    throw new Error(res.error || `无法终止进程树 PID ${pid}`);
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
