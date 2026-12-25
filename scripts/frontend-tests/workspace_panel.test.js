// web/workspace.js（工作区面板）的 DOM 契约回归测试。
//
// 这套面板是照着 Codex 桌面端的「右侧文件区」做的：左边文件预览、右边文件树。
// 它的坏处很隐蔽——文件树是懒加载的（点开目录才请求下一层），
// 所以「目录节点在第一次展开时才创建」这件事一旦写错，表现就是
// **点目录没反应**（不报错、没红字，树上就是不展开）。
//
// 能钉住的是 DOM 契约：
//   ① 树行带 data-path，目录排在文件前面；
//   ② 点目录 → 建节点 → 发请求 → 展开出子行（回归点）；
//   ③ 筛选只留命中的节点；
//   ④ 只看改动时只留有 git 标记的文件；
//   ⑤ 打开文件 → 面包屑 + 正文（markdown 走 md()）；
//   ⑥ diff 行按 +/-/@@ 落到不同的 class 上。
//
// jsdom 不做布局：面板宽度、滚动、遮盖主对话这些验不了，仍需人工过一眼。
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { JSDOM } = require('jsdom');

const WEB = path.resolve(__dirname, '../../web');
const src = fs.readFileSync(path.join(WEB, 'workspace.js'), 'utf8');

// 按大括号配对原样摘出一个顶层函数——执行的是真代码，不是抄的副本。
// 扫描器要处理转义（源码里有 '\\\\' 这种字面量）、行注释、块注释和模板字符串，
// 否则配对会跑偏（早先的版本就栽在 '\\' 上）。
function grabFn(name) {
  const s = src.indexOf('function ' + name + '(');
  if (s < 0) throw new Error('找不到函数 ' + name);
  // async function xxx：切片起点在 "function" 上，async 得带上，否则 await 语法错
  const prefix = src.slice(Math.max(0, s - 6), s) === 'async ' ? 'async ' : '';
  const b = src.indexOf('{', s);
  let d = 0, q = null;
  for (let i = b; i < src.length; i++) {
    const c = src[i];
    if (q) {
      if (c === '\\') { i++; continue; } // 转义：下一个字符不是结束符
      if (c === q) q = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { q = c; continue; }
    if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? src.length : end + 1;
      continue;
    }
    // 正则字面量：源码里有 /"/g 这种带引号的，扫成字符串就配错了。
    // 用「前一个有效字符」粗判是除号还是正则开头。
    if (c === '/') {
      const prev = src.slice(b, i).trimEnd().slice(-1);
      if (prev === '' || '(,=:[!&|?{};+-*%^~<>'.includes(prev)) {
        let j = i + 1, inClass = false;
        while (j < src.length) {
          if (src[j] === '\\') { j += 2; continue; }
          if (src[j] === '[') inClass = true;
          else if (src[j] === ']') inClass = false;
          else if (src[j] === '/' && !inClass) break;
          else if (src[j] === '\n') break;
          j++;
        }
        i = j;
        continue;
      }
    }
    if (c === '{') d++;
    else if (c === '}') { d--; if (!d) return prefix + src.slice(s, i + 1); }
  }
  throw new Error(name + ' 括号不配对');
}

function grabConst(name) {
  const m = src.match(new RegExp('const ' + name + '\\s*=\\s*[^;]+;'));
  if (!m) throw new Error('找不到常量 ' + name);
  return m[0];
}

// 树/预览的假数据：根目录两个子目录 + 两个文件。
const TREE_ROOT = [
  { name: 'docs', path: 'docs', dir: true, size: 96, mtime: 1 },
  { name: 'src', path: 'src', dir: true, size: 96, mtime: 1 },
  { name: 'NEW.md', path: 'NEW.md', dir: false, size: 16, mtime: 1 },
  { name: 'README.md', path: 'README.md', dir: false, size: 176, mtime: 1 },
];
const TREE_DOCS = [
  { name: 'notes.md', path: 'docs/notes.md', dir: false, size: 202, mtime: 1 },
];
// 整树搜索的假结果：一个从未展开过的深层文件（回归：懒加载树搜不到）。
const SEARCH_HITS = [
  { name: 'sample-tool-20261026.zip', path: 'work/projects/sample-project/deliverables/sample-tools/sample-tool-20261026.zip', dir: false, size: 1, mtime: 1, ignored: false },
  { name: 'secret.env', path: 'secret.env', dir: false, size: 1, mtime: 1, ignored: true },
];

const calls = [];

