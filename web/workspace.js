/* cc-webui 工作区面板：Codex app 风格的右侧文件区（文件树 + 文件预览 + 改动视图）。
 *
 * 参照 Codex 桌面端：左边聊天，右边「文件树 + 文件预览」两栏，面板可折叠、可拖宽。
 * Codex 桌面端本身不开源，它的文件区是建在 app-server v2 的 fs/readDirectory /
 * fs/readFile / fs/getMetadata 这套 RPC 上的；cc-webui 没有 app-server，直接
 * 对着会话工作区开一套等价接口（internal/server/workspace.go）。
 *
 * 面板锚在「当前会话的工作区」上：切会话整个重载，所有路径都是相对 cwd 的相对路径。
 */
'use strict';

const wsState = {
  open: false,
  sid: '',        // 当前面板所属会话
  root: '',       // 会话工作区绝对路径
  filter: '',     // 文件名筛选（已加载的节点）
  onlyChanged: false,
  dirs: {},       // relPath -> {entries:[], loaded:bool, expanded:bool}
  changes: {},    // relPath -> git 状态码（如 " M" / "??"）
  file: null,     // 活动文件标签的 {path,name,content,binary,truncated,size,mtime,abs}
  line: 0,        // 链接指向的行号（消息里的 `path:12`），0 = 没指定
  mode: 'preview', // preview | source | diff
  diff: null,     // {unstaged, staged, untracked, repo}
  search: { q: '', entries: [], loaded: false, loading: false, error: '', truncated: false },
  searchTimer: 0,
  searchSeq: 0,
  searchAbort: null,
  treeSeq: 0,
  width: 720,
  // 标签页：files（文件树首页，不可关闭）| file | term | browser。
  // file 标签自己持有一份 file/mode/diff/line；切换标签时与上面的
  // wsState.file/mode/diff/line 同步（渲染函数只认这一份活动状态）。
  tabs: [],
  activeTab: '',
  tabSeq: 0,
  tabsBySid: {},  // sid -> 面板状态（两个窗格的标签、split、比例、活动窗格）
  restoring: false,
  // 左右分屏：pane2 只在 split=true 时显示。文件/浏览器视图是单实例，
  // 跟随当前持有它们的窗格；终端和开始页每个窗格独立。
  pane2: { tabs: [], active: '' },
  activePane: 0,
  split: false,
  splitRatio: 0.5,
  fullscreen: false,
  fileTab: null,   // {pane,id}：当前文件视图里渲染的标签
};

const WS_OPEN_KEY = 'cc-webui:ws-panel-open';
const WS_WIDTH_KEY = 'cc-webui:ws-panel-width';
const WS_TREE_KEY = 'cc-webui:ws-panel-tree-collapsed';
const WS_TABS_KEY = 'cc-webui:ws-tabs:v2:';

// 代码/标记类扩展名：走 highlight.js 着色；其余按纯文本显示。
const WS_CODE_EXT = new Set([
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'go', 'py', 'rb', 'rs', 'java', 'kt', 'swift',
  'c', 'h', 'cpp', 'hpp', 'cc', 'cs', 'php', 'sh', 'bash', 'zsh', 'fish', 'sql', 'lua',
  'pl', 'r', 'scala', 'dart', 'ex', 'exs', 'hs', 'clj', 'vue', 'svelte', 'astro',
  'json', 'jsonc', 'yaml', 'yml', 'toml', 'ini', 'conf', 'env', 'properties', 'xml',
  'html', 'htm', 'css', 'scss', 'less', 'dockerfile', 'makefile', 'mk', 'gradle',
  'diff', 'patch', 'proto', 'graphql', 'gql', 'tf', 'tfvars', 'zig', 'nim', 'vim',
]);

const WS_IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg']);

function wsExt(name) {
  const i = name.lastIndexOf('.');
  if (i < 0) return '';
  return name.slice(i + 1).toLowerCase();
}

function wsIsImage(name) { return WS_IMAGE_EXT.has(wsExt(name)); }

function wsIsCode(name) { return WS_CODE_EXT.has(wsExt(name)); }

function wsIsMarkdown(name) {
  const e = wsExt(name);
  return e === 'md' || e === 'markdown' || e === 'mdx';
}

// ---------- 面板开关 ----------

function wsToggle(force) {
  const next = typeof force === 'boolean' ? force : !wsState.open;
  wsState.open = next;
  localStorage.setItem(WS_OPEN_KEY, next ? '1' : '0');
  $('#ws-panel').classList.toggle('ws-panel-closed', !next);
  $('#btn-workspace').classList.toggle('active', next);
  if (next) {
    wsEnsureRoot();
    if (wsState.split) {
      wsEnsurePane2StartView();
      wsEnsureTabs(1);
    }
    wsEnsureTabs(0);
    wsApplySplitLayout();
    wsRenderAllTabs();
    if (wsState.fullscreen) wsToggleFullscreen(true);
    const pane = wsClampPane(wsState.activePane);
    const id = wsPaneActiveId(pane);
    if (id) wsActivateTab(id, pane);
    else wsSyncViews();
    wsAttachPaneTerm(0, pane === 0);
    if (wsState.split) wsAttachPaneTerm(1, pane === 1);
    wsLoadActivePaneFiles();
    wsRefreshStatus();
    wsRefreshTree();
  } else {
    // 浏览器画面是持续截图的，面板收起就断开；终端保持运行（用户回来还要接上）。
    if (typeof browserTabSetActive === 'function') browserTabSetActive(false);
    // 面板收起后 xterm 仍可能拿着焦点，别让接下来的键盘输入跑进后台终端。
    const panel = $('#ws-panel');
    if (panel && panel.contains(document.activeElement) && document.activeElement.blur) {
      document.activeElement.blur();
    }
    wsSaveActiveFileState();
    wsSaveTabs();
    wsToggleFullscreen(false);
  }
}

function wsEnsureRoot() {
  const sess = state.current;
  if (!sess) return;
  const root = sess.cwd || '';
  // 会话变了、或工作区被改过（迁移项目），都得整树重载
  if (wsState.sid === sess.id && wsState.root === root) return;
  const prevSid = wsState.sid;
  wsState.sid = sess.id || '';
  wsState.root = root;
  if (prevSid !== wsState.sid) wsSwitchSessionTabs(prevSid, wsState.sid);
  wsState.dirs = {};
  wsState.changes = {};
  wsState.treeSeq++;
  wsState.file = null;
  wsState.mode = 'preview';
  wsState.diff = null;
  wsState.fileTab = null;
  wsState.filter = '';
  wsState.search = { q: '', entries: [], loaded: false, loading: false, error: '', truncated: false };
  wsState.searchSeq++;
  clearTimeout(wsState.searchTimer);
  wsAbortSearch();
  const filter = $('#ws-filter');
  if (filter) filter.value = '';
  // 切会话时 wsSwitchSessionTabs 已经恢复了两个窗格；上面的整树重置把共享
  // 文件视图的状态清掉了，重新同步一次（否则切回来文件标签是空白的）。
  wsSyncViews();
  if (wsState.root) {
    wsLoadDir('', true);
  } else {
    wsRenderTree();
    wsRenderViewer();
  }
}

// 切会话：面板开着就跟着换工作区；收起时也要把旧会话的标签存好，
// 下次展开 wsEnsureRoot 再整体切换。
function wsOnSessionChange() {
  if (!wsState.open) {
    wsSaveTabs();
    return;
  }
  wsEnsureRoot();
  wsRefreshStatus();
  wsRefreshTree();
}

// ---------- 标签页 ----------
//
// 统一工作区面板的模型：files 是文件树首页（不可关闭），file 是单个文件预览
// （每个文件一个标签），term 是 PTY 终端，browser 是实时画面。
// 标签集合按会话分开存：同页面切走再切回来，终端实例和屏幕都还在。

function wsNewId(kind) {
  wsState.tabSeq++;
  return 'wst-' + kind + '-' + Date.now().toString(36) + '-' + wsState.tabSeq;
}

// 窗格（0 = 左/主栏，1 = 右/分屏栏）。pane0 的 tabs/activeTab 仍放在
// wsState.tabs / wsState.activeTab 上，保持旧路径和测试的兼容。
function wsPaneTabs(pane) {
  return pane === 1 ? wsState.pane2.tabs : wsState.tabs;
}

function wsPaneActiveId(pane) {
  return pane === 1 ? wsState.pane2.active : wsState.activeTab;
}

function wsSetPaneActiveId(pane, id) {
  if (pane === 1) wsState.pane2.active = id;
  else wsState.activeTab = id;
}

function wsPaneRoot(pane) {
  return document.getElementById(pane === 1 ? 'ws-pane-1' : 'ws-pane-0');
}

function wsPaneVisible(pane) {
  return pane === 0 || wsState.split;
}

function wsClampPane(pane) {
  return pane === 1 && !wsState.split ? 0 : pane;
}

// 开始页：新会话第一次打开面板时的空态。它不是内容标签，用户选了一个入口后
// 就被替换掉（dsh 的 guide 页也是这个语义），不会一直占着标签栏。
function wsStartTab(pane) {
  return { id: wsNewId('s'), type: 'start', title: '开始', pane: pane || 0 };
}

function wsDropStartTab(pane) {
  const tabs = wsPaneTabs(pane);
  for (let i = tabs.length - 1; i >= 0; i--) {
    if (tabs[i].type === 'start') tabs.splice(i, 1);
  }
}

