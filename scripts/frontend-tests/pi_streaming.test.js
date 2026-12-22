// Pi 实时流式（pi_text_delta / pi_thinking_delta）的 DOM 回归测试。
//
// 后端把 Pi message_update 的增量转发成带 streamID/contentIndex 的瞬态事件，
// message_end 的完整 assistant 块带 pi_stream_id/pi_index 元数据，由 renderEvent
// 精确匹配并原地替换 live 块。这里用真实的 app.js 函数 + jsdom 钉住：
//   ① text 增量建一个带 .pi-stream-seg.streaming 的气泡，多次增量追加同一块；
//   ② 完整块到达后就地替换正文（不新建气泡、不残留 .streaming/.pi-stream-seg）；
//   ③ thinking 增量走展开的 details.thinking-block，完整块就地替换；
//   ④ 多块按 contentIndex 分块且保序；text→thinking 反序时正文收尾不擦掉兄弟 thinking；
//   ⑤ 纯空白前缀不建空气泡，出现正文后连前缀一起保留；纯空白消息收尾不留 DOM；
//   ⑥ pi_stream_discard 清掉中断/失败 attempt 的 live 块（含 thinking 的 msg 壳）；
//   ⑦ liveFinalizeAll（turn_end/中断兜底）固化未替换的 partial；
//   ⑧ 工具卡 / 工具结果仍挂在同一消息气泡里；无元数据的完整块照常回放渲染。
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { JSDOM } = require('jsdom');

const WEB = path.resolve(__dirname, '../../web');
const src = fs.readFileSync(path.join(WEB, 'app.js'), 'utf8');
const css = fs.readFileSync(path.join(WEB, 'style.css'), 'utf8');

function grabConst(name) {
  const m = src.match(new RegExp('const ' + name + ' = [^;]+;'));
  if (!m) throw new Error('找不到常量 ' + name);
  return m[0];
}
function grabFn(name) {
  let s = src.indexOf('function ' + name + '(');
  if (s < 0) throw new Error('找不到函数 ' + name);
  if (src.slice(Math.max(0, s - 6), s) === 'async ') s -= 6;
  let i = s;
  function skip() {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i);
      i = nl < 0 ? src.length : nl;
      return true;
    }
    if (c === '/' && src[i + 1] === '*') {
      const e = src.indexOf('*/', i + 2);
      i = e < 0 ? src.length : e + 2;
      return true;
    }
    if (c === '"' || c === "'" || c === '`') {
      const q = c; i++;
      while (i < src.length) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === q) { i++; break; }
        i++;
      }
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

const BOARD_MSG_LABELS_LINE = src.match(/const BOARD_MSG_LABELS = .*;/)[0];