const setup = `
const $ = (sel) => document.querySelector(sel);
// jsdom 不做布局：scrollIntoView 没实现，定位相关的调用直接空转
if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = function () {};
// jsdom 没有 CSS.escape（浏览器里是有的），补个够用的转义
const CSS = { escape: (s) => String(s).split('').map((c) => (/[a-zA-Z0-9_-]/.test(c) ? c : String.fromCharCode(92) + c)).join('') };
const state = { current: { id: 's1', cwd: '/tmp/wsdemo' } };
const md = (t) => '<div class="md">' + String(t).replace(/</g, '&lt;') + '</div>';
const renderIcons = () => {};
async function api(url) {
  window.__calls.push(url);
  if (url.includes('/workspace/tree')) {
    const p = decodeURIComponent((url.split('path=')[1] || ''));
    return { entries: p === 'docs' ? window.__treeDocs : window.__treeRoot, skipped: false };
  }
  if (url.includes('/workspace/file')) {
    window.__fileCalls = (window.__fileCalls || 0) + 1;
    if (window.__fileError) throw new Error(window.__fileError);
    const content = window.__fileContent !== undefined ? window.__fileContent : '# 会议纪要\\n\\n正文';
    return { path: 'docs/notes.md', name: 'notes.md', abs: '/tmp/wsdemo/docs/notes.md',
             content, binary: false, truncated: false, size: 20, mtime: 1 };
  }
  if (url.includes('/workspace/search')) {
    const q = decodeURIComponent((url.split('q=')[1] || '')).toLowerCase();
    const entries = window.__search.filter((e) => e.path.toLowerCase().includes(q) || e.name.toLowerCase().includes(q));
    return { q, entries, truncated: false };
  }
  if (url.includes('/workspace/diff')) {
    return { repo: true, path: 'docs/notes.md', unstaged: '@@ -1 +1 @@\\n-old\\n+new', staged: '', diff: '@@ -1 +1 @@\\n-old\\n+new', untracked: false };
  }
  if (url.includes('/workspace/status')) {
    return { repo: true, changes: { 'NEW.md': '??', 'src/main.go': ' M' } };
  }
  return {};
}
${grabConst('WS_OPEN_KEY')}
${grabConst('WS_WIDTH_KEY')}
${grabConst('WS_TABS_KEY')}
${grabConst('wsState')}
${grabConst('WS_CODE_EXT')}
${grabConst('WS_IMAGE_EXT')}
${grabFn('wsExt')}
${grabFn('wsIsImage')}
${grabFn('wsIsCode')}
${grabFn('wsIsMarkdown')}
${grabFn('wsStatusBadge')}
${grabFn('wsRenderTree')}
${grabFn('wsBuildRow')}
${grabFn('wsRenderDir')}
${grabFn('wsRenderSearch')}
${grabFn('wsAbortSearch')}
${grabFn('wsSearchNow')}
${grabFn('wsScheduleSearch')}
${grabFn('wsClearFilter')}
${grabFn('wsLoadDir')}
${grabFn('wsRefreshTree')}
${grabFn('wsToggleDir')}
${grabFn('wsNewId')}
${grabFn('wsStartTab')}
${grabFn('wsDropStartTab')}
${grabFn('wsHomeTab')}
${grabFn('wsFindTab')}
${grabFn('wsActiveTabObj')}
${grabFn('wsPaneTabs')}
${grabFn('wsPaneActiveId')}
${grabFn('wsSetPaneActiveId')}
${grabFn('wsPaneRoot')}
${grabFn('wsPaneVisible')}
${grabFn('wsClampPane')}
${grabFn('wsPaneOfTab')}
${grabFn('wsTabKey')}
${grabFn('wsTabIcon')}
${grabFn('wsTabLabel')}
${grabFn('wsRenderTabs')}
${grabFn('wsApplyTabFileState')}
${grabFn('wsSaveActiveFileState')}
${grabFn('wsSaveSharedFileState')}
${grabFn('wsToggleView')}
${grabFn('wsSetSharedNote')}
${grabFn('wsMoveSharedView')}
${grabFn('wsShowSharedFile')}
${grabFn('wsAttachPaneTerm')}
${grabFn('wsLoadActivePaneFiles')}
${grabFn('wsEnsurePane2StartView')}
${grabFn('wsApplySplitLayout')}
${grabFn('wsSetActivePane')}
${grabFn('wsMergePane2')}
${grabFn('wsToggleSplit')}
${grabFn('wsToggleFullscreen')}
${grabFn('wsSyncViews')}
${grabFn('wsActivateTab')}
${grabFn('wsCloseTab')}
${grabFn('wsOpenFilesTab')}
${grabFn('wsShowStartPage')}
${grabFn('wsOpenBrowserTab')}
${grabFn('wsNewTerminalTab')}
${grabFn('wsEnsureTabs')}
${grabFn('wsRenderAllTabs')}
${grabFn('wsTabDescriptor')}
${grabFn('wsPanePayload')}
${grabFn('wsRestorePaneState')}
${grabFn('wsSaveTabs')}
${grabFn('wsRestoreTabsFromStorage')}
${grabFn('wsSwitchSessionTabs')}
${grabFn('wsFileTab')}
${grabFn('wsLoadFile')}
${grabFn('wsOpenFile')}
${grabFn('wsRenderViewer')}
${grabFn('wsAppendNote')}
${grabFn('wsHumanSize')}
${grabFn('wsShowDiff')}
${grabFn('wsRenderDiff')}
${grabFn('wsEscape')}
${grabFn('wsToggle')}
${grabFn('wsEnsureRoot')}
${grabFn('wsOpenPath')}
${grabFn('wsRevealFile')}
${grabFn('wsRefreshStatus')}
${grabFn('wsRefreshCurrentFile')}
${grabFn('wsRevealDir')}
${grabFn('wsTreeCollapsed')}
${grabFn('wsDownloadURL')}
${grabFn('wsDownload')}
${grabFn('wsInitTips')}
window.__ws = { wsState, wsRenderTree, wsLoadDir, wsRefreshTree, wsToggleDir, wsOpenFile, wsRenderViewer, wsShowDiff, wsOpenPath, wsToggle, wsTreeCollapsed, wsInitTips, wsSearchNow, wsDownloadURL, wsRefreshCurrentFile, wsEnsureTabs, wsNewTerminalTab, wsOpenBrowserTab, wsOpenFilesTab, wsShowStartPage, wsCloseTab, wsActivateTab, wsActiveTabObj, wsRestoreTabsFromStorage, wsToggleSplit, wsToggleFullscreen };
`;

