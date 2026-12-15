// P0 before/after benchmark: drives the real app in headless Chrome via CDP.
// Usage: node bench.mjs <baseUrl> <cdpPort> <profileDir> <outJson> <label>
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const [, , baseUrl, cdpPortArg, profileDir, outJson, label] = process.argv;
const cdpPort = Number(cdpPortArg);
const streamN = Number(process.env.STREAM_N || 240);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.events = new Map(); }
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    const c = new CDP(ws);
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id && c.pending.has(m.id)) {
        const p = c.pending.get(m.id); c.pending.delete(m.id);
        if (m.error) p.reject(new Error(m.method + ': ' + JSON.stringify(m.error)));
        else p.resolve(m.result);
      } else if (m.method) {
        const arr = c.events.get(m.method) || [];
        arr.forEach((fn) => { try { fn(m.params); } catch (_) {} });
      }
    };
    return c;
  }
  on(method, fn) {
    const arr = this.events.get(method) || [];
    arr.push(fn); this.events.set(method, arr);
  }
  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { try { this.ws.close(); } catch (_) {} }
}

async function waitHttp(url, tries = 150) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url); if (r.ok) return; } catch (_) {}
    await sleep(100);
  }
  throw new Error('not ready: ' + url);
}

async function evaluate(cdp, expression) {
  const r = await cdp.send('Runtime.evaluate', {
    expression, awaitPromise: true, returnByValue: true, allowUnsafeEvalBlockedByCSP: false,
  });
  if (r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new Error('page exception: ' + (d.exception && d.exception.description || d.text));
  }
  return r.result && r.result.value;
}

async function metrics(cdp) {
  const r = await cdp.send('Performance.getMetrics');
  const out = {};
  for (const m of r.metrics) out[m.name] = m.value;
  return out;
}

function delta(after, before, names) {
  const out = {};
  for (const n of names) out[n] = Math.round(((after[n] || 0) - (before[n] || 0)) * 1000) / 1000;
  return out;
}

const chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--disable-background-networking', '--disable-component-update', '--disable-sync',
  '--disable-extensions', '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
  '--enable-precise-memory-info', '--js-flags=--expose-gc',
  '--force-device-scale-factor=1', '--window-size=1440,900',
  `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profileDir}`,
  'about:blank',
], { stdio: 'ignore' });