function wsHomeTab(pane) {
  const tabs = wsPaneTabs(pane);
  let tab = tabs.find((t) => t.type === 'files');
  if (!tab) {
    tab = { id: wsNewId('f'), type: 'files', title: '文件', pane: pane || 0 };
    tabs.unshift(tab);
  }
  return tab;
}

function wsFindTab(id, pane) {
  const tabs = wsPaneTabs(pane || 0);
  for (const t of tabs) if (t.id === id) return t;
  return null;
}

function wsActiveTabObj(pane) {
  return wsFindTab(wsPaneActiveId(pane || 0), pane || 0) || null;
}

// 找到某个标签所在的窗格（终端移动/重连时需要）。
function wsPaneOfTab(tab) {
  if (!tab) return wsState.activePane;
  if (tab.pane === 1 || tab.pane === 0) return wsClampPane(tab.pane);
  if (wsState.pane2.tabs.includes(tab)) return 1;
  return 0;
}

function wsTabKey(tab) {
  if (!tab) return '';
  if (tab.type === 'start') return 'start:';
  if (tab.type === 'files') return 'files:';
  if (tab.type === 'file') return 'file:' + tab.path;
  if (tab.type === 'term') return 'term:' + (tab.termId || tab.id);
  if (tab.type === 'browser') return 'browser:';
  return tab.type + ':';
}

function wsTabIcon(tab) {
  if (tab.type === 'start') return 'compass';
  if (tab.type === 'files') return 'folder';
  if (tab.type === 'term') return 'terminal';
  if (tab.type === 'browser') return 'globe';
  return wsIsImage(tab.name || '') ? 'file-image'
    : wsIsCode(tab.name || '') ? 'file-code' : 'file-text';
}

function wsTabLabel(tab) {
  if (tab.type === 'start') return '开始';
  if (tab.type === 'files') return '文件';
  if (tab.type === 'term') return tab.title || '终端';
  if (tab.type === 'browser') return '浏览器';
  return tab.name || (tab.path || '').split('/').pop() || '文件';
}

