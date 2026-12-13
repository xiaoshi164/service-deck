export async function resolve(specifier, context, nextResolve) {
  const parent = String(context.parentURL || '');
  if (parent.endsWith('.spec.mjs')) {
    let allowed =
      specifier === '@playwright/test' ||
      specifier === '../sd-helpers.mjs' ||
      specifier === './sd-helpers.mjs';
    if (!allowed && specifier.startsWith('file://') && parent.startsWith('file://')) {
      const parentHelperUrl = new URL('../sd-helpers.mjs', parent).href;
      const localHelperUrl = new URL('./sd-helpers.mjs', parent).href;
      allowed =
        specifier === parentHelperUrl ||
        specifier === localHelperUrl ||
        specifier.includes('/node_modules/@playwright/test/') ||
        specifier.includes('/node_modules/playwright/');
    }
    if (!allowed) {
      throw new Error(`[ServiceDeck Sandbox] 禁止测试脚本导入未授权模块: ${specifier}`);
    }
  }
  return nextResolve(specifier, context);
}
