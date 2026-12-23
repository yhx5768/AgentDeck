// 设置 → 字体大小（只缩放文字、不缩放布局；存 localStorage，本机生效）的回归测试。
//
// 用户场景：8 寸 720p 小机器上默认 13/14px 字太小，浏览器缩放会把上下工具条
// 一起放大、中间聊天区只剩一点。所以字体设置只改 html 上的 --fs-scale：
//   - style.css / card-panel.css 里所有字号（含原来写死的 px 字号）都乘它；
//   - 间距 / 按钮高度不乘它；
//   - 100–160%，步进 5，默认 100；存 localStorage；首屏内联脚本先应用避免闪烁；
//   - 工作区终端（xterm，字号是具体像素）也跟着同步。
//
// jsdom 不做布局，这里钉的是 CSS 契约、DOM 契约、localStorage 读写和事件接线。
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { JSDOM } = require('jsdom');

const WEB = path.resolve(__dirname, '../../web');
const appSrc = fs.readFileSync(path.join(WEB, 'app.js'), 'utf8');
const termSrc = fs.readFileSync(path.join(WEB, 'terminal.js'), 'utf8');
const htmlSrc = fs.readFileSync(path.join(WEB, 'index.html'), 'utf8');
const styleCss = fs.readFileSync(path.join(WEB, 'style.css'), 'utf8');
const cardCss = fs.readFileSync(path.join(WEB, 'card-panel.css'), 'utf8');

function grabFn(src, name) {
  const s = src.indexOf('function ' + name + '(');
  if (s < 0) throw new Error('找不到函数 ' + name);
  const start = src.slice(Math.max(0, s - 6), s) === 'async ' ? s - 6 : s;
  let i = src.indexOf('(', s), pd = 0;
  for (; i < src.length; i++) {
    if (src[i] === '(') pd++;
    else if (src[i] === ')') { pd--; if (!pd) { i++; break; } }
  }
  const b = src.indexOf('{', i);
  let d = 0, q = null;
  for (let j = b; j < src.length; j++) {
    const c = src[j], p = src[j - 1];
    if (q) { if (c === q && p !== '\\') q = null; continue; }
    if (c === '"' || c === "'" || c === '`') { q = c; continue; }
    if (c === '{') d++;
    else if (c === '}') { d--; if (!d) return src.slice(start, j + 1); }
  }
  throw new Error(name + ' 括号不配对');
}

function grabConst(src, name) {
  const m = src.match(new RegExp('const ' + name + '\\s*=\\s*[^;]+;'));
  if (!m) throw new Error('找不到常量 ' + name);
  return m[0];
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('CSS：--fs-scale 是唯一放大入口，--fs-* 与写死的 px 字号都乘它', () => {
  assert.ok(/--fs-scale:\s*1;/.test(styleCss), 'style.css :root 应定义 --fs-scale: 1 作为默认值');
  for (const name of ['xs', 'sm', 'base', 'md', 'lg', 'xl', '2xl', '3xl']) {
    const re = new RegExp('--fs-' + name + ':\\s*calc\\(\\d+(?:\\.\\d+)?px \\* var\\(--fs-scale,\\s*1\\)\\)');
    assert.ok(re.test(styleCss), '--fs-' + name + ' 应乘 var(--fs-scale, 1)');
  }
  // 任何漏改的写死 px 字号都会在小机器上保持原大小，等于设置没生效。
  for (const [file, css] of [['style.css', styleCss], ['card-panel.css', cardCss]]) {
    const raw = css.match(/font-size:\s*[0-9.]+px/g);
    assert.ok(!raw, file + ' 里还有没走 --fs-scale 的写死字号：' + (raw || []).join(', '));
    const shorthand = css.match(/font:[^;]*\d+(?:\.\d+)?px/g);
    assert.ok(!shorthand, file + ' 里 font 简写含写死 px 字号：' + (shorthand || []).join(', '));
  }
  // card-panel.css 也被产物查看壳加载（那里没有 --fs-scale），必须带兜底 1。
  assert.ok(/\.pa-dt\s*\{[^}]*font-size:\s*calc\(17px \* var\(--fs-scale,\s*1\)\)/.test(cardCss),
    'card-panel.css 的写死字号要带 --fs-scale 兜底值 1');
  // 设置行控件本身也走 token，别让设置页自己的字不跟着变。
  assert.ok(/\.font-size-ctl\s*\{/.test(styleCss), '应有 .font-size-ctl 布局规则');
  assert.ok(/\.font-size-val\s*\{[^}]*var\(--fs-sm\)/.test(styleCss), '百分比读数走字号 token');
});

test('index.html：首屏内联脚本先应用字体大小（避免刷新闪烁）', () => {
  const head = htmlSrc.slice(0, htmlSrc.indexOf('</head>'));
  const m = head.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(m, 'head 里应有内联脚本');
  const code = m[1];
  const run = (stored) => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>',
      { runScripts: 'outside-only', url: 'http://localhost/' });
    if (stored !== undefined) dom.window.localStorage.setItem('cc-webui-font-size', stored);
    dom.window.eval(code);
    return dom.window.document.documentElement.style.getPropertyValue('--fs-scale');
  };
  assert.strictEqual(run(), '1', '未设置时默认 100%');
  assert.strictEqual(run('test'), '1', '非法值回落 100%');
  assert.strictEqual(run('125'), '1.25', '存 125 应在首屏前写入 --fs-scale: 1.25');
  assert.strictEqual(run('999'), '1.6', '超上限夹到 160%');
  assert.strictEqual(run('50'), '1', '低于下限夹到 100%');
});