function wsRenderTabs(pane) {
  pane = pane || 0;
  const host = $(pane === 1 ? '#ws-tabs-2' : '#ws-tabs');
  if (!host) return;
  const tabs = wsPaneTabs(pane);
  const activeId = wsPaneActiveId(pane);
  host.innerHTML = '';
  for (const tab of tabs) {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'ws-tab' + (tab.id === activeId ? ' active' : '');
    el.dataset.id = tab.id;
    el.dataset.pane = String(pane);
    el.title = tab.type === 'file' ? tab.path : wsTabLabel(tab);
    el.setAttribute('role', 'tab');
    el.setAttribute('aria-selected', tab.id === activeId ? 'true' : 'false');
    const closable = tab.type !== 'start' || tabs.length > 1;
    el.innerHTML = `<i data-lucide="${wsTabIcon(tab)}"></i>` +
      `<span class="ws-tab-label"></span>` +
      (closable ? '<span class="ws-tab-close" role="button" aria-label="关闭标签页">×</span>' : '');
    el.querySelector('.ws-tab-label').textContent = wsTabLabel(tab);
    host.appendChild(el);
  }
  renderIcons(host);
  const active = host.querySelector('.ws-tab.active');
  if (active && active.scrollIntoView) {
    try { active.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (_) {}
  }
}

function wsRenderAllTabs() {
  wsRenderTabs(0);
  wsRenderTabs(1);
}

// wsApplyTabFileState 把活动标签的文件状态镜像到 wsState 上（渲染函数只认这一份）。
function wsApplyTabFileState(tab) {
  if (tab && tab.type === 'file') {
    wsState.file = tab.file || null;
    wsState.mode = tab.mode || 'preview';
    wsState.diff = tab.diff || null;
    wsState.line = tab.line || 0;
  } else {
    wsState.file = null;
    wsState.mode = 'preview';
    wsState.diff = null;
    wsState.line = 0;
  }
}

// 文件预览是单实例：写回它当前渲染的那个标签，再从目标窗格的活动标签读出来。
function wsSaveSharedFileState() {
  const ref = wsState.fileTab;
  if (!ref) return;
  const tab = wsFindTab(ref.id, ref.pane);
  if (!tab || tab.type !== 'file') return;
  tab.file = wsState.file;
  tab.mode = wsState.mode;
  tab.diff = wsState.diff;
  tab.line = wsState.line;
}

// 兼容旧调用名（测试和既有逻辑用这个）。
function wsSaveActiveFileState() {
  wsSaveSharedFileState();
}

function wsToggleView(id, visible) {
  const el = document.getElementById(id);
  if (el) el.classList.toggle('hidden', !visible);
}

function wsSetSharedNote(pane, show) {
  const el = document.getElementById(pane === 1 ? 'ws-shared-note-1' : 'ws-shared-note-0');
  if (el) el.classList.toggle('hidden', !show);
}

function wsMoveSharedView(id, pane) {
  const el = document.getElementById(id);
  if (!el) return null;
  if (pane < 0) {
    el.classList.add('hidden');
    return el;
  }
  const slot = document.getElementById(pane === 1 ? 'ws-shared-slot-1' : 'ws-shared-slot-0');
  if (slot && el.parentNode !== slot) slot.appendChild(el);
  return el;
}

// wsShowSharedFile 把某个窗格的活动文件标签渲染进共享文件视图。调用前
// wsSyncViews 已经把这个视图搬到了该窗格。
function wsShowSharedFile(pane) {
  const tab = wsActiveTabObj(pane);
  if (!tab) return;
  if (tab.type !== 'files' && tab.type !== 'file') return;
  wsSaveSharedFileState();
  wsState.fileTab = { pane, id: tab.id };
  wsApplyTabFileState(tab);
  wsRenderViewer();
}

// 终端标签的 xterm 节点可能在切会话时被摘下来；恢复时重新挂回对应窗格。
function wsAttachPaneTerm(pane, focus) {
  const tab = wsActiveTabObj(pane);
  if (tab && tab.type === 'term' && typeof termOpenTab === 'function') {
    termOpenTab(tab, focus);
  }
}

// 恢复的 file 标签只有 path，内容要等激活后才拉；启动/切会话时补一次。
function wsLoadActivePaneFiles() {
  for (const pane of [0, 1]) {
    if (pane === 1 && !wsState.split) continue;
    const tab = wsActiveTabObj(pane);
    if (tab && tab.type === 'file' && !tab.file) wsLoadFile(tab);
  }
}

// 把两个窗格的视图状态同步到 DOM：开始页/终端每个窗格独立；文件/浏览器
// 视图是单实例，跟随当前需要它的窗格（主要是活动窗格）。
function wsSyncViews() {
  const panesEl = $('#ws-panes');
  if (panesEl) panesEl.classList.toggle('split', !!wsState.split);
  const p1 = $('#ws-pane-1');
  if (p1) p1.classList.toggle('hidden', !wsState.split);
  const splitter = $('#ws-pane-splitter');
  if (splitter) splitter.classList.toggle('hidden', !wsState.split);
  for (const i of [0, 1]) {
    const root = wsPaneRoot(i);
    if (root) root.classList.toggle('active', wsState.activePane === i && wsPaneVisible(i));
  }

  const t0 = wsActiveTabObj(0);
  const t1 = wsState.split ? wsActiveTabObj(1) : null;
  const ty0 = t0 ? t0.type : '';
  const ty1 = t1 ? t1.type : '';
  wsToggleView('ws-start-view', ty0 === 'start');
  wsToggleView('ws-start-view-2', ty1 === 'start');
  wsToggleView('ws-term-view', ty0 === 'term');
  wsToggleView('ws-term-view-2', ty1 === 'term');

  const f0 = ty0 === 'files' || ty0 === 'file';
  const f1 = ty1 === 'files' || ty1 === 'file';
  let filesPane = -1;
  if (f0 && f1) filesPane = wsState.activePane === 1 ? 1 : 0;
  else if (f0) filesPane = 0;
  else if (f1) filesPane = 1;
  wsMoveSharedView('ws-files-view', filesPane);
  if (filesPane >= 0) {
    wsToggleView('ws-files-view', true);
    wsShowSharedFile(filesPane);
  } else {
    wsToggleView('ws-files-view', false);
    wsSaveSharedFileState();
    wsState.fileTab = null;
    wsState.file = null;
    wsState.mode = 'preview';
    wsState.diff = null;
    wsState.line = 0;
  }

  const browserPane = ty0 === 'browser' ? 0 : (ty1 === 'browser' ? 1 : -1);
  wsMoveSharedView('ws-browser-view', browserPane);
  wsToggleView('ws-browser-view', browserPane >= 0);
  const note0 = f0 && filesPane !== 0;
  const note1 = f1 && filesPane !== 1;
  wsSetSharedNote(0, note0);
  wsSetSharedNote(1, note1);
  const slot0 = document.getElementById('ws-shared-slot-0');
  const slot1 = document.getElementById('ws-shared-slot-1');
  if (slot0) slot0.classList.toggle('hidden', !(filesPane === 0 || browserPane === 0 || note0));
  if (slot1) slot1.classList.toggle('hidden', !(filesPane === 1 || browserPane === 1 || note1));
  if (typeof browserTabSetActive === 'function') {
    browserTabSetActive(browserPane >= 0 && wsState.open);
  }
}

function wsActivateTab(id, pane) {
  pane = wsClampPane(pane || 0);
  const tab = wsFindTab(id, pane) || wsActiveTabObj(pane) || wsHomeTab(pane);
  if (!tab) return;
  const prev = wsActiveTabObj(pane);
  if (prev && prev.id !== tab.id) {
    if (prev.type === 'browser' && typeof browserTabSetActive === 'function') browserTabSetActive(false);
    if (prev.type === 'term' && typeof termDeactivateTab === 'function') termDeactivateTab(prev);
  }
  wsSaveSharedFileState();
  wsSetPaneActiveId(pane, tab.id);
  wsState.activePane = pane;
  wsRenderTabs(pane);
  wsSyncViews();
  if (tab.type === 'term') {
    if (typeof termOpenTab === 'function') termOpenTab(tab);
  } else if (tab.type === 'file') {
    if (!tab.file) wsLoadFile(tab);
    else wsRefreshCurrentFile(true);
  }
  wsSaveTabs();
}

function wsCloseTab(id, pane) {
  pane = wsClampPane(pane || 0);
  const tabs = wsPaneTabs(pane);
  const idx = tabs.findIndex((t) => t.id === id);
  if (idx < 0) return;
  const tab = tabs[idx];
  if (tab.type === 'start' && tabs.length <= 1) return; // 只剩开始页时保留
  wsSaveSharedFileState();
  const wasActive = wsPaneActiveId(pane) === id;
  tabs.splice(idx, 1);
  if (wsState.fileTab && wsState.fileTab.id === id) {
    wsState.fileTab = null;
    wsState.file = null;
  }
  if (tab.type === 'term' && typeof termCloseTab === 'function') termCloseTab(tab);
  if (!tabs.length) {
    // 所有内容都关掉 → 回到开始页（和 dsh 的空态一致）。
    const start = wsStartTab(pane);
    tabs.push(start);
    wsSetPaneActiveId(pane, '');
    wsActivateTab(start.id, pane);
    return;
  }
  if (wasActive) {
    wsSetPaneActiveId(pane, '');
    const next = tabs[Math.max(0, idx - 1)] || tabs[0];
    if (next) wsActivateTab(next.id, pane);
    else { wsRenderTabs(pane); wsSyncViews(); }
  } else {
    wsRenderTabs(pane);
    wsSyncViews();
  }
  wsSaveTabs();
}

// 点右上角 + 时先回到开始页；用户选一张卡片后，开始页被对应标签替换。
// 已经有开始页就只激活它；内容标签保持不动。pane 1 时只操作右栏。
function wsShowStartPage(pane) {
  pane = wsClampPane(pane || 0);
  if (!wsState.open) wsToggle(true);
  if (pane === 1) wsEnsurePane2StartView();
  let tab = wsPaneTabs(pane).find((t) => t.type === 'start');
  if (!tab) {
    tab = wsStartTab(pane);
    wsPaneTabs(pane).push(tab);
  }
  wsActivateTab(tab.id, pane);
}

function wsOpenFilesTab(pane) {
  pane = wsClampPane(pane || 0);
  wsDropStartTab(pane);
  const tab = wsHomeTab(pane);
  if (!wsState.open) wsToggle(true);
  wsActivateTab(tab.id, pane);
}

function wsOpenBrowserTab(pane) {
  pane = wsClampPane(pane || 0);
  if (!wsState.open) wsToggle(true);
  // 一个会话只有一个浏览器标签：已在别的窗格就聚焦那个窗格。
  for (const p of [0, 1]) {
    const existing = wsPaneTabs(p).find((t) => t.type === 'browser');
    if (existing) {
      wsActivateTab(existing.id, p);
      return;
    }
  }
  wsDropStartTab(pane);
  const tab = { id: wsNewId('b'), type: 'browser', title: '浏览器', pane };
  wsPaneTabs(pane).push(tab);
  wsActivateTab(tab.id, pane);
}

function wsNewTerminalTab(pane) {
  pane = wsClampPane(pane || 0);
  if (!wsState.open) wsToggle(true);
  wsDropStartTab(pane);
  const n = wsState.tabs.concat(wsState.pane2.tabs).filter((t) => t.type === 'term').length + 1;
  const tab = {
    id: wsNewId('t'),
    type: 'term',
    title: n > 1 ? '终端 ' + n : '终端',
    pane,
  };
  wsPaneTabs(pane).push(tab);
  wsActivateTab(tab.id, pane);
}

function wsEnsureTabs(pane) {
  pane = pane === 1 ? 1 : 0;
  const tabs = wsPaneTabs(pane);
  if (!tabs.length) {
    if (pane === 1) wsState.pane2.tabs = [wsStartTab(1)];
    else wsState.tabs = [wsStartTab(0)];
  }
  if (!wsFindTab(wsPaneActiveId(pane), pane)) {
    wsSetPaneActiveId(pane, wsPaneTabs(pane)[0].id);
  }
  wsRenderTabs(pane);
  if (pane === 0) wsSyncViews();
}

// 右栏开始页：从主栏开始页克隆一份（内容完全一样，事件按窗格代理）。
function wsEnsurePane2StartView() {
  const body = document.querySelector('#ws-pane-1 .ws-pane-body');
  if (!body || document.getElementById('ws-start-view-2')) return;
  const src = document.getElementById('ws-start-view');
  if (!src) return;
  const clone = src.cloneNode(true);
  clone.id = 'ws-start-view-2';
  clone.classList.add('hidden');
  body.insertBefore(clone, body.firstChild);
  if (typeof renderIcons === 'function') renderIcons(clone);
}

function wsApplySplitLayout() {
  const panes = $('#ws-panes');
  if (panes) panes.classList.toggle('split', !!wsState.split);
  const p1 = $('#ws-pane-1');
  if (p1) p1.classList.toggle('hidden', !wsState.split);
  const sp = $('#ws-pane-splitter');
  if (sp) sp.classList.toggle('hidden', !wsState.split);
  const p0 = $('#ws-pane-0');
  if (p0) {
    const r = Math.min(0.8, Math.max(0.2, wsState.splitRatio || 0.5));
    wsState.splitRatio = r;
    p0.style.flexBasis = wsState.split ? (r * 100) + '%' : '';
  }
  const btn = $('#ws-split-toggle');
  if (btn) {
    btn.classList.toggle('active', !!wsState.split);
    btn.dataset.tip = wsState.split ? '合并为单栏' : '左右分屏';
    btn.title = btn.dataset.tip;
  }
}

function wsSetActivePane(pane) {
  pane = wsClampPane(pane);
  if (wsState.activePane === pane) return;
  wsSaveSharedFileState();
  wsState.activePane = pane;
  wsSyncViews();
}

// 合并右栏：把标签搬回左栏，终端节点跟着搬；右栏清空并隐藏。
function wsMergePane2() {
  wsSaveSharedFileState();
  const moved = wsState.pane2.tabs.filter((t) => t.type !== 'start');
  if (moved.length) {
    wsDropStartTab(0);
    for (const tab of moved) {
      if (tab.type === 'browser' && wsState.tabs.some((t) => t.type === 'browser')) continue;
      tab.pane = 0;
      wsState.tabs.push(tab);
      if (tab.type === 'term' && typeof termMoveTab === 'function') termMoveTab(tab, 0);
    }
  }
  wsState.pane2 = { tabs: [], active: '' };
  wsState.split = false;
  wsState.activePane = 0;
  wsState.fileTab = null;
  if (!wsFindTab(wsState.activeTab, 0)) {
    const first = wsState.tabs.find((t) => t.type !== 'start') || wsState.tabs[0];
    if (first) wsSetPaneActiveId(0, first.id);
  } else if (wsActiveTabObj(0) && wsActiveTabObj(0).type === 'start' && moved.length) {
    const first = wsState.tabs.find((t) => t.type !== 'start');
    if (first) wsSetPaneActiveId(0, first.id);
  }
  wsApplySplitLayout();
  wsRenderAllTabs();
  const active = wsActiveTabObj(0);
  if (active) wsActivateTab(active.id, 0);
  else wsSyncViews();
  wsSaveTabs();
}

function wsToggleSplit(force) {
  const next = typeof force === 'boolean' ? force : !wsState.split;
  if (next === wsState.split) return;
  if (!next) {
    wsMergePane2();
    return;
  }
  wsSaveSharedFileState();
  wsState.split = true;
  wsEnsurePane2StartView();
  if (!wsState.pane2.tabs.length) {
    wsState.pane2 = { tabs: [wsStartTab(1)], active: '' };
  }
  wsEnsureTabs(1);
  wsSetPaneActiveId(1, wsPaneTabs(1)[0].id);
  wsState.activePane = 1;
  wsApplySplitLayout();
  wsRenderAllTabs();
  wsSyncViews();
  wsSaveTabs();
}

function wsToggleFullscreen(force) {
  const next = typeof force === 'boolean' ? force : !wsState.fullscreen;
  wsState.fullscreen = next;
  const panel = $('#ws-panel');
  if (panel) panel.classList.toggle('ws-fullscreen', next);
  document.body.classList.toggle('ws-fullscreen-open', next && wsState.open);
  const btn = $('#ws-fullscreen-toggle');
  if (btn) {
    btn.classList.toggle('active', next);
    btn.innerHTML = `<i data-lucide="${next ? 'minimize-2' : 'maximize-2'}"></i>`;
    btn.dataset.tip = next ? '退出全屏，恢复原来的宽度' : '工作区占满整个窗口';
    btn.title = btn.dataset.tip;
    if (typeof renderIcons === 'function') renderIcons(btn);
  }
}

// 标签集合落 localStorage：文件标签和浏览器标签刷新后原样回来；终端标签
// 带上 termId，刷新后先问服务端还活不活着，活着就重连（屏幕和进程都在）。
// 两个窗格各存一份，split/比例/活动窗格也一起存。
function wsTabDescriptor(t) {
  if (!t) return null;
  if (t.type === 'files') return { type: 'files' };
  if (t.type === 'file') return { type: 'file', path: t.path };
  if (t.type === 'browser') return { type: 'browser' };
  if (t.type === 'term' && t.termId && !t.dead) {
    return { type: 'term', termId: t.termId, title: t.title };
  }
  return null;
}

function wsPanePayload(pane) {
  return {
    tabs: wsPaneTabs(pane).map(wsTabDescriptor).filter(Boolean),
    active: wsTabKey(wsActiveTabObj(pane)),
  };
}

function wsSaveTabs(sid) {
  if (wsState.restoring) return;
  const use = sid || wsState.sid;
  if (!use) return;
  try {
    const payload = {
      panes: [wsPanePayload(0), wsPanePayload(1)],
      split: !!wsState.split,
      splitRatio: wsState.splitRatio,
      activePane: wsState.activePane,
    };
    localStorage.setItem(WS_TABS_KEY + use, JSON.stringify(payload));
  } catch (_) { /* localStorage 不可用就算了 */ }
}

// 从保存的描述里恢复一个窗格。files 只是文件树入口，单独出现不算内容。
function wsRestorePaneState(descs, pane, activeKey) {
  const list = Array.isArray(descs) ? descs : [];
  // pane0 的 files 只是默认空态入口，单独存在时回到开始页；右栏的 files
  // 是用户主动开的（右栏默认是开始页），按内容恢复。
  const hasContent = list.some((d) => d && (
    d.type === 'file' || d.type === 'browser' || (d.type === 'term' && d.termId) ||
    (pane === 1 && d.type === 'files')));
  if (!hasContent) {
    return { tabs: [wsStartTab(pane)], terms: [], activeKey: '' };
  }
  const tabs = [];
  const terms = [];
  let filesAdded = false;
  for (const d of list) {
    if (!d || !d.type) continue;
    if (d.type === 'files') {
      if (!filesAdded) {
        filesAdded = true;
        tabs.push({ id: wsNewId('f'), type: 'files', title: '文件', pane });
      }
    } else if (d.type === 'file' && d.path) {
      tabs.push(wsFileTab(d.path, 0, pane));
    } else if (d.type === 'browser') {
      tabs.push({ id: wsNewId('b'), type: 'browser', title: '浏览器', pane });
    } else if (d.type === 'term' && d.termId) {
      terms.push({ desc: d, pane });
    }
  }
  if (!tabs.length) tabs.push(wsStartTab(pane));
  return { tabs, terms, activeKey: activeKey || '' };
}

function wsRestoreTabsFromStorage(sid) {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(WS_TABS_KEY + sid) || 'null'); } catch (_) {}
  // 老格式是 {tabs,active}；新格式是 {panes:[…],split,…}。
  const savedPanes = saved && Array.isArray(saved.panes)
    ? saved.panes
    : [{ tabs: saved && saved.tabs, active: saved && saved.active }];
  const split = !!(saved && saved.split && savedPanes.length > 1);
  const p0 = wsRestorePaneState(savedPanes[0] && savedPanes[0].tabs, 0,
    savedPanes[0] && savedPanes[0].active);
  const p1 = split
    ? wsRestorePaneState(savedPanes[1] && savedPanes[1].tabs, 1,
        savedPanes[1] && savedPanes[1].active)
    : { tabs: [], terms: [], activeKey: '' };

  wsState.tabs = p0.tabs;
  wsState.activeTab = p0.tabs.some((t) => wsTabKey(t) === p0.activeKey)
    ? p0.activeKey : p0.tabs[0].id;
  wsState.pane2 = { tabs: p1.tabs, active: p1.tabs.length
    ? (p1.tabs.some((t) => wsTabKey(t) === p1.activeKey) ? p1.activeKey : p1.tabs[0].id)
    : '' };
  wsState.split = split;
  wsState.splitRatio = saved && typeof saved.splitRatio === 'number'
    ? Math.min(0.8, Math.max(0.2, saved.splitRatio)) : 0.5;
  wsState.activePane = split && saved && saved.activePane === 1 ? 1 : 0;
  wsState.fileTab = null;
  wsState.restoring = true;
  wsEnsurePane2StartView();
  wsApplySplitLayout();
  wsRenderAllTabs();
  wsSyncViews();
  wsLoadActivePaneFiles();
  const terms = p0.terms.concat(p1.terms);
  if (!terms.length || !sid) {
    wsState.restoring = false;
    wsSaveTabs();
    return;
  }

  api(`/api/sessions/${encodeURIComponent(sid)}/terminals`)
    .then((res) => {
      if (wsState.sid !== sid) return;
      const live = new Set(((res && res.terminals) || [])
        .filter((t) => t && t.running).map((t) => t.id));
      const restoredActive = new Set();
      for (const item of terms) {
        const d = item.desc;
        if (!live.has(d.termId)) continue;
        const pane = item.pane;
        const tabs = wsPaneTabs(pane);
        if (tabs.length === 1 && tabs[0].type === 'start') wsDropStartTab(pane);
        const tab = {
          id: wsNewId('t'),
          type: 'term',
          termId: d.termId,
          title: d.title || '终端',
          pane,
        };
        tabs.push(tab);
        if (wsTabKey(tab) === (pane === 1 ? p1.activeKey : p0.activeKey)) {
          wsSetPaneActiveId(pane, tab.id);
          restoredActive.add(pane);
        }
      }
      for (const pane of [0, 1]) {
        if (pane === 1 && !wsState.split) continue;
        const tabs = wsPaneTabs(pane);
        if (!tabs.length) tabs.push(wsStartTab(pane));
        if (!wsFindTab(wsPaneActiveId(pane), pane)) wsSetPaneActiveId(pane, tabs[0].id);
      }
      wsState.restoring = false;
      wsRenderAllTabs();
      wsSyncViews();
      wsLoadActivePaneFiles();
      wsAttachPaneTerm(0, wsState.activePane === 0);
      if (wsState.split) wsAttachPaneTerm(1, wsState.activePane === 1);
      if (restoredActive.has(wsState.activePane)) {
        wsActivateTab(wsPaneActiveId(wsState.activePane), wsState.activePane);
      }
      wsSaveTabs();
    })
    .catch(() => {
      wsState.restoring = false;
      wsRenderAllTabs();
      wsSyncViews();
      wsSaveTabs();
    });
}

