/* 工作区面板的终端标签：xterm.js + 服务端 PTY（internal/server/terminal.go）。
 *
 * 资源按需加载：xterm.js 将近 300 KB，只有第一次开终端标签才把脚本和样式
 * 打进页面，常规对话的首屏不受影响。
 *
 * 输出走 SSE（/terminal/{tid}/stream，服务端带 ring buffer，重连会先补一段历史），
 * 输入走 POST。键盘输入串行排队发送——并发 POST 可能乱序，打快一点就会看到
 * 字符重排。窗口尺寸变化时 fit 一次再告诉 PTY 新行列数。
 *
 * 终端进程属于服务端：切标签、切会话、关面板都不杀它；关标签才 DELETE。
 * 页面刷新后前端用 /terminals 找回还活着的终端重新接上（见 workspace.js 的恢复逻辑）。
 */
'use strict';

const termRuntime = {
  loading: null,
  failed: '',
  tabs: new Map(), // tab.id -> { term, fit, es, ro, resizeTimer, inputQueue, disposed }
};

function termEnsureXterm() {
  if (window.Terminal) return Promise.resolve();
  if (termRuntime.loading) return termRuntime.loading;
  termRuntime.loading = new Promise((resolve, reject) => {
    const addCSS = () => {
      if (document.querySelector('link[href="/vendor/xterm.css"]')) return;
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = '/vendor/xterm.css';
      document.head.appendChild(link);
    };
    const loadScript = (src) => new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = () => res();
      s.onerror = () => rej(new Error('无法加载 ' + src));
      document.head.appendChild(s);
    });
    addCSS();
    loadScript('/vendor/xterm.js')
      .then(() => loadScript('/vendor/xterm-addon-fit.js'))
      .then(() => resolve())
      .catch((err) => {
        termRuntime.loading = null;
        termRuntime.failed = err.message || String(err);
        reject(err);
      });
  });
  return termRuntime.loading;
}

// termTheme 从宿主 CSS 变量取配色，跟随深浅主题；xterm 的颜色值必须是
// 具体色值，不能是 var()，所以这里读计算样式。
function termTheme() {
  const cs = getComputedStyle(document.documentElement);
  const v = (name, fallback) => (cs.getPropertyValue(name) || '').trim() || fallback;
  return {
    background: v('--bg', '#ffffff'),
    foreground: v('--fg', '#1f2328'),
    cursor: v('--fg', '#1f2328'),
    cursorAccent: v('--bg', '#ffffff'),
    selectionBackground: v('--bg3', '#eaeef2'),
    black: '#24292f',
    red: v('--red', '#cf222e'),
    green: v('--green', '#1a7f37'),
    yellow: '#9a6700',
    blue: v('--accent', '#0969da'),
    magenta: '#8250df',
    cyan: '#1b7c83',
    white: '#6e7781',
    brightBlack: '#57606a',
    brightRed: '#a40e26',
    brightGreen: '#2da44e',
    brightYellow: '#bf8700',
    brightBlue: '#218bff',
    brightMagenta: '#a475f9',
    brightCyan: '#3192aa',
    brightWhite: '#8c959f',
  };
}

function termFontFamily() {
  const cs = getComputedStyle(document.documentElement);
  return (cs.getPropertyValue('--font-mono') || '').trim() ||
    '"SF Mono", "JetBrains Mono", Consolas, monospace';
}

// xterm 的字号是具体像素值，不能走 CSS 变量（--fs-scale）；跟随设置里的字体大小。
const TERM_FONT_BASE = 12.5;
function termFontSize() {
  const pct = typeof fontSizePref === 'function' ? fontSizePref() : 100;
  return TERM_FONT_BASE * pct / 100;
}

// termSyncFontSize repaints every live terminal when the font size setting changes.
function termSyncFontSize() {
  if (!window.Terminal) return;
  const size = termFontSize();
  for (const rt of termRuntime.tabs.values()) {
    if (!rt.term) continue;
    try { rt.term.options.fontSize = size; } catch (_) { /* disposed */ }
    if (rt.tab) termScheduleFit(rt.tab);
  }
}

function termHasSession() {
  return !!(typeof wsState !== 'undefined' && wsState.sid);
}

function termHost(tab) {
  if (!tab.node) {
    tab.node = document.createElement('div');
    tab.node.className = 'ws-term-host';
    tab.node.dataset.tab = tab.id;
  }
  return tab.node;
}