const dom = new JSDOM(
  `<!doctype html><html><body>
     <div id="ws-panel">
       <button id="btn-workspace"></button>
       <div id="ws-crumbs"></div>
       <div id="ws-viewer-body"></div>
       <span id="ws-tree-root"></span>
       <button id="ws-tree-changed"></button>
       <div id="ws-tree"></div>
       <div id="ws-tree-pane">
         <div class="ws-tree-head">
           <button id="ws-tree-toggle" class="icon-btn" data-tip="收起文件树"></button>
           <span id="ws-tree-root"></span>
           <button id="ws-tree-changed" class="ws-changed" data-tip="只看有改动的文件"></button>
         </div>
         <div class="ws-tree-search"><input id="ws-filter"></div>
       </div>
       <button id="ws-diff" class="hidden"></button>
       <button id="ws-source" class="hidden"></button>
       <button id="ws-refresh" class="hidden"></button>
       <button id="ws-download" class="hidden"></button>
       <button id="ws-open" class="hidden"></button>
     </div>
   </body></html>`,
  { runScripts: 'outside-only', pretendToBeVisual: true, url: 'http://localhost/' });
const win = dom.window;
win.__calls = calls;
win.__treeRoot = TREE_ROOT;
win.__treeDocs = TREE_DOCS;
win.__search = SEARCH_HITS;
win.eval(setup);
const { wsState, wsRenderTree, wsLoadDir, wsRefreshTree, wsToggleDir, wsOpenFile, wsRenderViewer, wsShowDiff, wsOpenPath, wsTreeCollapsed, wsSearchNow, wsDownloadURL, wsRefreshCurrentFile, wsEnsureTabs, wsNewTerminalTab, wsOpenBrowserTab, wsOpenFilesTab, wsShowStartPage, wsCloseTab, wsActivateTab, wsActiveTabObj, wsRestoreTabsFromStorage, wsToggleSplit, wsToggleFullscreen } = win.__ws;
const $ = (sel) => win.document.querySelector(sel);
const rows = () => [...win.document.querySelectorAll('#ws-tree .ws-row')].map((r) => r.dataset.path);

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('根目录渲染出带 data-path 的树行，目录排在文件前面', () => {
  wsState.sid = 's1';
  wsState.root = '/tmp/wsdemo';
  wsState.dirs = { '': { entries: TREE_ROOT, loaded: true, expanded: true } };
  wsState.changes = {};
  wsState.filter = '';
  wsState.onlyChanged = false;
  wsRenderTree();
  assert.deepStrictEqual(rows(), ['docs', 'src', 'NEW.md', 'README.md']);
});

