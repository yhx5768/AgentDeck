// 系统回执里的「打开任务卡」链接形态回归。
//
// Bug：回执正文原来是 Markdown 相对链接 `[打开任务卡](/?view=board&task=…)`。
// md() 会把以 / 开头的 href 交给 parseFileLink，当成工作区文件路径 —— 点击不
// 跳看板，而是打开文件预览并报「文件不存在」。修复：服务端注入回执时用绝对
// URL（public_base_url → trusted_origins → 请求 host → listen，与产物链接
// 同一套 artifactBaseURL）。
//
// 这里走真实渲染路径（marked + DOMPurify + 真实 md()），钉住：
//   绝对 http(s) 深链 → 普通外链（target=_blank、无 data-file-path）；
//   旧的相对形态 → 会被误判成文件链接（说明为什么必须用绝对 URL）。
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { JSDOM } = require('jsdom');

const WEB = path.resolve(__dirname, '../../web');
const src = fs.readFileSync(path.join(WEB, 'app.js'), 'utf8');

// 跳过注释/字符串的括号配对扫描（md() 的注释里有撇号）。
function grabFn(name) {
  const s = src.indexOf('function ' + name + '(');
  if (s < 0) throw new Error('找不到函数 ' + name);
  const b = src.indexOf('{', s);
  let d = 0, q = null;
  for (let i = b; i < src.length; i++) {
    const c = src[i], p = src[i - 1];
    if (q) { if (c === q && p !== '\\') q = null; continue; }
    if (c === '/' && src[i + 1] === '/') { const nl = src.indexOf('\n', i); i = nl < 0 ? src.length : nl; continue; }
    if (c === '/' && src[i + 1] === '*') { const e = src.indexOf('*/', i + 2); i = e < 0 ? src.length : e + 2; continue; }
    if (c === '"' || c === "'" || c === '`') { q = c; continue; }
    if (c === '{') d++;
    else if (c === '}') { d--; if (!d) return src.slice(s, i + 1); }
  }
  throw new Error(name + ' 括号不配对');
}

// 摘出 `const md = (text, opts) => { ... }` 箭头函数。
function grabArrow(name) {
  const start = src.indexOf('const ' + name + ' = (');
  if (start < 0) throw new Error('找不到 ' + name);
  const b = src.indexOf('{', start);
  let d = 0, q = null;
  for (let i = b; i < src.length; i++) {
    const c = src[i], p = src[i - 1];
    if (q) { if (c === q && p !== '\\') q = null; continue; }
    if (c === '/' && src[i + 1] === '/') { const nl = src.indexOf('\n', i); i = nl < 0 ? src.length : nl; continue; }
    if (c === '/' && src[i + 1] === '*') { const e = src.indexOf('*/', i + 2); i = e < 0 ? src.length : e + 2; continue; }
    if (c === '"' || c === "'" || c === '`') { q = c; continue; }
    if (c === '{') d++;
    else if (c === '}') { d--; if (!d) return src.slice(start, i + 1); }
  }
  throw new Error(name + ' 括号不配对');
}

function grabLine(needle) {
  const i = src.indexOf(needle);
  if (i < 0) throw new Error('找不到: ' + needle);
  const end = src.indexOf('\n', i);
  return src.slice(i, end).trim();
}