function termViewFor(tab) {
  return document.getElementById(tab && tab.pane === 1 ? 'ws-term-view-2' : 'ws-term-view');
}

// ---------- 触屏特殊键（Termux 风格） ----------
//
// 手机/平板的软键盘没有 Esc / Tab / Ctrl / 方向键，终端里很多操作做不了。
// 这里在终端底部加一排特殊键：是否显示由输入能力判断（粗指针 + 触屏，
// 或移动 UA；iPadOS 的 UA 是 MacIntel，靠 maxTouchPoints 认），不是另做
// 一套移动版布局——桌面端完全不受影响，平板上外接键盘也照样能用。
//
// Ctrl / Alt 是粘滞修饰键：点亮后，下一次按键（包括软键盘上敲的字母）
// 会带上修饰再发出去，比如 Ctrl 点亮后敲 c 就是 0x03（SIGINT）。

const TERM_KEY_SPECS = [
  { k: 'Esc', label: 'Esc' },
  { k: 'Tab', label: 'Tab' },
  { k: 'Ctrl', label: 'Ctrl', mod: 'ctrl' },
  { k: 'Alt', label: 'Alt', mod: 'alt' },
  { k: 'Left', label: '←' },
  { k: 'Down', label: '↓' },
  { k: 'Up', label: '↑' },
  { k: 'Right', label: '→' },
  { k: 'Home', label: 'Home' },
  { k: 'End', label: 'End' },
  { k: 'PgUp', label: 'PgUp' },
  { k: 'PgDn', label: 'PgDn' },
  { k: '/', label: '/' },
  { k: '-', label: '-' },
  { k: '|', label: '|' },
  { k: '~', label: '~' },
];

// termTouchMode 判断要不要显示特殊键条。env 只为测试注入，生产不传。
function termTouchMode(env) {
  const e = env || {};
  const nav = e.navigator || (typeof navigator !== 'undefined' ? navigator : {});
  const win = e.window || (typeof window !== 'undefined' ? window : {});
  if (e.force != null) return !!e.force;
  const ua = nav.userAgent || '';
  const uaMobile = /Android|iPhone|iPad|iPod|Mobile|Tablet|Silk|Kindle/i.test(ua);
  const ipadOs = /Macintosh|MacIntel/i.test(nav.platform || '') &&
    (nav.maxTouchPoints || 0) > 1;
  if (uaMobile || ipadOs) return true;
  const touch = (nav.maxTouchPoints || 0) > 0;
  let coarse = false;
  try {
    coarse = !!(win.matchMedia && win.matchMedia('(pointer: coarse)').matches);
  } catch (_) { /* 老浏览器没有 matchMedia */ }
  // 触屏笔记本的精确指针（鼠标/触控板）不弹这排键，避免干扰桌面。
  return touch && coarse;
}

// termCtrlChar 把字符映射成控制码（Ctrl+A → 0x01）；不支持的返回 null。
function termCtrlChar(ch) {
  if (!ch || ch.length !== 1) return null;
  const lower = ch.toLowerCase();
  if (lower >= 'a' && lower <= 'z') {
    return String.fromCharCode(lower.charCodeAt(0) - 96);
  }
  const map = {
    '@': 0, '[': 27, '\\': 28, ']': 29, '^': 30, '_': 31,
    '/': 31, '-': 31, '?': 127,
  };
  if (Object.prototype.hasOwnProperty.call(map, ch)) {
    return String.fromCharCode(map[ch]);
  }
  return null;
}

// termKeySequence 把特殊键 + 粘滞修饰键拼成要发给 PTY 的字节。
// 带修饰的方向键/Home/End/PgUp/PgDn 用 xterm 的 CSI 1;<mod> 形式
// （mod = 1 + Alt(2) + Ctrl(4)），和真实终端一致。
function termKeySequence(key, mods) {
  const ctrl = !!(mods && mods.ctrl);
  const alt = !!(mods && mods.alt);
  const code = 1 + (alt ? 2 : 0) + (ctrl ? 4 : 0);
  const mod = (letter) => (code === 1 ? '\x1b[' + letter : '\x1b[1;' + code + letter);
  const tilde = (n) => (code === 1 ? '\x1b[' + n + '~' : '\x1b[' + n + ';' + code + '~');
  switch (key) {
    case 'Esc': return '\x1b';
    case 'Tab': return '\t';
    case 'Home': return mod('H');
    case 'End': return mod('F');
    case 'PgUp': return tilde(5);
    case 'PgDn': return tilde(6);
    case 'Left': return mod('D');
    case 'Right': return mod('C');
    case 'Up': return mod('A');
    case 'Down': return mod('B');
    case '/': case '-': case '|': case '~': case '\\': {
      let ch = key;
      if (ctrl) {
        const c = termCtrlChar(ch);
        if (c != null) ch = c;
      }
      return alt ? '\x1b' + ch : ch;
    }
    default: return '';
  }
}

