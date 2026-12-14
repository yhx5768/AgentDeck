// 看板「发往」收件人选择器（直接问 worker）的回归测试。
//
// 设计：输入框上方常驻一枚 chip（默认「发往 主 Agent」），点开是小菜单：
// 主 Agent（协调/决策）或直接问绑定 worker。worker 会话不存在/已归档时该项
// 置灰并写原因；选中按卡保持、换卡复位。勾选后占位文案变成「直接给 worker
// 留言」，失败/离线立即回退主 Agent 并在状态行提示。
//
// 这里钉：worker 解析口径（session id → 地址名、排除主 Agent/归档）、chip 文案
// 与菜单项（在线/不可用）、选中/换卡复位、点外部关闭、直投成功不发主 Agent、
// 失败回退带 board_task_id 并提示。
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { JSDOM } = require('jsdom');

const WEB = path.resolve(__dirname, '../../web');
const src = fs.readFileSync(path.join(WEB, 'app.js'), 'utf8');

function grabFn(name) {
  let s = src.indexOf('function ' + name + '(');
  if (s < 0) throw new Error('找不到函数 ' + name);
  if (src.slice(Math.max(0, s - 6), s) === 'async ') s -= 6;
  const b = src.indexOf('{', s);
  let d = 0, q = null;
  for (let i = b; i < src.length; i++) {
    const c = src[i], p = src[i - 1];
    if (q) { if (c === q && p !== '\\') q = null; continue; }
    if (c === '"' || c === "'" || c === '`') { q = c; continue; }
    if (c === '{') d++;
    else if (c === '}') { d--; if (!d) return src.slice(s, i + 1); }
  }
  throw new Error(name + ' 括号不配对');
}

const HTML = `<!doctype html><html><body>
  <div id="board-drawer-composer">
    <div id="board-composer-status" class="hidden"></div>
    <div id="board-composer-attached" class="attached-images"></div>
    <div id="board-recipient-row" class="board-recipient-row hidden"></div>
    <div class="board-composer-box">
      <button id="board-composer-attach" type="button"></button>
      <textarea id="board-composer-input"></textarea>
      <button id="board-composer-send" type="button">发送</button>
    </div>
  </div>
</body></html>`;

const dom = new JSDOM(HTML, { runScripts: 'outside-only', pretendToBeVisual: true });
const w = dom.window;
const doc = w.document;

w.eval(`
const $ = (sel) => document.querySelector(sel);
const state = {
  current: { id: 'main-1', main_agent: true, peer_name: 'mainAgent', name: '主 Agent', status: { running: false } },
  sessions: [],
  boardMockBusy: false,
  pendingBySid: {},
};
let boardComposerTaskId = null;
let boardDrawerTask = null;
let boardAttached = [];
let boardDirectOn = false;
const statuses = [];
const sent = [];
const replyWaits = [];
let apiImpl = async () => ({ ok: true });
async function api(pathname, opts) {
  const body = opts && opts.body ? JSON.parse(opts.body) : null;
  return apiImpl(pathname, body);
}
function boardComposerStatus(text, kind = '') { statuses.push({ text, kind }); }
function boardQueueStatus() {}
function boardRenderAttachedThumbs() {}
function boardReplyKeys() { return []; }
function boardReplyMarkWait(taskId, baseline) { replyWaits.push({ taskId, baseline }); }
function boardReplyClearWait() {}
function boardTaskEvents() { return []; }
async function postMessage(payload) { sent.push(payload); }
async function boardAppendUserEvent(taskId, text) { sent.push({ timeline: { taskId, text } }); }
function isRunning() { return false; }
function pendingItems() { return []; }
function holdPending() { throw new Error('direct mode must not hold pending on backoff'); }
${grabFn('boardTaskContext')}
${grabFn('boardAttachmentLinks')}
${grabFn('boardEventText')}
${grabFn('boardCurrentAttachments')}
${grabFn('boardClearComposer')}
${grabFn('boardTaskWorker')}
${grabFn('boardWorkerName')}
${grabFn('boardPostToWorker')}
${grabFn('boardRecipientRow')}
${grabFn('boardComposerApplyDirect')}
${grabFn('boardComposerSync')}
${grabFn('boardSendToMain')}
window.__x = {
  state, statuses, sent, replyWaits,
  get attached() { return boardAttached; },
  set attached(v) { boardAttached = v; },
  get task() { return boardDrawerTask; },
  set task(v) { boardDrawerTask = v; },
  get direct() { return boardDirectOn; },
  get input() { return $('#board-composer-input'); },
  get row() { return $('#board-recipient-row'); },
  get chip() { return $('#board-recipient-row .board-recipient-btn'); },
  get menu() { return $('#board-recipient-row .board-recipient-menu'); },
  boardComposerSync, boardComposerApplyDirect, boardSendToMain,
  boardTaskWorker, boardWorkerName,
  setApi(fn) { apiImpl = fn; },
  reset() {
    boardAttached = [];
    boardComposerTaskId = null;
    boardDrawerTask = null;
    boardDirectOn = false;
    state.sessions = [];
    state.current = { id: 'main-1', main_agent: true, peer_name: 'mainAgent', name: '主 Agent', status: { running: false } };
    statuses.length = 0;
    sent.length = 0;
    replyWaits.length = 0;
    apiImpl = async () => ({ ok: true });
    const input = $('#board-composer-input');
    input.value = '';
    input.disabled = false;
    $('#board-composer-send').disabled = false;
    const row = $('#board-recipient-row');
    row.innerHTML = '';
    row.dataset.sig = '';
    row.className = 'board-recipient-row hidden';
  },
};
`);

