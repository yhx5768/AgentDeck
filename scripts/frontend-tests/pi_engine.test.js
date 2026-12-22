// pi 引擎在前端的能力契约：
// 1. 模型目录走 /api/pi-models（带 fresh=1），thinking 模型给出 Pi 的七个档位，
//    非 thinking 模型（efforts 为空）隐藏推理下拉；
// 2. pi 支持内嵌图片（runner 以 @path 参数交给 pi），engineTakesImages('pi') 为 true。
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
function grabLine(needle) {
  const i = src.indexOf(needle);
  if (i < 0) throw new Error('找不到: ' + needle);
  return src.slice(i, src.indexOf('\n', i)).trim();
}

const HTML = `<!doctype html><html><body>
  <select id="new-cli"><option value="pi">pi</option></select>
  <select id="new-provider"><option value="pi-opencode-go">pi-opencode-go</option></select>
  <select id="new-model"><option value="deepseek-v4.1-flash">deepseek-v4.1-flash</option></select>
  <label>推理
    <select id="new-effort">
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
${grabLine('const $ = (sel)')}
const state = {
  piCatalog: {},
  clis: [{ name: 'pi', kind: 'pi' }],
  providers: [{ name: 'pi-opencode-go', kind: 'pi', models: [] }],
};
${grabLine('const kindOf =')}
${grabLine('const cliKind =')}
${grabLine('const provKind =')}
const EFFORT_STATIC = {};
const EFFORT_CLAUDE_HTML = '';
const __apiCalls = [];
const api = async (p) => { __apiCalls.push(p); return window.__apiImpl(p); };
${grabLine('const PI_CATALOG_TTL')}
${grabFn('effortStaticHTML')}
${grabFn('applyEffortOptions')}
${grabFn('piCatalogFor')}
${grabFn('piEffortsFor')}
${grabFn('refreshNewEffort')}
${grabLine('const engineTakesImages =')}
window.__x = {
  refreshNewEffort, piCatalogFor, piEffortsFor, engineTakesImages,
  calls: () => __apiCalls,
  clearCache: () => { state.piCatalog = {}; },
};
`;

const dom = new JSDOM(HTML, { runScripts: 'outside-only' });
const w = dom.window;
w.__apiImpl = async () => ({ models: [] });
w.eval(setup);

const $ = (s) => w.document.querySelector(s);
const sel = () => $('#new-effort');
const wrap = () => sel().closest('label');
const visible = () => !sel().classList.contains('hidden') && !wrap().classList.contains('hidden');
const opts = () => Array.from(sel().options).map((o) => o.value);

let failed = 0;
function check(name, cond, extra) {
  if (cond) console.log('  ok  ' + name);
  else { failed++; console.log('  FAIL ' + name + (extra ? '  →  ' + extra : '')); }
}

(async () => {
  console.log('pi 引擎目录与档位');
  w.__apiImpl = async (p) => {
    if (!p.includes('/api/pi-models')) throw new Error('unexpected ' + p);
    return {
      models: [
        { id: 'deepseek-v4.1-flash', name: 'deepseek-v4.1-flash', efforts: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], input: ['text', 'image'] },
        { id: 'plain-m', name: 'plain-m', efforts: [], input: ['text'] },
      ],
    };
  };
  $('#new-cli').value = 'pi';
  $('#new-provider').value = 'pi-opencode-go';
  $('#new-model').value = 'deepseek-v4.1-flash';
  await w.__x.refreshNewEffort();
  check('请求 /api/pi-models 带 cli/provider/fresh=1',
    w.__x.calls().some((p) => p.includes('/api/pi-models') && p.includes('cli=pi') && p.includes('provider=pi-opencode-go') && p.includes('fresh=1')),
    JSON.stringify(w.__x.calls()));
  check('thinking 模型显示推理下拉', visible());
  check('档位为 Pi 的七档', JSON.stringify(opts()) === JSON.stringify(['', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']), JSON.stringify(opts()));

  // 非 thinking 模型：efforts 为空 → 隐藏下拉
  $('#new-model').innerHTML = '<option value="plain-m">plain-m</option>';
  $('#new-model').value = 'plain-m';
  await w.__x.refreshNewEffort();
  check('非 thinking 模型隐藏推理下拉', !visible());

  // 10 分钟内同 key 不重复请求
  const n = w.__x.calls().length;
  $('#new-model').value = 'deepseek-v4.1-flash';
  await w.__x.refreshNewEffort();
  check('TTL 内不重复拉目录', w.__x.calls().length === n, `${n} → ${w.__x.calls().length}`);

  check('pi 支持内嵌图片通道', w.__x.engineTakesImages('pi') === true);
  check('claude 仍走内嵌图片通道', w.__x.engineTakesImages('claude') === true);
  check('mcode 仍走文件附件', w.__x.engineTakesImages('mcode') === false);

  console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
  process.exit(failed ? 1 : 0);
})();
