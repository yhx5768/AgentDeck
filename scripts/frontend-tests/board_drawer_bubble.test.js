// 看板来源用户消息气泡的回归测试。
//
// 需求：从看板「任务抽屉」/ worker 卡片详情发到主 Agent 的消息，原来是一整块
// 纯文本（【来自看板任务抽屉】+ task_id/标题/状态/… + --- + 正文），和普通
// 对话混在一起像系统通知。现在渲染成看板卡片气泡：头部标题/状态、task_id/
// worker/项目一行小字、其余元信息默认折叠，正文突出，头部可点跳对应卡片。
//
// 这里钉两件事：
//   1. 解析契约：新旧两种消息（结构化 board_task_id / 旧版只有头部标签）都能
//      还原字段与正文，普通消息不误判；
//   2. DOM 契约：元信息进 details、正文只在 .bd-body（含正文里的 --- 不被当
//      分隔线）、点击标题/打开链接走真实跳转函数（普通模式开抽屉、PA 模式开
//      右栏、快照没有卡时兜底单卡接口、找不到给 toast）。
//
// jsdom 不做布局，气泡观感仍需人工过一眼。
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { JSDOM } = require('jsdom');

const WEB = path.resolve(__dirname, '../../web');
const src = fs.readFileSync(path.join(WEB, 'app.js'), 'utf8');
const css = fs.readFileSync(path.join(WEB, 'style.css'), 'utf8');

// 按大括号配对原样摘出函数——执行的是真代码，不是抄的副本。扫描时跳过
// 行注释 / 块注释 / 字符串（renderEvent 的注释里有撇号，简单计数会被带偏）。
function grabFn(name) {
  let s = src.indexOf('function ' + name + '(');
  if (s < 0) throw new Error('找不到函数 ' + name);
  if (src.slice(Math.max(0, s - 6), s) === 'async ') s -= 6;
  const b = src.indexOf('{', s);
  const skip = (i) => {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i);
      return nl < 0 ? src.length : nl;
    }
    if (c === '/' && src[i + 1] === '*') {
      const e = src.indexOf('*/', i + 2);
      return e < 0 ? src.length : e + 2;
    }
    return -1;
  };
  let d = 0, q = null;
  for (let i = b; i < src.length; i++) {
    const c = src[i], p = src[i - 1];
    if (q) { if (c === q && p !== '\\') q = null; continue; }
    if (c === '/' && (src[i + 1] === '/' || src[i + 1] === '*')) { i = skip(i) - 1; continue; }
    if (c === '"' || c === "'" || c === '`') { q = c; continue; }
    if (c === '{') d++;
    else if (c === '}') { d--; if (!d) return src.slice(s, i + 1); }
  }
  throw new Error(name + ' 括号不配对');
}

function grabLine(needle) {
  const i = src.indexOf(needle);
  if (i < 0) throw new Error('找不到: ' + needle);
  const end = src.indexOf('\n', i);
  return src.slice(i, end).trim();
}

const HTML = `<!doctype html><html><body>
  <div id="messages"></div>
</body></html>`;

const dom = new JSDOM(HTML, { runScripts: 'outside-only', url: 'http://localhost/' });
const w = dom.window;
const doc = w.document;

w.eval(`
const $ = (sel) => document.querySelector(sel);
const state = {
  current: { id: 'main', main_agent: true },
  sessions: [{ id: 'main', main_agent: true, resident: true, updated_at: '2026-12-14T10:00:00Z' }],
  agentBoard: null,
};
const calls = { tab: [], drawer: [], api: [], toast: [], open: [], pa: [], rewind: [], pinned: 0, icons: 0 };
function formatMsgTime() { return '12:00'; }
function renderIcons() { calls.icons++; }
function resetInfoflowGrouping() {}
function renderInfoflowEventTask() { return false; }
function renderInfoflowMessage() { return false; }
function refreshPinnedPrompt() { calls.pinned++; }
function addRewindBtn(msg) {
  calls.rewind.push({ task: msg.dataset.boardTaskId || '', cp: msg.dataset.checkpoint || '' });
}
function renderUserImages(bubble, names) {
  if (!names || !names.length) return;
  const s = document.createElement('span');
  s.className = 'imgs';
  s.textContent = names.join(',');
  bubble.appendChild(s);
}
function appendUserImages(bubble, srcs) {
  if (!srcs || !srcs.length) return;
  const s = document.createElement('div');
  s.className = 'user-imgs';
  s.textContent = srcs.map(() => 'img').join(',');
  bubble.appendChild(s);
}
function appendUserContent(bubble, text, images) {
  if (images && images.length) appendUserImages(bubble, images.map(() => 'x'));
  if (text) bubble.appendChild(document.createTextNode(text));
}
function openSession(id) { calls.open.push(id); return Promise.resolve(); }
function switchChatTab(tab) { calls.tab.push(tab); }
function boardShow() { return Promise.resolve(true); }
function api(url) { calls.api.push(url); return Promise.resolve({ task: window.__apiTask || null }); }
function boardOpenDrawer(task) { calls.drawer.push(task && task.id); }
function pushToast(t) { calls.toast.push(t); }
function agentModeOn() { return !!window.__pa; }
function agentOpenCard(id) { calls.pa.push(id); }
${grabLine('const BOARD_MSG_LABELS')}
${grabFn('boardMsgParse')}
${grabFn('boardMsgBubble')}
${grabFn('boardOpenTaskFromMsg')}
${grabFn('boardTaskLinkTarget')}
${grabFn('boardDeepLinkFromEvent')}
${grabFn('mainAgentSessions')}
${grabFn('addMsg')}
${grabFn('renderEvent')}
window.__x = { state, calls, boardMsgParse, boardMsgBubble, boardOpenTaskFromMsg, boardTaskLinkTarget, boardDeepLinkFromEvent, renderEvent };
`);

