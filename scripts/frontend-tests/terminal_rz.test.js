// rz / ZMODEM 上传交互（web/terminal.js）的回归测试。
//
// 钉住的是前端契约：SSE 的 `rz` 事件弹文件选择框、选文件后 POST 到
// /terminal/{tid}/upload、`zmodem` started/done/error 驱动状态条和输入禁用，
// 取消发 Ctrl-C。真正的 ZMODEM 传输由 Go 侧测试（terminal_test.go）覆盖。
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { JSDOM } = require('jsdom');

const WEB = path.resolve(__dirname, '../../web');
const src = fs.readFileSync(path.join(WEB, 'terminal.js'), 'utf8');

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
${grabConst('termRuntime')}
${grabFn('termHost')}
${grabFn('termSendInput')}
${grabFn('termRzFmtSize')}
${grabFn('termRzFilesLabel')}
${grabFn('termRzPrompt')}
${grabFn('termShowRzPrompt')}
${grabFn('termHideRzPrompt')}
${grabFn('termRzCancel')}
${grabFn('termRzStatusEl')}
${grabFn('termRzStatus')}
${grabFn('termRzHideStatus')}
${grabFn('termSubmitRzUpload')}
${grabFn('termOnRzEvent')}
${grabFn('termOnZmodemEvent')}
window.__term = {
  termRuntime, termHost, termSendInput,
  termRzFmtSize, termRzFilesLabel, termRzPrompt, termShowRzPrompt, termHideRzPrompt,
  termRzCancel, termRzStatusEl, termRzStatus, termRzHideStatus, termSubmitRzUpload,
  termOnRzEvent, termOnZmodemEvent,
};
`;
win.eval(setup);
const T = win.__term;
win.wsState = { sid: 's1' };

let nextFetch = null;
const fetchCalls = [];
win.fetch = (url, opts) => {
  fetchCalls.push({ url, opts });
  return nextFetch
    ? nextFetch(url, opts)
    : Promise.resolve({ status: 200, ok: true, json: () => Promise.resolve({ ok: true }) });
};

function makeTab(id, termId) {
  const host = win.document.createElement('div');
  host.className = 'ws-term-host';
  win.document.getElementById('host').appendChild(host);
  T.termRuntime.tabs.set(id, { inputQueue: Promise.resolve(), term: null, es: null });
  return { id, type: 'term', termId, node: host, dead: false };
}

function pickFiles(mask, names) {
  const input = mask.querySelector('.term-rz-input');
  const files = names.map((n) => new win.File(['hello ' + n], n, { type: 'text/plain' }));
  Object.defineProperty(input, 'files', { value: files, configurable: true });
  input.dispatchEvent(new win.Event('change'));
  return files;
}

const tick = () => new Promise((r) => setTimeout(r, 0));

const tests = [];
function test(name, fn) { tests.push([name, fn]); }

test('rz 事件弹出文件选择框，选文件后可发送', async () => {
  fetchCalls.length = 0;
  const tab = makeTab('t1', 'tid1');
  T.termOnRzEvent(tab, true);
  const mask = tab.node.querySelector('.term-rz-mask');
  assert.ok(mask, '应创建弹层');
  assert.ok(!mask.classList.contains('hidden'), 'waiting=true 时应显示');
  assert.ok(mask.querySelector('.term-rz-title').textContent.includes('rz'));
  const send = mask.querySelector('.term-rz-send');
  assert.strictEqual(send.disabled, true, '未选文件时发送按钮禁用');

  pickFiles(mask, ['a.txt', 'b.log']);
  assert.strictEqual(send.disabled, false);
  assert.ok(mask.querySelector('.term-rz-file').textContent.includes('a.txt'));
  assert.ok(mask.querySelector('.term-rz-file').textContent.includes('b.log'));

  send.click();
  await tick();
  await tick();
  assert.strictEqual(fetchCalls.length, 1);
  assert.strictEqual(fetchCalls[0].url, '/api/sessions/s1/terminal/tid1/upload');
  assert.strictEqual(fetchCalls[0].opts.method, 'POST');
  const fd = fetchCalls[0].opts.body;
  const sent = fd.getAll('file').map((f) => f.name);
  assert.deepStrictEqual(sent, ['a.txt', 'b.log']);
  assert.ok(mask.classList.contains('hidden'), '上传发起后收起弹层');
  const status = tab.node.querySelector('.term-rz-status');
  assert.ok(status && !status.classList.contains('hidden'));
  assert.ok(status.classList.contains('is-busy'));
});

test('zmodem started 禁用输入并显示状态，done 恢复', async () => {
  fetchCalls.length = 0;
  const tab = makeTab('t2', 'tid2');
  tab.rzXfer = false;
  T.termOnZmodemEvent(tab, { state: 'started', files: ['a.txt'] });
  assert.strictEqual(tab.rzXfer, true);
  const status = tab.node.querySelector('.term-rz-status');
  assert.ok(status.textContent.includes('a.txt'));
  assert.ok(status.classList.contains('is-busy'));
  // 传输期间按键不能发 input POST。
  T.termSendInput(tab, 'x');
  await tick();
  assert.strictEqual(fetchCalls.length, 0, '传输中不应发送输入');

  T.termOnZmodemEvent(tab, { state: 'done', ok: true, files: ['a.txt'] });
  assert.strictEqual(tab.rzXfer, false);
  assert.ok(status.classList.contains('is-ok'));
  assert.ok(status.textContent.includes('已发送'));
  T.termSendInput(tab, 'y');
  await tick();
  assert.strictEqual(fetchCalls.length, 1, '传输结束后恢复输入');
  assert.ok(fetchCalls[0].url.endsWith('/input'));
});

test('zmodem error 显示失败；waiting=false 收起弹层', () => {
  const tab = makeTab('t3', 'tid3');
  T.termOnRzEvent(tab, true);
  const mask = tab.node.querySelector('.term-rz-mask');
  assert.ok(!mask.classList.contains('hidden'));
  T.termOnRzEvent(tab, false);
  assert.ok(mask.classList.contains('hidden'));
  T.termOnZmodemEvent(tab, { state: 'error', error: 'ZMODEM 传输失败：sz 退出码 1' });
  const status = tab.node.querySelector('.term-rz-status');
  assert.ok(status.classList.contains('is-error'));
  assert.ok(status.textContent.includes('传输失败'));
  assert.strictEqual(tab.rzXfer, false);
});

test('取消按钮发 Ctrl-C 并收起弹层', async () => {
  fetchCalls.length = 0;
  const tab = makeTab('t4', 'tid4');
  T.termOnRzEvent(tab, true);
  const mask = tab.node.querySelector('.term-rz-mask');
  mask.querySelector('.term-rz-cancel').click();
  assert.ok(mask.classList.contains('hidden'));
  await tick();
  await tick();
  assert.strictEqual(fetchCalls.length, 1);
  assert.ok(fetchCalls[0].url.endsWith('/terminal/tid4/input'));
  assert.deepStrictEqual(JSON.parse(fetchCalls[0].opts.body), { data: '\x03' });
});

test('上传接口报错时弹层保留并显示错误', async () => {
  fetchCalls.length = 0;
  nextFetch = () => Promise.resolve({
    status: 409, ok: false,
    json: () => Promise.resolve({ error: '当前没有 rz 在等待接收文件' }),
  });
  const tab = makeTab('t5', 'tid5');
  T.termOnRzEvent(tab, true);
  const mask = tab.node.querySelector('.term-rz-mask');
  pickFiles(mask, ['x.txt']);
  mask.querySelector('.term-rz-send').click();
  await tick();
  await tick();
  nextFetch = null;
  assert.ok(!mask.classList.contains('hidden'), '失败后弹层保留');
  assert.ok(mask.querySelector('.term-rz-err').textContent.includes('rz'));
  assert.strictEqual(mask.querySelector('.term-rz-send').disabled, false, '可重试');
});

test('HTTP 响应晚于 done 事件时，完成状态不被 busy 覆盖', async () => {
  fetchCalls.length = 0;
  let release;
  nextFetch = () => new Promise((res) => {
    release = () => res({ status: 200, ok: true, json: () => Promise.resolve({ ok: true }) });
  });
  const tab = makeTab('t6', 'tid6');
  T.termOnRzEvent(tab, true);
  const mask = tab.node.querySelector('.term-rz-mask');
  pickFiles(mask, ['z.txt']);
  mask.querySelector('.term-rz-send').click();
  await tick();
  T.termOnZmodemEvent(tab, { state: 'started', files: ['z.txt'] });
  T.termOnZmodemEvent(tab, { state: 'done', ok: true, files: ['z.txt'] });
  release();
  await tick();
  await tick();
  nextFetch = null;
  const status = tab.node.querySelector('.term-rz-status');
  assert.ok(status.classList.contains('is-ok'), '完成状态被覆盖: ' + status.className);
  assert.strictEqual(tab.rzXfer, false);
});

(async () => {
  let passed = 0;
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      passed++;
      console.log('  ✓ ' + name);
    } catch (err) {
      failed++;
      console.log('  ✗ ' + name + ' \n      ' + (err && err.message ? err.message : err));
    }
  }
  console.log(`\nterminal rz: ${passed} 通过 / ${failed} 失败`);
  if (failed) process.exit(1);
})();
