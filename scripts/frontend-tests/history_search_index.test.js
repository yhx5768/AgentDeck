// 主 Agent 历史全文检索（前端）回归测试。
//
// 服务端在 <data_dir>/history-index.db 维护一份 FTS5 索引，前端只负责：
//   ① 生成 /api/history-search 的查询串（角色/时间筛选只在有值时出现）；
//   ② 把搜索结果按 role / round / 时间渲染出来（snippet 是服务端转义过的
//      HTML，只含 <mark>，可直接进 innerHTML）；
//   ③ 点结果时把历史翻到该事件附近。
// 这里钉住查询串与日期边界这两个纯函数，以及「面板/高亮样式确实存在」。
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const WEB = path.resolve(__dirname, '../../web');
const src = fs.readFileSync(path.join(WEB, 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(WEB, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(WEB, 'style.css'), 'utf8');

function grabFn(name) {
  let s = src.indexOf('function ' + name + '(');
  if (s < 0) throw new Error('找不到函数 ' + name);
  if (src.slice(Math.max(0, s - 6), s) === 'async ') s -= 6;
  let params = 0, paramsEnd = -1;
  for (let i = src.indexOf('(', s); i < src.length; i++) {
    if (src[i] === '(') params++;
    else if (src[i] === ')') { params--; if (!params) { paramsEnd = i; break; } }
  }
  const b = src.indexOf('{', paramsEnd);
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

const helpers = new Function(`${grabFn('historyFormQuery')}
${grabFn('hsDateMs')}
${grabFn('fmtIndexBytes')}
return { historyFormQuery, hsDateMs, fmtIndexBytes };`)();
const { historyFormQuery, hsDateMs, fmtIndexBytes } = helpers;

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('查询串：session/q/limit 必须带，role=all 与空时间不出现', () => {
  const qs = historyFormQuery('s1', '历史 压缩', 'all', 0, 0, 20);
  const p = new URLSearchParams(qs);
  assert.strictEqual(p.get('q'), '历史 压缩');
  assert.strictEqual(p.get('session'), 's1');
  assert.strictEqual(p.get('limit'), '20');
  assert.strictEqual(p.get('role'), null);
  assert.strictEqual(p.get('since'), null);
  assert.strictEqual(p.get('until'), null);
});

test('查询串：角色与时间筛选有值时写成 unix 毫秒', () => {
  const p = new URLSearchParams(historyFormQuery('s1', 'test', 'tool', 1000, 2000, 30));
  assert.strictEqual(p.get('role'), 'tool');
  assert.strictEqual(p.get('since'), '1000');
  assert.strictEqual(p.get('until'), '2000');
});

test('日期输入按本地时区取当天起止（终点到 23:59:59.999）', () => {
  const start = hsDateMs('2026-11-25', false);
  const end = hsDateMs('2026-11-25', true);
  assert.strictEqual(start, new Date(2026, 10, 25, 0, 0, 0, 0).getTime());
  assert.strictEqual(end, new Date(2026, 10, 25, 23, 59, 59, 999).getTime());
  assert.ok(end > start);
  assert.strictEqual(hsDateMs('', false), 0);
  assert.strictEqual(hsDateMs('not-a-date', false), 0);
});

test('索引大小展示：B / KB / MB', () => {
  assert.strictEqual(fmtIndexBytes(500), '500 B');
  assert.strictEqual(fmtIndexBytes(2048), '2.0 KB');
  assert.strictEqual(fmtIndexBytes(3 * 1024 * 1024), '3.0 MB');
});

test('面板 DOM 契约：主 Agent header 按钮 + 检索弹窗 + 角色/时间筛选', () => {
  for (const id of [
    'btn-history-search', 'modal-history-search', 'hs-query', 'hs-role',
    'hs-since', 'hs-until', 'hs-search', 'hs-status', 'hs-results',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html 缺少 #${id}`);
  }
  assert.ok(/id="btn-history-search"[^>]*class="icon-btn hidden"/.test(html), '检索按钮默认隐藏');
  assert.ok(html.includes('data-close'), '弹窗要有 data-close 关闭按钮');
});

test('前端把检索结果接到 /api/history-search，并在主 Agent 会话才显示按钮', () => {
  assert.ok(src.includes('/api/history-search?'), '应调用历史检索接口');
  assert.ok(src.includes("hsBtn.classList.toggle('hidden', !visible)"),
    'syncMainAgentTabs 应按 main_agent 显隐检索按钮');
  assert.ok(src.includes('historyLoadUntil') && src.includes('/history?before='),
    '跳转结果应复用 /history 分页路径');
  // 跳转靠消息上的事件时间戳定位；addMsg 必须把 ts 记进 data-ts。
  assert.ok(/div\.dataset\.ts = String\(ms\)/.test(src), 'addMsg 应写 data-ts');
});

test('样式契约：结果区自身滚动不劫持聊天、snippet <mark> 与定位闪烁', () => {
  assert.ok(/\.hs-results\s*{[^}]*overflow-y:\s*auto/s.test(css), '.hs-results 要自己滚动');
  assert.ok(/\.hs-results\s*{[^}]*overscroll-behavior:\s*contain/s.test(css));
  assert.ok(/\.hs-snippet mark\s*{/s.test(css), '命中关键词要有 mark 高亮');
  assert.ok(/\.msg-hit-flash\s*{/s.test(css), '跳转目标要有闪烁定位样式');
});

test('内联渲染只放服务端转义的 HTML：role/时间走 escapeHtml', () => {
  const fn = grabFn('renderHistoryHits');
  assert.ok(fn.includes('h.snippet ||'), 'snippet 由服务端转义后直出');
  assert.ok(fn.includes('escapeHtml(h.role'), 'role 必须转义');
  assert.ok(fn.includes('escapeHtml(h.time'), 'time 必须转义');
  assert.ok(fn.includes('escapeHtml(h.session_name'), 'session_name 必须转义');
});

let failed = 0;
for (const t of tests) {
  try { t.fn(); console.log('ok - ' + t.name); }
  catch (e) { failed++; console.error('FAIL - ' + t.name + '\n' + (e && e.stack || e)); }
}
if (failed) process.exit(1);
console.log(`\n${tests.length} passed`);