const x = w.__x;
const tick = () => new Promise((r) => setTimeout(r, 10));
const worker = { id: 'w-1', name: '牛马号-UI', peer_name: '牛马号-UI', main_agent: false, status: { running: false } };
const task = { id: 'T-42', title: '看板气泡', worker: '牛马号-UI', session: 'w-1', status: '待验收' };

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function setupWorker() {
  x.reset();
  x.state.sessions = [worker, { id: 'main-1', name: 'Soar.AI', main_agent: true }];
  x.task = task;
  x.boardComposerSync(task);
}

function menuOptions() {
  return [...doc.querySelectorAll('#board-recipient-row .board-recipient-menu .br-opt')];
}

function pickWorker() {
  x.chip.click();
  menuOptions()[1].click();
}

test('worker 解析：优先 session id，其次地址名；排除主 Agent/归档', () => {
  x.reset();
  x.state.sessions = [
    { id: 'w-2', name: '另一个', peer_name: '另一个' },
    worker,
    { id: 'm', name: 'mainAgent', main_agent: true },
    { id: 'a', name: '旧 worker', peer_name: '旧 worker', archived: true },
  ];
  assert.strictEqual(x.boardTaskWorker({ id: 'T', session: 'w-1', worker: 'x' }).id, 'w-1');
  assert.strictEqual(x.boardTaskWorker({ id: 'T', session: 'missing', worker: '牛马号-UI' }).id, 'w-1');
  assert.strictEqual(x.boardTaskWorker({ id: 'T', session: 'm', worker: 'mainAgent' }), null, '主 Agent 不能当 worker');
  assert.strictEqual(x.boardTaskWorker({ id: 'T', session: 'a', worker: '旧 worker' }), null, '归档会话不可用');
  assert.strictEqual(x.boardTaskWorker({ id: 'T', worker: '' }), null);
});

test('有 worker：chip 默认「发往 主 Agent」，菜单两项、worker 可用', () => {
  setupWorker();
  assert.ok(!x.row.classList.contains('hidden'), '入口常驻可见');
  assert.strictEqual(x.chip.textContent.replace(/\s+/g, ''), '发往mainAgent▾');
  assert.ok(!x.chip.classList.contains('direct'));
  assert.strictEqual(x.chip.getAttribute('aria-haspopup'), 'menu');
  x.chip.click();
  const opts = menuOptions();
  assert.strictEqual(opts.length, 2);
  assert.ok(opts[0].textContent.includes('主 Agent') && opts[0].classList.contains('on'));
  assert.ok(opts[1].textContent.includes('直接问 worker：牛马号-UI'));
  assert.strictEqual(opts[1].disabled, false);
  assert.ok(opts[1].textContent.includes('会话空闲'), '菜单显示 worker 状态');
  assert.strictEqual(x.chip.getAttribute('aria-expanded'), 'true');
});