test('设置弹窗：有字体大小滑块 / 百分比读数 / 重置按钮', () => {
  const modalStart = htmlSrc.indexOf('id="modal-settings"');
  assert.ok(modalStart >= 0, '缺少设置弹窗');
  const modal = htmlSrc.slice(modalStart, htmlSrc.indexOf('</div>\n\n<!-- 待办备忘', modalStart));
  assert.ok(/<div class="settings-label">字体大小<\/div>/.test(modal), '设置里应有「字体大小」行');
  assert.ok(/<input id="pref-font-size" type="range" min="100" max="160" step="5" value="100"/.test(modal),
    '滑块范围 100–160 步进 5，默认 100');
  assert.ok(/id="font-size-val"[^>]*>100%</.test(modal), '初始读数 100%');
  assert.ok(/id="btn-font-size-reset"/.test(modal), '应有重置按钮');
  assert.ok(/字体大小仅保存在当前浏览器|字体大小.*仅保存在当前浏览器/.test(modal),
    '说明文案要写清只存在当前浏览器');
});

test('app.js：100–160 夹取 / 步进取整 / localStorage 读写 / 应用 --fs-scale', () => {
  const dom = new JSDOM(`<!doctype html><html><body>
    <input id="pref-font-size" type="range" min="100" max="160" step="5" value="100">
    <span id="font-size-val">100%</span>
    <button id="btn-font-size-reset"></button>
  </body></html>`, { runScripts: 'outside-only', url: 'http://localhost/' });
  const w = dom.window;
  const setup = `
    const $ = (sel) => document.querySelector(sel);
    let termSyncCalls = 0;
    function termSyncFontSize() { termSyncCalls++; }
    ${grabConst(appSrc, 'FONT_SIZE_KEY')}
    ${grabConst(appSrc, 'FONT_SIZE_MIN')}
    ${grabConst(appSrc, 'FONT_SIZE_MAX')}
    ${grabConst(appSrc, 'FONT_SIZE_DEFAULT')}
    ${grabConst(appSrc, 'FONT_SIZE_STEP')}
    ${grabFn(appSrc, 'normalizeFontSize')}
    ${grabFn(appSrc, 'fontSizePref')}
    ${grabFn(appSrc, 'applyFontSize')}
    window.__x = {
      normalizeFontSize, fontSizePref, applyFontSize,
      getTermSyncCalls: () => termSyncCalls,
    };
  `;
  w.eval(setup);
  const X = w.__x;
  const html = w.document.documentElement;
  const slider = w.document.querySelector('#pref-font-size');
  const val = w.document.querySelector('#font-size-val');

  assert.strictEqual(X.normalizeFontSize(100), 100);
  assert.strictEqual(X.normalizeFontSize('125'), 125);
  assert.strictEqual(X.normalizeFontSize(137), 135, '非 5 倍数取整到最近档');
  assert.strictEqual(X.normalizeFontSize(999), 160, '超上限夹到 160');
  assert.strictEqual(X.normalizeFontSize(50), 100, '低于 100 夹到 100');
  assert.strictEqual(X.normalizeFontSize(''), 100);
  assert.strictEqual(X.normalizeFontSize('abc'), 100);

  assert.strictEqual(X.fontSizePref(), 100, '未设置默认 100');
  w.localStorage.setItem('cc-webui-font-size', '130');
  assert.strictEqual(X.fontSizePref(), 130);
  w.localStorage.setItem('cc-webui-font-size', 'oops');
  assert.strictEqual(X.fontSizePref(), 100, '脏数据回落默认');

  // 只应用不持久化：不写 localStorage
  w.localStorage.removeItem('cc-webui-font-size');
  X.applyFontSize(120, false);
  assert.strictEqual(html.style.getPropertyValue('--fs-scale'), '1.2');
  assert.strictEqual(slider.value, '120');
  assert.strictEqual(val.textContent, '120%');
  assert.strictEqual(w.localStorage.getItem('cc-webui-font-size'), null, 'persist=false 不写盘');

  // 持久化
  X.applyFontSize(145, true);
  assert.strictEqual(html.style.getPropertyValue('--fs-scale'), '1.45');
  assert.strictEqual(slider.value, '145');
  assert.strictEqual(val.textContent, '145%');
  assert.strictEqual(w.localStorage.getItem('cc-webui-font-size'), '145');
  assert.ok(X.getTermSyncCalls() >= 2, '改字体大小时应通知终端同步字号');
});

