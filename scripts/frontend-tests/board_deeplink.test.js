// 看板独立深链：?view=board（兼容 #board）一键直达主 Agent 的看板 tab；
// ?view=board&task=<id> 再打开那张卡；刷新 / 登录后仍生效；左栏「看板任务」可复制链接。
// 登录回跳的 next 由 login.html 的 safeNext() 处理（只允许站内路径）。
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const { makeEnv, sampleSessions, sampleBoard } = require('./pa_harness');

let failed = 0;
function check(name, cond, extra) {
  if (cond) console.log('  ok  ' + name);
  else { failed++; console.log('  FAIL ' + name + (extra ? '  →  ' + extra : '')); }
}
const J = (x) => JSON.stringify(x);
const tick = (ms) => new Promise((r) => setTimeout(r, ms));

const API = { '/api/agent-board': () => sampleBoard() };

// 预置会话 / 看板快照（等价于「已登录刷新」后 boot 的 loadSessions 完成）。
function setup(url, width = 1440, mode = 'agent') {
  const env = makeEnv({ url, width, api: API });
  const { ev } = env;
  ev(`pa.mode = '${mode}'; document.body.classList.toggle('pa-on', ${mode === 'agent'})`);
  ev(`state.sessions = ${J(sampleSessions())}; state.agentBoard = ${J(sampleBoard())}; pa.needs.loaded = true`);
  return env;
}
async function loaded(env, ms = 40) {
  env.ev('agentOnSessionsLoaded()');
  await tick(ms);
}
const activeTab = (doc) => (doc.querySelector('.chat-tab.active') || {}).dataset;
const boardTabActive = (doc) => {
  const t = doc.querySelector('.chat-tab[data-tab="board"]');
  return !!t && t.classList.contains('active');
};

