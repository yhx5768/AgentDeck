// 模型组合菜单动效回归：开/关、钻入/返回、原地值更新不打断回退动画。
// 2026-12-17 用户反馈「这里点来点去的，没有动画吗？」。CSS 关键帧 + 菜单状态
// 机都在这里钉住；真实手感仍靠浏览器过一眼。
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const WEB = path.resolve(__dirname, '../../web');
const src = fs.readFileSync(path.join(WEB, 'app.js'), 'utf8');
const css = fs.readFileSync(path.join(WEB, 'style.css'), 'utf8');

let passed = 0, failed = 0;
function ok(name, cond) {
  if (cond) { passed++; console.log('  ok  ' + name); }
  else { failed++; console.log('  FAIL ' + name); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const start = src.indexOf("const mcState = { pane: 'root'");
const endMark = 'initModelCombo();';
const end = src.indexOf(endMark, start);
if (start < 0 || end < 0) throw new Error('找不到模型组合菜单代码段');
const code = src.slice(start, end) + '\nreturn { mcState, openModelMenu, closeModelMenu, renderModelMenu, syncModelCombo, initModelCombo, mcMenuOpen };';

const HTML = `<!doctype html><html><body>
  <select id="session-cli"><option>codex</option></select>
  <select id="session-provider">
    <option value="p1">codex</option>
    <option value="p2">codex 2</option>
  </select>
  <select id="session-model">
    <option value="m1">gpt-6-luna</option>
    <option value="m2">gpt-5.6-luna</option>
  </select>
  <select id="session-effort">
    <option value="">默认</option>
    <option value="high">high</option>
  </select>
  <div id="session-model-combo" class="model-combo">
    <button id="session-model-trigger" class="model-combo-trigger" type="button" aria-haspopup="menu" aria-expanded="false">
      <span class="mc-prov"></span><span class="mc-sep">·</span><span class="mc-name"></span><span class="mc-eff"></span><svg class="mc-chev"></svg>
    </button>
    <div id="session-model-menu" class="model-combo-menu hidden" role="menu"></div>
  </div>
</body></html>`;

const dom = new JSDOM(HTML, { runScripts: 'outside-only', pretendToBeVisual: true });
const { window } = dom;
window.matchMedia = () => ({ matches: false });
window.HTMLCanvasElement.prototype.getContext = () => ({ measureText: () => ({ width: 40 }) });
global.window = window;
global.document = window.document;
global.HTMLElement = window.HTMLElement;
global.MutationObserver = window.MutationObserver;
global.getComputedStyle = window.getComputedStyle;
global.$ = (sel) => window.document.querySelector(sel);
global.Event = window.Event;

const api = new Function(code)();
api.initModelCombo();

const menu = window.document.getElementById('session-model-menu');
const trigger = window.document.getElementById('session-model-trigger');
const rows = () => [...menu.querySelectorAll(':scope > .mc-row')];

(async () => {
  console.log('模型组合菜单动效');
  ok('初始隐藏', menu.classList.contains('hidden'));
  ok('CSS：有开/关与方向滑入关键帧',
    /@keyframes mc-menu-in/.test(css) && /@keyframes mc-menu-out/.test(css) &&
    /@keyframes mc-row-fwd/.test(css) && /@keyframes mc-row-back/.test(css) &&
    /\.model-combo-menu\.closing/.test(css) &&
    /\.model-combo-trigger\[aria-expanded="true"\] \.mc-chev/.test(css) &&
    /\.mc-row:active/.test(css));

  trigger.click();
  ok('点触发器打开菜单', !menu.classList.contains('hidden') && trigger.getAttribute('aria-expanded') === 'true');
  ok('根层三行', rows().length === 3);
  ok('行带错峰序号 --i', rows().map((r) => r.style.getPropertyValue('--i')).join(',') === '0,1,2');

  rows()[1].click();
  ok('钻入模型子面板', menu.dataset.pane === 'model' && menu.classList.contains('mc-slide-fwd'));
  ok('子面板有返回行 + 两个模型', rows().length === 3 && rows()[0].classList.contains('mc-back'));
  ok('选中项打勾', rows()[1].querySelector('.mc-check').textContent === '✓' && rows()[1].getAttribute('aria-checked') === 'true');

  rows()[0].click();
  ok('返回根层带回退滑动', menu.dataset.pane === 'root' && menu.classList.contains('mc-slide-back'));
  ok('回退后仍是三行根层', rows().length === 3 && rows()[0].querySelector('.mc-lbl').textContent === 'Provider');

  // 进入 Provider 列表选一个：派发 change → 外部同步 → 根层回退滑动
  rows()[0].click();
  ok('钻入 Provider 列表', menu.dataset.pane === 'provider' && menu.classList.contains('mc-slide-fwd'));
  rows()[2].click(); // 第二项 p2
  ok('选 Provider 后回根层并保留回退滑动',
    menu.dataset.pane === 'root' && menu.classList.contains('mc-slide-back'));
  ok('根层值与 select 同步', rows()[0].querySelector('.mc-val').textContent === 'codex 2');
  ok('触发器中 provider 也同步', trigger.querySelector('.mc-prov').textContent === 'codex 2');

  // 关闭动画：先 closing，不立刻 hidden；到点后隐藏并清掉 closing
  window.document.body.dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
  ok('点外部进入关闭态', menu.classList.contains('closing') && !menu.classList.contains('hidden'));
  ok('关闭态 aria-expanded=false', trigger.getAttribute('aria-expanded') === 'false');
  ok('关闭中不重复响应（仍只一个 closing 状态）', api.mcMenuOpen() === false);
  await sleep(150);
  ok('120ms 后真正隐藏并清掉 closing',
    menu.classList.contains('hidden') && !menu.classList.contains('closing'));

  // 关闭动画进行中重新点开：取消隐藏，清 closing，重新播放进入
  trigger.click();
  window.document.body.dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
  ok('再次进入 closing', menu.classList.contains('closing'));
  trigger.click();
  ok('关闭中重点击立刻重新打开',
    !menu.classList.contains('hidden') && !menu.classList.contains('closing') &&
    trigger.getAttribute('aria-expanded') === 'true');
  await sleep(150);
  ok('旧的关闭定时器不会把重开的菜单藏掉', !menu.classList.contains('hidden'));

  // 从模型子面板选一个选项：派发 change + 关闭
  let changed = null;
  window.document.getElementById('session-model').addEventListener('change', (e) => { changed = e.target.value; });
  rows()[1].click();
  rows()[1].click(); // 选第一项 m1（当前值也是 m1 时也可触发关闭）
  ok('选模型后关闭菜单', menu.classList.contains('closing'));
  ok('模型值已落到原生 select', window.document.getElementById('session-model').value === 'm1');
  await sleep(150);
  ok('选完最终隐藏', menu.classList.contains('hidden') && !menu.classList.contains('closing'));

  console.log(`\n${passed} 通过 / ${failed} 失败`);
  process.exit(failed ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
