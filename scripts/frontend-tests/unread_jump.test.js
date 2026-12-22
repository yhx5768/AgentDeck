// 主 Agent 会话未读消息：已读位置（localStorage）+ 未读计数 + 「N 条未读消息」胶囊 + 点击跳到第一条未读。
// 覆盖：首次基线、非前台计数（用户/看板回复/助手正文/worker 回报）、工具步骤/乐观气泡/去重回报排除、
// 切回显示胶囊、点击插入未读分隔线并清未读、滚到底/停在底部自动已读、折叠组展开、刷新后位置保持、普通模式。
const fs = require('fs');
const path = require('path');
const { makeEnv, sampleSessions, sampleBoard } = require('./pa_harness');

let failed = 0;
function check(name, cond, extra) {
  if (cond) console.log('  ok  ' + name);
  else { failed++; console.log('  FAIL ' + name + (extra ? '  →  ' + extra : '')); }
}
const J = (x) => JSON.stringify(x);
const T0 = 1700000000000;

function setup(opts = {}) {
  const env = makeEnv({ mode: opts.mode || 'agent', width: 1440 });
  const { w, doc, ev } = env;
  ev(`state.sessions = ${J(sampleSessions())}; state.agentBoard = ${J(sampleBoard())}; state.current = state.sessions.find(s => s.main_agent);`);
  ev(`pa.mode = ${J(opts.mode || 'agent')}; document.body.classList.toggle('pa-on', pa.mode === 'agent'); pa.view = ${J(opts.view || 'chat')}`);
  doc.querySelector('#chat-view').classList.remove('hidden');
  doc.querySelector('#msg-wrap').classList.remove('hidden');
  const box = doc.querySelector('#messages');
  Object.defineProperty(box, 'scrollHeight', { value: 5000, configurable: true });
  Object.defineProperty(box, 'clientHeight', { value: 500, configurable: true });
  box.scrollTop = 0;
  return env;
}
function addMsg(doc, cls, ts, bubbleHtml) {
  const m = doc.createElement('div');
  m.className = 'msg ' + cls;
  if (ts != null) m.dataset.ts = String(ts);
  m.innerHTML = '<div class="role-tag"></div><div class="bubble">' + (bubbleHtml || '') + '</div>';
  doc.querySelector('#messages').appendChild(m);
  return m;
}
const addUser = (doc, ts, extraCls) => addMsg(doc, 'msg-user' + (extraCls ? ' ' + extraCls : ''), ts, '<p>hi</p>');
const addText = (doc, ts, text) => addMsg(doc, 'msg-assistant', ts, '<p>' + (text || 'reply') + '</p>');
const addToolOnly = (doc, ts) => addMsg(doc, 'msg-assistant', ts, '<details class="tool-block"><summary>Bash</summary><div class="tool-body">ls</div></details>');
const addPeer = (doc, ts) => addMsg(doc, 'msg-peer', ts, '<p>worker report</p>');
const readMap = (w) => { try { return JSON.parse(w.localStorage.getItem('cc-webui:pa-read') || '{}'); } catch (_) { return {}; } };
const navChatBadge = (doc) => {
  const items = [...doc.querySelectorAll('#pa-nav .pa-nav-item')];
  const chat = items.find((b) => /主 Agent 会话/.test(b.textContent));
  return chat ? chat.querySelector('.pa-cnt') : null;
};