// wsSwitchSessionTabs 保存旧会话的标签、换上新会话的标签集合。
// 旧会话的终端节点会被摘下来但对象仍在（tab.node），切回来时重新挂上即可。
function wsSwitchSessionTabs(oldSid, newSid) {
  if (oldSid) {
    wsSaveActiveFileState();
    wsState.tabsBySid[oldSid] = {
      tabs: wsState.tabs,
      active: wsState.activeTab,
      pane2Tabs: wsState.pane2.tabs,
      pane2Active: wsState.pane2.active,
      split: wsState.split,
      splitRatio: wsState.splitRatio,
      activePane: wsState.activePane,
    };
    wsSaveTabs(oldSid);
  }
  if (typeof termDetachAll === 'function') termDetachAll();
  if (typeof browserTabSetActive === 'function') browserTabSetActive(false);
  const saved = newSid ? wsState.tabsBySid[newSid] : null;
  wsState.tabs = [];
  wsState.activeTab = '';
  wsState.pane2 = { tabs: [], active: '' };
  wsState.split = false;
  wsState.activePane = 0;
  wsState.fileTab = null;
  if (saved && saved.tabs) {
    wsState.tabs = saved.tabs;
    wsState.activeTab = saved.active || '';
    wsState.pane2 = { tabs: saved.pane2Tabs || [], active: saved.pane2Active || '' };
    wsState.split = !!saved.split;
    wsState.splitRatio = saved.splitRatio || 0.5;
    wsState.activePane = wsState.split && saved.activePane === 1 ? 1 : 0;
    wsEnsurePane2StartView();
    wsEnsureTabs(0);
    if (wsState.split) wsEnsureTabs(1);
    wsApplySplitLayout();
    wsRenderAllTabs();
    wsSyncViews();
    wsLoadActivePaneFiles();
    wsAttachPaneTerm(0, wsState.activePane === 0);
    if (wsState.split) wsAttachPaneTerm(1, wsState.activePane === 1);
    return;
  }
  if (newSid) wsRestoreTabsFromStorage(newSid);
  else {
    wsEnsureTabs(0);
    wsApplySplitLayout();
    wsRenderAllTabs();
    wsSyncViews();
  }
}

// ---------- 文件树 ----------

async function wsLoadDir(path, force) {
  if (!wsState.sid) return;
  const node = wsState.dirs[path] || (wsState.dirs[path] = { entries: [], loaded: false, expanded: false });
  if (node.loaded && !force) return;
  try {
    const res = await api(`/api/sessions/${wsState.sid}/workspace/tree?path=${encodeURIComponent(path)}`);
    node.entries = res.entries || [];
    node.loaded = true;
    node.skipped = !!res.skipped;
    node.truncated = !!res.truncated;
    node.error = '';
  } catch (err) {
    node.entries = [];
    node.loaded = true;
    node.error = err.message || String(err);
  }
  wsRenderTree();
}