test('点目录会建节点、发请求并展开出子行（回归：点目录没反应）', async () => {
  wsState.dirs = { '': { entries: TREE_ROOT, loaded: true, expanded: true } };
  calls.length = 0;
  wsToggleDir('docs');
  assert.strictEqual(wsState.dirs['docs'].expanded, true, '目录节点应被建出来并标记为展开');
  await new Promise((r) => setTimeout(r, 0)); // 等 wsLoadDir 的 promise 落地
  assert.ok(calls.some((u) => u.includes('workspace/tree') && u.includes('path=docs')),
    '应请求 docs 子目录，实际请求：' + JSON.stringify(calls));
  assert.ok(rows().includes('docs/notes.md'), '展开后应出现 docs/notes.md 行，实际：' + JSON.stringify(rows()));
});

test('筛选走整树搜索：没展开过的深层文件按文件名也能找到', async () => {
  wsState.dirs = { '': { entries: TREE_ROOT, loaded: true, expanded: true } };
  wsState.filter = 'sample-tool';
  await wsSearchNow('sample-tool');
  assert.deepStrictEqual(rows(),
    ['work/projects/sample-project/deliverables/sample-tools/sample-tool-20261026.zip']);
  wsState.filter = '';
  wsRenderTree();
});

test('筛选支持完整相对路径，并显示 git 忽略标记', async () => {
  wsState.filter = 'work/projects/sample-project';
  await wsSearchNow(wsState.filter);
  assert.ok(rows().includes('work/projects/sample-project/deliverables/sample-tools/sample-tool-20261026.zip'),
    '输入完整相对路径也要能命中：' + JSON.stringify(rows()));
  wsState.filter = '';
  wsRenderTree();
});

test('git 忽略的文件仍然渲染，并带「git 忽略」标记', () => {
  wsState.dirs = { '': { entries: SEARCH_HITS, loaded: true, expanded: true } };
  wsState.filter = '';
  wsRenderTree();
  const row = win.document.querySelector('.ws-row[data-path="secret.env"]');
  assert.ok(row, '被忽略的文件不能被隐藏');
  const tag = row.querySelector('.ws-tag-ignored');
  assert.ok(tag, '应带 git 忽略标记');
  assert.strictEqual(tag.textContent, 'git 忽略');
});

test('下载地址走会话工作区接口并对路径编码', () => {
  wsState.sid = 's1';
  assert.strictEqual(
    wsDownloadURL('work/a b.zip'),
    '/api/sessions/s1/workspace/download?path=work%2Fa%20b.zip');
});

test('只看改动时只留有 git 标记的文件', () => {
  wsState.dirs = { '': { entries: TREE_ROOT, loaded: true, expanded: true } };
  wsState.changes = { 'NEW.md': '??', 'src/main.go': ' M' };
  wsState.onlyChanged = true;
  wsRenderTree();
  assert.deepStrictEqual(rows(), ['NEW.md'], '只有 NEW.md 在这个目录里被标记过');
  wsState.onlyChanged = false;
  wsState.changes = {};
});

test('打开文件后面包屑和正文都出来，markdown 走 md()', async () => {
  await wsOpenFile('docs/notes.md');
  assert.strictEqual($('#ws-crumbs').textContent, 'docs/notes.md');
  const body = $('#ws-viewer-body').innerHTML;
  assert.ok(body.includes('会议纪要'), '正文应渲染出来：' + body);
  assert.ok(body.includes('class="md"'), 'markdown 应走 md()：' + body);
  assert.ok(!$('#ws-source').classList.contains('hidden'), '源码按钮应可见');
  assert.ok($('#ws-diff').classList.contains('hidden') === false, '改动按钮应可见');
});

test('图片文件（binary=true）直接渲染预览，不再提示「二进制文件，无法预览」', () => {
  const prevFile = wsState.file;
  const prevMode = wsState.mode;
  wsState.file = {
    path: 'images/p002/ernie_base.png', name: 'ernie_base.png',
    abs: '/tmp/wsdemo/images/p002/ernie_base.png',
    binary: true, truncated: false, size: 2048, mtime: 1, loading: false,
  };
  wsState.mode = 'preview';
  wsRenderViewer();
  const body = $('#ws-viewer-body');
  const img = body.querySelector('img.ws-image');
  assert.ok(img, '应渲染 <img class="ws-image">：' + body.innerHTML);
  assert.strictEqual(img.getAttribute('src'),
    '/api/image?path=' + encodeURIComponent('/tmp/wsdemo/images/p002/ernie_base.png'));
  assert.ok(!body.textContent.includes('二进制文件'), '不应再显示二进制无法预览提示');
  assert.ok($('#ws-source').classList.contains('hidden'), '二进制图片不显示源码切换');
  wsState.file = prevFile;
  wsState.mode = prevMode;
});

