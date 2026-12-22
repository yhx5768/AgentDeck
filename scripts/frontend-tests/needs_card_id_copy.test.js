// Personal Agent 右栏卡片详情头部「卡号 + 复制按钮」回归。
//
// 用户看的是右栏（不是看板抽屉）：顶部「状态 + 卡号」，卡号右侧要有复制按钮，
// 复制的是完整 task.id（卡号展示可以省略）。成功/失败就地反馈并 1.2s 复位；
// 无 id 时按钮隐藏；长卡号收缩、按钮不被挤、窄屏不横向溢出。
//
// jsdom 不做布局：省略号的实际裁剪与窄屏观感验不了；这里钉 DOM 契约、
// 复制参数、反馈状态、事件不冒泡与 CSS 契约，布局用 8322 真机截图验证。
const fs = require('fs');
const path = require('path');
const { makeEnv, sampleSessions } = require('./pa_harness');

const WEB = path.resolve(__dirname, '../../web');
const cssSrc = ['style.css', 'card-panel.css'].map((f) => fs.readFileSync(path.join(WEB, f), 'utf8')).join('\n');

const J = (x) => JSON.stringify(x);
let failed = 0;
function check(name, cond, extra) {
  if (cond) console.log('  ok  ' + name);
  else { failed++; console.log('  FAIL ' + name + (extra ? '  →  ' + extra : '')); }
}

const LONG_ID = '20261123-m145-experiment-group-metrics-dashboard-with-a-very-long-name';
const now = Date.now();
const board = {
  tasks: [{
    id: LONG_ID, title: '长卡号任务', full_title: '长卡号任务', status: '待人工',
    session: 's-pay', worker: 's-pay', project: 'P', updated_at: '2026-11-13 10:00:00',
    timeline: [], artifacts: [],
  }],
};

async function main() {
  console.log('右栏卡片头卡号复制');

  // ---- 默认焦点是唯一一张「待人工」卡 → 右栏头部渲染卡号 + 复制按钮 ----
  const env = makeEnv({});
  const { w, doc, ev } = env;
  ev(`pa.mode = 'agent'; document.body.classList.add('pa-on')`);
  ev(`state.sessions = ${J(sampleSessions())}; state.agentBoard = ${J(board)};
      pa.needs.items = []; pa.needs.counts = { all: 0, perm: 0, ask: 0, blocked: 0, review: 0 }; pa.needs.loaded = true;
      pa.ui.sel = ''; pa.ui.card = ''; pa.ui.explicit = false;
      document.querySelector('#agent-aside').classList.remove('hidden'); pa.asideOpen = true;
      agentRenderAside(true)`);

  const ah = doc.querySelector('#agent-aside .pa-ah');
  const wrap = ah && ah.querySelector('.pa-id-wrap');
  const idEl = wrap && wrap.querySelector('.pa-id');
  const btn = wrap && wrap.querySelector('.pa-id-copy');
  check('右栏头部渲染出卡号容器', !!wrap);
  check('卡号展示完整 task.id', !!idEl && idEl.textContent === LONG_ID, idEl && idEl.textContent);
  check('卡号处于省略号样式（pa-ell）', !!idEl && idEl.classList.contains('pa-ell'));
  check('复制按钮紧挨卡号', !!btn && btn.previousElementSibling === idEl);
  check('状态 chip 在卡号容器前，spacer 在其后',
    !!wrap && wrap.previousElementSibling.classList.contains('pa-pill') &&
    wrap.nextElementSibling.classList.contains('pa-sp'));
  check('复制按钮可见且文案是「复制」', !!btn && btn.textContent === '复制' && !btn.classList.contains('hidden'));
  check('按钮 tooltip / aria 带完整卡号',
    !!btn && btn.title.includes(LONG_ID) && btn.getAttribute('aria-label').includes(LONG_ID));
  check('走全局 copyText 语义（按钮无内联 handler 泄漏）', !!btn && btn.tagName === 'BUTTON');

  // ---- 点击复制：完整卡号、不冒泡、成功反馈、1.2s 复位 ----
  let bubbled = 0;
  ah.addEventListener('click', () => { bubbled++; });
  w.__copied = [];
  w.__copyFail = false;
  btn.click();
  await new Promise((r) => setTimeout(r, 20));
  check('点击复制一次', w.__copied.length === 1 && w.__copied[0] === LONG_ID, JSON.stringify(w.__copied));
  check('点击不冒泡到右栏头部', bubbled === 0);
  check('成功后显示「已复制」', btn.textContent === '已复制', btn.textContent);
  check('成功反馈带 copied 配色 class', btn.classList.contains('copied'));
  await new Promise((r) => setTimeout(r, 1250));
  check('1.2s 后文案复位为「复制」', btn.textContent === '复制', btn.textContent);
  check('1.2s 后 copied class 清掉', !btn.classList.contains('copied'));

  // ---- 失败反馈：复制失败 + 红色 class，同样复位 ----
  w.__copyFail = true;
  w.__copied = [];
  btn.click();
  await new Promise((r) => setTimeout(r, 20));
  check('失败仍尝试复制完整卡号', w.__copied.length === 1 && w.__copied[0] === LONG_ID);
  check('失败显示「复制失败」', btn.textContent === '复制失败', btn.textContent);
  check('失败反馈带 copy-failed 配色 class', btn.classList.contains('copy-failed'));
  await new Promise((r) => setTimeout(r, 1250));
  check('失败反馈也会复位', btn.textContent === '复制' && !btn.classList.contains('copy-failed'));
  w.__copyFail = false;

  // ---- 无 id：不渲染复制按钮，直接调用也不复制 ----
  const noId = ev("paTaskIdChip({ id: '' })");
  check('无 id 时容器里没有复制按钮', !noId.querySelector('.pa-id-copy'));
  check('无 id 时卡号为空（不编造「本地任务」以外的内容）', noId.querySelector('.pa-id').textContent === '');
  w.__copied = [];
  ev("window.__fakeBtn = document.createElement('button'); paCopyTaskId(window.__fakeBtn, '')");
  await new Promise((r) => setTimeout(r, 10));
  check('空 id 不发起复制', w.__copied.length === 0);

  // ---- 重渲染后按钮回到初始态（不残留「已复制」） ----
  btn.textContent = '已复制';
  btn.classList.add('copied');
  ev('agentRenderAside(true)');
  const btn2 = doc.querySelector('#agent-aside .pa-id-copy');
  check('重渲染后按钮文案复位', !!btn2 && btn2.textContent === '复制');
  check('重渲染后不残留反馈 class', !!btn2 && !btn2.classList.contains('copied'));

  // ---- CSS 契约：卡号可收缩、按钮不缩、成功/失败配色 ----
  check('卡号容器可收缩（inline-flex + min-width:0）',
    /\.pa-id-wrap\s*\{[^}]*display:\s*inline-flex[^}]*min-width:\s*0[^}]*\}/.test(cssSrc));
  check('复制按钮不被挤（flex:none）',
    /\.pa-id-copy\s*\{[^}]*flex:\s*none[^}]*\}/.test(cssSrc));
  check('长卡号省略号（pa-ell）', /\.pa-ell\s*\{[^}]*text-overflow:\s*ellipsis[^}]*white-space:\s*nowrap[^}]*\}/.test(cssSrc));
  check('成功/失败反馈配色', /\.board-copy-btn\.copied\s*\{[^}]*var\(--green\)/.test(cssSrc) &&
    /\.board-copy-btn\.copy-failed\s*\{[^}]*var\(--red\)/.test(cssSrc));

  console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
