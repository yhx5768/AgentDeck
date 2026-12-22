// 设置弹窗「Pi 登录状态」：逐个 Pi provider 调 /api/pi-auth，显示已就绪或
// 未就绪原因与 `pi auth login <provider_id>` 提示。
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { JSDOM } = require('jsdom');

const WEB = path.resolve(__dirname, '../../web');
const src = fs.readFileSync(path.join(WEB, 'app.js'), 'utf8');

function grabFn(name) {
  let s = src.indexOf('function ' + name + '(');
  if (s < 0) throw new Error('找不到函数 ' + name);
  if (src.slice(Math.max(0, s - 6), s) === 'async ') s -= 6;
  let i = s;
  function skip() {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') { const nl = src.indexOf('\n', i); i = nl < 0 ? src.length : nl; return true; }
    if (c === '/' && src[i + 1] === '*') { const e = src.indexOf('*/', i + 2); i = e < 0 ? src.length : e + 2; return true; }
    if (c === '"' || c === "'" || c === '`') {
      const q = c; i++;
      while (i < src.length) { if (src[i] === '\\') { i += 2; continue; } if (src[i] === q) { i++; break; } i++; }
      return true;
    }
    return false;
  }
  let params = 0, paramsEnd = -1;
  i = src.indexOf('(', s);
  for (; i < src.length; i++) {
    if (skip()) continue;
    if (src[i] === '(') params++;
    else if (src[i] === ')') { params--; if (!params) { paramsEnd = i; break; } }
  }
  i = paramsEnd;
  let b = -1;
  for (; i < src.length; i++) { if (skip()) continue; if (src[i] === '{') { b = i; break; } }
  let d = 0;
  for (i = b; i < src.length; i++) {
    if (skip()) continue;
    const c = src[i];
    if (c === '{') d++;
    else if (c === '}') { d--; if (!d) return src.slice(s, i + 1); }
  }
  throw new Error(name + ' 括号不配对');
}

const dom = new JSDOM('<!doctype html><html><body><div id="pi-auth-status"></div></body></html>', { runScripts: 'outside-only' });
const w = dom.window;
w.eval(`
function $(sel){ return document.querySelector(sel); }
const state = { clis: [], providers: [] };
const __calls = [];
const api = async (p) => { __calls.push(p); return window.__impl(p); };
${grabFn('refreshPiAuthStatus')}
window.__x = { state, refreshPiAuthStatus, calls: __calls };
`);
const x = w.__x;
const el = w.document.getElementById('pi-auth-status');

(async () => {
  let failed = 0;
  const check = (name, cond, extra) => {
    if (cond) console.log('  ok  ' + name);
    else { failed++; console.log('  FAIL ' + name + (extra ? '  →  ' + extra : '')); }
  };
  console.log('pi 登录状态设置项');

  x.state.clis = [];
  await x.refreshPiAuthStatus();
  check('未配置 Pi CLI', el.textContent.includes('未配置 Pi CLI'));

  x.state.clis = [{ name: 'pi', kind: 'pi' }];
  x.state.providers = [];
  await x.refreshPiAuthStatus();
  check('无 Pi provider 提示', el.textContent.includes('未发现 Pi provider'));

  x.state.providers = [
    { name: 'pi-opencode-go', kind: 'pi' },
    { name: 'pi-bad', kind: 'pi' },
    { name: 'other', kind: 'claude' },
  ];
  w.__impl = async (p) => {
    if (p.includes('provider=pi-opencode-go')) return { status: 'ready', provider_id: 'opencode-go', auth_type: 'api_key' };
    if (p.includes('provider=pi-bad')) return { status: 'not_ready', provider_id: 'bad-id', reason: 'missing_api_key' };
    throw new Error('unexpected ' + p);
  };
  await x.refreshPiAuthStatus();
  check('请求限定 Pi provider 并带 cli',
    x.calls.length === 2 && x.calls.every((p) => p.startsWith('/api/pi-auth?cli=pi&provider=')),
    JSON.stringify(x.calls));
  check('ready 显示已就绪与认证类型',
    el.textContent.includes('pi-opencode-go') && el.textContent.includes('已就绪') && el.textContent.includes('api_key'));
  check('not_ready 显示原因与登录命令',
    el.textContent.includes('not_ready') && el.textContent.includes('missing_api_key') &&
    el.textContent.includes('pi auth login bad-id'));
  check('忽略非 Pi provider', !el.textContent.includes('other'));

  console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
  process.exit(failed ? 1 : 0);
})();