// 全局 reset 是 `* { margin: 0; padding: 0; }`，所以 Markdown 正文的段间距一旦
// 不在 .ws-md 里补，整篇就会黏成一片（用户反馈过「行间距太小、太挤」）。
// jsdom 不做布局，这里只钉「规则写没写、写在哪个选择器上」。
test('markdown 正文有行距和块间距（reset 之后要自己补）', () => {
  const css = fs.readFileSync(path.join(WEB, 'style.css'), 'utf8');
  const rule = (sel) => {
    const m = css.match(new RegExp(sel + '[^{]*\\{([^}]*)\\}'));
    assert.ok(m, 'style.css 里应有 ' + sel + ' 规则');
    return m[1];
  };
  const md = rule('\\.ws-md');
  assert.ok(/line-height:\s*var\(--lh-relaxed\)/.test(md), '.ws-md 行距应放宽到 --lh-relaxed');
  assert.ok(/font-size:\s*var\(--fs-base\)/.test(md), '.ws-md 字号不应比聊天区小一档');
  assert.ok(/margin:/.test(rule('\\.ws-md p')), '段落之间要有间距');
  assert.ok(/margin:/.test(rule('\\.ws-md h1')), '标题要有间距');
  assert.ok(/margin:/.test(rule('\\.ws-md ul')), '列表要有间距');
  assert.ok(/padding|background/.test(rule('\\.ws-md pre')), '代码块要有壳，不能是裸文本');
});

test('改动视图按 +/-/@@ 给不同的 class', async () => {
  await wsShowDiff();
  const diff = $('#ws-viewer-body').innerHTML;
  assert.ok(diff.includes('ws-diff-add'), '新增行应有 ws-diff-add');
  assert.ok(diff.includes('ws-diff-del'), '删除行应有 ws-diff-del');
  assert.ok(diff.includes('ws-diff-hunk'), '@@ 行应有 ws-diff-hunk');
  assert.ok($('#ws-diff').classList.contains('active'), '改动按钮应处于选中态');
});

test('点消息里的文件链接 → 工作区面板（工作区内的文件）', async () => {
  wsState.sid = 's1';
  wsState.root = '/tmp/wsdemo';
  wsState.dirs = { '': { entries: TREE_ROOT, loaded: true, expanded: true } };
  const handled = wsOpenPath('/tmp/wsdemo/docs/notes.md', 3);
  assert.strictEqual(handled, true, '工作区内的文件应交给工作区面板处理');
  await new Promise((r) => setTimeout(r, 0));
  assert.strictEqual(wsState.file && wsState.file.path, 'docs/notes.md', '应换成相对路径打开');
  assert.strictEqual(wsState.line, 3, '链接里的行号要带过来');
});

test('工作区外的文件不交给工作区面板（退回旧预览浮层）', () => {
  wsState.sid = 's1';
  wsState.root = '/tmp/wsdemo';
  assert.strictEqual(wsOpenPath('/etc/hosts', 0), false, '工作区外的文件必须返回 false');
  assert.strictEqual(wsOpenPath('/tmp/别的项目/x.md', 0), false, '别的项目的文件必须返回 false');
});

test('文件树可折叠：折叠态只留窄条，按钮提示跟着换', () => {
  const pane = win.document.querySelector('#ws-tree-pane');
  const btn = win.document.querySelector('#ws-tree-toggle');
  wsTreeCollapsed(true);
  assert.ok(pane.classList.contains('collapsed'), '折叠后应带 collapsed 类');
  assert.strictEqual(btn.dataset.tip, '展开文件树', '按钮提示要改成「展开文件树」');
  wsTreeCollapsed(false);
  assert.ok(!pane.classList.contains('collapsed'), '再点一次应展开');
  assert.strictEqual(btn.dataset.tip, '收起文件树，把宽度让给预览区');
});

test('悬浮图标按钮会弹出说明（真的跑一次 mouseover）', async () => {
  const { wsInitTips } = win.__ws;
  wsInitTips();
  const btn = win.document.querySelector('#ws-tree-toggle');
  assert.ok(btn.dataset.tip, '按钮应带 data-tip');
  btn.dispatchEvent(new win.MouseEvent('mouseover', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 250)); // 等 150ms 的显示延迟
  const tip = win.document.querySelector('.ws-tip');
  assert.ok(tip, '应生成 tooltip 元素');
  assert.strictEqual(tip.textContent, btn.dataset.tip, 'tooltip 文案应等于 data-tip');
  assert.notStrictEqual(tip.style.display, 'none', 'tooltip 应可见');
  // 移开后收掉
  btn.dispatchEvent(new win.MouseEvent('mouseout', { bubbles: true, relatedTarget: win.document.body }));
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(tip.style.display, 'none', '移开后 tooltip 应隐藏');
});

