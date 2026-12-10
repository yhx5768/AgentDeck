// 终端特殊键条（Termux 风格，web/terminal.js）的回归测试。
//
// 钉住的是「按一下到底发什么字节」——这些序列错了，终端里 Esc / 方向键 /
// Ctrl+C 就是无声失败（表现是按键没反应），jsdom 不做布局，也照样能钉。
//
// 覆盖：
//   ① 触屏识别：移动 UA / iPadOS / 粗指针 + 触屏 → 显示；桌面精确指针 → 不显示；
//   ② 裸键与带 Ctrl/Alt 的方向键、Home/End、PgUp/PgDn 的 CSI 序列；
//   ③ Ctrl 字符映射（Ctrl+C = 0x03 等）；
//   ④ 粘滞修饰键作用到软键盘输入上，并在下一次输入后自动清除；
//   ⑤ 键条 DOM：16 个键、Ctrl/Alt 带 mod 标记、点一下会点亮。
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { JSDOM } = require('jsdom');

const WEB = path.resolve(__dirname, '../../web');
const src = fs.readFileSync(path.join(WEB, 'terminal.js'), 'utf8');

// 与 workspace_panel.test.js 同款：按大括号配对原样摘出顶层函数。
function grabFn(name) {
  const s = src.indexOf('function ' + name + '(');
  if (s < 0) throw new Error('找不到函数 ' + name);
  const prefix = src.slice(Math.max(0, s - 6), s) === 'async ' ? 'async ' : '';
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
    if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? src.length : end + 1;
      continue;
    }
    if (c === '{') d++;
    else if (c === '}') { d--; if (!d) return prefix + src.slice(s, i + 1); }
  }
  throw new Error(name + ' 括号不配对');
}

function grabConst(name) {
  const m = src.match(new RegExp('const ' + name + '\\s*=\\s*[^;]+;'));
  if (!m) throw new Error('找不到常量 ' + name);
  return m[0];
}

const dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>', {
  url: 'http://localhost/',
  runScripts: 'outside-only',
  pretendToBeVisual: true,
});
const win = dom.window;

const setup = `
${grabConst('TERM_KEY_SPECS')}
${grabConst('termRuntime')}
${grabFn('termHost')}
${grabFn('termTouchMode')}
${grabFn('termCtrlChar')}
${grabFn('termKeySequence')}
${grabFn('termClearMods')}
${grabFn('termSyncMods')}
${grabFn('termApplyMods')}
${grabFn('termKeyPress')}
${grabFn('termBuildKeys')}
${grabFn('termWatchViewport')}
window.__term = {
  TERM_KEY_SPECS, termRuntime, termHost, termTouchMode, termCtrlChar,
  termKeySequence, termClearMods, termSyncMods, termApplyMods,
  termKeyPress, termBuildKeys,
};
`;

win.eval(setup);
const T = win.__term;

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ✓ ' + name);
  } catch (err) {
    failed++;
    console.log('  ✗ ' + name + ' \n      ' + (err && err.message ? err.message : err));
  }
}

// ① 触屏识别
test('触屏识别：iPhone / Android / iPadOS 显示，桌面不显示', () => {
  assert.strictEqual(T.termTouchMode({
    navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)', platform: 'iPhone', maxTouchPoints: 5 },
    window: { matchMedia: () => ({ matches: true }) },
  }), true);
  assert.strictEqual(T.termTouchMode({
    navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8)', platform: 'Linux armv8l', maxTouchPoints: 5 },
    window: { matchMedia: () => ({ matches: true }) },
  }), true);
  // iPadOS 13+ 的 UA 是 MacIntel，靠多点触控认。
  assert.strictEqual(T.termTouchMode({
    navigator: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15)', platform: 'MacIntel', maxTouchPoints: 5 },
    window: { matchMedia: () => ({ matches: false }) },
  }), true);
  // 桌面（精确指针、无触屏）保持原样。
  assert.strictEqual(T.termTouchMode({
    navigator: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) Chrome/130', platform: 'MacIntel', maxTouchPoints: 0 },
    window: { matchMedia: () => ({ matches: false }) },
  }), false);
  // 触屏笔记本：细指针 + 鼠标，不弹键条。
  assert.strictEqual(T.termTouchMode({
    navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', platform: 'Win32', maxTouchPoints: 10 },
    window: { matchMedia: () => ({ matches: false }) },
  }), false);
  // 粗指针 + 触屏（平板）显示。
  assert.strictEqual(T.termTouchMode({
    navigator: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', platform: 'Linux x86_64', maxTouchPoints: 2 },
    window: { matchMedia: (q) => ({ matches: q === '(pointer: coarse)' }) },
  }), true);
});