const dom = new JSDOM('<!doctype html><html><body></body></html>',
  { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://ccview.xpsl.soarx.cn/' });
const w = dom.window;
w.eval(fs.readFileSync(path.join(WEB, 'vendor', 'marked.min.js'), 'utf8'));
w.eval(fs.readFileSync(path.join(WEB, 'vendor', 'purify.min.js'), 'utf8'));
w.eval(`
const state = { current: { cwd: '/ws/project' } };
${grabLine('const CJK_TRAIL_RE')}
function guardSingleTilde(t) { return String(t || ''); } // 回执正文无孤立 ~，简化
${grabFn('fixCjkAutolink')}
${grabFn('fixLocalImages')}
${grabFn('parseFileLink')}
${grabFn('boardTaskLinkTarget')}
const CODE_COPY_ICON = '';
const HTML_FS_ICON = '';
function buildCodeBlockNode(pre) { return pre; }
function buildHtmlArtifactNode(pre) { return pre; }
function buildMermaidArtifactNode(pre) { return pre; }
${grabArrow('md')}
window.__md = md;
`);

function renderLink(mdText) {
  const holder = w.document.createElement('div');
  holder.innerHTML = w.__md(mdText);
  return holder.querySelector('a');
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('绝对 http(s) 同源卡片深链被标记为“当前页开卡”，不新标签打开', () => {
  const a = renderLink('回执\n- 卡片：[打开任务卡](https://ccview.xpsl.soarx.cn/?view=board&task=T-1)');
  assert.ok(a, '应有链接');
  assert.strictEqual(a.getAttribute('href'), 'https://ccview.xpsl.soarx.cn/?view=board&task=T-1');
  assert.strictEqual(a.dataset.boardTask, 'T-1', '要打上 data-board-task 交给委托拦截');
  assert.strictEqual(a.hasAttribute('target'), false, '不能再新标签打开整页看板');
  assert.strictEqual(a.hasAttribute('data-file-path'), false, '不能被当成工作区文件');
  assert.ok(a.classList.contains('board-task-link'));
});

test('历史旧形态的相对深链同样被标记为“当前页开卡”', () => {
  // 旧回执正文不会被回写，md() 必须自己识别站内深链并交给点击委托。
  const a = renderLink('- 卡片：[打开任务卡](/?view=board&task=T-1)');
  assert.ok(a, '应有链接');
  assert.strictEqual(a.dataset.boardTask, 'T-1');
  assert.strictEqual(a.hasAttribute('data-file-path'), false, '不能被当成工作区文件');
  assert.strictEqual(a.getAttribute('href'), '/?view=board&task=T-1', 'href 不能被改成 #');
  assert.strictEqual(a.hasAttribute('target'), false);
  assert.ok(a.classList.contains('board-task-link'));
});

test('旧形态的 /index.html 深链同样被标记为“当前页开卡”', () => {
  const a = renderLink('[打开任务卡](/index.html?view=board&task=T-1)');
  assert.ok(a);
  assert.strictEqual(a.dataset.boardTask, 'T-1');
  assert.strictEqual(a.hasAttribute('data-file-path'), false);
  assert.strictEqual(a.getAttribute('href'), '/index.html?view=board&task=T-1');
});

test('外部链接 / 非看板 query 不拦截，仍新标签打开', () => {
  const ext = renderLink('[外部](https://example.com/?view=board&task=T-1)');
  assert.ok(ext && !ext.dataset.boardTask && ext.getAttribute('target') === '_blank', '外部站点不拦');

  const other = renderLink('[统计](/?view=stats&task=T-1)');
  assert.ok(other && !other.dataset.boardTask, 'view 不是 board 不拦');
  const noTask = renderLink('[看板](/?view=board)');
  assert.ok(noTask && !noTask.dataset.boardTask, '没有 task 参数不拦');
  const file = renderLink('[文件](/ws/project/docs/a.md)');
  assert.ok(file && file.hasAttribute('data-file-path'), '本地文件仍走文件预览');
});

test('绝对深链的 query 与现有看板深链消费格式一致', () => {
  const a = renderLink('[打开任务卡](https://deck.example/base/?view=board&task=T-1)');
  const u = new URL(a.getAttribute('href'));
  assert.strictEqual(u.searchParams.get('view'), 'board');
  assert.strictEqual(u.searchParams.get('task'), 'T-1');
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log('ok   ' + t.name);
    } catch (e) {
      failed++;
      console.error('FAIL ' + t.name + '\n     ' + (e && e.stack ? e.stack.split('\n')[0] : e));
    }
  }
  if (failed) {
    console.error(`\n${failed} 个测试失败`);
    process.exit(1);
  }
  console.log('\n全部通过');
})();