// wsRefreshTree 重拉所有已加载目录（含根目录），保留展开状态并就地更新文件树。
// 树是懒加载的：每个目录只在首次点开时加载一次，agent 新增/删掉文件后如果
// 不重拉，树里会一直停在旧快照（表现为「有新增删减好像没有同步」）。
// 用请求序号防竞态：连续两轮结束或切会话时，旧请求的结果直接丢弃。
async function wsRefreshTree() {
  if (!wsState.open || !wsState.sid || !wsState.root) return;
  const sid = wsState.sid;
  const root = wsState.root;
  const seq = ++wsState.treeSeq;
  const paths = Object.keys(wsState.dirs).filter((p) => {
    const node = wsState.dirs[p];
    return !!node && node.loaded;
  });
  if (!paths.length) return;
  const results = await Promise.all(paths.map(async (p) => {
    try {
      const res = await api(`/api/sessions/${sid}/workspace/tree?path=${encodeURIComponent(p)}`);
      return { path: p, res };
    } catch (err) {
      return { path: p, error: err };
    }
  }));
  if (wsState.sid !== sid || wsState.root !== root || wsState.treeSeq !== seq) return;
  for (const item of results) {
    const node = wsState.dirs[item.path];
    if (!node) continue;
    if (item.error) {
      // 目录可能已被删除/改名：父目录的新条目里不再有它，不会渲染；
      // 留着旧条目只作为临时失败时的兜底，下次展开/刷新会重试。
      node.error = item.error.message || String(item.error);
      continue;
    }
    node.entries = item.res.entries || [];
    node.loaded = true;
    node.skipped = !!item.res.skipped;
    node.truncated = !!item.res.truncated;
    node.error = '';
  }
  if (wsState.filter) await wsSearchNow(wsState.filter);
  else wsRenderTree();
}

function wsToggleDir(path) {
  // 目录节点是「第一次展开时」才创建的：父目录的列表里有这一项，
  // 但 wsState.dirs 里还没有它的条目。所以这里要现建，不能只查。
  const node = wsState.dirs[path] || (wsState.dirs[path] = { entries: [], loaded: false, expanded: false });
  node.expanded = !node.expanded;
  if (node.expanded && (!node.loaded || node.error)) wsLoadDir(path, true);
  else wsRenderTree();
}

function wsStatusBadge(path) {
  const code = wsState.changes[path];
  if (!code) return '';
  const c = code.trim();
  if (c === '??') return { text: '新', cls: 'ws-git-new' };
  if (c.startsWith('A')) return { text: 'A', cls: 'ws-git-a' };
  if (c.startsWith('D')) return { text: 'D', cls: 'ws-git-d' };
  if (c.startsWith('R')) return { text: 'R', cls: 'ws-git-r' };
  if (c.startsWith('M')) return { text: 'M', cls: 'ws-git-m' };
  return { text: c || '?', cls: 'ws-git-other' };
}

function wsRenderTree() {
  const host = $('#ws-tree');
  if (!host) return;
  host.innerHTML = '';
  if (!wsState.root) {
    host.innerHTML = '<div class="ws-empty">当前会话没有工作区</div>';
    return;
  }
  const frag = document.createDocumentFragment();
  // 有筛选词时走整树搜索（服务端递归），而不是只筛已加载的节点——
  // 没展开过的深层文件、输入完整相对路径，都必须能找到。
  if (wsState.filter) wsRenderSearch(frag);
  else wsRenderDir(frag, '', 0);
  host.appendChild(frag);
  renderIcons(host);
  $('#ws-tree-root').textContent = wsState.root;
  $('#ws-tree-root').title = wsState.root;
  const changed = Object.keys(wsState.changes).length;
  $('#ws-tree-changed').textContent = changed ? `${changed} 个改动` : '';
}

// wsBuildRow 造一行树节点。showPath=true 时显示完整相对路径（搜索结果用），
// 否则只显示文件名（目录树里靠缩进表达层级）。
function wsBuildRow(entry, depth, showPath) {
  const row = document.createElement('div');
  row.className = 'ws-row' + (entry.dir ? ' ws-dir' : ' ws-file');
  row.dataset.path = entry.path;
  row.dataset.dir = entry.dir ? '1' : '';
  row.style.paddingLeft = (depth * 12 + 8) + 'px';
  row.title = entry.path;

  if (entry.dir) {
    const child = wsState.dirs[entry.path];
    const expanded = child && child.expanded;
    row.innerHTML = `<i data-lucide="${expanded ? 'chevron-down' : 'chevron-right'}" class="ws-chevron"></i>` +
      `<i data-lucide="folder" class="ws-icon"></i>`;
  } else {
    row.innerHTML = `<i data-lucide="${wsIsImage(entry.name) ? 'file-image' : wsIsCode(entry.name) ? 'file-code' : 'file-text'}" class="ws-icon"></i>`;
  }
  const name = document.createElement('span');
  name.className = 'ws-name';
  name.textContent = showPath ? entry.path : entry.name;
  row.appendChild(name);
  if (entry.skip) {
    const skip = document.createElement('span');
    skip.className = 'ws-tag';
    skip.textContent = '忽略';
    row.appendChild(skip);
  }
  if (entry.ignored) {
    // .gitignore 里的文件照样显示，只是标出来，免得用户以为它进了版本库。
    const tag = document.createElement('span');
    tag.className = 'ws-tag ws-tag-ignored';
    tag.textContent = 'git 忽略';
    row.appendChild(tag);
  }
  const badge = entry.dir ? null : wsStatusBadge(entry.path);
  if (badge) {
    const b = document.createElement('span');
    b.className = 'ws-git-badge ' + badge.cls;
    b.textContent = badge.text;
    row.appendChild(b);
  }
  return row;
}

function wsRenderDir(parent, path, depth) {
  const node = wsState.dirs[path];
  if (!node) return;
  if (!node.loaded) {
    const loading = document.createElement('div');
    loading.className = 'ws-loading';
    loading.textContent = '加载中…';
    loading.style.paddingLeft = (depth * 12 + 18) + 'px';
    parent.appendChild(loading);
    return;
  }
  if (node.skipped) {
    const skip = document.createElement('div');
    skip.className = 'ws-skip-note';
    skip.textContent = '（已忽略的大目录）';
    skip.style.paddingLeft = (depth * 12 + 18) + 'px';
    parent.appendChild(skip);
    return;
  }
  for (const entry of node.entries) {
    const changed = !!wsState.changes[entry.path];
    if (wsState.onlyChanged && !changed) continue;
    parent.appendChild(wsBuildRow(entry, depth, false));
    if (entry.dir) {
      const child = wsState.dirs[entry.path];
      if (child && child.expanded) {
        const kids = document.createElement('div');
        kids.className = 'ws-children';
        parent.appendChild(kids);
        wsRenderDir(kids, entry.path, depth + 1);
      }
    }
  }
}

// wsRenderSearch 渲染整树搜索的扁平结果（不缩进，直接显示完整相对路径）。
function wsRenderSearch(parent) {
  const res = wsState.search || {};
  if (res.error) {
    const err = document.createElement('div');
    err.className = 'ws-empty ws-error';
    err.textContent = res.error;
    parent.appendChild(err);
    return;
  }
  if (!res.loaded) {
    const loading = document.createElement('div');
    loading.className = 'ws-loading';
    loading.textContent = '搜索中…';
    parent.appendChild(loading);
    return;
  }
  const hits = res.entries.filter((e) => !wsState.onlyChanged || !!wsState.changes[e.path]);
  if (!hits.length) {
    const empty = document.createElement('div');
    empty.className = 'ws-empty';
    empty.textContent = '没有匹配的文件（已包含 git 忽略的文件）';
    parent.appendChild(empty);
    return;
  }
  for (const entry of hits) {
    const row = wsBuildRow(entry, 0, true);
    row.classList.add('ws-search-hit');
    parent.appendChild(row);
  }
  if (res.truncated) {
    const note = document.createElement('div');
    note.className = 'ws-skip-note';
    note.textContent = '结果过多，只显示前 ' + hits.length + ' 条';
    parent.appendChild(note);
  }
}

// wsAbortSearch 取消上一次还没回来的搜索：大仓库一次全树扫描要一两秒，
// 连打几个字符不取消的话会叠着跑，服务端也白扫。
function wsAbortSearch() {
  if (wsState.searchAbort) {
    try { wsState.searchAbort.abort(); } catch (_) { /* 已结束也无所谓 */ }
    wsState.searchAbort = null;
  }
}

// wsSearchNow 拉一次整树搜索。seq 防抖 + 丢弃过期响应：快速连打时
// 先发的请求可能后回来，不判序号会把旧结果盖在新筛选词上。
async function wsSearchNow(q) {
  if (!wsState.sid || !q) return;
  wsAbortSearch();
  const seq = ++wsState.searchSeq;
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  wsState.searchAbort = ctrl;
  try {
    const res = await api(
      `/api/sessions/${wsState.sid}/workspace/search?q=${encodeURIComponent(q)}`,
      ctrl ? { signal: ctrl.signal } : {});
    if (seq !== wsState.searchSeq || wsState.filter !== q) return;
    wsState.search = {
      q,
      entries: res.entries || [],
      loaded: true,
      loading: false,
      error: '',
      truncated: !!res.truncated,
    };
  } catch (err) {
    if (seq !== wsState.searchSeq || wsState.filter !== q) return;
    wsState.search = {
      q,
      entries: [],
      loaded: true,
      loading: false,
      error: err.message || String(err),
      truncated: false,
    };
  }
  wsRenderTree();
}