const setup = `
${grabConst('LIVE_PAINT_MIN_MS')}
const state = {
  live: null,
  piStream: null,
  ocBubble: null, ocPartID: '', ocBuf: '',
  toolBlocks: {}, toolTimers: {}, agentToolMeta: {}, subagentCards: {},
  current: { id: 's1' },
  renderingHistory: false,
};
function $(sel){ return document.getElementById(String(sel).replace(/^#/, '')) || null; }
function md(t){ return '<md>' + String(t) + '</md>'; }
function escapeHtml(s){ return String(s); }
function formatMsgTime(ts){ return ts ? 'T' : ''; }
function scrollBottom(){}
function renderIcons(){}
function refreshPinnedPrompt(){}
function addRewindBtn(){}
function renderUserImages(){}
function renderSubagentEvent(){}
function renderToolResult(block, box, raw){
  const card = state.toolBlocks[block.tool_use_id];
  const d = document.createElement('div'); d.className = 'tool-result';
  if (card) { card.querySelector('.tool-body').appendChild(d); return; }
  (raw || box).appendChild(d);
}
function renderToolUse(block, box, ts, raw){
  const details = document.createElement('details');
  details.className = 'tool-block';
  details.dataset.tool = block.name || '';
  const body = document.createElement('div'); body.className = 'tool-body';
  details.appendChild(body);
  if (raw) box.appendChild(details); else wrapInMsg(details, box, ts);
  if (block.id) state.toolBlocks[block.id] = details;
}
function updateStatusUI(){}
function applySession(){}
function goalToast(){}
function setErrorBanner(){}
function wsRefreshStatus(){}
function flushPending(){}
function refreshCurrentStatus(){}
${grabFn('addMsg')}
${grabFn('wrapInMsg')}
${grabFn('liveBlock')}
${grabFn('livePush')}
${grabFn('liveFinalizeBlock')}
${grabFn('livePaint')}
${grabFn('liveSchedulePaint')}
${grabFn('liveTake')}
${grabFn('liveFinalizeAll')}
${grabFn('liveThinkingBlock')}
${grabFn('ocTextBubble')}
${grabFn('renderOcTextDelta')}
${grabFn('renderOcReasoningDelta')}
${grabFn('piIsStreamControlEvent')}
${grabFn('piStreamDropBlock')}
${grabFn('piStreamFinalizeBlock')}
${grabFn('piStreamFinalizeAll')}
${grabFn('piStreamDiscardAll')}
${grabFn('piStreamBegin')}
${grabFn('piStreamFor')}
${grabFn('piStreamFindBlock')}
${grabFn('piStreamNewBlock')}
${grabFn('piStreamTextBubble')}
${grabFn('piStreamThinkingBlock')}
${grabFn('renderPiStreamStart')}
${grabFn('renderPiTextDelta')}
${grabFn('renderPiThinkingDelta')}
${grabFn('piTakeLiveBlock')}
${grabFn('piFinalizeTextLiveBlock')}
${grabFn('piStreamComplete')}
${grabFn('piStreamDiscard')}
${BOARD_MSG_LABELS_LINE}
${grabFn('boardMsgParse')}
${grabFn('renderEvent')}
window.__x = {
  state, renderEvent, liveFinalizeAll, piStreamDiscardAll, piStreamComplete,
  piIsStreamControlEvent, piTakeLiveBlock,
};
`;

const dom = new JSDOM('<!doctype html><html><body><div id="messages"></div></body></html>',
  { runScripts: 'outside-only', pretendToBeVisual: true });
dom.window.eval(setup);
const x = dom.window.__x;
const doc = dom.window.document;

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const ev = (data) => ({ kind: 'stream', data, ts: 1 });
const pstart = (streamID) => ev({ type: 'pi_stream_start', streamID });
const ptext = (streamID, index, delta) => ev({ type: 'pi_text_delta', streamID, index, delta });
const pthink = (streamID, index, delta) => ev({ type: 'pi_thinking_delta', streamID, index, delta });
const pdone = (streamID) => ev({ type: 'pi_stream_complete', streamID });
const pdiscard = (streamID) => ev({ type: 'pi_stream_discard', streamID });
const asst = (msgID, blocks) => ev({ type: 'assistant', message: { id: msgID, role: 'assistant', content: blocks } });
const piblock = (block, streamID, index) => Object.assign({}, block, { pi_stream_id: streamID, pi_index: index });

function freshBox() {
  x.piStreamDiscardAll();
  x.state.live = null;
  x.state.ocBubble = null; x.state.ocPartID = ''; x.state.ocBuf = '';
  x.state.toolBlocks = {};
  const box = doc.createElement('div');
  doc.getElementById('messages').appendChild(box);
  return box;
}
const bubbleOf = (m) => m.querySelector('.bubble');
const msgs = (box) => Array.from(box.querySelectorAll('.msg-assistant'));
const streamingCount = (box) => box.querySelectorAll('.streaming').length;

test('CSS：Pi 流式正文段有光标动画选择器', () => {
  assert(/\.msg-assistant \.pi-stream-seg\.streaming::after/.test(css), 'style.css 缺少 .pi-stream-seg.streaming 光标');
});

