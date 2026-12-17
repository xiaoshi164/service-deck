import type { BrowserActionKind } from './types.js';

export const actionNames: Record<BrowserActionKind, string> = {
  goto: '打开页面', wait_selector: '等待元素', fill: '填写', click: '点击',
  press: '按键', wait: '等待', assert_text: '验证文本', assert_url: '验证地址', screenshot: '截图',
};