// wsScheduleSearch 输入即触发，但停手 300ms 才发请求（打字时别一个字符一次）。
function wsScheduleSearch() {
  clearTimeout(wsState.searchTimer);
  const q = wsState.filter;
  if (!q) {
    wsAbortSearch();
    wsState.search = { q: '', entries: [], loaded: false, loading: false, error: '', truncated: false };
    wsState.searchSeq++;
    wsRenderTree();
    return;
  }
  // 筛选词一改，旧结果立刻作废、旧请求立刻取消。
  if (wsState.search.q !== q) {
    wsAbortSearch();
    wsState.search = { q, entries: [], loaded: false, loading: true, error: '', truncated: false };
  }
  wsRenderTree();
  wsState.searchTimer = setTimeout(() => wsSearchNow(q), 300);
}

// 清空筛选：点搜索结果里的目录时用，先回到文件树再逐级展开。
function wsClearFilter() {
  wsState.filter = '';
  wsState.search = { q: '', entries: [], loaded: false, loading: false, error: '', truncated: false };
  wsState.searchSeq++;
  clearTimeout(wsState.searchTimer);
  wsAbortSearch();
  const input = $('#ws-filter');
  if (input) input.value = '';
}

// ---------- 文件预览 ----------

// wsFileTab 造一个文件标签（带自己的预览状态）。文件内容在首次激活时再拉，
// 刷新后恢复标签不会一次打十几个文件请求。
function wsFileTab(path, line, pane) {
  const name = path.split('/').pop();
  return {
    id: wsNewId('f'),
    type: 'file',
    path,
    name,
    file: null,
    mode: 'preview',
    diff: null,
    line: line || 0,
    pane: pane || 0,
  };
}

// wsLoadFile 拉一次文件内容，写回标签对象；只有共享文件视图正在渲染它时才重绘。
async function wsLoadFile(tab) {
  if (!tab || tab.type !== 'file' || !wsState.sid) return;
  const isShared = !!(wsState.fileTab && wsState.fileTab.id === tab.id);
  const loading = { path: tab.path, name: tab.name, loading: true };
  tab.file = loading;
  if (isShared) {
    wsState.file = loading;
    wsRenderViewer();
  }
  try {
    const res = await api(`/api/sessions/${wsState.sid}/workspace/file?path=${encodeURIComponent(tab.path)}`);
    tab.file = Object.assign({}, res, { path: tab.path, name: tab.name });
    tab.file.loading = false;
  } catch (err) {
    tab.file = { path: tab.path, name: tab.name, error: err.message || String(err) };
  }
  if (wsState.fileTab && wsState.fileTab.id === tab.id) {
    wsState.file = tab.file;
    wsRenderViewer();
  }
}

async function wsOpenFile(path, line, pane) {
  if (!wsState.sid) return;
  pane = wsClampPane(pane == null ? wsState.activePane : pane);
  const existing = wsPaneTabs(pane).find((t) => t.type === 'file' && t.path === path);
  if (existing) {
    wsActivateTab(existing.id, pane);
    // 行号要在激活之后写：wsActivateTab 会先把当前文件标签的旧状态存回去。
    if (line) {
      existing.line = line;
      wsState.line = line;
      wsSaveActiveFileState();
      wsRenderViewer();
    }
    return;
  }
  const tab = wsFileTab(path, line, pane);
  wsDropStartTab(pane);
  // 消息里的文件链接可能从开始页直接打开：顺手把文件树首页垫在后面，
  // 关掉文件标签还能回到文件树。
  wsHomeTab(pane);
  wsPaneTabs(pane).push(tab);
  wsActivateTab(tab.id, pane);
  await wsLoadFile(tab);
}

// wsOpenPath 按**绝对路径**打开工作区里的文件（消息里的文件链接走这条）。
// 文件不在当前会话工作区内就返回 false，由调用方决定回退到哪个面板。
function wsOpenPath(absPath, line) {
  const sess = state.current;
  if (!sess || !absPath) return false;
  const root = (sess.cwd || '').replace(/\/+$/, '');
  if (!root) return false;
  if (absPath !== root && !absPath.startsWith(root + '/')) return false;
  const rel = absPath.slice(root.length + 1);
  if (!rel) return false;
  if (!wsState.open) wsToggle(true); // 面板没收起就先摆出来
  wsEnsureRoot();
  wsOpenFile(rel, line);
  wsRevealFile(rel);
  return true;
}

// 在文件树里定位到某个文件：先把它的上级目录逐级展开，再滚到那一行。
function wsRevealFile(rel) {
  const dir = rel.split('/').slice(0, -1).join('/');
  const step = async () => {
    if (dir) await wsRevealDir(dir);
    wsRenderTree();
    const row = document.querySelector('.ws-row[data-path="' + CSS.escape(rel) + '"]');
    if (row) row.scrollIntoView({ block: 'nearest' });
  };
  step();
}

function wsRenderViewer() {
  const body = $('#ws-viewer-body');
  const crumbs = $('#ws-crumbs');
  if (!body || !crumbs) return;
  const file = wsState.file;
  crumbs.innerHTML = '';
  $('#ws-diff').classList.add('hidden');
  $('#ws-source').classList.add('hidden');
  $('#ws-open').classList.add('hidden');
  $('#ws-download').classList.add('hidden');
  $('#ws-refresh').classList.add('hidden');
  $('#ws-diff').classList.remove('active');
  $('#ws-source').classList.remove('active');

  if (!file) {
    body.innerHTML = '<div class="ws-empty">从右侧文件树里选一个文件</div>';
    return;
  }

  // 面包屑：目录段点击 = 在文件树里展开到那一层
  const segs = file.path.split('/');
  segs.forEach((seg, i) => {
    if (i > 0) {
      const sep = document.createElement('span');
      sep.className = 'ws-crumb-sep';
      sep.textContent = '/';
      crumbs.appendChild(sep);
    }
    const b = document.createElement('button');
    b.className = 'ws-crumb' + (i === segs.length - 1 ? ' active' : '');
    b.textContent = seg;
    b.dataset.path = segs.slice(0, i + 1).join('/');
    b.dataset.dir = i === segs.length - 1 && file.dir ? '1' : '';
    crumbs.appendChild(b);
  });

  if (file.error) {
    body.innerHTML = `<div class="ws-empty ws-error">${wsEscape(file.error)}</div>`;
    return;
  }
  if (file.loading) {
    body.innerHTML = '<div class="ws-empty">加载中…</div>';
    return;
  }

  $('#ws-open').classList.remove('hidden');
  $('#ws-download').classList.remove('hidden');
  if (!file.binary) {
    $('#ws-diff').classList.remove('hidden');
    $('#ws-source').classList.remove('hidden');
  }
  $('#ws-refresh').classList.remove('hidden');
  if (wsState.mode === 'diff') $('#ws-diff').classList.add('active');
  if (wsState.mode === 'source') $('#ws-source').classList.add('active');

  if (wsState.mode === 'diff' && wsState.diff) {
    wsRenderDiff(body);
    return;
  }
  // 图片要在「二进制文件」分支之前判断：png/jpg 等本来就含 NUL 字节，
  // 服务端只按字节判定会给它标 binary=true、不返回 content，落到文本分支
  // 就只剩一句「无法预览」。图片内容走 /api/image 原样返回（服务端限工作区
  // 内 + 扩展名白名单；svg 不在白名单里，退回按文本源码预览）。
  if (wsState.mode !== 'source' && wsIsImage(file.name) && wsExt(file.name) !== 'svg') {
    body.innerHTML = '';
    const img = document.createElement('img');
    img.className = 'ws-image';
    img.src = '/api/image?path=' + encodeURIComponent(file.abs || '');
    img.alt = file.name;
    img.addEventListener('error', () => {
      body.innerHTML = '<div class="ws-empty">图片加载失败（可能超过 10 MB 或格式不受支持）。点右上角「打开」用系统程序查看。</div>';
    });
    body.appendChild(img);
    wsAppendNote(body, file);
    return;
  }
  if (wsState.mode === 'source' || file.binary) {
    if (file.binary) {
      body.innerHTML = '<div class="ws-empty">二进制文件，无法预览。点右上角「打开」用系统程序查看。</div>';
      return;
    }
    body.innerHTML = '';
    const pre = document.createElement('pre');
    pre.className = 'ws-plain';
    pre.textContent = file.content || '';
    body.appendChild(pre);
    wsMarkLine(pre, wsState.line);
    wsAppendNote(body, file);
    return;
  }

  body.innerHTML = '';
  if (wsIsMarkdown(file.name)) {
    const div = document.createElement('div');
    div.className = 'ws-md';
    div.innerHTML = md(file.content || '', { artifacts: false });
    body.appendChild(div);
    if (wsState.line) {
      const hint = document.createElement('div');
      hint.className = 'ws-note ws-line-hint';
      hint.textContent = '链接指向第 ' + wsState.line + ' 行（Markdown 按渲染后展示，未定位）';
      body.appendChild(hint);
    }
    wsAppendNote(body, file);
    return;
  }
  const pre = document.createElement('pre');
  pre.className = 'ws-code';
  const code = document.createElement('code');
  const lang = wsExt(file.name);
  if (wsIsCode(file.name) && hljs.getLanguage(lang)) {
    try {
      code.innerHTML = hljs.highlight(file.content || '', { language: lang }).value;
      code.className = 'language-' + lang;
    } catch (_) {
      code.textContent = file.content || '';
    }
  } else {
    code.textContent = file.content || '';
  }
  pre.appendChild(code);
  body.appendChild(pre);
  wsMarkLine(pre, wsState.line);
  wsAppendNote(body, file);
}