function termClearMods(tab) {
  if (!tab || !tab.termMods) return;
  if (!tab.termMods.ctrl && !tab.termMods.alt) return;
  tab.termMods = {};
  termSyncMods(tab);
}

function termSyncMods(tab) {
  if (!tab || !tab.node) return;
  const mods = tab.termMods || {};
  for (const btn of tab.node.querySelectorAll('.term-key.mod')) {
    const name = btn.dataset.k === 'Ctrl' ? 'ctrl' : 'alt';
    const on = !!mods[name];
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
}

// termApplyMods 把粘滞修饰键作用到软键盘/硬件键盘输入的字符上；
// 多字符（粘贴、IME 上屏、方向键）不加工，避免把整段文本加上 ESC。
function termApplyMods(tab, data) {
  if (!data || !tab) return data || '';
  const mods = tab.termMods || {};
  if (!mods.ctrl && !mods.alt) return data;
  if (data.length !== 1) {
    termClearMods(tab);
    return data;
  }
  let out = data;
  if (mods.ctrl) {
    const c = termCtrlChar(data);
    if (c != null) out = c;
  }
  if (mods.alt) out = '\x1b' + out;
  termClearMods(tab);
  return out;
}

// termSendInput 串行发送按键：并发 POST 可能乱序，打快一点就会看到字符重排。
function termSendInput(tab, data) {
  if (!data || !tab || tab.dead || tab.rzXfer) return;
  if (typeof wsState === 'undefined' || !wsState.sid || !tab.termId) return;
  const rt = termRuntime.tabs.get(tab.id);
  if (!rt) return;
  const sid = encodeURIComponent(wsState.sid);
  const tid = encodeURIComponent(tab.termId);
  rt.inputQueue = rt.inputQueue
    .then(() => fetch(`/api/sessions/${sid}/terminal/${tid}/input`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data }),
    }))
    .then((res) => {
      if (res.status === 409) termMarkDead(tab, '终端已退出');
    })
    .catch(() => { /* 网络抖动：下一键还会继续尝试 */ });
}

function termKeyPress(tab, key) {
  if (!tab || tab.dead) return;
  if (key === 'Ctrl' || key === 'Alt') {
    const name = key === 'Ctrl' ? 'ctrl' : 'alt';
    tab.termMods = tab.termMods || {};
    tab.termMods[name] = !tab.termMods[name];
    termSyncMods(tab);
    return;
  }
  const seq = termKeySequence(key, tab.termMods || {});
  termClearMods(tab);
  termSendInput(tab, seq);
}

// termBuildKeys 给一个终端标签挂上特殊键条。只在触屏环境调用一次；
// pointerdown 里 preventDefault 是为了不让焦点离开 xterm 的 textarea，
// 否则点一下键软键盘就收起、要重新点终端。
function termBuildKeys(tab) {
  const host = termHost(tab);
  if (!host || host.querySelector('.term-keys')) return;
  const bar = document.createElement('div');
  bar.className = 'term-keys';
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', '终端特殊键');
  for (const spec of TERM_KEY_SPECS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'term-key' + (spec.mod ? ' mod' : '');
    btn.dataset.k = spec.k;
    btn.textContent = spec.label;
    btn.setAttribute('aria-pressed', 'false');
    bar.appendChild(btn);
  }
  bar.addEventListener('pointerdown', (ev) => {
    const btn = ev.target.closest('.term-key');
    if (!btn || !bar.contains(btn)) return;
    ev.preventDefault();
    termKeyPress(tab, btn.dataset.k);
  });
  host.appendChild(bar);
  host.classList.add('has-keys');
  termSyncMods(tab);
  termWatchViewport();
}

