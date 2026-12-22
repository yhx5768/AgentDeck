// Pi 会话树分支弹窗与菜单入口（/api/sessions/{id}/pi-tree + switch）：
// 1. 会话菜单「Pi 分支…」只对 pi 会话显示（fork 项仍按引擎显隐）；
// 2. 分支列表渲染 active 标记 / 切换按钮 / 预览 / 消息数 / leaf 短码；
// 3. 切换会 POST /pi-tree/switch {leaf} 并重新 loadSessions + openSession；
// 4. 失败时恢复按钮并展示错误，不关闭弹窗。
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const WEB = path.resolve(__dirname, '../../web');
const src = fs.readFileSync(path.join(WEB, 'app.js'), 'utf8');

function grabFn(name) {
  let s = src.indexOf('function ' + name + '(');
  if (s < 0) throw new Error('找不到函数 ' + name);
  if (src.slice(Math.max(0, s - 6), s) === 'async ') s -= 6;
  let i = s;
  function skip() {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') { const nl = src.indexOf('\n', i); i = nl < 0 ? src.length : nl; return true; }
    if (c === '/' && src[i + 1] === '*') { const e = src.indexOf('*/', i + 2); i = e < 0 ? src.length : e + 2; return true; }
    if (c === '"' || c === "'" || c === '`') {
      const q = c; i++;
      while (i < src.length) { if (src[i] === '\\') { i += 2; continue; } if (src[i] === q) { i++; break; } i++; }
      return true;
    }
    return false;
  }
  let params = 0, paramsEnd = -1;
  i = src.indexOf('(', s);
  for (; i < src.length; i++) {
    if (skip()) continue;
    if (src[i] === '(') params++;
    else if (src[i] === ')') { params--; if (!params) { paramsEnd = i; break; } }
  }
  i = paramsEnd;
  let b = -1;
  for (; i < src.length; i++) { if (skip()) continue; if (src[i] === '{') { b = i; break; } }
  let d = 0;
  for (i = b; i < src.length; i++) {
    if (skip()) continue;
    const c = src[i];
    if (c === '{') d++;
    else if (c === '}') { d--; if (!d) return src.slice(s, i + 1); }
  }
  throw new Error(name + ' 括号不配对');
}

const HTML = `<!doctype html><html><body>
  <div id="session-menu" class="popover-menu hidden">
    <button data-action="rename">重命名</button>
    <button data-action="fork">分叉会话</button>
    <button data-action="branches" class="hidden">Pi 分支…</button>
  </div>
  <div id="modal-pi-tree" class="modal hidden">
    <div id="pi-tree-status" class="pi-tree-status"></div>
    <div id="pi-tree-list" class="pi-tree-list"></div>
    <button id="pi-tree-refresh" type="button">刷新</button>
  </div>
</body></html>`;

const dom = new JSDOM(HTML, { runScripts: 'outside-only' });
const w = dom.window;
w.eval(`
function $(sel) { return document.querySelector(sel); }
function formatMsgTime(ts) { return 'TIME:' + ts; }
let piTreeTarget = null;
const __apiCalls = [];
const __impl = { fn: null };
async function api(p, opts) { __apiCalls.push({ p, opts: opts || null }); return window.__apiImpl(p, opts); }
async function loadSessions() { window.__calls.push('loadSessions'); }
async function openSession(id) { window.__calls.push('openSession:' + id); }
${grabFn('syncMenuForEngine')}
${grabFn('closePiTreeDialog')}
${grabFn('piTreeStatus')}
${grabFn('renderPiTreeBranches')}
${grabFn('loadPiTree')}
${grabFn('openPiTreeDialog')}
${grabFn('switchPiBranch')}
window.__x = {
  syncMenuForEngine, closePiTreeDialog, piTreeStatus, renderPiTreeBranches,
  loadPiTree, openPiTreeDialog, switchPiBranch, calls: __apiCalls,
  setTarget: (s) => { piTreeTarget = s; }, getTarget: () => piTreeTarget,
};
`);
const x = w.__x;
w.__calls = [];
w.__apiImpl = async () => ({ branches: [] });

const $ = (s) => w.document.querySelector(s);
let failed = 0;
function check(name, cond, extra) {
  if (cond) console.log('  ok  ' + name);
  else { failed++; console.log('  FAIL ' + name + (extra ? '  →  ' + extra : '')); }
}

