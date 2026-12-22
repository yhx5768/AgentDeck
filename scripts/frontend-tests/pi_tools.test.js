// Pi 内置工具卡片渲染：Pi 的参数键名与 Claude/opencode 不同
//   read/write/edit: path（不是 file_path）
//   edit: edits: [{oldText, newText}]（不是 old_string/new_string）
//   grep/find: pattern + path
// 这里用真实 app.js 的 toolSummary/buildToolView/editPairs/buildEditDiff 等函数，
// 钉住 Pi 与既有引擎形状都能得到路径头、行范围、读写 diff 和摘要。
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
function grabConst(name) {
  const m = src.match(new RegExp('const ' + name + ' = [^;]+;'));
  if (!m) throw new Error('找不到常量 ' + name);
  return m[0];
}

const setup = `
${grabConst('WRITE_MAX_LINES')}
function renderIcons(){}
async function copyText(){}
function flashCheck(){}
function codeModeOf(){ return null; }
function a2aSendInfo(){ return null; }
${grabFn('toolSummary')}
${grabFn('filePathHead')}
${grabFn('diffLineEl')}
${grabFn('appendDiffHunk')}
${grabFn('buildReadView')}
${grabFn('buildWriteView')}
${grabFn('editPairs')}
${grabFn('buildEditDiff')}
${grabFn('buildToolView')}
window.__x = { toolSummary, buildToolView, editPairs, buildEditDiff, buildReadView, buildWriteView };
`;
const dom = new JSDOM('<!doctype html><html><body></body></html>', { runScripts: 'outside-only' });
dom.window.eval(setup);
const x = dom.window.__x;
const doc = dom.window.document;
const mk = () => doc.createElement('div');

let failed = 0;
function check(name, fn) {
  try { fn(); console.log('  ok  ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '  →  ' + (e && e.message)); }
}
const txt = (el) => (el && el.textContent) || '';

console.log('pi 工具卡片');

check('read(path/offset/limit)：摘要与 Read 视图', () => {
  const input = { path: '/tmp/a.txt', offset: 3, limit: 20 };
  assert.strictEqual(x.toolSummary(input), '/tmp/a.txt');
  const details = mk(), body = mk();
  assert.strictEqual(x.buildToolView({ name: 'read', input }, details, body), true);
  assert(txt(body.querySelector('.read-path .path-text')).includes('/tmp/a.txt'));
  assert(txt(body.querySelector('.read-meta')).includes('从第 3 行起'));
  assert(txt(body.querySelector('.read-meta')).includes('共 20 行'));
});

check('edit(path + edits[{oldText,newText}])：摘要、红绿 diff、默认展开', () => {
  const input = { path: '/tmp/a.go', edits: [{ oldText: 'old line', newText: 'new line' }] };
  assert.strictEqual(x.toolSummary(input), '/tmp/a.go');
  assert.strictEqual(JSON.stringify(x.editPairs(input)), JSON.stringify([['old line', 'new line']]));
  const details = mk(), body = mk();
  assert.strictEqual(x.buildToolView({ name: 'edit', input }, details, body), true);
  assert(body.classList.contains('edit-diff'));
  assert.strictEqual(details.open, true);
  assert(txt(body.querySelector('.diff-file')).includes('/tmp/a.go'));
  const del = [...body.querySelectorAll('.diff-line.del')].map(txt).join('\n');
  const add = [...body.querySelectorAll('.diff-line.add')].map(txt).join('\n');
  assert(del.includes('old line'), 'del line missing');
  assert(add.includes('new line'), 'add line missing');
  assert.strictEqual(body.querySelectorAll('.diff-line.del').length, 1);
  assert.strictEqual(body.querySelectorAll('.diff-line.add').length, 1);
});

check('edit 多 edits：展开为多处 diff', () => {
  const input = { path: '/tmp/a.go', edits: [{ oldText: 'a', newText: 'A' }, { oldText: 'b', newText: 'B' }] };
  assert.strictEqual(x.editPairs(input).length, 2);
  const view = x.buildEditDiff(input);
  assert(txt(view.querySelector('.diff-file')).includes('2 处'));
  assert.strictEqual(view.querySelectorAll('.diff-line.del').length, 2);
  assert.strictEqual(view.querySelectorAll('.diff-line.add').length, 2);
});

check('write(path + content)：全绿新增视图', () => {
  const input = { path: '/tmp/new.txt', content: 'a\nb' };
  assert.strictEqual(x.toolSummary(input), '/tmp/new.txt');
  const details = mk(), body = mk();
  assert.strictEqual(x.buildToolView({ name: 'write', input }, details, body), true);
  assert(details.open === true);
  assert(body.classList.contains('edit-diff'));
  assert(txt(body.querySelector('.diff-file')).includes('/tmp/new.txt'));
  assert(txt(body.querySelector('.diff-file')).includes('+2 行'));
  assert.strictEqual(body.querySelectorAll('.diff-line.add').length, 2);
});

check('grep/find/ls 摘要：pattern 与 path 都在', () => {
  assert.strictEqual(x.toolSummary({ pattern: 'foo', path: 'src' }), 'foo · src');
  assert.strictEqual(x.toolSummary({ pattern: '*.go' }), '*.go');
  assert.strictEqual(x.toolSummary({ path: '/tmp/dir' }), '/tmp/dir');
  assert.strictEqual(x.toolSummary({ pattern: 'foo', path: 'foo' }), 'foo');
});

check('既有 Claude/opencode 形状不回归', () => {
  assert.strictEqual(x.toolSummary({ file_path: '/tmp/c.txt' }), '/tmp/c.txt');
  assert.strictEqual(JSON.stringify(x.editPairs({ old_string: 'x', new_string: 'y' })), JSON.stringify([['x', 'y']]));
  assert.strictEqual(
    JSON.stringify(x.editPairs({ file_path: '/tmp/c', edits: [{ old_string: 'x', new_string: 'y' }] })),
    JSON.stringify([['x', 'y']]));
  const details = mk(), body = mk();
  assert.strictEqual(x.buildToolView({ name: 'read', input: { file_path: '/tmp/c.txt' } }, details, body), true);
  assert(txt(body.querySelector('.read-path .path-text')).includes('/tmp/c.txt'));
  const view = x.buildEditDiff({ file_path: '/tmp/c', edits: [{ old_string: 'x', new_string: 'y' }] });
  assert(txt(view.querySelector('.diff-file')).includes('/tmp/c'));
});

check('未知工具：buildToolView 返回 false，摘要回退 JSON', () => {
  const details = mk(), body = mk();
  assert.strictEqual(x.buildToolView({ name: 'mystery', input: { foo: 1 } }, details, body), false);
  assert.strictEqual(x.toolSummary({ foo: 1 }), '{"foo":1}');
  assert.strictEqual(x.toolSummary(null), '');
});

console.log(`\npi_tools: ${failed ? 'FAIL' : 'all ok'}`);
process.exit(failed ? 1 : 0);