// termWatchViewport 处理软键盘遮挡：Chrome Android 已经按
// interactive-widget=resizes-content 缩小布局视口；iOS Safari / 部分浏览器
// 只缩 visualViewport。终端输入聚焦且可见高度明显缩小时，把工作区面板
// 对齐到 visualViewport（CSS 见 style.css 的 body.ws-kb-open），特殊键条
// 就始终贴在键盘上沿。
function termWatchViewport() {
  if (termRuntime.viewportWatched) return;
  const vv = typeof window !== 'undefined' ? window.visualViewport : null;
  if (!vv) return;
  termRuntime.viewportWatched = true;
  let scheduled = false;
  const update = () => {
    scheduled = false;
    const active = document.activeElement;
    const inTerm = !!(active && active.closest && active.closest('.ws-term-host'));
    const shrunk = vv.height < window.innerHeight - 80;
    const open = inTerm && shrunk;
    document.body.classList.toggle('ws-kb-open', open);
    if (open) {
      document.documentElement.style.setProperty('--ws-vv-top', vv.offsetTop + 'px');
      document.documentElement.style.setProperty('--ws-vv-h', vv.height + 'px');
    }
  };
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(update);
    else setTimeout(update, 16);
  };
  vv.addEventListener('resize', schedule);
  vv.addEventListener('scroll', schedule);
  document.addEventListener('focusin', schedule, true);
  document.addEventListener('focusout', () => setTimeout(schedule, 60), true);
  update();
}

function termShowLoading(tab, text) {
  const host = termHost(tab);
  let el = host.querySelector('.ws-term-loading');
  if (!el) {
    el = document.createElement('div');
    el.className = 'ws-term-loading';
    host.appendChild(el);
  }
  el.textContent = text;
  el.classList.remove('hidden');
}

function termHideLoading(tab) {
  if (!tab.node) return;
  const el = tab.node.querySelector('.ws-term-loading');
  if (el) el.remove();
}

function termShowDead(tab, text) {
  if (!tab.node) return;
  let bar = tab.node.querySelector('.ws-term-dead');
  if (!bar) {
    bar = document.createElement('div');
    bar.className = 'ws-term-dead';
    bar.innerHTML = '<span></span><button type="button">重开终端</button>';
    bar.querySelector('button').onclick = () => termRestartTab(tab);
    tab.node.appendChild(bar);
  }
  bar.querySelector('span').textContent = text;
}

function termKillState(tab) {
  const rt = termRuntime.tabs.get(tab.id);
  if (!rt) return;
  if (rt.es) { try { rt.es.close(); } catch (_) { /* already closed */ } rt.es = null; }
  if (rt.resizeTimer) { clearTimeout(rt.resizeTimer); rt.resizeTimer = 0; }
  if (rt.ro) { try { rt.ro.disconnect(); } catch (_) { /* already disconnected */ } rt.ro = null; }
  if (rt.term) { try { rt.term.dispose(); } catch (_) { /* already disposed */ } }
  rt.term = null;
  rt.fit = null;
  termRuntime.tabs.delete(tab.id);
  if (tab.node) tab.node.classList.remove('inactive');
  tab.term = null;
  tab.fit = null;
  tab.es = null;
  tab.termMods = {};
  tab.dead = false;
  tab.rzXfer = false;
  tab.rzXferEnded = false;
  tab.rzFiles = [];
  if (tab.rzStatusTimer) { clearTimeout(tab.rzStatusTimer); tab.rzStatusTimer = 0; }
}