test('多标签：每个文件一个标签，重复打开复用，关闭后回到相邻标签', async () => {
  wsState.tabs = [];
  wsState.activeTab = '';
  wsState.sid = 's1';
  wsState.root = '/tmp/wsdemo';
  wsState.open = true;
  wsEnsureTabs();
  assert.strictEqual(wsState.tabs.length, 1);
  assert.strictEqual(wsState.tabs[0].type, 'start', '首次打开应停在开始页');

  await wsOpenFile('docs/notes.md');
  assert.ok(!wsState.tabs.some((t) => t.type === 'start'), '打开文件后开始页应被替换');
  await wsOpenFile('README.md');
  assert.strictEqual(wsState.tabs.filter((t) => t.type === 'file').length, 2,
    '两个文件应各占一个标签');
  assert.strictEqual(wsActiveTabObj().path, 'README.md', '新打开的文件应成为活动标签');

  await wsOpenFile('docs/notes.md');
  assert.strictEqual(wsState.tabs.filter((t) => t.type === 'file').length, 2,
    '同一路径重复打开应复用已有标签，不该再开一个');
  assert.strictEqual(wsActiveTabObj().path, 'docs/notes.md');

  const notes = wsState.tabs.find((t) => t.path === 'docs/notes.md');
  const readme = wsState.tabs.find((t) => t.path === 'README.md');
  wsCloseTab(readme.id);
  assert.ok(!wsState.tabs.some((t) => t.id === readme.id), '关闭后标签应从集合里移除');
  assert.strictEqual(wsState.activeTab, notes.id, '关掉当前标签后应切到相邻标签');
  assert.strictEqual(wsState.file.path, 'docs/notes.md', '活动标签的文件状态要跟着恢复');
});

test('终端 / 浏览器标签：新建、复用与关闭', () => {
  wsState.tabs = [];
  wsState.activeTab = '';
  wsState.sid = 's1';
  wsState.open = true;
  wsEnsureTabs();

  wsNewTerminalTab();
  const term = wsState.tabs.find((t) => t.type === 'term');
  assert.ok(term, '应创建一个终端标签');
  assert.strictEqual(wsActiveTabObj().type, 'term');

  wsOpenBrowserTab();
  wsOpenBrowserTab();
  assert.strictEqual(wsState.tabs.filter((t) => t.type === 'browser').length, 1,
    '浏览器标签应复用，不该重复创建');
  assert.strictEqual(wsActiveTabObj().type, 'browser');

  wsCloseTab(term.id);
  assert.ok(!wsState.tabs.some((t) => t.id === term.id), '终端标签可以关闭');
  assert.strictEqual(wsActiveTabObj().type, 'browser', '关掉非活动标签不应切走');

  wsCloseTab(wsState.tabs.find((t) => t.type === 'browser').id);
  assert.strictEqual(wsActiveTabObj().type, 'start', '全部内容关掉后应回到开始页');
});

test('开始页三个入口：工作区文件 / 新建终端 / 浏览器', () => {
  wsState.tabs = [];
  wsState.activeTab = '';
  wsState.sid = 's1';
  wsState.open = true;
  wsEnsureTabs();
  assert.strictEqual(wsActiveTabObj().type, 'start');

  wsOpenFilesTab();
  assert.strictEqual(wsActiveTabObj().type, 'files', '工作区文件入口应打开文件树首页');
  assert.ok(!wsState.tabs.some((t) => t.type === 'start'), '开始页应让位给内容标签');

  wsState.tabs = [];
  wsState.activeTab = '';
  wsEnsureTabs();
  wsNewTerminalTab();
  assert.strictEqual(wsActiveTabObj().type, 'term', '新建终端入口应打开终端标签');

  wsState.tabs = [];
  wsState.activeTab = '';
  wsEnsureTabs();
  wsOpenBrowserTab();
  assert.strictEqual(wsActiveTabObj().type, 'browser', '浏览器入口应打开浏览器标签');
});

test('+ 先回到开始页；选择后开始页被替换，已有标签保留', () => {
  wsState.tabs = [];
  wsState.activeTab = '';
  wsState.sid = 's1';
  wsState.open = true;
  wsEnsureTabs();
  wsNewTerminalTab();
  const term = wsActiveTabObj();
  assert.strictEqual(term.type, 'term');

  wsShowStartPage();
  assert.strictEqual(wsActiveTabObj().type, 'start', '+ 应切到开始页');
  assert.strictEqual(wsState.tabs.filter((t) => t.type === 'start').length, 1,
    '开始页只应有一个');
  assert.ok(wsState.tabs.some((t) => t.id === term.id), '已有标签不能被 + 丢掉');

  // 再点一次 + 仍只激活同一个开始页。
  wsShowStartPage();
  assert.strictEqual(wsState.tabs.filter((t) => t.type === 'start').length, 1);

  wsNewTerminalTab();
  assert.ok(!wsState.tabs.some((t) => t.type === 'start'), '选择后开始页应被替换掉');
  assert.ok(wsState.tabs.some((t) => t.id === term.id), '已有终端标签应保留');
  assert.strictEqual(wsActiveTabObj().type, 'term');

  // 已有内容标签时，开始页的 × 也能关掉（回到前一个内容标签）。
  wsShowStartPage();
  const startId = wsActiveTabObj().id;
  wsCloseTab(startId);
  assert.strictEqual(wsActiveTabObj().type, 'term', '关掉开始页应回到内容标签');
});

