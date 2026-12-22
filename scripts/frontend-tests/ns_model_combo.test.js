// 新建会话页复用 composer 的「provider · 模型 · 推理」组合触发器：
// 原生 ns-provider/ns-model/ns-effort 仍留在 DOM 做状态源但被 CSS 隐藏，
// 菜单与主 composer 共用同一份代码（MC_INSTANCES），不用再维护两套交互。
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const WEB = path.resolve(__dirname, '../../web');
const src = fs.readFileSync(path.join(WEB, 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(WEB, 'index.html'), 'utf8');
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
const code = src.slice(start, end) +
  '\nreturn { mcState, mcStateNs, MC_INSTANCES, openModelMenu, closeModelMenu, renderModelMenu, syncModelCombo, initModelCombo, mcMenuOpen };';

const HTML = `<!doctype html><html><body>
  <select id="session-cli"><option>codex</option></select>
  <select id="session-provider"><option value="p1">codex</option></select>
  <select id="session-model"><option value="m1">gpt-6-luna</option></select>
  <select id="session-effort"><option value="">默认</option></select>
  <div id="session-model-combo" class="model-combo">
    <button id="session-model-trigger" class="model-combo-trigger" type="button" aria-expanded="false">
      <span class="mc-prov"></span><span class="mc-sep">·</span><span class="mc-name"></span><span class="mc-eff"></span><svg class="mc-chev"></svg>
    </button>
    <div id="session-model-menu" class="model-combo-menu hidden" role="menu"></div>
  </div>

  <select id="ns-cli"><option value="pi">pi · pi</option></select>
  <select id="ns-provider">
    <option value="pi-opencode-go">pi-opencode-go</option>
    <option value="pi-other">pi-other</option>
  </select>
  <select id="ns-model">
    <option value="beam-contributor">beam-contributor</option>
    <option value="deepseek-v4.1-flash">deepseek-v4.1-flash</option>
  </select>
  <select id="ns-effort">
    <option value="">默认</option>
    <option value="max">max</option>
  </select>
  <div id="ns-model-combo" class="model-combo">
    <button id="ns-model-trigger" class="model-combo-trigger" type="button" aria-expanded="false">
      <span class="mc-prov"></span><span class="mc-sep">·</span><span class="mc-name"></span><span class="mc-eff"></span><svg class="mc-chev"></svg>
    </button>
    <div id="ns-model-menu" class="model-combo-menu hidden" role="menu"></div>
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

const doc = window.document;
const nsTrigger = doc.getElementById('ns-model-trigger');
const nsMenu = doc.getElementById('ns-model-menu');
const rows = (menu) => [...menu.querySelectorAll(':scope > .mc-row')];

(async () => {
  console.log('新建会话页模型组合触发器');

  ok('index.html：新建会话页有组合触发器与菜单',
    /id="ns-model-combo"/.test(html) && /id="ns-model-trigger"/.test(html) && /id="ns-model-menu"/.test(html));
  ok('index.html：原生 ns-provider/ns-model/ns-effort 保留作状态源',
    /id="ns-provider"/.test(html) && /id="ns-model"/.test(html) && /id="ns-effort"/.test(html));
  ok('index.html：#ns-cli 仍是组合触发器外的原生胶囊',
    /id="ns-cli"/.test(html) && !/id="ns-model-combo"[\s\S]*?id="ns-cli"/.test(html));
  ok('CSS：新建会话页原生三 select 视觉隐藏、combo 显示',
    /#ns-provider,\s*#ns-model,\s*#ns-effort\s*\{\s*display:\s*none;\s*\}/.test(css) &&
    !/#ns-cli\s*\{[^}]*display:\s*none/.test(css));
  ok('JS：MC_INSTANCES 同时注册 session 与 ns 两套实例',
    api.MC_INSTANCES.length === 2 &&
    api.MC_INSTANCES[0].key === 'session' && api.MC_INSTANCES[1].key === 'ns' &&
    api.MC_INSTANCES[1].trigger === 'ns-model-trigger' && api.MC_INSTANCES[1].menu === 'ns-model-menu');

  ok('初始状态：触发器文案取自 ns 原生 select',
    nsTrigger.textContent.replace(/\s+/g, ' ').trim() === 'pi-opencode-go · beam-contributor 默认' ||
    (nsTrigger.querySelector('.mc-prov').textContent === 'pi-opencode-go' &&
     nsTrigger.querySelector('.mc-name').textContent === 'beam-contributor' &&
     nsTrigger.querySelector('.mc-eff').textContent === '默认'));
  ok('初始隐藏', nsMenu.classList.contains('hidden'));

  nsTrigger.click();
  ok('点触发器打开新建会话页菜单', !nsMenu.classList.contains('hidden') &&
    nsTrigger.getAttribute('aria-expanded') === 'true');
  ok('根层三行读的是 ns select 的值',
    rows(nsMenu).length === 3 &&
    rows(nsMenu)[0].querySelector('.mc-lbl').textContent === 'Provider' &&
    rows(nsMenu)[0].querySelector('.mc-val').textContent === 'pi-opencode-go' &&
    rows(nsMenu)[1].querySelector('.mc-val').textContent === 'beam-contributor' &&
    rows(nsMenu)[2].querySelector('.mc-val').textContent === '默认');

  // 选模型：落到原生 ns-model 并派发 change（refreshNsEffort 依赖它），菜单关闭
  let changed = null;
  doc.getElementById('ns-model').addEventListener('change', (e) => { changed = e.target.value; });
  rows(nsMenu)[1].click();
  ok('钻入模型子面板', nsMenu.dataset.pane === 'model');
  rows(nsMenu)[2].click(); // deepseek-v4.1-flash
  ok('选模型后落到原生 ns-model', doc.getElementById('ns-model').value === 'deepseek-v4.1-flash');
  ok('选模型派发 change', changed === 'deepseek-v4.1-flash');
  ok('选完关闭菜单', nsMenu.classList.contains('closing'));
  await sleep(150);
  ok('关闭动画结束后隐藏', nsMenu.classList.contains('hidden') && !nsMenu.classList.contains('closing'));

  // 选 Provider 回到根层、不关菜单
  nsTrigger.click();
  rows(nsMenu)[0].click();
  ok('钻入 Provider 列表', nsMenu.dataset.pane === 'provider');
  rows(nsMenu)[2].click(); // pi-other
  ok('选 Provider 后回根层', nsMenu.dataset.pane === 'root' && !nsMenu.classList.contains('hidden'));
  ok('Provider 值与触发器同步',
    doc.getElementById('ns-provider').value === 'pi-other' &&
    nsTrigger.querySelector('.mc-prov').textContent === 'pi-other');

  // 两个实例互斥：session 菜单打开时 ns 自动关
  doc.body.dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
  await sleep(150);
  const sTrigger = doc.getElementById('session-model-trigger');
  const sMenu = doc.getElementById('session-model-menu');
  sTrigger.click();
  ok('session 菜单打开', !sMenu.classList.contains('hidden'));
  nsTrigger.click();
  ok('打开 ns 时 session 菜单进入关闭态', sMenu.classList.contains('closing'));
  await sleep(150);
  ok('session 菜单最终隐藏、ns 保持打开',
    sMenu.classList.contains('hidden') && !nsMenu.classList.contains('hidden'));

  console.log(`\n${passed} 通过 / ${failed} 失败`);
  process.exit(failed ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