// termOpenTab creates the xterm instance for a tab (once) and attaches the
// server PTY. For a restored tab (tab.termId already set) it reconnects instead
// of spawning another shell.
async function termOpenTab(tab, focus) {
  if (!tab || tab.type !== 'term' || tab.opening) return;
  if (termRuntime.tabs.has(tab.id) && tab.node && tab.node.querySelector('.xterm')) {
    termActivateTab(tab, focus !== false);
    return;
  }
  tab.opening = true;
  const host = termHost(tab);
  const view = termViewFor(tab);
  if (view && host.parentNode !== view) view.appendChild(host);
  host.innerHTML = '';
  termShowLoading(tab, '正在启动终端…');

  try {
    await termEnsureXterm();
  } catch (err) {
    termShowLoading(tab, '终端加载失败：' + (err.message || err));
    tab.node.querySelector('.ws-term-loading').classList.add('ws-term-error');
    tab.opening = false;
    return;
  }
  if (!termHasSession()) {
    termShowLoading(tab, '先打开一个会话');
    tab.opening = false;
    return;
  }

  // The tab may have been closed while the xterm chunk was loading.
  if (!tab.node || !tab.node.isConnected) { tab.opening = false; return; }

  const term = new window.Terminal({
    cursorBlink: true,
    fontFamily: termFontFamily(),
    fontSize: termFontSize(),
    lineHeight: 1.2,
    scrollback: 5000,
    theme: termTheme(),
    allowProposedApi: true,
  });
  const fit = new window.FitAddon.FitAddon();
  term.loadAddon(fit);
  // xterm 挂在一个只包含它自己的容器里：FitAddon 按 xterm 的父元素量尺寸，
  // 父元素如果同时装着特殊键条，算出来的行数会把键条高度也算进去。
  let screen = host.querySelector('.ws-term-main');
  if (!screen) {
    screen = document.createElement('div');
    screen.className = 'ws-term-main';
    host.appendChild(screen);
  }
  term.open(screen);
  termHideLoading(tab);

  const rt = { term, fit, tab, es: null, ro: null, resizeTimer: 0, inputQueue: Promise.resolve() };
  termRuntime.tabs.set(tab.id, rt);
  tab.term = term;
  tab.fit = fit;

  // 触屏设备上挂一排特殊键（桌面不挂）。
  if (termTouchMode()) termBuildKeys(tab);

  const sid = encodeURIComponent(wsState.sid);
  if (!tab.termId) {
    try {
      const res = await api(`/api/sessions/${sid}/terminal`, { method: 'POST', body: '{}' });
      tab.termId = res.id;
      const base = res.title || '终端';
      if (typeof wsState !== 'undefined') {
        const all = wsState.tabs.concat(wsState.pane2 && wsState.pane2.tabs ? wsState.pane2.tabs : []);
        const count = all.filter((t) => t.type === 'term').length;
        tab.title = count > 1 ? base + ' ' + count : base;
      } else {
        tab.title = base;
      }
      if (!termRuntime.tabs.has(tab.id)) {
        // Tab was closed while the create request was in flight.
        api(`/api/sessions/${sid}/terminal/${encodeURIComponent(tab.termId)}`,
          { method: 'DELETE' }).catch(() => {});
        tab.opening = false;
        return;
      }
      if (typeof wsRenderTabs === 'function') wsRenderTabs(tab.pane || 0);
      if (typeof wsSaveTabs === 'function') wsSaveTabs();
    } catch (err) {
      termShowDead(tab, '终端启动失败：' + (err.message || err));
      tab.opening = false;
      return;
    }
  }

  const tid = encodeURIComponent(tab.termId);
  term.onData((data) => {
    if (tab.dead) return;
    termSendInput(tab, termApplyMods(tab, data));
  });

  term.onResize(({ cols, rows }) => {
    if (!tab.termId || tab.dead) return;
    api(`/api/sessions/${sid}/terminal/${tid}/resize`, {
      method: 'POST',
      body: JSON.stringify({ cols, rows }),
    }).catch(() => { /* 终端退出时 409 是预期的 */ });
  });

  // Fit when the host changes size (panel drag, window resize, tab switch).
  if (typeof ResizeObserver !== 'undefined') {
    rt.ro = new ResizeObserver(() => termScheduleFit(tab));
    rt.ro.observe(host);
  }

  termConnect(tab);
  termActivateTab(tab, focus !== false);
  tab.opening = false;
}

function termConnect(tab) {
  const rt = termRuntime.tabs.get(tab.id);
  if (!rt || !tab.termId) return;
  if (rt.es) { try { rt.es.close(); } catch (_) { /* already closed */ } }
  const sid = encodeURIComponent(wsState.sid);
  const tid = encodeURIComponent(tab.termId);
  const es = new EventSource(`/api/sessions/${sid}/terminal/${tid}/stream`);
  rt.es = es;
  es.onopen = () => {
    if (!tab.dead) termHideLoading(tab);
  };
  es.addEventListener('data', (ev) => {
    try {
      const payload = JSON.parse(ev.data || '{}');
      if (!payload.d) return;
      const bin = atob(payload.d);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      rt.term.write(bytes);
    } catch (_) { /* 半个 chunk 不会发生：服务端整段 base64 */ }
  });
  es.addEventListener('rz', (ev) => {
    let payload = {};
    try { payload = JSON.parse(ev.data || '{}'); } catch (_) {}
    termOnRzEvent(tab, !!payload.waiting);
  });
  es.addEventListener('zmodem', (ev) => {
    let payload = {};
    try { payload = JSON.parse(ev.data || '{}'); } catch (_) {}
    termOnZmodemEvent(tab, payload);
  });
  es.addEventListener('exit', (ev) => {
    let code = -1;
    try { code = JSON.parse(ev.data || '{}').code; } catch (_) {}
    termMarkDead(tab, code >= 0 ? `进程已退出（退出码 ${code}）` : '进程已退出');
  });
  es.onerror = () => {
    // EventSource 自带重连；终端退出后服务端会先发 exit，再 404 触发
    // 这里，所以 onerror 只提示，不反复弹死讯。
    if (!tab.dead) termShowLoading(tab, '连接中断，正在重连…');
  };
}

