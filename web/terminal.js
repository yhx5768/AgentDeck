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
  tab.dead = false;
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
    fontSize: 12.5,
    lineHeight: 1.2,
    scrollback: 5000,
    theme: termTheme(),
    allowProposedApi: true,
  });
  const fit = new window.FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(host);
  termHideLoading(tab);

  const rt = { term, fit, es: null, ro: null, resizeTimer: 0, inputQueue: Promise.resolve() };
  termRuntime.tabs.set(tab.id, rt);
  tab.term = term;
  tab.fit = fit;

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
    // Serialize keystrokes: parallel POSTs can arrive out of order.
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

function termMarkDead(tab, text) {
  tab.dead = true;
  const rt = termRuntime.tabs.get(tab.id);
  if (rt && rt.es) {
    try { rt.es.close(); } catch (_) { /* already closed */ }
    rt.es = null;
  }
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
