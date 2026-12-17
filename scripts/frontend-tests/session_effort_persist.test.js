// 会话切换 effort 保留回归测试。
//
// 2026-12-17 实测：codex 会话（gpt-6-luna / effort=xhigh）切去 opencode 会话
// （opencode-go / deepseek-v4.1-flash，variants 只有 low/high/max）再切回来，
// 生效的 effort 被显示成「默认」：
//   - openSession 先把 s.effort_override ("xhigh") 写进 #session-effort，但下拉
//     还是上一个会话的 options（没有 xhigh），浏览器把 value 清成 ""；
//   - 随后异步 refreshSessionEffort 重建 codex options，applyEffortOptions 按
//     sel.value 恢复选中值，已经被清空所以落回默认。
// 这里钉住：重建后按会话自己的 effort_override 恢复（main + sheet），且旧会话
// 晚到的异步刷新不能覆盖新会话的下拉。
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const WEB = path.resolve(__dirname, '../../web');
const src = fs.readFileSync(path.join(WEB, 'app.js'), 'utf8');

function grabFn(name) {
  const s = src.indexOf('function ' + name + '(');
  if (s < 0) throw new Error('找不到函数 ' + name);
  const isAsync = src.slice(Math.max(0, s - 6), s) === 'async ';
  const b = src.indexOf('{', s);
  let d = 0, q = null;
  for (let i = b; i < src.length; i++) {
    const c = src[i], p = src[i - 1];
    if (q) { if (c === q && p !== '\\') q = null; continue; }
    if (c === '"' || c === "'" || c === '`') { q = c; continue; }
    if (c === '{') d++;
    else if (c === '}') { d--; if (!d) return (isAsync ? 'async ' : '') + src.slice(s, i + 1); }
  }
  throw new Error(name + ' 括号不配对');
}

const seqDeclMatch = src.match(/^let sessionEffortSeq = 0;$/m);
if (!seqDeclMatch) throw new Error('找不到 sessionEffortSeq 声明');

const HTML = `<!doctype html><html><body>
  <label>主栏
    <select id="session-effort">
      <option value="">默认</option>
      <option value="low">low</option>
      <option value="medium">medium</option>
      <option value="high">high</option>
      <option value="xhigh">xhigh</option>
      <option value="max">max</option>
    </select>
  </label>
  <label>Sheet
    <select id="sheet-effort">
      <option value="">继承</option>
      <option value="low">low</option>
      <option value="medium">medium</option>
      <option value="high">high</option>
      <option value="xhigh">xhigh</option>
      <option value="max">max</option>
    </select>
  </label>
</body></html>`;

const setup = `
const $ = (sel) => document.querySelector(sel);
const state = { current: null };
const DSH_EFFORTS = ['off', 'low', 'high', 'max'];
const EFFORT_STATIC = {};
for (const id of ['session-effort', 'sheet-effort']) {
  const el = document.getElementById(id);
  if (el) EFFORT_STATIC[id] = el.innerHTML;
}
function effortStaticHTML(sel) {
  if (!EFFORT_STATIC[sel.id]) EFFORT_STATIC[sel.id] = sel.innerHTML;
  return EFFORT_STATIC[sel.id];
}
async function modelsForProvider(provider, cli) { return window.__modelsImpl(provider, cli); }
async function ocVariantsFor(cli, provider) { return window.__ocVariantsImpl(cli, provider); }
async function mcodeCatalogFor() { return null; }
function mcodeEffortsFor() { return []; }
async function qoderCatalogFor() { return null; }
function qoderEfforts() { return []; }
async function codexCatalogFor(cli, provider) { return window.__codexCatalogImpl(cli, provider); }
${grabFn('variantKeysFor')}
${grabFn('codexEffortsFor')}
${grabFn('applyEffortOptions')}
${seqDeclMatch[0]}
${grabFn('refreshSessionEffort')}
window.__state = state;
window.__x = { applyEffortOptions, refreshSessionEffort };
`;

const dom = new JSDOM(HTML, { runScripts: 'outside-only' });
const w = dom.window;
const doc = w.document;
const main = doc.getElementById('session-effort');
const sheet = doc.getElementById('sheet-effort');

const OPCODE_VARIANTS = { 'deepseek-v4.1-flash': ['low', 'high', 'max'] };
const CODEX_CATALOG = {
  models: [{ id: 'gpt-6-luna', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }],
};
let ocDeferred = null;