// ---------- rz / ZMODEM 上传 ----------
//
// 终端里运行 rz 后，lrzsz 会输出 ZRINIT 头（**\x18B01…）等待发送方；服务端
// 识别到后经 SSE 推 `rz` 事件，这里弹出文件选择框。选好文件走
// POST /terminal/{tid}/upload，服务端用本地 sz 通过 ZMODEM 把文件喂给 rz；
// 传输状态由 SSE 的 `zmodem` 事件（started / done / error）驱动。

function termRzFmtSize(n) {
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
  return (n / 1024 / 1024 / 1024).toFixed(1) + ' GB';
}

function termRzFilesLabel(files) {
  const list = Array.from(files || []);
  if (!list.length) return '尚未选择文件';
  let total = 0;
  for (const f of list) total += f.size || 0;
  const names = list.map((f) => f.name || '未命名文件');
  const head = names.slice(0, 3).join('、');
  const more = names.length > 3 ? ` 等 ${names.length} 个文件` : '';
  return `已选择：${head}${more}（${termRzFmtSize(total)}）`;
}

function termRzPrompt(tab) {
  const host = termHost(tab);
  let mask = host.querySelector('.term-rz-mask');
  if (mask) return mask;
  mask = document.createElement('div');
  mask.className = 'term-rz-mask hidden';
  mask.innerHTML =
    '<div class="term-rz-card" role="dialog" aria-modal="true" aria-label="rz 接收文件">' +
      '<div class="term-rz-title">终端正在等待 rz 接收文件</div>' +
      '<div class="term-rz-desc">选择要发送到终端当前目录的文件，将通过 ZMODEM 传输。</div>' +
      '<div class="term-rz-file">尚未选择文件</div>' +
      '<div class="term-rz-actions">' +
        '<button type="button" class="term-rz-pick primary">选择文件…</button>' +
        '<button type="button" class="term-rz-send" disabled>发送</button>' +
        '<button type="button" class="term-rz-cancel">取消</button>' +
      '</div>' +
      '<div class="term-rz-err"></div>' +
      '<input type="file" class="term-rz-input" multiple hidden>' +
    '</div>';
  const card = mask.querySelector('.term-rz-card');
  const input = mask.querySelector('.term-rz-input');
  const fileLine = mask.querySelector('.term-rz-file');
  const sendBtn = mask.querySelector('.term-rz-send');
  const errLine = mask.querySelector('.term-rz-err');
  const setFiles = (list) => {
    tab.rzFiles = Array.from(list || []);
    fileLine.textContent = termRzFilesLabel(tab.rzFiles);
    sendBtn.disabled = tab.rzFiles.length === 0;
    errLine.textContent = '';
  };
  mask.querySelector('.term-rz-pick').onclick = () => {
    input.value = '';
    input.click();
  };
  input.onchange = () => setFiles(input.files);
  sendBtn.onclick = () => termSubmitRzUpload(tab);
  mask.querySelector('.term-rz-cancel').onclick = () => termRzCancel(tab);
  card.addEventListener('dragover', (ev) => {
    ev.preventDefault();
    card.classList.add('dragging');
  });
  card.addEventListener('dragleave', () => card.classList.remove('dragging'));
  card.addEventListener('drop', (ev) => {
    ev.preventDefault();
    card.classList.remove('dragging');
    if (ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files.length) {
      setFiles(ev.dataTransfer.files);
    }
  });
  mask._rzSetFiles = setFiles;
  mask._rzErr = errLine;
  host.appendChild(mask);
  return mask;
}

function termShowRzPrompt(tab) {
  if (!tab || tab.dead || tab.rzXfer) return;
  const mask = termRzPrompt(tab);
  const wasHidden = mask.classList.contains('hidden');
  if (wasHidden) {
    tab.rzFiles = [];
    if (mask._rzSetFiles) mask._rzSetFiles([]);
  }
  mask.classList.remove('hidden');
}

function termHideRzPrompt(tab) {
  if (!tab || !tab.node) return;
  const mask = tab.node.querySelector('.term-rz-mask');
  if (mask) mask.classList.add('hidden');
}