test('文件标签可关闭；最后关掉内容回到开始页', () => {
  wsState.tabs = [];
  wsState.activeTab = '';
  wsState.sid = 's1';
  wsState.open = true;
  wsEnsureTabs();
  wsOpenFilesTab();
  const files = wsActiveTabObj();
  assert.strictEqual(files.type, 'files', '工作区文件入口应打开文件标签');
  wsCloseTab(files.id);
  assert.strictEqual(wsActiveTabObj().type, 'start', '文件标签关掉后应回到开始页');
});

test('只保存了文件标签（没有内容）时，按空态恢复成开始页', () => {
  const key = 'cc-webui:ws-tabs:v2:s1';
  win.localStorage.setItem(key, JSON.stringify({ tabs: [{ type: 'files' }], active: 'files:' }));
  wsState.tabs = [];
  wsState.activeTab = '';
  wsState.sid = 's1';
  wsState.open = true;
  wsRestoreTabsFromStorage('s1');
  assert.strictEqual(wsActiveTabObj().type, 'start',
    '只有文件树入口不算内容，默认应显示开始页');
  win.localStorage.removeItem(key);
});

test('分屏：右栏独立标签，合并后终端回到左栏', () => {
  wsState.tabs = [];
  wsState.activeTab = '';
  wsState.pane2 = { tabs: [], active: '' };
  wsState.split = false;
  wsState.splitRatio = 0.5;
  wsState.activePane = 0;
  wsState.open = true;
  wsState.fileTab = null;
  wsEnsureTabs(0);
  assert.strictEqual(wsActiveTabObj(0).type, 'start');

  wsToggleSplit(true);
  assert.strictEqual(wsState.split, true, '分屏后应显示右栏');
  assert.strictEqual(wsState.activePane, 1, '分屏后焦点在右栏');
  assert.ok(wsState.pane2.tabs.length, '右栏应有自己的开始页标签');

  wsNewTerminalTab(1);
  assert.strictEqual(wsActiveTabObj(1).type, 'term', '右栏可独立建终端');
  const term = wsState.pane2.tabs.find((t) => t.type === 'term');
  assert.strictEqual(term.pane, 1);

  wsToggleSplit(false);
  assert.strictEqual(wsState.split, false, '合并后回到单栏');
  assert.strictEqual(wsState.pane2.tabs.length, 0, '右栏标签应清空');
  assert.ok(wsState.tabs.includes(term), '右栏终端应搬回左栏');
  assert.strictEqual(term.pane, 0, '终端的窗格归属应更新为左栏');
});

test('全屏开关切面板 class', () => {
  wsState.open = true;
  wsState.fullscreen = false;
  const panel = win.document.querySelector('#ws-panel');
  wsToggleFullscreen(true);
  assert.strictEqual(wsState.fullscreen, true);
  assert.ok(panel.classList.contains('ws-fullscreen'), '面板应带全屏 class');
  wsToggleFullscreen(false);
  assert.strictEqual(wsState.fullscreen, false);
  assert.ok(!panel.classList.contains('ws-fullscreen'));
});

test('刷新文件树：已加载目录的新增/删除同步，展开状态保留', async () => {
  wsState.open = true;
  wsState.sid = 's1';
  wsState.root = '/tmp/wsdemo';
  wsState.filter = '';
  wsState.onlyChanged = false;
  wsState.changes = {};
  wsState.dirs = {
    '': { entries: TREE_ROOT, loaded: true, expanded: true },
    docs: { entries: TREE_DOCS, loaded: true, expanded: true },
  };
  const oldRoot = win.__treeRoot;
  const oldDocs = win.__treeDocs;
  win.__treeRoot = [
    TREE_ROOT.find((e) => e.path === 'docs'),
    { name: 'ADDED.md', path: 'ADDED.md', dir: false, size: 3, mtime: 1 },
  ];
  win.__treeDocs = [{ name: 'fresh.md', path: 'docs/fresh.md', dir: false, size: 3, mtime: 1 }];
  calls.length = 0;
  await wsRefreshTree();
  const got = rows();
  assert.ok(got.includes('ADDED.md'), '新增的根目录文件应出现，实际：' + JSON.stringify(got));
  assert.ok(got.includes('docs/fresh.md'), '已加载子目录里的新增文件应出现，实际：' + JSON.stringify(got));
  assert.ok(!got.includes('NEW.md') && !got.includes('README.md'), '已删除的根文件应消失');
  assert.ok(!got.includes('docs/notes.md'), '已删除的子目录文件应消失');
  assert.strictEqual(wsState.dirs.docs.expanded, true, '刷新不应把已展开目录收起');
  assert.ok(calls.some((u) => u.includes('workspace/tree') && /path=(&|$)/.test(u)),
    '应重拉根目录，实际：' + JSON.stringify(calls));
  assert.ok(calls.some((u) => u.includes('workspace/tree') && u.includes('path=docs')),
    '应重拉已加载子目录，实际：' + JSON.stringify(calls));
  win.__treeRoot = oldRoot;
  win.__treeDocs = oldDocs;
  wsState.dirs = { '': { entries: TREE_ROOT, loaded: true, expanded: true } };
});