test('app.js：滑块 input 写盘、重置回 100、设置弹窗打开时同步当前值', () => {
  const dom = new JSDOM(`<!doctype html><html><body>
    <input id="pref-font-size" type="range" min="100" max="160" step="5" value="100">
    <span id="font-size-val">100%</span>
    <button id="btn-font-size-reset"></button>
  </body></html>`, { runScripts: 'outside-only', url: 'http://localhost/' });
  const w = dom.window;
  const bindMatch = appSrc.match(/\$\('#pref-font-size'\)\.addEventListener[\s\S]*?\n\}\);\n\$\('#btn-font-size-reset'\)\.onclick = [^\n]+/);
  assert.ok(bindMatch, '找不到字体大小滑块的输入/重置接线');
  w.eval(`
    const $ = (sel) => document.querySelector(sel);
    function termSyncFontSize() {}
    ${grabConst(appSrc, 'FONT_SIZE_KEY')}
    ${grabConst(appSrc, 'FONT_SIZE_MIN')}
    ${grabConst(appSrc, 'FONT_SIZE_MAX')}
    ${grabConst(appSrc, 'FONT_SIZE_DEFAULT')}
    ${grabConst(appSrc, 'FONT_SIZE_STEP')}
    ${grabFn(appSrc, 'normalizeFontSize')}
    ${grabFn(appSrc, 'fontSizePref')}
    ${grabFn(appSrc, 'applyFontSize')}
    ${bindMatch[0]}
  `);
  const slider = w.document.querySelector('#pref-font-size');
  const html = w.document.documentElement;
  const val = w.document.querySelector('#font-size-val');

  slider.value = '135';
  slider.dispatchEvent(new w.Event('input', { bubbles: true }));
  assert.strictEqual(html.style.getPropertyValue('--fs-scale'), '1.35');
  assert.strictEqual(val.textContent, '135%');
  assert.strictEqual(w.localStorage.getItem('cc-webui-font-size'), '135');

  w.document.querySelector('#btn-font-size-reset').click();
  assert.strictEqual(html.style.getPropertyValue('--fs-scale'), '1');
  assert.strictEqual(slider.value, '100');
  assert.strictEqual(val.textContent, '100%');
  assert.strictEqual(w.localStorage.getItem('cc-webui-font-size'), '100');

  // 打开设置弹窗前会按 localStorage 回填
  const openStart = appSrc.indexOf("$('#btn-settings').onclick");
  assert.ok(openStart >= 0, '找不到设置按钮接线');
  const openBody = appSrc.slice(openStart, appSrc.indexOf('openModal', openStart));
  assert.ok(/applyFontSize\(fontSizePref\(\), false\)/.test(openBody),
    '打开设置弹窗时应按本地保存值回填滑块');
  const bootStart = appSrc.indexOf('async function boot()');
  const bootBody = appSrc.slice(bootStart, bootStart + 400);
  assert.ok(/applyFontSize\(fontSizePref\(\), false\)/.test(bootBody),
    '启动时也应同步一次（首屏脚本之外的兜底）');
});

test('terminal.js：xterm 字号跟随设置同步', () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>',
    { runScripts: 'outside-only', url: 'http://localhost/' });
  const w = dom.window;
  w.eval(`
    let pct = 100;
    function fontSizePref() { return pct; }
    window.Terminal = function () {};
    window.__setPct = (v) => { pct = v; };
    let fitCalls = [];
    function termScheduleFit(tab) { fitCalls.push(tab); }
    const termRuntime = { tabs: new Map() };
    window.__termRuntime = termRuntime;
    window.__fitCalls = fitCalls;
    ${grabConst(termSrc, 'TERM_FONT_BASE')}
    ${grabFn(termSrc, 'termFontSize')}
    ${grabFn(termSrc, 'termSyncFontSize')}
    window.__term = { termFontSize, termSyncFontSize };
  `);
  const T = w.__term;
  assert.strictEqual(T.termFontSize(), 12.5, '默认 100% 时终端字号 12.5px');
  w.__setPct(140);
  assert.strictEqual(T.termFontSize(), 17.5, '140% 时终端字号同步放大');

  const fakeTab = { id: 't1' };
  const rt = { term: { options: { fontSize: 12.5 } }, tab: fakeTab };
  w.__termRuntime.tabs.set('t1', rt);
  T.termSyncFontSize();
  assert.strictEqual(rt.term.options.fontSize, 17.5, '已打开的终端要更新 options.fontSize');
  assert.strictEqual(w.__fitCalls.length, 1, '更新字号后重新 fit 一次');
  assert.strictEqual(w.__fitCalls[0], fakeTab);
  // 新建终端用同一个 termFontSize()
  assert.ok(/fontSize:\s*termFontSize\(\)/.test(termSrc), 'new Terminal 应使用 termFontSize()');
});

let failed = 0;
for (const t of tests) {
  try {
    t.fn();
    console.log('  ok  ' + t.name);
  } catch (e) {
    failed++;
    console.error('  FAIL ' + t.name);
    console.error('       ' + (e && e.message ? e.message : e));
  }
}
console.log(`\nfont_size_setting: ${tests.length - failed}/${tests.length} 通过`);
if (failed) process.exit(1);
