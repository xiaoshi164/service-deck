import { useEffect, useState } from 'react';
import { api } from './api';

export function parseWslFolder(path: string): { distro: string; cwd: string } | undefined {
  const unquotedPath = path.trim().replace(/^"(.*)"$/, '$1');
  const match = /^\\\\(?:\?\\UNC\\)?(?:wsl\.localhost|wsl\$)\\([^\\]+)(?:\\(.*))?$/i
    .exec(unquotedPath.replaceAll('/', '\\'));
  if (!match) return undefined;
  return { distro: match[1], cwd: '/' + (match[2] || '').replaceAll('\\', '/') };
}

export function windowsPathToWslPath(raw: string): string | undefined {
  let trimmed = raw.trim().replace(/^"(.*)"$/, '$1').trim();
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

export function wslPathToWindowsPath(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') || trimmed.includes('\0')) return undefined;
  const parts: string[] = [];
  for (const segment of trimmed.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  if (parts.length < 2 || parts[0] !== 'mnt' || !/^[A-Za-z]$/.test(parts[1])) {
    return undefined;
  }
  const drive = parts[1].toUpperCase();
  const rest = parts.slice(2);
  if (rest.some((seg) => /[\\:]/.test(seg))) return undefined;
  return rest.length > 0 ? `${drive}:\\${rest.join('\\')}` : `${drive}:\\`;
}

export function normalizeWslInputPath(
  raw: string,
): { distro?: string; cwd: string; mappedFromWindows?: boolean } | undefined {
  const wslFolder = parseWslFolder(raw);
  if (wslFolder) return wslFolder;
  const fromWindows = windowsPathToWslPath(raw);
  if (fromWindows) return { cwd: fromWindows, mappedFromWindows: true };
  const trimmed = raw.trim();
  if (trimmed.startsWith('/') && !trimmed.includes('\0')) {
    return { cwd: trimmed };
  }
  return undefined;
}

export function useWslDistros(enabled: boolean, initial = '', preferred?: string) {
  const [distro, setDistro] = useState(initial);
  const [distros, setDistros] = useState<string[]>([]);
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    if (!enabled) return;
    let current = true;
    setUnavailable(false);
    void api.listWslDistros().then(({ distros: names }) => {
      if (!current) return;
      setDistros(names);
      setUnavailable(names.length === 0);
      const suggested = names.find((name) => name === preferred) ?? (names.length === 1 ? names[0] : '');
      setDistro((value) => value || suggested);
    }).catch(() => {
      if (current) {
        setDistros([]);
        setUnavailable(true);
      }
    });
    return () => { current = false; };
  }, [enabled, preferred]);

  return { distro, setDistro, distros, unavailable };
}
