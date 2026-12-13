import { register } from 'node:module';

try {
  if (typeof register === 'function') {
    register(new URL('./sd-loader-hooks.mjs', import.meta.url).href);
  }
} catch {
  // ignore on older Node runtimes
}

function isCalledFromSpec() {
  return String(new Error().stack || '').includes('.spec.mjs');
}

for (const prop of ['getBuiltinModule', 'binding', 'dlopen', '_linkedBinding']) {
  const orig = process[prop];
  if (typeof orig === 'function') {
    process[prop] = function (...args) {
      if (isCalledFromSpec()) {
        throw new Error(`[ServiceDeck Sandbox] 禁止测试脚本调用受限接口 process.${prop}`);
      }
      return orig.apply(this, args);
    };
  }
}

const origKill = process.kill;
if (typeof origKill === 'function') {
  process.kill = function (...args) {
    if (isCalledFromSpec()) {
      throw new Error('[ServiceDeck Sandbox] 禁止测试脚本调用 process.kill');
    }
    return origKill.apply(this, args);
  };
}

const origFetch = globalThis.fetch;
if (typeof origFetch === 'function') {
  globalThis.fetch = async function (input, init) {
    if (isCalledFromSpec()) {
      const rawUrl =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : String(input?.url || '');
      const parsed = new URL(rawUrl);
      if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(parsed.hostname)) {
        throw new Error(`[ServiceDeck Sandbox] 禁止测试脚本请求非本机回环地址: ${parsed.href}`);
      }
    }
    return origFetch.call(this, input, init);
  };
}