const x = w.__x;
const parse = x.boardMsgParse;
const bubbleFor = x.boardMsgBubble;
const jump = x.boardOpenTaskFromMsg;
const box = doc.getElementById('messages');

const NEW_TEXT = [
  '【来自看板任务抽屉】',
  'task_id: T-42',
  '标题: 修复看板气泡',
  '状态: 进行中 · 项目: cc-webui',
  '标签: ui / 前端',
  'worker: 牛马号-UI · 会话: sess-1',
  'cwd: /home/x/proj',
  '最近事件: 主 Agent 收到消息',
  '报告: —',
  '---',
  '正文第一行',
  '---',
  '正文里的分隔线不是边界',
].join('\n');

const tick = () => new Promise((r) => setTimeout(r, 10));
function reset() {
  box.innerHTML = '';
  x.calls.tab.length = 0;
  x.calls.drawer.length = 0;
  x.calls.api.length = 0;
  x.calls.toast.length = 0;
  x.calls.open.length = 0;
  x.calls.pa.length = 0;
  x.calls.rewind.length = 0;
  x.calls.pinned = 0;
  x.state.current = { id: 'main', main_agent: true };
  x.state.sessions = [{ id: 'main', main_agent: true, resident: true, updated_at: '2026-12-14T10:00:00Z' }];
  x.state.agentBoard = null;
  w.__apiTask = null;
  w.__pa = false;
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// 取一条 CSS 规则块（选择器精确匹配到 " {\n"），用于钉对齐/配色契约。
// jsdom 不做布局，但"样式写在了哪个选择器上"可以这样钉住。
function cssBlock(sel) {
  const needle = '\n' + sel + ' {';
  const i = css.indexOf(needle);
  if (i < 0) throw new Error('找不到 CSS 规则 ' + sel);
  const end = css.indexOf('}', i);
  return css.slice(i, end + 1);
}

test('解析新格式：结构化 task_id 优先，元信息与正文分离', () => {
  const info = parse({ text: NEW_TEXT, board_task_id: 'T-42' });
  assert.ok(info, '应识别为看板消息');
  assert.strictEqual(info.label, '来自看板任务抽屉');
  assert.strictEqual(info.taskId, 'T-42');
  assert.strictEqual(info.title, '修复看板气泡');
  assert.strictEqual(info.status, '进行中');
  assert.strictEqual(info.project, 'cc-webui');
  assert.deepStrictEqual([...info.tags], ['ui', '前端']);
  assert.strictEqual(info.worker, '牛马号-UI');
  assert.strictEqual(info.session, 'sess-1');
  assert.strictEqual(info.cwd, '/home/x/proj');
  assert.strictEqual(info.lastEvent, '主 Agent 收到消息');
  assert.strictEqual(info.body, '正文第一行\n---\n正文里的分隔线不是边界', '正文里再出现 --- 不能被当分隔线');
});

test('产物查看页上下文：解析并展示当前产物信息', () => {
  const text = [
    '【来自产物查看页】',
    'task_id: T-42',
    '标题: 修复看板气泡',
    '状态: 进行中 · 项目: cc-webui',
    'worker: 牛马号-UI · 会话: sess-1',
    'cwd: /home/x/proj',
    '最近事件: 主 Agent 收到消息',
    '报告: —',
    '产物: 验收报告 A',
    '产物 ID: A-20261229-165745-f3be8457',
    '产物类型: Markdown · report-a.md · 4 B',
    '产物链接: http://deck.local/api/agent-board/artifacts/A-20261229-165745-f3be8457',
    '---',
    '看看这个产物',
  ].join('\n');
  const info = parse({ text, board_task_id: 'T-42' });
  assert.ok(info);
  assert.strictEqual(info.label, '来自产物查看页');
  assert.strictEqual(info.artifact, '验收报告 A');
  assert.strictEqual(info.artifactId, 'A-20261229-165745-f3be8457');
  assert.strictEqual(info.artifactKind, 'Markdown · report-a.md · 4 B');
  assert.strictEqual(info.artifactLink, 'http://deck.local/api/agent-board/artifacts/A-20261229-165745-f3be8457');
  assert.strictEqual(info.body, '看看这个产物');
  reset();
  const bubble = bubbleFor(box, null, info, []);
  const details = bubble.parentElement.querySelector('.bd-more');
  assert.ok(details, '产物元信息进折叠区');
  assert.ok(details.textContent.includes('验收报告 A'));
  assert.ok(details.textContent.includes('A-20261229-165745-f3be8457'));
  assert.ok(details.textContent.includes('Markdown · report-a.md · 4 B'));
  assert.ok(details.textContent.includes('http://deck.local/api/agent-board/artifacts/A-20261229-165745-f3be8457'));
  assert.strictEqual(bubble.parentElement.querySelector('.bd-body').textContent, '看看这个产物');
});

test('解析旧消息（没有 board_task_id）：按头部标签识别并从正文取 task_id', () => {
  const old = NEW_TEXT.replace('【来自看板任务抽屉】', '【来自看板任务抽屉】');
  const info = parse({ text: old });
  assert.ok(info, '旧消息应回退识别');
  assert.strictEqual(info.taskId, 'T-42');
  assert.strictEqual(info.body, '正文第一行\n---\n正文里的分隔线不是边界');
});

test('结构化 id 与正文不一致时以 board_task_id 为准', () => {
  const info = parse({ text: NEW_TEXT, board_task_id: 'T-99' });
  assert.strictEqual(info.taskId, 'T-99');
  assert.strictEqual(info.title, '修复看板气泡', '其余字段仍从正文解析');
});

test('worker 卡片详情的标签也能识别', () => {
  const text = NEW_TEXT.replace('【来自看板任务抽屉】', '【来自 worker 卡片详情】');
  const info = parse({ text, board_task_id: 'T-42' });
  assert.strictEqual(info.label, '来自 worker 卡片详情');
});

test('普通用户消息不误判；只有标签没有元信息也算看板消息（正文照常保留）', () => {
  assert.strictEqual(parse({ text: '你好，帮我看个问题' }), null);
  const bare = parse({ text: '【来自看板任务抽屉】\n你好' });
  assert.ok(bare && bare.taskId === '' && bare.body === '你好', '标签即来源，缺元信息不丢正文');
  assert.strictEqual(parse(null), null);
});

test('DOM：头部标题/状态、元信息折叠、正文进 .bd-body', () => {
  reset();
  const info = parse({ text: NEW_TEXT, board_task_id: 'T-42' });
  const bubble = bubbleFor(box, '2026-12-14T10:00:00Z', info, ['shot.png']);
  const msg = bubble.parentElement;
  assert.ok(msg.classList.contains('msg-user') && msg.classList.contains('msg-board'), '保留 msg-user 以兼容 pinned/checkpoint');
  assert.strictEqual(msg.dataset.boardTaskId, 'T-42');
  assert.strictEqual(msg.querySelector('.bd-tag').textContent, '📋 来自看板任务抽屉');
  assert.strictEqual(msg.querySelector('.bd-title').textContent, '修复看板气泡');
  assert.strictEqual(msg.querySelector('.bd-status').textContent, '进行中');
  const meta = msg.querySelector('.bd-meta').textContent;
  assert.ok(meta.includes('T-42') && meta.includes('牛马号-UI') && meta.includes('cc-webui'), 'meta 一行含 task/worker/项目');
  const details = msg.querySelector('.bd-more');
  assert.ok(details && details.tagName === 'DETAILS');
  assert.strictEqual(details.open, false, '元信息默认折叠');
  assert.strictEqual(details.querySelector('summary').textContent, '任务元信息');
  assert.ok(details.textContent.includes('最近事件') && details.textContent.includes('主 Agent 收到消息'));
  const body = msg.querySelector('.bd-body');
  assert.ok(body, '正文容器存在');
  assert.strictEqual(body.textContent.includes('task_id'), false, '正文不混入上下文');
  assert.strictEqual(body.textContent.includes('标题'), false);
  assert.ok(body.textContent.includes('正文第一行'));
  assert.ok(body.querySelector('.imgs') && body.querySelector('.imgs').textContent === 'shot.png', '图片进正文');
});

test('DOM：点标题 / 打开任务卡 → 切看板并打开抽屉', async () => {
  reset();
  x.state.agentBoard = { tasks: [{ id: 'T-42', title: '修复看板气泡' }] };
  const info = parse({ text: NEW_TEXT, board_task_id: 'T-42' });
  const bubble = bubbleFor(box, null, info, []);
  bubble.parentElement.querySelector('.bd-title').click();
  await tick();
  assert.deepStrictEqual([...x.calls.tab], ['board']);
  assert.deepStrictEqual([...x.calls.drawer], ['T-42']);
  x.calls.tab.length = 0;
  bubble.parentElement.querySelector('.bd-open').click();
  await tick();
  assert.deepStrictEqual([...x.calls.tab], ['board']);
  assert.deepStrictEqual([...x.calls.drawer], ['T-42', 'T-42']);
});

test('快照里没有这张卡：兜底拉单卡接口再打开', async () => {
  reset();
  x.state.agentBoard = { tasks: [] };
  w.__apiTask = { id: 'T-42' };
  await jump('T-42');
  assert.ok(x.calls.api[0].includes('/api/agent-board/tasks/T-42'));
  assert.deepStrictEqual([...x.calls.drawer], ['T-42']);
});

test('卡片也拉不到：提示而不是静默，也不切 tab', async () => {
  reset();
  x.state.agentBoard = { tasks: [] };
  await jump('T-42');
  assert.deepStrictEqual([...x.calls.drawer], []);
  assert.deepStrictEqual([...x.calls.tab], [], '找不到卡不能把人拽到看板页');
  assert.strictEqual(x.calls.toast.length, 1);
  assert.ok(x.calls.toast[0].body.includes('T-42'));
});

test('卡片已归档：同样只提示，不开抽屉/不切 tab', async () => {
  reset();
  x.state.agentBoard = { tasks: [] };
  w.__apiTask = { id: 'T-42', archived: true };
  await jump('T-42');
  assert.deepStrictEqual([...x.calls.drawer], []);
  assert.deepStrictEqual([...x.calls.tab], []);
  assert.strictEqual(x.calls.toast.length, 1);
});

test('当前不是主 Agent 会话：先切到主 Agent 再开看板', async () => {
  reset();
  x.state.current = { id: 'worker-1', main_agent: false };
  x.state.sessions.push({ id: 'worker-1', updated_at: '2026-12-14T11:00:00Z' });
  x.state.agentBoard = { tasks: [{ id: 'T-42' }] };
  await jump('T-42');
  assert.deepStrictEqual([...x.calls.open], ['main'], '应先打开主 Agent 会话');
  assert.deepStrictEqual([...x.calls.tab], ['board']);
  assert.deepStrictEqual([...x.calls.drawer], ['T-42']);
});

test('PA 模式：不切 tab，直接开右栏卡片焦点', async () => {
  reset();
  w.__pa = true;
  x.state.agentBoard = { tasks: [{ id: 'T-7' }] };
  await jump('T-7');
  assert.deepStrictEqual([...x.calls.pa], ['T-7']);
  assert.deepStrictEqual([...x.calls.tab], []);
  assert.deepStrictEqual([...x.calls.drawer], []);
});

test('没有 task_id 的消息：标题不可点、不给打开入口', () => {
  reset();
  const text = NEW_TEXT.replace('task_id: T-42\n', '');
  const info = parse({ text });
  assert.ok(info && !info.taskId, '无结构化 id 时正文也没 id');
  const bubble = bubbleFor(box, null, info, []);
  const msg = bubble.parentElement;
  assert.strictEqual(msg.querySelector('.bd-title').tagName, 'SPAN');
  assert.strictEqual(msg.querySelector('.bd-open'), null);
  assert.strictEqual(msg.querySelector('.bd-tag').title, '');
});

test('对齐与配色契约：看板消息是用户自己发的 → 右对齐、用户气泡底色', () => {
  // 普通用户消息：右对齐（基线）
  assert.ok(cssBlock('.msg-user').includes('align-items: flex-end'));
  // 看板消息：同样是用户发的 → 右对齐，role-tag 也靠右
  assert.ok(cssBlock('.msg-board').includes('align-items: flex-end'), '看板气泡必须右对齐');
  assert.ok(cssBlock('.msg-board .role-tag').includes('justify-content: flex-end'), '来源标签靠右');
  // 气泡沿用普通用户消息的底色/描边/宽度（不整块跨全宽）
  const bubble = cssBlock('.msg-board .bubble');
  assert.ok(bubble.includes('background: var(--user-bg)'), '用户气泡底色');
  assert.ok(bubble.includes('border: 1px solid var(--user-border)'), '用户气泡描边');
  assert.ok(bubble.includes('max-width: 75%'), '不跨全宽');
  // A2A / 如流是"别人发来的"：保持左侧
  assert.ok(cssBlock('.msg-peer .bubble').includes('border: 1px solid var(--thinking)'), 'A2A 保持紫色左气泡');
  assert.ok(cssBlock('.msg-infoflow').includes('align-items: flex-start'), '如流保持左对齐');
});

test('站内深链判断：只认同源 + / 或 /index.html + view=board + task', () => {
  // 本 harness 的页面地址是 http://localhost/
  assert.strictEqual(x.boardTaskLinkTarget('/?view=board&task=T-1'), 'T-1');
  assert.strictEqual(x.boardTaskLinkTarget('/index.html?view=board&task=T-2'), 'T-2');
  assert.strictEqual(x.boardTaskLinkTarget('http://localhost/?view=board&task=T-3'), 'T-3');
  assert.strictEqual(x.boardTaskLinkTarget('https://example.com/?view=board&task=T-1'), '', '外部站点不拦');
  assert.strictEqual(x.boardTaskLinkTarget('/?view=stats&task=T-1'), '', '非看板 query 不拦');
  assert.strictEqual(x.boardTaskLinkTarget('/?view=board'), '', '缺 task 不拦');
  assert.strictEqual(x.boardTaskLinkTarget('/other?view=board&task=T-1'), '', '非应用入口路径不拦');
});

test('点击站内深链：阻止默认跳转并走开卡函数', async () => {
  reset();
  x.state.agentBoard = { tasks: [{ id: 'T-42' }] };
  const a = doc.createElement('a');
  a.dataset.boardTask = 'T-42';
  box.appendChild(a);
  let prevented = false;
  const handled = x.boardDeepLinkFromEvent({
    target: a,
    preventDefault() { prevented = true; },
    stopPropagation() {},
  });
  await tick();
  assert.strictEqual(handled, true);
  assert.strictEqual(prevented, true, '必须阻止浏览器导航');
  assert.deepStrictEqual([...x.calls.tab], ['board']);
  assert.deepStrictEqual([...x.calls.drawer], ['T-42']);
});

test('点击普通链接/外部链接：不拦截', () => {
  reset();
  const plain = doc.createElement('a');
  const handled = x.boardDeepLinkFromEvent({
    target: plain,
    preventDefault() { throw new Error('不应 preventDefault'); },
  });
  assert.strictEqual(handled, false);
});

test('renderEvent 集成：替换乐观气泡、挂 checkpoint/回滚、刷新 pinned', () => {
  reset();
  const opt = doc.createElement('div');
  opt.className = 'msg msg-user msg-optimistic';
  box.appendChild(opt);
  w.__x.renderEvent({
    kind: 'user',
    ts: '2026-12-14T10:00:00Z',
    data: { text: NEW_TEXT, board_task_id: 'T-42', images: ['shot.png'], checkpoint: 'cp-1' },
  }, box);
  assert.strictEqual(box.querySelector('.msg-optimistic'), null, '乐观气泡应被权威事件替换');
  const msg = box.querySelector('.msg-board');
  assert.ok(msg, '看板气泡已渲染');
  assert.strictEqual(msg.dataset.checkpoint, 'cp-1', 'checkpoint 挂在消息行上');
  assert.strictEqual(x.calls.rewind.length, 1);
  assert.strictEqual(x.calls.rewind[0].task, 'T-42');
  assert.strictEqual(x.calls.rewind[0].cp, 'cp-1');
  assert.strictEqual(x.calls.pinned, 1, '权威气泡落地后刷新 pinned prompt');
});

test('renderEvent：普通用户消息仍走原路径（不被看板分支吞掉）', () => {
  reset();
  w.__x.renderEvent({ kind: 'user', ts: '2026-12-14T10:00:00Z', data: { text: '普通提问' } }, box);
  assert.strictEqual(box.querySelector('.msg-board'), null);
  assert.ok(box.querySelector('.msg-user'), '普通消息还是 .msg-user');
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