function termRzCancel(tab) {
  termHideRzPrompt(tab);
  if (!tab) return;
  tab.rzFiles = [];
  // 发 Ctrl-C 让 rz 退出等待；服务端收到输入后会清掉等待状态。
  if (!tab.dead && !tab.rzXfer) termSendInput(tab, '\x03');
}

function termRzStatusEl(tab) {
  const host = termHost(tab);
  let el = host.querySelector('.term-rz-status');
  if (!el) {
    el = document.createElement('div');
    el.className = 'term-rz-status hidden';
    host.appendChild(el);
  }
  return el;
}

function termRzStatus(tab, text, kind, autoHideMs) {
  if (!tab || !tab.node) return;
  const el = termRzStatusEl(tab);
  el.textContent = text;
  el.className = 'term-rz-status' + (kind ? ' is-' + kind : '');
  if (tab.rzStatusTimer) { clearTimeout(tab.rzStatusTimer); tab.rzStatusTimer = 0; }
  if (autoHideMs) {
    tab.rzStatusTimer = setTimeout(() => {
      tab.rzStatusTimer = 0;
      if (tab && tab.node) {
        const cur = tab.node.querySelector('.term-rz-status');
        if (cur) cur.classList.add('hidden');
      }
    }, autoHideMs);
  }
}

function termRzHideStatus(tab) {
  if (!tab || !tab.node) return;
  if (tab.rzStatusTimer) { clearTimeout(tab.rzStatusTimer); tab.rzStatusTimer = 0; }
  const el = tab.node.querySelector('.term-rz-status');
  if (el) el.classList.add('hidden');
}

async function termSubmitRzUpload(tab) {
  const files = (tab && tab.rzFiles) || [];
  if (!tab || !files.length || tab.dead) return;
  if (typeof wsState === 'undefined' || !wsState.sid || !tab.termId) return;
  const mask = tab.node && tab.node.querySelector('.term-rz-mask');
  const errLine = mask && mask._rzErr;
  const sendBtn = mask && mask.querySelector('.term-rz-send');
  if (sendBtn) sendBtn.disabled = true;
  if (errLine) errLine.textContent = '正在上传到服务器…';
  tab.rzXferEnded = false;
  const fd = new FormData();
  for (const f of files) fd.append('file', f, f.name);
  const sid = encodeURIComponent(wsState.sid);
  const tid = encodeURIComponent(tab.termId);
  try {
    const res = await fetch(`/api/sessions/${sid}/terminal/${tid}/upload`, {
      method: 'POST',
      body: fd,
    });
    if (res.status === 401) {
      location.href = '/login.html?next=' + encodeURIComponent(location.pathname + location.search) + location.hash;
      throw new Error('unauthorized');
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || ('HTTP ' + res.status));
    tab.rzFiles = [];
    termHideRzPrompt(tab);
    // SSE 的 started/done 可能已经先于 HTTP 响应到达，别把完成状态盖回 busy。
    if (!tab.rzXfer && !tab.rzXferEnded) termRzStatus(tab, '正在传输文件…', 'busy');
  } catch (err) {
    if (sendBtn) sendBtn.disabled = false;
    if (errLine) errLine.textContent = (err && err.message) || String(err);
  }
}

function termOnRzEvent(tab, waiting) {
  if (!tab) return;
  if (waiting) termShowRzPrompt(tab);
  else termHideRzPrompt(tab);
}

function termOnZmodemEvent(tab, payload) {
  if (!tab || !payload) return;
  const state = payload.state;
  const files = Array.isArray(payload.files) ? payload.files : [];
  if (state === 'started') {
    tab.rzXfer = true;
    tab.rzXferEnded = false;
    tab.rzFiles = [];
    termHideRzPrompt(tab);
    const names = files.join('、');
    termRzStatus(tab, names ? `正在传输：${names}` : '正在传输文件…', 'busy');
  } else if (state === 'done') {
    tab.rzXfer = false;
    tab.rzXferEnded = true;
    const names = files.join('、');
    termRzStatus(tab, names ? `✓ 已发送：${names}` : '✓ 文件传输完成', 'ok', 6000);
  } else if (state === 'error') {
    tab.rzXfer = false;
    tab.rzXferEnded = true;
    const msg = payload.error || '传输失败';
    termRzStatus(tab, '✗ ' + msg, 'error', 8000);
  }
}

