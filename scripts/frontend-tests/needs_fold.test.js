// Personal Agent：主 Agent 会话里 worker 回报 / 静默步骤的折叠——分组边界、去重、计数、幂等、合并、还原。
const { makeEnv, sampleNeeds, sampleSessions, sampleBoard } = require('./pa_harness');
const fs = require('fs');
const path = require('path');

let failed = 0;
function check(name, cond, extra) {
  if (cond) console.log('  ok  ' + name);
  else { failed++; console.log('  FAIL ' + name + (extra ? '  →  ' + extra : '')); }
}
const J = (x) => JSON.stringify(x);
const T0 = Date.parse('2026-11-13T10:00:00');
const iso = (ms) => new Date(ms).toISOString();

function build(doc) {
  const box = doc.querySelector('#messages');
  const msg = (cls, html, attrs) => {
    const d = doc.createElement('div');
    d.className = 'msg ' + cls;
    d.innerHTML = html;
    Object.entries(attrs || {}).forEach(([k, v]) => { d.dataset[k] = v; });
    box.appendChild(d);
    return d;
  };
  const user = (t) => msg('msg-user', '<div class="role-tag">你</div><div class="bubble"></div>').querySelector('.bubble').append(t);
  const text = (t) => msg('msg-assistant', '<div class="bubble"><p></p></div>').querySelector('p').append(t);
  const quiet = () => msg('msg-assistant', '<div class="bubble"><div class="tool-block">Bash</div></div>');
  const peer = (from, t, ms) => {
    const m = msg('msg-peer', '<div class="role-tag">⇢ 来自 ' + from + '</div><div class="bubble"></div>', { peerFrom: from, peerTs: iso(ms), peerVia: 'a2a' });
    m.querySelector('.bubble').append(t);
    return m;
  };
  return { box, user, text, quiet, peer };
}

// 工具卡 / thinking 卡 / 助手步骤（带可读的 .msg-time，和真实渲染一致）。
const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
const toolHtml = (name, sum, body) => '<details class="tool-block"><summary><span class="tool-name">' + esc(name)
  + '</span><span class="tool-summary-text">' + esc(sum) + '</span></summary><div class="tool-body">' + esc(body) + '</div></details>';
const thinkHtml = (t) => '<details class="tool-block thinking-block"><summary>thinking…</summary><div class="tool-body">' + esc(t) + '</div></details>';
function asstMaker(doc, box) {
  return (inner, clock) => {
    const m = doc.createElement('div');
    m.className = 'msg msg-assistant';
    m.innerHTML = '<div class="role-tag">agent<span class="msg-time">2026-11-13 ' + clock + '</span></div><div class="bubble">' + inner + '</div>';
    box.appendChild(m);
    return m;
  };
}