// wsMarkLine 在代码/纯文本视图里标出链接指向的那一行。
//
// 整段高亮的 HTML 不方便切行（一个元素可能横跨多行，切开就是坏 HTML），
// 所以不切内容，改成一个绝对定位的色块盖在那一行的位置上——pre 里是等宽不换行
// 的，行高算得准，色块跟着内容一起滚。
function wsMarkLine(pre, line) {
  if (!line || line < 1 || !pre) return;
  const code = pre.querySelector('code') || pre;
  const lh = parseFloat(getComputedStyle(code).lineHeight) || 18;
  const preRect = pre.getBoundingClientRect();
  const codeRect = code.getBoundingClientRect();
  const base = (codeRect.top - preRect.top) + pre.scrollTop;
  const top = base + (line - 1) * lh;
  const mark = document.createElement('span');
  mark.className = 'ws-line-mark';
  mark.style.top = top + 'px';
  mark.style.height = lh + 'px';
  pre.appendChild(mark);
  pre.scrollTop = Math.max(0, top - pre.clientHeight / 3);
}

// 预览页脚：截断提示 + 大小 + 修改时间
function wsAppendNote(body, file) {
  const note = document.createElement('div');
  note.className = 'ws-note';
  const bits = [];
  if (file.truncated) bits.push('文件过大，已截断显示');
  if (typeof file.size === 'number') bits.push(wsHumanSize(file.size));
  if (file.mtime) bits.push(new Date(file.mtime * 1000).toLocaleString());
  note.textContent = bits.join(' · ');
  if (bits.length) body.appendChild(note);
}

function wsHumanSize(n) {
  if (n >= 1 << 30) return (n / (1 << 30)).toFixed(1) + ' GB';
  if (n >= 1 << 20) return (n / (1 << 20)).toFixed(1) + ' MB';
  if (n >= 1 << 10) return (n / (1 << 10)).toFixed(1) + ' KB';
  return n + ' B';
}

// ---------- 改动（diff） ----------

async function wsShowDiff() {
  const file = wsState.file;
  if (!file || !file.path) return;
  // 再点一次「显示更改」回到预览
  if (wsState.mode === 'diff') {
    wsState.mode = 'preview';
    wsState.diff = null;
    wsSaveActiveFileState();
    wsRenderViewer();
    return;
  }
  wsState.mode = 'diff';
  wsState.diff = { loading: true };
  wsSaveActiveFileState();
  wsRenderViewer();
  try {
    const res = await api(`/api/sessions/${wsState.sid}/workspace/diff?path=${encodeURIComponent(file.path)}`);
    wsState.diff = res;
  } catch (err) {
    wsState.diff = { error: err.message || String(err) };
  }
  wsSaveActiveFileState();
  wsRenderViewer();
}

// 重新拉一次当前文件（agent 改完文件后按一下就能看到新的）。
// silent=true 用于一轮结束/切标签时的后台刷新：内容没变不重绘；文件被删掉时
// 也要撤下旧内容并显示错误，不能继续展示过期快照；之前报错的路径恢复后也能重新读回。
async function wsRefreshCurrentFile(silent) {
  if (!wsState.open) return;
  const file = wsState.file;
  if (!file || !file.path || file.loading) return;
  const sid = wsState.sid;
  const path = file.path;
  const name = file.name || path.split('/').pop();
  const wasError = !!file.error;
  try {
    const res = await api(`/api/sessions/${sid}/workspace/file?path=${encodeURIComponent(path)}`);
    if (wsState.sid !== sid) return;
    const cur = wsState.file;
    if (!cur || cur.path !== path) return;
    const changed = wasError || res.content !== file.content;
    wsState.file = Object.assign({ path, name }, res);
    wsSaveActiveFileState();
    if (changed || !silent) wsRenderViewer();
  } catch (err) {
    if (wsState.sid !== sid) return;
    const cur = wsState.file;
    if (!cur || cur.path !== path) return;
    wsState.file = { path, name, error: err.message || String(err) };
    wsSaveActiveFileState();
    wsRenderViewer();
  }
}

function wsRenderDiff(body) {
  const diff = wsState.diff || {};
  body.innerHTML = '';
  if (diff.loading) {
    body.innerHTML = '<div class="ws-empty">加载中…</div>';
    return;
  }
  if (diff.error) {
    body.innerHTML = `<div class="ws-empty ws-error">${wsEscape(diff.error)}</div>`;
    return;
  }
  if (!diff.repo) {
    body.innerHTML = '<div class="ws-empty">当前工作区不是 git 仓库，没有改动可看。</div>';
    return;
  }
  const text = diff.unstaged || diff.staged || '';
  if (!text.trim()) {
    body.innerHTML = '<div class="ws-empty">这个文件没有未提交的改动。</div>';
    return;
  }
  const pre = document.createElement('pre');
  pre.className = 'ws-diff';
  for (const line of text.split('\n')) {
    const span = document.createElement('span');
    if (line.startsWith('+++') || line.startsWith('---')) span.className = 'ws-diff-meta';
    else if (line.startsWith('@@')) span.className = 'ws-diff-hunk';
    else if (line.startsWith('+')) span.className = 'ws-diff-add';
    else if (line.startsWith('-')) span.className = 'ws-diff-del';
    else if (line.startsWith('\\')) span.className = 'ws-diff-meta';
    span.textContent = line + '\n';
    pre.appendChild(span);
  }
  body.appendChild(pre);
  if (diff.untracked) {
    const note = document.createElement('div');
    note.className = 'ws-note';
    note.textContent = '这是未跟踪的新文件，下面是它的完整内容';
    body.appendChild(note);
  }
}

// ---------- git 状态 ----------

async function wsRefreshStatus() {
  if (!wsState.open || !wsState.sid || !wsState.root) return;
  try {
    const res = await api(`/api/sessions/${wsState.sid}/workspace/status`);
    wsState.changes = res.changes || {};
    wsRenderTree();
  } catch (_) {
    // 不是 git 仓库 / 出错：状态标记可有可无，不打扰用户
  }
}

// ---------- 打开 / 下载 ----------

// wsDownloadURL 下载地址：鉴权走登录时种下的 HttpOnly cookie（与 /api/image
// 同一条路），所以这里不需要、也拿不到 token。
function wsDownloadURL(path) {
  return `/api/sessions/${encodeURIComponent(wsState.sid)}/workspace/download?path=${encodeURIComponent(path)}`;
}

function wsDownload() {
  const f = wsState.file;
  if (!f || !f.path || f.loading || f.error) return;
  const a = document.createElement('a');
  a.href = wsDownloadURL(f.path);
  a.download = f.name || f.path.split('/').pop();
  document.body.appendChild(a);
  a.click();
  a.remove();
}

async function wsOpenExternally() {
  const f = wsState.file;
  if (!f || !f.path) return;
  try {
    await api(`/api/sessions/${wsState.sid}/workspace/open`, {
      method: 'POST',
      body: JSON.stringify({ path: f.path }),
    });
    wsToast('已用系统默认程序打开');
  } catch (err) {
    wsToast('打开失败：' + (err.message || err));
  }
}

function wsToast(text) {
  const layer = $('#toast-layer');
  if (!layer) return;
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = text;
  layer.appendChild(el);
  setTimeout(() => el.remove(), 2600);
}