test('text 增量聚进同一气泡；完整块就地替换、不重复', () => {
  const box = freshBox();
  x.renderEvent(pstart('s1'), box);
  x.renderEvent(ptext('s1', 0, '你'), box);
  x.renderEvent(ptext('s1', 0, '好'), box);
  assert.strictEqual(msgs(box).length, 1, '两个增量应共用一个气泡');
  const seg = box.querySelector('.msg-assistant .pi-stream-seg.streaming');
  assert(seg, '应有流式正文段 .pi-stream-seg.streaming');
  assert.strictEqual(x.state.piStream.blocks.length, 1);
  assert.strictEqual(x.state.piStream.blocks[0].buf, '你好');

  x.renderEvent(asst('r1', [piblock({ type: 'text', id: 'r1-text-0', text: '你好' }, 's1', 0)]), box);
  assert.strictEqual(msgs(box).length, 1, '完整块应就地替换，不新建气泡');
  assert.strictEqual(box.querySelectorAll('.pi-stream-seg').length, 0, '收尾后去掉流式包装段');
  assert.strictEqual(streamingCount(box), 0, '收尾后不应残留 streaming 光标');
  assert(bubbleOf(msgs(box)[0]).textContent.includes('你好'), '正文应替换为完整内容');
  x.renderEvent(pdone('s1'), box);
  assert.strictEqual(x.state.piStream, null, 'complete 后清空 piStream');
});

test('thinking 与 text 按 contentIndex 分块，完整块就地替换且保序', () => {
  const box = freshBox();
  x.renderEvent(pstart('s2'), box);
  x.renderEvent(pthink('s2', 0, '思'), box);
  x.renderEvent(pthink('s2', 0, '考'), box);
  assert.strictEqual(msgs(box).length, 1, 'thinking 先建一条 assistant 消息');
  const th = box.querySelector('details.thinking-block');
  assert(th && th.open === true, '流式 thinking 块应展开');
  assert(th.querySelector('.tool-body').classList.contains('streaming'), 'thinking 流式光标');
  assert.strictEqual(x.state.piStream.blocks[0].buf, '思考');

  x.renderEvent(ptext('s2', 1, '答'), box);
  assert.strictEqual(msgs(box).length, 2, '正文另起一条 assistant 气泡');
  const seg = msgs(box)[1].querySelector('.pi-stream-seg.streaming');
  assert(seg, '正文在第二条气泡里流式');

  x.renderEvent(asst('r2', [piblock({ type: 'thinking', id: 'r2-thinking-0', thinking: '思考' }, 's2', 0)]), box);
  assert.strictEqual(msgs(box).length, 2, 'thinking 替换不应新增气泡');
  const th2 = msgs(box)[0].querySelector('details.thinking-block');
  assert(th2 && th2.textContent.includes('思考'), 'thinking 完整内容落地');
  assert.strictEqual(th2.querySelector('.streaming'), null, 'thinking 收尾去光标');
  // 正文 live 块仍在第二条气泡里，不受 thinking 替换影响
  assert(msgs(box)[1].querySelector('.pi-stream-seg.streaming'), '正文 live 块应仍在');

  x.renderEvent(asst('r2', [piblock({ type: 'text', id: 'r2-text-1', text: '答' }, 's2', 1)]), box);
  assert.strictEqual(msgs(box).length, 2, '正文替换不应新增气泡');
  assert.strictEqual(box.querySelectorAll('.pi-stream-seg').length, 0);
  assert.strictEqual(streamingCount(box), 0);
  assert(bubbleOf(msgs(box)[1]).textContent.includes('答'));
  assert(msgs(box)[0].querySelector('details.thinking-block'), 'thinking 顺序保持在正文之前');
  x.renderEvent(pdone('s2'), box);
  assert.strictEqual(x.state.piStream, null);
});