async function main() {
  console.log('分组边界 / worker 回报');
  const env = makeEnv({ api: { '/api/needs-you': () => sampleNeeds(Date.now()), '/api/agent-board': () => sampleBoard() } });
  const { w, doc, ev } = env;
  ev("pa.mode = 'agent'; document.body.classList.add('pa-on'); pa.view = 'chat'");
  ev(`state.sessions = ${J(sampleSessions())}; state.agentBoard = ${J(sampleBoard())}`);
  ev(`pa.needs.items = ${J(sampleNeeds(Date.now()).items)}; pa.needs.loaded = true`);
  ev("state.current = state.sessions.find(s => s.main_agent)");
  const b = build(doc);
  b.user('开始吧');
  b.peer('w·支付重构', '【进度】回调幂等键已加', T0 + 1000);
  b.quiet();
  b.peer('w·登录改版', '【完成】v2.html 已上传', T0 + 2000);
  b.peer('runtime', '【卡住】w·数据迁移 超过 10 分钟没有输出', T0 + 3000);
  b.peer('w·支付重构', '【进度】回调幂等键已加', T0 + 4000);
  b.text('收到，我来汇总。');
  b.peer('w·支付重构', '【进度】第二轮', T0 + 60 * 60000);
  ev('agentFoldNow()');
  const repFolds = () => [...doc.querySelectorAll('#messages > .pa-fold:not(.silent):not(.a2a)')];
  const silentFolds = () => [...doc.querySelectorAll('#messages > .pa-fold.silent')];
  check('用户输入、主 Agent 正文不被折进去；静默工具步骤不切开 worker 回报组', repFolds().length === 2
    && repFolds()[0].querySelectorAll('.pa-rep').length === 4 && repFolds()[1].querySelectorAll('.pa-rep').length === 1, String(repFolds().length));
  check('静默工具步骤自己折成一组（不再平铺）', silentFolds().length === 1 && silentFolds()[0].querySelectorAll('.pa-rep.step').length === 1);
  check('worker 回报组用 a2a-in 淡紫 class，工具组不带', repFolds().every((f) => f.classList.contains('a2a-in') && !f.classList.contains('a2a'))
    && !silentFolds().some((f) => f.classList.contains('a2a-in')));
  const css = fs.readFileSync(path.resolve(__dirname, '../../web/style.css'), 'utf8');
  const wrCss = css.slice(css.indexOf('.pa-fold.a2a-in'), css.indexOf('.pa-pill.mono'));
  check('CSS: 回报组状态色复用 --green / --warning-fg / --red token（不硬编码）',
    wrCss.includes('--fold-accent: var(--thinking)') && wrCss.includes('.pa-fold.a2a-in.is-ok') && wrCss.includes('var(--green)')
    && wrCss.includes('.pa-fold.a2a-in.is-warn') && wrCss.includes('var(--warning-fg)')
    && wrCss.includes('.pa-fold.a2a-in.is-neutral') && wrCss.includes('var(--dim)')
    && wrCss.includes('.pa-fold.a2a-in.is-error') && wrCss.includes('var(--red)') && wrCss.includes('var(--accent)'));
  check('折叠组占原来的位置：回报组 / 静默组 / 正文回复顺序不变', J([...b.box.children].map((n) => (n.classList.contains('pa-fold') ? (n.classList.contains('silent') ? 'silent' : 'fold') : n.classList.contains('msg-user') ? 'user' : n.querySelector('.tool-block') ? 'quiet' : 'text'))) === J(['user', 'fold', 'silent', 'text', 'fold']), J([...b.box.children].map((n) => n.className)));
  check('回报组默认展开（头部写「已展开」），静默组仍默认折叠', repFolds()[0].classList.contains('open') && !silentFolds()[0].classList.contains('open') && /已展开/.test(repFolds()[0].querySelector('.pa-fold-h').textContent));
  const head = repFolds()[0].querySelector('.pa-fold-h').textContent;
  check('回报组头部仍按 worker / 系统通知计数', /2 条 worker 回报 · 1 条系统通知/.test(head), head);
  check('重复回报只算一条并标注去重', /去重 1/.test(head) && repFolds()[0].querySelectorAll('.pa-rep.dup').length === 1);
  check('已入「需要你」计数仍挂在回报组上', /3 项已入「需要你」/.test(head), head);
  // 手动折叠后：重绘 / 新回报 / 「加载更多」前插都不能强制打开
  repFolds()[0].querySelector('.pa-fold-h').click();
  check('手动折叠：头部变「已折叠」', !repFolds()[0].classList.contains('open') && /已折叠/.test(repFolds()[0].querySelector('.pa-fold-h').textContent));
  const repSnap = b.box.innerHTML;
  ev('agentFoldNow()');
  check('重复扫描不改动结构（幂等），也不强制打开', b.box.innerHTML === repSnap && !repFolds()[0].classList.contains('open'));
  b.peer('w·数据迁移', '【受阻】全量迁移超窗口', T0 - 5000);
  b.box.insertBefore(b.box.lastElementChild, b.box.querySelector('.msg-user').nextSibling);
  ev('agentFoldNow()');
  check('「加载更多」前插更早的回报并进已有组，仍保持手动折叠', repFolds().length === 2 && repFolds()[0].querySelectorAll('.pa-rep').length === 5 && !repFolds()[0].classList.contains('open'));
  const freshPeer = b.peer('w·监控告警', '【进度】新到一条回报', T0 + 5000);
  b.box.insertBefore(freshPeer, repFolds()[0].nextSibling);
  ev('agentFoldNow()');
  check('新回报到达并进折叠组，也不强制打开', repFolds()[0].querySelectorAll('.pa-rep').length === 6 && !repFolds()[0].classList.contains('open'));
  repFolds()[0].querySelector('.pa-fold-h').click();
  check('手动展开：头部变「已展开」，状态记进 pa.foldOpen', repFolds()[0].classList.contains('open') && /已展开/.test(repFolds()[0].querySelector('.pa-fold-h').textContent) && Object.values(ev('pa.foldOpen')).includes(true));
  repFolds()[0].querySelectorAll('.pa-rep-h')[1].click();
  check('点一行才展开原始气泡', repFolds()[0].querySelectorAll('.pa-rep')[1].classList.contains('open') && !!repFolds()[0].querySelectorAll('.pa-rep')[1].querySelector('.msg-peer .bubble'));
  const assistBefore = doc.querySelectorAll('#messages > .msg-assistant').length;
  ev('agentUnfoldAll()');
  check('还原：折叠组全拆掉，peers 和静默步骤都回到对话流', doc.querySelectorAll('.pa-fold').length === 0 && doc.querySelectorAll('#messages > .msg-assistant').length === assistBefore + 1);

  console.log('静默步骤统一折叠：混合工具 / thinking / 纯看板 / 带正文');
  const env2 = makeEnv({ api: { '/api/needs-you': () => sampleNeeds(Date.now()), '/api/agent-board': () => sampleBoard() } });
  const d2 = env2.doc, ev2 = env2.ev;
  ev2("pa.mode = 'agent'; document.body.classList.add('pa-on'); pa.view = 'chat'");
  ev2(`state.sessions = ${J(sampleSessions())}; state.agentBoard = ${J(sampleBoard())}`);
  ev2("state.current = state.sessions.find(s => s.main_agent)");
  const b2 = build(d2);
  const asst = asstMaker(d2, b2.box);
  b2.user('看一眼支付重构在干什么，顺手记到退款卡上');
  b2.peer('w·支付重构', '【进度】回调幂等键已加', T0 + 1000);
  asst(toolHtml('mcp__agentdeck__board_comment', '{"id":"refund"}', '{"id":"refund","text":"回调幂等键已加"}')
    + toolHtml('mcp__agentdeck__board_update', '{"id":"refund"}', '{"id":"refund","status":"进行中"}'), '10:00:01');
  asst(toolHtml('mcp__agentdeck__get_session', 'session=支付重构', '{"session":"s-pay"}')
    + toolHtml('mcp__agentdeck__read_session_messages', 'before=…', '{"session":"s-pay"}')
    + toolHtml('Bash', 'git status --short', 'git status')
    + toolHtml('Read', '/tmp/refund.md', '{}'), '10:00:02');
  asst(thinkHtml('先看看 worker 现在跑到哪一步了，再决定要不要打扰它。'), '10:00:03');
  const withText = asst(thinkHtml('顺手确认一下没有未提交的改动。')
    + toolHtml('Bash', 'git log -1 --oneline', 'git log') + '<p>查完了，正在汇总。</p>', '10:00:04');
  b2.text('查完了，正在汇总。');
  asst(toolHtml('Bash', 'agentdeck board comment --task "$AGENTDECK_TASK_ID" --text "已核对退款进度"', 'agentdeck board comment …'), '10:05:00');
  asst(toolHtml('mcp__agentdeck__board_comment', '{"id":"refund"}', '{"id":"refund","text":"已核对退款进度"}'), '10:05:01');
  b2.peer('w·登录改版', '【完成】v2.html 已上传', T0 + 10 * 60000);
  ev2('agentFoldNow()');
  const sf = () => [...d2.querySelectorAll('#messages > .pa-fold.silent')];
  const rf = () => [...d2.querySelectorAll('#messages > .pa-fold:not(.silent)')];
  check('混合工具 + thinking 的连续步骤成一整组；带正文的回复另起一组；纯看板一组；回报组各归各', sf().length === 3 && rf().length === 2, J([...b2.box.children].map((n) => n.className)));
  const a = sf()[0];
  const headA = a.querySelector('.pa-fold-h').textContent.replace(/\s+/g, ' ');
  check('头部：N 个工具调用 · M 步操作，默认折叠', /^6 个工具调用 · 3 步操作已折叠/.test(headA) && !a.classList.contains('open'), headA);
  check('类型小计：看板 / 读取会话 / Bash / 其他', J([...a.querySelectorAll('.ws .pa-pill')].map((p) => p.textContent)) === J(['看板 ×2', '读取会话 ×2', 'Bash', '其他']), J([...a.querySelectorAll('.ws .pa-pill')].map((p) => p.textContent)));
  check('每步一行：看板步给动作和卡点，混合步给工具名与摘要，thinking 步标「思考」', a.querySelectorAll('.pa-rep.step').length === 3
    && /支付网关：退款链路迁移/.test(a.querySelectorAll('.pa-rep')[0].textContent) && /回调幂等键已加/.test(a.querySelectorAll('.pa-rep')[0].textContent)
    && /get_session/.test(a.querySelectorAll('.pa-rep')[1].textContent) && /git status/.test(a.querySelectorAll('.pa-rep')[1].textContent)
    && /思考/.test(a.querySelectorAll('.pa-rep')[2].textContent) && /先看看 worker/.test(a.querySelectorAll('.pa-rep')[2].textContent));
  check('thinking 收在组里，不留在对话流', a.querySelectorAll('.thinking-block').length === 1 && !b2.box.querySelector(':scope > .msg-assistant > .bubble > .thinking-block'));
  check('带正文的回复：正文留在对话流，工具卡从消息里搬走', withText.parentElement === b2.box
    && /查完了，正在汇总/.test(withText.textContent) && !withText.querySelector(':scope > .bubble > .tool-block'));
  const partFold = sf()[1];
  check('工具部分单独一组，就挂在这条回复下面', withText.nextElementSibling === partFold && partFold.classList.contains('silent') && partFold.querySelectorAll('.pa-rep.step').length === 1);
  const pHead = partFold.querySelector('.pa-fold-h').textContent.replace(/\s+/g, ' ');
  check('这组头部只数它的工具调用（thinking 不算调用）', /^1 个工具调用 · 1 步操作/.test(pHead) && J([...partFold.querySelectorAll('.ws .pa-pill')].map((p) => p.textContent)) === J(['Bash']), pHead);
  check('组里保留 thinking + 工具卡，正文不在组里', partFold.querySelectorAll('.pa-rep-b .tool-block').length === 2 && partFold.querySelectorAll('.thinking-block').length === 1 && !/查完了，正在汇总/.test(partFold.textContent));
  const bHead = sf()[2].querySelector('.pa-fold-h').textContent.replace(/\s+/g, ' ');
  check('纯看板组：动作小计（评论 ×2），不给工具类型 chip', /^2 个工具调用 · 2 步操作/.test(bHead)
    && J([...sf()[2].querySelectorAll('.ws .pa-pill')].map((p) => p.textContent)) === J(['评论 ×2']), bHead + ' | ' + J([...sf()[2].querySelectorAll('.ws .pa-pill')].map((p) => p.textContent)));
  console.log('静默组：展开 / 幂等 / load more');
  a.querySelector('.pa-fold-h').click();
  check('点头部展开静默组', a.classList.contains('open') && a.querySelector('.pa-fold-h').getAttribute('aria-expanded') === 'true');
  a.querySelector('.pa-rep-h').click();
  check('点一行才展开原始步骤（工具卡都在）', a.querySelector('.pa-rep').classList.contains('open') && a.querySelectorAll('.pa-rep-b .tool-block').length === 7);
  const snapA = b2.box.innerHTML;
  ev2('agentFoldNow()');
  check('重复扫描不改结构（幂等）', b2.box.innerHTML === snapA && a.classList.contains('open'));
  const early = asst(toolHtml('mcp__agentdeck__get_session', 'session=支付重构', '{"session":"s-pay"}'), '09:59:00');
  a.before(early); // 「加载更多」：更早的步骤前插到组旁边
  ev2('agentFoldNow()');
  const aAfter = sf()[0];
  check('前插的更早步骤并进同一组，计数增加，展开状态不重置', sf().length === 3 && aAfter.querySelectorAll('.pa-rep.step').length === 4
    && /^7 个工具调用 · 4 步操作/.test(aAfter.querySelector('.pa-fold-h').textContent.replace(/\s+/g, ' ')) && aAfter.classList.contains('open'));
  ev2('agentUnfoldAll()');
  check('还原：带正文回复的工具卡回到那条回复下面，正文不动', d2.querySelectorAll('.pa-fold').length === 0
    && !!withText.querySelector(':scope > .bubble > .tool-block') && /查完了，正在汇总/.test(withText.textContent));

  console.log('thinking-only');
  const env3 = makeEnv({ api: { '/api/needs-you': () => sampleNeeds(Date.now()), '/api/agent-board': () => sampleBoard() } });
  const d3 = env3.doc, ev3 = env3.ev;
  ev3("pa.mode = 'agent'; document.body.classList.add('pa-on'); pa.view = 'chat'");
  ev3(`state.sessions = ${J(sampleSessions())}; state.agentBoard = ${J(sampleBoard())}`);
  ev3("state.current = state.sessions.find(s => s.main_agent)");
  const b3 = build(d3);
  const asst3 = asstMaker(d3, b3.box);
  b3.user('想一下');
  asst3(thinkHtml('先确认要不要动线上，再决定下一步。'), '10:10:00');
  b3.text('想好了。');
  ev3('agentFoldNow()');
  const only = [...d3.querySelectorAll('#messages > .pa-fold.silent')];
  check('只有 thinking 的步骤也折，标题写「N 步思考」', only.length === 1 && /^1 步思考已折叠/.test(only[0].querySelector('.pa-fold-h').textContent.replace(/\s+/g, ' ')));
  check('thinking 组给「思考」小计，thinking 本体藏在组里', J([...only[0].querySelectorAll('.ws .pa-pill')].map((p) => p.textContent)) === J(['思考 ×1'])
    && only[0].querySelectorAll('.thinking-block').length === 1 && !b3.box.querySelector(':scope > .msg-assistant > .bubble > .thinking-block'));
  check('正文回复仍然在对话流里，不被吞', d3.querySelectorAll('#messages > .msg-assistant').length === 1 && b3.box.querySelector(':scope > .msg-assistant').textContent.includes('想好了'));

  console.log('thinking 内容晚到');
  const env4 = makeEnv({ api: { '/api/needs-you': () => sampleNeeds(Date.now()), '/api/agent-board': () => sampleBoard() } });
  const d4 = env4.doc, ev4 = env4.ev;
  ev4("pa.mode = 'agent'; document.body.classList.add('pa-on'); pa.view = 'chat'");
  ev4(`state.sessions = ${J(sampleSessions())}; state.agentBoard = ${J(sampleBoard())}`);
  ev4("state.current = state.sessions.find(s => s.main_agent)");
  const b4 = build(d4);
  const asst4 = asstMaker(d4, b4.box);
  b4.user('想一下');
  asst4(thinkHtml(''), '10:20:00');
  ev4('agentFoldNow()');
  const row4 = d4.querySelector('#messages > .pa-fold.silent .pa-rep.step');
  const tx4 = () => (row4 && row4.querySelector('.pa-rep-h .tx') ? row4.querySelector('.pa-rep-h .tx').textContent : '');
  check('thinking 还没内容时显示占位', !!row4 && tx4() === '这一步只有思考', tx4());
  row4.querySelector('.thinking-block .tool-body').textContent = '先看调用链，再决定是否改接口。';
  ev4('agentFoldNow()');
  check('流式 thinking 到达后行摘要跟着更新', /先看调用链/.test(tx4()), tx4());

  console.log('回报组状态色');
  const env5 = makeEnv({ api: { '/api/needs-you': () => ({ items: [], counts: { all: 0, perm: 0, ask: 0, blocked: 0, review: 0 }, board: { ok: true } }), '/api/agent-board': () => sampleBoard() } });
  const d5 = env5.doc, ev5 = env5.ev;
  ev5("pa.mode = 'agent'; document.body.classList.add('pa-on'); pa.view = 'chat'");
  ev5(`state.sessions = ${J(sampleSessions())}; state.agentBoard = ${J(sampleBoard())}; pa.needs.items = []; pa.needs.counts = { all: 0, perm: 0, ask: 0, blocked: 0, review: 0 }; pa.needs.loaded = true`);
  ev5("state.current = state.sessions.find(s => s.main_agent)");
  const b5 = build(d5);
  b5.user('开始');
  b5.quiet();
  b5.peer('w·支付重构', '【完成】回调幂等键已上线', T0 + 1000);
  b5.text('收到。');
  ev5('agentFoldNow()');
  const f5 = () => d5.querySelector('#messages > .pa-fold.a2a-in');
  const tool5 = () => d5.querySelector('#messages > .pa-fold.silent');
  check('普通/已完成 worker 回报组：is-ok 绿色，工具组不带状态色', !!f5() && f5().classList.contains('is-ok')
    && !f5().classList.contains('is-warn') && f5().dataset.state === 'ok'
    && !!tool5() && tool5().classList.contains('silent') && !tool5().classList.contains('is-ok') && !tool5().classList.contains('is-warn'));
  ev5(`pa.needs.items = [{ id: 'blocked:t', kind: 'blocked', state: 'open', session_id: 's-pay', session_name: 'w·支付重构', title: '等待拍板', created_at: ${Date.now()} }]; pa.needs.counts = { all: 1, perm: 0, ask: 0, blocked: 1, review: 0 }`);
  ev5('agentFoldRefresh()');
  check('有待人工/需要你：is-warn 黄色，组头显示 1 项已入需要你', f5().classList.contains('is-warn')
    && !f5().classList.contains('is-ok') && f5().dataset.state === 'warn'
    && /1 项已入「需要你」/.test(f5().querySelector('.pa-fold-h').textContent));

  b5.text('再看系统通知。');
  b5.peer('runtime', 'worker 卡住：已静默 15 分钟没有产出', T0 + 20 * 60000);
  b5.text('知道了。');
  ev5('agentFoldNow()');
  const groups5 = () => [...d5.querySelectorAll('#messages > .pa-fold.a2a-in')];
  const sysNormal = groups5().find((f) => /系统通知/.test(f.textContent) && /卡住/.test(f.textContent) && !/异常结束/.test(f.textContent));
  check('普通系统通知组：is-neutral 中性灰，不带红/绿/黄', !!sysNormal && sysNormal.classList.contains('is-neutral')
    && !sysNormal.classList.contains('is-error') && !sysNormal.classList.contains('is-ok') && !sysNormal.classList.contains('is-warn')
    && sysNormal.dataset.state === 'neutral' && !sysNormal.querySelector('.pa-rep.is-error'));

  b5.text('最后看异常。');
  b5.peer('runtime', 'worker 异常结束\n- 错误：boom', T0 + 30 * 60000);
  b5.text('收到异常。');
  ev5('agentFoldNow()');
  const sysErr = groups5().find((f) => /异常结束/.test(f.textContent));
  check('异常系统通知组：is-error 红色，行/图标/标题用 danger 标记', !!sysErr && sysErr.classList.contains('is-error')
    && !sysErr.classList.contains('is-warn') && !sysErr.classList.contains('is-ok') && !sysErr.classList.contains('is-neutral')
    && sysErr.dataset.state === 'error' && !!sysErr.querySelector('.pa-rep.is-error .err-ic')
    && /异常/.test(sysErr.querySelector('.pa-fold-h').textContent));
  check('普通系统通知行不带红色 class', !sysNormal.querySelector('.pa-rep.is-error'));

  console.log('折叠头「已入需要你」：直接开右栏卡片，不跳队列');
  const env6 = makeEnv({ api: { '/api/needs-you': () => sampleNeeds(Date.now()), '/api/agent-board': () => sampleBoard() } });
  const d6 = env6.doc, ev6 = env6.ev;
  ev6("pa.mode = 'agent'; document.body.classList.add('pa-on'); pa.view = 'chat'");
  ev6(`state.sessions = ${J(sampleSessions())}; state.agentBoard = ${J(sampleBoard())}`);
  ev6(`pa.needs.items = ${J(sampleNeeds(Date.now()).items)}; pa.needs.loaded = true`);
  ev6("state.current = state.sessions.find(s => s.main_agent)");
  const b6 = build(d6);
  b6.user('开始');
  b6.peer('w·支付重构', '【进度】回调幂等键已加', T0 + 1000);
  b6.peer('w·登录改版', '【完成】v2.html 已上传', T0 + 2000);
  // 记录视图切换 / 开卡 / 队列定位的调用，同时保留真实实现（开卡要真的拉起右栏）。
  ev6(`window.__showViews = []; window.__openCards = []; window.__focusItems = [];
agentShowView = (function (orig) { return function (v) { window.__showViews.push(v); return orig.apply(this, arguments); }; })(agentShowView);
agentOpenCard = (function (orig) { return function (t, i) { window.__openCards.push([t, i]); return orig.apply(this, arguments); }; })(agentOpenCard);
agentFocusItem = function (i) { window.__focusItems.push(i); return true; };`);
  ev6('agentFoldNow()');
  const f6 = () => d6.querySelector('#messages > .pa-fold.a2a-in');
  const links6 = () => [...f6().querySelectorAll('.pa-rep .lk')];
  check('每个 worker 的最后一条回报都有「已入需要你」链接', links6().length === 2, String(links6().length));
  links6()[0].click();
  check('点单条回报的链接：开该 worker 第一条待办的卡（refund / perm:p1）', J(ev6('__openCards')) === J([['refund', 'perm:p1']])
    && ev6('__showViews.length') === 0, J([ev6('__openCards'), ev6('__showViews')]));
  check('主对话保持：中栏仍是主 Agent 会话，右栏打开这张卡', ev6('pa.view') === 'chat'
    && ev6('pa.ui.card') === 'refund' && ev6("document.querySelector('#agent-aside').classList.contains('hidden')") === false);
  links6()[1].click();
  check('多卡取对应 worker 的第一条（登录改版 → ask:a1 / login）', J(ev6('__openCards')[1]) === J(['login', 'ask:a1']), J(ev6('__openCards')));
  f6().querySelector('.pa-fold-h .pa-pill.lk').click();
  check('点组头「N 项已入需要你」：开第一张卡，不跳队列', J(ev6('__openCards')[2]) === J(['refund', 'perm:p1'])
    && ev6('__showViews.length') === 0 && ev6('__focusItems.length') === 0, J([ev6('__openCards'), ev6('__showViews'), ev6('__focusItems')]));

  console.log('无 task_id 回退：worker 当前任务卡，最后才去队列');
  ev6(`pa.needs.items = [
    { id: 'blocked:nobind', kind: 'blocked', state: 'open', session_id: 's-pay', title: '等待拍板', created_at: ${Date.now()} },
    { id: 'review:nobind', kind: 'review', state: 'open', session_id: 's-login', title: '待验收', created_at: ${Date.now()} }
  ]`);
  ev6('agentFoldRefresh(); window.__openCards = []; window.__focusItems = []; window.__showViews = [];');
  links6()[0].click();
  check('条目没有 task_id：回退该 worker 当前任务卡（refund），不直接跳队列',
    J(ev6('__openCards')) === J([['refund', '']]) && ev6('__showViews.length') === 0
      && ev6('__focusItems.length') === 0 && ev6('pa.ui.card') === 'refund',
    J([ev6('__openCards'), ev6('__focusItems'), ev6('__showViews')]));
  f6().querySelector('.pa-fold-h .pa-pill.lk').click();
  check('组头 chip 同规则回退当前任务卡',
    J(ev6('__openCards')) === J([['refund', ''], ['refund', '']])
      && ev6('__showViews.length') === 0 && ev6('__focusItems.length') === 0,
    J([ev6('__openCards'), ev6('__focusItems')]));
  ev6(`pa.needs.items = [{ id: 'review:login', kind: 'review', state: 'open', session_id: 's-login', task_id: 'login', task_title: '登录页改版', task_status: '待验收', title: '登录页改版', created_at: ${Date.now()} }]`);
  ev6('agentFoldRefresh(); window.__openCards = []; window.__focusItems = []; window.__showViews = [];');
  links6()[0].click();
  check('待验收条目也直接开对应卡（不跳队列）', J(ev6('__openCards')) === J([['login', 'review:login']])
    && ev6('__showViews.length') === 0 && ev6('__focusItems.length') === 0 && ev6('pa.ui.card') === 'login', J(ev6('__openCards')));

  // 同一个 worker 同时挂着已完成旧卡和进行中新卡：回报正文里的 task_id 必须优先，
  // 不能被 needs 条目（服务端按 session 最近更新绑定的旧卡）带偏。
  console.log('回报正文 task_id 优先于 worker 维度的旧卡绑定');
  const staleBoard = sampleBoard();
  staleBoard.tasks.unshift(
    { id: 'refund-new', title: '15.88 全量 94 case 三模型分类', full_title: '15.88 全量 94 case 三模型分类', status: '进行中', session: 's-pay', worker: 'w·支付重构', updated_at: '2026-11-13 12:00:00', project: 'P', timeline: [], artifacts: [] },
    { id: 'refund-old', title: 'Case 快照脚本 + 20 个漏出问题分类报告', full_title: 'Case 快照脚本 + 20 个漏出问题分类报告', status: '已完成', session: 's-pay', worker: 'w·支付重构', updated_at: '2026-11-13 10:00:00', project: 'P', timeline: [], artifacts: [] }
  );
  const staleItems = [
    { id: 'review:refund-old', kind: 'review', state: 'open', session_id: 's-pay', task_id: 'refund-old', task_title: 'Case 快照脚本 + 20 个漏出问题分类报告', task_status: '待验收', title: '旧卡', created_at: Date.now() - 10000 },
    { id: 'blocked:refund-new', kind: 'blocked', state: 'open', session_id: 's-pay', task_id: 'refund-new', task_title: '15.88 全量 94 case 三模型分类', task_status: '待人工', title: '新卡', created_at: Date.now() - 5000 },
  ];
  const starEnv = () => {
    const e = makeEnv({ api: { '/api/needs-you': () => sampleNeeds(Date.now()), '/api/agent-board': () => staleBoard } });
    e.ev("pa.mode = 'agent'; document.body.classList.add('pa-on'); pa.view = 'chat'");
    e.ev(`state.sessions = ${J(sampleSessions())}; state.agentBoard = ${J(staleBoard)}`);
    e.ev(`pa.needs.items = ${J(staleItems)}; pa.needs.loaded = true`);
    e.ev("state.current = state.sessions.find(s => s.main_agent)");
    e.ev(`window.__openCards = []; window.__focusItems = []; window.__showViews = [];
agentOpenCard = (function (orig) { return function (t, i) { window.__openCards.push([t, i]); return orig.apply(this, arguments); }; })(agentOpenCard);
agentFocusItem = function (i) { window.__focusItems.push(i); return true; };`);
    return e;
  };

  // ① 正文带 task_id：点新回报打开新卡，并选中该卡自己的待办（不是旧卡）。
  const e7 = starEnv();
  const b7 = build(e7.doc);
  b7.user('开始');
  b7.peer('w·支付重构', '【进度】新任务已开工 task_id=refund-new', T0 + 1000);
  e7.ev('agentFoldNow()');
  const f7 = () => e7.doc.querySelector('#messages > .pa-fold.a2a-in');
  f7().querySelector('.pa-rep .lk').click();
  check('点新回报打开它正文里的卡（refund-new / blocked:refund-new），不是旧卡',
    J(e7.ev('__openCards')) === J([['refund-new', 'blocked:refund-new']])
      && e7.ev('__showViews.length') === 0 && e7.ev('pa.ui.card') === 'refund-new',
    J([e7.ev('__openCards'), e7.ev('pa.ui.card')]));
  f7().querySelector('.pa-fold-h .pa-pill.lk').click();
  check('组头 chip 也按本组回报的 task_id 开新卡',
    J(e7.ev('__openCards')) === J([['refund-new', 'blocked:refund-new'], ['refund-new', 'blocked:refund-new']]),
    J(e7.ev('__openCards')));
  // ② 正文 task_id 在队列里没有对应条目：仍按正文开卡（itemId 为空）。
  e7.ev(`pa.needs.items = ${J([staleItems[0]])}; window.__openCards = []; window.__focusItems = [];`);
  e7.ev('agentFoldRefresh()');
  f7().querySelector('.pa-rep .lk').click();
  check('正文 task_id 无对应待办时仍开这张卡（不带队列条目）',
    J(e7.ev('__openCards')) === J([['refund-new', '']]) && e7.ev('__focusItems.length') === 0,
    J([e7.ev('__openCards'), e7.ev('__focusItems')]));

  // ③ 正文没写 task_id：回退 worker 当前在做的卡（进行中 refund-new），不是已完成旧卡。
  const e8 = starEnv();
  const b8 = build(e8.doc);
  b8.user('开始');
  b8.peer('w·支付重构', '【进度】刚跑完一批', T0 + 1000);
  e8.ev('agentFoldNow()');
  e8.doc.querySelector('#messages > .pa-fold.a2a-in .pa-rep .lk').click();
  check('正文没有 task_id：回退当前进行中的卡（refund-new），不选已完成旧卡',
    J(e8.ev('__openCards')) === J([['refund-new', 'blocked:refund-new']]) && e8.ev('pa.ui.card') === 'refund-new',
    J([e8.ev('__openCards'), e8.ev('pa.ui.card')]));
  // ④ 连当前卡都没有绑定时，才退回旧行为：队列定位。
  const e9 = starEnv();
  e9.ev("state.agentBoard = { tasks: [] }; pa.needs.items = " + J([staleItems[0]]));
  const b9 = build(e9.doc);
  b9.user('开始');
  b9.peer('w·支付重构', '【进度】没有绑定卡的回报', T0 + 1000);
  e9.ev('agentFoldNow()');
  e9.doc.querySelector('#messages > .pa-fold.a2a-in .pa-rep .lk').click();
  check('消息和 worker 都没有卡时才回退 agentFocusItem',
    J(e9.ev('__focusItems')) === J(['review:refund-old']) && e9.ev('__openCards.length') === 0,
    J([e9.ev('__focusItems'), e9.ev('__openCards')]));

  console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