async function main() {
  console.log('深链 ?view=board：PA 模式首次加载 → 打开主 Agent 并切看板');
  let env = setup('http://localhost/?view=board');
  let { w, doc, ev } = env;
  await loaded(env);
  check('打开主 Agent 会话（不是 worker / 队列）', ev('window.__opened') === 's-main' && ev('state.current && state.current.id') === 's-main', ev('window.__opened'));
  check('切到看板 tab 并高亮', ev('pa.view') === 'board' && boardTabActive(doc), J({ view: ev('pa.view'), tab: activeTab(doc) }));
  check('中栏显示会话区、队列收起', !doc.querySelector('#chat-view').classList.contains('hidden') && doc.querySelector('#needs-view').classList.contains('hidden'));

  console.log('深链只消费一次：之后轮询不把用户拽回看板');
  ev("pa.view = 'queue'");
  await loaded(env, 20);
  check('再触发 sessions 更新不改视图', ev('pa.view') === 'queue', ev('pa.view'));

  console.log('兼容 #board');
  env = setup('http://localhost/#board');
  ({ w, doc, ev } = env);
  await loaded(env);
  check('#board 同样直达看板', ev('window.__opened') === 's-main' && ev('pa.view') === 'board' && boardTabActive(doc), J(ev('pa.view')));

  console.log('深链 ?view=board&task=<id>：PA 模式打开右栏那张卡');
  env = setup('http://localhost/?view=board&task=refund');
  ({ w, doc, ev } = env);
  await loaded(env);
  const aside = doc.querySelector('#agent-aside');
  check('看板 tab 打开', ev('pa.view') === 'board' && boardTabActive(doc), ev('pa.view'));
  check('卡片成为右栏显式焦点', ev('pa.ui.card') === 'refund' && ev('pa.ui.explicit') === true, J({ card: ev('pa.ui.card'), explicit: ev('pa.ui.explicit') }));
  check('看板选中同一张卡', ev('state.boardSelectedId') === 'refund', ev('state.boardSelectedId'));
  check('右栏可见并渲染这张卡', !!aside && !aside.classList.contains('hidden') && /支付网关：退款链路迁移/.test(aside.textContent));

  console.log('普通对话模式：深链同样可用（看板 tab + 抽屉）');
  env = setup('http://localhost/?view=board&task=login', 1440, 'chat');
  ({ w, doc, ev } = env);
  await loaded(env);
  check('打开主 Agent 会话并切看板', ev('window.__opened') === 's-main' && ev('state.current && state.current.id') === 's-main' && boardTabActive(doc), J({ opened: ev('window.__opened'), tab: activeTab(doc) }));
  check('任务参数打开看板抽屉', ev('window.__drawerTask') === 'login', ev('window.__drawerTask'));

  console.log('没有主 Agent：提示并回退正常首页');
  env = makeEnv({ url: 'http://localhost/?view=board', api: API });
  ({ w, doc, ev } = env);
  ev("pa.mode = 'agent'; document.body.classList.add('pa-on'); pa.view = 'queue'");
  ev(`state.sessions = ${J(sampleSessions().filter((s) => !s.main_agent))}; state.agentBoard = ${J(sampleBoard())}; pa.needs.loaded = true`);
  await loaded(env);
  check('不打开任何会话，留在队列', ev('pa.view') === 'queue' && !ev('window.__opened'), J({ view: ev('pa.view'), opened: ev('window.__opened') }));
  check('给出「还没有主 Agent」提示', ev('window.__toasts').some((t) => /还没有主 Agent/.test(t.title)), J(ev('window.__toasts')));

  console.log('左栏「看板任务」入口：复制 / 右键复制 / Ctrl 点击新开，普通点击仍切换');
  for (const width of [1440, 390]) {
    env = makeEnv({ url: 'http://localhost/', width, api: API });
    ({ w, doc, ev } = env);
    ev("pa.mode = 'agent'; document.body.classList.add('pa-on'); pa.view = 'queue'");
    ev(`state.sessions = ${J(sampleSessions())}; state.agentBoard = ${J(sampleBoard())}; state.current = state.sessions.find(s => s.id === 's-main')`);
    ev("document.querySelector('#pa-nav').dataset.sig = ''; paRenderNav()");
    const row = () => [...doc.querySelectorAll('#pa-nav .pa-nav-item')].find((b) => (b.querySelector('.pa-nav-label') || {}).textContent === '看板任务');
    const ext = () => doc.querySelector('#pa-nav .pa-nav-ext');
    check(`${width}: 看板入口有复制 ↗ 按钮`, !!row() && !!ext() && /复制/.test(ext().title));
    ext().click();
    await tick(10);
    check(`${width}: 点击 ↗ 复制独立看板 URL`, J(ev('window.__copied')) === J(['http://localhost/?view=board']), J(ev('window.__copied')));

    ev('window.__copied = []');
    const evt = new w.MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    const notCanceled = row().dispatchEvent(evt);
    await tick(10);
    check(`${width}: 右键看板入口复制链接（并阻止默认菜单）`, notCanceled === false && J(ev('window.__copied')) === J(['http://localhost/?view=board']), J(ev('window.__copied')));

    ev('window.__openTab = null; window.open = (u, t) => { window.__openTab = { u: u, t: t }; return null; }');
    row().dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }));
    check(`${width}: Ctrl 点击在新标签打开独立链接`, !!ev('window.__openTab') && /view=board/.test(ev('window.__openTab.u')) && ev('window.__openTab.t') === '_blank', J(ev('window.__openTab')));
    check(`${width}: 新开不改变当前视图`, ev('pa.view') === 'queue', ev('pa.view'));

    row().click();
    await tick(10);
    check(`${width}: 普通点击仍然切换到看板`, ev('pa.view') === 'board', ev('pa.view'));
  }

  console.log('登录页 safeNext：登录后回到原深链，且拒绝站外地址');
  const loginSrc = fs.readFileSync(path.join(__dirname, '../../web/login.html'), 'utf8');
  const nextOf = (url) => {
    const d = new JSDOM(loginSrc, { runScripts: 'dangerously', url });
    return d.window.eval('safeNext()');
  };
  check('next 路径 + query + hash 一起回跳', nextOf('http://localhost/login.html?next=%2F%3Fview%3Dboard%26task%3Drefund#board') === '/?view=board&task=refund#board');
  check('没有 next 回首页', nextOf('http://localhost/login.html') === '/');
  check('协议相对地址不外跳', nextOf('http://localhost/login.html?next=%2F%2Fevil.example%2Fx') === '/');
  check('非绝对路径不外跳', nextOf('http://localhost/login.html?next=javascript%3Aalert(1)') === '/');

  console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });