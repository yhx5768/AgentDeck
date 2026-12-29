// 产物查看壳卡片面板的留言上下文回归测试。
//
// 需求：从产物查看页右侧卡片面板发消息时，消息上下文除了卡片信息，还要带上
// 当前产物的信息（标题 / ID / 类型 / 链接），否则同一张卡挂多个产物时分不清
// 用户说的是哪一个。产物链接不能带 ?token=。
//
// 这里从 Go 源码里摘出真实的 artifactViewerCardScript（不是抄一份），在 jsdom
// 里搭出查看壳的 #av-card + data-artifact-* 契约，点开发送往主 Agent，检查
// POST 出去的消息正文。
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { JSDOM } = require('jsdom');

const GO = path.resolve(__dirname, '../../internal/server/artifact_viewer.go');
const goSrc = fs.readFileSync(GO, 'utf8');
const marker = 'const artifactViewerCardScript = `';
const start = goSrc.indexOf(marker);
if (start < 0) throw new Error('找不到 artifactViewerCardScript');
const bodyStart = start + marker.length;
const bodyEnd = goSrc.indexOf('`', bodyStart);
if (bodyEnd < 0) throw new Error('artifactViewerCardScript 没有闭合反引号');
const cardScript = goSrc.slice(bodyStart, bodyEnd);

const ARTIFACT_ID = 'A-20261229-165745-f3be8457';
const ARTIFACT_URL = 'http://deck.local/api/agent-board/artifacts/' + ARTIFACT_ID;

const HTML = `<!doctype html><html><body>
  <header><a id="av-task" href="#" data-task-id="T-42" aria-controls="av-card" aria-expanded="false"></a></header>
  <aside class="av-card hidden" id="av-card" aria-label="卡片详情"
    data-artifact-id="${ARTIFACT_ID}"
    data-artifact-title="验收报告 A"
    data-artifact-kind="Markdown"
    data-artifact-filename="report-a.md"
    data-artifact-size="4 B"
    data-artifact-url="${ARTIFACT_URL}">
    <span id="avc-status"></span>
    <span id="avc-id"></span>
    <div id="avc-tabs"></div>
    <em id="avc-tab-count"></em>
    <div id="avc-overview"></div>
    <div id="avc-feed"></div>
    <div id="avc-filters"></div>
    <div id="avc-timeline"></div>
    <button id="avc-close" type="button">收起</button>
    <div id="avc-recipient"></div>
    <textarea id="avc-input"></textarea>
    <div id="avc-note"></div>
    <button id="avc-send" type="button">发送</button>
  </aside>
</body></html>`;

const dom = new JSDOM(HTML, {
  runScripts: 'outside-only',
  url: 'http://deck.local/api/agent-board/artifacts/' + ARTIFACT_ID + '?token=viewer-secret',
});
const w = dom.window;
const doc = w.document;

const requests = [];
w.fetch = function (url, opts) {
  const target = String(url);
  const method = (opts && opts.method) || 'GET';
  requests.push({ url: target, method, body: opts && opts.body ? String(opts.body) : '' });
  let payload = { ok: true };
  if (method === 'GET' && target.indexOf('/api/agent-board/tasks/T-42') === 0) {
    payload = {
      ok: true,
      task: {
        id: 'T-42',
        title: '产物验证',
        status: '进行中',
        project: 'cc-webui',
        worker: 'worker-1',
        session: 'sess-w',
        cwd: '/tmp/proj',
        last_event: '刚更新',
        report_file: 'report.md',
      },
    };
  } else if (method === 'GET' && target.indexOf('/api/sessions?lite=1') === 0) {
    payload = [{
      id: 'main-1',
      name: 'mainAgent',
      peer_name: 'mainAgent',
      main_agent: true,
      cwd: '/tmp/proj',
      updated_at: '2026-12-29T10:00:00Z',
    }];
  }
  return Promise.resolve({
    ok: true,
    status: 200,
    json: () => Promise.resolve(payload),
    text: () => Promise.resolve(''),
  });
};

w.CardPanel = {
  el: (tag, cls, text) => {
    const el = doc.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = String(text);
    return el;
  },
  escapeHtml: (s) => String(s),
  copyButton: () => doc.createElement('button'),
  taskPillClass: () => '',
  taskEvents: () => [],
  recipientRow: () => doc.createElement('div'),
  replyKeys: () => [],
  cardOverview: () => doc.createDocumentFragment(),
  renderTimeline: () => {},
  artifactViewURL: () => '',
  relativeTime: () => '',
};

w.eval(cardScript);

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

(async () => {
  doc.getElementById('av-task').click();
  await tick();
  const input = doc.getElementById('avc-input');
  input.value = '请看看这个产物';
  doc.getElementById('avc-send').click();
  await tick();
  await tick();

  const sent = requests.find((r) => r.method === 'POST' && r.url.indexOf('/api/sessions/main-1/messages') === 0);
  assert.ok(sent, '应 POST 到主 Agent 会话');
  const payload = JSON.parse(sent.body);
  const text = payload.text;
  assert.strictEqual(payload.board_task_id, 'T-42');
  assert.ok(text.startsWith('【来自产物查看页】\n'), '保留产物查看页来源标签');
  for (const want of [
    'task_id: T-42',
    '标题: 产物验证',
    '产物: 验收报告 A',
    '产物 ID: ' + ARTIFACT_ID,
    '产物类型: Markdown · report-a.md · 4 B',
    '产物链接: ' + ARTIFACT_URL,
    '---\n请看看这个产物',
  ]) {
    assert.ok(text.includes(want), '上下文缺少: ' + want + '\n实际:\n' + text);
  }
  assert.strictEqual(text.includes('token='), false, '产物链接/上下文不能带 token');
  assert.ok(requests.some((r) => r.method === 'POST' && r.url.indexOf('/api/agent-board/tasks/T-42/events') === 0),
    '发送成功后应追加时间线用户消息');

  doc.getElementById('avc-close').onclick();
  dom.window.close();
  console.log('artifact_viewer_context.test.js: ok');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