async function main() {
  console.log('首次基线：已有历史视为已读，不冒未读');
  let env = setup();
  let { w, doc, ev } = env;
  addUser(doc, T0);
  addText(doc, T0 + 1000);
  ev('paUnreadSync()');
  check('首次 sync 把已读位置落盘到最新消息', readMap(w)['s-main'] === T0 + 1000, J(readMap(w)));
  check('已有历史不计未读，左栏无角标', ev('pa.unseen') === 0 && !navChatBadge(doc));
  const pill = doc.querySelector('#pa-unread-pill');
  check('胶囊节点已创建但隐藏', !!pill && pill.classList.contains('hidden'));

  console.log('非前台（看板视图）：用户/助手正文/worker 回报计入；工具步骤/乐观/去重不算');
  ev("pa.view = 'board'");
  doc.querySelector('#msg-wrap').classList.add('hidden');
  ev('state.nearBottom = true');
  const u1 = addUser(doc, T0 + 2000, 'msg-board');
  const a1 = addText(doc, T0 + 3000, '主 Agent 回复');
  addToolOnly(doc, T0 + 3500);
  const opt = addMsg(doc, 'msg-user msg-optimistic', T0 + 3600, '<p>乐观</p>');
  const dupWrap = doc.createElement('div');
  dupWrap.className = 'pa-rep dup';
  dupWrap.innerHTML = '<div class="pa-rep-b"><div class="msg msg-peer" data-ts="' + (T0 + 3700) + '"><div class="bubble"><p>dup</p></div></div></div>';
  doc.querySelector('#messages').appendChild(dupWrap);
  addPeer(doc, T0 + 4000);
  ev("agentUnreadOnLiveEvent({kind:'user',data:{}}); agentUnreadOnLiveEvent({kind:'stream',data:{type:'assistant'}})");
  check('未读 = 用户看板回复 + 助手正文 + worker 回报 = 3', ev('pa.unseen') === 3 && ev('pa.unread.count') === 3, String(ev('pa.unseen')));
  check('左栏「主 Agent 会话」显示 +3', navChatBadge(doc) && navChatBadge(doc).textContent === '+3', navChatBadge(doc) && navChatBadge(doc).textContent);
  check('未读胶囊在看板视图下不显示', doc.querySelector('#pa-unread-pill').classList.contains('hidden'));
  check('非前台不会推进已读位置', readMap(w)['s-main'] === T0 + 1000, J(readMap(w)));
  check('乐观气泡/工具步骤/去重回报被排除', ev('pa.unread.count') === 3 && opt && a1 && u1);

  console.log('切回对话：显示「N 条未读消息」胶囊，不自动清未读');
  ev("pa.view = 'chat'");
  doc.querySelector('#msg-wrap').classList.remove('hidden');
  ev("agentUnreadOnTabSwitch('chat')");
  const pill2 = doc.querySelector('#pa-unread-pill');
  check('胶囊可见，文案 = 3 条未读消息', !pill2.classList.contains('hidden') && /3 条未读消息/.test(pill2.textContent), pill2.textContent);
  check('胶囊在顶部 #chat-tabs 行内', pill2.parentElement && pill2.parentElement.id === 'chat-tabs');
  check('切回时先停在最新处（scrollTop = scrollHeight）', doc.querySelector('#messages').scrollTop === 5000, String(doc.querySelector('#messages').scrollTop));
  check('切回本身不把未读标已读', ev('pa.unseen') === 3 && readMap(w)['s-main'] === T0 + 1000, J(readMap(w)));
  ev("agentUnreadOnScroll()");
  check('程序性滚动后的 scroll 事件被抑制，不误清未读', ev('pa.unseen') === 3);

  console.log('点击胶囊：展开折叠组 → 插入「未读」分隔线 → 滚到第一条未读并高亮 → 清未读/更新已读位置');
  ev("window.__into = null; Element.prototype.scrollIntoView = function () { window.__into = this; };");
  // 把第一条未读折进一个收起的回报组 + 收起的回报行里，验证胶囊会逐层展开
  const fold = doc.createElement('div');
  fold.className = 'pa-fold';
  fold.dataset.key = 'worker@' + (T0 + 2000);
  fold.innerHTML = '<button class="pa-fold-h" aria-expanded="false"></button><div class="pa-fold-b"><div class="pa-rep"><button class="pa-rep-h" aria-expanded="false"></button><div class="pa-rep-b"></div></div></div>';
  fold.querySelector('.pa-rep-b').appendChild(u1);
  doc.querySelector('#messages').insertBefore(fold, doc.querySelector('#messages').firstChild);
  pill2.click();
  const divider = doc.querySelector('#messages .pa-unread-divider');
  const repRow = fold.querySelector('.pa-rep');
  check('折叠组被展开，第一条未读可见', fold.classList.contains('open') && fold.querySelector('.pa-fold-h').getAttribute('aria-expanded') === 'true');
  check('折叠回报行也被展开（.pa-rep.open），否则 .pa-rep-b 仍是 display:none', repRow.classList.contains('open') && repRow.querySelector('.pa-rep-h').getAttribute('aria-expanded') === 'true');
  check('分隔线插在折叠组（第一条未读）之前', !!divider && divider.nextElementSibling === fold, divider && divider.nextElementSibling && divider.nextElementSibling.className);
  check('分隔线文案 = 未读消息 · 3 条', !!divider && /未读消息 · 3 条/.test(divider.textContent), divider && divider.textContent);
  check('第一条未读被滚动到并高亮', ev('window.__into') === u1 && u1.classList.contains('msg-hit-flash'));
  check('点击后清未读、已读位置推进到最新', ev('pa.unseen') === 0 && ev('pa.unread.count') === 0 && readMap(w)['s-main'] === T0 + 4000, J(readMap(w)));
  check('未读数缓存同步清 0（刷新后不会复活）', JSON.parse(w.localStorage.getItem('cc-webui:pa-unread') || '{}')['s-main'] === 0, w.localStorage.getItem('cc-webui:pa-unread'));
  check('胶囊与左栏角标消失', pill2.classList.contains('hidden') && !navChatBadge(doc));

  console.log('刷新前端：未读条数缓存撑住左栏角标，重新打开主会话后按已读位置重算');
  env = setup();
  ({ w, doc, ev } = env);
  w.localStorage.setItem('cc-webui:pa-read', J({ 's-main': T0 }));
  addUser(doc, T0 + 1000);
  addUser(doc, T0 + 2000);
  ev('paUnreadSync()');
  check('sync 把未读数落盘到 cc-webui:pa-unread', JSON.parse(w.localStorage.getItem('cc-webui:pa-unread') || '{}')['s-main'] === 2, w.localStorage.getItem('cc-webui:pa-unread'));
  const env2 = makeEnv({ mode: 'agent', width: 1440 });
  const w2 = env2.w, doc2 = env2.doc, ev2 = env2.ev;
  w2.localStorage.setItem('cc-webui:pa-read', J({ 's-main': T0 }));
  w2.localStorage.setItem('cc-webui:pa-unread', J({ 's-main': 2 }));
  ev2(`state.sessions = ${J(sampleSessions())}; state.current = null; pa.mode = 'agent'; document.body.classList.add('pa-on'); pa.view = 'queue'`);
  ev2('agentOnSessionsLoaded()');
  check('刷新后未打开主会话：左栏角标从缓存恢复 +2', ev2('pa.unseen') === 2 && navChatBadge(doc2) && navChatBadge(doc2).textContent === '+2', J({ u: ev2('pa.unseen'), b: navChatBadge(doc2) && navChatBadge(doc2).textContent }));
  ev2("state.current = state.sessions.find(s => s.main_agent); pa.view = 'chat'; document.querySelector('#chat-view').classList.remove('hidden'); document.querySelector('#msg-wrap').classList.remove('hidden')");
  addUser(doc2, T0 + 1000);
  addUser(doc2, T0 + 2000);
  ev2('paUnreadSync()');
  check('打开主会话后按已读位置重算仍为 2 并显示胶囊', ev2('pa.unseen') === 2 && !doc2.querySelector('#pa-unread-pill').classList.contains('hidden') && /2 条未读消息/.test(doc2.querySelector('#pa-unread-pill').textContent));

  console.log('滚动到底部：正常更新已读位置');
  env = setup();
  ({ w, doc, ev } = env);
  addUser(doc, T0);
  ev('paUnreadSync()');
  ev("pa.view = 'chat'; state.nearBottom = false");
  addText(doc, T0 + 1000, '新回复');
  ev("agentUnreadOnLiveEvent({kind:'stream',data:{type:'assistant'}})");
  check('停在非底部时新消息计未读、胶囊出现', ev('pa.unseen') === 1 && !doc.querySelector('#pa-unread-pill').classList.contains('hidden'));
  ev('pa.unread.suppressScrollUntil = 0; state.nearBottom = true; agentUnreadOnScroll()');
  check('用户滚到底（scroll 事件）→ 标记已读', ev('pa.unseen') === 0 && readMap(w)['s-main'] === T0 + 1000, J(readMap(w)));
  check('胶囊随之消失', doc.querySelector('#pa-unread-pill').classList.contains('hidden'));

  console.log('停留底部时实时到达的消息自动已读');
  env = setup();
  ({ w, doc, ev } = env);
  addUser(doc, T0);
  ev('paUnreadSync()');
  ev("pa.view = 'chat'; state.nearBottom = true; pa.unread.suppressLiveUntil = 0");
  addText(doc, T0 + 1000, '边看边到');
  ev("agentUnreadOnLiveEvent({kind:'stream',data:{type:'assistant'}})");
  check('底部用户直接看到 → 已读位置前进、无未读', ev('pa.unseen') === 0 && readMap(w)['s-main'] === T0 + 1000, J(readMap(w)));
  check('不弹未读胶囊', doc.querySelector('#pa-unread-pill').classList.contains('hidden'));

  console.log('刷新 / 回放：已读位置从 localStorage 恢复，只数其后的消息');
  env = setup();
  ({ w, doc, ev } = env);
  w.localStorage.setItem('cc-webui:pa-read', J({ 's-main': T0 }));
  addUser(doc, T0 + 1000);
  addText(doc, T0 + 2000);
  ev('agentUnreadOnHistoryFlushed()');
  check('回放后按已读位置算出 2 条未读', ev('pa.unseen') === 2 && ev('pa.unread.count') === 2);
  check('回放完成显示胶囊', !doc.querySelector('#pa-unread-pill').classList.contains('hidden') && /2 条未读消息/.test(doc.querySelector('#pa-unread-pill').textContent));
  check('回放程序性滚动不吞掉未读', readMap(w)['s-main'] === T0 && ev('pa.unseen') === 2, J(readMap(w)));

  console.log('普通对话模式（非 Personal Agent）也支持主 Agent 会话');
  env = setup({ mode: 'chat' });
  ({ w, doc, ev } = env);
  addUser(doc, T0);
  ev('paUnreadSync()');
  ev('state.nearBottom = false');
  addText(doc, T0 + 1000, '普通模式回复');
  ev("agentUnreadOnLiveEvent({kind:'stream',data:{type:'assistant'}})");
  check('普通模式停在非底部也算未读并显示胶囊', ev('pa.unseen') === 1 && !doc.querySelector('#pa-unread-pill').classList.contains('hidden'));

  console.log('流式增量合并重算');
  env = setup();
  ({ w, doc, ev } = env);
  addUser(doc, T0);
  ev('paUnreadSync()');
  ev("pa.view = 'board'");
  addText(doc, T0 + 1000, '流式正文');
  ev("agentUnreadOnLiveEvent({kind:'stream',data:{type:'stream_event'}})");
  check('delta 先不立即扫 DOM（合并到 180ms 后）', ev('pa.unseen') === 0);
  await new Promise((r) => setTimeout(r, 260));
  check('合并窗口后计入未读', ev('pa.unseen') === 1, String(ev('pa.unseen')));

  console.log('99+ 封顶与折叠回报计数');
  env = setup();
  ({ w, doc, ev } = env);
  addUser(doc, T0);
  ev('paUnreadSync()');
  ev("pa.view = 'board'");
  const big = doc.createElement('div');
  big.className = 'pa-rep';
  big.innerHTML = '<div class="pa-rep-b"></div>';
  for (let i = 0; i < 105; i++) {
    const m = doc.createElement('div');
    m.className = 'msg msg-peer';
    m.dataset.ts = String(T0 + 1000 + i);
    m.innerHTML = '<div class="bubble"><p>r' + i + '</p></div>';
    big.querySelector('.pa-rep-b').appendChild(m);
  }
  doc.querySelector('#messages').appendChild(big);
  ev('paUnreadSync()');
  check('折叠回报组里的每条回报都计入未读', ev('pa.unseen') === 105, String(ev('pa.unseen')));
  check('左栏角标 99+ 封顶', navChatBadge(doc) && navChatBadge(doc).textContent === '99+', navChatBadge(doc) && navChatBadge(doc).textContent);
  ev("pa.view = 'chat'; document.querySelector('#msg-wrap').classList.remove('hidden'); agentUnreadOnTabSwitch('chat')");
  check('胶囊文案 99+ 条未读消息', /99\+ 条未读消息/.test(doc.querySelector('#pa-unread-pill').textContent), doc.querySelector('#pa-unread-pill').textContent);

  console.log('回放窗口未渲染旧页：计入未读，点胶囊先加载那一页再定位');
  env = setup();
  ({ w, doc, ev } = env);
  w.localStorage.setItem('cc-webui:pa-read', J({ 's-main': T0 }));
  ev(`state.histBase = 1000; state.histRenderedFrom = 2; state.historyBuf = ${J([
    { kind: 'user', ts: new Date(T0).toISOString(), data: { text: '已读' } },
    { kind: 'user', ts: new Date(T0 + 1000).toISOString(), data: { text: '旧未读' } },
    { kind: 'user', ts: new Date(T0 + 3000).toISOString(), data: { text: '已渲染' } },
  ])}`);
  addUser(doc, T0 + 3000);
  ev('paUnreadSync()');
  check('未渲染旧页里的未读也算进条数', ev('pa.unseen') === 2 && ev('pa.unread.firstTs') === T0 + 1000, J({ n: ev('pa.unseen'), f: ev('pa.unread.firstTs') }));
  ev(`window.__loadUntil = -1; window.historyLoadUntil = async (idx) => {
    window.__loadUntil = idx;
    state.histRenderedFrom = 0;
    const box = document.querySelector('#messages');
    const m = document.createElement('div');
    m.className = 'msg msg-user'; m.dataset.ts = '${T0 + 1000}';
    m.innerHTML = '<div class="bubble"><p>旧未读</p></div>';
    box.insertBefore(m, box.firstChild);
    return true;
  };`);
  doc.querySelector('#pa-unread-pill').click();
  await new Promise((r) => setTimeout(r, 30));
  check('点击胶囊先加载未渲染的旧页（historyLoadUntil 传全局下标 histBase + 相对下标）', ev('window.__loadUntil') === 1001, String(ev('window.__loadUntil')));
  const oldMsg = doc.querySelector('#messages .msg[data-ts="' + (T0 + 1000) + '"]');
  const d2 = doc.querySelector('.pa-unread-divider');
  check('分隔线插在第一条未读（旧页消息）之前，文案 2 条', !!d2 && !!oldMsg && d2.nextElementSibling === oldMsg && /未读消息 · 2 条/.test(d2.textContent));
  check('加载后清未读并推进已读位置', ev('pa.unseen') === 0 && readMap(w)['s-main'] === T0 + 3000, J(readMap(w)));

  console.log('紧凑热窗口：未拉正文的未读用绝对下标；已拉过的部分不能重复计');
  env = setup();
  ({ w, doc, ev } = env);
  ev(`state.histBase = 1000; state.histRenderedFrom = 1; state.hotHints = [
    { index: 900, unread: 2, ts: ${T0 + 500} }, { index: 1000, unread: 1, ts: ${T0 + 1000} }
  ]; state.historyBuf = ${J([{ kind:'user', ts:new Date(T0+1000).toISOString(), data:{text:'未读'} }])}`);
  check('摘要和完整页只计一次', ev('paUnreadBuffered("s-main", ' + T0 + ').count') === 3);
  check('第一条未读在正文以外时仍能定位', ev('paUnreadBuffered("s-main", ' + T0 + ').firstIndex') === 900);

  console.log('app.js 挂点与旧折叠计数移除');
  const appSrc = fs.readFileSync(path.resolve(__dirname, '../../web/app.js'), 'utf8');
  for (const hook of ['agentUnreadOnSessionOpened', 'agentUnreadOnTabSwitch', 'agentUnreadOnLiveEvent',
    'agentUnreadOnReplayStart', 'agentUnreadOnHistoryFlushed', 'agentUnreadOnDomChanged', 'agentUnreadOnScroll', 'agentUnreadOnVisibility']) {
    check('app.js 调用了 ' + hook, appSrc.includes(hook));
  }
  const foldSrc = fs.readFileSync(path.resolve(__dirname, '../../web/agent-fold.js'), 'utf8');
  check('旧 pa.unseen++ 已移除（统一走未读位置计数）', !/pa\.unseen\+\+/.test(foldSrc));
  const cssSrc = fs.readFileSync(path.resolve(__dirname, '../../web/style.css'), 'utf8');
  check('高亮动画优先级盖过折叠行 .pa-rep-b .msg { animation:none }',
    /\.msg\.msg-hit-flash\s*\{[^}]*animation:\s*msgHitFlash/.test(cssSrc)
    && cssSrc.indexOf('.msg.msg-hit-flash') > cssSrc.indexOf('.pa-rep-b .msg'));

  console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
