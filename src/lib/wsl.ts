import { useEffect, useState } from 'react';
import { api } from './api';

export function parseWslFolder(path: string): { distro: string; cwd: string } | undefined {
  const unquotedPath = path.trim().replace(/^"(.*)"$/, '$1');
  const match = /^\\\\(?:\?\\UNC\\)?(?:wsl\.localhost|wsl\$)\\([^\\]+)(?:\\(.*))?$/i
    .exec(unquotedPath.replaceAll('/', '\\'));
  if (!match) return undefined;
  return { distro: match[1], cwd: '/' + (match[2] || '').replaceAll('\\', '/') };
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