function wsEscape(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ---------- 事件绑定 ----------

function wsInit() {
  const btn = $('#btn-workspace');
  if (btn) btn.onclick = () => wsToggle();

  const close = $('#ws-close');
  if (close) close.onclick = () => wsToggle(false);

  // 每个窗格一套标签栏/开始页交互：事件挂在窗格根节点上，右栏开始页是
  // 克隆出来的，也不需要在克隆时重新绑一次。
  function bindPane(pane) {
    const root = wsPaneRoot(pane);
    if (!root) return;
    root.addEventListener('pointerdown', () => wsSetActivePane(pane), true);
    root.addEventListener('click', (ev) => {
      const card = ev.target.closest('[data-start]');
      if (card) {
        const kind = card.dataset.start;
        if (kind === 'files') wsOpenFilesTab(pane);
        else if (kind === 'term') wsNewTerminalTab(pane);
        else if (kind === 'browser') wsOpenBrowserTab(pane);
        return;
      }
      const x = ev.target.closest('.ws-tab-close');
      if (x) {
        ev.stopPropagation();
        const el = x.closest('.ws-tab');
        if (el) wsCloseTab(el.dataset.id, pane);
        return;
      }
      const el = ev.target.closest('.ws-tab');
      if (el) wsActivateTab(el.dataset.id, pane);
    });
    root.addEventListener('auxclick', (ev) => {
      if (ev.button !== 1) return;
      const el = ev.target.closest('.ws-tab');
      if (el) { ev.preventDefault(); wsCloseTab(el.dataset.id, pane); }
    });
  }
  bindPane(0);
  bindPane(1);

  for (const [pane, id] of [[0, 'ws-tab-new'], [1, 'ws-tab-new-2']]) {
    const b = document.getElementById(id);
    if (b) {
      b.onclick = (ev) => {
        ev.stopPropagation();
        // + 不再弹菜单：先回到开始页，选一张卡片后开始页被对应标签替换。
        wsShowStartPage(pane);
      };
    }
  }

  const splitBtn = $('#ws-split-toggle');
  if (splitBtn) splitBtn.onclick = () => wsToggleSplit();
  const fsBtn = $('#ws-fullscreen-toggle');
  if (fsBtn) fsBtn.onclick = () => wsToggleFullscreen();

  for (const [pane, id] of [[0, 'ws-shared-note-0'], [1, 'ws-shared-note-1']]) {
    const note = document.getElementById(id);
    if (note) note.onclick = () => wsSetActivePane(pane);
  }

  // 两栏之间的拖拽条：调整左栏占比，松手后按会话保存。
  const paneSplitter = $('#ws-pane-splitter');
  if (paneSplitter) {
    paneSplitter.addEventListener('mousedown', (ev) => {
      if (!wsState.split) return;
      ev.preventDefault();
      paneSplitter.classList.add('dragging');
      const panes = $('#ws-panes');
      const move = (e) => {
        const r = panes.getBoundingClientRect();
        if (!r.width) return;
        let ratio = (e.clientX - r.left) / r.width;
        ratio = Math.min(0.8, Math.max(0.2, ratio));
        wsState.splitRatio = ratio;
        wsApplySplitLayout();
      };
      const up = () => {
        paneSplitter.classList.remove('dragging');
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
        wsSaveTabs();
      };
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
  }

  const source = $('#ws-source');
  if (source) {
    source.onclick = () => {
      if (!wsState.file) return;
      wsState.mode = wsState.mode === 'source' ? 'preview' : 'source';
      wsSaveActiveFileState();
      wsRenderViewer();
    };
  }

  const diff = $('#ws-diff');
  if (diff) diff.onclick = () => wsShowDiff();

  const refresh = $('#ws-refresh');
  if (refresh) refresh.onclick = () => wsRefreshCurrentFile(false);

  const open = $('#ws-open');
  if (open) open.onclick = () => wsOpenExternally();

  const download = $('#ws-download');
  if (download) download.onclick = () => wsDownload();

  const filter = $('#ws-filter');
  if (filter) {
    filter.oninput = () => {
      wsState.filter = filter.value.trim();
      wsScheduleSearch();
    };
  }

  const changed = $('#ws-tree-changed');
  if (changed) {
    changed.onclick = () => {
      wsState.onlyChanged = !wsState.onlyChanged;
      changed.classList.toggle('active', wsState.onlyChanged);
      wsRenderTree();
    };
  }

  const treeRefresh = $('#ws-tree-refresh');
  if (treeRefresh) {
    treeRefresh.onclick = () => {
      wsRefreshTree();
      wsRefreshStatus();
    };
  }

  const treeToggle = $('#ws-tree-toggle');
  if (treeToggle) {
    treeToggle.onclick = () => {
      const pane = $('#ws-tree-pane');
      const on = !pane.classList.contains('collapsed');
      wsTreeCollapsed(on);
      try { localStorage.setItem(WS_TREE_KEY, on ? '1' : '0'); } catch (_) { /* 存不了就算了 */ }
    };
  }

  // 文件树点击：目录展开/收起，文件打开预览
  const tree = $('#ws-tree');
  if (tree) {
    tree.onclick = (ev) => {
      const crumb = ev.target.closest('.ws-crumb');
      if (crumb) {
        const path = crumb.dataset.path || '';
        const dir = crumb.dataset.dir === '1';
        if (dir) {
          wsRevealDir(path);
        } else {
          wsOpenFile(path);
        }
        return;
      }
      const row = ev.target.closest('.ws-row');
      if (!row) return;
      const path = row.dataset.path || '';
      if (row.dataset.dir === '1') {
        // 搜索结果里的目录：先退出搜索、回到文件树，再逐级展开到它。
        if (wsState.filter) {
          wsClearFilter();
          wsRevealDir(path);
        } else {
          wsToggleDir(path);
        }
      } else {
        wsOpenFile(path);
      }
    };
  }

  // 宽度拖拽
  const splitter = $('#ws-splitter');
  if (splitter) {
    splitter.addEventListener('mousedown', (ev) => {
      ev.preventDefault();
      splitter.classList.add('dragging');
      const panel = $('#ws-panel');
      const move = (e) => {
        const w = Math.max(360, Math.min(window.innerWidth - 320, window.innerWidth - e.clientX));
        wsState.width = w;
        panel.style.width = w + 'px';
      };
      const up = () => {
        splitter.classList.remove('dragging');
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
        localStorage.setItem(WS_WIDTH_KEY, String(wsState.width));
      };
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
  }

  // 恢复上次的宽度与展开状态
  try {
    const w = parseInt(localStorage.getItem(WS_WIDTH_KEY) || '', 10);
    if (w > 0) {
      wsState.width = w;
      $('#ws-panel').style.width = w + 'px';
    }
  } catch (_) { /* localStorage 不可用就算了 */ }

  // 恢复上次的展开状态（面板开着就先摆出来，等会话打开后自动填内容）
  try {
    if (localStorage.getItem(WS_OPEN_KEY) === '1') wsToggle(true);
  } catch (_) { /* localStorage 不可用就算了 */ }

  // 文件树折叠状态
  try {
    wsTreeCollapsed(localStorage.getItem(WS_TREE_KEY) === '1');
  } catch (_) { /* localStorage 不可用就算了 */ }

  wsInitTips();
}

// ---------- 文件树折叠 ----------

// wsTreeCollapsed 收起/展开右侧文件树：收起来后预览区吃掉整块宽度。
// 折叠态只留一条窄条 + 展开按钮，位置不变（按钮一直在树那一侧的头部）。
function wsTreeCollapsed(on) {
  const pane = $('#ws-tree-pane');
  const btn = $('#ws-tree-toggle');
  if (!pane || !btn) return;
  pane.classList.toggle('collapsed', !!on);
  btn.innerHTML = `<i data-lucide="${on ? 'panel-right-open' : 'panel-right-close'}"></i>`;
  btn.dataset.tip = on ? '展开文件树' : '收起文件树，把宽度让给预览区';
  renderIcons(btn);
}

// ---------- 悬浮说明 ----------
//
// 面板里的按钮都是纯图标，光看图标猜不出干什么，所以自己画一个 tooltip。
// 不用原生 title：它要悬停一秒才出、样式也不受控，而且触屏上根本不出现。
function wsInitTips() {
  const panel = $('#ws-panel');
  if (!panel) return;
  let tip = null;
  let timer = null;
  let current = null;

  const ensureTip = () => {
    if (!tip) {
      tip = document.createElement('div');
      tip.className = 'ws-tip';
      document.body.appendChild(tip);
    }
    return tip;
  };
  const place = (target) => {
    const el = ensureTip();
    el.textContent = target.dataset.tip || '';
    el.style.display = 'block';
    const r = target.getBoundingClientRect();
    const tw = el.offsetWidth || 160;
    const th = el.offsetHeight || 24;
    let left = r.left + r.width / 2 - tw / 2;
    left = Math.max(6, Math.min(window.innerWidth - tw - 6, left));
    let top = r.bottom + 8;
    if (top + th > window.innerHeight - 6) top = r.top - th - 8; // 下方没空间就放上面
    el.style.left = left + 'px';
    el.style.top = Math.max(6, top) + 'px';
  };
  const hide = () => {
    clearTimeout(timer);
    timer = null;
    current = null;
    if (tip) tip.style.display = 'none';
  };

  panel.addEventListener('mouseover', (e) => {
    const t = e.target.closest('[data-tip]');
    if (!t || !t.dataset.tip) { hide(); return; }
    if (t === current) return;
    current = t;
    clearTimeout(timer);
    // 一点点延迟：鼠标扫过一排图标时不会闪出一串 tooltip
    timer = setTimeout(() => place(t), 150);
  });
  panel.addEventListener('mouseout', (e) => {
    const t = e.target.closest('[data-tip]');
    if (!t) return;
    const to = e.relatedTarget;
    if (to && t.contains(to)) return; // 移到按钮自己的子元素上，别急着收
    if (current === t) hide();
  });
  panel.addEventListener('mousedown', hide);
  window.addEventListener('scroll', hide, true);
}

// 在文件树里展开到某个目录（面包屑点击用）
function wsRevealDir(path) {
  if (!path) return;
  // 逐级打开
  const parts = path.split('/');
  let cur = '';
  const step = async () => {
    for (const part of parts) {
      cur = cur ? cur + '/' + part : part;
      const node = wsState.dirs[cur] || (wsState.dirs[cur] = { entries: [], loaded: false, expanded: false });
      node.expanded = true;
      if (!node.loaded || node.error) await wsLoadDir(cur, true);
    }
    wsRenderTree();
    const row = document.querySelector(`.ws-row[data-path="${CSS.escape(path)}"]`);
    if (row) row.scrollIntoView({ block: 'nearest' });
  };
  step();
}

document.addEventListener('DOMContentLoaded', wsInit);