function termMarkDead(tab, text) {
  tab.dead = true;
  tab.rzXfer = false;
  tab.rzXferEnded = false;
  tab.rzFiles = [];
  const rt = termRuntime.tabs.get(tab.id);
  if (rt && rt.es) {
    try { rt.es.close(); } catch (_) { /* already closed */ }
    rt.es = null;
  }
  termHideRzPrompt(tab);
  termRzHideStatus(tab);
  termHideLoading(tab);
  termShowDead(tab, text);
  if (typeof wsSaveTabs === 'function') wsSaveTabs();
}

function termScheduleFit(tab) {
  const rt = termRuntime.tabs.get(tab.id);
  if (!rt || !rt.term || tab.dead) return;
  clearTimeout(rt.resizeTimer);
  rt.resizeTimer = setTimeout(() => {
    rt.resizeTimer = 0;
    termFit(tab);
  }, 90);
}

function termFit(tab) {
  const rt = termRuntime.tabs.get(tab.id);
  if (!rt || !rt.fit || !tab.node || !tab.node.isConnected) return;
  // Hidden hosts have no measurable box; fitting then would collapse to 1x1
  // and resize the PTY to a bogus grid.
  if (!tab.node.offsetWidth || !tab.node.offsetHeight) return;
  try { rt.fit.fit(); } catch (_) { /* xterm 在 DOM 变动瞬间可能算不出尺寸 */ }
}

function termActivateTab(tab, focus) {
  if (!tab || tab.type !== 'term') return;
  const view = termViewFor(tab);
  if (view) {
    const host = termHost(tab);
    if (host.parentNode !== view) view.appendChild(host);
    for (const el of view.children) {
      el.classList.toggle('inactive', el !== host);
    }
  }
  // Wait for the view to become visible before measuring.
  requestAnimationFrame(() => {
    termFit(tab);
    const rt = termRuntime.tabs.get(tab.id);
    if (focus !== false && rt && rt.term && !tab.dead) {
      try { rt.term.focus(); } catch (_) { /* 页面切后台时 focus 会失败 */ }
    }
  });
}

// termMoveTab 把终端节点搬到另一个窗格（合并分屏时用），不碰进程/屏幕。
function termMoveTab(tab, pane) {
  if (!tab) return;
  tab.pane = pane;
  if (!tab.node) return;
  const view = document.getElementById(pane === 1 ? 'ws-term-view-2' : 'ws-term-view');
  if (view && tab.node.parentNode !== view) view.appendChild(tab.node);
  tab.node.classList.add('inactive');
}

function termDeactivateTab(tab) {
  if (!tab || !tab.node) return;
  tab.node.classList.add('inactive');
  const rt = termRuntime.tabs.get(tab.id);
  if (rt && rt.term) {
    try { rt.term.blur(); } catch (_) { /* 已销毁 */ }
  }
}

function termDetachAll() {
  // Remove the nodes but keep them referenced by their tab objects: xterm
  // keeps its screen state while detached, and reattaching is enough.
  for (const id of ['ws-term-view', 'ws-term-view-2']) {
    const view = document.getElementById(id);
    if (!view) continue;
    while (view.firstChild) view.removeChild(view.firstChild);
  }
}

async function termCloseTab(tab) {
  if (!tab || tab.type !== 'term') return;
  const sid = wsState.sid;
  const tid = tab.termId;
  termKillState(tab);
  if (tab.node) { tab.node.remove(); tab.node = null; }
  if (sid && tid) {
    try {
      await api(`/api/sessions/${encodeURIComponent(sid)}/terminal/${encodeURIComponent(tid)}`,
        { method: 'DELETE' });
    } catch (_) { /* 进程可能已经自己退出 */ }
  }
}

async function termRestartTab(tab) {
  if (!tab) return;
  const host = termHost(tab);
  if (host) host.remove();
  termKillState(tab);
  tab.termId = '';
  tab.dead = false;
  tab.node = null;
  if (typeof wsSaveTabs === 'function') wsSaveTabs();
  await termOpenTab(tab);
}

// termSyncTheme repaints every live terminal when the app theme changes.
function termSyncTheme() {
  if (!window.Terminal) return;
  for (const rt of termRuntime.tabs.values()) {
    if (rt.term) {
      try {
        rt.term.options.theme = termTheme();
        rt.term.options.fontFamily = termFontFamily();
      } catch (_) { /* disposed */ }
    }
  }
}

(function termWatchTheme() {
  if (typeof MutationObserver === 'undefined') return;
  const obs = new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.attributeName === 'data-theme') {
        termSyncTheme();
        return;
      }
    }
  });
  obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
})();
