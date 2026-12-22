// 会话菜单「分叉会话」项的引擎可见面回归测试。
//
// 分叉由各引擎自己的官方能力提供：claude / qoder 复制 transcript 文件，
// codex 走 `codex exec fork <thread-id>`（服务端 handleCodexFork），pi 走
// Pi 的 session-format fork（handlePiFork）。opencode / mcode / dsh 没有
// 分叉面，菜单项要隐藏。这里钉住 syncMenuForEngine 的显隐契约（目标会话的
// engine 决定，而不是当前打开的会话）。
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const WEB = path.resolve(__dirname, '../../web');
const src = fs.readFileSync(path.join(WEB, 'app.js'), 'utf8');

function grabFn(name) {
  const s = src.indexOf('function ' + name + '(');
  if (s < 0) throw new Error('找不到函数 ' + name);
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
  <div id="session-menu" class="popover-menu hidden">
    <button data-action="rename">重命名</button>
    <button data-action="fork" class="hidden">分叉会话</button>
    <button data-action="archive">归档</button>
  </div>
</body></html>`;

const dom = new JSDOM(HTML, { runScripts: 'outside-only' });
const w = dom.window;
w.eval(`${grabFn('syncMenuForEngine')}\nwindow.__sync = syncMenuForEngine;`);

const forkHidden = () => w.document.querySelector('#session-menu [data-action="fork"]').classList.contains('hidden');

let failed = 0;
function check(name, cond) {
  if (cond) console.log('  ok  ' + name);
  else { failed++; console.log('  FAIL ' + name); }
}

for (const kind of ['claude', 'qoder', 'codex', 'pi']) {
  w.__sync({ engine: kind });
  check(kind + ' 显示分叉菜单', !forkHidden());
}
for (const kind of ['opencode', 'mcode', 'dsh']) {
  w.__sync({ engine: kind });
  check(kind + ' 隐藏分叉菜单', forkHidden());
}
// engine 缺省（老会话）按 claude 处理
w.__sync({});
check('engine 缺省按 claude 显示分叉菜单', !forkHidden());

console.log(`\ncodex_fork_menu: ${failed ? 'FAIL' : 'all ok'}`);
process.exit(failed ? 1 : 0);