// ② 裸键 / 修饰键的转义序列
test('特殊键发正确的转义序列（含 Ctrl/Alt 组合）', () => {
  assert.strictEqual(T.termKeySequence('Esc', {}), '\x1b');
  assert.strictEqual(T.termKeySequence('Tab', {}), '\t');
  assert.strictEqual(T.termKeySequence('Up', {}), '\x1b[A');
  assert.strictEqual(T.termKeySequence('Down', {}), '\x1b[B');
  assert.strictEqual(T.termKeySequence('Right', {}), '\x1b[C');
  assert.strictEqual(T.termKeySequence('Left', {}), '\x1b[D');
  assert.strictEqual(T.termKeySequence('Home', {}), '\x1b[H');
  assert.strictEqual(T.termKeySequence('End', {}), '\x1b[F');
  assert.strictEqual(T.termKeySequence('PgUp', {}), '\x1b[5~');
  assert.strictEqual(T.termKeySequence('PgDn', {}), '\x1b[6~');
  // Ctrl = 5，Alt = 3，Ctrl+Alt = 7（xterm 的 CSI 1;<mod>）
  assert.strictEqual(T.termKeySequence('Left', { ctrl: true }), '\x1b[1;5D');
  assert.strictEqual(T.termKeySequence('Up', { alt: true }), '\x1b[1;3A');
  assert.strictEqual(T.termKeySequence('Down', { ctrl: true, alt: true }), '\x1b[1;7B');
  assert.strictEqual(T.termKeySequence('Home', { ctrl: true }), '\x1b[1;5H');
  assert.strictEqual(T.termKeySequence('PgUp', { ctrl: true }), '\x1b[5;5~');
  // 符号键：Ctrl+/ = 0x1f，Alt+/ 前缀 ESC
  assert.strictEqual(T.termKeySequence('/', {}), '/');
  assert.strictEqual(T.termKeySequence('-', {}), '-');
  assert.strictEqual(T.termKeySequence('|', {}), '|');
  assert.strictEqual(T.termKeySequence('~', {}), '~');
  assert.strictEqual(T.termKeySequence('/', { ctrl: true }), '\x1f');
  assert.strictEqual(T.termKeySequence('/', { alt: true }), '\x1b/');
  assert.strictEqual(T.termKeySequence('x', {}), '');
});

// ③ Ctrl 字符映射
test('Ctrl 字符映射与控制码', () => {
  assert.strictEqual(T.termCtrlChar('c'), '\x03');
  assert.strictEqual(T.termCtrlChar('C'), '\x03');
  assert.strictEqual(T.termCtrlChar('a'), '\x01');
  assert.strictEqual(T.termCtrlChar('z'), '\x1a');
  assert.strictEqual(T.termCtrlChar('@'), '\x00');
  assert.strictEqual(T.termCtrlChar('['), '\x1b');
  assert.strictEqual(T.termCtrlChar('\\'), '\x1c');
  assert.strictEqual(T.termCtrlChar(']'), '\x1d');
  assert.strictEqual(T.termCtrlChar('^'), '\x1e');
  assert.strictEqual(T.termCtrlChar('_'), '\x1f');
  assert.strictEqual(T.termCtrlChar('/'), '\x1f');
  assert.strictEqual(T.termCtrlChar('1'), null);
  assert.strictEqual(T.termCtrlChar(''), null);
});

// ④ 粘滞修饰键 + 软键盘输入
test('粘滞 Ctrl/Alt 作用于下一次输入并自动清除', () => {
  const tab = {};
  assert.strictEqual(T.termApplyMods(tab, 'c'), 'c');
  tab.termMods = { ctrl: true };
  assert.strictEqual(T.termApplyMods(tab, 'c'), '\x03');
  assert.deepStrictEqual(Object.keys(tab.termMods), [], 'Ctrl 用完应清除');
  tab.termMods = { alt: true };
  assert.strictEqual(T.termApplyMods(tab, 'x'), '\x1bx');
  tab.termMods = { ctrl: true, alt: true };
  assert.strictEqual(T.termApplyMods(tab, 'c'), '\x1b\x03');
  // 粘贴 / IME 上屏的多字符不加工，但修饰键也要清掉。
  tab.termMods = { ctrl: true };
  assert.strictEqual(T.termApplyMods(tab, 'hello'), 'hello');
  assert.deepStrictEqual(Object.keys(tab.termMods), []);
});

// ⑤ 键条 DOM 与粘滞键点亮
test('键条 16 个键，Ctrl/Alt 可点亮', () => {
  const node = win.document.getElementById('host');
  const tab = { id: 't1', type: 'term', node };
  T.termBuildKeys(tab);
  const bar = node.querySelector('.term-keys');
  assert.ok(bar, '应挂上 .term-keys');
  assert.ok(node.classList.contains('has-keys'));
  const keys = [...bar.querySelectorAll('.term-key')].map((b) => b.dataset.k);
  for (const want of ['Esc', 'Tab', 'Ctrl', 'Alt', 'Left', 'Up', 'Down', 'Right', 'Home', 'End', 'PgUp', 'PgDn', '/', '-', '|', '~']) {
    assert.ok(keys.includes(want), '缺特殊键 ' + want);
  }
  assert.strictEqual(keys.length, 16);
  const ctrl = bar.querySelector('.term-key.mod[data-k="Ctrl"]');
  assert.strictEqual(ctrl.getAttribute('aria-pressed'), 'false');
  T.termKeyPress(tab, 'Ctrl');
  assert.ok(ctrl.classList.contains('on'), 'Ctrl 点亮');
  assert.strictEqual(ctrl.getAttribute('aria-pressed'), 'true');
  T.termKeyPress(tab, 'Ctrl');
  assert.ok(!ctrl.classList.contains('on'), '再点一下取消');
  // 重复 build 不叠加第二条键条。
  T.termBuildKeys(tab);
  assert.strictEqual(node.querySelectorAll('.term-keys').length, 1);
});

console.log(`\nterminal keys: ${passed} 通过 / ${failed} 失败`);
if (failed) process.exit(1);
