// P0 内存优化的回归测试。
//
// 四个契约：
//   1) 流式 Markdown 重绘必须节流（120ms），收尾时同步补最后一帧；
//   2) 清空消息区必须主动 unmount 已渲染的 Mermaid / HTML artifact，
//      不能只把 DOM 摘掉、把引用留在全局 Set 里；
//   3) 附件图片入队前要缩到长边 2048px 的 WebP（GIF / 小图不动）；
//   4) 如流事件原文默认不灌进 DOM，第一次展开才加载。
//
// 局限：jsdom 没有真实 canvas / createImageBitmap，图片部分用桩验证
// 「缩放 + 转码 + 回落」的分支；真实压缩效果由测试服务 + headless Chrome
// 的 P0 基准脚本对比验证。
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { JSDOM } = require('jsdom');
const { grabFn } = require('./pa_harness');

const WEB = path.resolve(__dirname, '../../web');
const src = fs.readFileSync(path.join(WEB, 'app.js'), 'utf8');

function grabConst(name) {
  const m = src.match(new RegExp('const ' + name + ' = [^;]+;'));
  if (!m) throw new Error('找不到常量 ' + name);
  return m[0];
}
function grabLine(needle) {
  const i = src.indexOf(needle);
  if (i < 0) throw new Error('找不到: ' + needle);
  return src.slice(i, src.indexOf('\n', i)).trim();
}

const dom = new JSDOM('<!doctype html><html><body><div id="messages"></div></body></html>',
  { runScripts: 'outside-only', pretendToBeVisual: true });
const w = dom.window;
const doc = w.document;

const setup = `
const $ = (s) => document.querySelector(s);
const state = { live: null };
const mermaidMounted = new Set();
const htmlFrames = new Set();
let htmlFsReturn = null;
function exitHtmlFullscreen() { htmlFsReturn = null; }
function unmountMermaid(wrap) { wrap.__unmounted = true; mermaidMounted.delete(wrap); }
function unmountHtmlFrame(wrap) {
  wrap.__unmounted = true;
  wrap.querySelectorAll('iframe').forEach((f) => htmlFrames.delete(f));
  const box = wrap.querySelector('.html-frame-box');
  if (box) box.textContent = '';
}
function resetInfoflowGrouping(box) { if (box) box.__ifReset = true; }
function scrollBottom() {}
window.__mdCalls = 0;
function md(text) {
  window.__mdCalls++;
  const d = document.createElement('div');
  d.textContent = String(text || '');
  return '<p>' + d.innerHTML + '</p>';
}
function readAsDataURL(f) {
  return Promise.resolve('data:' + f.type + ';base64,' + 'A'.repeat(f.size || 100));
}
function stripDataURLPrefix(s) { const i = s.indexOf(','); return i >= 0 ? s.slice(i + 1) : s; }

${grabConst('LIVE_PAINT_MIN_MS')}
${grabConst('IMAGE_INLINE_EDGE')}
${grabConst('IMAGE_INLINE_QUALITY')}
${grabFn('livePush')}
${grabFn('livePaint')}
${grabFn('liveSchedulePaint')}
${grabFn('liveFinalizeBlock')}
${grabFn('teardownArtifactsIn')}
${grabFn('clearMessageBox')}
${grabFn('shrinkInlineImage')}
${grabFn('inlineImageData')}

// 图片桩：按 file.__w/__h 返回尺寸；canvas 的 toBlob 固定产出 200KB WebP。
window.createImageBitmap = async (f) => ({
  width: f.__w || 800,
  height: f.__h || 600,
  close() {},
});
const realCreateElement = document.createElement.bind(document);
document.createElement = (tag, ...rest) => {
  if (String(tag).toLowerCase() === 'canvas') {
    return {
      width: 0, height: 0,
      getContext: () => ({ drawImage() {} }),
      toBlob: (cb, type) => cb(new Blob([new Uint8Array(200000)], { type: type || 'image/webp' })),
    };
  }
  return realCreateElement(tag, ...rest);
};

window.__x = {
  state, mermaidMounted, htmlFrames,
  livePush, livePaint, liveSchedulePaint, liveFinalizeBlock, clearMessageBox,
  shrinkInlineImage, inlineImageData,
  setFullscreen(w) { htmlFsReturn = { wrap: w }; },
};
`;
w.eval(setup);
const X = w.__x;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failed = 0;
function check(name, cond, extra) {
  if (cond) console.log('  ok  ' + name);
  else { failed++; console.log('  FAIL ' + name + (extra ? '  →  ' + extra : '')); }
}

