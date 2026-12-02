import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

function readDevAuthToken(): string | null {
  const envTok = process.env.SERVICEDECK_TOKEN?.trim();
  if (envTok) return envTok;
  const dataDir = process.env.SERVICEDECK_DATA_DIR
    ? path.resolve(process.env.SERVICEDECK_DATA_DIR)
    : path.resolve(process.cwd(), 'data');
  const tokenPath = path.join(dataDir, 'auth.token');
  try {
    if (fs.existsSync(tokenPath)) {
      const t = fs.readFileSync(tokenPath, 'utf-8').trim();
      if (t) return t;
    }
  } catch {
    // ignore
  }
  return null;
}

function resolveDevBackendPort(): number {
  const envPort = Number(process.env.SERVICEDECK_PORT || process.env.LAUNCHER_PORT);
  if (Number.isFinite(envPort) && envPort > 0) return envPort;
  const dataDir = process.env.SERVICEDECK_DATA_DIR
    ? path.resolve(process.env.SERVICEDECK_DATA_DIR)
    : path.resolve(process.cwd(), 'data');
  const instancePath = path.join(dataDir, 'instance.json');
  try {
    if (fs.existsSync(instancePath)) {
      const parsed = JSON.parse(fs.readFileSync(instancePath, 'utf-8')) as { port?: number };
      if (parsed.port && parsed.port > 0) return parsed.port;
    }
  } catch {
    // ignore
  }
  return 19527;
}

const backendPort = resolveDevBackendPort();

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5179,
    proxy: {
      '/api': {
        target: `http://127.0.0.1:${backendPort}`,
        changeOrigin: true,
        configure: (proxy) => {
          proxy.on('proxyReq', (proxyReq) => {
            const tok = readDevAuthToken();
            if (tok && !proxyReq.getHeader('authorization')) {
              proxyReq.setHeader('Authorization', `Bearer ${tok}`);
            }
          });
        },
      },
      '/mcp': {
        target: `http://127.0.0.1:${backendPort}`,
        changeOrigin: true,
        configure: (proxy) => {
          proxy.on('proxyReq', (proxyReq) => {
            const tok = readDevAuthToken();
            if (tok && !proxyReq.getHeader('authorization')) {
              proxyReq.setHeader('Authorization', `Bearer ${tok}`);
            }
          });
        },
      },
      '/ws': {
        target: `ws://127.0.0.1:${backendPort}`,
        ws: true,
        configure: (proxy) => {
          proxy.on('proxyReqWs', (proxyReq) => {
            const tok = readDevAuthToken();
            if (tok && !proxyReq.getHeader('authorization')) {
              proxyReq.setHeader('Authorization', `Bearer ${tok}`);
            }
          });
        },
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