test('text→thinking 反序消息：正文收尾不擦掉兄弟 thinking', () => {
  const box = freshBox();
  x.renderEvent(pstart('s3'), box);
  x.renderEvent(ptext('s3', 0, '正文'), box);
  x.renderEvent(pthink('s3', 1, '思考'), box);
  assert.strictEqual(msgs(box).length, 1, 'thinking 由 wrapInMsg 挂进同一消息气泡');
  const b = bubbleOf(msgs(box)[0]);
  assert(b.querySelector('.pi-stream-seg.streaming') && b.querySelector('details.thinking-block'), '气泡里应同时有正文段与 thinking');

  // 完整块按 contentIndex 顺序到达：先 text(0) 再 thinking(1)
  x.renderEvent(asst('r3', [piblock({ type: 'text', id: 'r3-text-0', text: '正文' }, 's3', 0)]), box);
  assert.strictEqual(msgs(box).length, 1);
  assert(b.querySelector('details.thinking-block'), '正文收尾不得擦掉兄弟 thinking');
  assert(bubbleOf(msgs(box)[0]).textContent.includes('正文'), '正文完整内容在');
  assert.strictEqual(box.querySelectorAll('.pi-stream-seg').length, 0);

  x.renderEvent(asst('r3', [piblock({ type: 'thinking', id: 'r3-thinking-1', thinking: '思考' }, 's3', 1)]), box);
  assert.strictEqual(msgs(box).length, 1);
  const th = msgs(box)[0].querySelector('details.thinking-block');
  assert(th && th.textContent.includes('思考') && !th.querySelector('.streaming'), 'thinking 已就地替换');
  assert.strictEqual(streamingCount(box), 0);
  x.renderEvent(pdone('s3'), box);
});

test('纯空白前缀不建空气泡；纯空白消息收尾不留空气泡', () => {
  const box = freshBox();
  x.renderEvent(pstart('s4'), box);
  x.renderEvent(ptext('s4', 0, '\n\n'), box);
  assert.strictEqual(msgs(box).length, 0, '纯空白增量不建气泡');
  assert.strictEqual(x.state.piStream.blocks.length, 1);
  assert.strictEqual(x.state.piStream.blocks[0].bodyEl, null);
  x.renderEvent(ptext('s4', 0, 'Hello'), box);
  assert.strictEqual(msgs(box).length, 1, '出现正文后建气泡');
  assert.strictEqual(x.state.piStream.blocks[0].buf, '\n\nHello');
  x.renderEvent(asst('r4', [piblock({ type: 'text', id: 'r4-text-0', text: '\n\nHello' }, 's4', 0)]), box);
  assert.strictEqual(msgs(box).length, 1);
  assert(bubbleOf(msgs(box)[0]).textContent.includes('Hello'));

  const box2 = freshBox();
  x.renderEvent(pstart('s5'), box2);
  x.renderEvent(ptext('s5', 0, '\n\n'), box2);
  x.renderEvent(pthink('s5', 1, '   '), box2);
  assert.strictEqual(msgs(box2).length, 0, '纯空白 thinking 也不建块');
  x.renderEvent(pdone('s5'), box2);
  assert.strictEqual(msgs(box2).length, 0);
  assert.strictEqual(x.state.piStream, null);
});

test('pi_stream_discard 清理失败 attempt 的 live 块（含 thinking 消息壳）', () => {
  const box = freshBox();
  x.renderEvent(pstart('s6'), box);
  x.renderEvent(ptext('s6', 0, '半截'), box);
  assert.strictEqual(msgs(box).length, 1);
  x.renderEvent(pdiscard('s6'), box);
  assert.strictEqual(msgs(box).length, 0, 'text discard 应移除气泡');
  assert.strictEqual(x.state.piStream, null);

  const box2 = freshBox();
  x.renderEvent(pstart('s7'), box2);
  x.renderEvent(pthink('s7', 0, '思考中'), box2);
  assert.strictEqual(msgs(box2).length, 1);
  x.renderEvent(pdiscard('s7'), box2);
  assert.strictEqual(msgs(box2).length, 0, 'thinking discard 不应留下空消息壳');
  assert.strictEqual(x.state.piStream, null);
});