test('刷新文件树：被删目录连同旧子行一起消失', async () => {
  wsState.open = true;
  wsState.sid = 's1';
  wsState.root = '/tmp/wsdemo';
  wsState.filter = '';
  wsState.dirs = {
    '': { entries: TREE_ROOT, loaded: true, expanded: true },
    docs: { entries: TREE_DOCS, loaded: true, expanded: true },
  };
  const oldRoot = win.__treeRoot;
  win.__treeRoot = TREE_ROOT.filter((e) => e.path !== 'docs');
  await wsRefreshTree();
  const got = rows();
  assert.ok(!got.includes('docs'), '被删目录不应再显示');
  assert.ok(!got.includes('docs/notes.md'), '被删目录的旧子行不应残留');
  win.__treeRoot = oldRoot;
  wsState.dirs = { '': { entries: TREE_ROOT, loaded: true, expanded: true } };
});

test('筛选状态下刷新文件树会重跑整树搜索', async () => {
  wsState.open = true;
  wsState.sid = 's1';
  wsState.root = '/tmp/wsdemo';
  wsState.dirs = { '': { entries: TREE_ROOT, loaded: true, expanded: true } };
  wsState.filter = 'added';
  const oldSearch = win.__search;
  win.__search = [{ name: 'ADDED.md', path: 'ADDED.md', dir: false, size: 3, mtime: 1 }];
  calls.length = 0;
  await wsRefreshTree();
  assert.ok(rows().includes('ADDED.md'), '筛选结果应跟着刷新：' + JSON.stringify(rows()));
  assert.ok(calls.some((u) => u.includes('/workspace/search') && u.includes('q=added')));
  wsState.filter = '';
  wsState.search = { q: '', entries: [], loaded: false, loading: false, error: '', truncated: false };
  win.__search = oldSearch;
});

test('预览中的文件被删后刷新撤下旧内容，恢复后能重新读回', async () => {
  wsState.open = true;
  wsState.sid = 's1';
  wsState.root = '/tmp/wsdemo';
  wsState.tabs = [];
  wsState.activeTab = '';
  wsState.fileTab = null;
  wsState.mode = 'preview';
  wsState.diff = null;
  wsState.line = 0;
  wsState.file = { path: 'docs/notes.md', name: 'notes.md', content: '旧内容', binary: false };
  win.__fileContent = '# 新内容';
  await wsRefreshCurrentFile(true);
  assert.ok($('#ws-viewer-body').innerHTML.includes('新内容'), '内容变了应重绘');
  win.__fileError = '文件不存在';
  await wsRefreshCurrentFile(true);
  assert.ok(wsState.file.error, '文件被删刷新后应带错误');
  assert.ok($('#ws-viewer-body').innerHTML.includes('文件不存在'), '应显示错误而不是旧内容');
  assert.ok(!$('#ws-viewer-body').innerHTML.includes('新内容'), '旧内容必须撤下');
  delete win.__fileError;
  win.__fileContent = '# 回来了';
  await wsRefreshCurrentFile(true);
  assert.ok(!wsState.file.error, '恢复后错误应清掉');
  assert.ok($('#ws-viewer-body').innerHTML.includes('回来了'), '恢复后应重新显示新内容');
  delete win.__fileContent;
  wsState.file = null;
});

// CommonJS 文件里不能混顶层 await：整个跑一遍包进 async main。
(async () => {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log('  ✓', t.name);
    } catch (err) {
      failed++;
      console.log('  ✗', t.name, '\n     ', err.message);
    }
  }
  console.log(failed ? `\nworkspace panel: ${failed} 处失败` : '\nworkspace panel: 全部通过');
  process.exit(failed ? 1 : 0);
})();