(async () => {
  console.log('P0 内存优化 · 流式重绘节流');
  {
    X.state.live = null;
    const bubble = doc.createElement('div');
    const block = { kind: 'text', el: doc.createElement('div'), bodyEl: bubble, buf: '', done: false, taken: false, raf: null };
    X.livePush(block);
    w.__mdCalls = 0;
    const t0 = Date.now();
    // 30 次 delta / ~300ms：不节流大约每 16ms 画一次（~18 次）；
    // 节流后 120ms 一次，应不超过 6 次。
    for (let i = 0; i < 30; i++) {
      block.buf += 'chunk-' + i + '\n';
      X.liveSchedulePaint(block);
      await sleep(10);
    }
    const during = w.__mdCalls;
    const elapsed = Date.now() - t0;
    X.liveFinalizeBlock(block);
    const after = w.__mdCalls;
    check('300ms 流式窗口内重绘 ≤ 6 次', during >= 1 && during <= 6, 'during=' + during + ' elapsed=' + elapsed);
    check('收尾同步补最后一帧', after === during + 1, 'during=' + during + ' after=' + after);
    check('收尾后没有挂起的 timer/rAF', !block.paintTimer && !block.raf, 'timer=' + !!block.paintTimer + ' raf=' + !!block.raf);
    check('最后一帧包含全部增量', bubble.textContent.includes('chunk-29'));
  }

  console.log('P0 内存优化 · 清空消息区主动拆 artifact');
  {
    const box = doc.getElementById('messages');
    const mWrap = doc.createElement('div');
    const mBox = doc.createElement('div');
    mBox.className = 'mermaid-frame-box';
    mWrap.appendChild(mBox);
    box.appendChild(mWrap);
    X.mermaidMounted.add(mWrap);

    const hWrap = doc.createElement('div');
    hWrap.className = 'code-block-artifact';
    const hBox = doc.createElement('div');
    hBox.className = 'html-frame-box';
    const frame = doc.createElement('iframe');
    hBox.appendChild(frame);
    hWrap.appendChild(hBox);
    box.appendChild(hWrap);
    X.htmlFrames.add(frame);

    // 已经脱离文档的旧 artifact 也要顺手回收。
    const gone = doc.createElement('div');
    X.mermaidMounted.add(gone);

    X.clearMessageBox(box);
    check('消息区清空', box.children.length === 0, 'children=' + box.children.length);
    check('Mermaid Set 清空', X.mermaidMounted.size === 0, 'size=' + X.mermaidMounted.size);
    check('iframe Set 清空', X.htmlFrames.size === 0, 'size=' + X.htmlFrames.size);
    check('Mermaid 走了 unmount', mWrap.__unmounted === true && gone.__unmounted === true);
    check('HTML artifact 走了 unmount', hWrap.__unmounted === true);
    check('如流分组状态重置', box.__ifReset === true);
  }

  console.log('P0 内存优化 · 附件图片缩图');
  {
    const big = { name: 'shot.jpg', type: 'image/jpeg', size: 5 * 1024 * 1024, __w: 4000, __h: 3000 };
    const out = await X.inlineImageData(big);
    check('大图转成 WebP', out.media_type === 'image/webp', out.media_type);
    check('base64 明显变小（< 400KB）', out.data.length < 400 * 1024, 'len=' + out.data.length);
    check('输出是裸 base64（无 data: 前缀）', !out.data.startsWith('data:'));

    const small = { name: 'small.png', type: 'image/png', size: 1200, __w: 800, __h: 600 };
    const keep = await X.inlineImageData(small);
    check('小图不转码', keep.media_type === 'image/png', keep.media_type);

    const gif = { name: 'a.gif', type: 'image/gif', size: 3000, __w: 400, __h: 300 };
    const keptGif = await X.shrinkInlineImage(gif);
    check('GIF 不转码（保留动画）', keptGif === gif);
  }

  console.log('p0_memory: ' + (failed ? '有失败' : '全部通过'));
  if (failed) process.exit(1);
})();
