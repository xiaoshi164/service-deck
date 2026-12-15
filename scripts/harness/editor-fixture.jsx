import React from 'react';
import { createRoot } from 'react-dom/client';
import { ServiceFilesPanel } from '../../src/components/ServiceFilesPanel';
import { api } from '../../src/lib/api';

const result = document.querySelector('#result');
const wait = () => new Promise(resolve => setTimeout(resolve, 40));
async function until(check, label) {
  for (let i = 0; i < 25; i++) {
    if (check()) return;
    await wait();
  }
  throw new Error(label);
}

async function verify() {
  const files = ['a.ts', 'b.ts'].map(path => ({
    path, name: path, content: 'initial ' + path, size: 12, mtimeMs: 1, isBinary: false,
  }));
  let resolveReload;
  let copied;
  let openedService;
  api.openServiceFolder = async id => { openedService = id; };
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { copied = text; } } });
  api.getServiceFileTree = async () => ({ entries: files });
  api.getServiceFileContent = async (_, path) => files.find(f => f.path === path);
  api.getServiceFileLineBlame = async () => ({
    available: true, isGitRepo: true, author: 'Demo', summary: 'example', commit: 'abc12345',
  });
  localStorage.setItem('servicedeck.editor.sessions.v1', JSON.stringify({
    demo: { openPaths: files.map(f => f.path), activePath: 'a.ts' },
  }));
  createRoot(document.querySelector('#root')).render(
    <ServiceFilesPanel service={{ id: 'demo', cwd: 'test' }} isRunning={false} />
  );
  const tag = () => document.querySelector('span.pointer-events-auto');
  await until(tag, 'Missing Git annotation');
  document.querySelector('button[title="打开文件夹：test"]').click();
  if (openedService !== 'demo' || copied !== undefined) throw new Error('Folder action did not open the project');
  tag().dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  const copy = () => [...document.querySelectorAll('button')].find(b => b.textContent.includes('复制 Commit'));
  await until(copy, 'Missing commit details');
  const rect = copy().getBoundingClientRect();
  const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
  if (!copy().contains(hit)) throw new Error('Commit button clipped or not interactive');
  hit.click();
  await until(() => copied === 'abc12345', 'Copy did not reach clipboard');

  api.getServiceFileContent = () => new Promise(resolve => { resolveReload = resolve; });
  const reload = () => document.querySelector('button[title="从磁盘重新加载"]').click();
  const tab = path => document.querySelector('div[title="' + path + '"]').click();
  const editor = () => document.querySelector('textarea');
  editor().setSelectionRange(1, 2);
  reload();
  await wait();
  tab('b.ts');
  await until(() => editor().value === files[1].content, 'Tab switch failed');
  editor().setSelectionRange(3, 5);
  resolveReload({ ...files[0], content: 'new disk text' });
  await wait();
  if (editor().selectionStart !== 3 || editor().selectionEnd !== 5) throw new Error('Other tab selection changed');
  tab('a.ts');
  await until(() => editor().value === 'new disk text', 'Background reload failed');
  editor().setSelectionRange(2, 4);
  reload();
  await wait();
  resolveReload({ ...files[0], content: 'another disk text' });
  await until(() => editor().value === 'another disk text', 'Silent reload failed');
  if (editor().selectionStart !== 2 || editor().selectionEnd !== 4) throw new Error('Lost selection');
  reload();
  await wait();
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
  setter.call(editor(), 'unsaved edit');
  editor().dispatchEvent(new Event('input', { bubbles: true }));
  await until(() => document.querySelector('[title="还原未保存的修改"]'), 'Edit was not registered');
  resolveReload(files[0]);
  await wait();
  if (editor().value !== 'unsaved edit') throw new Error('Reload overwrote a new edit');
  let prompted = false;
  window.confirm = () => { prompted = true; return false; };
  const previousRead = resolveReload;
  reload();
  if (!prompted || previousRead !== resolveReload) throw new Error('Dirty reload ignored cancellation');

  // Verify CRLF files stay pixel-aligned between <textarea> and <pre> highlight backdrop
  const crlfTs = [
    '// 顶部注释 line 1',
    'export function greet(name: string) {',
    '  const url = "/api/v1/hello"; // 行尾注释',
    '  return url + name;',
    '}',
    'const longLine = "' + 'abcdefghij'.repeat(24) + '";',
    ...Array.from({ length: 30 }, (_, i) => 'const item' + i + ' = ' + i + '; // 行 ' + i),
  ].join('\r\n');
  const crlfYml = ['server:', '  port: 8080 # 端口', '  name: "demo"'].join('\r\n');
  const crlfFiles = [
    { path: 'crlf.ts', name: 'crlf.ts', content: crlfTs, size: crlfTs.length, mtimeMs: 2, isBinary: false },
    { path: 'crlf.yml', name: 'crlf.yml', content: crlfYml, size: crlfYml.length, mtimeMs: 2, isBinary: false },
  ];
  let savedPayload = null;
  api.getServiceFileTree = async () => ({ entries: crlfFiles });
  api.getServiceFileContent = async (_, p) => crlfFiles.find(f => f.path === p);
  api.saveServiceFileContent = async (_, body) => {
    savedPayload = body;
    return { ok: true, path: body.path, size: body.content.length, mtimeMs: 3 };
  };
  document.querySelector('button[title="刷新文件树"]').click();
  await until(() => document.querySelector('button[title="crlf.ts"]'), 'Missing crlf.ts in tree');
  document.querySelector('button[title="crlf.ts"]').click();
  await until(() => editor()?.value.includes('顶部注释 line 1'), 'Failed to open crlf.ts');

  const ta = editor();
  const pre = document.querySelector('pre');
  if (!pre) throw new Error('Missing highlight <pre> backdrop');
  if (pre.textContent !== ta.value + '\n') {
    throw new Error('CRLF backdrop text diverged from textarea value');
  }
  const taLineCount = ta.value.split('\n').length;
  const preLineCount = pre.innerText.split('\n').length;
  if (preLineCount !== taLineCount + 1) {
    throw new Error(`CRLF line mismatch: textarea=${taLineCount}, pre=${preLineCount}`);
  }
  document.documentElement.setAttribute('data-crisp-text', 'true');
  if (getComputedStyle(pre).textRendering !== getComputedStyle(ta).textRendering) {
    throw new Error('text-rendering mismatch under data-crisp-text');
  }
  ta.scrollTop = ta.scrollHeight;
  ta.scrollLeft = ta.scrollWidth;
  ta.dispatchEvent(new Event('scroll'));
  if (pre.scrollTop !== ta.scrollTop || pre.scrollLeft !== ta.scrollLeft) {
    throw new Error(`Scroll sync drift: ta=(${ta.scrollLeft},${ta.scrollTop}) pre=(${pre.scrollLeft},${pre.scrollTop})`);
  }

  // Edit & save CRLF file and verify original CRLF line endings are preserved on disk
  setter.call(ta, ta.value + '\n// end');
  ta.dispatchEvent(new Event('input', { bubbles: true }));
  await until(() => !document.querySelector('button[title="保存文件 (Ctrl+S)"]').disabled, 'Save button stayed disabled');
  document.querySelector('button[title="保存文件 (Ctrl+S)"]').click();
  await until(() => savedPayload !== null, 'Save did not complete');
  if (!savedPayload.content.includes('\r\n// end')) {
    throw new Error('CRLF line endings were not preserved on save');
  }

  // Verify CRLF YAML still syntax-highlights keys without adding ghost lines
  document.querySelector('button[title="crlf.yml"]').click();
  await until(() => editor()?.value.includes('port: 8080'), 'Failed to open crlf.yml');
  const ymlPre = document.querySelector('pre');
  if (!ymlPre.querySelector('.syn-key')) {
    throw new Error('CRLF YAML failed to syntax-highlight keys');
  }
  if (ymlPre.textContent !== editor().value + '\n') {
    throw new Error('CRLF YAML backdrop text diverged from textarea');
  }
}

verify().then(() => { result.textContent = 'pass'; }, err => { result.textContent = String(err); });
