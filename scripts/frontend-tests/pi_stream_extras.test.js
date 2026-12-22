// Pi 工具链 / 状态 / 摘要的实时 DOM 契约：
//   - toolcall_start/delta 占位卡在完整 tool_use 到达时就地替换；
//   - tool_execution_update 部分输出挂进工具卡 .tool-live-out，最终结果到达清掉；
//   - 进度先于卡片到达时缓存并在建卡后补上；
//   - 失败/中断 discard 清掉 pending 卡和映射；
//   - retry / compaction 状态行与 durable pi_summary 摘要块；
//   - 群聊成员流式草稿拼接（groupLiveRender）。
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
const BOARD_MSG_LABELS_LINE = src.match(/const BOARD_MSG_LABELS = .*;/)[0];

const setup = `
${grabConst('LIVE_PAINT_MIN_MS')}
const state = {
  live: null, piStream: null, piToolOut: {},
  ocBubble: null, ocPartID: '', ocBuf: '',
  toolBlocks: {}, toolTimers: {}, agentToolMeta: {}, subagentCards: {},
  current: { id: 's1' }, renderingHistory: false,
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
function renderInfoflowEventTask(){ return false; }
function renderInfoflowMessage(){ return false; }
function appendUserContent(bubble, text){ bubble.textContent = text || ''; }
function a2aSendInfo(){ return null; }
function codeModeOf(){ return null; }
function cmApplyResult(){}
function markPeerSendFailed(){}
function buildToolView(){ return false; }
function renderSubagentEvent(){}
function updateStatusUI(){}
function applySession(){}
function goalToast(){}
function setErrorBanner(){}
function wsRefreshStatus(){}
function flushPending(){}
function refreshCurrentStatus(){}
${grabFn('addMsg')}
${grabFn('wrapInMsg')}
${grabFn('liveFinalizeBlock')}
${grabFn('livePaint')}
${grabFn('liveSchedulePaint')}
${grabFn('liveTake')}
${grabFn('liveFinalizeAll')}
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
${grabFn('renderPiToolPrepare')}
${grabFn('renderPiToolPrepareDelta')}
${grabFn('applyPiToolOut')}
${grabFn('renderPiToolProgress')}
${grabFn('piNoteLine')}
${grabFn('piRemoveNote')}
${grabFn('piReasonLabel')}
${grabFn('renderPiRetryStart')}
${grabFn('renderPiRetryEnd')}
${grabFn('renderPiCompactionStart')}
${grabFn('renderPiCompactionEnd')}
${grabFn('renderPiSummary')}
${grabFn('piTakeLiveBlock')}
${grabFn('piFinalizeTextLiveBlock')}
${grabFn('piStreamComplete')}
${grabFn('piStreamDiscard')}
${grabFn('groupLiveRender')}
${grabFn('toolSummary')}
${grabFn('renderToolUse')}
${grabFn('toolResultText')}
${grabFn('renderToolResult')}
${BOARD_MSG_LABELS_LINE}
${grabFn('boardMsgParse')}
${grabFn('renderEvent')}
window.__x = {
  state, renderEvent, applyPiToolOut, groupLiveRender, piIsStreamControlEvent,
  piStreamDiscardAll,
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
const asst = (msgID, blocks) => ev({ type: 'assistant', message: { id: msgID, role: 'assistant', content: blocks } });
const toolRes = (callId, text) => ev({
  type: 'user',
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: callId, content: [{ type: 'text', text }] }] },
});
function freshBox() {
  x.piStreamDiscardAll();
  x.state.live = null;
  x.state.ocBubble = null; x.state.ocPartID = ''; x.state.ocBuf = '';
  x.state.toolBlocks = {};
  for (const id of Object.keys(x.state.toolTimers || {})) {
    try { clearInterval(x.state.toolTimers[id].timer); } catch (_) {}
  }
  x.state.toolTimers = {};
  const box = doc.createElement('div');
  doc.getElementById('messages').appendChild(box);
  return box;
}

test('CSS：进度输出 / 摘要 / 状态行样式存在', () => {
  assert(/\.tool-body \.tool-live-out\b/.test(css));
  assert(/\.pi-summary\b/.test(css) && /\.pi-summary-body\b/.test(css));
  assert(/\.pi-status-line\b/.test(css));
});

test('toolcall_start/delta 占位卡在完整 tool_use 到达时原地替换', () => {
  const box = freshBox();
  x.renderEvent(ev({ type: 'pi_stream_start', streamID: 's1' }), box);
  x.renderEvent(ev({ type: 'pi_text_delta', streamID: 's1', index: 0, delta: '查一下' }), box);
  x.renderEvent(ev({ type: 'pi_tool_prepare', streamID: 's1', index: 1, id: 'call_1', name: 'bash' }), box);
  const pending = box.querySelector('details.pi-tool-pending');
  assert(pending, '应出现 pending 工具卡');
  assert.strictEqual(pending.querySelector('.tool-name').textContent, 'bash');
  assert(pending.querySelector('.tool-summary-text').textContent.includes('生成参数中'));
  assert.strictEqual(x.state.toolBlocks.call_1, pending);
  x.renderEvent(ev({ type: 'pi_tool_prepare_delta', streamID: 's1', index: 1, delta: '{"command":' }), box);
  x.renderEvent(ev({ type: 'pi_tool_prepare_delta', streamID: 's1', index: 1, delta: '"ls"}' }), box);
  assert.strictEqual(pending.querySelector('.pi-tool-args').textContent, '{"command":"ls"}');

  x.renderEvent(asst('r1', [{ type: 'text', id: 'r1-text-0', text: '查一下', pi_stream_id: 's1', pi_index: 0 }]), box);
  x.renderEvent(asst('r1', [{ type: 'tool_use', id: 'call_1', name: 'bash', input: { command: 'ls' }, pi_stream_id: 's1', pi_index: 1 }]), box);
  assert.strictEqual(box.querySelectorAll('details.pi-tool-pending').length, 0, 'pending 卡应被替换');
  const cards = box.querySelectorAll('details.tool-block');
  assert.strictEqual(cards.length, 1, '只应有一张正式工具卡');
  assert.notStrictEqual(cards[0], pending);
  assert.strictEqual(x.state.toolBlocks.call_1, cards[0]);
  assert(cards[0].querySelector('.tool-name').textContent === 'bash');
  assert(cards[0].querySelector('.tool-body').textContent.includes('"command": "ls"'));
  assert.strictEqual(box.querySelectorAll('.msg-assistant').length, 1, '工具卡与正文在同一消息气泡');
  x.renderEvent(ev({ type: 'pi_stream_complete', streamID: 's1' }), box);
  assert.strictEqual(x.state.piStream, null);
  clearInterval(x.state.toolTimers.call_1.timer);
});

test('pi_stream_discard 清掉 pending 卡、映射与空消息壳', () => {
  const box = freshBox();
  x.renderEvent(ev({ type: 'pi_stream_start', streamID: 's2' }), box);
  x.renderEvent(ev({ type: 'pi_tool_prepare', streamID: 's2', index: 0, id: 'call_2', name: 'read' }), box);
  assert.strictEqual(box.querySelectorAll('details.pi-tool-pending').length, 1);
  assert.strictEqual(box.querySelectorAll('.msg-assistant').length, 1);
  x.renderEvent(ev({ type: 'pi_stream_discard', streamID: 's2' }), box);
  assert.strictEqual(box.querySelectorAll('details.pi-tool-pending').length, 0);
  assert.strictEqual(box.querySelectorAll('.msg-assistant').length, 0, '空消息壳应一并移除');
  assert.strictEqual(x.state.toolBlocks.call_2, undefined);
  assert.strictEqual(x.state.piStream, null);
});

test('tool_execution_update 部分输出更新同一卡片，tool_result 到达清掉 live 输出', () => {
  const box = freshBox();
  x.renderEvent(asst('r3', [{ type: 'tool_use', id: 'call_3', name: 'bash', input: { command: 'sleep' } }]), box);
  const card = box.querySelector('details.tool-block');
  assert(card === x.state.toolBlocks.call_3);
  x.renderEvent(ev({ type: 'pi_tool_progress', toolCallId: 'call_3', toolName: 'bash', output: 'line1\n' }), box);
  assert.strictEqual(card.querySelector('.tool-live-out').textContent, 'line1\n');
  x.renderEvent(ev({ type: 'pi_tool_progress', toolCallId: 'call_3', toolName: 'bash', output: 'line1\nline2\n' }), box);
  assert.strictEqual(card.querySelectorAll('.tool-live-out').length, 1);
  assert.strictEqual(card.querySelector('.tool-live-out').textContent, 'line1\nline2\n');

  x.renderEvent(toolRes('call_3', 'done\n'), box);
  assert.strictEqual(card.querySelector('.tool-live-out'), null, '最终结果应移除 live 输出块');
  assert(card.querySelector('.tool-result'), '最终结果应挂进工具卡');
  assert(card.classList.contains('tool-done'));
  assert.strictEqual(x.state.piToolOut.call_3, undefined);
});

test('进度先于工具卡到达时缓存并在建卡后补上', () => {
  const box = freshBox();
  x.renderEvent(ev({ type: 'pi_tool_progress', toolCallId: 'call_4', toolName: 'bash', output: 'early\n' }), box);
  assert.strictEqual(x.state.piToolOut.call_4, 'early\n');
  x.renderEvent(asst('r4', [{ type: 'tool_use', id: 'call_4', name: 'bash', input: { command: 'echo' } }]), box);
  const card = box.querySelector('details.tool-block');
  assert(card.querySelector('.tool-live-out'));
  assert.strictEqual(card.querySelector('.tool-live-out').textContent, 'early\n');
  assert.strictEqual(x.state.piToolOut.call_4, undefined);
  clearInterval(x.state.toolTimers.call_4.timer);
});

test('retry / compaction 状态行与 pi_summary 摘要块', () => {
  const box = freshBox();
  x.renderEvent(ev({ type: 'pi_retry_start', scope: 'turn', attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: '529 overloaded' }), box);
  let line = box.querySelector('.pi-status-line[data-pi-status="retry"]');
  assert(line, '应出现重试状态行');
  assert(line.textContent.includes('重试') && line.textContent.includes('529 overloaded'));
  assert(line.textContent.includes('1/3'));
  assert(line.textContent.includes('2 秒'));
  x.renderEvent(ev({ type: 'pi_retry_end', success: true, attempt: 2 }), box);
  assert(line.textContent.includes('重试成功') && line.classList.contains('pi-status-ok'));
  x.renderEvent(ev({ type: 'pi_retry_start', scope: 'summary', attempt: 1, maxAttempts: 2, delayMs: 1000, errorMessage: 'terminated' }), box);
  assert(line.textContent.includes('摘要生成'));
  x.renderEvent(ev({ type: 'pi_retry_end', success: false, attempt: 1, finalError: 'give up' }), box);
  assert(line.textContent.includes('重试失败') && line.textContent.includes('give up') && line.classList.contains('pi-status-err'));

  x.renderEvent(ev({ type: 'pi_compaction_start', reason: 'threshold' }), box);
  let cline = box.querySelector('.pi-status-line[data-pi-status="compaction"]');
  assert(cline && cline.textContent.includes('正在压缩上下文'));
  x.renderEvent(ev({ type: 'pi_compaction_end', reason: 'threshold', ok: true }), box);
  assert.strictEqual(box.querySelector('.pi-status-line[data-pi-status="compaction"]'), null, '成功结束应移除状态行');

  x.renderEvent(ev({ type: 'pi_summary', subtype: 'compaction', summary: '早期讨论摘要', tokensBefore: 42000, reason: 'threshold' }), box);
  const sum = box.querySelector('details.pi-summary');
  assert(sum, '应出现摘要块');
  assert(sum.querySelector('summary').textContent.includes('上下文摘要'));
  assert(sum.querySelector('summary').textContent.includes('tokens'));
  assert(sum.querySelector('.pi-summary-body').textContent.includes('早期讨论摘要'));
  x.renderEvent(ev({ type: 'pi_summary', subtype: 'branch_summary', summary: '旁支摘要' }), box);
  const sums = box.querySelectorAll('details.pi-summary');
  assert.strictEqual(sums.length, 2);
  assert(sums[1].querySelector('summary').textContent.includes('分支摘要'));

  x.renderEvent(ev({ type: 'pi_compaction_start', reason: 'manual' }), box);
  x.renderEvent(ev({ type: 'pi_compaction_end', reason: 'manual', ok: false, errorMessage: 'summary failed' }), box);
  cline = box.querySelector('.pi-status-line[data-pi-status="compaction"]');
  assert(cline && cline.textContent.includes('失败') && cline.textContent.includes('summary failed'));
});

test('piIsStreamControlEvent 覆盖新增瞬态事件但放过 pi_summary', () => {
  for (const type of ['pi_tool_prepare', 'pi_tool_prepare_delta', 'pi_tool_progress', 'pi_retry_start', 'pi_retry_end', 'pi_compaction_start', 'pi_compaction_end']) {
    assert.strictEqual(x.piIsStreamControlEvent(ev({ type })), true, type);
  }
  assert.strictEqual(x.piIsStreamControlEvent(ev({ type: 'pi_summary' })), false);
  assert.strictEqual(x.piIsStreamControlEvent(asst('m', [])), false);
});

test('groupLiveRender 拼接已完成块与流式草稿', () => {
  const bubble = doc.createElement('div');
  const live = { bubble, buf: '已完成', partials: {}, partialOrder: [] };
  x.groupLiveRender(live);
  assert.strictEqual(bubble.textContent, '已完成');
  live.partials = { 's1:0': '流式' }; live.partialOrder = ['s1:0'];
  x.groupLiveRender(live);
  assert.strictEqual(bubble.textContent, '已完成\n\n流式');
  live.partials['s1:1'] = '第二段'; live.partialOrder.push('s1:1');
  x.groupLiveRender(live);
  assert.strictEqual(bubble.textContent, '已完成\n\n流式\n\n第二段');
  delete live.partials['s1:0']; live.partialOrder = live.partialOrder.filter((k) => k !== 's1:0');
  x.groupLiveRender(live);
  assert.strictEqual(bubble.textContent, '已完成\n\n第二段');
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try { await t.fn(); console.log('  ok  ' + t.name); }
    catch (e) { failed++; console.log('  FAIL ' + t.name + '  →  ' + (e && e.message)); }
  }
  console.log('pi_stream_extras: ' + (tests.length - failed) + '/' + tests.length + ' 通过');
  process.exit(failed ? 1 : 0);
})();