test('liveFinalizeAll（turn_end/中断）固化未替换的 partial', () => {
  const box = freshBox();
  x.renderEvent(pstart('s8'), box);
  x.renderEvent(pthink('s8', 0, '思考中'), box);
  x.liveFinalizeAll();
  assert.strictEqual(x.state.piStream, null, '兜底后清空 piStream');
  const th = box.querySelector('details.thinking-block');
  assert(th, 'partial thinking 保留');
  assert(th.textContent.includes('思考中'), 'partial 内容已同步绘制');
  assert.strictEqual(streamingCount(box), 0, '固化后去掉流式光标');
});

test('新流开始时旧 live 块被固化；complete 只清匹配的 streamID', () => {
  const box = freshBox();
  x.renderEvent(pstart('s10'), box);
  x.renderEvent(ptext('s10', 0, '旧'), box);
  x.renderEvent(pstart('s11'), box);
  assert.strictEqual(x.state.piStream.id, 's11');
  assert.strictEqual(box.querySelectorAll('.pi-stream-seg.streaming').length, 0, '旧流的流式段被固化');
  x.renderEvent(ptext('s11', 0, '新'), box);
  assert.strictEqual(msgs(box).length, 2, '新流新起气泡');
  x.renderEvent(pdone('s10'), box);
  assert.strictEqual(x.state.piStream && x.state.piStream.id, 's11', '旧 streamID 的 complete 不得清掉新流');
  x.renderEvent(pdone('s11'), box);
  assert.strictEqual(x.state.piStream, null);
});

test('正文收尾后工具卡/工具结果仍挂进同一 assistant 消息', () => {
  const box = freshBox();
  x.renderEvent(pstart('s9'), box);
  x.renderEvent(ptext('s9', 0, '先看'), box);
  x.renderEvent(asst('r9', [piblock({ type: 'text', id: 'r9-text-0', text: '先看' }, 's9', 0)]), box);
  x.renderEvent(asst('r9', [{ type: 'tool_use', id: 'call_1', name: 'Read', input: { file_path: '/tmp/x' } }]), box);
  x.renderEvent(ev({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: [{ type: 'text', text: 'ok' }] }] },
  }), box);
  x.renderEvent(pdone('s9'), box);
  assert.strictEqual(msgs(box).length, 1, '工具卡留在同一条 assistant 消息里');
  assert.strictEqual(box.querySelectorAll('details.tool-block[data-tool="Read"]').length, 1);
  assert(box.querySelector('details.tool-block[data-tool="Read"] .tool-result'), '工具结果挂进工具卡');
  assert(bubbleOf(msgs(box)[0]).textContent.includes('先看'), '正文仍在');
  assert.strictEqual(x.state.piStream, null);
});

test('无 streaming 元数据的完整块照常渲染（回放/旧路径）', () => {
  const box = freshBox();
  x.renderEvent(asst('hist', [{ type: 'text', id: 'h-text-0', text: '历史回复' }]), box);
  assert.strictEqual(msgs(box).length, 1);
  assert(bubbleOf(msgs(box)[0]).textContent.includes('历史回复'));
  assert.strictEqual(x.state.piStream, null);
});

test('piIsStreamControlEvent 只认 Pi 瞬态事件', () => {
  assert.strictEqual(x.piIsStreamControlEvent(pstart('a')), true);
  assert.strictEqual(x.piIsStreamControlEvent(ptext('a', 0, 'x')), true);
  assert.strictEqual(x.piIsStreamControlEvent(pthink('a', 0, 'x')), true);
  assert.strictEqual(x.piIsStreamControlEvent(pdone('a')), true);
  assert.strictEqual(x.piIsStreamControlEvent(pdiscard('a')), true);
  assert.strictEqual(x.piIsStreamControlEvent(asst('m', [])), false);
  assert.strictEqual(x.piIsStreamControlEvent(ev({ type: 'oc_text_delta', delta: 'x' })), false);
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log('  ok  ' + t.name);
    } catch (e) {
      failed++;
      console.log('  FAIL ' + t.name + '  →  ' + (e && e.message));
    }
  }
  console.log('pi_streaming: ' + (tests.length - failed) + '/' + tests.length + ' 通过');
  if (failed) process.exit(1);
})();
