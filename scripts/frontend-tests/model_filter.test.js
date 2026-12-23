// 模型列表实时筛选：模型子面板顶部筛选框按输入即时过滤选项，
// 大小写不敏感、同时匹配显示名与 value；无命中显示空态；Esc 清空/关闭；重开重置。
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
const code = src.slice(start, end) +
  '\nreturn { mcState, openModelMenu, closeModelMenu, renderModelMenu, syncModelCombo, initModelCombo, mcMenuOpen };';

const HTML = `<!doctype html><html><body>
  <select id="session-cli"><option>codex</option></select>
  <select id="session-provider">
    <option value="p1">codex</option>
    <option value="p2">other</option>
  </select>
  <select id="session-model">
    <option value="deepseek-v4.1-flash">DeepSeek V4.1 Flash</option>
    <option value="gpt-6-luna">gpt-6-luna</option>
    <option value="beam-contributor">beam-contributor</option>
  </select>
  <select id="session-effort">
    <option value="">默认</option>
  </select>
  <div id="session-model-combo" class="model-combo">
    <button id="session-model-trigger" class="model-combo-trigger" type="button" aria-expanded="false">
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

const doc = window.document;
const menu = doc.getElementById('session-model-menu');
const trigger = doc.getElementById('session-model-trigger');
const optRows = () => [...menu.querySelectorAll('.mc-row.mc-opt')];
const visibleOpts = () => optRows().filter((r) => !r.classList.contains('hidden'));
const emptyEl = () => menu.querySelector('.mc-empty');

(async () => {
  console.log('模型列表实时筛选');

  ok('CSS：有筛选框样式', /\.mc-filter-input\s*\{/.test(css) && /\.mc-search\s*\{/.test(css));

  trigger.click();
  [...menu.querySelectorAll(':scope > .mc-row')][1].click(); // 进入模型子面板
  const input = menu.querySelector('.mc-filter-input');
  ok('模型子面板有筛选框', !!input && input.placeholder === '筛选模型…');
  ok('进入模型子面板自动聚焦筛选框', doc.activeElement === input);
  ok('初始全部可见', visibleOpts().length === 3 && emptyEl().classList.contains('hidden'));

  // 大小写不敏感子串筛选
  input.value = 'FLASH';
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  ok('按名称筛选（大小写不敏感）', visibleOpts().length === 1 &&
    visibleOpts()[0].querySelector('.mc-opt-name').textContent === 'DeepSeek V4.1 Flash');
  ok('筛选不重建菜单、输入框仍是同一个节点', menu.querySelector('.mc-filter-input') === input && doc.activeElement === input);

  // 也匹配 value
  input.value = 'beam-contrib';
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  ok('按 value 筛选', visibleOpts().length === 1 &&
    visibleOpts()[0].querySelector('.mc-opt-name').textContent === 'beam-contributor');

  // 无命中空态
  input.value = 'zzz';
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  ok('无命中显示空态', visibleOpts().length === 0 &&
    !emptyEl().classList.contains('hidden') && emptyEl().textContent === '没有匹配的模型');

  // 清空恢复
  input.value = '';
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  ok('清空后恢复全部选项', visibleOpts().length === 3 && emptyEl().classList.contains('hidden'));

  // Esc 有词先清空、菜单不关
  input.value = 'luna';
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  ok('Esc 先清空筛选词、菜单保持打开', input.value === '' && !menu.classList.contains('closing') &&
    visibleOpts().length === 3);

  // ArrowDown 从输入框落到第一条可见选项
  input.value = 'luna';
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
  input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  ok('ArrowDown 聚焦第一条可见选项', doc.activeElement === visibleOpts()[0]);

  // 点筛选后的选项能正确选中
  let changed = null;
  doc.getElementById('session-model').addEventListener('change', (e) => { changed = e.target.value; });
  visibleOpts()[0].click();
  ok('点筛选结果选中对应模型', doc.getElementById('session-model').value === 'gpt-6-luna' && changed === 'gpt-6-luna');
  await sleep(150);
  ok('选完关闭菜单', menu.classList.contains('hidden'));

  // 重开进入模型面板：筛选词已重置
  trigger.click();
  [...menu.querySelectorAll(':scope > .mc-row')][1].click();
  const input2 = menu.querySelector('.mc-filter-input');
  ok('重开后筛选框为空、全部可见', input2.value === '' && visibleOpts().length === 3);

  // Esc 空词时回退到根层，再按 Esc 关闭菜单
  input2.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  ok('Esc 空词回退根层', menu.dataset.pane === 'root' && !menu.classList.contains('closing'));
  window.document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  ok('根层再按 Esc 关闭菜单', menu.classList.contains('closing'));

  // Provider 子面板不加筛选框
  await sleep(150);
  trigger.click();
  [...menu.querySelectorAll(':scope > .mc-row')][0].click();
  ok('Provider 子面板没有筛选框', !menu.querySelector('.mc-filter-input'));

  console.log(`\n${passed} 通过 / ${failed} 失败`);
  process.exit(failed ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