(async () => {
  console.log('pi 会话菜单入口');
  x.syncMenuForEngine({ engine: 'pi' });
  check('pi 会话显示 Pi 分支入口', !$('#session-menu [data-action="branches"]').classList.contains('hidden'));
  for (const kind of ['claude', 'qoder', 'codex', 'opencode', 'mcode', 'dsh']) {
    x.syncMenuForEngine({ engine: kind });
    check(kind + ' 隐藏 Pi 分支入口', $('#session-menu [data-action="branches"]').classList.contains('hidden'));
  }

  console.log('pi 分支列表渲染');
  const branches = [
    { leaf_id: 'leaf-active-123456', tip_id: 'a3', active: true, title: '当前分支标题', preview: '最后的回答', messages: 7, updated_at: 1797930005000 },
    { leaf_id: 'b2', tip_id: 'b2', active: false, title: '旧分支', preview: '旧回答', messages: 3, updated_at: 1797930004000 },
  ];
  x.renderPiTreeBranches(branches);
  const rows = [...w.document.querySelectorAll('.pi-tree-branch')];
  check('渲染两行分支', rows.length === 2);
  check('active 行带 active 类与当前徽标', rows[0].classList.contains('active') &&
    rows[0].querySelector('.pi-tree-badge')?.textContent === '当前' &&
    !rows[0].querySelector('.pi-tree-switch'));
  check('非 active 行有切换按钮并带 data-leaf', rows[1].classList.contains('active') === false &&
    rows[1].dataset.leaf === 'b2' &&
    rows[1].querySelector('.pi-tree-switch')?.textContent === '切换到此分支');
  check('展示标题/预览/消息数/leaf 短码', rows[0].querySelector('.pi-tree-title').textContent === '当前分支标题' &&
    rows[0].querySelector('.pi-tree-preview').textContent === '最后的回答' &&
    rows[0].querySelector('.pi-tree-meta').textContent.includes('7 条消息') &&
    rows[0].querySelector('.pi-tree-meta').textContent.includes('leaf leaf-act') &&
    rows[0].querySelector('.pi-tree-meta').textContent.includes('TIME:1797930005000'));
  check('切换按钮点击回调（onclick 已挂）', typeof rows[1].querySelector('.pi-tree-switch').onclick === 'function');

  x.renderPiTreeBranches([]);
  check('空分支显示提示', $('#pi-tree-list').textContent.includes('暂无可切换的 Pi 分支'));

  console.log('加载与切换');
  x.calls.length = 0;
  x.setTarget({ id: 's1', engine: 'pi' });
  w.__apiImpl = async (p) => {
    if (p === '/api/sessions/s1/pi-tree') return { session_id: 's1', active_leaf: 'leaf-active-123456', branches };
    throw new Error('unexpected ' + p);
  };
  await x.loadPiTree();
  check('GET pi-tree 并渲染', x.calls.length === 1 && x.calls[0].p === '/api/sessions/s1/pi-tree' &&
    w.document.querySelectorAll('.pi-tree-branch').length === 2 &&
    $('#pi-tree-status').textContent.includes('共 2 条分支'));

  // 成功切换：POST switch，然后刷新列表 + 打开会话，关闭弹窗。
  x.calls.length = 0;
  w.__calls.length = 0;
  $('#modal-pi-tree').classList.remove('hidden');
  w.__apiImpl = async (p, opts) => {
    if (p === '/api/sessions/s1/pi-tree/switch') {
      const body = JSON.parse(opts.body);
      if (opts.method !== 'POST' || body.leaf !== 'b2') throw new Error('bad switch request');
      return {};
    }
    if (p === '/api/sessions/s1/pi-tree') return { branches: [] };
    throw new Error('unexpected ' + p);
  };
  x.setTarget({ id: 's1', engine: 'pi' });
  await x.switchPiBranch('b2', w.document.querySelector('.pi-tree-switch'));
  check('切换请求 POST /pi-tree/switch {leaf}', x.calls.length === 1 &&
    x.calls[0].p === '/api/sessions/s1/pi-tree/switch' &&
    x.calls[0].opts.method === 'POST' && JSON.parse(x.calls[0].opts.body).leaf === 'b2');
  check('切换成功刷新列表并重开当前会话', w.__calls.join(',') === 'loadSessions,openSession:s1', w.__calls.join(','));
  check('切换成功关闭弹窗并清空目标', $('#modal-pi-tree').classList.contains('hidden') && x.getTarget() === null);

  // 失败切换：保留弹窗，恢复按钮，显示错误。
  $('#modal-pi-tree').classList.remove('hidden');
  x.renderPiTreeBranches(branches);
  x.setTarget({ id: 's1', engine: 'pi' });
  w.__apiImpl = async (p) => {
    if (p === '/api/sessions/s1/pi-tree/switch') return Promise.reject(new Error('会话正在运行'));
    throw new Error('unexpected ' + p);
  };
  const btn = w.document.querySelector('.pi-tree-switch');
  await x.switchPiBranch('b2', btn);
  check('切换失败保持弹窗并显示错误', !$('#modal-pi-tree').classList.contains('hidden') &&
    $('#pi-tree-status').classList.contains('err') &&
    $('#pi-tree-status').textContent.includes('切换失败：会话正在运行'));
  check('切换失败恢复按钮可用', btn.disabled === false && btn.textContent === '切换到此分支');

  console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
  process.exit(failed ? 1 : 0);
})();