w.__modelsImpl = async (provider) => provider === 'codex'
  ? [{ name: 'gpt-6-luna' }]
  : [{ name: 'deepseek-v4.1-flash' }];
w.__ocVariantsImpl = async () => {
  if (ocDeferred) return new Promise((resolve) => { ocDeferred.resolve = resolve; });
  return OPCODE_VARIANTS;
};
w.__codexCatalogImpl = async () => CODEX_CATALOG;

w.eval(setup);
const state = w.__state;
const X = w.__x;
const optionsOf = (sel) => [...sel.options].map((o) => o.value);

let failed = 0;
function check(name, cond, extra) {
  if (cond) console.log('  ok  ' + name);
  else { failed++; console.log('  FAIL ' + name + (extra ? '  → ' + extra : '')); }
}

(async () => {
  console.log('会话切换 effort 保留（main + sheet）');

  // ① 先打开 opencode 会话：dropdown 被重建为 ['', low, high, max]（没有 xhigh）
  state.current = {
    id: 'sess-oc', engine: 'opencode', cli: 'opencode', provider: 'opencode-go',
    model_override: 'deepseek-v4.1-flash', effort_override: 'max',
  };
  await X.refreshSessionEffort();
  check('opencode 下拉只有 low/high/max',
    JSON.stringify(optionsOf(main)) === JSON.stringify(['', 'low', 'high', 'max']),
    JSON.stringify(optionsOf(main)));
  check('opencode 选中 max', main.value === 'max', main.value);
  check('sheet 同步 opencode 选项与值', sheet.value === 'max' && !sheet.classList.contains('hidden'));

  // ② 切回 codex（effort=xhigh）：模拟 openSession 先写 value（旧 options 缺 xhigh → 被清空）
  state.current = {
    id: 'sess-cx', engine: 'codex', cli: 'codex', provider: 'codex',
    model_override: 'gpt-6-luna', effort_override: 'xhigh',
  };
  main.value = state.current.effort_override || '';
  sheet.value = state.current.effort_override || '';
  check('旧 options 下先写 xhigh 会被清空（复现前提）', main.value === '', main.value);

  // ③ 异步刷新重建 codex options 后，应恢复会话存的 xhigh
  await X.refreshSessionEffort();
  check('codex 主下拉包含 xhigh', optionsOf(main).includes('xhigh'), JSON.stringify(optionsOf(main)));
  check('codex 主下拉保留 xhigh', main.value === 'xhigh', main.value);
  check('codex sheet 下拉保留 xhigh', sheet.value === 'xhigh' && optionsOf(sheet).includes('xhigh'), sheet.value);
  check('两个下拉都可见', !main.classList.contains('hidden') && !sheet.classList.contains('hidden'));

  // ④ effort 为空 → 回落到默认项（不残留上一个会话的选中值）
  state.current = {
    id: 'sess-cx2', engine: 'codex', cli: 'codex', provider: 'codex',
    model_override: 'gpt-6-luna', effort_override: '',
  };
  await X.refreshSessionEffort();
  check('空 effort 回到默认', main.value === '' && sheet.value === '',
    `main=${JSON.stringify(main.value)} sheet=${JSON.stringify(sheet.value)}`);

  // ⑤ 竞态：旧会话的异步元数据晚回来，不能覆盖当前会话的下拉
  ocDeferred = {};
  state.current = {
    id: 'sess-old', engine: 'opencode', cli: 'opencode', provider: 'opencode-go',
    model_override: 'deepseek-v4.1-flash', effort_override: 'max',
  };
  const oldReq = X.refreshSessionEffort();
  // 立即切到新 codex 会话并发起刷新
  state.current = {
    id: 'sess-new', engine: 'codex', cli: 'codex', provider: 'codex',
    model_override: 'gpt-6-luna', effort_override: 'xhigh',
  };
  await X.refreshSessionEffort();
  // 旧会话的 ocVariantsFor 这时才返回
  ocDeferred.resolve(OPCODE_VARIANTS);
  await oldReq;
  ocDeferred = null;
  check('迟到的旧会话刷新不覆盖新会话选项',
    optionsOf(main).includes('xhigh') && optionsOf(main).includes('medium'),
    JSON.stringify(optionsOf(main)));
  check('迟到的旧会话刷新不覆盖新会话选中值', main.value === 'xhigh' && sheet.value === 'xhigh',
    `main=${main.value} sheet=${sheet.value}`);

  console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
  process.exit(failed ? 1 : 0);
})();
