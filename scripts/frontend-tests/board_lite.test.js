// 看板轻量快照（?lite=1）+ 按需详情回归：卡片列表不带时间线，选中卡再取
// GET /api/agent-board/tasks/{id} 合并；全量刷新不把已加载的时间线打回空。
const fs = require('fs');
const path = require('path');

const WEB = path.resolve(__dirname, '../../web');
const src = fs.readFileSync(path.join(WEB, 'app.js'), 'utf8');

function grabFn(name) {
  const s = src.indexOf('function ' + name + '(');
  if (s < 0) throw new Error('找不到函数 ' + name);
  const start = src.slice(Math.max(0, s - 6), s) === 'async ' ? s - 6 : s;
  const b = src.indexOf('{', s);
  let d = 0, q = null;
  for (let i = b; i < src.length; i++) {
    const c = src[i];
    if (q) {
      if (c === '\\') { i++; continue; }
      if (c === q) q = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { q = c; continue; }
    if (c === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (c === '/' && src[i + 1] === '*') { const e = src.indexOf('*/', i + 2); i = e < 0 ? src.length : e + 1; continue; }
    if (c === '{') d++;
    else if (c === '}') { d--; if (!d) return src.slice(start, i + 1); }
  }
  throw new Error(name + ' 括号不配对');
}

let failed = 0;
function check(name, cond, extra) {
  if (cond) console.log('  ok  ' + name);
  else { failed++; console.log('  FAIL  ' + name + (extra ? '  →  ' + extra : '')); }
}

const calls = [];
let boardResponse = null;
const pendingResolvers = [];
const state = { agentBoard: null, mainAgentBoardAt: 0, boardLastFullAt: 0 };
function api(url) {
  calls.push(url);
  if (url.startsWith('/api/agent-board/tasks/')) {
    return new Promise((resolve) => {
      pendingResolvers.push(() => resolve(boardResponse));
    });
  }
  return Promise.resolve(boardResponse);
}

const ctx = {
  state,
  api,
  console,
  Promise,
  Object,
  Array,
  Map,
  Date,
  String,
  Number,
  Math,
  encodeURIComponent,
  window: {},
};
const names = [
  'boardTaskNeedsDetail', 'boardMergeTaskDetail', 'boardFetchTaskDetail',
  'boardApplySnapshotData', 'boardTaskEvents',
];

function load() {
  const body = fs.readFileSync(path.join(WEB, 'card-panel.js'), 'utf8')
    + '\nconst CardPanel = window.CardPanel;\n'
    + 'const boardTaskDetailInflight = new Map();\n'
    + names.map(grabFn).join('\n') + '\nreturn { ' + names.join(', ') + ' };';
  const fn = new Function(...Object.keys(ctx), body);
  return fn(...Object.values(ctx));
}

async function main() {
  const f = load();
  console.log('看板轻量快照与按需时间线');

  // 1) lite 卡没有 timeline 时不能拿 progress 伪造「最近进度」
  const liteTask = { id: 'T-1', title: 'x', progress: '80%', timeline_omitted: true };
  check('lite 卡 boardTaskEvents 返回空数组', f.boardTaskEvents(liteTask).length === 0);
  check('已加载 timeline 的卡返回真实事件',
    f.boardTaskEvents({ id: 'T-1', timeline: [{ kind: '评论', text: 'hi' }] }).length === 1);
  check('普通空 timeline 仍回退 progress',
    f.boardTaskEvents({ id: 'T-1', progress: '80%', timeline: [] }).length === 1);
  check('产物未加载（artifacts:[] + 标记）也需要按需详情',
    f.boardTaskNeedsDetail({ id: 'T-1', timeline: [], artifacts: [], artifacts_omitted: true }) === true);
  check('完整任务不需要详情',
    f.boardTaskNeedsDetail({ id: 'T-1', timeline: [], artifacts: [] }) === false);

  // 2) boardApplySnapshotData 保留已加载详情，不把时间线打回空
  state.agentBoard = {
    tasks: [
      { id: 'T-1', title: 'old', timeline: [{ kind: '评论', text: 'loaded' }], artifacts: [{ id: 'A-1' }] },
      { id: 'T-2', title: 'old2', timeline: [{ kind: '评论', text: 'loaded2' }] },
    ],
  };
  const snap = {
    tasks: [
      { id: 'T-1', title: 'new', timeline_omitted: true, artifacts: [], artifacts_omitted: true },
      { id: 'T-2', title: 'new2', timeline_omitted: true, artifacts: [], artifacts_omitted: true },
      { id: 'T-3', title: 'new3', timeline_omitted: true, artifacts: [], artifacts_omitted: true },
    ],
  };
  f.boardApplySnapshotData(snap);
  const t1 = state.agentBoard.tasks.find((t) => t.id === 'T-1');
  check('已加载过的卡保留 timeline 并清掉 timeline_omitted',
    t1.title === 'new' && Array.isArray(t1.timeline) && t1.timeline.length === 1 && !t1.timeline_omitted);
  check('已加载过的产物保留并清掉 artifacts_omitted',
    t1.artifacts.length === 1 && !t1.artifacts_omitted);
  const t2 = state.agentBoard.tasks.find((t) => t.id === 'T-2');
  check('没加载过产物的卡仍标记 artifacts_omitted', t2.artifacts_omitted === true);
  const t3 = state.agentBoard.tasks.find((t) => t.id === 'T-3');
  check('没加载过的卡仍标记 timeline_omitted', t3.timeline_omitted === true && t3.timeline === undefined);
  check('快照时间戳更新', state.mainAgentBoardAt > 0 && state.boardLastFullAt > 0);

  // 3) boardFetchTaskDetail 单卡拉完整详情并合并（并发只发一次）
  state.agentBoard = { tasks: [{ id: 'T-3', title: 'new3', timeline_omitted: true }] };
  boardResponse = { ok: true, task: { id: 'T-3', title: 'new3', timeline: [{ kind: '回报', text: '完整' }] } };
  calls.length = 0;
  const p1 = f.boardFetchTaskDetail('T-3');
  const p2 = f.boardFetchTaskDetail('T-3');
  check('并发取同一张卡只发一次请求', calls.length === 1 && calls[0] === '/api/agent-board/tasks/T-3', JSON.stringify(calls));
  pendingResolvers.shift()();
  const got = await p1;
  await p2;
  const merged = state.agentBoard.tasks[0];
  check('返回完整任务', got && got.id === 'T-3');
  check('合并后 timeline 就位、timeline_omitted 清除',
    merged.timeline.length === 1 && merged.timeline_omitted === undefined);
  calls.length = 0;
  await f.boardFetchTaskDetail('T-3');
  check('已加载的卡不再重拉', calls.length === 0);

  // 4) loadSessions 走 lite 端点；5s 轮询不再夹带 refreshProfiles
  check('loadSessions 列表请求带 lite=1',
    src.includes("api('/api/sessions?lite=1')") && src.includes("api('/api/sessions?archived=true&lite=1')"));
  check('ensureMainAgentBoard 走 lite 快照', src.includes("api('/api/agent-board?lite=1')"));

  console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