test('选中 worker：chip 变暖橙 + 直投标签，占位文案切换，菜单关闭', () => {
  setupWorker();
  x.chip.click();
  menuOptions()[1].click();
  assert.strictEqual(x.direct, true);
  assert.strictEqual(x.menu, null, '选择后菜单关闭');
  assert.ok(x.chip.classList.contains('direct'));
  assert.ok(x.chip.textContent.includes('牛马号-UI') && x.chip.textContent.includes('直投'));
  assert.ok(x.input.placeholder.includes('直接给 牛马号-UI 留言'), '占位文案随收件人变化');
});

test('无 worker：菜单项置灰并说明不可用原因，选中无效', () => {
  x.reset();
  x.state.sessions = [worker];
  const bare = { id: 'T-9', title: '未派工', worker: '未派工', session: '' };
  x.task = bare;
  x.boardComposerSync(bare);
  assert.ok(!x.row.classList.contains('hidden'));
  assert.ok(x.chip.textContent.includes('mainAgent'));
  assert.ok(x.chip.title.includes('没有可用的 worker'));
  x.chip.click();
  const opts = menuOptions();
  assert.strictEqual(opts.length, 2);
  assert.strictEqual(opts[1].disabled, true);
  assert.ok(opts[1].textContent.includes('不可用'));
  opts[1].click();
  assert.strictEqual(x.direct, false, '置灰项点了也不生效');
});

test('换卡复位：上一张卡的直投选择不会带到下一张卡', () => {
  setupWorker();
  pickWorker();
  assert.strictEqual(x.direct, true);
  x.boardComposerSync({ id: 'T-43', worker: '牛马号-UI', session: 'w-1' });
  assert.strictEqual(x.direct, false);
  assert.ok(!x.chip.classList.contains('direct'));
});

test('点收件人以外的地方关闭菜单；Esc 也能关', () => {
  setupWorker();
  x.chip.click();
  assert.ok(x.menu, '先打开');
  doc.body.click();
  assert.strictEqual(x.menu, null);
  x.chip.click();
  assert.ok(x.menu);
  x.chip.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.strictEqual(x.menu, null);
});

test('直投成功：走卡消息入口，不经过主 Agent、不排队', async () => {
  setupWorker();
  const calls = [];
  x.setApi(async (pathname, body) => {
    calls.push({ pathname, body });
    return { ok: true, delivered_to: { id: 'w-1', name: '牛马号-UI' } };
  });
  pickWorker();
  x.input.value = '把测试补上';
  await x.boardSendToMain();
  await tick();

  assert.strictEqual(calls.length, 1);
  assert.ok(calls[0].pathname.includes('/api/agent-board/tasks/T-42/messages'));
  assert.strictEqual(calls[0].body.source_session, 'main-1');
  assert.strictEqual(calls[0].body.body, '把测试补上');
  assert.ok(calls[0].body.text.includes('task_id: T-42'), '仍带卡片上下文');
  assert.deepStrictEqual([...x.sent], [], '不应发到主 Agent 会话');
  assert.strictEqual(x.input.value, '');
  assert.strictEqual(x.replyWaits.length, 1, '仍要等卡片回写');
  assert.ok(x.statuses.some((s) => s.text.includes('已发送给 牛马号-UI')));
});

test('直投失败：立即回退主 Agent 并提示原因、收件人复位', async () => {
  setupWorker();
  x.setApi(async () => { throw new Error('该卡没有可用的 worker 会话'); });
  pickWorker();
  x.input.value = '看看进度';
  await x.boardSendToMain();
  await tick();

  assert.strictEqual(x.sent.length, 2, '主消息 + 时间线各一条');
  assert.strictEqual(x.sent[0].board_task_id, 'T-42', '回退仍绑定卡片');
  assert.ok(x.sent[0].text.includes('看看进度'));
  assert.strictEqual(x.direct, false, '失败后复位收件人');
  assert.ok(!x.chip.classList.contains('direct'));
  assert.ok(x.statuses.some((s) => s.text.includes('worker 直投失败') && s.text.includes('已转交主 Agent')));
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