let cdp = null;
let result = { label, baseUrl, errors: [], ok: false };
try {
  await waitHttp(`http://127.0.0.1:${cdpPort}/json/version`);
  let created;
  try {
    created = await fetch(`http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent('about:blank')}`, { method: 'PUT' }).then((r) => r.json());
  } catch (_) {
    created = await fetch(`http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent('about:blank')}`).then((r) => r.json());
  }
  cdp = await CDP.connect(created.webSocketDebuggerUrl);
  cdp.on('Runtime.exceptionThrown', (p) => {
    const d = p.exceptionDetails || {};
    result.errors.push(String((d.exception && d.exception.description) || d.text || 'exception'));
  });
  cdp.on('Runtime.consoleAPICalled', (p) => {
    if (p.type === 'error') {
      const text = (p.args || []).map((a) => a.value || a.description || '').join(' ');
      if (text) result.errors.push('console.error: ' + text.slice(0, 300));
    }
  });
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Performance.enable');
  await cdp.send('HeapProfiler.enable');

  await cdp.send('Page.navigate', { url: baseUrl });
  await evaluate(cdp, `new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      if (document.readyState === 'complete' && typeof state !== 'undefined' && state.clis && state.clis.length && document.querySelector('#messages')) return resolve(true);
      if (Date.now() - t0 > 20000) return reject(new Error('app boot timeout'));
      setTimeout(tick, 100);
    };
    tick();
  })`);
  await sleep(1200);

  result.features = await evaluate(cdp, `({
    clearMessageBox: typeof clearMessageBox,
    inlineImageData: typeof inlineImageData,
    shrinkInlineImage: typeof shrinkInlineImage,
    livePaintThrottle: (typeof LIVE_PAINT_MIN_MS === 'number' ? LIVE_PAINT_MIN_MS : null),
    markedHighlight: (typeof marked !== 'undefined' && marked.defaults ? ('highlight' in marked.defaults) : null),
  })`);

  await cdp.send('HeapProfiler.collectGarbage');
  result.baseline = await evaluate(cdp, `({
    heap: performance.memory ? performance.memory.usedJSHeapSize : null,
    nodes: document.getElementsByTagName('*').length,
    sessions: (typeof state !== 'undefined' && state.sessions) ? state.sessions.length : -1,
  })`);

  // ---- streaming ----
  const m0 = await metrics(cdp);
  result.stream = await evaluate(cdp, `(async () => {
    window.alert = () => {}; window.confirm = () => true;
    try { if (state.es) state.es.close(); } catch (_) {}
    try { if (state.boardEs) state.boardEs.close(); } catch (_) {}
    try { if (state.workerCardsEs) state.workerCardsEs.close(); } catch (_) {}
    try { window.loadSessions = async () => {}; } catch (_) {}
    try { window.refreshProfiles = async () => {}; } catch (_) {}
    const box = document.getElementById('messages');
    if (typeof clearMessageBox === 'function') clearMessageBox(box); else box.innerHTML = '';
    state.current = { id: 'bench', name: 'bench', cwd: '/tmp', engine: 'claude', cli: 'claude', provider: 'test' };
    state.nearBottom = false;
    state.live = null;

    const parseOrig = marked.parse.bind(marked);
    let parseCalls = 0;
    marked.parse = (...args) => { parseCalls++; return parseOrig(...args); };
    let hlCalls = 0;
    const hlOrig = hljs.highlight.bind(hljs);
    hljs.highlight = (...args) => { hlCalls++; return hlOrig(...args); };

    const bubble = addMsg('msg-assistant', 'agent', box, Date.now());
    const b = { kind: 'text', el: bubble.parentElement, bodyEl: bubble, buf: '', done: false, taken: false, raf: null };
    livePush(b);
    const chunk = '流式压测段落：**加粗**、\\u0060inline\\u0060、列表\\n\\n- item one\\n- item two\\n\\n';
    const code = '\\u0060\\u0060\\u0060js\\n' + Array.from({ length: 20 }, (_, i) => 'const value' + i + ' = ' + (i * 7) + '; // p0-bench').join('\\n') + '\\n\\u0060\\u0060\\u0060\\n\\n';
    const heap = () => (performance.memory ? performance.memory.usedJSHeapSize : 0);
    const samples = [];
    const timer = setInterval(() => samples.push(heap()), 200);
    const t0 = performance.now();
    for (let i = 0; i < ${streamN}; i++) {
      b.buf += chunk + (i % 6 === 0 ? code : '');
      liveSchedulePaint(b);
      await new Promise((r) => setTimeout(r, 16));
    }
    b.buf += '\\n\\nEND-MARKER';
    liveFinalizeBlock(b);
    clearInterval(timer);
    const t1 = performance.now();
    marked.parse = parseOrig;
    hljs.highlight = hlOrig;
    return {
      wallMs: Math.round(t1 - t0),
      bufBytes: b.buf.length,
      parseCalls,
      highlightCalls: hlCalls,
      heapStart: samples[0] || 0,
      heapMax: Math.max(...samples, heap()),
      finalHasMarker: bubble.textContent.includes('END-MARKER'),
      finalHtmlBytes: bubble.innerHTML.length,
      finalCodeBlocks: bubble.querySelectorAll('pre').length,
      finalStreaming: bubble.classList.contains('streaming'),
      msgNodes: box.querySelectorAll('.msg').length,
      domNodes: box.querySelectorAll('*').length,
    };
  })()`);
  const m1 = await metrics(cdp);
  result.stream.cpu = delta(m1, m0, ['TaskDuration', 'ScriptDuration', 'LayoutDuration', 'RecalcStyleDuration']);
  await cdp.send('HeapProfiler.collectGarbage');
  result.stream.heapAfterGC = await evaluate(cdp, `(performance.memory ? performance.memory.usedJSHeapSize : null)`);

  // ---- artifacts ----
  result.artifacts = await evaluate(cdp, `(async () => {
    const box = document.getElementById('messages');
    if (typeof clearMessageBox === 'function') clearMessageBox(box); else box.innerHTML = '';
    const htmlWraps = [];
    for (let i = 0; i < 3; i++) {
      const holder = document.createElement('div');
      holder.innerHTML = md('\\u0060\\u0060\\u0060html\\n<h1>P0 bench ' + i + '</h1><script>window.__p0FrameRuns=(window.__p0FrameRuns||0)+1<\\/script>\\n\\u0060\\u0060\\u0060');
      box.appendChild(holder);
      const wrap = holder.querySelector('.code-block-artifact');
      htmlWraps.push(wrap);
      mountHtmlFrame(wrap);
    }
    const mWraps = [];
    for (let i = 0; i < 2; i++) {
      const holder = document.createElement('div');
      holder.innerHTML = md('\\u0060\\u0060\\u0060mermaid\\ngraph TD; A' + i + '[Start] --> B' + i + '[P0];\\n\\u0060\\u0060\\u0060');
      box.appendChild(holder);
      const wrap = holder.querySelector('.code-block-mermaid');
      mWraps.push(wrap);
      mountMermaid(wrap);
    }
    const t0 = performance.now();
    for (let i = 0; i < 200; i++) {
      if (htmlFrames.size >= 3 && mermaidMounted.size >= 2) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const frame = box.querySelector('iframe');
    const before = {
      htmlFrames: htmlFrames.size,
      mermaidMounted: mermaidMounted.size,
      iframes: box.querySelectorAll('iframe').length,
      mermaidSvg: box.querySelectorAll('.mermaid-frame-box svg').length,
      renderedWraps: box.querySelectorAll('.code-block-artifact.rendered, .code-block-mermaid.rendered').length,
      mountedMs: Math.round(performance.now() - t0),
    };
    if (typeof clearMessageBox === 'function') clearMessageBox(box); else box.innerHTML = '';
    const after = {
      htmlFrames: htmlFrames.size,
      mermaidMounted: mermaidMounted.size,
      iframes: box.querySelectorAll('iframe').length,
      frameConnected: !!(frame && frame.isConnected),
      frameSrcdocLen: frame ? (frame.srcdoc || '').length : -1,
      renderedWraps: (typeof clearMessageBox === 'function') ? 0 : -1,
    };
    return { before, after, hasClear: typeof clearMessageBox === 'function' };
  })()`);
  await cdp.send('HeapProfiler.collectGarbage');
  result.artifacts.heapAfterGC = await evaluate(cdp, `(performance.memory ? performance.memory.usedJSHeapSize : null)`);

  // ---- infoflow raw text ----
  result.infoflow = await evaluate(cdp, `(() => {
    const box = document.createElement('div');
    document.body.appendChild(box);
    const payload = 'X'.repeat(20000);
    const text = '[EVENT_TASK]\\n[EVENT_METADATA]\\ntask_id: p0bench12345\\nsubscription_type: infoflow:calendar:meeting:end_v1\\n[/EVENT_METADATA]\\n[SOURCE_EVENT]\\n' + payload;
    renderInfoflowEventTask({ source: 'infoflow', text }, box, new Date().toISOString());
    const raw = box.querySelector('.if-raw');
    const pre = raw.querySelector('pre');
    const before = pre.textContent.length;
    raw.querySelector('summary').click();
    raw.open = true;
    raw.dispatchEvent(new Event('toggle'));
    const after = pre.textContent.length;
    const nodes = box.querySelectorAll('*').length;
    box.remove();
    return { before, after, textBytes: text.length, nodes };
  })()`);

  // ---- image shrink ----
  result.image = await evaluate(cdp, `(async () => {
    const box = document.getElementById('messages');
    if (typeof clearMessageBox === 'function') clearMessageBox(box); else box.innerHTML = '';
    state.current = { id: 'bench', name: 'bench', cwd: '/tmp', engine: 'claude', cli: 'claude', provider: 'test' };
    state.attached = []; state.drafts = {};
    const canvas = document.createElement('canvas');
    canvas.width = 3200; canvas.height = 2200;
    const ctx = canvas.getContext('2d');
    const im = ctx.createImageData(canvas.width, canvas.height);
    for (let i = 0; i < im.data.length; i += 4) {
      const v = (Math.random() * 255) | 0;
      im.data[i] = v; im.data[i + 1] = (v * 3) & 255; im.data[i + 2] = (v * 7) & 255; im.data[i + 3] = 255;
    }
    ctx.putImageData(im, 0, 0);
    ctx.fillStyle = '#fff'; ctx.font = '64px sans-serif'; ctx.fillText('AgentDeck P0', 100, 150);
    let blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.9));
    if (blob && blob.size > 9.5 * 1024 * 1024) blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.6));
    if (!blob) return { error: 'toBlob failed' };
    const file = new File([blob], 'bench.jpg', { type: 'image/jpeg' });
    const t0 = performance.now();
    await attachFiles([file]);
    const t1 = performance.now();
    const att = state.attached[0];
    if (!att) return { error: 'attach failed', fileBytes: file.size };
    const dim = await new Promise((res) => {
      const im2 = new Image();
      im2.onload = () => res([im2.naturalWidth, im2.naturalHeight]);
      im2.onerror = () => res([0, 0]);
      im2.src = 'data:' + att.media_type + ';base64,' + att.data;
    });
    const out = {
      fileBytes: file.size,
      storedBase64Bytes: att.data.length,
      mediaType: att.media_type,
      dim,
      ms: Math.round(t1 - t0),
      hasInline: typeof inlineImageData === 'function',
    };
    state.attached = []; if (state.drafts.bench) state.drafts.bench.attachments = [];
    if (typeof renderAttachedThumbs === 'function') renderAttachedThumbs();
    return out;
  })()`);

  result.ok = true;
} catch (e) {
  result.fatal = String((e && e.stack) || e);
} finally {
  if (cdp) cdp.close();
  try { chrome.kill('SIGKILL'); } catch (_) {}
  fs.writeFileSync(outJson, JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ label, ok: result.ok, fatal: result.fatal || null, errors: result.errors.slice(0, 5) }, null, 2));
  process.exit(result.ok ? 0 : 1);
}
