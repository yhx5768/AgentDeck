/* cc-webui frontend */
'use strict';

marked.setOptions({
  breaks: true,
  highlight(code, lang) {
    if (lang && hljs.getLanguage(lang)) {
      try { return hljs.highlight(code, { language: lang }).value; } catch (_) {}
    }
    return code;
  },
});
// 识别指向本地文件的链接（claude 常在回复里写绝对/相对路径，:N 为行号）。
// 返回 {path, line}；非本地路径返回 null。
function parseFileLink(href) {
  if (!href || href.startsWith('#') || href.startsWith('//')) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return null; // http: mailto: 等外部协议
  let p, line = 0;
  try { p = decodeURIComponent(href); } catch (_) { p = href; }
  const m = p.match(/:(\d+)$/); // 尾部 :行号
  if (m) { line = parseInt(m[1], 10); p = p.slice(0, m.index); }
  // 应用内接口 URL（上传附件、图片接口等）不是工作区文件路径，别让 md()
  // 把它们改写成 file-link —— 否则看板时间线里的附件链接点不动。
  if (p.startsWith('/api/')) return null;
  // 站内深链不是工作区文件：`/?view=board&task=…`（历史系统回执里的看板
  // 链接就是这个形态）、`/#…`、`/index.html?…` / `/login.html?…` 等。
  // 以 `/` 开头但 path 为空（根）或指向应用页面时交还给浏览器导航，否则
  // 会被文件预览接管并报「文件不存在」。
  const pathOnly = p.split(/[?#]/, 1)[0];
  if (pathOnly === '/' || pathOnly === '') return null;
  if (/^\/(?:index|login)(?:\.html)?$/.test(pathOnly)) return null;
  if (p.startsWith('/')) return { path: p, line }; // 绝对路径
  // 相对路径：基于当前会话 cwd 解析
  const cwd = state.current && state.current.cwd;
  if (cwd && !p.startsWith('..')) return { path: cwd.replace(/\/$/, '') + '/' + p, line };
  return null;
}

// 代码块复制按钮的图标：直接内联 lucide copy 的 SVG，不走 <i data-lucide>。
// 流式期间 md() 每帧重绘，renderIcons 每帧扫描会刷日志且没必要。
// 工具条里的图标一律用原始 SVG，不走 lucide：renderIcons 只认 wanted 白名单，
// 白名单外的 <i data-lucide> 不会被替换成 svg，按钮就只剩一圈 padding（看着像没有）。
const HTML_FS_ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" x2="14" y1="3" y2="10"/><line x1="3" x2="10" y1="21" y2="14"/></svg>';
const CODE_COPY_ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';

// Render markdown to sanitized HTML; force all links to open in a new tab
// so clicking a link never navigates away from the chat.
const CJK_TRAIL_RE = /[。、，；：？！「」『』（）【】《》〈〉“”‘’—…·）】〉》\].]+$/;
// 中英混排 autolink 修正：marked 会把紧贴 URL 的中文标点吞进 href（如
// "看https://x。")，这里把尾部 CJK 标点从 href 里剥出来，还给正文。
function fixCjkAutolink(tpl) {
  tpl.content.querySelectorAll('a[href]').forEach((a) => {
    const href = a.getAttribute('href');
    if (!href || !/^https?:\/\//i.test(href)) return;
    const m = href.match(CJK_TRAIL_RE);
    if (!m) return;
    const trail = m[0];
    a.setAttribute('href', href.slice(0, href.length - trail.length));
    // 链接文本尾部同样被吞时一起剥离，保持显示与跳转一致
    if (a.textContent.endsWith(trail)) {
      a.textContent = a.textContent.slice(0, a.textContent.length - trail.length);
    }
    a.after(document.createTextNode(trail));
  });
}
// 单 ~ 保护：GFM 删除线只要 ~~，孤立的 ~（如 a~b、~/.config）不应触发 del。
// 只处理非代码段，代码块/行内代码原样保留。
function guardSingleTilde(text) {
  const parts = String(text || '').split(/(```[\s\S]*?```|`[^`\n]*`)/g);
  for (let i = 0; i < parts.length; i += 2) {
    parts[i] = parts[i].replace(/(?<!~)~(?!~)/g, '&#126;');
  }
  return parts.join('');
}
// 本地图片：模型在回复里写 ![](/abs/path/x.png) 或 ![](docs/x.png) 时，浏览器会
// 把它当站点相对 URL 去请求 http://host/abs/path/x.png —— cc-webui 的静态服务只
// 提供内嵌的 web/，一律 404，图就裂在消息里（用户报「模型发的截图前端看不到」）。
// 改成走 /api/image 拉本地文件：后端限会话工作区内 + 图片类型白名单。
// 路径语义复用 parseFileLink（绝对路径直用、相对路径按会话 cwd 解析、.. 拒绝）。
function fixLocalImages(tpl) {
  tpl.content.querySelectorAll('img[src]').forEach((img) => {
    let src = img.getAttribute('src') || '';
    if (!src) return;
    // 已经是可直接取到的 URL：data:/http(s):/blob:/应用内路径，都不动。
    if (/^(data:|https?:|blob:|\/api\/)/i.test(src)) return;
    if (src.startsWith('file://')) src = src.slice('file://'.length);
    const file = parseFileLink(src);
    if (!file) return;
    img.setAttribute('src', '/api/image?path=' + encodeURIComponent(file.path));
    img.setAttribute('loading', 'lazy');
    img.classList.add('local-img');
    // 加载失败时（路径不在工作区内、文件被删了）浏览器显示 alt 文字，
    // 至少能看出是哪个路径出的问题，而不是一片碎图。
    if (!img.getAttribute('alt')) img.setAttribute('alt', '图片：' + file.path);
  });
}
const md = (text, opts) => {
  const tpl = document.createElement('template');
  tpl.innerHTML = DOMPurify.sanitize(marked.parse(guardSingleTilde(text || '')));
  fixCjkAutolink(tpl);
  fixLocalImages(tpl);
  tpl.content.querySelectorAll('a[href]').forEach((a) => {
    const file = parseFileLink(a.getAttribute('href'));
    if (file) {
      // 本地文件链接：交由文件查看器在侧栏打开，而不是跳转到 404
      a.dataset.filePath = file.path;
      if (file.line) a.dataset.fileLine = String(file.line);
      a.classList.add('file-link');
      a.href = '#'; // 占位，点击由 #messages 委托拦截，不会跳转
      return;
    }
    // 站内看板深链（?view=board&task=<id>）：不要新标签打开整页看板，
    // 点击在当前页开右侧卡片（点击由消息区/时间线/右栏的委托拦截）。
    const boardTask = boardTaskLinkTarget(a.getAttribute('href'));
    if (boardTask) {
      a.dataset.boardTask = boardTask;
      a.classList.add('board-task-link');
      a.title = '在当前页打开任务卡';
      return;
    }
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
  });
  // 代码块：包一层 .code-block 容器，右上角悬浮复制按钮（点击走全局委托）。
  // 按钮放在 pre 外面而不是里面：pre 横向滚动时按钮不跟着内容跑。
  // ```html 围栏额外升级成沙箱渲染容器（默认仍显示代码，点「渲染」才挂 iframe）。
  tpl.content.querySelectorAll('pre').forEach((pre) => {
    const parent = pre.parentNode;
    if (!parent) return; // 已被上一轮摘走：没有原位可放回去，直接跳过
    const anchor = pre.nextSibling;
    let detached = false;
    try {
      const code = pre.querySelector('code');
      const lang = code ? (code.className.match(/language-([\w+-]+)/) || [])[1] || '' : '';
      const allowArtifact = !opts || opts.artifacts !== false;
      const langLc = lang.toLowerCase();
      const wantArtifact = allowArtifact && langLc === 'html';
      const wantMermaid = allowArtifact && langLc === 'mermaid';
      // 先把 pre 从树上摘下来再交给构造器：构造器会把 pre 收进新节点里，
      // 若此时 pre 还挂在原位，replaceWith 会因为它已无父节点而抛异常。
      parent.removeChild(pre);
      detached = true;
      const node = wantArtifact ? buildHtmlArtifactNode(pre)
        : wantMermaid ? buildMermaidArtifactNode(pre)
        : buildCodeBlockNode(pre);
      parent.insertBefore(node, anchor);
    } catch (err) {
      // 这一段是纯 DOM 手术，不该让整条消息渲染失败——抛出去会中断 flushHistory
      // 的回放循环，用户只看到"对话到一半没了"，还查不出是哪条消息。
      // 降级：把 pre 按原位放回去（没有复制按钮的裸代码块），其余照常。
      if (detached) { try { parent.insertBefore(pre, anchor); } catch (_) {} }
      console.warn('md: 代码块壳构造失败，已降级为裸代码块', err);
    }
  });
  return tpl.innerHTML;
};

// 普通代码块壳：.code-block 定位复制按钮，按钮放 pre 外面所以横向滚动时不跟内容跑。
function buildCodeBlockNode(pre) {
  const wrap = document.createElement('div');
  wrap.className = 'code-block';
  const btn = document.createElement('button');
  btn.className = 'code-copy-btn';
  btn.type = 'button';
  btn.title = '复制代码';
  btn.innerHTML = CODE_COPY_ICON;
  wrap.append(btn, pre);
  return wrap;
}

// 沙箱渲染壳：源码留在 pre 里，点「渲染」才挂 iframe。
// md() 的 ```html 围栏和 MCP 的 render_html 工具共用这一份 DOM，安全边界
// （sandbox 不给 allow-same-origin）完全一致。
function buildHtmlArtifactNode(pre) {
  const btn = document.createElement('button');
  btn.className = 'code-copy-btn';
  btn.type = 'button';
  btn.title = '复制代码';
  btn.innerHTML = CODE_COPY_ICON;
  // 全屏：框内封顶后长页面要滚，收起聊天其余部分看整页
  const fs = document.createElement('button');
  fs.className = 'html-artifact-fs';
  fs.type = 'button';
  fs.title = '全屏查看';
  fs.setAttribute('aria-label', '全屏查看');
  fs.innerHTML = HTML_FS_ICON;
  const toggle = document.createElement('button');
  toggle.className = 'html-artifact-toggle';
  toggle.type = 'button';
  toggle.textContent = '渲染';
  toggle.title = '在沙箱 iframe 里渲染这段 HTML';
  const tag = document.createElement('span');
  tag.className = 'html-artifact-tag';
  tag.textContent = 'HTML';
  const bar = document.createElement('div');
  bar.className = 'html-artifact-bar';
  bar.append(fs, tag, toggle); // toggle 靠 margin-left:auto 顶到右边
  const box = document.createElement('div');
  box.className = 'html-frame-box';
  const art = document.createElement('div');
  art.className = 'html-artifact';
  art.append(bar, box, pre);
  const wrap = document.createElement('div');
  wrap.className = 'code-block code-block-artifact';
  wrap.append(btn, art);
  return wrap;
}

// Mermaid 渲染壳：与 HTML 一样，源码默认可见，点「渲染」才换成图。
// 不开 iframe：mermaid 直接产出 SVG，宿主 DOM 里挂上即可；安全边界靠
// mermaid 的 securityLevel:'strict'（它内部会 DOMPurify 标签）+ 我们再对
// 产出的 SVG 过一遍 DOMPurify。
function buildMermaidArtifactNode(pre) {
  const btn = document.createElement('button');
  btn.className = 'code-copy-btn';
  btn.type = 'button';
  btn.title = '复制代码';
  btn.innerHTML = CODE_COPY_ICON;
  // 全屏：大图在聊天宽度里只能框内滚，铺满窗口才看得全。与 HTML 共用遮罩。
  const fs = document.createElement('button');
  fs.className = 'html-artifact-fs';
  fs.type = 'button';
  fs.title = '全屏查看';
  fs.setAttribute('aria-label', '全屏查看');
  fs.innerHTML = HTML_FS_ICON;
  const toggle = document.createElement('button');
  toggle.className = 'mermaid-artifact-toggle';
  toggle.type = 'button';
  toggle.textContent = '渲染';
  toggle.title = '把这段 Mermaid 源码画成图';
  const tag = document.createElement('span');
  tag.className = 'html-artifact-tag';
  tag.textContent = 'MERMAID';
  const bar = document.createElement('div');
  bar.className = 'html-artifact-bar';
  bar.append(fs, tag, toggle); // toggle 靠 margin-left:auto 顶到右边
  const box = document.createElement('div');
  box.className = 'mermaid-frame-box';
  const art = document.createElement('div');
  art.className = 'html-artifact';
  art.append(bar, box, pre);
  const wrap = document.createElement('div');
  wrap.className = 'code-block code-block-artifact code-block-mermaid';
  wrap.append(btn, art);
  return wrap;
}

// ---------- Mermaid 渲染 ----------
// 库有 5 MB，不能塞进 index.html 让每页首屏都解析一遍——第一次点「渲染」时才加载。
let mermaidLoadPromise = null;
let mermaidSeq = 0;
const mermaidMounted = new Set(); // 已渲染的 wrap，切主题时重画

// 全屏遮罩当前承载的 box（HTML 的 .html-frame-box 或 Mermaid 的 .mermaid-frame-box）。
// 声明放这里是因为 Mermaid 的换主题重画也要在 box 被搬进遮罩时找回它。
let htmlFsReturn = null;

function mermaidConfig() {
  const cs = getComputedStyle(document.documentElement);
  const v = (n, d) => cs.getPropertyValue(n).trim() || d;
  const dark = document.documentElement.dataset.theme === 'dark';
  return {
    startOnLoad: false,
    securityLevel: 'strict',
    // 不让标签走 foreignObject：DOMPurify 会把它整段剥掉（标签就没了）。
    htmlLabels: false,
    theme: dark ? 'dark' : 'default',
    fontFamily: v('--font-sans', 'sans-serif'),
    themeVariables: {
      background: 'transparent',
      primaryColor: v('--bg2', dark ? '#161b22' : '#f6f8fa'),
      primaryTextColor: v('--fg', dark ? '#e6edf3' : '#1f2328'),
      primaryBorderColor: v('--border', dark ? '#30363d' : '#d0d7de'),
      lineColor: v('--dim', dark ? '#8b949e' : '#656d76'),
      secondaryColor: v('--bg3', dark ? '#21262d' : '#eaeef2'),
      tertiaryColor: v('--bg', dark ? '#0d1117' : '#fff'),
    },
  };
}

function ensureMermaid() {
  if (window.mermaid) return Promise.resolve(window.mermaid);
  if (mermaidLoadPromise) return mermaidLoadPromise;
  mermaidLoadPromise = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = '/vendor/mermaid.min.js';
    s.async = true;
    s.onload = () => {
      const m = window.mermaid;
      if (m && typeof m.render === 'function') resolve(m);
      else { mermaidLoadPromise = null; reject(new Error('mermaid 未挂到全局')); }
    };
    s.onerror = () => {
      mermaidLoadPromise = null;
      reject(new Error('mermaid 库加载失败'));
    };
    document.head.appendChild(s);
  });
  return mermaidLoadPromise;
}

// 把源码画进 box。返回是否成功；失败时 box 里留一行错误说明，源码保持可见。
async function paintMermaid(wrap) {
  const pre = wrap.querySelector('pre');
  // 全屏时 box 已被搬进遮罩、不在 wrap 里；换主题重画要找回它继续画。
  const box = wrap.querySelector('.mermaid-frame-box') || fullscreenBoxFor(wrap);
  if (!pre || !box) return false;
  const src = (pre.textContent || '').trim();
  if (!src) return false;
  const gen = String(++mermaidSeq);
  wrap.dataset.mermaidGen = gen;
  try {
    const m = await ensureMermaid();
    if (wrap.dataset.mermaidGen !== gen) return false;
    m.initialize(mermaidConfig());
    const { svg } = await m.render('ccgw-mermaid-' + gen, src);
    if (wrap.dataset.mermaidGen !== gen) return false;
    // 再洗一遍：mermaid 的 strict 模式已经处理过标签，这里是纵深防御。
    const holder = document.createElement('div');
    holder.innerHTML = DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true } });
    const el = holder.querySelector('svg');
    if (el) {
      // 按 viewBox 钉成自然尺寸再做框内滚动：mermaid 默认 width="100%" 会把一张
      // 1900px 宽的水平流程图压进 500px 的聊天宽度里，字小到看不清。
      const vb = (el.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
      if (vb.length === 4 && vb[2] > 0 && vb[3] > 0) {
        el.setAttribute('width', String(Math.ceil(vb[2])));
        el.setAttribute('height', String(Math.ceil(vb[3])));
      }
      el.style.maxWidth = 'none';
    }
    box.textContent = '';
    while (holder.firstChild) box.appendChild(holder.firstChild);
    return true;
  } catch (err) {
    if (wrap.dataset.mermaidGen !== gen) return false;
    box.textContent = '';
    const msg = document.createElement('div');
    msg.className = 'mermaid-error';
    msg.textContent = 'Mermaid 渲染失败：' + ((err && err.message) || String(err));
    box.appendChild(msg);
    return false;
  }
}

async function mountMermaid(wrap) {
  const toggle = wrap.querySelector('.mermaid-artifact-toggle');
  if (toggle) { toggle.disabled = true; toggle.textContent = '渲染中…'; }
  const ok = await paintMermaid(wrap);
  if (toggle) toggle.disabled = false;
  if (ok) {
    wrap.classList.add('rendered');
    mermaidMounted.add(wrap);
    if (toggle) toggle.textContent = '源码';
  } else if (!wrap.classList.contains('rendered')) {
    if (toggle) toggle.textContent = '渲染';
  }
}

function unmountMermaid(wrap) {
  // 全屏里正是这个块时先收遮罩：box 在遮罩里，下面按 wrap 查会落空，整个函数
  // 提前 return——表现为「全屏中点源码没反应」。
  if (htmlFsReturn && htmlFsReturn.wrap === wrap) exitHtmlFullscreen();
  // 让还在飞的 paintMermaid 作废，别等它回来把图又塞回去。
  wrap.dataset.mermaidGen = String(++mermaidSeq);
  const box = wrap.querySelector('.mermaid-frame-box');
  if (box) {
    box.textContent = '';
  }
  wrap.classList.remove('rendered');
  mermaidMounted.delete(wrap);
  const toggle = wrap.querySelector('.mermaid-artifact-toggle');
  if (toggle) { toggle.disabled = false; toggle.textContent = '渲染'; }
}

function syncMermaidThemes() {
  if (!window.mermaid) return;
  for (const wrap of [...mermaidMounted]) {
    if (!wrap.isConnected) { mermaidMounted.delete(wrap); continue; }
    paintMermaid(wrap);
  }
}

// ---------- HTML 沙箱渲染 ----------
// 模型用 ```html 围栏交一整页文档/图表/可视化。默认仍按代码块显示，
// 用户点「渲染」才挂一个 iframe —— 这么设计有两个原因：
//   1. 模型只是想举一段 HTML 例子时不该被自动展开；
//   2. md() 在流式时每帧重跑（livePaint），自动建 iframe 会每帧重建、
//      脚本状态全丢还会闪屏。点开才建则天然躲开。
// 安全边界：sandbox 只给 allow-scripts，不给 allow-same-origin —— 页面拿到
// opaque origin，碰不到我们的 localStorage / DOM / 带 cookie 的同源接口。
// 反过来绝不能为了方便补上 allow-same-origin：MDN 明确警告同源文档同时拿到
// allow-scripts + allow-same-origin 时能自己摘掉 sandbox 属性，等于没有沙箱。
// 由于 opaque origin 的 origin 是 "null"，postMessage 只能发 '*'，所以宿主侧
// 用「消息来源是否等于自己挂载的 frame 的 contentWindow」来认领发送方。
const HTML_FRAME_MIN_H = 48;
const HTML_FRAME_MAX_H = 20000;
const htmlFrames = new Set();

// 页面内 bootstrap：插在 <head> 最前，页面自己的样式随后才加载（可覆盖主题）。
// 负责三件事：上报真实高度、把 a[href] 的 http(s) 点击转交宿主打开、接收主题切换。
const HTML_FRAME_BOOTSTRAP =
  '(function(){' +
  'var last=-1;' +
  'function post(m){try{parent.postMessage(m,"*");}catch(e){}}' +
  'function report(){' +
  'var d=document,h=Math.max(d.body?d.body.scrollHeight:0,d.documentElement.scrollHeight);' +
  'h=Math.max(' + HTML_FRAME_MIN_H + ',Math.min(' + HTML_FRAME_MAX_H + ',Math.ceil(h)));' +
  'if(h!==last){last=h;post({type:"ccgw:htmlframe:size",height:h});}' +
  '}' +
  // sandbox 不给 allow-popups，target=_blank 会静默失败，所以链接一律转交宿主
  'document.addEventListener("click",function(e){' +
  'var a=e.target&&e.target.closest?e.target.closest("a[href]"):null;if(!a)return;' +
  'var u;try{u=new URL(a.getAttribute("href"),document.baseURI);}catch(x){return;}' +
  'if(u.protocol!=="http:"&&u.protocol!=="https:")return;' +
  'e.preventDefault();post({type:"ccgw:htmlframe:link",url:u.href});},true);' +
  'if(window.ResizeObserver){try{new ResizeObserver(report).observe(document.documentElement);}catch(x){}}' +
  'window.addEventListener("resize",report);' +
  'window.addEventListener("load",report);' +
  'report();' +
  'window.addEventListener("message",function(e){' +
  'if(e.source!==parent)return;var d=e.data;' +
  'if(!d||d.type!=="ccgw:htmlframe:theme"||typeof d.css!=="string")return;' +
  'var el=document.getElementById("__ccgw_theme");if(!el){el=document.createElement("style");' +
  'el.id="__ccgw_theme";document.head.appendChild(el);}' +
  'el.textContent=d.css;last=-1;report();});' +
  '})()';

// 把 app 当前主题的取值导出成页面能用的 CSS 变量，页面靠这些跟明暗主题对齐。
function htmlFrameThemeCss() {
  const cs = getComputedStyle(document.documentElement);
  const v = (n) => cs.getPropertyValue(n).trim();
  return ':root{color-scheme:' +
    (document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light') +
    ';--background:' + v('--bg') + ';--surface:' + v('--bg2') +
    ';--border:' + v('--border') + ';--foreground:' + v('--fg') +
    ';--muted:' + v('--dim') + ';--accent:' + v('--accent') +
    ';--code-bg:' + v('--code-bg') + '}';
}

function buildHtmlFrameDoc(src) {
  // </script> 写成拼接形式：本文件是独立 <script src> 加载的，但 srcdoc 里
  // 这段 bootstrap 会被当作真实 <script> 解析，闭合标签不能提前出现。
  const closeScript = '<' + '/script>';
  return '<!doctype html><html><head><meta charset="utf-8">' +
    '<style id="__ccgw_theme">' + htmlFrameThemeCss() + '</style>' +
    '<script>' + HTML_FRAME_BOOTSTRAP + closeScript +
    '</head><body>' + src + '</body></html>';
}

function mountHtmlFrame(wrap) {
  const pre = wrap.querySelector('pre');
  const box = wrap.querySelector('.html-frame-box');
  if (!pre || !box) return;
  const src = pre.textContent || '';
  if (!src.trim()) return;
  box.textContent = '';
  const frame = document.createElement('iframe');
  frame.className = 'html-frame';
  // 只给 allow-scripts。给 allow-same-origin 等于把我们的 origin 交出去（见上）。
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.setAttribute('referrerpolicy', 'no-referrer');
  frame.setAttribute('title', 'HTML 沙箱渲染');
  frame.style.height = HTML_FRAME_MIN_H + 'px';
  frame.srcdoc = buildHtmlFrameDoc(src);
  box.appendChild(frame);
  htmlFrames.add(frame);
  wrap.classList.add('rendered');
  const toggle = wrap.querySelector('.html-artifact-toggle');
  if (toggle) toggle.textContent = '源码';
}

function unmountHtmlFrame(wrap) {
  // 必须先收全屏：enterHtmlFullscreen 把 box 搬进了遮罩，此时它在 wrap 之外，
  // 下面那句 querySelector 会找不到而整个函数提前 return——表现为「全屏中点
  // 源码没反应，iframe 留在遮罩里」。只在全屏里正是自己时才收，别把别的块的
  // 全屏顺手关掉。
  if (htmlFsReturn && htmlFsReturn.wrap === wrap) exitHtmlFullscreen();
  const box = wrap.querySelector('.html-frame-box');
  if (!box) return;
  // 拆掉而不是隐藏：iframe 常驻会一直占着内存和 rAF，页面里的定时器也不停。
  box.querySelectorAll('iframe').forEach((f) => htmlFrames.delete(f));
  box.textContent = '';
  wrap.classList.remove('rendered');
  const toggle = wrap.querySelector('.html-artifact-toggle');
  if (toggle) toggle.textContent = '渲染';
}

// 全屏：把承载 iframe / SVG 的 box 整体搬进 fixed 遮罩。HTML 与 Mermaid 共用。
// 搬节点而不是重建 —— iframe 重建会把页面里的脚本状态、定时器、滚动位置全清掉。
// 退出时原路搬回同一个父节点。
function fullscreenBoxFor(wrap) {
  return htmlFsReturn && htmlFsReturn.wrap === wrap ? htmlFsReturn.box : null;
}

function enterHtmlFullscreen(wrap) {
  const box = wrap && (wrap.querySelector('.html-frame-box') || wrap.querySelector('.mermaid-frame-box'));
  if (!box) return;
  // 只有画好的东西才值得全屏：HTML 要有 iframe，Mermaid 要有 svg。
  // （按钮本身由 .rendered 控制显隐，这里再兜一道，防止空框进遮罩。）
  const isMermaid = box.classList.contains('mermaid-frame-box');
  if (!box.querySelector(isMermaid ? 'svg' : 'iframe.html-frame')) return;
  // 已经在全屏里、又点了另一个块的按钮：先收掉再进新的，否则这一次点击是死的，
  // 用户只会以为按钮坏了。
  if (htmlFsReturn) {
    if (htmlFsReturn.wrap === wrap) return; // 已经在全屏的就是它，别把自己搬自己
    exitHtmlFullscreen();
  }
  const layer = htmlFsLayer();
  const body = layer.querySelector('.html-fs-body');
  htmlFsReturn = { wrap, box, parent: box.parentNode, next: box.nextSibling };
  body.appendChild(box);
  const title = layer.querySelector('.html-fs-title');
  if (title) title.textContent = isMermaid ? 'Mermaid 预览' : 'HTML 预览';
  layer.classList.remove('hidden');
  document.body.classList.add('html-fs-open');
  const close = layer.querySelector('.html-fs-close');
  if (close) close.focus();
}

function exitHtmlFullscreen() {
  if (!htmlFsReturn) return;
  const layer = htmlFsLayer();
  const { box, parent, next } = htmlFsReturn;
  htmlFsReturn = null;
  // parent 可能已经被替换掉了：流式重绘会把整段 innerHTML 换掉，原 box 连同
  // 旧父节点一起脱离文档。这时别往一个游离节点里插，overlay 照常收起就行。
  if (parent && parent.isConnected) {
    parent.insertBefore(box, next && next.parentNode === parent ? next : null);
  }
  layer.classList.add('hidden');
  layer.querySelector('.html-fs-body').textContent = '';
  document.body.classList.remove('html-fs-open');
}

function isHtmlFullscreen() { return !!htmlFsReturn; }

function htmlFsLayer() {
  let layer = document.getElementById('html-fs-layer');
  if (!layer) {
    layer = document.createElement('div');
    layer.id = 'html-fs-layer';
    layer.className = 'html-fs hidden';
    layer.innerHTML =
      '<div class="html-fs-bar">' +
      '<span class="html-fs-title">HTML 预览</span>' +
      '<button class="html-fs-close" type="button">✕ 退出全屏（Esc）</button>' +
      '</div><div class="html-fs-body"></div>';
    document.body.appendChild(layer);
  }
  return layer;
}

function syncHtmlFrameThemes() {
  const css = htmlFrameThemeCss();
  for (const frame of [...htmlFrames]) {
    if (!frame.isConnected) { htmlFrames.delete(frame); continue; }
    try { frame.contentWindow.postMessage({ type: 'ccgw:htmlframe:theme', css }, '*'); } catch (_) {}
  }
}

// 主动销毁 root 内已渲染的 HTML / Mermaid artifact。
//
// 只把消息区 innerHTML 清空并不会触发 unmount：iframe 的浏览上下文、mermaid 的
// SVG 会继续被 htmlFrames / mermaidMounted 两个 Set 引用。Theme 切换时的
// sync*Themes 会顺手删掉 disconnected 的节点，但用户几个月不切主题就一直留着。
// 会话切换、SSE 重连回放、rewind 截断都会整块清空 DOM，必须走这里。
function teardownArtifactsIn(root) {
  if (!root) return;
  for (const wrap of [...mermaidMounted]) {
    if (wrap === root || root.contains(wrap) || !wrap.isConnected) unmountMermaid(wrap);
  }
  for (const frame of [...htmlFrames]) {
    if (frame !== root && !root.contains(frame) && frame.isConnected) continue;
    const wrap = frame.closest('.code-block-artifact');
    if (wrap && (wrap === root || root.contains(wrap) || !wrap.isConnected)) {
      unmountHtmlFrame(wrap); // 会 reset rendered 状态并从 Set 删除 iframe
    } else {
      // 找不到壳（节点已被替换/摘走）：至少把 iframe 的文档和引用一起丢掉。
      try { frame.srcdoc = ''; } catch (_) {}
      try { frame.remove(); } catch (_) {}
      htmlFrames.delete(frame);
    }
  }
}

// 清空整个消息区。所有会重置对话视图的路径统一走这里，别直接 innerHTML=''。
function clearMessageBox(box) {
  box = box || $('#messages');
  if (!box) return;
  // 全屏预览的节点被搬到遮罩里了：先按原路放回再拆，否则 unmount 找不到壳。
  if (htmlFsReturn && (box.contains(htmlFsReturn.wrap) || !htmlFsReturn.wrap.isConnected)) {
    exitHtmlFullscreen();
  }
  teardownArtifactsIn(box);
  box.innerHTML = '';
  if (typeof resetInfoflowGrouping === 'function') resetInfoflowGrouping(box);
}


const $ = (sel) => document.querySelector(sel);

// 看板状态列的折叠状态。单独一个键：侧栏项目分组是 cc-webui-collapsed-groups，
// 两者折叠的是不同东西，混用会让用户刷新后看到另一组莫名其妙地收起/展开。
const BOARD_COLLAPSED_KEY = 'cc-webui-board-collapsed';
function loadBoardCollapsed() {
  try {
    const raw = JSON.parse(localStorage.getItem(BOARD_COLLAPSED_KEY) || '[]');
    return new Set(Array.isArray(raw) ? raw.filter((x) => typeof x === 'string') : []);
  } catch (_) { return new Set(); }
}
function saveBoardCollapsed() {
  try { localStorage.setItem(BOARD_COLLAPSED_KEY, JSON.stringify([...state.boardCollapsed])); } catch (_) {}
}

const state = {
  clis: [],
  providers: [],
  profilesSig: null, // 最近一次拉取 clis/providers 的签名；config 热加载时据此判断是否真有变动
  sessions: [],
  archived: [],
  current: null,      // current session object
  // 跨引擎切换的待确认目标（不落库，确认时调 switch-engine 由后端转换历史并重建）。
  // { sessionId, cli, kind, provider, model, effort, permission_mode,
  //   original:{cli,provider,model,effort,permission_mode,engine}, warn }
  pendingSwitch: null,
  // 本会话一旦使用过「切回」，后续分隔条不再提供按钮切回，
  // 避免来回切换把段顺序/会话状态搞乱；想再切引擎走底部 CLI 选择。
  switchBackUsed: false,
  es: null,
  pendingBySid: {},   // sessionId -> 待发送队列 [{id,text,images,files,status,error,at}]；本轮结束后逐条提交
  boardMockBusyAvailable: false, // 测试实例：显示「模拟忙碌」开关
  boardMockBusy: false,          // 开启时只进本地队列，不 POST /messages
  seenSeq: new Set(), // seqs already rendered on this connection
  toolBlocks: {},     // tool_use_id -> details element
  toolTimers: {},     // tool_use_id -> {timer, start} live elapsed ticker
  permCards: {},      // permission id -> {wrap, card, locked} outstanding approval cards
  toasts: {},         // toast id -> {el, timers[]} 页内浮层（待回答提问），见「强提示」段
  groups: [],         // group list
  currentGroup: null, // open group object {id, name, cwd, members}
  groupEs: null,
  groupSeen: null,    // per-connection seq set for group SSE
  groupLive: null,    // turnID -> {memberID -> {bubble, buf}} streaming member bubbles
  subagentCards: {},  // parent_tool_use_id -> 子代理卡片 {summary, body, count, label}
  agentToolMeta: {},  // Agent tool_use_id -> {title, type}（实时侧卡片标题来源）
  // opencode token 级流式：当前累积中的 part 气泡（按 partID 归属）
  ocPartID: '', ocBuf: '', ocBubble: null,
  // Pi 流式：{ id, blocks:[{kind,index,buf,el,bodyEl,…}] }，按 contentIndex 归属；
  // piToolOut 缓存工具执行中的 partialResult（卡片尚未建好时先存这里）
  piStream: null,
  piToolOut: {},
  ocVariants: {},     // "cli/provider" -> {ts, data:{model:[--variant 键]}|null}（带 TTL，见 ocVariantsFor）
  ocModels: {},       // "cli/provider" -> {ts, data:{models:[{name,input}]}|null}（带 TTL，见 ocModelsFor）
  mcodeCatalog: {},   // "cli/provider" -> {ts, data:{provider_id,models:[…],default_model}|null}（带 TTL，见 mcodeCatalogFor）
  qoderCatalog: {},   // "cli/provider" -> {ts, data:{models:[…],efforts:[…]}|null}（带 TTL，见 qoderCatalogFor）
  codexCatalog: {},   // "cli/provider" -> {ts, data:{models:[…]}|null}（带 TTL，见 codexCatalogFor）
  piCatalog: {},      // "cli/provider" -> {ts, data:{models:[…]}|null}（带 TTL，见 piCatalogFor）
  cliModels: {},      // "cli/provider" -> {ts, data:{models:[…]}|null}（models_command 驱动的 CLI，带 TTL）
  nearBottom: true,
  home: '',           // server home dir, for ~ path shortening
  // 主 Agent 默认角色提示由 GET /api/main-agent-prompt 下发（唯一来源），
  // 前端只缓存；mainAgentMaxBytes 是同一接口给出的 role_prompt 字节上限。
  mainAgentPrompt: null,
  mainAgentMaxBytes: 32768,
  mainAgentBoardAt: 0,        // 主 Agent 头像条最近一次拿任务绑定的时间
  mainAgentBoardLoading: false,
  maWorkerIds: [],            // 上一次渲染的 running worker session ids（入场/退场 diff）
  maWorkerMeta: {},           // sessionId -> {name,title}，供退场鬼影使用
  maRenderSig: '',            // 主 Agent 头像条渲染签名，避免 5s 轮询重启动效
  previewWorkers: false,      // 测试预览：?preview_workers=N + agent_board_mock_busy
  agentBoard: null,        // GET /api/agent-board snapshot (read-only)
  agentBoardLoading: false, // 全量快照请求进行中（只有初次加载会显示 loading）
  boardSelectedId: null,   // 抽屉里展示的任务 id
  boardCollapsed: loadBoardCollapsed(), // 已折叠的状态列（localStorage 持久化）
  boardEs: null,           // /api/agent-board/events SSE
  // worker 会话右侧「绑定卡片」面板（见 wc* 段）：抽屉式 SSE 只在面板展开时连。
  workerCardsEs: null,     // /api/agent-board/events（worker 面板专用连接）
  workerCardsSid: null,    // 上面这条 SSE 属于哪个会话
  // 绑定卡片详情页：打开某张卡后整面板切成详情视图，返回/收起时清空。
  // 回复草稿与等待状态放在 state 里，SSE 重绘不会丢正在输入的内容。
  wcDetail: { sid: '', taskId: '', tab: 'overview', filter: 'all' },
  // attachments 按 task_id 存回复草稿附件：SSE 重绘/切卡不会把已贴的图挂错卡片。
  wcReply: { taskId: '', draft: '', notice: null, wait: null, freshKey: '', attachments: {} },
  boardEsOpen: false,      // SSE 已收到 ready（断线后由 EventSource 自动重连）
  boardSyncTimer: 0,       // 事件合并后的延迟刷新定时器
  boardFallbackTimer: 0,   // SSE 断线/长时间静默时的低频兜底定时器
  boardPending: new Map(), // task_id -> 最近一条 delta（事件合并）
  boardSeenSeq: new Map(), // task_id -> 已接收的最大 seq（双 SSE 连接去重）
  boardNeedFull: false,    // 收到无法按卡增量处理（或重连）的变更
  boardSyncing: false,     // 增量刷新进行中
  boardDirty: false,       // 刷新进行中又收到新事件
  boardLastFullAt: 0,      // 最近一次全量快照完成时间
  boardLastError: '',      // 最近一次后台刷新失败的原因（不清空已有看板）
  drafts: {},         // sessionId -> {text, attachments}
  attached: [],       // 待发送附件：[{kind:'image',media_type,data} | {kind:'file',name,size,path}]
  nsAttached: [],     // images staged in the new-session composer
  // workspace sidebar
  showSearch: false,
  searchQuery: '',
  viewGroup: 'workspace', // 'workspace' | 'none'
  viewSort: 'updated',     // 'manual' | 'updated'
  collapsedGroups: new Set(),
  // history pagination: the server replays only the tail window over SSE;
  // older events page in via GET /history. historyBuf holds every event loaded
  // so far (oldest first), histBase is the absolute index of historyBuf[0] in
  // the full merged sequence, histRenderedFrom the index within historyBuf of
  // the oldest rendered event. Remaining = histBase + histRenderedFrom.
  historyBuf: [],      // loaded events (oldest first)
  hotStart: undefined, // 紧凑回放：热窗口首条绝对下标（轨迹页补齐到此处）
  hotHints: [],        // 早于 histBase 的未读计数和任务折叠数据，不当作消息渲染
  historyGeneration: 0, // 换会话 / 重连 / 回滚后丢弃旧的分页响应
  histBase: 0,         // absolute index of historyBuf[0] in the full sequence
  histRenderedFrom: 0, // index in historyBuf of the oldest rendered event
  loadingMore: false,  // a history page fetch is in flight
  replaying: false,    // true until the server sends the replay_end marker
  renderingHistory: false, // 正在渲染回放/翻页历史（旧 status 事件不触发 flushPending 等副作用）
  stats: null,         // {turns, steps, firstTs, lastTs} for the current session
  live: null,          // live partial-stream state: {msgId, blocks:[{kind,el,bodyEl,buf,done,taken,raf}]}
  // 任务面板折叠状态，见「任务列表面板」段；数据源是 historyBuf
  taskFold: { tasks: {}, order: [], pendingCreates: {}, pendingLists: {}, todos: null },
  taskPanelOpen: true,   // 面板展开；未手动操作过：全完成自动收起、来新任务自动展开
  taskPanelTouched: false, // 本会话手动开合过 → 停止自动开合
  slashCommandsCache: (() => { try { return JSON.parse(localStorage.getItem('cc-webui:slash-cache') || '{}'); } catch { return {}; } })(),
};

// 切换会话时首屏只渲染最新 N 条事件，向上滚动点「加载更多」再翻页
const HISTORY_PAGE = 50;

// 收集当前 session 的待发送内容
function draft() {
  if (!state.current) return { text: '', attachments: [] };
  const id = state.current.id;
  if (!state.drafts[id]) state.drafts[id] = { text: '', attachments: [] };
  return state.drafts[id];
}

// ---------- theme ----------
function applyTheme(t, persist) {
  document.documentElement.dataset.theme = t;
  $('#hljs-light').disabled = t === 'dark';
  $('#hljs-dark').disabled = t !== 'dark';
  const btn = $('#btn-theme');
  if (btn) btn.innerHTML = `<i data-lucide="${t === 'dark' ? 'sun' : 'moon'}"></i>`;
  renderIcons(btn);
  // 已挂载的沙箱 iframe 是 opaque origin，变量得由宿主推过去（重建 iframe 会
  // 丢掉页面内状态，所以不拆了重挂）
  syncHtmlFrameThemes();
  syncMermaidThemes();
  if (persist) localStorage.setItem('cc-webui-theme', t);
}
$('#btn-theme').onclick = () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  applyTheme(next, true);
};

// ---------- 字体大小（设置里调，存 localStorage，仅当前浏览器生效） ----------
// 只改 html 上的 --fs-scale（100–160%，步进 5）：style.css / card-panel.css 的
// 所有字号（包括原先写死的 px 字号）都乘它，间距与控件高度不跟着放大——小屏上
// 放大文字不会像浏览器缩放那样把上下工具条一起撑大、挤掉中间的对话区。
// index.html 首屏内联脚本读同一个 key，避免刷新时先小后大闪一下。
const FONT_SIZE_KEY = 'cc-webui-font-size';
const FONT_SIZE_MIN = 100;
const FONT_SIZE_MAX = 160;
const FONT_SIZE_DEFAULT = 100;
const FONT_SIZE_STEP = 5;
function normalizeFontSize(value) {
  const n = parseInt(value, 10);
  if (!isFinite(n)) return FONT_SIZE_DEFAULT;
  const clamped = Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, n));
  return Math.round(clamped / FONT_SIZE_STEP) * FONT_SIZE_STEP;
}
function fontSizePref() {
  try {
    return normalizeFontSize(localStorage.getItem(FONT_SIZE_KEY) || FONT_SIZE_DEFAULT);
  } catch (_) {
    return FONT_SIZE_DEFAULT;
  }
}
function applyFontSize(pct, persist) {
  const n = normalizeFontSize(pct);
  document.documentElement.style.setProperty('--fs-scale', String(n / 100));
  const slider = $('#pref-font-size');
  if (slider && Number(slider.value) !== n) slider.value = String(n);
  const readout = $('#font-size-val');
  if (readout) readout.textContent = n + '%';
  if (persist) {
    try { localStorage.setItem(FONT_SIZE_KEY, String(n)); } catch (_) {}
  }
  // 工作区终端的 xterm 字号是具体像素，不走 CSS 变量，跟着同步一下。
  if (typeof termSyncFontSize === 'function') termSyncFontSize();
  return n;
}

// lucide icons: replace <i data-lucide="xxx"> with <svg>....
// Falls back to inner text if lucide isn't loaded.
function renderIcons(root) {
  const scope = root || document;
  if (!window.lucide || !window.lucide.createElement) {
    console.warn('[lucide] not loaded yet');
    return;
  }
  // lucide 内部把 "chevron-down" 转 "ChevronDown" 再去查 icons map（属性值是 kebab-case）
  const all = window.lucide.icons || {};
  const wanted = [
    'moon', 'sun', 'plus',
    'chevron-down', 'paperclip', 'square', 'terminal', 'trash-2',
    'copy', 'check', 'x', 'send',
    'alert-triangle', 'file', 'file-text', 'file-plus', 'terminal-square',
    'rotate-ccw', 'pencil', 'search',
    'more-horizontal', 'archive', 'archive-restore', 'git-fork', 'git-branch',
    'flag', 'flag-off',
    'settings-2', 'arrow-up', 'settings', 'bar-chart-3',
    'menu', 'more-vertical', 'send-horizontal', 'folder',
    'panel-left-close', 'panel-left-open', 'list-collapse',
    // 工作区面板（右侧文件区）：开关按钮 + 文件树/预览里的图标
    'panel-right', 'git-compare', 'external-link', 'code', 'download',
    'globe', 'arrow-left', 'arrow-right', 'rotate-cw', 'hand',
    'file-code', 'file-image', 'chevron-right', 'refresh-cw',
    'panel-right-close', 'panel-right-open', // 文件树折叠/展开
    'bot', 'users',
    'list-todo', 'circle', 'circle-check',
    'target', // Session Goals 的目标条靶心（§12）
    'message-circle-question', // 待回答 toast 的问号图标（§11，一直漏了，白名单外的 data-lucide 会渲染成空壳）
    'sliders-horizontal',
    'scroll-text', // 角色提示编辑器入口（composer 左下）
    'compass', // 工作区开始页
    'columns-2', // 工作区分屏
    'maximize-2', 'minimize-2', // 工作区全屏切换
  ];
  // lucide 自动 kebab→Pascal，所以 icons map 的 key 也用 PascalCase
  const toPascal = (s) =>
    s.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase())
     .replace(/^[a-z]/, (c) => c.toUpperCase());
  // 内嵌的 lucide.createIcons 不认 scope，还会替换已生成的 svg[data-lucide]。
  // 只转换本次插入的占位符（也支持离线片段），避免一个回滚按钮重画整页图标。
  const templates = renderIcons.templates || (renderIcons.templates = new Map());
  for (const node of scope.querySelectorAll('i[data-lucide]')) {
    const name = node.dataset.lucide;
    if (!wanted.includes(name)) continue;
    if (!templates.has(name)) {
      const icon = all[toPascal(name)];
      if (!icon) continue;
      const svg = window.lucide.createElement(icon);
      svg.setAttribute('stroke-width', '1.75');
      svg.setAttribute('data-lucide', name);
      svg.classList.add('lucide', 'lucide-' + name);
      templates.set(name, svg);
    }
    const svg = templates.get(name).cloneNode(true);
    svg.classList.add(...node.classList);
    node.replaceWith(svg);
  }
}

// ---------- API ----------
async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  });
  if (res.status === 401) {
    // 带上当前地址（不含 token）再过登录页，登录成功后能回到 ?view=board 这类深链。
    location.href = '/login.html?next=' + encodeURIComponent(location.pathname + location.search) + location.hash;
    throw new Error('unauthorized');
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `HTTP ${res.status}`);
  }
  return res.json();
}

// ---------- 任务完成通知（系统横幅 + 提示音） ----------
// 开关存 localStorage，跟着浏览器走：多个终端同时连着时各自决定是否提醒。
// 触发源是 loadSessions() 轮询后的 running 状态 diff（SSE 只订阅当前打开的
// 会话，轮询才能覆盖其他会话）。两轮之间的调度间隙 running=false 但
// queued>0，要求队列排空才算整轮跑完；interrupted（主动停止）不提醒。
// last_error 每轮结束时被后端覆盖（成功清空），所以 diff 时读到的就是本轮结果。
// 同一个 diff 也负责打「未读完成」标记（见下），通知可关，未读标记始终打。
const NOTIFY_KEY = 'cc-webui-notify';
function notifyPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem(NOTIFY_KEY) || '{}');
    return { banner: p.banner !== false, sound: p.sound !== false }; // 默认全开
  } catch (_) {
    return { banner: true, sound: true };
  }
}
function saveNotifyPrefs(p) {
  localStorage.setItem(NOTIFY_KEY, JSON.stringify(p));
}

// ---------- 未读 / TODO 徽标（会话状态点 + 工作区栏计数） ----------
// 未读（蓝点）：会话本轮跑完但还没点开过；服务端在 turn_end / 出错时置位，
// 客户端点开即清除。TODO（橙黄点）：用户从三点菜单人工标注的「过会儿回来问
// 跑完了么」，发送下一条消息时自动清除。两者都存服务端（db.json），多端一致
// ——旧的 localStorage 蓝点只标在看到任务跑完的那一端，别的端读过了仍蓝点。
function patchSessionFlag(id, flags) {
  // 乐观更新本地缓存并立刻重渲染，再异步落库；失败则重拉整表兜底。这样点开
  // 会话 / 标待办时蓝橙点即时消失，不必等 PATCH 回包。
  const apply = (list) => {
    if (!list) return;
    for (const s of list) {
      if (s.id !== id) continue;
      if ('unread' in flags) s.unread = flags.unread;
      if ('todo' in flags) s.todo = flags.todo;
    }
  };
  apply(state.sessions);
  apply(state.archived);
  if (state.current && state.current.id === id) {
    if ('unread' in flags) state.current.unread = flags.unread;
    if ('todo' in flags) state.current.todo = flags.todo;
  }
  renderSessionList();
  renderWsActivity();
  api(`/api/sessions/${id}`, { method: 'PATCH', body: JSON.stringify(flags) })
    .catch(() => loadSessions());
}

// sessionId -> 活跃（running 或 queued>0）；每轮轮询把快照存 localStorage，下次打开
// 页面时拿它当基线——关页期间跑完的任务也能检出并标未读（但属旧闻，不弹横幅/出声，
// 通知只给在线转变）。没有快照时（首次使用）纯建基线，不把存量活跃当转变。
// 注意快照要把 queued 也算活跃：两轮之间的调度间隙 running=false 但 queued>0，
// 若只记 running，间隙那轮会把「曾在跑」的记忆冲掉，队列排空时就检不出完成了。
const RUN_SNAPSHOT_KEY = 'cc-webui-running-snapshot';
let runPrev = null;
function diffRunningSessions(list) {
  const boot = runPrev === null;
  let prev = runPrev;
  if (!prev) {
    try { prev = JSON.parse(localStorage.getItem(RUN_SNAPSHOT_KEY) || 'null'); } catch { prev = null; }
  }
  const now = {};
  for (const s of list) now[s.id] = !!(s.status && (s.status.running || s.status.queued > 0));
  runPrev = now;
  try { localStorage.setItem(RUN_SNAPSHOT_KEY, JSON.stringify(now)); } catch {}
  if (!prev) return;
  for (const s of list) {
    if (!prev[s.id]) continue; // 只有 活跃 → 停止 的转变才算跑完
    const st = s.status || {};
    if (st.running || st.queued > 0) continue;
    const err = st.last_error || '';
    if (err === 'interrupted') continue;
    const watching = state.current && state.current.id === s.id && document.visibilityState === 'visible';
    if (watching) {
      // 服务端在 turn_end 已置 unread；此刻用户正盯着该会话，结果就在眼前，
      // 清掉它——既避免眼前闪一下蓝点，也让其他端看到「已读」。非观看端不动：
      // 服务端已置位，下方渲染自然是蓝点。
      if (s.unread) patchSessionFlag(s.id, { unread: false });
    }
    if (!boot) notifyTurnDone(s, err);
  }
}

function notifyTurnDone(s, err) {
  const prefs = notifyPrefs();
  const title = (err ? '任务出错：' : '任务完成：') + (s.name || '会话');
  const body = err ? String(err).slice(0, 120) : (s.cwd || '');
  if (prefs.sound) playNotifySound(!!err);
  if (prefs.banner) showBannerNotify(title, body, s.id);
}

// 系统横幅通知。点击聚焦窗口并打开对应会话；tag 防止同一会话的通知堆叠。
function showBannerNotify(title, body, sessionId) {
  if (!('Notification' in window)) return;
  if (Notification.permission !== 'granted') return; // 授权在设置页/首次交互时请求
  try {
    const n = new Notification(title, {
      body,
      icon: '/icons/icon-192.png',
      tag: 'cc-webui-done-' + sessionId,
    });
    n.onclick = () => {
      window.focus();
      if (sessionId) openSession(sessionId).catch(() => {});
      n.close();
    };
  } catch (_) {}
}

// 提示音用 Web Audio 合成，无需音频文件。完成 = 上行双音；出错 = 下行双音；
// 待回答提问 = 三声「叮咚」强调（低频双音在忙碌的会话里太轻）。
let audioCtx = null;
function getAudioCtx() {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  if (!audioCtx) audioCtx = new AC();
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  return audioCtx;
}
function playTones(notes, gap = 0.18) {
  const ctx = getAudioCtx();
  if (!ctx) return;
  notes.forEach((freq, i) => {
    const t0 = ctx.currentTime + i * gap;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0, t0);
    gain.gain.linearRampToValueAtTime(0.18, t0 + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.001, t0 + gap - 0.02);
    osc.connect(gain).connect(ctx.destination);
    osc.start(t0);
    osc.stop(t0 + gap);
  });
}
function playNotifySound(isError) {
  playTones(isError ? [440, 330] : [659.25, 880]);
}
function playAskSound() {
  playTones([880, 1174.66, 880], 0.14);
}

// autoplay 策略：AudioContext 与通知权限请求都要求用户手势上下文。
// 在首次交互时一次性预热/请求，之后轮询回调里才能真正出声、弹横幅。
let notifyUnlocked = false;
document.addEventListener('pointerdown', () => {
  if (notifyUnlocked) return;
  notifyUnlocked = true;
  const prefs = notifyPrefs();
  if (prefs.sound) getAudioCtx();
  if (prefs.banner && 'Notification' in window && Notification.permission === 'default') {
    Notification.requestPermission().catch(() => {});
  }
}, { capture: true });

// ---------- 待回答提问的强提示（页内浮层 + 侧栏徽标 + 一键跳转） ----------
// 为什么不用系统横幅：横幅要先授权、点了还得把窗口拉到前台，而提问有 55s
// 硬超时（helper 到点自动拒绝；AskUserQuestion 那档让模型稍后重问）。所以必须
// 有一个「没授权也在、不聚焦窗口也在、点一下直接落到卡片上」的页内浮层。
//
// 触发源有三条，按提问 id 去重，谁先到谁弹：
//   1. SSE permission_request —— 当前打开的会话；群视图里是成员转发来的卡
//   2. loadSessions() 轮询 diff —— 覆盖所有会话 + 群。SSE 只订阅当前会话，
//      「别的会话在提问」只有轮询看得见（5s 一跳，55s 窗口内绰绰有余）
//   3. fetchPendingPermissions —— 刷新/重连后补回的未决卡
const ASK_TOAST_KEY = (id) => 'ask:' + id;
const ASK_TOAST_MAX = 3;
const ASK_TOAST_GONE = 4200; // 超时后浮层再停留多久才自己退场

function toastLayer() {
  let el = $('#toast-layer');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast-layer';
    document.body.appendChild(el);
  }
  return el;
}

// 幂等：同一个 id 再触发只刷新内容，不叠加第二条。定时器挂在 rec 上，
// dropToast 一并清掉——浮层被挤掉、撤下或超时时都不留后台 tick。
// 退场走 .leaving 动画再摘节点，所以「还在淡出」的条目不计入占位（见 pushToast）。
function dropToast(id) {
  const rec = state.toasts[id];
  if (!rec) return;
  delete state.toasts[id];
  (rec.timers || []).forEach((t) => { clearTimeout(t); clearInterval(t); });
  rec.el.classList.add('leaving');
  setTimeout(() => rec.el.remove(), 180);
}

function fillToast(rec, t) {
  const el = rec.el;
  el.querySelector('.toast-title').textContent = t.title || '';
  el.querySelector('.toast-body').textContent = t.body || '';
  const acts = el.querySelector('.toast-actions');
  acts.innerHTML = '';
  for (const a of t.actions || []) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'toast-btn' + (a.primary ? ' primary' : '');
    b.textContent = a.label;
    b.onclick = (e) => { e.stopPropagation(); a.onClick(); };
    acts.appendChild(b);
  }
  el.classList.toggle('clickable', !!t.onClick);
  el.onclick = t.onClick || null;
}

function pushToast(t) {
  const layer = toastLayer();
  const exist = state.toasts[t.id];
  if (exist) { fillToast(exist, t); return exist; }
  // 超量时挤掉最早的一条（连它的定时器一起）。正在淡出的条目已从 state.toasts
  // 摘掉、节点 180ms 后才消失，所以只数「还在场上」的，否则会误挤。
  const alive = () => [...layer.children].filter((c) => !c.classList.contains('leaving'));
  while (alive().length >= ASK_TOAST_MAX) {
    const old = alive()[0];
    let dropped = false;
    for (const id of Object.keys(state.toasts)) {
      if (state.toasts[id].el === old) { dropToast(id); dropped = true; break; }
    }
    if (!dropped) old.remove();
  }
  const el = document.createElement('div');
  el.className = 'toast' + (t.kind ? ' toast-' + t.kind : '');
  el.innerHTML =
    '<div class="toast-icon"><i data-lucide="message-circle-question"></i></div>' +
    '<div class="toast-main"><div class="toast-title"></div><div class="toast-body"></div></div>' +
    '<div class="toast-side"><span class="toast-timer"></span>' +
    '<button class="toast-x" type="button" title="关闭"><i data-lucide="x"></i></button></div>' +
    '<div class="toast-actions"></div>';
  el.querySelector('.toast-x').onclick = (e) => { e.stopPropagation(); dropToast(t.id); };
  layer.appendChild(el);
  const rec = { el, timers: [] };
  state.toasts[t.id] = rec;
  fillToast(rec, t);
  renderIcons(el);
  return rec;
}

// raiseAskToast：一条未决提问 → 常驻浮层（倒计时 + 「去回答」）。同一 id 只弹一次。
function raiseAskToast(ask, ctx) {
  if (!ask || !ask.id) return null;
  const key = ASK_TOAST_KEY(ask.id);
  if (state.toasts[key]) return state.toasts[key];
  // Personal Agent：队列视图正开着时这条提问就在队列顶上，不再压一条横幅盖住队列头
  if (typeof agentAbsorbBanner === 'function' && agentAbsorbBanner(key)) return null;
  const rec = pushToast({
    id: key,
    kind: 'ask',
    title: '模型在提问 · ' + (ctx.where || '会话'),
    body: ask.question || ask.header || '（模型在等你回答）',
    onClick: () => gotoAsk(ask, ctx),
    actions: [{ label: '去回答', primary: true, onClick: () => gotoAsk(ask, ctx) }],
  });
  // 倒计时按服务端给的创建时间算，刷新页面后也和 55s 硬超时对齐
  const deadline = (ask.ts || Date.now()) + PERM_TIMEOUT_S * 1000;
  const timerEl = rec.el.querySelector('.toast-timer');
  const paint = () => {
    const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    timerEl.textContent = left > 0 ? left + 's' : '已超时';
    rec.el.classList.toggle('urgent', left > 0 && left <= 15);
    return left;
  };
  const timer = setInterval(() => {
    if (paint() > 0) return;
    clearInterval(timer);
    // 超时后卡片已作废（模型会重问），留几秒说明白再退场，别留一条点不动的僵尸提示
    rec.el.classList.add('expired');
    rec.timers.push(setTimeout(() => dropToast(key), ASK_TOAST_GONE));
  }, 500);
  rec.timers.push(timer);
  paint();
  if (notifyPrefs().sound) playAskSound();
  return rec;
}

// gotoAsk：从浮层跳到那张卡。跨会话要开一次会话、群成员卡要开一次群视图；
// 两处的「补未决卡」都是异步 fire-and-forget，所以定位靠轮询等它出现。
async function gotoAsk(ask, ctx) {
  dropToast(ASK_TOAST_KEY(ask.id));
  if (typeof agentFocusItem === 'function' && agentFocusItem('ask:' + ask.id)) return; // Personal Agent：在队列里作答
  try {
    if (ctx.gid && !(state.currentGroup && state.currentGroup.id === ctx.gid)) {
      await openGroup(ctx.gid);
    } else if (ctx.sid && !(state.current && state.current.id === ctx.sid)) {
      await openSession(ctx.sid);
    }
  } catch (_) { /* 跳不过去也要把提示撤了，别留着误导 */ }
  await focusAskCard(ask.id);
}

async function focusAskCard(askId) {
  for (let i = 0; i < 25; i++) {
    const e = state.permCards[askId];
    if (e && e.wrap && !e.locked) {
      e.card.classList.remove('ask-flash');
      void e.card.offsetWidth; // 强制重排，让闪烁动画能重播
      e.card.classList.add('ask-flash');
      const first = e.card.querySelector('.perm-opt') || e.card.querySelector('.perm-btn');
      if (first) first.focus({ preventScroll: true });
      return true;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

// 轮询 diff：把「谁在提问」的全集和上一拍比一次。SSE 只覆盖当前打开的会话，
// 别的会话只有这条 5s 轮询能看见——也顺带兜住刷新后仍在等的那张卡。
function diffPendingAsks() {
  const live = new Set();
  const fresh = [];
  const collect = (asks, ctx) => {
    for (const a of asks || []) {
      live.add(a.id);
      fresh.push({ ask: a, ctx });
    }
  };
  for (const s of state.sessions) {
    collect(s.pending_asks, { sid: s.id, where: s.name || '未命名会话' });
  }
  for (const g of state.groups || []) {
    for (const a of g.pending_asks || []) {
      collect([a], {
        gid: g.id,
        where: (a.member_name ? a.member_name + '（' : '') + (g.name || '群聊') + (a.member_name ? '）' : ''),
      });
    }
  }
  for (const { ask, ctx } of fresh) raiseAskToast(ask, ctx);
  // 已回答/已超时的提问下一拍就从列表里消失：提示随之撤掉（不必等 resolve 事件，
  // 那一路只覆盖当前会话，跨会话时只有这里能撤）
  for (const id of Object.keys(state.toasts)) {
    if (id.startsWith('ask:') && !live.has(id.slice(4))) dropToast(id);
  }
}

// ---------- sessions list ----------
// ---------- 测试预览数据 ----------
// 只有 config 打开 agent_board_mock_busy 且 URL 带 ?preview_workers=N 时才生效。
// 生产配置默认关闭；它只改前端 state，不写服务端数据。
const PREVIEW_WORKER_NAMES = [
  '风险识别-Skill打包', 'AgentDeck-规范调整', 'Verify-生产发布', 'AgentDeck-卡片自动化',
  '鸿蒙CUID指标', '编译集群管理', 'Verify-跨平台验收', 'AgentDeck-轨迹A2A',
  'AgentDeck-浏览器能力', '风险识别-EP集成', '主Agent派工-落账脚本', 'Q4规划-风险状态机方案',
];

function previewWorkerCount() {
  if (!state.boardMockBusyAvailable) return 0;
  const raw = new URLSearchParams(location.search).get('preview_workers') || '';
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, PREVIEW_WORKER_NAMES.length) : 0;
}

function applyPreviewWorkers() {
  const count = previewWorkerCount();
  if (!count) {
    state.previewWorkers = false;
    return;
  }
  const now = '2026-11-03 22:00:00';
  let main = (state.sessions || []).find((s) => s.main_agent);
  if (!main) {
    main = {
      id: 'preview-main', name: '主 Agent', cwd: state.home || '',
      main_agent: true, resident: true, status: { running: false, queued: 0 }, updated_at: now,
    };
    state.sessions = (state.sessions || []).concat(main);
  }
  const workers = (state.sessions || [])
    .filter((s) => s && s.id && !s.main_agent && !String(s.id).startsWith('preview-'))
    .slice(0, count);
  for (const w of workers) {
    w.status = { running: true, queued: 0 };
    w.updated_at = now;
  }
  state.agentBoard = {
    source: 'preview',
    counts: { 进行中: workers.length },
    projects: ['AgentDeck'],
    tasks: workers.map((w, i) => ({
      id: `PREVIEW-${i + 1}`,
      title: `预览任务 ${i + 1} · ${w.name || w.peer_name || 'worker'}`,
      status: '进行中',
      project: 'AgentDeck',
      worker: w.peer_name || w.name,
      session: w.id,
      updated_at: now,
    })),
  };
  state.mainAgentBoardAt = Date.now() + 3600 * 1000;
  state.previewWorkers = true;
}

async function loadSessions() {
  // lite=1 省掉全量会话里的 slash_commands / role_prompt / resume_command：
  // 这些只有当前打开的会话用得到（openSession 走 GET /api/sessions/{id} 拿完整版）。
  const [active2, archived] = await Promise.all([
    api('/api/sessions?lite=1'),
    api('/api/sessions?archived=true&lite=1').catch(() => []),
  ]);
  state.sessions = active2;
  state.archived = archived;
  applyPreviewWorkers();
  diffRunningSessions(active2);
  syncCurrentStatus(active2);
  diffPendingAsks();
  renderSessionList();
  renderArchiveList();
  renderWsActivity();
  // worker 上线/归档会改变「发往」收件人是否可选；会话列表刷新后同步一次。
  boardRecipientSyncWorkerState();
  loadGroups().catch(() => {}); // 群列表随会话轮询一起刷新（量小）
  // Personal Agent 的看板深链要等会话列表就位再解析主 Agent；钩子每次轮询都调，消费一次后空转。
  if (typeof agentOnSessionsLoaded === 'function') agentOnSessionsLoaded();
  if (typeof agentOnPoll === 'function') agentOnPoll(); // Personal Agent 模式：刷新「需要你」队列
}

// 轮询兜底：state.current.status 只由 SSE 的 status 事件与显式回读更新，5s 轮询
// 一直没管它。SSE 一旦漏掉 turn_end（连接抖动、回放窗口内的竞态、进程被杀留下的
// 悬挂 turn_start），isRunning() 就永远为真——composer 会把后续消息全扣进待发送
// 队列，表现正是「发了消息一直 running、没有回复」。这里按轮询到的真实状态对齐，
// 翻到 idle 时补交被扣住的消息，让前端自己恢复，不用等用户刷新。
function syncCurrentStatus(list) {
  const cur = state.current;
  if (!cur || !cur.id) return;
  const s = list.find((x) => x.id === cur.id);
  if (!s || !s.status) return;
  const was = !!(cur.status && cur.status.running);
  const wasQueued = (cur.status && cur.status.queued) || 0;
  const running = !!s.status.running;
  const queued = s.status.queued || 0;
  cur.status = { running, queued };
  if (was === running && wasQueued === queued) return;
  updateStatusUI(cur.status);
  // 回放期间不补交：flushHistory 会在回放结束后按最新状态统一处理。
  if (was && !running && !state.replaying) flushPending();
}

function statusDot(s) {
  // 待回答的提问压过一切运行态：它有 55s 硬超时，红点脉冲是唯一「现在就得动」
  if ((s.pending_asks || []).length) return 'dot ask';
  if (s.status.running) return 'dot running';
  if (s.status.queued > 0) return 'dot queued';
  if (s.status.last_error && s.status.last_error !== 'interrupted') return 'dot error';
  if (s.todo) return 'dot todo';      // 人工标注：过会儿回来问跑完了么 → 橙黄
  if (s.unread) return 'dot unread';  // 跑完未查看 → 蓝，点开恢复灰
  return 'dot';
}

function timeAgo(ts) {
  const d = new Date(ts);
  const diff = (Date.now() - d.getTime()) / 1000;
  if (diff < 60) return '刚刚';
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  return d.toLocaleDateString();
}

function formatMsgTime(ts) {
  const d = ts ? new Date(ts) : new Date();
  if (isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function shortenPath(p) {
  if (state.home && (p === state.home || p.startsWith(state.home + '/'))) {
    return '~' + p.slice(state.home.length);
  }
  return p;
}

// 折叠的目录组（按 cwd 记，localStorage 持久化）
const collapsedGroups = new Set(
  JSON.parse(localStorage.getItem('cc-webui-collapsed-groups') || '[]')
);
function saveCollapsedGroups() {
  localStorage.setItem('cc-webui-collapsed-groups', JSON.stringify([...collapsedGroups]));
}

// ---------- session-item rendering ----------
function sessionItemHTML(s, opts = {}) {
  const active = state.current && state.current.id === s.id ? ' active' : '';
  // 常驻会话只留紫点一个（运行态合并成紫点脉冲）；非常驻走原状态点，
  // 避免两个点并排的视觉噪音。
  const mark = s.resident
    ? `<span class="resident-mark on${s.status.running ? ' running' : ''}"></span>`
    : `<span class="${statusDot(s)}"></span>`;
  return `
    <button class="icon-btn menu-btn" title="更多操作" data-menu-for="${s.id}"><i data-lucide="more-horizontal"></i></button>
    <div class="name">${mark}<span class="name-text"></span>${askFlagHTML(s.pending_asks)}</div>
    <div class="meta">
      <span class="profile-tag"></span>
      <span class="time">${timeAgo(s.updated_at)}</span>
    </div>`;
}

// buildSessionRow renders one sidebar row. opts.worker marks a session spawned
// by another agent (parent_id non-empty); those are grouped by their own cwd and
// get a small Worker icon before the name so they are distinguishable from
// sessions created directly in the directory. opts.parentName feeds the tooltip.
function buildSessionRow(s, opts = {}) {
  const item = document.createElement('div');
  item.className = 'session-item' + (state.current && state.current.id === s.id ? ' active' : '');
  item.dataset.sessionId = s.id;
  item.innerHTML = sessionItemHTML(s);
  if (opts.worker) {
    item.classList.add('sess-worker');
    const mark = document.createElement('span');
    mark.className = 'sess-worker-mark';
    mark.title = opts.parentName ? `Worker · 由 ${opts.parentName} 创建` : 'Worker · 由其他会话创建';
    mark.setAttribute('aria-label', 'Worker');
    mark.innerHTML = '<i data-lucide="bot"></i>';
    const nameRow = item.querySelector('.name');
    // dot → Worker 图标 → 名字（与 Demo S1 一致，不占名字宽度）。
    nameRow.insertBefore(mark, nameRow.querySelector('.name-text'));
  }
  bindSessionItem(item, s);
  if (opts.worker) {
    const line = opts.parentName ? `Worker · 由 ${opts.parentName} 创建` : 'Worker · 由其他会话创建';
    item.title = [item.title, line].filter(Boolean).join('\n');
  }
  return item;
}
// 「待回答」行内标签：提问不进消息流、只停在输入框上方的 dock，人不在这个会话
// 时侧栏这行是唯一的线索，所以给它一个和状态点同级的常驻标签。
function askFlagHTML(asks) {
  const n = (asks || []).length;
  if (!n) return '';
  return `<span class="ask-flag">待回答${n > 1 ? ' ' + n : ''}</span>`;
}
function askTip(asks) {
  const list = asks || [];
  if (!list.length) return '';
  return '⚠ 待回答：\n' + list.map((a) => (a.header ? a.header + '：' : '') + (a.question || '')).join('\n');
}

function bindSessionItem(item, s, isArchived = false) {
  // 待回答提问：整行底色脉动（光靠状态点太弱，扫侧栏时几乎看不见）
  item.classList.toggle('has-ask', (s.pending_asks || []).length > 0);
  item.dataset.updatedAt = s.updated_at;
  item.querySelector('.name-text').textContent = s.name;
  item.querySelector('.profile-tag').textContent = s.provider || s.cli;
  const tip = `${s.cli} / ${s.provider} · ${s.cwd}`;
  // 引擎侧 session id（claude transcript / 文件锁 / opencode ses_…）挂在 tooltip 上，
  // 便于从文件名里的 sid 反查对应会话时核对。
  const ask = askTip(s.pending_asks);
  item.title = [ask, tip, s.claude_session_id].filter(Boolean).join('\n');
  item.onclick = (e) => {
    if (e.target.closest('.menu-btn')) return; // let menu-btn handle its own
    openSession(s.id);
  };
  item.querySelector('.menu-btn').onclick = (e) => {
    e.stopPropagation();
    openSessionMenu(s, item, isArchived);
  };
}

// ---------- sessions list rendering (filtered + grouped) ----------
// 工作区栏活动指示：运行中（含排队）计数 + 跑完未查看计数；都没有时隐藏。
// 徽章复用 .dot 配色，与会话列表里的状态点一致。
function renderWsActivity() {
  const el = $('#ws-activity');
  if (!el) return;
  let running = 0, unread = 0, todo = 0, asking = 0;
  for (const s of state.sessions) {
    const st = s.status || {};
    if (st.running || st.queued > 0) running++;
    if (s.unread) unread++;
    if (s.todo) todo++;
    if ((s.pending_asks || []).length) asking++;
  }
  // 群聊同样算：成员的提问卡只在群视图里，不进单聊列表
  for (const g of state.groups || []) {
    if ((g.pending_asks || []).length) asking++;
  }
  // 已删除的会话不再出现在 state.sessions，徽标随之自然消失，无需本地清理。
  el.innerHTML = '';
  if (!running && !unread && !todo && !asking) { el.classList.add('hidden'); return; }
  el.classList.remove('hidden');
  if (asking) {
    const b = document.createElement('span');
    b.className = 'ws-badge';
    b.dataset.kind = 'pending';
    b.title = `${asking} 个会话/群在等你回答，点击查看`;
    b.innerHTML = `<span class="dot ask"></span>待回答 ${asking}`;
    bindWsBadge(b, 'pending');
    el.appendChild(b);
  }
  if (running) {
    const b = document.createElement('span');
    b.className = 'ws-badge';
    b.dataset.kind = 'running';
    b.title = `${running} 个任务运行中，悬停或点击查看`;
    b.innerHTML = `<span class="dot running"></span>${running}`;
    bindWsBadge(b, 'running');
    el.appendChild(b);
  }
  if (unread) {
    const b = document.createElement('span');
    b.className = 'ws-badge';
    b.dataset.kind = 'unread';
    b.title = `${unread} 个任务已完成，点击查看`;
    b.innerHTML = `<span class="dot unread"></span>${unread}`;
    bindWsBadge(b, 'unread');
    el.appendChild(b);
  }
  if (todo) {
    const b = document.createElement('span');
    b.className = 'ws-badge';
    b.dataset.kind = 'todo';
    b.title = `${todo} 个会话待回看，点击查看`;
    b.innerHTML = `<span class="dot todo"></span>${todo}`;
    bindWsBadge(b, 'todo');
    el.appendChild(b);
  }
  // 轮询重建徽章时 popover 若还开着，续刷内容——旧徽章被替换后鼠标
  // mouseleave 不会触发，不能让它停在过期数据上
  if (wsPopKind && !$('#ws-pop').classList.contains('hidden')) {
    renderWsPop();
    if (wsPopAnchor) positionWsPop(wsPopAnchor);
  }
}

// ---------- 工作区任务 popover ----------
// 徽章悬停/点击展开对应状态的任务列表，点击条目跳转会话。
// wsPopKind 记录当前打开的类型，轮询刷新 renderWsActivity 时据此续刷。
let wsPopKind = null;
let wsPopAnchor = null;
let wsPopHideTimer = null;

function bindWsBadge(badge, kind) {
  badge.addEventListener('mouseenter', () => openWsPop(kind, badge));
  badge.addEventListener('mouseleave', () => scheduleWsPopHide(250));
  badge.addEventListener('click', (e) => {
    e.stopPropagation(); // 走下方 pointerdown 关闭之前不给 document 级监听机会
    openWsPop(kind, badge);
  });
}

function openWsPop(kind, anchor) {
  cancelWsPopHide();
  wsPopKind = kind;
  wsPopAnchor = anchor;
  renderWsPop();
  // 先解除 hidden 再定位：offsetHeight 在 display:none 时为 0，位置钳制会失真
  $('#ws-pop').classList.remove('hidden');
  positionWsPop(anchor);
}

function closeWsPop() {
  wsPopKind = null;
  wsPopAnchor = null;
  cancelWsPopHide();
  $('#ws-pop').classList.add('hidden');
}

function cancelWsPopHide() {
  if (wsPopHideTimer) { clearTimeout(wsPopHideTimer); wsPopHideTimer = null; }
}

function scheduleWsPopHide(delay) {
  cancelWsPopHide();
  wsPopHideTimer = setTimeout(closeWsPop, delay);
}

function positionWsPop(anchor) {
  const pop = $('#ws-pop');
  const rect = anchor.getBoundingClientRect();
  const pw = 280, ph = pop.offsetHeight || 240;
  let x = rect.left;
  let y = rect.bottom + 6;
  x = Math.max(8, Math.min(x, window.innerWidth - pw - 8));
  if (y + ph > window.innerHeight - 8) y = Math.max(8, rect.top - ph - 6);
  pop.style.left = x + 'px';
  pop.style.top = y + 'px';
}

function renderWsPop() {
  const pop = $('#ws-pop');
  pop.innerHTML = '';
  if (!wsPopKind) return;
  const byNewest = (a, b) => new Date(b.updated_at) - new Date(a.updated_at);
  // 「待回答」不从 state.sessions 里筛：单聊一条、群一条，条目自带跳转目标
  if (wsPopKind === 'pending') return renderWsPopPending();
  let list;
  if (wsPopKind === 'running') {
    list = state.sessions.filter((s) => s.status && (s.status.running || s.status.queued > 0));
  } else if (wsPopKind === 'todo') {
    list = state.sessions.filter((s) => s.todo);
  } else {
    list = state.sessions.filter((s) => s.unread);
  }
  list.sort(byNewest);
  const titleText = wsPopKind === 'running' ? '运行中'
    : wsPopKind === 'todo' ? '待回看' : '已完成';
  const title = document.createElement('div');
  title.className = 'ws-pop-title';
  title.textContent = titleText + `（${list.length}）`;
  pop.appendChild(title);
  if (!list.length) {
    const empty = document.createElement('div');
    empty.className = 'ws-pop-empty';
    empty.textContent = '暂无任务';
    pop.appendChild(empty);
    return;
  }
  for (const s of list) {
    const item = document.createElement('button');
    item.className = 'ws-pop-item';
    const dotKind = wsPopKind === 'running'
      ? (s.status.running ? 'running' : 'queued')
      : wsPopKind === 'todo' ? 'todo' : 'unread';
    const dot = document.createElement('span');
    dot.className = 'dot ' + dotKind;
    const name = document.createElement('span');
    name.className = 'name-text';
    name.textContent = s.name || '未命名会话';
    const meta = document.createElement('span');
    meta.className = 'meta';
    if (wsPopKind === 'running') {
      meta.textContent = s.status.running ? shortenPath(s.cwd || '') : '排队中';
    } else if (wsPopKind === 'todo') {
      meta.textContent = `标注于 ${timeAgo(s.updated_at)}`;
    } else {
      meta.textContent = `完成于 ${timeAgo(s.updated_at)}`;
    }
    item.append(dot, name, meta);
    item.onclick = () => {
      closeWsPop();
      openSession(s.id);
    };
    pop.appendChild(item);
  }
}

// 「待回答」popover：一个待回答的会话/群一条（不是一张卡一条），条目直接带上
// 最老那张卡的跳转目标——最早提问的离 55s 超时最近，该先答它。
function renderWsPopPending() {
  const pop = $('#ws-pop');
  const rows = [];
  for (const s of state.sessions) {
    if ((s.pending_asks || []).length) {
      rows.push({ name: s.name || '未命名会话', asks: s.pending_asks, ctx: { sid: s.id } });
    }
  }
  for (const g of state.groups || []) {
    if ((g.pending_asks || []).length) rows.push({ name: g.name || '群聊', asks: g.pending_asks, ctx: { gid: g.id } });
  }
  rows.sort((a, b) => (a.asks[0].ts || 0) - (b.asks[0].ts || 0));
  const title = document.createElement('div');
  title.className = 'ws-pop-title';
  title.textContent = `待回答（${rows.length}）`;
  pop.appendChild(title);
  for (const r of rows) {
    const ask = r.asks[0];
    const item = document.createElement('button');
    item.className = 'ws-pop-item';
    const dot = document.createElement('span');
    dot.className = 'dot ask';
    const name = document.createElement('span');
    name.className = 'name-text';
    name.textContent = r.name;
    const meta = document.createElement('span');
    meta.className = 'meta';
    const left = Math.max(0, Math.ceil(((ask.ts || Date.now()) + PERM_TIMEOUT_S * 1000 - Date.now()) / 1000));
    meta.textContent = left > 0 ? `${left}s 后超时${r.asks.length > 1 ? ` · ${r.asks.length} 张` : ''}` : '已超时';
    item.append(dot, name, meta);
    item.title = ask.question || '';
    item.onclick = () => {
      closeWsPop();
      gotoAsk(ask, r.ctx);
    };
    pop.appendChild(item);
  }
}

// 鼠标从徽章滑入 popover 时不关；滑出再延迟关
$('#ws-pop').addEventListener('mouseenter', cancelWsPopHide);
$('#ws-pop').addEventListener('mouseleave', () => scheduleWsPopHide(300));

// pointerdown 关闭（同 session-menu 的理由）；落在徽章/popover 上的跳过
document.addEventListener('pointerdown', (e) => {
  if (!wsPopKind) return;
  if (e.target.closest('#ws-pop') || e.target.closest('.ws-badge')) return;
  closeWsPop();
});

// ---------- 主 Agent 置顶头像条 ----------
// main_agent 只是会话上的标记（不是权限）：它让会话钉在侧栏最上方，并作为
// 「一键填入路由规则」的提示。可以同时标记多个——都显示出来，常驻的排前面。
function mainAgentSessions() {
  return (state.sessions || [])
    .filter((s) => s.main_agent)
    .sort((a, b) => {
      const ar = a.resident ? 1 : 0, br = b.resident ? 1 : 0;
      if (ar !== br) return br - ar;
      return new Date(b.updated_at) - new Date(a.updated_at);
    });
}

// 主 Agent 头像旁运行的 worker：只算“任务绑定 + 非 mainAgent + 正在 running”
// 的会话。普通 running 会话没有任务绑定，不会混进来。
function runningMainAgentWorkers() {
  const tasks = (state.agentBoard && state.agentBoard.tasks) || [];
  const sessions = state.sessions || [];
  const byId = new Map();
  const byPeer = new Map();
  for (const s of sessions) {
    byId.set(s.id, s);
    if (s.peer_name) byPeer.set(s.peer_name, s);
  }
  const found = new Map();
  for (const task of tasks) {
    if (!task || task.status === '已完成' || task.status === '已取消') continue;
    if (!task.session && !task.worker) continue;
    let sess = task.session ? byId.get(task.session) : null;
    if (!sess && task.worker) {
      sess = byPeer.get(task.worker) || sessions.find((s) => s.name === task.worker) || null;
    }
    if (!sess || sess.main_agent) continue;
    if (!(sess.status && sess.status.running)) continue;
    if (task.worker && sess.peer_name && task.worker !== sess.peer_name && sess.name !== task.worker) continue;
    const key = sess.id || task.worker;
    const prev = found.get(key);
    if (!prev || String(task.updated_at || '') > String(prev.task.updated_at || '')) {
      found.set(key, {
        sessionId: sess.id,
        name: sess.name || sess.peer_name || task.worker || 'worker',
        task,
      });
    }
  }
  return [...found.values()];
}

// 侧栏可用宽度 → 可见 worker 数。公式与设计 v5 一致：首个 worker 吃掉组间
// gap，再按 firstOverlap 贴到主头像右侧（正=叠上去，负=留间隙，需与 style.css
// 的 --ma-overlap-extra 保持同一口径：firstOverlap = extra - 头像内边距）。
function mainAgentWorkerVisibleCount(availableWidth, mobile) {
  if (typeof mobile !== 'boolean') mobile = (window.innerWidth || 1024) <= 760;
  const cfg = mobile
    ? { item: 48, mainAvatar: 36, avatar: 22, firstOverlap: 4, stepOverlap: 6, gap: 1, tail: 8, max: 12 }
    : { item: 56, mainAvatar: 40, avatar: 26, firstOverlap: 6, stepOverlap: 6, gap: 2, tail: 8, max: 12 };
  const inset = (cfg.item - cfg.mainAvatar) / 2;
  const clusterStart = cfg.item - inset - cfg.firstOverlap;
  const available = Math.max(0, (Number(availableWidth) || 0) - clusterStart - cfg.tail);
  const widthFor = (n) => n * cfg.avatar - Math.max(0, n - 1) * cfg.stepOverlap + cfg.gap + cfg.avatar;
  let n = 0;
  while (n < cfg.max && widthFor(n + 1) <= available) n++;
  return Math.max(2, n);
}

function workerHue(name) {
  let hue = 0;
  for (const ch of String(name || '')) hue = (hue * 31 + ch.codePointAt(0)) % 360;
  return hue;
}

function workerTipText(worker) {
  return `${worker.name || 'worker'} · ${worker.task.title || worker.task.id || '未命名任务'}`;
}

function workerInitial(worker) {
  return nameInitial(worker.name || worker.task.worker || 'worker');
}

function renderWorkerCluster(workers, visible) {
  const wrap = document.createElement('div');
  wrap.className = 'ma-workers';
  const prevIds = new Set(state.maWorkerIds || []);
  const shown = workers.slice(0, visible);
  for (let i = 0; i < shown.length; i++) {
    const worker = shown[i];
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ma-worker' + (prevIds.has(worker.sessionId) ? '' : ' entering');
    btn.style.setProperty('--worker-hue', workerHue(worker.name));
    btn.style.setProperty('--worker-i', i);
    btn.title = workerTipText(worker);
    btn.setAttribute('aria-label', workerTipText(worker));
    btn.textContent = workerInitial(worker);
    btn.onclick = (e) => { e.stopPropagation(); openSession(worker.sessionId); };
    wrap.appendChild(btn);
  }
  const hidden = workers.slice(visible);
  if (hidden.length) {
    const more = document.createElement('span');
    more.className = 'ma-worker-more';
    more.style.setProperty('--worker-i', shown.length);
    more.textContent = `+${hidden.length}`;
    more.title = hidden.map(workerTipText).join('\n');
    wrap.appendChild(more);
  }
  // 退场的 worker 用一个 160ms 的鬼影占位，随后移除；不参与点击。
  const currentIds = new Set(workers.map((w) => w.sessionId));
  const leaving = (state.maWorkerIds || []).filter((id) => !currentIds.has(id));
  for (const id of leaving) {
    const meta = (state.maWorkerMeta && state.maWorkerMeta[id]) || { name: 'worker', title: '' };
    const ghost = document.createElement('span');
    ghost.className = 'ma-worker ma-worker-leaving';
    ghost.style.setProperty('--worker-hue', workerHue(meta.name));
    ghost.textContent = nameInitial(meta.name);
    ghost.title = `${meta.name} · ${meta.title || '已结束'}`;
    wrap.appendChild(ghost);
    setTimeout(() => {
      ghost.remove();
      if (!wrap.childElementCount) wrap.remove();
    }, 180);
  }
  state.maWorkerMeta = {};
  for (const worker of workers) {
    state.maWorkerMeta[worker.sessionId] = { name: worker.name, title: worker.task.title || worker.task.id || '' };
  }
  state.maWorkerIds = workers.map((w) => w.sessionId);
  return wrap;
}

function mainAgentInnerWidth(el) {
  const style = getComputedStyle(el);
  const left = parseFloat(style.paddingLeft) || 0;
  const right = parseFloat(style.paddingRight) || 0;
  return Math.max(0, (el.clientWidth || 360) - left - right);
}

function renderMainAgents() {
  const el = $('#main-agents');
  if (!el) return;
  // Personal Agent 模式：头像簇由 agent.js 接管（同一个容器，另一套样式）
  if (typeof agentModeOn === 'function' && agentModeOn()) { agentRenderCluster(); return; }
  const list = mainAgentSessions();
  el.classList.toggle('hidden', !list.length);
  if (!list.length) {
    el.innerHTML = '';
    state.maRenderSig = '';
    state.maWorkerIds = [];
    return;
  }
  const workers = runningMainAgentWorkers();
  const mobile = (window.innerWidth || 1024) <= 760;
  const itemWidth = mobile ? 48 : 56;
  const reserved = Math.max(0, list.length - 1) * (itemWidth + 16);
  const width = workers.length ? Math.max(0, mainAgentInnerWidth(el) - reserved) : 0;
  const visible = workers.length ? Math.min(workers.length, mainAgentWorkerVisibleCount(width, mobile)) : 0;
  const sig = [
    state.current && state.current.id,
    width,
    visible,
    list.map((s) => `${s.id}:${s.name}:${s.resident ? 1 : 0}:${s.unread ? 1 : 0}:${s.status && s.status.running ? 1 : 0}`).join('|'),
    workers.map((w) => `${w.sessionId}:${w.task.id}:${w.task.updated_at || ''}:${w.task.title || ''}`).join('|'),
  ].join(';');
  ensureMainAgentBoard();
  if (sig === state.maRenderSig && el.childElementCount) return;
  state.maRenderSig = sig;
  el.innerHTML = '';
  const anchorId = (state.current && list.some((s) => s.id === state.current.id))
    ? state.current.id : list[0].id;
  let cluster = null;
  if (workers.length || (state.maWorkerIds || []).length) cluster = renderWorkerCluster(workers, visible);
  for (const s of list) {
    const st = s.status || {};
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'ma-item' + (state.current && state.current.id === s.id ? ' active' : '');
    item.title = `主 Agent：${s.name || '未命名'}\n${s.cwd || ''}`;
    const av = document.createElement('span');
    av.className = 'ma-avatar';
    if (s.resident) av.classList.add('resident');
    if (st.running) av.classList.add('running');
    av.textContent = nameInitial(s.name);
    if (workers.length) {
      const total = document.createElement('span');
      total.className = 'ma-total';
      total.textContent = workers.length;
      total.title = `${workers.length} 个 worker 运行中`;
      av.appendChild(total);
    }
    if (s.unread) {
      const badge = document.createElement('span');
      badge.className = 'ma-badge';
      badge.title = '有未读结果';
      av.appendChild(badge);
    }
    const label = document.createElement('span');
    label.className = 'ma-name';
    label.textContent = s.name || '未命名';
    item.append(av, label);
    item.onclick = () => openSession(s.id);
    el.appendChild(item);
    if (s.id === anchorId && cluster) el.appendChild(cluster);
  }
}

async function ensureMainAgentBoard() {
  if (state.previewWorkers || !mainAgentSessions().length) return;
  if (state.mainAgentBoardLoading) return;
  if (state.agentBoard) {
    const age = Date.now() - Math.max(state.boardLastFullAt || 0, state.mainAgentBoardAt || 0);
    // 看板走了 SSE 增量（看板 tab / PA / worker 卡片任一连接在线）时，全量只做
    // 5 分钟兜底；没有 SSE 连接时退到 60 秒一次轻量快照。不要每 10s 拉全量。
    const sseUp = !!((state.boardEs && state.boardEsOpen)
      || (typeof pa !== 'undefined' && pa.boardEs && pa.boardEsOpen));
    if (age < (sseUp ? 5 * 60 * 1000 : 60 * 1000)) return;
  }
  state.mainAgentBoardLoading = true;
  try {
    // lite=1：卡片元数据足够画头像条；单卡时间线按需取（后端仍保留完整快照）。
    const data = await api('/api/agent-board?lite=1');
    if (typeof boardApplySnapshotData === 'function') boardApplySnapshotData(data);
    else { state.agentBoard = data; state.mainAgentBoardAt = Date.now(); }
    renderMainAgents();
  } catch (_) {
    state.mainAgentBoardAt = Date.now();
  } finally {
    state.mainAgentBoardLoading = false;
  }
}

let maResizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(maResizeTimer);
  maResizeTimer = setTimeout(() => {
    state.maRenderSig = '';
    renderMainAgents();
  }, 150);
});

// 头像里放名字首字（中文按码点取，避免代理对切半）。
function nameInitial(name) {
  const n = (name || '').trim();
  if (!n) return 'A';
  return [...n][0].toUpperCase();
}

// 5s 轮询和切会话都走这里。完整 lite 快照也覆盖菜单闭包里的字段；只切
// 当前会话和相对时间变化不必销毁节点。折叠状态由分组头点击时直接更新。
function reuseSessionRows(el, signature, activeID) {
  const sig = JSON.stringify(signature);
  const same = el._rowSig === sig && el.childElementCount;
  el._rowSig = sig;
  if (!same) return false;
  for (const item of el.querySelectorAll('.session-item[data-session-id]')) {
    item.classList.toggle('active', item.dataset.sessionId === activeID);
    const time = item.querySelector('.time');
    const label = timeAgo(item.dataset.updatedAt);
    if (time && time.textContent !== label) time.textContent = label;
  }
  return true;
}

function renderSessionList() {
  renderMainAgents();
  const el = $('#session-list');
  if (reuseSessionRows(el, [state.sessions, state.groups, state.currentGroup && state.currentGroup.id,
      state.home, state.searchQuery, state.viewGroup, state.viewSort], state.current && state.current.id)) return;
  el.innerHTML = '';

  // search filter：匹配会话名 + 两类 session id。
  //   s.id              —— cc-webui 自身 sid（data/events/<sid>.jsonl、data/uploads/<sid>/ 等）
  //   s.claude_session_id —— 当前引擎 sid（~/.claude/projects/<slug>/<sid>.jsonl、registry、文件锁等）
  //   s.previous_claude_session_ids —— 历史引擎 sid；rewind 到首条 / 进程重启换过 sid 后，
  //     旧 sid 仍在磁盘文件名里（transcript / backup / registry），靠它反查到当前会话。
  const q = state.searchQuery.trim().toLowerCase();
  let list = state.sessions;
  if (q) list = list.filter((s) => {
    const name = (s.name || '').toLowerCase();
    const id = (s.id || '').toLowerCase();
    const csid = (s.claude_session_id || '').toLowerCase();
    if (name.includes(q) || id.includes(q) || csid.includes(q)) return true;
    return (s.previous_claude_session_ids || []).some((x) => x.toLowerCase().includes(q));
  });

  // sort
  const residentFirst = (a, b) => (b.resident ? 1 : 0) - (a.resident ? 1 : 0);
  const byUpdatedDesc = (a, b) => new Date(b.updated_at) - new Date(a.updated_at);
  if (state.viewSort === 'manual') {
    // manual: by sort_order desc, fallback to resident first, then updated_at
    list = [...list].sort((a, b) => {
      const ao = a.sort_order || 0, bo = b.sort_order || 0;
      if (ao !== bo) return bo - ao;
      const r = residentFirst(a, b);
      if (r) return r;
      return byUpdatedDesc(a, b);
    });
  } else {
    // default: resident pinned to top within each project directory, then
    // newest first
    list = [...list].sort((a, b) => {
      const r = residentFirst(a, b);
      return r || byUpdatedDesc(a, b);
    });
  }

  // 主 Agent 只在顶部头像条（#main-agents）出现，不再占列表行；点它的头像进入。
  // worker（parent_id 非空）按自己的 cwd 落进项目分组、与普通会话同级——worker
  // 内部再起的 subagent 在它自己的消息流里展示，不在侧栏展开层级。
  const allById = new Map((state.sessions || []).map((s) => [s.id, s]));
  list = list.filter((s) => !s.main_agent);
  const sidebarKindOf = (s) => {
    const parent = s.parent_id ? allById.get(s.parent_id) : null;
    return { worker: !!s.parent_id, parentName: parent ? (parent.name || '') : '' };
  };

  if (!list.length && !(state.groups || []).length) {
    const empty = document.createElement('div');
    empty.style.cssText = 'padding:24px 12px;color:var(--dim);font-size:calc(12px * var(--fs-scale, 1));text-align:center';
    empty.textContent = q
      ? '没有匹配的会话'
      : mainAgentSessions().length
        ? '主 Agent 已在顶部，点开头像进入；Worker 会按工作区出现在这里'
        : '暂无会话';
    el.appendChild(empty);
    renderIcons(el);
    return;
  }

  if (state.viewGroup === 'none') {
    const flat = document.createElement('div');
    flat.className = 'session-list-flat';
    const mixed = [
      ...list.map((s) => ({ ts: new Date(s.updated_at).getTime() || 0, session: s })),
      ...(state.groups || [])
        .filter((g) => !q || (g.name || '').toLowerCase().includes(q))
        .map((g) => ({ ts: new Date(g.updated_at || 0).getTime() || 0, group: g })),
    ].sort((a, b) => b.ts - a.ts);
    for (const entry of mixed) {
      if (entry.group) {
        appendGroupItem(flat, entry.group);
        continue;
      }
      flat.appendChild(buildSessionRow(entry.session, sidebarKindOf(entry.session)));
    }
    el.appendChild(flat);
    renderIcons(el);
    return;
  }

  // group by cwd（单聊＋群聊按各自 cwd 落进同一工作区；worker 按自己的 cwd 走）
  const groups = new Map();
  for (const s of list) {
    const key = s.cwd || '(无目录)';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }
  for (const g of (state.groups || [])) {
    if (q && !(g.name || '').toLowerCase().includes(q)) continue;
    const key = g.cwd || '(无目录)';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ __group: true, ...g });
  }
  const ordered = [...groups.entries()].sort((a, b) => {
    const ta = Math.max(...a[1].map((s) => new Date(s.updated_at || 0).getTime() || 0));
    const tb = Math.max(...b[1].map((s) => new Date(s.updated_at || 0).getTime() || 0));
    return tb - ta;
  });

  for (const [cwd, entries] of ordered) {
    const group = document.createElement('div');
    group.className = 'session-group' + (collapsedGroups.has(cwd) ? ' collapsed' : '');

    const header = document.createElement('div');
    header.className = 'group-header';
    header.innerHTML = `<span class="chev"><i data-lucide="chevron-down"></i></span><i data-lucide="folder" class="dir-icon"></i><span class="dir"></span><span class="count"></span><button class="group-migrate-btn icon-btn" title="迁移/修改工作区路径"><i data-lucide="settings"></i></button><button class="group-add-btn icon-btn" title="新建单聊 / 群聊"><i data-lucide="plus"></i></button>`;
    header.querySelector('.dir').textContent = shortenPath(cwd);
    header.title = cwd;
    // 不在每个项目组上单独 renderIcons：lucide 每次调用 ~20-30ms，几十个
    // 工作区分组会阻塞主线程近 1 秒（5s 轮询每轮都卡）；循环结束后统一一次
    // renderIcons(el) 处理整棵子树。
    header.onclick = (e) => {
      if (e.target.closest('.group-add-btn') || e.target.closest('.group-migrate-btn')) return;
      if (collapsedGroups.has(cwd)) {
        collapsedGroups.delete(cwd);
        group.classList.remove('collapsed');
      } else {
        collapsedGroups.add(cwd);
        group.classList.add('collapsed');
      }
      saveCollapsedGroups();
    };
    // "+" button: choose single chat or group chat in this workspace
    header.querySelector('.group-add-btn').onclick = (e) => {
      e.stopPropagation();
      openWsAddMenu(cwd, e.currentTarget);
    };
    group.appendChild(header);

    let count = 0;
    const wsSessions = []; // 本工作区的会话（worker 也按自己的 cwd 归组，可一起迁移）
    for (const entry of entries) {
      if (entry.__group) {
        appendGroupItem(group, entry);
      } else {
        group.appendChild(buildSessionRow(entry, sidebarKindOf(entry)));
        wsSessions.push(entry);
      }
      count++;
    }
    // "settings" button: migrate every session of this workspace to a new path
    header.querySelector('.group-migrate-btn').onclick = (e) => {
      e.stopPropagation();
      openWsMigratePop(wsSessions, e.currentTarget);
    };
    header.querySelector('.count').textContent = count;
    el.appendChild(group);
  }
  renderIcons(el);
}

// ---------- archive list ----------
function renderArchiveList() {
  const el = $('#archive-list');
  if (reuseSessionRows(el, state.archived)) return;
  el.innerHTML = '';
  document.querySelector('.archive-count').textContent = state.archived.length;
  if (!state.archived.length) {
    const empty = document.createElement('div');
    empty.style.cssText = 'padding:12px;color:var(--dim);font-size:calc(11.5px * var(--fs-scale, 1));text-align:center';
    empty.textContent = '暂无归档';
    el.appendChild(empty);
    renderIcons(document.getElementById('archive-section'));
    return;
  }
  for (const s of state.archived) {
    const item = document.createElement('div');
    item.className = 'session-item';
    item.dataset.sessionId = s.id;
    item.innerHTML = sessionItemHTML(s);
    bindSessionItem(item, s, true);
    el.appendChild(item);
  }
  renderIcons(el);
}

// ---------- session actions menu ----------
let menuTargetSession = null;

function openSessionMenu(s, anchor, isArchived) {
  menuTargetSession = s;
  syncMenuForEngine(s);
  const menu = $('#session-menu');
  // toggle action labels based on whether the session is archived
  const archiveBtn = menu.querySelector('[data-action="archive"]');
  archiveBtn.innerHTML = isArchived
    ? '<i data-lucide="archive-restore"></i>取消归档'
    : '<i data-lucide="archive"></i>归档';
  const todoBtn = menu.querySelector('[data-action="todo"]');
  todoBtn.innerHTML = s.todo
    ? '<i data-lucide="flag-off"></i>取消待办'
    : '<i data-lucide="flag"></i>标记待办';
  const goalBtn = menu.querySelector('[data-action="goal"]');
  goalBtn.innerHTML = s.goal
    ? '<i data-lucide="pencil"></i>编辑续跑目标…'
    : '<i data-lucide="target"></i>自动续跑目标…';
  menu.classList.remove('hidden');
  renderIcons(menu);
  const rect = anchor.getBoundingClientRect();
  // 实测宽高而非写死：菜单行数随功能增长会变，写死的估值会过期（曾按 5 行估 200，
  // 实际 5 按钮 + 1 分隔线只有 164）。renderIcons 先跑，因为待办按钮每次开菜单都会被
  // 换成新的 <i data-lucide>，实测要在图标替换成 svg 之后才准。
  const mw = menu.offsetWidth, mh = menu.offsetHeight;
  let x = rect.right + 4;
  let y = rect.top - 4;
  // 右侧放不下则右对齐锚点右缘，再钳回视口内（手机抽屉场景）
  if (x + mw > window.innerWidth - 8) x = rect.right - mw;
  x = Math.max(8, Math.min(x, window.innerWidth - mw - 8));
  if (y + mh > window.innerHeight - 8) y = window.innerHeight - mh - 8;
  if (y < 8) y = 8;
  menu.style.left = x + 'px';
  menu.style.top = y + 'px';
}

function closeSessionMenu() {
  $('#session-menu').classList.add('hidden');
  menuTargetSession = null;
}

// pointerdown 关闭（click 在触屏重渲染场景可能丢失）；
// 落在 ⋯ 按钮上的 tap 由按钮自己的 pointerdown 处理，跳过
document.addEventListener('pointerdown', (e) => {
  if (e.target.closest('#session-menu') || e.target.closest('.menu-btn')) return;
  closeSessionMenu();
});

$('#session-menu').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  const action = btn.dataset.action;
  const s = menuTargetSession;
  if (!s) return;
  closeSessionMenu();
  await handleSessionAction(action, s);
});

async function handleSessionAction(action, s) {
  if (action === 'rename') return openRenameDialog(s);
  if (action === 'fork')   return forkSession(s);
  if (action === 'branches') return openPiTreeDialog(s);
  if (action === 'archive') return toggleArchive(s);
  if (action === 'todo')   return patchSessionFlag(s.id, { todo: !s.todo });
  if (action === 'goal')   return openGoalDialog(s);
  if (action === 'delete') return deleteSession(s);
}

// ---------- 工作区整组迁移 ----------
// 侧栏分组头部的 ⚙ 按钮：把该工作区（cwd）下全部会话一次性迁移到新路径。
// 逐会话 PATCH，服务端负责各自的 claude transcript 迁移 / 常驻重启；运行中的
// 会话会被 409 拒绝并汇总在状态行里，其余照常完成。
let wsMigrateSessions = [];

function openWsMigratePop(sessions, anchor) {
  wsMigrateSessions = sessions;
  const from = (sessions[0] && sessions[0].cwd) || '';
  const input = $('#ws-migrate-input');
  input.value = from;
  $('#ws-migrate-count').textContent = `（${sessions.length} 个会话）`;
  const status = $('#ws-migrate-status');
  status.textContent = '';
  status.classList.remove('err');
  $('#ws-migrate-submit').disabled = false;
  const pop = $('#ws-migrate-pop');
  pop.classList.remove('hidden');
  const rect = anchor.getBoundingClientRect();
  const pw = 320, ph = 210;
  let x = rect.right + 4;
  let y = rect.top - 4;
  if (x + pw > window.innerWidth - 8) x = rect.right - pw;
  x = Math.max(8, Math.min(x, window.innerWidth - pw - 8));
  if (y + ph > window.innerHeight - 8) y = Math.max(8, rect.top - ph - 6);
  pop.style.left = x + 'px';
  pop.style.top = y + 'px';
  input.focus();
  input.select();
}

function closeWsMigratePop() {
  $('#ws-migrate-pop').classList.add('hidden');
  wsMigrateSessions = [];
}

// pointerdown 关闭（同 resident-pop）；落在面板/按钮上的跳过
document.addEventListener('pointerdown', (e) => {
  if (e.target.closest('#ws-migrate-pop') || e.target.closest('.group-migrate-btn')) return;
  closeWsMigratePop();
});

$('#ws-migrate-input').onkeydown = (e) => {
  if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); submitWsMigrate(); }
  else if (e.key === 'Escape') { e.preventDefault(); closeWsMigratePop(); }
};

$('#ws-migrate-submit').onclick = submitWsMigrate;

async function submitWsMigrate() {
  const to = $('#ws-migrate-input').value.trim();
  const sessions = wsMigrateSessions;
  if (!to || !sessions.length) return;
  const status = $('#ws-migrate-status');
  const btn = $('#ws-migrate-submit');
  status.classList.remove('err');
  status.textContent = `正在迁移 ${sessions.length} 个会话…`;
  btn.disabled = true;
  const ok = []; // {id,name}
  const fail = [];
  for (const s of sessions) {
    try {
      await api(`/api/sessions/${s.id}`, { method: 'PATCH', body: JSON.stringify({ cwd: to }) });
      ok.push({ id: s.id, name: s.name || s.id.slice(0, 8) });
    } catch (err) {
      fail.push(`${s.name || s.id.slice(0, 8)}：${err.message}`);
    }
  }
  btn.disabled = false;
  if (fail.length) {
    status.textContent = `成功 ${ok.length}，失败 ${fail.length}：` + fail.join('；');
    status.classList.add('err');
  } else {
    status.textContent = `已迁移 ${ok.length} 个会话`;
  }
  loadSessions();
  // 当前打开的会话若被迁移，重连刷新（服务端从新 cwd 回放）
  if (state.current && ok.some((x) => x.id === state.current.id)) {
    openSession(state.current.id);
  }
}

// toggle archived flag based on current state (looked up fresh)
async function toggleArchive(s) {
  const fresh = await api(`/api/sessions/${s.id}`);
  if (fresh.archived) return unarchiveSession(s);
  return archiveSession(s);
}

// 重命名目标独立保存：菜单点击会先 closeSessionMenu() 把
// menuTargetSession 置 null，保存时不能再依赖它
let renameTarget = null;

function openRenameDialog(s) {
  renameTarget = s;
  const input = $('#rename-input');
  input.value = s.name;
  $('#modal-rename').classList.remove('hidden');
  setTimeout(() => input.focus(), 0);
}

function closeRenameDialog() {
  $('#modal-rename').classList.add('hidden');
  renameTarget = null;
}

async function submitRename() {
  const name = $('#rename-input').value.trim();
  if (!name) return;
  const s = renameTarget;
  closeRenameDialog();
  if (s) {
    await api(`/api/sessions/${s.id}`, {
      method: 'PATCH', body: JSON.stringify({ name }),
    });
    s.name = name;
    loadSessions();
  }
}

$('#rename-submit').onclick = submitRename;

// 回车保存、Esc 取消；isComposing 防止中文输入法选词的回车误提交
$('#rename-input').onkeydown = (e) => {
  if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); submitRename(); }
  else if (e.key === 'Escape') { e.preventDefault(); closeRenameDialog(); }
};

// ---------- Pi 会话树分支（查看 / 切换） ----------
let piTreeTarget = null;

function closePiTreeDialog() {
  const modal = $('#modal-pi-tree');
  if (modal) modal.classList.add('hidden');
  piTreeTarget = null;
}

function piTreeStatus(text, isErr) {
  const el = $('#pi-tree-status');
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('err', !!isErr);
}

function renderPiTreeBranches(branches) {
  const list = $('#pi-tree-list');
  if (!list) return;
  list.innerHTML = '';
  if (!branches || !branches.length) {
    const empty = document.createElement('div');
    empty.className = 'pi-tree-status';
    empty.textContent = '暂无可切换的 Pi 分支（仅有一条分支时这里只显示当前路径）';
    list.appendChild(empty);
    return;
  }
  for (const b of branches) {
    const row = document.createElement('div');
    row.className = 'pi-tree-branch' + (b.active ? ' active' : '');
    row.dataset.leaf = b.leaf_id || '';
    const head = document.createElement('div');
    head.className = 'pi-tree-head';
    const title = document.createElement('div');
    title.className = 'pi-tree-title';
    title.textContent = b.title || 'Pi 分支';
    title.title = b.title || '';
    head.appendChild(title);
    if (b.active) {
      const badge = document.createElement('span');
      badge.className = 'pi-tree-badge';
      badge.textContent = '当前';
      head.appendChild(badge);
    } else {
      const btn = document.createElement('button');
      btn.className = 'ghost-btn pi-tree-switch';
      btn.type = 'button';
      btn.textContent = '切换到此分支';
      btn.onclick = () => switchPiBranch(b.leaf_id || '', btn);
      head.appendChild(btn);
    }
    row.appendChild(head);
    if (b.preview) {
      const pv = document.createElement('div');
      pv.className = 'pi-tree-preview';
      pv.textContent = b.preview;
      row.appendChild(pv);
    }
    const meta = document.createElement('div');
    meta.className = 'pi-tree-meta';
    const bits = [];
    if (b.messages) bits.push(`${b.messages} 条消息`);
    if (b.updated_at) {
      const txt = formatMsgTime(b.updated_at);
      if (txt) bits.push(txt);
    }
    if (b.leaf_id) bits.push('leaf ' + String(b.leaf_id).slice(0, 8));
    meta.textContent = bits.join(' · ');
    row.appendChild(meta);
    list.appendChild(row);
  }
}

async function loadPiTree() {
  const s = piTreeTarget;
  if (!s) return;
  piTreeStatus('正在读取 Pi 分支…');
  const list = $('#pi-tree-list');
  if (list) list.innerHTML = '';
  try {
    const data = await api(`/api/sessions/${s.id}/pi-tree`);
    if (!piTreeTarget || piTreeTarget.id !== s.id) return;
    const branches = (data && data.branches) || [];
    renderPiTreeBranches(branches);
    piTreeStatus(branches.length > 1 ? `共 ${branches.length} 条分支` : '当前只有一条分支路径');
  } catch (e) {
    piTreeStatus('读取分支失败：' + e.message, true);
  }
}

async function openPiTreeDialog(s) {
  piTreeTarget = s;
  const modal = $('#modal-pi-tree');
  if (modal) modal.classList.remove('hidden');
  piTreeStatus('');
  const list = $('#pi-tree-list');
  if (list) list.innerHTML = '';
  await loadPiTree();
}

async function switchPiBranch(leaf, btn) {
  const s = piTreeTarget;
  if (!s || !leaf) return;
  const list = $('#pi-tree-list');
  const btns = list ? [...list.querySelectorAll('.pi-tree-switch')] : [];
  for (const b of btns) b.disabled = true;
  if (btn) btn.textContent = '切换中…';
  piTreeStatus('正在切换分支并重建回放…');
  try {
    await api(`/api/sessions/${s.id}/pi-tree/switch`, {
      method: 'POST', body: JSON.stringify({ leaf }),
    });
    closePiTreeDialog();
    await loadSessions();
    await openSession(s.id);
  } catch (e) {
    piTreeStatus('切换失败：' + e.message, true);
    for (const b of btns) b.disabled = false;
    if (btn) btn.textContent = '切换到此分支';
  }
}

const piTreeRefreshBtn = $('#pi-tree-refresh');
if (piTreeRefreshBtn) piTreeRefreshBtn.onclick = () => loadPiTree();
const piTreeModal = $('#modal-pi-tree');
if (piTreeModal) {
  piTreeModal.addEventListener('click', (e) => {
    if (e.target === piTreeModal) piTreeTarget = null;
  });
}

async function forkSession(s) {
  try {
    const newS = await api(`/api/sessions/${s.id}/fork`, { method: 'POST' });
    await loadSessions();
    openSession(newS.id);
  } catch (e) { alert('分叉失败：' + e.message); }
}

async function archiveSession(s) {
  try {
    await api(`/api/sessions/${s.id}`, {
      method: 'PATCH', body: JSON.stringify({ archived: true }),
    });
    if (state.current && state.current.id === s.id) {
      state.current = null;
      if (typeof wcDisconnect === 'function') wcDisconnect();
      $('#chat-view').classList.add('hidden');
      $('#empty-state').classList.remove('hidden');
    }
    await loadSessions();
  } catch (e) { alert('归档失败：' + e.message); }
}

async function unarchiveSession(s) {
  try {
    await api(`/api/sessions/${s.id}`, {
      method: 'PATCH', body: JSON.stringify({ archived: false }),
    });
    await loadSessions();
  } catch (e) { alert('取消归档失败：' + e.message); }
}

async function deleteSession(s) {
  if (!confirm(`彻底删除 "${s.name}"？前端历史会清掉，磁盘上的 claude jsonl 不会被删除（仍可用 --resume 恢复）。`)) return;
  await api(`/api/sessions/${s.id}`, { method: 'DELETE' });
  if (state.current && state.current.id === s.id) {
    state.current = null;
    $('#chat-view').classList.add('hidden');
    $('#empty-state').classList.remove('hidden');
  }
  await loadSessions();
}

// archive section toggle
$('#archive-header').onclick = () => {
  $('#archive-section').classList.toggle('collapsed');
};

// ---------- search bar ----------
$('#btn-search-toggle').onclick = () => {
  state.showSearch = !state.showSearch;
  $('#search-bar').classList.toggle('hidden', !state.showSearch);
  if (state.showSearch) {
    setTimeout(() => $('#search-input').focus(), 0);
  } else {
    $('#search-input').value = '';
    state.searchQuery = '';
    renderSessionList();
  }
};
$('#btn-search-close').onclick = () => $('#btn-search-toggle').click();
// Esc 关闭搜索栏的分支挂在文末全局 keydown 的层级链上（最上层，见文件底部）
$('#search-input').addEventListener('input', (e) => {
  state.searchQuery = e.target.value;
  renderSessionList();
});

// ---------- view menu ----------
const collapsedDirs = new Set(JSON.parse(localStorage.getItem('cc-webui-collapsed-groups') || '[]'));

// load view prefs from localStorage
try {
  const v = JSON.parse(localStorage.getItem('cc-webui-view') || '{}');
  if (v.group) state.viewGroup = v.group;
  if (v.sort) state.viewSort = v.sort;
} catch {}
function saveView() {
  localStorage.setItem('cc-webui-view', JSON.stringify({ group: state.viewGroup, sort: state.viewSort }));
}

function refreshViewMenuChecks() {
  const menu = $('#view-menu');
  menu.querySelectorAll('[data-view-group]').forEach((b) => {
    b.classList.toggle('check', b.dataset.viewGroup === state.viewGroup);
  });
  menu.querySelectorAll('[data-view-sort]').forEach((b) => {
    b.classList.toggle('check', b.dataset.viewSort === state.viewSort);
  });
}

function openViewMenu(anchor) {
  const menu = $('#view-menu');
  refreshViewMenuChecks();
  menu.classList.remove('hidden');
  const rect = anchor.getBoundingClientRect();
  const mw = 200, mh = 200;
  let x = rect.right + 4;
  let y = rect.bottom + 4;
  if (x + mw > window.innerWidth - 8) x = rect.left - mw - 4;
  if (y + mh > window.innerHeight - 8) y = rect.top - mh - 8;
  if (y < 8) y = 8;
  menu.style.left = x + 'px';
  menu.style.top = y + 'px';
  renderIcons(menu);
}

$('#btn-view-toggle').onclick = (e) => {
  e.stopPropagation();
  const menu = $('#view-menu');
  if (menu.classList.contains('hidden')) openViewMenu(e.currentTarget);
  else closeViewMenu();
};

function closeViewMenu() { $('#view-menu').classList.add('hidden'); }

document.addEventListener('click', (e) => {
  if (!e.target.closest('#view-menu') && !e.target.closest('#btn-view-toggle')) closeViewMenu();
});

$('#view-menu').addEventListener('click', (e) => {
  const g = e.target.closest('[data-view-group]');
  const s = e.target.closest('[data-view-sort]');
  if (g) { state.viewGroup = g.dataset.viewGroup; saveView(); refreshViewMenuChecks(); renderSessionList(); }
  if (s) { state.viewSort = s.dataset.viewSort; saveView(); refreshViewMenuChecks(); renderSessionList(); }
});

// ---------- 常驻（peer messaging）面板 ----------
// 右上角 radio 按钮弹出的面板：常驻开关 + 地址名 + 作为主 Agent。常驻 = 长驻
// streaming-input 进程，注册地址名后可被其他 Claude 会话 SendMessage。
// status.resident / status.registered_name 反映进程真实在线情况，打开面板时拉最新值。
//
// 「作为主 Agent」只是标记（main_agent）+ 默认角色提示的快捷安装，不是权限：
// 服务端不做任何基于它的拦截。
function updateMainAgentUI() {
  const s = state.current;
  const toggle = $('#main-agent-toggle');
  if (toggle) toggle.checked = !!(s && s.main_agent);
  const box = $('#main-agent-hint');
  if (!box) return;
  box.innerHTML = '';
  if (!s || !s.main_agent) return;
  const addLine = (text, cls) => {
    const d = document.createElement('div');
    d.className = 'rp-note' + (cls ? ' ' + cls : '');
    d.textContent = text;
    box.appendChild(d);
    return d;
  };
  // 认主 Agent 靠地址名 mainAgent；不是它就提醒，并给一个显式改名动作
  //（改名会重启常驻，必须用户自己点，不能静默改）。
  const eff = (s.peer_name || s.name || '').trim();
  if (eff !== 'mainAgent') {
    const row = document.createElement('div');
    row.className = 'rp-note rp-warn';
    const text = document.createElement('span');
    text.textContent = `地址名不是 mainAgent（当前为「${eff || '空'}」），其他 Agent 无法按地址名找到主 Agent。`;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ghost-btn rp-mini-btn';
    btn.textContent = '把地址名改为 mainAgent';
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        applySession(await api(`/api/sessions/${s.id}`, {
          method: 'PATCH', body: JSON.stringify({ peer_name: 'mainAgent' }),
        }));
        $('#resident-name').value = (state.current && state.current.peer_name) || '';
        updateResidentUI();
        renderSessionList();
      } catch (err) {
        btn.disabled = false;
        alert('修改地址名失败：' + err.message);
      }
    };
    row.append(text, btn);
    box.appendChild(row);
  }
  const isClaude = ((s && s.engine) || 'claude') === 'claude';
  if (isClaude && !s.resident) {
    addLine('当前未开启常驻：打开上面的常驻开关后，其他会话才能发消息过来。', 'rp-warn');
  }
  const others = (state.sessions || []).filter((x) => x.main_agent && x.id !== s.id);
  if (others.length) {
    addLine('另有主 Agent：' + others.map((x) => x.name || x.id).join('、') + '（允许同时标记多个，请确认这是你要的）。');
  }
  addLine(isClaude
    ? '角色提示对已运行的常驻进程在下次重启后生效。'
    : '角色提示在下一轮生效（opencode 走隔离配置的 instructions）。');
}

function updateResidentUI() {
  const s = state.current;
  const on = !!(s && s.resident);
  // 常驻进程是 claude 独占；地址名 / 主 Agent 对所有引擎都开放（A2A 总线）。
  const isClaude = ((s && s.engine) || 'claude') === 'claude';
  $('#btn-resident').classList.toggle('active', on || !!(s && (s.main_agent || s.peer_name)));
  updateMainAgentUI();
  const pop = $('#resident-pop');
  if (pop.classList.contains('hidden')) return;
  $('#resident-toggle-row').classList.toggle('hidden', !isClaude);
  $('#resident-toggle').checked = on;
  const hint = $('#resident-hint');
  if (hint) {
    hint.textContent = isClaude
      ? '开启后进程保持在线并注册地址名，其他 Claude 会话可用 SendMessage 发消息过来；修改地址名会自动重启常驻进程。'
      : '地址名是其他 Agent 用 agentdeck 的 send_message 找到本会话的地址。本引擎没有常驻进程：收到消息时按普通一轮处理（消息在对话流里显示为 A2A 气泡）。';
  }
  const st = (s && s.status) || {};
  const el = $('#resident-status');
  if (!isClaude) {
    const eff = ((s && (s.peer_name || s.name)) || '').trim();
    el.textContent = eff ? `地址名 ${eff} · 可被 A2A 消息寻址` : '未设地址名——其他会话无法按名字找到本会话';
  } else if (!on) {
    el.textContent = '未开启——会话是一次性进程，收不到其他会话的消息';
  } else if (!st.resident) {
    el.textContent = '进程启动中…';
  } else {
    // effective = PeerName || CleanPeerName(Name)，跟后端 effectivePeerName 同口径。
    const eff = (s.peer_name || s.name || '').trim();
    const reg = (st.registered_name || '').trim();
    if (reg && eff && reg === eff) {
      el.textContent = `在线 · 注册名 ${reg}`;
    } else if (reg && eff && reg !== eff) {
      el.textContent = `在线 · 待重命名为 ${eff}（当前 ${reg}）`;
    } else if (eff) {
      el.textContent = `在线 · 注册中（将注册为 ${eff}）`;
    } else {
      el.textContent = '在线 · 等待首轮消息后注册地址';
    }
  }
}

function closeResidentPop() {
  $('#resident-pop').classList.add('hidden');
  if (residentPopPoll) { clearInterval(residentPopPoll); residentPopPoll = null; }
}

// 面板打开期间每 1s 拉一次状态：spawn 后 procBootstrap 写好注册名时，
// "将注册为 X" 就能立刻变成 "注册名 X"。
let residentPopPoll = null;

$('#btn-resident').onclick = async (e) => {
  e.stopPropagation();
  const pop = $('#resident-pop');
  if (!pop.classList.contains('hidden')) return closeResidentPop();
  if (!state.current) return;
  // 打开前拉最新状态：注册名/在线情况是进程侧状态，可能刚变
  try { state.current = await api(`/api/sessions/${state.current.id}`); } catch (_) {}
  const s = state.current;
  $('#resident-name').value = s.peer_name || '';
  $('#resident-name').placeholder = s.name || '默认取会话名';
  // 先显示再刷内容：updateResidentUI 在面板 hidden 时会提前返回，放前面会让
  // 开关/状态停留在 DOM 初始值，直到第一次轮询（1s 后）才纠正。
  pop.classList.remove('hidden');
  updateResidentUI();
  if (residentPopPoll) clearInterval(residentPopPoll);
  residentPopPoll = setInterval(async () => {
    if (!state.current || pop.classList.contains('hidden')) return;
    try {
      state.current = await api(`/api/sessions/${state.current.id}`);
      updateResidentUI();
    } catch (_) {}
  }, 1000);
  const rect = $('#btn-resident').getBoundingClientRect();
  const pw = 320, ph = pop.offsetHeight || 260;
  let x = rect.right - pw;
  let y = rect.bottom + 6;
  x = Math.max(8, Math.min(x, window.innerWidth - pw - 8));
  if (y + ph > window.innerHeight - 8) y = Math.max(8, rect.top - ph - 6);
  pop.style.left = x + 'px';
  pop.style.top = y + 'px';
};

// pointerdown 关闭（同 session-menu 的理由）；落在按钮/面板上的跳过
document.addEventListener('pointerdown', (e) => {
  if (e.target.closest('#resident-pop') || e.target.closest('#btn-resident')) return;
  closeResidentPop();
});

// 开关常驻：后端 EnsureResident 要等初始化+注册完成，可能花几秒，期间禁用开关
$('#resident-toggle').onchange = async (e) => {
  if (!state.current) return;
  const on = e.target.checked;
  e.target.disabled = true;
  try {
    state.current = await api(`/api/sessions/${state.current.id}`, {
      method: 'PATCH', body: JSON.stringify({ resident: on }),
    });
  } catch (err) {
    alert((on ? '开启常驻失败：' : '关闭常驻失败：') + err.message);
  }
  e.target.disabled = false;
  updateResidentUI();
  renderSessionList(); // 侧栏"常驻"徽章
};

// 地址名：Enter 提交、Esc 还原；失焦（change）也算提交
$('#resident-name').onkeydown = (e) => {
  if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); e.target.blur(); }
  else if (e.key === 'Escape') {
    e.preventDefault();
    e.target.value = (state.current && state.current.peer_name) || '';
    e.target.blur();
  }
};
$('#resident-name').onchange = async (e) => {
  if (!state.current) return;
  const v = e.target.value.trim();
  if (v === (state.current.peer_name || '')) return;
  e.target.disabled = true;
  try {
    state.current = await api(`/api/sessions/${state.current.id}`, {
      method: 'PATCH', body: JSON.stringify({ peer_name: v }),
    });
    e.target.value = state.current.peer_name || '';
  } catch (err) {
    e.target.value = (state.current && state.current.peer_name) || '';
    alert('修改地址名失败：' + err.message);
  }
  e.target.disabled = false;
  updateResidentUI();
};

// 「作为主 Agent」开关要写哪些字段（纯函数，便于前端测试）：
//   打开：标记 + 写入默认路由规则（调用方已确认覆盖自定义内容）；
//   关闭：只取消标记；仅当角色提示仍等于默认值时才清空，自定义内容保留。
function mainAgentToggleBody(sess, on, defaultPrompt) {
  if (on) return { main_agent: true, role_prompt: defaultPrompt };
  const body = { main_agent: false };
  if (sess && (sess.role_prompt || '') === defaultPrompt) body.role_prompt = '';
  return body;
}

// 打开主 Agent 时是否需要确认覆盖：只有「已有自定义内容且不等于默认提示」
// 才需要，空值或已经是默认值直接写。
function mainAgentNeedsOverwriteConfirm(sess, defaultPrompt) {
  const cur = (sess && sess.role_prompt) || '';
  return !!cur && cur !== defaultPrompt;
}

$('#main-agent-toggle').onchange = async (e) => {
  const s = state.current;
  if (!s) return;
  const on = e.target.checked;
  e.target.disabled = true;
  try {
    const def = await ensureMainAgentPrompt();
    if (on && mainAgentNeedsOverwriteConfirm(s, def) &&
        !confirm('开启主 Agent 会用默认路由规则覆盖当前角色提示，确定继续？')) {
      e.target.checked = false;
      return;
    }
    applySession(await api(`/api/sessions/${s.id}`, {
      method: 'PATCH',
      body: JSON.stringify(mainAgentToggleBody(s, on, def)),
    }));
    syncMainAgentTabs(state.current);
    updateResidentUI();
    updateRolePromptButton();
    renderSessionList();
  } catch (err) {
    e.target.checked = !on;
    alert((on ? '开启主 Agent 失败：' : '关闭主 Agent 失败：') + err.message);
  } finally {
    e.target.disabled = false;
  }
};

// ---------- 角色提示（role prompt）编辑器 ----------
// 默认提示的唯一来源是服务端 GET /api/main-agent-prompt；前端只缓存，不在
// 页面里另写一份，避免两边文本漂移。保存走既有 PATCH role_prompt。
const ROLE_PROMPT_MAX_FALLBACK = 32768;
let rolePromptTarget = null; // 打开弹窗时的会话 id，防止保存时写错会话

function rolePromptMaxBytes() {
  return state.mainAgentMaxBytes || ROLE_PROMPT_MAX_FALLBACK;
}

// UTF-8 字节数（服务端按字节校验；不依赖 TextEncoder，老浏览器/测试环境一致）。
function rolePromptBytes(text) {
  const s = text || '';
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) { n += 4; i++; }
    else n += 3;
  }
  return n;
}

async function ensureMainAgentPrompt() {
  if (state.mainAgentPrompt != null) return state.mainAgentPrompt;
  const d = await api('/api/main-agent-prompt');
  state.mainAgentPrompt = d.prompt || '';
  if (d.max_bytes) state.mainAgentMaxBytes = d.max_bytes;
  return state.mainAgentPrompt;
}

function updateRolePromptButton() {
  const btn = $('#btn-role-prompt');
  if (!btn) return;
  const on = !!(state.current && (state.current.role_prompt || '').trim());
  btn.classList.toggle('active', on);
  btn.title = on ? '角色提示（已设置）' : '角色提示（追加到 system prompt）';
}

function updateRolePromptCounter() {
  const ta = $('#role-prompt-text');
  if (!ta) return;
  const n = rolePromptBytes(ta.value);
  const max = rolePromptMaxBytes();
  const counter = $('#role-prompt-counter');
  counter.textContent = `${n} / ${max} 字节`;
  counter.classList.toggle('over', n > max);
  $('#role-prompt-save').disabled = n > max;
}

function rolePromptError(msg) {
  const el = $('#role-prompt-error');
  if (!el) return;
  el.textContent = msg || '';
  el.classList.toggle('hidden', !msg);
}

async function openRolePromptDialog() {
  const s = state.current;
  if (!s) return;
  rolePromptTarget = s.id;
  $('#role-prompt-text').value = s.role_prompt || '';
  rolePromptError('');
  const engine = s.engine || 'claude';
  $('#role-prompt-note').textContent = engine === 'opencode'
    ? 'opencode 走隔离配置的 instructions 注入；改动在该会话的 serve 重启后生效。'
    : (engine === 'claude'
      ? '对已运行的常驻会话，改动在下次重启常驻后生效。'
      : '改动在该会话下一轮生效。');
  updateRolePromptCounter();
  openModal('#modal-role-prompt');
  // 长文本聚焦后光标默认落在末尾（Chrome 会滚到底），这里回到开头。
  setTimeout(() => {
    const ta = $('#role-prompt-text');
    ta.focus();
    ta.setSelectionRange(0, 0);
    ta.scrollTop = 0;
  }, 0);
  // 预取默认提示，让「填入主 Agent 默认」即点即用；失败不阻塞编辑。
  ensureMainAgentPrompt().catch(() => {});
}

// 保存/清空共用：只写 role_prompt，不动 main_agent 标记。
async function saveRolePrompt(value) {
  const s = state.current;
  if (!s || (rolePromptTarget && rolePromptTarget !== s.id)) return;
  const n = rolePromptBytes(value);
  if (n > rolePromptMaxBytes()) {
    rolePromptError(`超出上限：${n} / ${rolePromptMaxBytes()} 字节`);
    return;
  }
  const btn = $('#role-prompt-save');
  btn.disabled = true;
  rolePromptError('');
  try {
    applySession(await api(`/api/sessions/${s.id}`, {
      method: 'PATCH', body: JSON.stringify({ role_prompt: value }),
    }));
    closeModal(btn);
    updateRolePromptButton();
    updateMainAgentUI();
    renderSessionList();
  } catch (err) {
    rolePromptError('保存失败：' + err.message);
  } finally {
    btn.disabled = rolePromptBytes($('#role-prompt-text').value) > rolePromptMaxBytes();
  }
}

async function fillRolePromptDefault() {
  try {
    const p = await ensureMainAgentPrompt();
    $('#role-prompt-text').value = p;
    updateRolePromptCounter();
    rolePromptError('');
  } catch (err) {
    rolePromptError('读取默认提示失败：' + err.message);
  }
}

async function clearRolePromptDialog() {
  if ($('#role-prompt-text').value && !confirm('清空当前角色提示？')) return;
  $('#role-prompt-text').value = '';
  updateRolePromptCounter();
  await saveRolePrompt('');
}

$('#btn-role-prompt').onclick = openRolePromptDialog;
$('#role-prompt-text').addEventListener('input', updateRolePromptCounter);
$('#role-prompt-save').onclick = () => saveRolePrompt($('#role-prompt-text').value);
$('#role-prompt-clear').onclick = clearRolePromptDialog;
$('#role-prompt-fill').onclick = fillRolePromptDefault;
$('#modal-role-prompt').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) saveRolePrompt($('#role-prompt-text').value);
});

// ---------- current session ----------
async function openSession(id) {
  const request = {};
  state.openRequest = request;
  const s = await api(`/api/sessions/${id}`);
  if (request !== state.openRequest) return;
  state.current = s;
  state.pendingSwitch = null;
  state.switchBackUsed = !!s.switch_back_used;
  state._switching = false;
  syncMainAgentTabs(s);
  if (typeof wcOnSession === 'function') wcOnSession(s);
  // 待发送消息按会话留在 pendingBySid 里，切换不清空；下面随视图重建恢复显示。
  state.seenSeq = new Set();
  state.toolBlocks = {};
  for (const t of Object.values(state.toolTimers || {})) clearInterval(t.timer);
  state.toolTimers = {};
  state.permCards = {};
  if (typeof permDock === 'function') {
    const dock0 = permDock();
    if (dock0) { dock0.innerHTML = ''; syncPermDock(); }
  }
  state.subagentCards = {};
  state.agentToolMeta = {};
  state.historyBuf = [];
  state.historyGeneration++;
  state.hotHints = [];
  state.hotStart = undefined;
  state.loadingMore = false;
  state.histBase = 0;
  state.histRenderedFrom = 0;
  state.replaying = true;
  state.live = null;
  // opencode 流式气泡不属于 state.live，切会话/重连时单独收尾。
  if (state.ocBubble) { liveFinalizeBlock(state.ocBubble); state.ocBubble = null; }
  state.ocPartID = ''; state.ocBuf = '';
  if (typeof piStreamDiscardAll === 'function') piStreamDiscardAll();
  taskFoldReset();
  state.stats = freshStats();
  updateStatsUI();
  trajReset();
  switchChatTab('chat');
  $('#empty-state').classList.add('hidden');
  $('#new-session-view').classList.add('hidden');
  $('#group-view').classList.add('hidden');
  const sharesView = $('#shares-view');
  if (sharesView) sharesView.classList.add('hidden');
  clearSharesHash();
  relocatePermCards();
  $('#chat-view').classList.remove('hidden');
  if (typeof agentOnSessionOpened === 'function') agentOnSessionOpened(s);
  if (typeof agentUnreadOnSessionOpened === 'function') agentUnreadOnSessionOpened(s);
  renderGoalBar();
  // 清 DOM 前先摘 observer，防悬空引用 + 旧会话文本闪现
  hidePinnedPrompt();
  clearMessageBox($('#messages'));
  // 恢复本会话的待发送 chip（若有）——chip 挂在输入框卡片上，不随消息流重建。
  renderPendingBubble();
  syncTaskPanel(); // 清空上一会话的任务面板（回放 flush 后用新会话的事件重建）
  $('#error-banner').classList.add('hidden');
  setHistoryMigrating(!!s.history_pending, '正在把历史对话转换为新格式，首次可能需要几秒…');
  $('#session-name').value = s.name;
  $('#session-cwd').value = s.cwd || '';
  $('#session-cwd').title = s.cwd || '';
  const engine = s.engine || 'claude';
  applyPermOptions($('#session-perm'), engine, s.permission_mode || '');
  $('#session-effort').disabled = false;
  $('#sheet-effort').disabled = false;
  fillCLISelect($('#session-cli'), s.cli, null); // 可跨引擎切换：已存在会话列出全部 CLI
  fillProviderSelect($('#session-provider'), s.provider, engine);
  fillModelSelect($('#session-model'), s.provider, s.model_override, s.cli);
  $('#session-effort').value = s.effort_override || '';
  setEngineUI(engine);
  // Restore draft (text + attachments) for this session.
  state.attached = (state.drafts[id] && state.drafts[id].attachments) || [];
  $('#input').value = (state.drafts[id] && state.drafts[id].text) || '';
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 180) + 'px';
  renderInputMirror(); // 高度定案后再镜像，镜像高度与 scrollTop 同步才有意义
  stopTurnTick(); // 换会话时等待计时归零，别把上一个会话的时长带过来
  updateStatusUI(s.status);
  updateResidentUI();
  updateRolePromptButton();
  applyWorkspaceGate(s.cwd);
  renderSwitchPendingUI();
  applyAttachGate();
  renderAttachedThumbs();
  if (s.unread) patchSessionFlag(s.id, { unread: false }); // 点开即视为已查看：蓝点恢复灰
  renderSessionList();
  renderWsActivity();
  if (typeof wsOnSessionChange === 'function') wsOnSessionChange(); // 工作区面板跟着换工作区
  connectEvents(id);
  fetchPendingPermissions(id); // 重连/刷新后补回未决审批卡（transient 事件不进回放）
  refreshSessionEffort(); // opencode 会话按模型 variants 重建推理等级下拉（异步）
  // 切会话后光标直接进输入框，省一次点击；无 cwd 时输入框被禁用则不 focus，
  // 移动端也不 focus——自动弹软键盘会挡住刚加载的历史。
  if (!isMobile() && !input.disabled) {
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }
}

// ---------- 对话 / 轨迹 tab ----------
// 轨迹视图（trajectory.js）复用同一份事件流投影成台账；composer 仅在对话页显示，
// 切到轨迹页时隐藏。
function switchChatTab(tab) {
  document.querySelectorAll('.chat-tab').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tab);
  });
  const isTraj = tab === 'traj';
  const isBoard = tab === 'board';
  $('#msg-wrap').classList.toggle('hidden', isTraj || isBoard);
  $('#traj-view').classList.toggle('hidden', !isTraj);
  $('#board-view').classList.toggle('hidden', !isBoard);
  $('#composer').classList.toggle('hidden', isTraj || isBoard);
  if (!isBoard) { boardCloseDrawer(); boardDisconnect(); }
  if (isTraj) trajShow();
  if (isBoard) {
    // Personal Agent 模式已经有一条常驻 /api/agent-board/events（pa.boardEs）
    // 在同步同一份 state.agentBoard，不必再开第二条重复连接（还会在 ready 时
    // 多触发一次全量补拉）。
    const paSse = typeof agentModeOn === 'function' && agentModeOn() && typeof pa !== 'undefined' && pa.boardEs;
    if (!paSse) boardConnect();
    boardShow();
  }
  // display:none 的恢复/进入都不会产生 IntersectionObserver 的阈值变化（目标若
  // 在视口上方，隐藏前后相交比例都是 0），切 tab 时必须主动按几何位置重算：
  // 进入轨迹/看板时 gate 会收起它，切回对话时按当前滚动位置恢复。
  syncPinnedVisibility();
  if (typeof agentOnTabSwitch === 'function') agentOnTabSwitch(tab);
  if (typeof agentUnreadOnTabSwitch === 'function') agentUnreadOnTabSwitch(tab);
}

// 看板自动刷新：SSE 只负责「哪张卡变了」的轻量 delta，前端按 task_id 只重取
// 那一张（GET /api/agent-board/tasks/{id}）并原地 patch。事件先合并 180ms，
// 同一张卡多次变更只取最后一条；收到 full/未知事件才回退全量快照。全量快照
// 永远在后台拉，不清空列、不显示「正在读取看板快照…」——那个提示只属于初次加载。
// EventSource 自带断线重连；另外每 30s 检查一次，断线或 5 分钟没同步就兜底拉一次。
function boardConnect() {
  if (state.boardEs || typeof EventSource === 'undefined') return;
  const es = new EventSource('/api/agent-board/events');
  es.addEventListener('ready', boardOnReady);
  es.addEventListener('board', boardIngestEvent);
  es.onerror = () => {
    state.boardEsOpen = false;
    boardStartFallback();
  };
  state.boardEs = es;
  boardStartFallback();
}

function boardDisconnect() {
  boardStopFallback();
  if (!state.boardEs) return; // PA 模式的 SSE 不走 state.boardEs，别清共享去重状态
  if (state.boardSyncTimer) {
    clearTimeout(state.boardSyncTimer);
    state.boardSyncTimer = 0;
  }
  state.boardEsOpen = false;
  state.boardPending.clear();
  state.boardNeedFull = false;
  state.boardSeenSeq.clear();
  state.boardEs.close();
  state.boardEs = null;
}

function boardOnReady() {
  state.boardEsOpen = true;
  state.boardSeenSeq.clear(); // 服务重启后 seq 从头开始，重连必须重新接受
  boardStartFallback();
  if (!state.agentBoard) {
    if (!state.agentBoardLoading) boardLoadSnapshot();
    return;
  }
  // 正在拉 / 刚拉过快照时不重复补全量（例如 PA 常驻 SSE 与看板 tab 首次
  // ready 恰好在同一拍）。真正断线重连时 boardLastFullAt 已经老了，照常补。
  if (state.agentBoardLoading || state.boardSyncing) return;
  if (Date.now() - Math.max(state.boardLastFullAt || 0, state.mainAgentBoardAt || 0) < 1500) return;
  // 重连期间可能漏过事件：静默补一次全量，不闪 loading。
  state.boardNeedFull = true;
  boardSchedule(50);
}

function boardIngestEvent(ev) {
  let payload = {};
  try { payload = JSON.parse((ev && ev.data) || '{}'); } catch (_) { payload = {}; }
  if (payload.full || !Array.isArray(payload.changes) || !payload.changes.length) {
    state.boardNeedFull = true;
  } else {
    for (const change of payload.changes) {
      if (!change || !change.task_id) {
        state.boardNeedFull = true;
        continue;
      }
      const seq = Number(change.seq) || 0;
      if (seq) {
        const seen = state.boardSeenSeq.get(change.task_id) || 0;
        if (seq <= seen) continue; // 另一条 SSE（看板 tab / PA 面板）已经收过这条
        state.boardSeenSeq.set(change.task_id, seq);
      }
      state.boardPending.set(change.task_id, change);
    }
  }
  boardSchedule(180);
}

// 窗口式去抖：第一次事件后就定下刷新点，窗口内的后续事件只合并、不推迟，
// 免得持续事件流把刷新无限延后。
function boardSchedule(delay) {
  if (document.hidden && delay > 0) return;
  if (state.boardSyncTimer) return;
  state.boardSyncTimer = setTimeout(() => {
    state.boardSyncTimer = 0;
    boardFlush();
  }, delay);
}

async function boardFlush() {
  if (document.hidden) return; // 页面隐藏时暂停，回到前台再补
  if (state.agentBoardLoading || state.boardSyncing) {
    state.boardDirty = true;
    return;
  }
  if (!state.agentBoard && !state.boardNeedFull) {
    await boardLoadSnapshot();
    return;
  }
  if (state.boardNeedFull) {
    state.boardNeedFull = false;
    await boardLoadSnapshot();
    return;
  }
  if (!state.boardPending.size) return;
  const changes = [...state.boardPending.values()];
  state.boardPending.clear();
  // 一次变更多个任务（批量导入等）时逐卡拉取的收益已经不大，直接静默全量。
  if (changes.length > 8) {
    await boardLoadSnapshot();
    return;
  }
  await boardLoadDeltas(changes);
}

async function boardLoadDeltas(changes) {
  if (!state.agentBoard) {
    state.boardNeedFull = true;
    return;
  }
  state.boardSyncing = true;
  try {
    // 只拉受影响的卡；并行请求在事件合并后通常只有一两条。
    const results = await Promise.all(changes.map(async (change) => {
      if (change.archived) return { id: change.task_id, remove: true };
      const data = await api('/api/agent-board/tasks/' + encodeURIComponent(change.task_id));
      return { id: change.task_id, task: data.task };
    }));
    if (!boardApplyTaskUpdates(results)) {
      state.boardNeedFull = true;
      return;
    }
    const at = changes.map((c) => c.at).filter(Boolean).sort().pop();
    if (at) {
      state.agentBoard.generated_at = at;
      const updated = $('#board-updated');
      if (updated) {
        updated.textContent = '最后更新 ' + at;
        updated.title = '';
      }
    }
    state.boardLastError = '';
    state.mainAgentBoardAt = Date.now();
    renderMainAgents();
    if (typeof paAfterBoard === 'function') paAfterBoard();
    if (typeof wcOnBoardChange === 'function') wcOnBoardChange();
  } catch (err) {
    // 单卡拉取失败（网络/404/已归档）→ 回退一次静默全量刷新；已有看板保持不动。
    state.boardNeedFull = true;
    console.warn('看板增量刷新失败，改为全量刷新', err);
  } finally {
    state.boardSyncing = false;
    if (state.boardPending.size || state.boardNeedFull || state.boardDirty) {
      state.boardDirty = false;
      boardSchedule(0);
    }
  }
}

function boardStartFallback() {
  if (state.boardFallbackTimer) return;
  state.boardFallbackTimer = setInterval(() => {
    if (document.hidden) return;
    if (!state.boardEs) { boardStopFallback(); return; }
    const stale = Date.now() - (state.boardLastFullAt || 0) > 5 * 60 * 1000;
    if (!state.boardEsOpen || stale) {
      state.boardNeedFull = true;
      boardSchedule(0);
    }
  }, 30000);
}

function boardStopFallback() {
  if (!state.boardFallbackTimer) return;
  clearInterval(state.boardFallbackTimer);
  state.boardFallbackTimer = 0;
}

// 页面隐藏时暂停自动刷新（事件仍在本地合并），回到前台补一次；隐藏超过
// 一分钟则直接补全量快照，避免长时间没同步。
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (state.boardSyncTimer) {
      clearTimeout(state.boardSyncTimer);
      state.boardSyncTimer = 0;
    }
    return;
  }
  if (!state.boardEs && !state.agentBoard && !state.boardPending.size) return;
  if (Date.now() - (state.boardLastFullAt || 0) > 60000) state.boardNeedFull = true;
  if (state.boardPending.size || state.boardNeedFull) boardSchedule(0);
});

// 看板只对 main_agent 会话显示；取消标记时如果正停在看板，切回对话。
function syncMainAgentTabs(s) {
  const tab = document.querySelector('.chat-tab[data-tab="board"]');
  const visible = !!(s && s.main_agent);
  if (tab) {
    tab.classList.toggle('hidden', !visible);
    if (!visible && tab.classList.contains('active')) switchChatTab('chat');
  }
  // 历史检索同样是主 Agent 专属（索引只自动维护主 Agent 会话）。
  const hsBtn = $('#btn-history-search');
  if (hsBtn) hsBtn.classList.toggle('hidden', !visible);
  if (!visible) $('#modal-history-search')?.classList.add('hidden');
}

// ---------- worker 会话右侧：绑定卡片面板 ----------
// 只在 worker 会话（有 current、且不是 main_agent）显示；主 Agent 与看板页不受影响。
// 收起时是右侧一条窄轨（展开图标 + 卡片数 + 竖排标题），展开后是 340px 宽的卡片列表。
// 点一张卡进入「完整卡片详情」页（状态/基础信息/标签/产物/任务流 + 回复主 Agent、
// 验收通过），左上角返回按钮回到竖向卡片列表；详情是临时视图，收起面板即退出。
// 卡片来自已有的 GET /api/agent-board 快照，按「看板卡的 session == 当前会话 id」或
// 「看板卡的 worker == 当前会话 peer_name / name」匹配。展开状态按会话存 localStorage；
// 展开时跟随 /api/agent-board/events 自动刷新。
const WC_OPEN_PREFIX = 'cc-webui:wc-open:';

function wcStorageGet(prefix, sid, fallback) {
  try {
    const value = localStorage.getItem(prefix + sid);
    return value === null ? fallback : value;
  } catch (_) {
    return fallback;
  }
}

function wcStorageSet(prefix, sid, value) {
  try { localStorage.setItem(prefix + sid, value); } catch (_) {}
}

function wcIsOpen(s) {
  return !!(s && wcStorageGet(WC_OPEN_PREFIX, s.id, '') === '1');
}

function wcSetOpen(s, open) {
  if (!s || !s.id) return;
  wcStorageSet(WC_OPEN_PREFIX, s.id, open ? '1' : '0');
}

// 当前会话绑定的看板卡片（最近更新的在前）。
function wcBoundTasks(s) {
  const tasks = state.agentBoard && Array.isArray(state.agentBoard.tasks) ? state.agentBoard.tasks : [];
  if (!s || s.main_agent || !tasks.length) return [];
  const keys = [s.id, s.peer_name, s.name].filter(Boolean).map((k) => String(k));
  if (!keys.length) return [];
  const hit = (v) => v && keys.includes(String(v));
  return tasks
    .filter((t) => hit(t.session) || hit(t.worker))
    .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
}

// 详情页状态：按会话隔离；切会话 / 返回列表 / 收起面板时清空。
function wcDetailTaskId(s) {
  if (!s || state.wcDetail.sid !== s.id) return '';
  return state.wcDetail.taskId || '';
}

function wcReplyReset() {
  // 附件草稿按 task 保存在 wcReply.attachments 里，关闭/切换详情不丢；
  // 只有真正发出去（wcReplySend）或手动移除时才清。
  const attachments = state.wcReply && state.wcReply.attachments
    && typeof state.wcReply.attachments === 'object' ? state.wcReply.attachments : {};
  state.wcReply = { taskId: '', draft: '', notice: null, wait: null, freshKey: '', directFor: '', attachments };
}

// 某张卡的待发附件列表（稳定引用，供缩略图移除和异步上传的“过期”判断）。
function wcReplyAttachList(taskId) {
  const key = String(taskId || '');
  if (!state.wcReply.attachments || typeof state.wcReply.attachments !== 'object') {
    state.wcReply.attachments = {};
  }
  if (!Array.isArray(state.wcReply.attachments[key])) state.wcReply.attachments[key] = [];
  return state.wcReply.attachments[key];
}

function wcOpenDetail(s, taskId) {
  state.wcDetail = { sid: s && s.id ? s.id : '', taskId: String(taskId || ''), tab: 'overview', filter: 'all' };
  wcReplyReset();
  state.wcReply.taskId = String(taskId || '');
}

function wcCloseDetail() {
  state.wcDetail = { sid: '', taskId: '', tab: 'overview', filter: 'all' };
  wcReplyReset();
}

// 回复/验收都发给主 Agent 会话：服务端要求 board_task_id 只出现在主 Agent 会话里，
// 且只有主 Agent 的轮次结束才会自动把最终回复写回卡片时间线。
function wcMainAgentSession() {
  if (typeof mainAgentSessions !== 'function') return null;
  const list = mainAgentSessions();
  return (list && list[0]) || null;
}

function wcStatusClass(status) {
  switch (status) {
    case '进行中': return 'active';
    case '待人工':
    case '待验收': return 'warn';
    case '已完成': return 'done';
    case '已取消': return 'muted';
    case '新建': return 'new';
    default: return 'plain';
  }
}

function wcCountPill(n, cls) {
  const el = document.createElement('span');
  el.className = cls;
  el.textContent = String(n);
  el.title = `${n} 张绑定卡片`;
  return el;
}

// 收起态：整条窄轨就是一个按钮。
function wcRail(s, tasks) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'wc-rail';
  btn.title = `绑定卡片 ${tasks.length} 张（点击展开）`;
  btn.setAttribute('aria-label', `展开绑定卡片面板，共 ${tasks.length} 张`);
  btn.setAttribute('aria-expanded', 'false');
  const icon = document.createElement('i');
  icon.className = 'wc-rail-icon';
  icon.dataset.lucide = 'panel-right-open';
  const count = wcCountPill(tasks.length, 'wc-rail-count');
  if (!tasks.length) count.classList.add('zero');
  const label = document.createElement('span');
  label.className = 'wc-rail-label';
  label.textContent = '绑定卡片';
  btn.append(icon, count, label);
  btn.onclick = () => {
    wcSetOpen(s, true);
    wcRender(s);
    wcConnect(s);
  };
  return btn;
}

// 收起面板按钮（列表头与详情头共用）；收起时退出详情并断开 SSE。
function wcCollapseButton(s) {
  const collapse = document.createElement('button');
  collapse.type = 'button';
  collapse.className = 'icon-btn wc-collapse';
  collapse.title = '收起面板';
  collapse.setAttribute('aria-label', '收起绑定卡片面板');
  collapse.setAttribute('aria-expanded', 'true');
  const icon = document.createElement('i');
  icon.dataset.lucide = 'panel-right-close';
  collapse.append(icon);
  collapse.onclick = () => {
    wcSetOpen(s, false);
    wcDisconnect();
    wcCloseDetail();
    wcRender(s);
  };
  return collapse;
}

function wcHead(s, tasks) {
  const head = document.createElement('div');
  head.className = 'wc-head';
  const title = document.createElement('div');
  title.className = 'wc-head-title';
  const text = document.createElement('span');
  text.textContent = '绑定卡片';
  title.append(text, wcCountPill(tasks.length, 'wc-count'));
  head.append(title, wcCollapseButton(s));
  return head;
}

// 详情页头部：左上角返回按钮 + 「卡片详情」+ 状态胶囊 + 收起按钮。
// 详情页头部：与看板右栏 / 产物查看壳同一个 .pa-ah 头部（返回 + 状态胶囊 +
// 卡号 + 复制 + 收起）。
// 详情页头部：与看板右栏 / 产物查看壳同一个 .pa-ah 头部（返回 + 状态胶囊 +
// 卡号 + 复制 + 收起），不再叠加 wc-head 的列表头 padding。
function wcDetailHead(s, task) {
  const head = document.createElement('header');
  head.className = 'pa-ah wc-detail-head';
  const back = document.createElement('button');
  back.type = 'button';
  back.className = 'icon-btn wc-back';
  back.title = '返回卡片列表';
  back.setAttribute('aria-label', '返回卡片列表');
  const icon = document.createElement('i');
  icon.dataset.lucide = 'arrow-left';
  back.append(icon);
  back.onclick = () => {
    wcCloseDetail();
    wcRender(s);
  };
  head.append(back, CardPanel.statusPill(task));
  const wrap = document.createElement('span');
  wrap.className = 'pa-id-wrap';
  const id = document.createElement('span');
  id.className = 'mono pa-dim pa-ell pa-id';
  id.textContent = String(task.id || '');
  wrap.append(id);
  if (task.id) {
    const copy = CardPanel.copyButton(String(task.id), '复制');
    copy.classList.add('pa-id-copy');
    copy.title = '复制完整卡号：' + task.id;
    copy.setAttribute('aria-label', '复制完整卡号 ' + task.id);
    wrap.append(copy);
  }
  const sp = document.createElement('span');
  sp.className = 'pa-sp';
  head.append(wrap, sp, wcCollapseButton(s));
  return head;
}

function wcEmpty(s, loading) {
  const box = document.createElement('div');
  box.className = 'wc-empty';
  const title = document.createElement('div');
  title.className = 'wc-empty-title';
  title.textContent = loading ? '正在读取看板…' : '暂无绑定卡片';
  const hint = document.createElement('div');
  hint.className = 'wc-empty-hint';
  if (!loading) {
    const who = s.peer_name || s.name || s.id || '';
    hint.textContent = `主 Agent 在看板上把任务绑定到「${who}」后，会显示在这里。`;
  }
  box.append(title);
  if (hint.textContent) box.append(hint);
  return box;
}

// 窄面板里省掉年份和秒（完整时间放 title）。非标准格式原样返回。
// 详情里的一条产物：类型徽标 + 标题 + 类型/大小/时间，左边的打开区可点开。
// kind=url 用产物自己的分享链接；html/file 走 boardArtifactViewURL 换同源视图
// 地址（跨 origin 的托管链接在新标签里没有登录 cookie，会被 401/CORS 拦掉）。
// legacy report_file 没有 url，只展示路径信息。右侧分享动作：
//   - url 产物本身就是公开分享链接 → 直接复制；
//   - 托管产物 → 打开看板同一套「创建公开链接」弹窗（可复制/查看期限）；
//   - legacy 无可分享内容。
// 详情里的「产物」区块：0 个显示「—」，每个产物一条可打开/分享的条目。
// 详情页的小节标题（可带数量胶囊）。
// 任务流：看板任务的 timeline 已按最新在前返回，窄面板里逐条铺开、随面板滚动。
// 主 Agent 轮次结束、服务端把最终回复写回卡片后，提示「已回复」并高亮新回复。
// 主 Agent 轮次结束、服务端把最终回复写回卡片后，提示「已回复」、切到「动态」
// 并高亮新回复（与看板右栏同一行为）。
function wcReplySync(task) {
  const wait = state.wcReply.wait;
  state.wcReply.freshKey = '';
  if (!wait || wait.taskId !== (task.id || '')) return;
  const keys = boardReplyKeys(task);
  const fresh = keys.find((key) => !wait.baseline.includes(key));
  if (!fresh) return;
  state.wcReply.wait = null;
  state.wcReply.freshKey = fresh;
  state.wcReply.notice = {
    taskId: task.id || '',
    text: '已回复 · 最新回复见下方任务流',
    kind: 'ok',
  };
  state.wcDetail.tab = 'feed';
  state.wcDetail.filter = 'all';
}

function wcDetailSetNotice(text, kind) {
  const el = $('#wc-detail-notice');
  if (!el) return;
  el.textContent = text || '';
  el.className = 'pa-cstatus' + (kind ? ' ' + kind : '') + (text ? '' : ' hidden');
}

// 完整卡片详情：状态提示 + 基础信息 + 标签 + 产物 + 任务流。
// 卡片绑定的 worker 会话（只用于展示会话名 / 引擎 / 状态）。
function wcWorkerOfTask(task) {
  if (!task) return null;
  const list = Array.isArray(state.sessions) ? state.sessions : [];
  const sid = String(task.session || '').trim();
  if (sid) {
    const hit = list.find((x) => x && x.id === sid);
    if (hit) return hit;
  }
  const addr = String(task.worker || '').trim().toLowerCase();
  if (!addr) return null;
  return list.find((x) => x && !x.main_agent && !x.archived
    && [x.peer_name, x.name].some((n) => n && String(n).trim().toLowerCase() === addr)) || null;
}

function wcWorkerStateText(w) {
  const st = (w && w.status) || {};
  if (st.running) return '运行中';
  if (st.queued > 0) return '排队中';
  if (st.last_error && st.last_error !== 'interrupted') return '出错';
  return '空闲';
}

// 完整卡片详情：与看板右栏 / 产物查看壳共用 CardPanel 的区块渲染（状态说明、
// 产物轮次、最近动态、卡片档案、动态时间线），这里只接 worker 侧的数据与交互。
// 详情的「概览 / 动态」标签页（与看板右栏 .pa-ctabs 同款，固定在滚动区上方）。
function wcDetailTabs(s, task) {
  const tab = state.wcDetail.tab === 'feed' ? 'feed' : 'overview';
  const tabs = document.createElement('div');
  tabs.className = 'pa-ctabs wc-detail-tabs';
  tabs.setAttribute('role', 'tablist');
  const mkTab = (value, label, count) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', tab === value ? 'true' : 'false');
    if (tab === value) btn.classList.add('on');
    btn.textContent = label;
    if (count != null) {
      const em = document.createElement('em');
      em.textContent = String(count);
      btn.append(em);
    }
    btn.onclick = () => {
      state.wcDetail.tab = value;
      wcRender(s);
    };
    return btn;
  };
  const pending = !!(task && task.timeline_omitted && !Array.isArray(task.timeline));
  tabs.append(mkTab('overview', '概览'), mkTab('feed', '动态', pending ? '…' : CardPanel.taskEvents(task).length));
  return tabs;
}

// 完整卡片详情：与看板右栏 / 产物查看壳共用 CardPanel.cardOverview 的区块顺序
// （标题 / worker 状态行 / 产物 / 最近动态 / 卡片档案）与时间线，只接 worker 侧
// 的会话数据与回复 / 验收交互。
function wcTaskDetail(s, task) {
  wcReplySync(task);
  const tab = state.wcDetail.tab === 'feed' ? 'feed' : 'overview';
  const frag = document.createDocumentFragment();

  if (tab === 'feed') {
    const filters = document.createElement('div');
    filters.className = 'board-drawer-filters';
    const timeline = document.createElement('div');
    timeline.className = 'board-drawer-timeline';
    CardPanel.renderTimeline(task, {
      timeline, filters,
      filter: state.wcDetail.filter || 'all',
      onFilter: (key) => { state.wcDetail.filter = key; wcRender(s); },
      md: md,
      freshKey: state.wcReply.freshKey || '',
    });
    frag.append(filters, timeline);
    return frag;
  }

  const w = wcWorkerOfTask(task);
  const provNodes = [];
  if (w) {
    if (typeof statusDot === 'function') provNodes.push(CardPanel.el('span', statusDot(w)));
    provNodes.push(CardPanel.el('b', '', w.name || w.peer_name || w.id));
    provNodes.push(CardPanel.el('span', '', wcWorkerStateText(w)));
  }
  const rows = [];
  const row = (k, v, mono) => { if (v) rows.push([k, v, !!mono]); };
  row('任务 ID', task.id, true);
  row('worker', w ? (w.name || w.peer_name || w.id) : task.worker);
  if (w) row('引擎', [w.engine || w.cli, w.provider, w.model_override, w.effort_override].filter(Boolean).join(' · '));
  row('会话', task.session, true);
  row('工作区', task.cwd || (w && w.cwd), true);
  row('项目', task.project);
  row('状态', task.status);
  row('更新时间', task.updated_at);
  row('最近事件', task.last_event);
  if (Array.isArray(task.tags) && task.tags.length) row('标签', task.tags.join(' / '));
  row('说明', task.status_reason || task.progress);
  const overview = document.createElement('div');
  overview.className = 'wc-detail-overview';
  overview.append(CardPanel.cardOverview(task, {
    providerNodes: w ? provNodes : null,
    updatedText: task.updated_at ? '更新于 ' + CardPanel.relativeTime(task.updated_at) : '',
    md: md,
    freshKey: state.wcReply.freshKey || '',
    onShowFeed: () => { state.wcDetail.tab = 'feed'; wcRender(s); },
    artifactOpts: {
      copyButton: (text, label) => boardCopyButton(text, label),
      preview: typeof boardOpenArtifactPreview === 'function' ? boardOpenArtifactPreview : undefined,
      share: typeof boardOpenShareDialog === 'function' ? boardOpenShareDialog : undefined,
    },
    profileRows: rows,
  }));
  frag.append(overview);
  return frag;
}

// 待验收卡片的固定动作条（与看板右栏 .pa-af 同款，位于滚动区与 composer 之间）。
function wcDetailAction(s, task) {
  if (!task || task.status !== '待验收') return null;
  const main = wcMainAgentSession();
  const canReply = !!main;
  const footer = document.createElement('footer');
  footer.className = 'pa-af wc-detail-actions';
  const row = document.createElement('div');
  row.className = 'pa-btns';
  const sp = document.createElement('span');
  sp.className = 'pa-sp';
  const accept = document.createElement('button');
  accept.type = 'button';
  accept.className = 'perm-btn perm-allow wc-accept-btn';
  accept.textContent = '通过验收';
  accept.title = '把验收决定发给主 Agent（由主 Agent 更新卡片状态）';
  accept.disabled = !canReply;
  accept.onclick = () => wcAcceptTask(s, task, accept);
  row.append(sp, accept);
  footer.append(row);
  return footer;
}

// 发送到主 Agent 会话：带 board_task_id（服务端只允许主 Agent 会话携带），
// 同时把用户消息记进卡片时间线；最终回复由服务端在轮次结束后自动回写。
async function wcSendToMain(task, text, opts) {
  const o = opts || {};
  const main = wcMainAgentSession();
  if (!main) {
    state.wcReply.notice = {
      taskId: task.id || '',
      text: '未找到主 Agent 会话，未发送。请先打开/创建一个主 Agent 会话。',
      kind: 'error',
    };
    wcDetailSetNotice(state.wcReply.notice.text, 'error');
    return false;
  }
  if (o.btn) o.btn.disabled = true;
  try {
    const baseline = boardReplyKeys(task);
    const message = boardTaskContext(task, '来自 worker 卡片详情') + '\n' + text;
    await api(`/api/sessions/${encodeURIComponent(main.id)}/messages`, {
      method: 'POST',
      // 图片走 base64 内嵌、文件只带服务端已落盘的路径，与主 composer /
      // 看板抽屉同一套结构；没有附件时不带字段，保持旧请求体。
      body: JSON.stringify({
        text: message,
        images: o.images && o.images.length ? o.images : undefined,
        files: o.files && o.files.length ? o.files : undefined,
        board_task_id: task.id || undefined,
      }),
    });
    await boardAppendUserEvent(task.id, o.eventText || text);
    state.wcReply.wait = { taskId: task.id || '', baseline };
    state.wcReply.notice = {
      taskId: task.id || '',
      text: o.notice || '已发送 · 等待主 Agent 回复…',
      kind: 'queued',
    };
    wcDetailSetNotice(state.wcReply.notice.text, 'queued');
    return true;
  } catch (e) {
    state.wcReply.notice = {
      taskId: task.id || '',
      text: '发送失败：' + (e && e.message ? e.message : e),
      kind: 'error',
    };
    wcDetailSetNotice(state.wcReply.notice.text, 'error');
    return false;
  } finally {
    if (o.btn) o.btn.disabled = false;
  }
}

// 回复框可粘贴/拖拽/选择图片和文件；上传与校验规则和主 composer / 看板抽屉一致：
// 图片 4 张 / 10MB 走 base64 内嵌，其余文件 8 个 / 40MB 落盘。图片同时留一份到
// 主 Agent 会话上传目录，任务流里才有可点开的 URL（postMessage 不回传落盘名）。
async function wcReplyAddFiles(task, files) {
  if (!task || !files || !files.length) return;
  const main = wcMainAgentSession();
  if (!main) {
    wcDetailSetNotice('未找到主 Agent 会话，不能添加附件', 'error');
    return;
  }
  const taskId = String(task.id || '');
  const sid = main.id;
  const list = wcReplyAttachList(taskId);
  // 上传是异步的：切卡 / 发送后返回的结果不能落到别的卡或已清空的草稿里。
  const stale = () => wcReplyAttachList(taskId) !== list
    || (state.wcDetail.taskId || '') !== taskId;
  // mcode/codex 没有内嵌图片通道，图片和主 composer 一样降级成文件附件。
  const noInlineImages = !engineTakesImages(main.engine || 'claude');
  for (const f of files) {
    if (stale()) return;
    if (ALLOWED_MIME.includes(f.type) && !noInlineImages) {
      const imgs = list.filter((a) => a.kind === 'image').length;
      if (imgs >= MAX_IMAGES) {
        wcDetailSetNotice(`最多 ${MAX_IMAGES} 张图片`, 'error');
        continue;
      }
      if (f.size > MAX_IMAGE_BYTES) {
        wcDetailSetNotice(`图片过大：${f.name}（${fmtMiB(f.size)}MB > ${MAX_IMAGE_BYTES >> 20}MB）`, 'error');
        continue;
      }
      try {
        const [img, up] = await Promise.all([
          inlineImageData(f), // 内嵌副本用缩图；落盘那份保留原图给时间线 URL
          uploadAttachment(f, sid),
        ]);
        if (stale()) return;
        list.push({ kind: 'image', media_type: img.media_type, data: img.data, name: up.name, size: up.size, sid });
      } catch (e) {
        if (stale()) return;
        wcDetailSetNotice(`添加图片失败：${f.name || '图片'}（${e.message || 'unknown error'}）`, 'error');
      }
      continue;
    }
    const nFiles = list.filter((a) => a.kind === 'file').length;
    if (nFiles >= MAX_FILES) {
      wcDetailSetNotice(`最多 ${MAX_FILES} 个文件附件`, 'error');
      continue;
    }
    if (f.size > MAX_FILE_BYTES) {
      wcDetailSetNotice(`文件过大：${f.name}（${fmtMiB(f.size)}MB > ${MAX_FILE_BYTES >> 20}MB）`, 'error');
      continue;
    }
    try {
      const up = await uploadAttachment(f, sid);
      if (stale()) return;
      list.push({ kind: 'file', name: up.name, size: up.size, path: up.path, sid });
    } catch (e) {
      if (stale()) return;
      wcDetailSetNotice(`上传失败：${f.name}（${e.message || 'unknown error'}）`, 'error');
    }
  }
  wcRenderReplyAttached();
}

// 从粘贴事件里提取文件（截图可能出现在 items 或 files，取到一处即可）。
function wcReplyPasteFiles(e) {
  const dt = e && e.clipboardData;
  if (!dt) return [];
  const files = [];
  const items = dt.items;
  if (items && items.length) {
    for (const item of items) {
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
  }
  if (!files.length && dt.files && dt.files.length) files.push(...dt.files);
  return files;
}

function wcRenderReplyAttached() {
  const box = $('#wc-reply-attached');
  if (!box) return;
  const taskId = state.wcDetail.taskId || '';
  if (!taskId) return;
  renderAttachmentThumbs(box, wcReplyAttachList(taskId));
}

async function wcReplySend(s, task, btn) {
  const input = $('#wc-reply-input');
  const text = input ? input.value.trim() : (state.wcReply.draft || '').trim();
  const taskId = String(task.id || '');
  const list = wcReplyAttachList(taskId);
  if (!text && !list.length) {
    wcDetailSetNotice('请输入回复内容或添加图片/文件', 'error');
    return;
  }
  const main = wcMainAgentSession();
  const images = list.filter((a) => a.kind === 'image')
    .map((a) => ({ media_type: a.media_type, data: a.data }));
  const files = list.filter((a) => a.kind === 'file')
    .map((a) => ({ name: a.name, path: a.path }));
  // 任务流只记 Markdown 链接（指向主 Agent 会话上传目录），不塞 base64。
  const links = main ? boardAttachmentLinks(list, main.id) : [];
  const body = text || '（见附件）';
  const worker = (state.wcReply.directFor === taskId && typeof boardTaskWorker === 'function')
    ? boardTaskWorker(task) : null;
  let directFail = '';
  if (worker && main && typeof boardPostToWorker === 'function') {
    const baseline = boardReplyKeys(task);
    const sent = await boardPostToWorker(task, {
      text: boardTaskContext(task, '来自 worker 卡片详情') + '\n' + body,
      body,
      images,
      files,
    }, main.id);
    if (sent.ok) {
      delete state.wcReply.attachments[taskId];
      if (state.wcReply.taskId === taskId) {
        state.wcReply.draft = '';
        if (input) { input.value = ''; input.style.height = 'auto'; }
      }
      state.wcReply.wait = { taskId, baseline };
      state.wcReply.notice = {
        taskId,
        text: '已发送给 ' + boardWorkerName(worker) + ' · 等待回复…',
        kind: 'queued',
      };
      wcDetailSetNotice(state.wcReply.notice.text, 'queued');
      wcRender(s);
      return;
    }
    state.wcReply.directFor = '';
    directFail = sent.error || '';
  }
  const ok = await wcSendToMain(task, body, {
    eventText: boardEventText(text, links),
    images,
    files,
    notice: directFail ? 'worker 直投失败，已转交主 Agent（' + directFail + '）' : undefined,
  });
  if (!ok) return; // 失败保留正文和附件，方便直接重试
  delete state.wcReply.attachments[taskId];
  if (state.wcReply.taskId === taskId) {
    state.wcReply.draft = '';
    if (input) {
      input.value = '';
      input.style.height = 'auto';
    }
  }
  wcRender(s);
}

// 「验收通过」= 把决定交给主 Agent：主 Agent 核对产物后自行把卡置为已完成，
// 前端不直接 PATCH 卡片状态（不绕过主 Agent 写卡片）。
async function wcAcceptTask(s, task, btn) {
  const instruction = `用户从 worker 卡片详情点击了「验收通过」。
请核对该卡产物与最近回报：确认无误后把状态置为「已完成」，并在任务流记一条验收记录；
如果还有问题，请说明原因并保持/调整状态。`;
  const ok = await wcSendToMain(task, instruction, {
    eventText: '验收通过',
    notice: '已提交验收 · 等待主 Agent 处理…',
    btn,
  });
  if (ok) wcRender(s);
}

// 回复框按草稿内容自撑高（与看板右栏 paRenderComposer 的 grow 一致）。
// wcRender 在 SSE 刷新 / 切标签页时会重建 DOM：草稿 value 恢复后必须再撑一次，
// 否则多行草稿会被压回默认一行、在框内滚动，看起来不像看板右栏那样向上顶开。
function wcGrowReplyInput(input) {
  if (!input) return;
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 120) + 'px';
}

// 详情页底部：回复主 Agent 输入框 + 验收通过。回复目标固定为主 Agent 会话，
// 即使当前停在 worker 会话也不直接写卡片或发给 worker。
// 详情页底部：与看板右栏同款的「发往」收件人切换 + 留言 composer。
// 默认发给主 Agent 会话；也可以直接发给卡绑定的 worker（失败回退主 Agent）。
function wcDetailFooter(s, task) {
  const footer = document.createElement('div');
  footer.className = 'pa-acmp wc-detail-footer';
  const main = wcMainAgentSession();
  const canReply = !!main;
  const taskId = String(task.id || '');
  const worker = typeof boardTaskWorker === 'function' ? boardTaskWorker(task) : null;
  const direct = !!(worker && state.wcReply.directFor === taskId);

  // 状态条与看板右栏留言框共用 .pa-cstatus；composer 本体共用 noteComposerBox。
  const notice = document.createElement('div');
  notice.id = 'wc-detail-notice';
  notice.className = 'pa-cstatus';
  const current = state.wcReply.notice && state.wcReply.notice.taskId === taskId
    ? state.wcReply.notice : null;
  if (current) {
    notice.textContent = current.text;
    notice.classList.add(current.kind);
  } else if (!canReply) {
    notice.textContent = '未找到主 Agent 会话，暂不能回复或验收。';
    notice.classList.add('error');
  } else {
    notice.classList.add('hidden');
  }

  // 待发附件缩略图（按 task 保存在 state.wcReply.attachments，SSE 重绘不丢）。
  const attached = document.createElement('div');
  attached.id = 'wc-reply-attached';
  attached.className = 'attached-images pa-catt';
  if (canReply) renderAttachmentThumbs(attached, wcReplyAttachList(taskId));

  // 「发往」收件人 chip：与看板抽屉 / PA 右栏共用 boardRecipientRow。
  const recipient = document.createElement('div');
  recipient.className = 'board-recipient-row';
  if (typeof boardRecipientRow === 'function' && (worker || canReply)) {
    recipient.append(boardRecipientRow(task, direct, (isDirect) => {
      state.wcReply.directFor = isDirect && worker ? taskId : '';
      wcRender(s);
    }, { mainName: main ? (main.peer_name || main.name || 'mainAgent') : '主 Agent' }));
  }

  const composer = noteComposerBox({
    inputId: 'wc-reply-input',
    placeholder: !canReply
      ? '未找到主 Agent 会话'
      : (direct && worker
        ? `直接给 ${boardWorkerName(worker)} 留言（不经过主 Agent）`
        : `给 ${main.peer_name || main.name || 'mainAgent'} 留言（带上这张卡的上下文）`),
    disabled: !canReply,
    value: state.wcReply.taskId === taskId ? (state.wcReply.draft || '') : '',
    ariaLabel: '回复主 Agent',
    sendTitle: '发送到主 Agent',
    onSend: () => wcReplySend(s, task, null),
  });
  const input = composer.input;

  input.addEventListener('input', () => {
    state.wcReply.taskId = taskId;
    state.wcReply.draft = input.value;
    wcGrowReplyInput(input);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      wcReplySend(s, task, null);
    }
  });
  // 粘贴截图/文件：与看板留言框一致；文本粘贴不受影响。
  input.addEventListener('paste', (e) => {
    const files = wcReplyPasteFiles(e);
    if (!files.length) return;
    e.preventDefault();
    wcReplyAddFiles(task, files);
  });
  // 拖拽文件到整个 footer 都可放下，不必精准落在 textarea 上。
  footer.addEventListener('dragover', (e) => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  footer.addEventListener('drop', (e) => {
    if (!e.dataTransfer || !e.dataTransfer.files || !e.dataTransfer.files.length) return;
    e.preventDefault();
    wcReplyAddFiles(task, [...e.dataTransfer.files]);
  });
  // 文件选择器：移动端没有粘贴/拖拽时用。
  const picker = document.createElement('input');
  picker.type = 'file';
  picker.id = 'wc-reply-file-input';
  picker.multiple = true;
  picker.hidden = true;
  picker.disabled = !canReply;
  picker.addEventListener('change', () => {
    const files = [...(picker.files || [])];
    picker.value = '';
    if (files.length) wcReplyAddFiles(task, files);
  });
  composer.attach.onclick = () => picker.click();

  const meta = document.createElement('div');
  meta.className = 'pa-cmeta';
  const hint = document.createElement('span');
  hint.textContent = 'Enter 发送 · Shift+Enter 换行';
  const spacer = document.createElement('span');
  spacer.className = 'pa-sp';
  meta.append(hint, spacer);

  footer.append(notice, attached, recipient, composer.box, picker, meta);
  return footer;
}

// 卡片列表项：整张卡点开进详情页（不再是内联手风琴）。
function wcTaskItem(s, task) {
  const taskId = String(task.id || '');
  const item = document.createElement('article');
  item.className = 'wc-card';
  item.dataset.taskId = taskId;

  const head = document.createElement('button');
  head.type = 'button';
  head.className = 'wc-card-head';
  head.setAttribute('aria-label', `打开卡片详情：${task.title || taskId || ''}`);
  const caret = document.createElement('i');
  caret.className = 'wc-caret';
  caret.dataset.lucide = 'chevron-right';

  const main = document.createElement('span');
  main.className = 'wc-card-main';
  const line = document.createElement('span');
  line.className = 'wc-card-line';
  const status = document.createElement('span');
  status.className = 'wc-status wc-st-' + wcStatusClass(task.status);
  status.textContent = task.status || '未知';
  const title = document.createElement('span');
  title.className = 'wc-card-title';
  title.textContent = task.title || task.full_title || '（无标题）';
  title.title = task.full_title || task.title || '';
  line.append(status, title);
  const last = document.createElement('span');
  last.className = 'wc-card-last';
  last.textContent = task.last_event || task.progress || '暂无最近事件';
  last.title = last.textContent;
  main.append(line, last);
  head.append(caret, main);
  head.onclick = () => {
    wcOpenDetail(s, taskId);
    wcRender(s);
  };
  item.append(head);
  return item;
}

// 渲染当前会话的面板（幂等，可反复调用）。不负责 SSE 连接，连接见 wcOnSession。
// SSE 刷新会重建 DOM：在这里保存/恢复回复输入框的焦点和光标，避免打断输入。
function wcRender(s) {
  const panel = $('#worker-cards');
  const mask = $('#worker-cards-mask');
  if (!panel) return;
  const visible = !!(s && s.id && !s.main_agent);
  panel.classList.toggle('hidden', !visible);
  if (!visible) {
    panel.innerHTML = '';
    panel.classList.remove('wc-collapsed');
    panel.dataset.sid = '';
    panel.dataset.detailKey = '';
    wcCloseDetail();
    if (mask) mask.classList.add('hidden');
    return;
  }
  panel.dataset.sid = s.id;
  const tasks = wcBoundTasks(s);
  const open = wcIsOpen(s);
  panel.classList.toggle('wc-collapsed', !open);
  const active = document.activeElement;
  const replyFocus = open && active && active.id === 'wc-reply-input' ? active : null;
  const selStart = replyFocus ? replyFocus.selectionStart : null;
  const selEnd = replyFocus ? replyFocus.selectionEnd : null;
  // SSE 刷新会重建详情 DOM：同一张卡同一标签页时保住正文滚动位置（看板右栏
  // paAside 同款）；切卡 / 切标签页才回到顶部。
  const prevBody = open ? panel.querySelector('.wc-detail-body') : null;
  const prevKey = panel.dataset.detailKey || '';
  const prevTop = prevBody ? prevBody.scrollTop : 0;
  panel.innerHTML = '';
  if (!open) {
    wcCloseDetail();
    panel.dataset.detailKey = '';
    panel.append(wcRail(s, tasks));
    if (mask) mask.classList.add('hidden');
  } else {
    const detailId = wcDetailTaskId(s);
    const detailTask = detailId
      ? tasks.find((task) => String(task.id || '') === detailId) : null;
    if (detailTask) {
      const body = document.createElement('div');
      body.className = 'pa-ab wc-detail-body';
      body.append(wcTaskDetail(s, detailTask));
      const kids = [wcDetailHead(s, detailTask), wcDetailTabs(s, detailTask), body];
      const action = wcDetailAction(s, detailTask);
      if (action) kids.push(action);
      kids.push(wcDetailFooter(s, detailTask));
      panel.append(...kids);
      const detailKey = detailId + '|' + (state.wcDetail.tab === 'feed' ? 'feed' : 'overview');
      panel.dataset.detailKey = detailKey;
      if (prevKey === detailKey) body.scrollTop = prevTop;
      const replyInput = $('#wc-reply-input');
      if (replyInput && replyInput.value) wcGrowReplyInput(replyInput);
      if (typeof boardTaskNeedsDetail === 'function' && boardTaskNeedsDetail(detailTask)
        && typeof boardFetchTaskDetail === 'function') {
        boardFetchTaskDetail(detailTask.id).then(() => {
          if (state.wcDetail.taskId !== detailTask.id) return;
          if (state.current && state.current.id === s.id) wcRender(state.current);
        });
      }
    } else {
      if (detailId) wcCloseDetail();
      panel.dataset.detailKey = '';
      panel.append(wcHead(s, tasks));
      const body = document.createElement('div');
      body.className = 'wc-body';
      if (!tasks.length) {
        body.append(wcEmpty(s, !state.agentBoard));
      } else {
        tasks.forEach((task) => body.append(wcTaskItem(s, task)));
      }
      panel.append(body);
    }
    // 遮罩只在窄屏生效（CSS 媒体查询控制 display），宽屏留着也无害。
    if (mask) mask.classList.remove('hidden');
  }
  renderIcons(panel);
  if (replyFocus) {
    const input = $('#wc-reply-input');
    if (input) {
      input.focus();
      try { input.setSelectionRange(selStart, selEnd); } catch (_) {}
    }
  }
}

function wcDisconnect() {
  if (state.workerCardsEs) state.workerCardsEs.close();
  state.workerCardsEs = null;
  state.workerCardsSid = null;
}

// 面板展开时订阅看板变化；同会话重复调用不会叠出第二条连接。
function wcConnect(s) {
  if (!s || !s.id || s.main_agent) return;
  if (state.workerCardsEs && state.workerCardsSid === s.id) return;
  wcDisconnect();
  const es = new EventSource('/api/agent-board/events');
  es.addEventListener('ready', () => wcRefresh(s.id));
  es.addEventListener('board', (ev) => {
    // 有 task_id delta 时走看板和 PA 同一套增量路径：只取受影响的那张卡，
    // 重绘由 boardLoadDeltas/boardLoadSnapshot 末尾的 wcOnBoardChange 触发。
    // 不能用整份快照响应每条看板事件（大看板每条事件都是 4-5 MB）。
    let payload = null;
    try { payload = JSON.parse((ev && ev.data) || '{}'); } catch (_) { payload = null; }
    if (payload && !payload.full && Array.isArray(payload.changes) && payload.changes.length
      && typeof boardIngestEvent === 'function') {
      boardIngestEvent(ev);
      return;
    }
    wcRefresh(s.id);
  });
  state.workerCardsEs = es;
  state.workerCardsSid = s.id;
}

// 看板 state 更新后同步重绘当前 worker 的绑定卡片面板（没有面板/在 PA 模式时不做事）。
function wcOnBoardChange() {
  const cur = state.current;
  if (!cur || cur.main_agent || !state.workerCardsEs) return;
  if (typeof wcRender === 'function') wcRender(cur);
}

async function wcRefresh(sid) {
  if (!state.current || state.current.id !== sid || state.current.main_agent) return;
  if (state.agentBoardLoading) return;
  state.agentBoardLoading = true;
  try {
    const data = await api('/api/agent-board?lite=1');
    if (typeof boardApplySnapshotData === 'function') boardApplySnapshotData(data);
    else { state.agentBoard = data; state.mainAgentBoardAt = Date.now(); }
  } catch (_) {
    // 看板接口失败时保留旧快照，面板不闪空；记时间戳避免每次会话刷新都重试。
    state.mainAgentBoardAt = Date.now();
  } finally {
    state.agentBoardLoading = false;
  }
  // 拉取期间可能已经切了会话：快照是全局的，给当前 worker 会话重绘即可；
  // 它若开着面板但连接属于上一个会话，顺手换一条 SSE。
  const cur = state.current;
  if (cur && !cur.main_agent) {
    wcRender(cur);
    if (wcIsOpen(cur) && (!state.workerCardsEs || state.workerCardsSid !== cur.id)) wcConnect(cur);
  }
}

// 打开会话 / 会话元数据变化时的统一入口：渲染 + 按需拉快照 + 管理 SSE。
function wcOnSession(s) {
  if (!s || s.main_agent) {
    wcDisconnect();
    wcRender(null);
    return;
  }
  if (state.wcDetail.sid && state.wcDetail.sid !== s.id) wcCloseDetail();
  wcRender(s);
  if (wcIsOpen(s)) wcConnect(s);
  else wcDisconnect();
  const fresh = state.agentBoard && Date.now() - (state.mainAgentBoardAt || 0) < 60000;
  if (!fresh) wcRefresh(s.id);
}

// 窄屏遮罩点击：收起面板；Esc 在详情页先返回列表，再按一次才收起（宽屏同理）。
function wcCollapse() {
  const s = state.current;
  if (!s || !wcIsOpen(s)) return;
  wcSetOpen(s, false);
  wcDisconnect();
  wcCloseDetail();
  wcRender(s);
}

(() => {
  const mask = $('#worker-cards-mask');
  if (mask) mask.onclick = wcCollapse;
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !state.current || !wcIsOpen(state.current)) return;
    // 分享弹窗自己处理 Esc，别顺手把详情也退了。
    const share = $('#board-share-modal');
    if (share && !share.classList.contains('hidden')) return;
    if (wcDetailTaskId(state.current)) {
      wcCloseDetail();
      wcRender(state.current);
      return;
    }
    wcCollapse();
  });
})();

function boardTaskTags(task) {
  const tags = Array.isArray(task.tags) ? task.tags.filter(Boolean) : [];
  if (!tags.length) return null;
  const row = document.createElement('div');
  tags.forEach((tag) => {
    const chip = document.createElement('span');
    chip.className = 'board-tag';
    chip.textContent = tag;
    row.append(chip);
  });
  return row;
}

function boardTaskCard(task) {
  const card = document.createElement('article');
  card.className = 'board-card';
  card.tabIndex = 0;
  card.setAttribute('role', 'button');
  card.setAttribute('aria-label', `查看 ${task.id || ''} ${task.title || ''}`);
  card.dataset.taskId = task.id || '';
  if (state.boardSelectedId === task.id) card.classList.add('board-card-selected');

  const top = document.createElement('div');
  top.className = 'board-card-top';
  const id = document.createElement('span');
  id.className = 'board-card-id';
  id.textContent = task.id || '';
  const project = document.createElement('span');
  project.className = 'board-project';
  project.textContent = task.project || '未分类';
  project.title = task.project || '';
  top.append(id, project);

  const title = document.createElement('div');
  title.className = 'board-card-title';
  title.textContent = task.title || '（无标题）';
  title.title = task.full_title || task.title || '';

  const tags = boardTaskTags(task);
  if (tags) tags.className = 'board-card-tags';

  const meta = document.createElement('div');
  meta.className = 'board-card-meta';
  const worker = document.createElement('b');
  worker.textContent = task.worker || '未派工';
  meta.append('worker：', worker, ' · ', task.updated_at || '—');

  card.append(top);
  if (tags) card.append(tags);
  card.append(title, meta);
  if (task.progress) {
    const progress = document.createElement('div');
    progress.className = 'board-card-progress';
    progress.textContent = task.progress;
    progress.title = task.progress;
    card.append(progress);
  }
  // Personal Agent 模式：卡片详情在右栏（agent-aside.js），不再弹抽屉。
  const openTask = () => {
    if (typeof agentModeOn === 'function' && agentModeOn()) agentOpenCard(task.id);
    else boardOpenDrawer(task);
  };
  card.onclick = openTask;
  card.onkeydown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openTask();
    }
  };
  return card;
}

function boardDrawerLine(container, label, value, linkHref) {
  if (!value) return;
  const row = document.createElement('div');
  const b = document.createElement('b');
  b.textContent = label + '：';
  row.append(b);
  if (linkHref) {
    const a = document.createElement('a');
    a.href = linkHref;
    a.target = '_blank';
    a.rel = 'noopener';
    a.textContent = String(value);
    row.append(a);
  } else {
    row.append(String(value));
  }
  container.append(row);
}

let boardDrawerPane = 'overview';
let boardDrawerPaneTaskId = null;
let boardTimelineFilter = 'all';

function boardShowPane(name) {
  boardDrawerPane = name;
  document.querySelectorAll('.board-drawer-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.boardPane === name);
  });
  ['overview', 'timeline', 'links', 'raw'].forEach((pane) => {
    const el = $('#board-pane-' + pane);
    if (el) el.classList.toggle('hidden', pane !== name);
  });
}

function boardCopyText(text, button) {
  if (!text) return;
  const done = () => {
    if (!button) return;
    const old = button.textContent;
    button.textContent = '已复制';
    setTimeout(() => { button.textContent = old; }, 1200);
  };
  if (navigator.clipboard) {
    navigator.clipboard.writeText(String(text)).then(done).catch(() => {});
  } else {
    done();
  }
}

function boardCopyButton(text, label = '复制') {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'board-copy-btn';
  button.textContent = label;
  button.onclick = (e) => {
    e.stopPropagation();
    boardCopyText(text, button);
  };
  return button;
}

function boardPaneRow(label, value, copyValue) {
  const row = document.createElement('div');
  row.className = 'board-pane-row';
  const key = document.createElement('span');
  key.className = 'board-pane-key';
  key.textContent = label;
  const val = document.createElement('span');
  val.className = 'board-pane-value' + (copyValue ? ' mono' : '');
  val.textContent = value || '—';
  val.title = value || '';
  row.append(key, val);
  if (copyValue) row.append(boardCopyButton(copyValue));
  return row;
}

// ---------- 看板轻量快照与按需详情 ----------
// GET /api/agent-board?lite=1 只带卡片元数据、不带每张卡的时间线（大看板从
// 4-5 MB 降到几百 KB，也省掉 N 次事件查询）。时间线由抽屉 / PA 右栏 /
// worker 卡片详情打开时按需取 GET /api/agent-board/tasks/{id}；SSE delta 拉回
// 的本来就是完整任务，合并后自然补齐。
const boardTaskDetailInflight = new Map();
function boardTaskNeedsDetail(task) {
  if (!task) return false;
  const timelinePending = !!(task.timeline_omitted && !Array.isArray(task.timeline));
  // lite 快照给 artifacts 的是 [] 占位 + 标记，所以只看标记。
  const artifactsPending = !!task.artifacts_omitted;
  return timelinePending || artifactsPending;
}
function boardMergeTaskDetail(task) {
  const data = state.agentBoard;
  if (!data || !task || !task.id) return false;
  const tasks = data.tasks || (data.tasks = []);
  const idx = tasks.findIndex((t) => t.id === task.id);
  if (idx < 0) return false;
  const merged = Object.assign({}, tasks[idx], task);
  if (Array.isArray(task.timeline)) delete merged.timeline_omitted;
  if (Array.isArray(task.artifacts)) delete merged.artifacts_omitted;
  tasks[idx] = merged;
  return true;
}
function boardFetchTaskDetail(id, force) {
  if (!id) return Promise.resolve(null);
  const tasks = ((state.agentBoard && state.agentBoard.tasks) || []);
  const cur = tasks.find((t) => t.id === id);
  if (!cur) return Promise.resolve(null);
  if (!force && !boardTaskNeedsDetail(cur)) return Promise.resolve(cur);
  if (boardTaskDetailInflight.has(id)) return boardTaskDetailInflight.get(id);
  const p = api('/api/agent-board/tasks/' + encodeURIComponent(id))
    .then((res) => {
      const task = res && res.task;
      if (!task) throw new Error('empty task');
      // SSE delta 可能已在这期间把完整任务合并进来了：别用更早发出的详情
      // 响应把更新的时间线覆盖回去（force 是手动刷新，可以覆盖）。
      const latest = ((state.agentBoard && state.agentBoard.tasks) || []).find((t) => t.id === id);
      if (force || !latest || boardTaskNeedsDetail(latest)) boardMergeTaskDetail(task);
      return latest || task;
    })
    .catch(() => {
      // 取不到详情时别让每次渲染都重试：退化成空时间线 / 空产物列表。
      const latest = ((state.agentBoard && state.agentBoard.tasks) || []).find((t) => t.id === id);
      if (latest && boardTaskNeedsDetail(latest)) {
        if (!Array.isArray(latest.timeline)) latest.timeline = [];
        if (!Array.isArray(latest.artifacts)) latest.artifacts = [];
        delete latest.timeline_omitted;
        delete latest.artifacts_omitted;
      }
      return null;
    })
    .finally(() => boardTaskDetailInflight.delete(id));
  boardTaskDetailInflight.set(id, p);
  return p;
}
function boardApplySnapshotData(data) {
  if (!data) return;
  const old = new Map((((state.agentBoard || {}).tasks) || []).map((t) => [t.id, t]));
  for (const t of (data.tasks || [])) {
    if (!t) continue;
    const prev = old.get(t.id);
    if (!prev) continue;
    if (t.timeline_omitted && !Array.isArray(t.timeline) && Array.isArray(prev.timeline)) {
      t.timeline = prev.timeline;
      delete t.timeline_omitted;
    }
    if (t.artifacts_omitted && Array.isArray(prev.artifacts) && !prev.artifacts_omitted) {
      t.artifacts = prev.artifacts;
      delete t.artifacts_omitted;
    }
  }
  state.agentBoard = data;
  state.mainAgentBoardAt = Date.now();
  state.boardLastFullAt = Date.now();
}

function boardTaskEvents(task) {
  return CardPanel.taskEvents(task);
}

function boardTaskAge(events) {
  const stamps = events.map((e) => e.at).filter(Boolean).sort();
  if (!stamps.length) return '—';
  const start = new Date(stamps[0].replace(' ', 'T'));
  if (Number.isNaN(start.getTime())) return '—';
  const mins = Math.max(0, Math.round((Date.now() - start.getTime()) / 60000));
  if (mins < 60) return mins + ' 分钟';
  const hours = Math.floor(mins / 60);
  if (hours < 48) return hours + ' 小时';
  return Math.floor(hours / 24) + ' 天';
}

function boardStatusCallout(task) {
  return CardPanel.statusCallout(task);
}

function boardRenderOverview(task) {
  const callout = $('#board-drawer-callout');
  if (callout) {
    const info = boardStatusCallout(task);
    callout.className = 'board-callout ' + info.cls;
    callout.innerHTML = '';
    const title = document.createElement('div');
    title.className = 'board-callout-title';
    title.textContent = info.title;
    const text = document.createElement('div');
    text.className = 'board-callout-text';
    text.textContent = info.text;
    callout.append(title, text);
  }

  const agent = $('#board-drawer-agent');
  if (agent) {
    agent.innerHTML = '';
    const head = document.createElement('div');
    head.className = 'board-agent-head';
    const avatar = document.createElement('span');
    avatar.className = 'board-agent-avatar';
    avatar.textContent = (task.worker || '未').slice(0, 1);
    const name = document.createElement('span');
    name.className = 'board-agent-name';
    name.textContent = task.worker || '未派工';
    head.append(avatar, name);
    if (task.session) head.append(boardCopyButton(task.session, '复制会话'));
    agent.append(head);
    agent.append(boardPaneRow('会话', task.session || '—', task.session));
    agent.append(boardPaneRow('工作目录', task.cwd || '—', task.cwd));
    agent.append(boardPaneRow('更新时间', task.updated_at || '—'));
    agent.append(boardPaneRow('最近事件', task.last_event || '—'));
  }

  const artifacts = $('#board-drawer-artifacts');
  if (artifacts) {
    artifacts.innerHTML = '';
    artifacts.classList.remove('board-artifacts-grouped');
    const list = Array.isArray(task.artifacts) ? task.artifacts : [];
    if (task.artifacts_omitted) {
      artifacts.append(boardMuted('读取产物…'));
    } else if (list.length) {
      artifacts.classList.add('board-artifacts-grouped');
      boardArtifactGroups(list).forEach((group, index) => {
        artifacts.append(boardArtifactRoundCard(group, index === 0));
      });
    } else if (task.report_file) {
      // Older servers only expose report_file; keep the legacy presentation.
      const item = document.createElement('div');
      item.className = 'board-artifact board-artifact-legacy';
      const icon = document.createElement('span');
      icon.className = 'board-artifact-icon';
      icon.textContent = '文';
      const main = document.createElement('div');
      main.className = 'board-artifact-main';
      const title = document.createElement('div');
      title.className = 'board-artifact-title';
      title.textContent = '验证/进展报告';
      const path = document.createElement('div');
      path.className = 'board-artifact-meta';
      path.textContent = task.report_file;
      path.title = task.report_file;
      main.append(title, path);
      item.append(icon, main, boardCopyButton(task.report_file, '复制路径'));
      artifacts.append(item);
    } else {
      artifacts.append(boardMuted('暂无产物'));
    }
  }

  const meta = $('#board-drawer-meta');
  if (meta) {
    meta.innerHTML = '';
    boardDrawerLine(meta, '状态', task.status);
    boardDrawerLine(meta, '项目', task.project);
    boardDrawerLine(meta, '负责人', task.owner || '未指派');
  }

  const stats = $('#board-drawer-stats');
  if (stats) {
    const pendingDetail = !!(task && task.timeline_omitted && !Array.isArray(task.timeline));
    const events = boardTaskEvents(task);
    const replies = events.filter((e) => boardReplyKind(e.kind)).length;
    const users = events.filter((e) => e.kind === '用户消息').length;
    stats.innerHTML = '';
    [['事件', pendingDetail ? '…' : events.length], ['回复', pendingDetail ? '…' : replies],
     ['用户消息', pendingDetail ? '…' : users],
     ['存续', pendingDetail ? '…' : boardTaskAge(events)]].forEach(([label, value]) => {
      const box = document.createElement('div');
      box.className = 'board-stat';
      const num = document.createElement('b');
      num.textContent = String(value);
      const name = document.createElement('span');
      name.textContent = label;
      box.append(num, name);
      stats.append(box);
    });
  }
}

function boardMuted(text) {
  const el = document.createElement('div');
  el.className = 'board-pane-muted';
  el.textContent = text;
  return el;
}

// ---------- 看板产物（多产物 + HTML 预览） ----------

function boardArtifactSize(size) {
  return CardPanel.artifactSize(size);
}

function boardArtifactKindLabel(artifact) {
  return CardPanel.artifactKindLabel(artifact);
}

function boardArtifactPreviewable(artifact) {
  return CardPanel.artifactPreviewable(artifact);
}

// 产物按轮次分组：服务端下发 round（显式轮次）或 round_source=inferred +
// round_batch（旧产物按发布时间聚类）。前端只负责排序/取标题，不猜服务端
// 已经给出的 round；推断出来的旧产物一律不写成「第 N 轮」。
function boardArtifactGroupOf(artifact) {
  return CardPanel.artifactGroupOf(artifact);
}

function boardArtifactGroups(artifacts) {
  return CardPanel.artifactGroups(artifacts);
}

function boardArtifactTimeRange(items) {
  return CardPanel.artifactTimeRange(items);
}

function boardArtifactOpts() {
  return {
    copyButton: typeof boardCopyButton === 'function'
      ? (text, label) => boardCopyButton(text, label) : undefined,
    preview: typeof boardOpenArtifactPreview === 'function' ? boardOpenArtifactPreview : undefined,
    share: typeof boardOpenShareDialog === 'function' ? boardOpenShareDialog : undefined,
  };
}

function boardArtifactRoundCard(group, latest) {
  return CardPanel.artifactRoundCard(group, latest, boardArtifactOpts());
}

// 托管产物由 AgentDeck 进程自己服务，但服务端下发的 artifact.url 是按
// public_base_url / browser.trusted_origins 铸出来的绝对地址，可能是与当前
// 页面不同的 origin。预览 iframe、新窗口打开、下载都依赖浏览器的登录 cookie：
// 跨 origin 时那份 cookie 不在，轻则 401，重则被 CORS 直接拦掉（Markdown
// 预览的 fetch 就是这样）。托管产物在当前 origin 下有一模一样的路由，所以换
// 掉 origin、保留 path+query（反向代理的子路径前缀不能丢）；kind=url 是外部
// 链接、legacy 没有 URL，一律保持原样。
function boardArtifactViewURL(artifact) {
  return CardPanel.artifactViewURL(artifact);
}

// 原始字节旁路：预览 iframe / markdown fetch 必须拿字节，不能拿浏览器文档
// 请求的包装页；服务端对顶层导航才返回 viewer，这里显式加 ?raw=1 兜底。
function boardArtifactRawURL(artifact) {
  return CardPanel.artifactRawURL(artifact);
}

function boardArtifactAction(label, href, download) {
  return CardPanel.artifactAction(label, href, download);
}

function boardArtifactItem(task, artifact) {
  return CardPanel.artifactItem(task, artifact, boardArtifactOpts());
}

let boardPreviewArtifact = null;

// Wide GFM tables need their own horizontal scroller. Putting overflow on the
// table itself (display:block) breaks table layout, so wrap each table in a
// block box instead; CSS gives that box overflow-x:auto.
function boardWrapArtifactTables(root) {
  root.querySelectorAll('table').forEach((table) => {
    if (table.parentElement && table.parentElement.classList.contains('board-artifact-table-wrap')) return;
    const wrap = document.createElement('div');
    wrap.className = 'board-artifact-table-wrap';
    table.parentNode.insertBefore(wrap, table);
    wrap.appendChild(table);
  });
}

function boardOpenArtifactPreview(artifact) {
  const mask = $('#board-artifact-preview');
  const body = $('#board-artifact-preview-body');
  if (!mask || !body || !artifact || !artifact.url) return;
  // 预览 iframe / 新窗口 / fetch 全部走当前 origin，复用本窗口的登录 cookie；
  // artifact.url 指向的 public origin 在别的 cookie jar 里可能根本没登录态。
  const viewURL = boardArtifactViewURL(artifact);
  const rawURL = boardArtifactRawURL(artifact);
  boardPreviewArtifact = artifact;
  const title = $('#board-artifact-preview-title');
  if (title) title.textContent = artifact.title || artifact.filename || '产物预览';
  const open = $('#board-artifact-preview-open');
  if (open) open.href = viewURL;
  body.innerHTML = '';
  if (artifact.kind === 'html') {
    const frame = document.createElement('iframe');
    frame.className = 'board-artifact-frame';
    // allow-scripts 但不给 allow-same-origin：页面处于不透明源，拿不到
    // AgentDeck 的 cookie/localStorage/DOM。服务端另发 CSP sandbox 兜底。
    frame.setAttribute('sandbox', 'allow-scripts allow-forms allow-popups allow-modals');
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.title = artifact.title || 'HTML 产物预览';
    frame.src = rawURL || viewURL;
    body.append(frame);
  } else {
    const loading = boardMuted('加载中…');
    body.append(loading);
    fetch(rawURL || viewURL, { credentials: 'same-origin' })
      .then((resp) => {
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        return resp.text();
      })
      .then((text) => {
        if (boardPreviewArtifact !== artifact) return;
        const doc = document.createElement('div');
        // ws-md 是工作区阅读视图的 Markdown 正文排版（标题/列表/表格/代码块/
        // 引用等），这里直接复用，避免另抄一份会漂移的规则。
        doc.className = 'md board-artifact-markdown ws-md';
        doc.innerHTML = md(text, { artifacts: false });
        boardWrapArtifactTables(doc);
        body.innerHTML = '';
        body.append(doc);
      })
      .catch((err) => {
        if (boardPreviewArtifact !== artifact) return;
        body.innerHTML = '';
        body.append(boardMuted('预览失败：' + (err && err.message ? err.message : err)));
      });
  }
  mask.classList.remove('hidden');
  document.body.classList.add('board-preview-open');
}

function boardCloseArtifactPreview() {
  const mask = $('#board-artifact-preview');
  if (!mask) return;
  boardPreviewArtifact = null;
  mask.classList.add('hidden');
  const body = $('#board-artifact-preview-body');
  if (body) body.innerHTML = ''; // 卸载 iframe / 取消未完成的加载
  document.body.classList.remove('board-preview-open');
}

// ---------- 看板产物公开分享 ----------
// 公开链接不需要登录：服务端签发 /s/{token}，撤销/过期立即生效。这里只负责
// 创建弹窗、复制与管理列表，不缓存 token（管理列表由服务端按 share id 重建 URL）。

let boardShareArtifact = null;

function boardShareStatusLabel(status) {
  return { active: '有效', expired: '已过期', revoked: '已取消' }[status] || status || '未知';
}

function boardShareShowError(target, text) {
  const el = $(target);
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('hidden', !text);
}

function boardShareBusy(busy) {
  const btn = $('#board-share-create');
  if (!btn) return;
  btn.disabled = !!busy;
  btn.textContent = busy ? '创建中…' : '创建公开链接';
}

function boardOpenShareDialog(artifact) {
  const mask = $('#board-share-modal');
  if (!mask || !artifact || !artifact.id) return;
  boardShareArtifact = artifact;
  const label = $('#board-share-artifact');
  if (label) {
    label.textContent = (artifact.title || artifact.filename || '未命名产物')
      + ' · ' + boardArtifactKindLabel(artifact);
  }
  const expiry = $('#board-share-expiry');
  if (expiry) expiry.value = '1';
  const url = $('#board-share-url');
  if (url) url.value = '';
  const result = $('#board-share-result');
  if (result) result.classList.add('hidden');
  const note = $('#board-share-expiry-note');
  if (note) note.textContent = '';
  boardShareShowError('#board-share-error', '');
  boardShareBusy(false);
  mask.classList.remove('hidden');
}

function boardCloseShareDialog() {
  const mask = $('#board-share-modal');
  if (!mask) return;
  mask.classList.add('hidden');
  boardShareArtifact = null;
  const url = $('#board-share-url');
  if (url) url.value = '';
}

async function boardCreateShare() {
  const artifact = boardShareArtifact;
  if (!artifact || !artifact.id) return;
  const select = $('#board-share-expiry');
  const days = select ? Number(select.value) : 0;
  boardShareShowError('#board-share-error', '');
  boardShareBusy(true);
  try {
    const out = await api('/api/agent-board/artifacts/'
      + encodeURIComponent(artifact.id) + '/shares', {
      method: 'POST',
      body: JSON.stringify({ expiry_days: Number.isFinite(days) ? days : 0 }),
    });
    const share = (out && out.share) || {};
    if (!share.url) throw new Error('服务端没有返回公开链接');
    const url = $('#board-share-url');
    if (url) url.value = share.url;
    const note = $('#board-share-expiry-note');
    if (note) {
      note.textContent = (share.expires_at ? '到期时间：' + share.expires_at : '永久有效（不会自动过期）')
        + (share.url_local_only ? ' · ⚠ 仅本机/局域网可达（未配置 public_base_url）' : '');
    }
    const result = $('#board-share-result');
    if (result) result.classList.remove('hidden');
  } catch (err) {
    boardShareShowError('#board-share-error',
      '创建失败：' + (err && err.message ? err.message : err));
  } finally {
    boardShareBusy(false);
  }
}

function boardCopyShareURL(url, button) {
  if (!url) return;
  const done = () => {
    if (!button) return;
    const old = button.textContent;
    button.textContent = '已复制';
    setTimeout(() => { button.textContent = old; }, 1200);
  };
  copyText(String(url)).then(done).catch(() => {
    if (button) button.textContent = '复制失败';
  });
}

// ---------- 分享管理独立页（设置 → 分享管理，或 /#/shares） ----------
// 卡片抽屉只保留「分享」创建动作；所有卡片的分享链接统一在这里管理。

const SHARES_HASH = '#/shares';
let sharesAdminItems = [];
// 服务端下发的跨分享去重合计；缺失时回退为各行相加（旧服务端/接口降级）。
let sharesAdminTotals = null;
let sharesAdminReturn = 'empty';
const sharesAdminFilters = { q: '', status: '', scope: '', kind: '', sort: 'created_desc' };

function sharesAdminVisible() {
  const view = $('#shares-view');
  return !!view && !view.classList.contains('hidden');
}

function clearSharesHash() {
  if (location.hash === SHARES_HASH) {
    history.replaceState(null, '', location.pathname + location.search);
  }
}

function sharesAdminEmpty(text) {
  const el = document.createElement('div');
  el.className = 'shares-empty';
  el.textContent = text;
  return el;
}

function sharesAdminCurrentView() {
  if ($('#group-view') && !$('#group-view').classList.contains('hidden')) return 'group';
  if ($('#new-session-view') && !$('#new-session-view').classList.contains('hidden')) return 'new-session';
  if ($('#chat-view') && !$('#chat-view').classList.contains('hidden')) return 'chat';
  return 'empty';
}

function openSharesAdmin() {
  const view = $('#shares-view');
  if (!view) return;
  if (!sharesAdminVisible()) sharesAdminReturn = sharesAdminCurrentView();
  hideAllViews();
  view.classList.remove('hidden');
  if (location.hash !== SHARES_HASH) {
    history.replaceState(null, '', location.pathname + location.search + SHARES_HASH);
  }
  if (typeof boardDisconnect === 'function') boardDisconnect();
  renderIcons();
  sharesAdminRefresh();
}

function closeSharesAdmin() {
  const view = $('#shares-view');
  if (view) view.classList.add('hidden');
  clearSharesHash();
  if (sharesAdminReturn === 'group' && state.currentGroup) {
    $('#group-view').classList.remove('hidden');
  } else if (sharesAdminReturn === 'new-session') {
    $('#new-session-view').classList.remove('hidden');
  } else if (state.current) {
    $('#chat-view').classList.remove('hidden');
    // 同 switchChatTab：视图从 display:none 恢复时 observer 不会回调。
    syncPinnedVisibility();
  } else {
    $('#empty-state').classList.remove('hidden');
  }
  if (typeof agentRestoreView === 'function') agentRestoreView();
  renderIcons();
}

// 设置弹窗里的「打开分享管理」入口：先关设置，再进独立页。
function sharesAdminOpenFromSettings() {
  const settings = $('#modal-settings');
  if (settings) settings.classList.add('hidden');
  openSharesAdmin();
}

// Filter/refresh/back/settings wiring is factored out so the jsdom tests can
// exercise the exact same handlers the app uses.
function sharesAdminBindControls() {
  const bindFilter = (selector, key, event) => {
    const el = $(selector);
    if (!el) return;
    el.addEventListener(event || 'change', () => {
      sharesAdminFilters[key] = el.value;
      sharesAdminRender();
    });
  };
  bindFilter('#shares-search', 'q', 'input');
  bindFilter('#shares-status-filter', 'status');
  bindFilter('#shares-scope-filter', 'scope');
  bindFilter('#shares-kind-filter', 'kind');
  bindFilter('#shares-sort', 'sort');
  const back = $('#shares-back');
  if (back) back.addEventListener('click', closeSharesAdmin);
  const refresh = $('#shares-refresh');
  if (refresh) refresh.addEventListener('click', sharesAdminRefresh);
  const settingsEntry = $('#btn-settings-shares');
  if (settingsEntry) settingsEntry.addEventListener('click', sharesAdminOpenFromSettings);
}

function sharesAdminStatusCounts(items) {
  const counts = { active: 0, expired: 0, revoked: 0 };
  (items || []).forEach((share) => {
    if (counts[share.status] != null) counts[share.status] += 1;
  });
  return counts;
}

// Scope options are rebuilt from the current data, keeping the previous
// selection when it still exists (revoke/refresh must not silently clear it).
function sharesAdminPopulateScope(items) {
  const select = $('#shares-scope-filter');
  if (!select) return;
  const previous = select.value || sharesAdminFilters.scope;
  select.innerHTML = '';
  const all = document.createElement('option');
  all.value = '';
  all.textContent = '全部任务/项目';
  select.append(all);

  const projects = new Map();
  const tasks = new Map();
  (items || []).forEach((share) => {
    if (share.project) projects.set(share.project, (projects.get(share.project) || 0) + 1);
    if (share.task_id && !tasks.has(share.task_id)) {
      tasks.set(share.task_id, share.task_title || share.task_id);
    }
  });
  if (projects.size) {
    const group = document.createElement('optgroup');
    group.label = '项目';
    [...projects.keys()].sort((a, b) => a.localeCompare(b, 'zh')).forEach((project) => {
      const option = document.createElement('option');
      option.value = 'project:' + project;
      option.textContent = '项目：' + project + '（' + projects.get(project) + '）';
      group.append(option);
    });
    select.append(group);
  }
  if (tasks.size) {
    const group = document.createElement('optgroup');
    group.label = '任务';
    [...tasks.entries()]
      .sort((a, b) => String(a[1]).localeCompare(String(b[1]), 'zh'))
      .forEach(([taskID, title]) => {
        const option = document.createElement('option');
        option.value = 'task:' + taskID;
        option.textContent = '任务：' + title + '（' + taskID + '）';
        group.append(option);
      });
    select.append(group);
  }
  if (previous && [...select.options].some((option) => option.value === previous)) {
    select.value = previous;
  } else if (previous) {
    select.value = '';
    sharesAdminFilters.scope = '';
  }
}

function sharesAdminFiltered() {
  const query = String(sharesAdminFilters.q || '').trim().toLowerCase();
  const scope = sharesAdminFilters.scope || '';
  let items = sharesAdminItems.slice();
  if (sharesAdminFilters.status) {
    items = items.filter((share) => share.status === sharesAdminFilters.status);
  }
  if (sharesAdminFilters.kind) {
    items = items.filter((share) => (share.artifact_kind || '') === sharesAdminFilters.kind);
  }
  if (scope.startsWith('project:')) {
    const project = scope.slice('project:'.length);
    items = items.filter((share) => (share.project || '') === project);
  } else if (scope.startsWith('task:')) {
    const taskID = scope.slice('task:'.length);
    items = items.filter((share) => (share.task_id || '') === taskID);
  }
  if (query) {
    items = items.filter((share) => [
      share.artifact_title, share.artifact_filename, share.task_title,
      share.task_id, share.artifact_id, share.url,
    ].join(' ').toLowerCase().includes(query));
  }
  const text = (value) => String(value || '');
  const tie = (a, b) => text(b.created_at).localeCompare(text(a.created_at))
    || text(b.id).localeCompare(text(a.id));
  const sort = sharesAdminFilters.sort;
  if (sort === 'created_asc') {
    items.sort((a, b) => text(a.created_at).localeCompare(text(b.created_at))
      || text(a.id).localeCompare(text(b.id)));
  } else if (sort === 'expires_asc') {
    items.sort((a, b) => {
      const ea = text(a.expires_at);
      const eb = text(b.expires_at);
      if (!ea && !eb) return tie(a, b);
      if (!ea) return 1; // permanent last
      if (!eb) return -1;
      return ea.localeCompare(eb) || tie(a, b);
    });
  } else if (sort === 'expires_desc') {
    items.sort((a, b) => {
      const ea = text(a.expires_at);
      const eb = text(b.expires_at);
      if (!ea && !eb) return tie(a, b);
      if (!ea) return -1; // permanent first
      if (!eb) return 1;
      return eb.localeCompare(ea) || tie(a, b);
    });
  } else {
    items.sort(tie);
  }
  return items;
}

// 状态统计标签同时是快捷筛选按钮：点击即按该状态过滤列表，并与工具栏里的
// 状态下拉保持同步（两者读写同一个 sharesAdminFilters.status）。
function sharesAdminSetStatus(status) {
  status = status || '';
  sharesAdminFilters.status = status;
  const select = $('#shares-status-filter');
  if (select && select.value !== status) select.value = status;
  sharesAdminRender();
}

function sharesAdminRenderSummary(filtered) {
  const summary = $('#shares-summary');
  const count = sharesAdminStatusCounts(sharesAdminItems);
  if (summary) {
    summary.innerHTML = '';
    [
      ['全部', '', sharesAdminItems.length, ''],
      ['有效', 'active', count.active, 'active'],
      ['已过期', 'expired', count.expired, 'expired'],
      ['已取消', 'revoked', count.revoked, 'revoked'],
    ].forEach(([label, status, value, cls]) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      const selected = (sharesAdminFilters.status || '') === status;
      chip.className = 'shares-count-chip shares-status-chip'
        + (cls ? ' ' + cls : '')
        + (selected ? ' is-selected' : '');
      chip.dataset.status = status;
      chip.setAttribute('aria-pressed', selected ? 'true' : 'false');
      chip.title = status ? '只看「' + label + '」的分享' : '显示全部状态的分享';
      chip.textContent = label + ' ' + value;
      chip.addEventListener('click', () => sharesAdminSetStatus(status));
      summary.append(chip);
    });
    // 访问量合计（所有分享，不受筛选影响，与其它计数的口径一致）。
    // 优先用服务端 totals：UV 已按访客跨分享去重；旧数据没有跨分享标识，
    // 那部分只能按分享分别计入，从部署新版本起的访问才真正跨分享去重。
    const totals = sharesAdminVisitTotals(sharesAdminItems);
    const views = document.createElement('span');
    views.className = 'shares-count-chip shares-views-chip';
    views.textContent = 'PV ' + totals.pv + ' · UV ' + totals.uv;
    views.title = 'PV 打开次数 · UV 跨分享去重后的独立访客数'
      + '（历史数据无跨分享标识，按分享分别计入，无法回溯去重）';
    summary.append(views);
  }
  const visible = $('#shares-count');
  if (visible) {
    visible.textContent = filtered.length === sharesAdminItems.length
      ? '共 ' + sharesAdminItems.length + ' 条'
      : '显示 ' + filtered.length + ' / ' + sharesAdminItems.length + ' 条';
  }
}

// Server totals win: UV there dedupes one visitor across links. The per-row
// sum is only a fallback for older servers / a failed totals query, where the
// same visitor opening several shares would be counted several times.
function sharesAdminVisitTotals(items) {
  if (sharesAdminTotals && typeof sharesAdminTotals === 'object') {
    const pv = Number(sharesAdminTotals.pv);
    const uv = Number(sharesAdminTotals.uv);
    if (Number.isFinite(pv) && Number.isFinite(uv)) return { pv, uv };
  }
  return (items || []).reduce((acc, share) => {
    acc.pv += Number(share.pv) || 0;
    acc.uv += Number(share.uv) || 0;
    return acc;
  }, { pv: 0, uv: 0 });
}

function sharesAdminRow(share) {
  const row = document.createElement('div');
  row.className = 'shares-row';
  row.dataset.shareId = share.id || '';
  row.dataset.status = share.status || '';

  const artifact = document.createElement('div');
  artifact.className = 'shares-cell shares-artifact';
  const artifactTitle = document.createElement('div');
  artifactTitle.className = 'shares-row-title';
  artifactTitle.textContent = share.artifact_title || share.artifact_filename || '未命名产物';
  artifactTitle.title = artifactTitle.textContent;
  const artifactMeta = document.createElement('div');
  artifactMeta.className = 'shares-row-meta';
  artifactMeta.textContent = [
    boardArtifactKindLabel({ kind: share.artifact_kind }),
    share.artifact_filename,
    share.artifact_id,
  ].filter(Boolean).join(' · ');
  artifact.append(artifactTitle, artifactMeta);

  const task = document.createElement('div');
  task.className = 'shares-cell shares-task';
  const taskTitle = document.createElement('div');
  taskTitle.className = 'shares-row-title';
  taskTitle.textContent = share.task_title || share.task_id || '—';
  taskTitle.title = taskTitle.textContent;
  const taskMeta = document.createElement('div');
  taskMeta.className = 'shares-row-meta';
  taskMeta.textContent = [share.task_id, share.project].filter(Boolean).join(' · ') || '—';
  task.append(taskTitle, taskMeta);

  const link = document.createElement('div');
  link.className = 'shares-cell shares-link';
  if (share.status === 'active' && share.url) {
    const anchor = document.createElement('a');
    anchor.className = 'shares-url';
    anchor.href = share.url;
    anchor.target = '_blank';
    anchor.rel = 'noopener';
    anchor.textContent = share.url;
    anchor.title = share.url;
    link.append(anchor);
  } else if (share.status === 'expired' && share.url) {
    // 过期但未取消：URL 仍由 share id 重建，续期后原链接立即恢复（不是新链接）。
    const dead = document.createElement('span');
    dead.className = 'shares-url shares-url-dead';
    dead.textContent = share.url;
    dead.title = '链接已过期，续期后原链接立即恢复';
    link.append(dead);
  } else {
    const dead = document.createElement('span');
    dead.className = 'shares-url shares-url-dead';
    dead.textContent = share.status === 'revoked' ? '链接已取消（不可找回）' : '链接已过期（不可找回）';
    link.append(dead);
  }
  const times = document.createElement('div');
  times.className = 'shares-row-meta';
  times.textContent = [
    share.created_at ? '创建 ' + share.created_at : '',
    share.expires_at ? '到期 ' + share.expires_at : '永久有效',
  ].filter(Boolean).join(' · ');
  link.append(times);
  const views = document.createElement('div');
  views.className = 'shares-row-meta shares-pvuv';
  views.textContent = 'PV ' + (Number(share.pv) || 0) + ' · UV ' + (Number(share.uv) || 0);
  views.title = 'PV 打开次数 · UV 独立访客数';
  link.append(views);

  const status = document.createElement('span');
  status.className = 'board-share-status ' + (share.status || 'unknown');
  status.textContent = boardShareStatusLabel(share.status);

  const actions = document.createElement('div');
  actions.className = 'shares-cell shares-actions';
  if (share.status === 'active' && share.url) {
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'board-artifact-action';
    copy.textContent = '复制链接';
    copy.onclick = () => boardCopyShareURL(share.url, copy);
    actions.append(copy);
  }
  // 续期：过期（或仍有效）但未取消的链接保留原 URL，续期只挪 expires_at。
  // 永久链接没有到期时间可延，不显示续期（把永久改成有限期反而是缩短）。
  if (share.renewable && share.expires_at) {
    const renew = document.createElement('span');
    renew.className = 'shares-renew';
    const days = document.createElement('select');
    days.className = 'shares-renew-days';
    days.title = '续期时长';
    [['1', '1 天'], ['3', '3 天'], ['7', '7 天'], ['0', '永久']].forEach(([value, label]) => {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      days.append(option);
    });
    days.value = '7';
    const renewBtn = document.createElement('button');
    renewBtn.type = 'button';
    renewBtn.className = 'board-artifact-action board-share-renew';
    renewBtn.textContent = '续期';
    renewBtn.onclick = () => boardRenewShare(share, renewBtn);
    renew.append(days, renewBtn);
    actions.append(renew);
  }
  if (share.status !== 'revoked') {
    const revoke = document.createElement('button');
    revoke.type = 'button';
    revoke.className = 'board-artifact-action board-share-revoke';
    revoke.textContent = '取消分享';
    revoke.onclick = () => boardRevokeShare(share, revoke);
    actions.append(revoke);
  }
  if (!actions.children.length) {
    actions.append(document.createTextNode('—'));
  }

  row.append(artifact, task, link, status, actions);
  return row;
}

function sharesAdminRender() {
  const list = $('#shares-list');
  if (!list) return;
  sharesAdminPopulateScope(sharesAdminItems);
  const filtered = sharesAdminFiltered();
  sharesAdminRenderSummary(filtered);
  list.innerHTML = '';
  if (!sharesAdminItems.length) {
    list.append(sharesAdminEmpty('还没有分享链接。在任务卡片的产物行点「分享」创建。'));
    return;
  }
  if (!filtered.length) {
    list.append(sharesAdminEmpty('没有匹配的分享链接。'));
    return;
  }
  const head = document.createElement('div');
  head.className = 'shares-row shares-row-head';
  ['产物', '任务', '分享链接', '状态', '操作'].forEach((label) => {
    const cell = document.createElement('div');
    cell.className = 'shares-cell';
    cell.textContent = label;
    head.append(cell);
  });
  list.append(head);
  filtered.forEach((share) => list.append(sharesAdminRow(share)));
}

async function sharesAdminRefresh() {
  const list = $('#shares-list');
  if (list) {
    list.innerHTML = '';
    list.append(boardMuted('加载中…'));
  }
  boardShareShowError('#shares-error', '');
  try {
    const out = await api('/api/agent-board/shares');
    sharesAdminItems = Array.isArray(out && out.shares) ? out.shares : [];
    sharesAdminTotals = out && out.totals && typeof out.totals === 'object' ? out.totals : null;
    sharesAdminRender();
  } catch (err) {
    sharesAdminItems = [];
    sharesAdminTotals = null;
    if (list) {
      list.innerHTML = '';
      list.append(boardMuted('读取失败'));
    }
    sharesAdminRenderSummary([]);
    boardShareShowError('#shares-error',
      '读取分享列表失败：' + (err && err.message ? err.message : err));
  }
}

async function boardRevokeShare(share, button) {
  if (!share || !share.id) return;
  if (button) {
    button.disabled = true;
    button.textContent = '取消中…';
  }
  try {
    await api('/api/agent-board/shares/' + encodeURIComponent(share.id), { method: 'DELETE' });
    await sharesAdminRefresh();
  } catch (err) {
    if (button) {
      button.disabled = false;
      button.textContent = '取消分享';
    }
    boardShareShowError('#shares-error',
      '取消分享失败：' + (err && err.message ? err.message : err));
  }
}

// 续期：服务端只把 expires_at 往后挪，share id 不变 → 原 URL、PV/UV 全部保留。
// 已取消的链接服务端拒绝续期（409），错误显示在页面顶部。
async function boardRenewShare(share, button) {
  if (!share || !share.id) return;
  const row = button && typeof button.closest === 'function' ? button.closest('.shares-row') : null;
  const select = row ? row.querySelector('.shares-renew-days') : null;
  const days = select ? Number(select.value) : 7;
  boardShareShowError('#shares-error', '');
  if (button) {
    button.disabled = true;
    button.textContent = '续期中…';
  }
  try {
    const out = await api('/api/agent-board/shares/' + encodeURIComponent(share.id) + '/renew', {
      method: 'POST',
      body: JSON.stringify({ expiry_days: Number.isFinite(days) ? days : 7 }),
    });
    const updated = out && out.share;
    const index = sharesAdminItems.findIndex((item) => item.id === share.id);
    if (updated && index >= 0) {
      // 合并响应而不是整行替换：产物/任务标签只来自列表接口。
      sharesAdminItems[index] = Object.assign({}, sharesAdminItems[index], updated);
      sharesAdminRender();
    } else {
      await sharesAdminRefresh();
    }
  } catch (err) {
    if (button) {
      button.disabled = false;
      button.textContent = '续期';
    }
    boardShareShowError('#shares-error',
      '续期失败：' + (err && err.message ? err.message : err));
  }
}

function boardEventAvatar(kind) {
  return CardPanel.eventAvatar(kind);
}

// 时间线的一行：看板抽屉和 Personal Agent 右栏共用同一份渲染，样式 / markdown 行为一致。
// 时间线的一行：看板抽屉、Personal Agent 右栏、worker 卡片详情、产物查看壳
// 共用 CardPanel.timelineRow，样式 / markdown 行为一致。
function boardTimelineRow(event) {
  return CardPanel.timelineRow(event, { md: md });
}

// opts 缺省时画抽屉里的时间线；Personal Agent 右栏传自己的容器和筛选状态，其余完全一样。
// opts 缺省时画抽屉里的时间线；Personal Agent 右栏 / worker 卡片详情传自己的
// 容器和筛选状态，其余完全一样（渲染实现见 CardPanel.renderTimeline）。
function boardRenderTimeline(task, opts) {
  const o = Object.assign({}, opts || {});
  if (!o.timeline) {
    o.timeline = $('#board-drawer-timeline');
    o.filters = $('#board-drawer-filters');
    o.count = $('#board-drawer-timeline-count');
  }
  if (o.filter == null) o.filter = boardTimelineFilter;
  if (!o.onFilter) o.onFilter = (key) => { boardTimelineFilter = key; boardRenderTimeline(task); };
  if (!o.md) o.md = md;
  return CardPanel.renderTimeline(task, o);
}

function boardRenderLinks(task) {
  const links = $('#board-drawer-links');
  if (!links) return;
  links.innerHTML = '';
  let count = 0;
  const addItem = (title, value, kind, href) => {
    if (!value) return;
    count += 1;
    const item = document.createElement('div');
    item.className = 'board-link-item';
    const icon = document.createElement('span');
    icon.className = 'board-link-icon';
    icon.textContent = kind;
    const main = document.createElement('div');
    main.className = 'board-link-main';
    const name = document.createElement('div');
    name.className = 'board-link-title';
    name.textContent = title;
    const sub = document.createElement('div');
    sub.className = 'board-link-sub';
    sub.textContent = value;
    sub.title = value;
    main.append(name, sub);
    item.append(icon, main);
    if (href) {
      const a = document.createElement('a');
      a.className = 'board-link-open';
      a.href = href;
      a.target = '_blank';
      a.rel = 'noopener';
      a.textContent = '打开';
      item.append(a);
    } else {
      item.append(boardCopyButton(value));
    }
    links.append(item);
  };
  addItem('任务 id', task.id, 'ID');
  addItem('验证/进展报告', task.report_file, '文');
  (Array.isArray(task.artifacts) ? task.artifacts : []).forEach((artifact) => {
    if (artifact.legacy) return;
    const viewURL = boardArtifactViewURL(artifact);
    addItem(artifact.title || artifact.filename || '产物',
      viewURL || artifact.filename || '',
      boardArtifactKindLabel(artifact), viewURL || '');
  });
  addItem('会话 id', task.session, '会');
  addItem('工作目录', task.cwd, '目录');
  if (!count) links.append(boardMuted('暂无可关联内容'));
  const countEl = $('#board-drawer-links-count');
  if (countEl) countEl.textContent = String(count);
}

function boardRenderRaw(task) {
  const raw = $('#board-drawer-raw');
  if (raw) raw.textContent = JSON.stringify(task, null, 2);
}

function boardCloseDrawer() {
  boardCloseArtifactPreview();
  state.boardSelectedId = null;
  const drawer = $('#board-drawer');
  const mask = $('#board-drawer-mask');
  if (drawer) drawer.classList.remove('open');
  if (mask) mask.classList.remove('open');
  document.querySelectorAll('.board-card-selected').forEach((el) => {
    el.classList.remove('board-card-selected');
  });
}

// 抽屉头部的卡号 + 复制按钮：展示可以截断，但复制的一直是完整 task.id。
function boardDrawerHeader(task) {
  const fullId = String((task && task.id) || '');
  const idEl = $('#board-drawer-id');
  idEl.textContent = fullId || '本地任务';
  idEl.title = fullId;
  const copyBtn = $('#board-drawer-copy-id');
  if (!copyBtn) return;
  clearTimeout(copyBtn.__copyTimer);
  copyBtn.dataset.taskId = fullId;
  copyBtn.classList.toggle('hidden', !fullId);
  copyBtn.classList.remove('copied', 'copy-failed');
  copyBtn.textContent = '复制';
  copyBtn.title = fullId ? `复制完整卡号：${fullId}` : '复制完整卡号';
  copyBtn.setAttribute('aria-label', fullId ? `复制完整卡号 ${fullId}` : '复制完整卡号');
}

// 复制完整卡号。走 copyText（含 execCommand 兜底），非 HTTPS 的局域网访问也能复制；
// 成功/失败都在按钮上就地反馈，不弹 toast。
function boardCopyTaskId(button) {
  if (!button) return;
  const id = button.dataset.taskId || '';
  if (!id) return;
  const finish = (label, cls) => {
    button.textContent = label;
    button.classList.remove('copied', 'copy-failed');
    if (cls) button.classList.add(cls);
    clearTimeout(button.__copyTimer);
    button.__copyTimer = setTimeout(() => {
      button.textContent = '复制';
      button.classList.remove('copied', 'copy-failed');
    }, 1200);
  };
  copyText(id).then(() => finish('已复制', 'copied')).catch(() => finish('复制失败', 'copy-failed'));
}

function bindBoardDrawerCopy() {
  const btn = $('#board-drawer-copy-id');
  if (!btn) return;
  btn.onclick = (e) => {
    e.stopPropagation();
    boardCopyTaskId(btn);
  };
}

function boardOpenDrawer(task, opts) {
  const keepScroll = !!(opts && opts.keepScroll);
  const timelineEl = $('#board-drawer-timeline');
  const timelineScroll = keepScroll && timelineEl ? timelineEl.scrollTop : 0;
  state.boardSelectedId = task.id || null;
  boardDrawerTask = task;
  document.querySelectorAll('.board-card').forEach((el) => {
    el.classList.toggle('board-card-selected', el.dataset.taskId === task.id);
  });
  boardDrawerHeader(task);
  const projectEl = $('#board-drawer-project');
  projectEl.textContent = task.project || '未分类';
  projectEl.title = task.project || '';
  $('#board-drawer-title').textContent = task.full_title || task.title || '（无标题）';
  boardComposerSync(task);
  const oldTags = $('#board-drawer-tags');
  if (oldTags) oldTags.remove();
  const drawerTags = boardTaskTags(task);
  if (drawerTags) {
    drawerTags.id = 'board-drawer-tags';
    drawerTags.className = 'board-drawer-tags';
    $('#board-drawer-title').after(drawerTags);
  }

  const changed = boardDrawerPaneTaskId !== (task.id || '');
  if (changed) {
    boardDrawerPaneTaskId = task.id || '';
    boardDrawerPane = 'overview';
    boardTimelineFilter = 'all';
  }
  boardRenderOverview(task);
  boardRenderTimeline(task);
  boardRenderLinks(task);
  boardRenderRaw(task);
  boardShowPane(boardDrawerPane);
  const revealed = boardReplySync(task);
  // 增量刷新重绘抽屉时，如果用户正翻着时间线，保持原来的滚动位置（自动高亮
  // 新回复时除外——那种情况应该滚到新回复上）。
  if (keepScroll && !changed && !revealed && timelineEl) timelineEl.scrollTop = timelineScroll;
  $('#board-drawer-mask').classList.add('open');
  $('#board-drawer').classList.add('open');
  // 轻量快照的时间线是按需的：打开抽屉时若还没加载，拉完整任务后重绘一次。
  if (typeof boardTaskNeedsDetail === 'function' && boardTaskNeedsDetail(task)
    && typeof boardFetchTaskDetail === 'function') {
    boardFetchTaskDetail(task.id).then(() => {
      if (state.boardSelectedId !== task.id) return;
      if (typeof agentModeOn === 'function' && agentModeOn()) return;
      if (!$('#board-drawer').classList.contains('open')) return;
      const cur = (((state.agentBoard || {}).tasks) || []).find((t) => t.id === task.id);
      if (cur) boardOpenDrawer(cur, { keepScroll: true });
    });
  }
}

// ---------- 抽屉输入框：复用主对话的消息链路 ----------
// 消息发给当前 mainAgent 会话，不经过任务评论/worker。发送成功走 postMessage
// 的乐观气泡 + SSE；忙碌时用主对话同一套 holdPending，轮次结束后自动提交。
let boardComposerTaskId = null;
let boardDrawerTask = null;
// 「直接问 worker」勾选状态：只在当前这张卡上有效，换卡/worker 不可用自动复位。
let boardDirectOn = false;
// 抽屉提问的回复等待：taskId -> { baseline, sid }。服务端在 board 来源的 turn
// 结束后自动回写最终回复；前端不比对时钟（客户端可能和服务端不同步），而是记
// 下发送前已有回复的 key 集合，看板刷新后出现新 key = 已回复。
let boardReplyWaits = {};

function boardTaskContext(task, label) {
  const lines = [
    `【${label || '来自看板任务抽屉'}】`,
    `task_id: ${task.id || '—'}`,
    `标题: ${task.full_title || task.title || '—'}`,
    `状态: ${task.status || '—'} · 项目: ${task.project || '—'}`,
    `worker: ${task.worker || '未派工'} · 会话: ${task.session || '—'}`,
    `cwd: ${task.cwd || '—'}`,
    `最近事件: ${task.last_event || '—'}`,
    `报告: ${task.report_file || '—'}`,
    '---',
  ];
  if (Array.isArray(task.tags) && task.tags.length) {
    lines.splice(4, 0, `标签: ${task.tags.join(' / ')}`);
  }
  return lines.join('\n');
}

// ---------- 抽屉「直接问 worker」----------
// 卡片绑定的 worker 会话：先按 session id，再按地址名（peer_name / name）匹配，
// 与服务端 boardWorkerTarget 同口径。归档会话不在 state.sessions 里；主 Agent
// 自己不能当直投目标。
function boardTaskWorker(task) {
  if (!task) return null;
  const list = state.sessions || [];
  const sid = String(task.session || '').trim();
  if (sid) {
    const hit = list.find((s) => s.id === sid && !s.main_agent && !s.archived);
    if (hit) return hit;
  }
  const addr = String(task.worker || '').trim().toLowerCase();
  if (!addr) return null;
  return list.find((s) => {
    if (s.main_agent || s.archived) return false;
    return [s.peer_name, s.name].some((n) => n && String(n).trim().toLowerCase() === addr);
  }) || null;
}

function boardWorkerName(worker) {
  if (!worker) return '';
  return worker.name || worker.peer_name || worker.id || '';
}

// 把抽屉消息直投给卡片绑定的 worker。任何失败（409 无可用 worker、网络错误）
// 都返回 {ok:false}，调用方回退到主 Agent 链路并把原因显示在状态行。
// sourceSession 显式给出时优先（Personal Agent 右栏可能没有打开中的会话），
// 否则取当前会话——服务端要求它是主 Agent（抽屉附件也锚在它的上传目录）。
async function boardPostToWorker(task, payload, sourceSession) {
  const sid = sourceSession || (state.current && state.current.id);
  if (!task || !task.id || !sid) return { ok: false, error: '没有可发送的主 Agent 会话' };
  try {
    const res = await api(`/api/agent-board/tasks/${encodeURIComponent(task.id)}/messages`, {
      method: 'POST',
      body: JSON.stringify(Object.assign({ source_session: sid }, payload)),
    });
    return { ok: true, res };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
}

// ---------- 看板来源用户消息的气泡 ----------
// 抽屉 / worker 卡片详情发到主 Agent 的消息，正文头部是 boardTaskContext() 拼
// 的上下文块（【来自…】+ key: value + --- + 正文），新事件还带结构化
// board_task_id（runner.Enqueue 落盘）。这里只在渲染层把它们画成看板卡片气泡：
// 标题/状态在头部、元信息折叠、正文突出。这是**用户自己发的**消息，所以和普通
// 用户消息一样右对齐（A2A / 如流是别人发来的，保持左侧）；只靠橙色来源标签、
// 状态 chip 和右缘细边保留任务卡识别特征。存储格式不变，旧消息没有
// board_task_id 时按头部标签回退识别。实时/回放（renderEvent）与发送时的乐观
// 气泡共用同一套构建函数。
const BOARD_MSG_LABELS = ['来自看板任务抽屉', '来自 worker 卡片详情', '来自产物查看页'];

// 解析一条看板来源的用户事件；不是这类消息返回 null。结构化 board_task_id
// 优先于正文里的 task_id（正文可能被用户编辑/旧版本没带）。
function boardMsgParse(d) {
  if (!d) return null;
  const text = String(d.text || '');
  const structured = String(d.board_task_id || '').trim();
  const head = text.match(/^【([^】\n]+)】[ \t]*\n?/);
  const rawLabel = head ? head[1].trim() : '';
  if (!structured && BOARD_MSG_LABELS.indexOf(rawLabel) < 0) return null;
  const label = BOARD_MSG_LABELS.indexOf(rawLabel) >= 0 ? rawLabel : '';
  const rest = head ? text.slice(head[0].length) : text;
  let headBlock = '';
  let body = rest;
  if (label) {
    // 上下文块到单独一行的 --- 为止（正文里再有 --- 也不能当分隔线）。
    const sep = rest.match(/(^|\n)---[ \t]*(?:\n|$)/);
    if (sep) {
      headBlock = rest.slice(0, sep.index);
      body = rest.slice(sep.index + sep[0].length);
    } else {
      // 没有分隔线的旧格式：只剥开头的 key: value 行。
      const lines = rest.split('\n');
      let n = 0;
      while (n < lines.length && /^(task_id|标题|状态|标签|worker|会话|cwd|最近事件|报告|产物 ID|产物类型|产物链接|产物)[:：]/.test(lines[n])) n++;
      headBlock = lines.slice(0, n).join('\n');
      body = lines.slice(n).join('\n');
    }
  }
  const info = {
    label,
    taskId: structured,
    title: '',
    status: '',
    project: '',
    tags: [],
    worker: '',
    session: '',
    cwd: '',
    lastEvent: '',
    report: '',
    artifact: '',
    artifactId: '',
    artifactKind: '',
    artifactLink: '',
    body: body.replace(/^\n+/, ''),
  };
  for (const line of headBlock.split('\n')) {
    const m = line.match(/^([^:：]+)[:：][ \t]*(.*)$/);
    if (!m) continue;
    const key = m[1].trim();
    const val = m[2].trim();
    if (key === 'task_id' && !info.taskId) info.taskId = val;
    else if (key === '标题') info.title = val;
    else if (key === '状态') {
      const parts = val.split(/[ \t]*·[ \t]*项目[:：][ \t]*/);
      info.status = (parts[0] || '').trim();
      if (parts[1]) info.project = parts[1].trim();
    } else if (key === '标签') {
      info.tags = val.split('/').map((s) => s.trim()).filter(Boolean);
    } else if (key === 'worker') {
      const parts = val.split(/[ \t]*·[ \t]*会话[:：][ \t]*/);
      info.worker = (parts[0] || '').trim();
      if (parts[1]) info.session = parts[1].trim();
    } else if (key === 'cwd') info.cwd = val;
    else if (key === '最近事件') info.lastEvent = val;
    else if (key === '报告') info.report = val;
    else if (key === '产物') info.artifact = val;
    else if (key === '产物 ID') info.artifactId = val;
    else if (key === '产物类型') info.artifactKind = val;
    else if (key === '产物链接') info.artifactLink = val;
  }
  if (structured) info.taskId = structured;
  return info;
}

// 点气泡头部 / 「打开任务卡」：PA 模式落右栏焦点，普通模式切到看板 tab 并打开
// 抽屉。看板快照里没有这张卡（归档/已删除）再单独拉一次，仍找不到就提示。
async function boardOpenTaskFromMsg(taskId, ev) {
  if (ev) { ev.preventDefault(); ev.stopPropagation(); }
  taskId = String(taskId || '');
  if (!taskId) return;
  // 先确认卡片存在：快照里没有就单独拉一次；归档/不存在直接 toast，不切
  // tab、不跳整页（旧回执链接也可能指向已归档的卡）。
  const findTask = () => ((state.agentBoard && state.agentBoard.tasks) || [])
    .find((t) => t && t.id === taskId);
  let task = findTask();
  if (!task) {
    try {
      const res = await api(`/api/agent-board/tasks/${encodeURIComponent(taskId)}`);
      task = res && res.task;
    } catch (_) { task = null; }
  }
  if (!task || task.archived) {
    if (typeof pushToast === 'function') {
      pushToast({ id: 'board-msg-miss', title: '看板里找不到这张卡', body: taskId });
    }
    return;
  }
  if (typeof agentModeOn === 'function' && agentModeOn() && typeof agentOpenCard === 'function') {
    agentOpenCard(taskId);
    return;
  }
  const cur = state.current || null;
  if (!cur || !cur.main_agent) {
    const main = mainAgentSessions()[0];
    if (main && main.id) await openSession(main.id);
  }
  switchChatTab('board');
  await boardShow();
  // 快照可能比单卡拉取旧：优先用刚校验过/拉到的 task 对象。
  boardOpenDrawer(findTask() || task);
}

// 识别「同一应用 + view=board + task=<id>」的深链；外部站点、其他 query、
// 页内锚点都不算。相对根路径（历史回执的 `/?…`）与同 host 绝对 URL 都认。
function boardTaskLinkTarget(href) {
  if (!href) return '';
  let u = null;
  try { u = new URL(href, location.href); } catch (_) { return ''; }
  if (u.origin !== location.origin) return '';
  if (u.pathname !== '/' && u.pathname !== '/index.html') return '';
  if (u.searchParams.get('view') !== 'board') return '';
  return (u.searchParams.get('task') || '').trim();
}

// 消息区 / 任务时间线 / PA 右栏共用：点站内看板深链时阻止默认导航，改为
// 当前页开卡。返回 true 表示这条点击已被处理。
function boardDeepLinkFromEvent(e) {
  const a = e && e.target && e.target.closest ? e.target.closest('a[data-board-task]') : null;
  if (!a) return false;
  e.preventDefault();
  boardOpenTaskFromMsg(a.dataset.boardTask, e);
  return true;
}

// 构建看板来源的用户消息行：可点 role-tag + 标题/状态头部 + task_id/worker/项目
// 一行小字 + 默认折叠的任务元信息 + 突出正文。images 兼容两种形态：历史事件
// 是落盘文件名数组（renderUserImages），乐观气泡是 base64 对象数组
// （{media_type,data}，appendUserImages）。
function boardMsgBubble(box, ts, info, images, opts) {
  const o = opts || {};
  const cls = 'msg-user msg-board' + (o.optimistic ? ' msg-optimistic' : '');
  const bubble = addMsg(cls, '', box, ts);
  const msg = bubble.parentElement;
  if (info.taskId) msg.dataset.boardTaskId = info.taskId;
  const jump = (ev) => { boardOpenTaskFromMsg(info.taskId, ev); };
  const tag = msg.querySelector('.role-tag');
  if (tag) {
    const label = document.createElement('button');
    label.type = 'button';
    label.className = 'bd-tag';
    label.textContent = info.label ? `📋 ${info.label}` : '📋 来自看板任务';
    if (info.taskId) label.title = `打开任务卡 ${info.taskId}`;
    label.onclick = jump;
    tag.insertBefore(label, tag.firstChild);
  }

  const head = document.createElement('div');
  head.className = 'bd-head';
  const main = document.createElement('div');
  main.className = 'bd-head-main';
  const title = document.createElement(info.taskId ? 'button' : 'span');
  title.className = 'bd-title';
  if (info.taskId) {
    title.type = 'button';
    title.onclick = jump;
    title.title = `打开任务卡 ${info.taskId}`;
  }
  title.textContent = info.title || info.taskId || '看板任务';
  main.appendChild(title);
  if (info.status) {
    const chip = document.createElement('span');
    chip.className = 'bd-status';
    chip.textContent = info.status;
    main.appendChild(chip);
  }
  head.appendChild(main);
  if (info.taskId) {
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'bd-open';
    open.textContent = '打开任务卡 →';
    open.onclick = jump;
    head.appendChild(open);
  }
  bubble.appendChild(head);

  const meta = document.createElement('div');
  meta.className = 'bd-meta';
  if (info.taskId) {
    const idCode = document.createElement('code');
    idCode.textContent = info.taskId;
    idCode.title = info.taskId;
    meta.append('任务 ', idCode);
  }
  if (info.worker) {
    if (meta.childNodes.length) meta.append(' · ');
    meta.append('worker ', info.worker);
  }
  if (info.project) {
    if (meta.childNodes.length) meta.append(' · ');
    meta.append(info.project);
  }
  if (meta.childNodes.length) bubble.appendChild(meta);

  const rows = [
    ['状态', info.status],
    ['项目', info.project],
    ['标签', info.tags.join(' / ')],
    ['worker', info.worker],
    ['会话', info.session],
    ['cwd', info.cwd],
    ['最近事件', info.lastEvent],
    ['报告', info.report],
    ['产物', [info.artifact, info.artifactId].filter(Boolean).join(' · ')],
    ['产物类型', info.artifactKind],
    ['产物链接', info.artifactLink],
  ].filter((row) => row[1]);
  if (rows.length) {
    const details = document.createElement('details');
    details.className = 'bd-more';
    const summary = document.createElement('summary');
    summary.textContent = '任务元信息';
    const dl = document.createElement('dl');
    dl.className = 'bd-more-rows';
    for (const [key, value] of rows) {
      const dt = document.createElement('dt');
      dt.textContent = key;
      const dd = document.createElement('dd');
      dd.textContent = value;
      dl.append(dt, dd);
    }
    details.append(summary, dl);
    bubble.appendChild(details);
  }

  const body = document.createElement('div');
  body.className = 'bd-body';
  if (images && images.length) {
    if (typeof images[0] === 'string') renderUserImages(body, images);
    else appendUserImages(body, images.map((img) => `data:${img.media_type};base64,${img.data}`));
  }
  if (Array.isArray(o.files) && o.files.length) {
    for (const f of o.files) {
      const chip = document.createElement('span');
      chip.className = 'file-chip';
      const ic = document.createElement('i');
      ic.dataset.lucide = 'file';
      chip.appendChild(ic);
      chip.appendChild(document.createTextNode(f.name));
      body.appendChild(chip);
    }
  }
  if (info.body) body.appendChild(document.createTextNode(info.body));
  if (body.childNodes.length) {
    bubble.appendChild(body);
    if (body.querySelector('i')) renderIcons(body);
  }
  return bubble;
}

// 看板「回复」类事件：主 Agent 回合的自动回写，以及直投 worker 回合的回写。
// 「已回复 / 回复中」判定、时间线高亮、统计都按同一集合处理。
function boardReplyKind(kind) {
  return CardPanel.isReplyKind(kind);
}

function boardReplyEvents(task) {
  return boardTaskEvents(task).filter((event) => boardReplyKind(event.kind));
}

function boardReplyKey(event) {
  return CardPanel.replyKey(event);
}

function boardReplyKeys(task) {
  return boardReplyEvents(task).map(boardReplyKey);
}

function boardReplyMarkWait(taskId, baselineKeys) {
  if (!taskId) return;
  boardReplyWaits[taskId] = {
    baseline: Array.isArray(baselineKeys) ? baselineKeys.slice() : [],
    sid: (state.current && state.current.id) || '',
  };
}

function boardReplyClearWait(taskId) {
  if (taskId && boardReplyWaits[taskId]) delete boardReplyWaits[taskId];
}

// 抽屉重新渲染时同步「回复中 / 已回复」。检测到新回复时把抽屉切到时间线并
// 高亮最新一条，用户不用切回主对话找答案。
function boardReplySync(task) {
  if (!task || !task.id) return false;
  const wait = boardReplyWaits[task.id];
  if (!wait) return false;
  const keys = boardReplyKeys(task);
  const fresh = keys.find((key) => !wait.baseline.includes(key));
  if (fresh) {
    delete boardReplyWaits[task.id];
    boardComposerStatus('已回复 · 最新回复见「时间线」', 'ok');
    if (state.boardSelectedId === task.id) boardReplyReveal(task, fresh);
    return true;
  }
  // 还有排队消息时保留队列提示（“已排队 · 队列 N 条”），避免把队列信息盖掉。
  if (!pendingItems(wait.sid).length) boardComposerStatus('回复中…', 'queued');
  return false;
}

function boardReplyReveal(task, replyKey) {
  boardTimelineFilter = 'all';
  boardShowPane('timeline');
  boardRenderTimeline(task);
  const timeline = $('#board-drawer-timeline');
  if (!timeline) return;
  const rows = timeline.querySelectorAll('.board-drawer-event');
  let target = null;
  for (const row of rows) {
    if (!boardReplyKind(row.dataset.kind)) continue;
    if (!target) target = row;
    if (replyKey && row.dataset.replyKey === replyKey) {
      target = row;
      break;
    }
  }
  if (!target) return;
  target.classList.add('board-event-fresh');
  if (typeof target.scrollIntoView === 'function') {
    target.scrollIntoView({ block: 'nearest' });
  }
}

function boardComposerStatus(text, kind = '') {
  const el = $('#board-composer-status');
  if (!el) return;
  el.textContent = text || '';
  el.className = 'board-composer-status'
    + (kind ? ' ' + kind : '')
    + (text ? '' : ' hidden');
}

function boardComposerSync(task) {
  const input = $('#board-composer-input');
  const send = $('#board-composer-send');
  const attach = $('#board-composer-attach');
  if (!input || !send) return;
  const allowed = !!(state.current && state.current.main_agent);
  input.disabled = !allowed;
  send.disabled = !allowed;
  if (attach) attach.disabled = !allowed;
  if (boardComposerTaskId !== (task.id || '')) {
    boardComposerTaskId = task.id || '';
    input.value = '';
    input.style.height = 'auto';
    // 切卡清空待发附件：文件已经落在主 Agent 会话的上传目录里，但视觉上
    // 留在抽屉里会让人以为它们跟着新卡走，发出去就挂错任务了。
    boardAttached = [];
    boardRenderAttachedThumbs();
    boardComposerStatus('');
    // 直投目标属于上一张卡，换卡必须复位，不能把消息发错 worker。
    boardDirectOn = false;
  }
  boardComposerApplyDirect(task);
  boardQueueStatus();
}

// ---------- 「发往」收件人切换 ----------
// 抽屉 / Personal Agent 右栏共用：输入框上方常驻一枚两段式切换「发往 [主
// Agent | <worker>]」。卡片只绑定一个 worker（assignee / session_id 是单列，
// BindWorker 覆盖式绑定），所以收件人就是二选一：两个选项都常驻可见、单击直
// 达（比"点开菜单再选"少一步），也避免勾选框只显示开关、不显示收件人的问题。
// worker 不可用时那段置灰并写原因；选择按卡保持、换卡复位。
function boardRecipientRow(task, direct, onChange, opts) {
  const o = Object.assign({}, opts || {});
  o.worker = boardTaskWorker(task);
  return CardPanel.recipientRow(task, direct, onChange, o);
}

// 渲染/更新抽屉输入框上方的收件人切换，并切换输入框占位文案。卡只绑定一个
// worker，所以是两个常驻选项（主 Agent / 该 worker）——单击直达，不需要先
// 点开菜单。worker 不存在/已归档（或卡未派工）时右段置灰并写原因；主 Agent
// 会话之外整条隐藏。用签名避免看板 SSE 的高频重绘反复重建。
function boardComposerApplyDirect(task) {
  const host = $('#board-recipient-row');
  const input = $('#board-composer-input');
  const allowed = !!(state.current && state.current.main_agent);
  const worker = boardTaskWorker(task);
  if (!worker) boardDirectOn = false;
  const mainName = (state.current && (state.current.peer_name || state.current.name)) || '主 Agent';
  if (host) {
    const sig = [allowed ? '1' : '0', boardDirectOn && worker ? '1' : '0', worker ? worker.id : '', mainName].join('|');
    host.classList.toggle('hidden', !allowed);
    if (host.dataset.sig !== sig) {
      host.dataset.sig = sig;
      host.innerHTML = '';
      if (allowed) {
        host.appendChild(boardRecipientRow(task, boardDirectOn, (direct) => {
          // 选择发生在当前抽屉的卡上；期间若换卡，onChange 由新的一行接管。
          boardDirectOn = !!(direct && boardTaskWorker(boardDrawerTask));
          boardComposerApplyDirect(boardDrawerTask);
          const inp = $('#board-composer-input');
          if (inp) inp.focus();
        }, { mainName }));
      }
    }
  }
  if (input) {
    input.placeholder = !allowed
      ? '当前会话不是主 Agent，不能发送'
      : (boardDirectOn && worker
        ? `直接给 ${boardWorkerName(worker)} 留言（不经过主 Agent）…`
        : `发送消息到主 Agent（${mainName}）…`);
  }
}

// 会话列表每 5s 刷新一次；worker 的「可用/归档」状态可能在这之间变化。
// 抽屉/PA 右栏的收件人控件如果只在抽屉重绘时计算，会卡在旧状态（比如打开
// 时 worker 还没进 state.sessions → 右段一直置灰，直到整页刷新）。loadSessions
// 更新 state.sessions 后调这里重新算一次（两边都是签名判重，开销很小）。
function boardRecipientSyncWorkerState() {
  if (typeof boardDrawerTask !== 'undefined' && boardDrawerTask
    && typeof boardComposerApplyDirect === 'function') {
    boardComposerApplyDirect(boardDrawerTask);
  }
  if (typeof agentModeOn === 'function' && agentModeOn()
    && typeof paRenderComposer === 'function') {
    paRenderComposer();
  }
}

// ---------- 抽屉输入框附件 ----------
// 与主 composer 同一套规则（4 图 / 8 文件、10MB / 40MB、按引擎决定图片是否
// 内嵌），但附件状态独立：抽屉的待发附件不能和主输入框互相污染。
let boardAttached = [];

// 任务时间线只记 Markdown 链接，指向主 Agent 会话的上传接口；base64 绝不进
// board DB（否则每条时间线事件都会被图片本体撑爆）。链接由 md() 渲染，可点。
function boardAttachmentLinks(attachments, sid) {
  if (!sid || !attachments || !attachments.length) return [];
  return attachments.map((att) => {
    const name = att.name || '';
    const label = att.kind === 'image' ? '图片' : '文件';
    // 文件名可能含 [ ]，不转义会把 Markdown 链接文本截断。
    const safeName = name.replace(/[[\]\\]/g, '\\$&');
    const url = `/api/sessions/${encodeURIComponent(sid)}/uploads/${encodeURIComponent(name)}`;
    return `[${label} ${safeName}](${url})`;
  });
}

function boardEventText(text, links) {
  return [text || '', ...(links || [])].filter(Boolean).join('\n');
}

function boardCurrentAttachments() {
  return {
    images: boardAttached.filter((a) => a.kind === 'image')
      .map((a) => ({ media_type: a.media_type, data: a.data })),
    files: boardAttached.filter((a) => a.kind === 'file')
      .map((a) => ({ name: a.name, path: a.path })),
    links: boardAttachmentLinks(boardAttached, state.current && state.current.id),
  };
}

function boardClearComposer() {
  const input = $('#board-composer-input');
  if (input) {
    input.value = '';
    input.style.height = 'auto';
  }
  boardAttached = [];
  boardRenderAttachedThumbs();
}

function boardRenderAttachedThumbs() {
  renderAttachmentThumbs($('#board-composer-attached'), boardAttached);
}

async function boardAddFiles(files) {
  if (!files || !files.length) return;
  if (!state.current || !state.current.main_agent) {
    boardComposerStatus('当前不是主 Agent 会话，不能添加附件', 'error');
    return;
  }
  const sid = state.current.id;
  const taskId = boardComposerTaskId;
  // 上传是异步的：切卡/切会话后返回的结果必须丢弃，否则会挂到新卡上。
  const stale = () => boardComposerTaskId !== taskId
    || !state.current || state.current.id !== sid;
  // mcode/codex 没有内嵌图片通道，图片和主 composer 一样降级成文件附件。
  const noInlineImages = !engineTakesImages(state.current.engine || 'claude');
  for (const f of files) {
    if (stale()) return;
    if (ALLOWED_MIME.includes(f.type) && !noInlineImages) {
      const imgs = boardAttached.filter((a) => a.kind === 'image').length;
      if (imgs >= MAX_IMAGES) {
        boardComposerStatus(`最多 ${MAX_IMAGES} 张图片`, 'error');
        continue;
      }
      if (f.size > MAX_IMAGE_BYTES) {
        boardComposerStatus(`图片过大：${f.name}（${fmtMiB(f.size)}MB > ${MAX_IMAGE_BYTES >> 20}MB）`, 'error');
        continue;
      }
      try {
        // 图片本体仍走 base64 内嵌（压缩后）；另存一份原图到主 Agent 会话的
        // 上传目录，任务时间线才有可点的 URL（postMessage 不回传服务端落盘名）。
        const [img, up] = await Promise.all([
          inlineImageData(f),
          uploadAttachment(f, sid),
        ]);
        if (stale()) return;
        boardAttached.push({ kind: 'image', media_type: img.media_type, data: img.data, name: up.name, size: up.size, sid });
      } catch (e) {
        if (stale()) return;
        boardComposerStatus(`添加图片失败：${f.name || '图片'}（${e.message || 'unknown error'}）`, 'error');
      }
      continue;
    }
    const nFiles = boardAttached.filter((a) => a.kind === 'file').length;
    if (nFiles >= MAX_FILES) {
      boardComposerStatus(`最多 ${MAX_FILES} 个文件附件`, 'error');
      continue;
    }
    if (f.size > MAX_FILE_BYTES) {
      boardComposerStatus(`文件过大：${f.name}（${fmtMiB(f.size)}MB > ${MAX_FILE_BYTES >> 20}MB）`, 'error');
      continue;
    }
    try {
      const up = await uploadAttachment(f, sid);
      if (stale()) return;
      boardAttached.push({ kind: 'file', name: up.name, size: up.size, path: up.path, sid });
    } catch (e) {
      if (stale()) return;
      boardComposerStatus(`上传失败：${f.name}（${e.message || 'unknown error'}）`, 'error');
    }
  }
  boardRenderAttachedThumbs();
}

async function boardOnPaste(e) {
  const items = e.clipboardData && e.clipboardData.items;
  if (!items || !items.length) return;
  const files = [];
  for (const item of items) {
    if (item.kind === 'file') {
      const f = item.getAsFile();
      if (f) files.push(f);
    }
  }
  if (files.length) {
    e.preventDefault();
    await boardAddFiles(files);
  }
}

async function boardOnDrop(e) {
  if (!e.dataTransfer || !e.dataTransfer.files || !e.dataTransfer.files.length) return;
  e.preventDefault();
  await boardAddFiles([...e.dataTransfer.files]);
}

async function boardOnFilePicked(e) {
  const files = [...((e.target && e.target.files) || [])];
  if (e.target) e.target.value = '';
  await boardAddFiles(files);
}

async function boardAppendUserEvent(taskId, text) {
  if (!taskId || !text) return;
  try {
    await api(`/api/agent-board/tasks/${encodeURIComponent(taskId)}/events`, {
      method: 'POST',
      body: JSON.stringify({ kind: '用户消息', text, source: 'drawer' }),
    });
  } catch (e) {
    // 主对话已发出，任务流记录失败不阻塞发送；下一次看板刷新仍可看到主对话。
    console.warn('看板任务流记录失败', e);
  }
}

async function boardSendToMain() {
  const input = $('#board-composer-input');
  const send = $('#board-composer-send');
  const text = input ? input.value.trim() : '';
  if (!text && !boardAttached.length) return;
  if (!state.current || !state.current.main_agent) {
    boardComposerStatus('当前不是主 Agent 会话，消息未发送', 'error');
    return;
  }
  const sid = state.current.id;
  // 附件是在加入时上传到「当时的主 Agent 会话」的；跨会话后文件路径会指到
  // 别的会话上传目录（服务端会 400），直接清掉让用户重新添加。
  if (boardAttached.some((a) => a.sid && a.sid !== sid)) {
    boardAttached = [];
    boardRenderAttachedThumbs();
    boardComposerStatus('会话已切换，附件已清空，请重新添加', 'error');
    return;
  }
  const att = boardCurrentAttachments();
  if (send) send.disabled = true;
  const boardTaskId = (boardDrawerTask && boardDrawerTask.id) || '';
  // 记住发送前已有回复的 key 集合，供自动回写后判定是否出现新回复。
  const replyBaseline = boardReplyKeys(boardDrawerTask);
  const message = boardDrawerTask
    ? `${boardTaskContext(boardDrawerTask)}\n${text}`
    : text;
  const eventText = boardEventText(text, att.links);
  // 「直接问 worker」：显式勾选且有可用 worker 时跳过主 Agent，直投 worker 会话。
  // 任何失败（worker 被删/归档、投递错误）立即回退到下面的主 Agent 链路，
  // 状态行写明原因，绝不吞消息。
  const directWorker = boardDirectOn && boardDrawerTask ? boardTaskWorker(boardDrawerTask) : null;
  let directFail = '';
  try {
    if (directWorker) {
      boardComposerStatus('发送给 worker…');
      const sent = await boardPostToWorker(boardDrawerTask, {
        text: message,
        body: text,
        images: att.images,
        files: att.files,
      });
      if (sent.ok) {
        boardClearComposer();
        boardReplyMarkWait(boardTaskId, replyBaseline);
        boardComposerStatus(`已发送给 ${boardWorkerName(directWorker)} · 回复中…`, 'queued');
        return;
      }
      directFail = sent.error;
      // 回退状态要能被用户看见：取消勾选，避免下一条继续撞同一个坏 worker。
      boardDirectOn = false;
      boardComposerApplyDirect(boardDrawerTask);
    }
    if (isRunning() || state.boardMockBusy || pendingItems(sid).length) {
      holdPending(message, att.images, att.files, {
        taskId: boardTaskId,
        boardTaskId,
        replyBaseline,
        bodyText: text,
        attachmentLinks: att.links,
      });
      boardReplyMarkWait(boardTaskId, replyBaseline);
      boardClearComposer();
      boardComposerStatus(`已排队 · 队列 ${pendingItems(sid).length} 条`
        + (directFail ? '（worker 直投失败，已转交主 Agent）' : ''), 'queued');
      return;
    }
    boardComposerStatus('发送中…');
    // 结构化绑定：服务端据此把本轮最终回复自动写回卡片时间线。正文里的
    // task_id 仍保留，方便模型理解上下文，但不再作为唯一信号。
    await postMessage({
      text: message,
      images: att.images,
      files: att.files,
      board_task_id: boardTaskId || undefined,
    });
    await boardAppendUserEvent(boardTaskId, eventText);
    boardClearComposer();
    boardReplyMarkWait(boardTaskId, replyBaseline);
    boardComposerStatus(directFail
      ? `worker 直投失败，已转交主 Agent（${directFail}）`
      : '已发送 · 回复中…', 'queued');
  } catch (e) {
    boardReplyClearWait(boardTaskId);
    boardComposerStatus('发送失败：' + (e && e.message ? e.message : e), 'error');
  } finally {
    if (send) send.disabled = !(state.current && state.current.main_agent);
  }
}

(() => {
  const input = $('#board-composer-input');
  const send = $('#board-composer-send');
  document.querySelectorAll('.board-drawer-tab').forEach((btn) => {
    btn.addEventListener('click', () => boardShowPane(btn.dataset.boardPane));
  });
  if (!input || !send) return;
  const attach = $('#board-composer-attach');
  const fileInput = $('#board-file-input');
  const composer = $('#board-drawer-composer');
  if (attach && fileInput) {
    attach.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', boardOnFilePicked);
  }
  if (composer) {
    composer.addEventListener('dragover', (e) => {
      if (!e.dataTransfer || !e.dataTransfer.types.includes('Files')) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    });
    composer.addEventListener('drop', boardOnDrop);
  }
  input.addEventListener('paste', boardOnPaste);
  send.addEventListener('click', boardSendToMain);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      boardSendToMain();
    }
  });
  input.addEventListener('input', () => {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 120) + 'px';
  });
  const gotoChat = $('#board-composer-goto-chat');
  if (gotoChat) gotoChat.addEventListener('click', () => switchChatTab('chat'));
  const mockBusy = $('#board-mock-busy');
  if (mockBusy) {
    mockBusy.addEventListener('change', () => {
      state.boardMockBusy = mockBusy.checked;
      if (!state.boardMockBusy && !isRunning()) flushPending();
    });
  }
})();

// 产物预览：全屏遮罩 + sandboxed iframe / Markdown 渲染。
(() => {
  const mask = $('#board-artifact-preview');
  if (!mask) return;
  const close = $('#board-artifact-preview-close');
  if (close) close.addEventListener('click', boardCloseArtifactPreview);
  mask.addEventListener('click', (e) => {
    if (e.target === mask) boardCloseArtifactPreview();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !mask.classList.contains('hidden')) {
      e.preventDefault();
      boardCloseArtifactPreview();
    }
  });
})();

// 产物公开分享：创建弹窗 + 设置页里的分享管理独立页。
(() => {
  const modal = $('#board-share-modal');
  if (modal) {
    const close = $('#board-share-close');
    if (close) close.addEventListener('click', boardCloseShareDialog);
    const create = $('#board-share-create');
    if (create) create.addEventListener('click', boardCreateShare);
    const copy = $('#board-share-copy');
    if (copy) copy.addEventListener('click', () => {
      const url = $('#board-share-url');
      boardCopyShareURL(url ? url.value : '', copy);
    });
    modal.addEventListener('click', (e) => {
      if (e.target === modal) boardCloseShareDialog();
    });
  }
  sharesAdminBindControls();
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (modal && !modal.classList.contains('hidden')) {
      e.preventDefault();
      boardCloseShareDialog();
    } else if (sharesAdminVisible()) {
      e.preventDefault();
      closeSharesAdmin();
    }
  });
  window.addEventListener('hashchange', () => {
    if (location.hash === SHARES_HASH) openSharesAdmin();
    else if (sharesAdminVisible()) closeSharesAdmin();
  });
  // Defer the initial hash route until the rest of app.js has finished its
  // top-level let/const initialisation (hideAllViews touches those bindings).
  if (location.hash === SHARES_HASH) {
    setTimeout(() => {
      if (location.hash === SHARES_HASH) openSharesAdmin();
    }, 0);
  }
})();

// 任务抽屉宽度：拖拽/键盘调整，localStorage 持久化。默认 620px，
// 桌面 360–900px；窄屏 CSS 强制 100vw，resizer 隐藏。
(() => {
  const KEY = 'cc-webui:board-drawer-width';
  const MIN = 360;
  const MAX = 900;
  const drawer = $('#board-drawer');
  const resizer = $('#board-drawer-resizer');
  if (!drawer || !resizer) return;
  let width = 620;
  try {
    const stored = parseInt(localStorage.getItem(KEY) || '', 10);
    if (Number.isFinite(stored)) width = stored;
  } catch (_) {}
  const clamp = (value) => {
    const max = Math.max(MIN, Math.min(MAX, window.innerWidth));
    return Math.max(MIN, Math.min(max, Math.round(value)));
  };
  const apply = (value, save = false) => {
    width = clamp(value);
    drawer.style.width = width + 'px';
    resizer.setAttribute('aria-valuenow', String(width));
    resizer.setAttribute('aria-valuemax', String(Math.min(MAX, window.innerWidth)));
    if (save) {
      try { localStorage.setItem(KEY, String(width)); } catch (_) {}
    }
    return width;
  };
  apply(width);
  let dragging = false;
  const onMove = (ev) => {
    if (!dragging) return;
    apply(window.innerWidth - ev.clientX);
  };
  const onUp = () => {
    if (!dragging) return;
    dragging = false;
    document.body.classList.remove('board-drawer-resizing');
    document.removeEventListener('pointermove', onMove);
    document.removeEventListener('pointerup', onUp);
    document.removeEventListener('pointercancel', onUp);
    apply(width, true);
  };
  resizer.addEventListener('pointerdown', (ev) => {
    if (window.matchMedia('(max-width: 700px)').matches) return;
    ev.preventDefault();
    dragging = true;
    document.body.classList.add('board-drawer-resizing');
    try { resizer.setPointerCapture(ev.pointerId); } catch (_) {}
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
    document.addEventListener('pointercancel', onUp);
  });
  resizer.addEventListener('keydown', (ev) => {
    const current = parseInt(resizer.getAttribute('aria-valuenow') || String(width), 10);
    const step = ev.shiftKey ? 60 : 20;
    let next = null;
    if (ev.key === 'ArrowLeft') next = current + step;       // 拉左边缘向左 = 变宽
    else if (ev.key === 'ArrowRight') next = current - step; // 向右 = 变窄
    else if (ev.key === 'Home') next = MIN;
    else if (ev.key === 'End') next = MAX;
    if (next == null) return;
    ev.preventDefault();
    apply(next, true);
  });
  window.addEventListener('resize', () => {
    if (!window.matchMedia('(max-width: 700px)').matches) {
      apply(parseInt(drawer.style.width, 10) || width);
    }
  });
})();

function boardStale(data) {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(data.generated_at || '');
  if (!m) return false;
  const ts = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
  const minutes = Number(data.stale_after_minutes || 30);
  return Date.now() - ts > minutes * 60000;
}

function boardStatusOrder(data) {
  return (data && data.status_order) || ['新建', '进行中', '待人工', '待验收', '已完成', '已取消'];
}

function boardTaskVisible(task) {
  const filter = $('#board-project-filter');
  const selected = filter ? filter.value : '';
  return !selected || task.project === selected;
}

// 项目下拉保持当前选中项；选中项目消失时退回「全部项目」（与旧 renderBoard 一致）。
function boardSyncProjects(data) {
  const filter = $('#board-project-filter');
  if (!filter) return '';
  const projects = data.projects || [];
  const current = filter.value;
  filter.replaceChildren(new Option('全部项目', ''));
  projects.forEach((p) => filter.append(new Option(p, p)));
  filter.value = projects.includes(current) ? current : '';
  return filter.value;
}

function boardColumnNode(status, list) {
  const collapsed = state.boardCollapsed.has(status);
  const column = document.createElement('section');
  column.className = 'board-column' + (collapsed ? ' collapsed' : '');
  const head = document.createElement('div');
  head.className = 'board-column-head';
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'board-column-toggle';
  toggle.title = collapsed ? '展开列' : '折叠列';
  toggle.setAttribute('aria-expanded', String(!collapsed));
  toggle.textContent = collapsed ? '›' : '‹';
  toggle.onclick = (e) => {
    e.stopPropagation();
    if (collapsed) state.boardCollapsed.delete(status);
    else state.boardCollapsed.add(status);
    saveBoardCollapsed();
    renderBoard();
  };
  const name = document.createElement('span');
  name.className = 'board-column-title';
  name.textContent = status;
  const count = document.createElement('span');
  count.className = 'board-column-count';
  count.textContent = String(list.length);
  head.append(toggle, name, count);
  const body = document.createElement('div');
  body.className = 'board-column-body';
  body.dataset.status = status;
  if (!list.length) {
    const none = document.createElement('div');
    none.className = 'board-card-meta';
    none.textContent = '暂无';
    body.append(none);
  } else {
    list.forEach((task) => body.append(boardTaskCard(task)));
  }
  column.append(head, body);
  return column;
}

function boardCounts(data) {
  const counts = {};
  boardStatusOrder(data).forEach((status) => { counts[status] = 0; });
  (data.tasks || []).forEach((task) => {
    const key = task.status || '其他';
    counts[key] = (counts[key] || 0) + 1;
  });
  return counts;
}

function boardSortTasks(tasks) {
  tasks.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
  return tasks;
}

function boardUpdateEmptyState() {
  const data = state.agentBoard;
  const empty = $('#board-empty');
  if (!data || !empty) return;
  const selected = $('#board-project-filter') ? $('#board-project-filter').value : '';
  const tasks = (data.tasks || []).filter((t) => !selected || t.project === selected);
  if (!tasks.length) {
    empty.textContent = selected ? `项目「${selected}」下没有任务。` : '暂无任务。';
    empty.classList.remove('hidden');
  } else {
    empty.classList.add('hidden');
  }
}

// 只重建一列（卡和计数）。返回 false 表示这个状态还没有对应的列（自定义
// 状态），调用方需要退回一次整板重排。
function boardRebuildStatusColumn(status) {
  const data = state.agentBoard;
  const columns = $('#board-columns');
  if (!data || !columns) return false;
  let column = null;
  columns.querySelectorAll('.board-column').forEach((node) => {
    if (column) return;
    const title = node.querySelector('.board-column-title');
    if (title && title.textContent === status) column = node;
  });
  if (!column) return false;
  const collapsed = state.boardCollapsed.has(status);
  const toggle = column.querySelector('.board-column-toggle');
  if (toggle) {
    toggle.title = collapsed ? '展开列' : '折叠列';
    toggle.setAttribute('aria-expanded', String(!collapsed));
    toggle.textContent = collapsed ? '›' : '‹';
  }
  const list = (data.tasks || []).filter((task) => (task.status || '其他') === status && boardTaskVisible(task));
  const count = column.querySelector('.board-column-count');
  if (count) count.textContent = String(list.length);
  const body = column.querySelector('.board-column-body');
  if (!body) return false;
  body.innerHTML = '';
  if (!list.length) {
    const none = document.createElement('div');
    none.className = 'board-card-meta';
    none.textContent = '暂无';
    body.append(none);
  } else {
    list.forEach((task) => body.append(boardTaskCard(task)));
  }
  return true;
}

// 把增量取回的任务原地合并进 state + DOM。只重建受影响的状态列，其他列（含
// 滚动位置、卡片节点）保持不动；看板不在前台时只更新 state，回前台再渲染。
function boardApplyTaskUpdates(results) {
  const data = state.agentBoard;
  if (!data) return false;
  const tasks = data.tasks || (data.tasks = []);
  const affected = new Set();
  let selected = null;
  let selectedGone = false;
  for (const result of results || []) {
    if (!result || !result.id) continue;
    const index = tasks.findIndex((task) => task.id === result.id);
    const prev = index >= 0 ? tasks[index] : null;
    if (result.remove || !result.task) {
      if (prev) {
        affected.add(prev.status || '其他');
        tasks.splice(index, 1);
      }
      if (state.boardSelectedId === result.id) selectedGone = true;
      continue;
    }
    const task = Object.assign({}, prev || {}, result.task);
    if (Array.isArray(task.timeline)) delete task.timeline_omitted;
    if (Array.isArray(task.artifacts)) delete task.artifacts_omitted;
    if (prev) tasks[index] = task;
    else tasks.push(task);
    if (prev) affected.add(prev.status || '其他');
    affected.add(task.status || '其他');
    if (state.boardSelectedId === task.id) selected = task;
  }
  boardSortTasks(tasks);
  data.projects = [...new Set(tasks.map((task) => task.project).filter(Boolean))].sort();
  data.counts = boardCounts(data);
  const before = $('#board-project-filter') ? $('#board-project-filter').value : '';
  const after = boardSyncProjects(data);
  const view = $('#board-view');
  const visible = view && !view.classList.contains('hidden');
  if (before && after !== before) {
    // 当前筛选的项目整个消失了：整板静默重排一次。
    if (visible) renderBoard({ preserveScroll: true });
  } else if (visible) {
    for (const status of affected) {
      if (!boardRebuildStatusColumn(status)) {
        renderBoard({ preserveScroll: true });
        break;
      }
    }
  }
  if (visible) boardUpdateEmptyState();
  if (selectedGone) {
    boardCloseDrawer();
  } else if (selected && visible && !(typeof agentModeOn === 'function' && agentModeOn())) {
    boardOpenDrawer(selected, { keepScroll: true });
  }
  return true;
}

function renderBoard(opts) {
  const o = opts || {};
  const data = state.agentBoard;
  const columns = $('#board-columns');
  const empty = $('#board-empty');
  const updated = $('#board-updated');
  if (!data) return;
  const scroller = $('#board-view');
  const scroll = (o.preserveScroll && scroller) ? scroller.scrollTop : 0;

  if (data.source === 'missing') {
    updated.textContent = data.error || '';
    columns.innerHTML = '';
    empty.textContent = '本地看板 store 还没有生成；请先运行 work/tools/agent_board_local_store.py。';
    empty.classList.remove('hidden');
    return;
  }

  updated.textContent = data.generated_at ? `最后更新 ${data.generated_at}` : '';
  updated.title = '';

  const selected = boardSyncProjects(data);
  const tasks = (data.tasks || []).filter((t) => !selected || t.project === selected);

  const order = boardStatusOrder(data);
  const groups = new Map(order.map((s) => [s, []]));
  tasks.forEach((t) => {
    const key = t.status || '其他';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  });

  columns.innerHTML = '';
  if (state.boardSelectedId && !tasks.some((t) => t.id === state.boardSelectedId)) {
    boardCloseDrawer();
  }
  if (!tasks.length) {
    empty.textContent = selected ? `项目「${selected}」下没有任务。` : '暂无任务。';
    empty.classList.remove('hidden');
  } else {
    empty.classList.add('hidden');
    for (const [status, list] of groups) {
      if (!order.includes(status) && !list.length) continue;
      columns.append(boardColumnNode(status, list));
    }
  }
  // SSE 刷新后如果抽屉还开着，用新任务数据重绘抽屉，保持实时（不跳滚动位置）。
  if (state.boardSelectedId && !(typeof agentModeOn === 'function' && agentModeOn())) {
    const selectedTask = tasks.find((t) => t.id === state.boardSelectedId);
    if (selectedTask) boardOpenDrawer(selectedTask, { keepScroll: true });
  }
  if (o.preserveScroll && scroller) scroller.scrollTop = scroll;
}

async function boardLoadSnapshot(opts) {
  const o = opts || {};
  if (state.agentBoardLoading) {
    state.boardDirty = true;
    return false;
  }
  const initial = !state.agentBoard;
  state.agentBoardLoading = true;
  const empty = $('#board-empty');
  const updated = $('#board-updated');
  const prevUpdated = updated ? updated.textContent : '';
  if (initial) {
    // 只有第一次进入看板才显示 loading 并清空；后台刷新绝不动已有 DOM。
    if (empty) {
      empty.textContent = '正在读取看板快照…';
      empty.classList.remove('hidden');
    }
    const cols = $('#board-columns');
    if (cols) cols.innerHTML = '';
  } else if (o.manual && updated) {
    updated.textContent = '刷新中…';
  }
  try {
    // lite=1：不随快照传所有卡的时间线；卡片元数据 + 选中卡按需详情足够。
    const data = await api('/api/agent-board?lite=1');
    if (typeof boardApplySnapshotData === 'function') boardApplySnapshotData(data);
    else {
      state.agentBoard = data;
      state.mainAgentBoardAt = Date.now();
      state.boardLastFullAt = Date.now();
    }
    state.boardLastError = '';
    const view = $('#board-view');
    const visible = view && !view.classList.contains('hidden');
    // 看板不在前台（例如 PA 模式停在队列）时只更新 state，省掉整板 DOM 重排。
    if (visible) renderBoard({ preserveScroll: !initial });
    renderMainAgents();
    if (typeof paAfterBoard === 'function') paAfterBoard();
    if (typeof wcOnBoardChange === 'function') wcOnBoardChange();
    // 手动刷新时把当前抽屉选中的卡也重取一次完整详情（轻量快照本身不带时间线）。
    if (o.manual && state.boardSelectedId) {
      boardFetchTaskDetail(state.boardSelectedId, true).then((task) => {
        if (!task || state.boardSelectedId !== task.id) return;
        if (typeof agentModeOn === 'function' && agentModeOn()) return;
        if (!$('#board-drawer').classList.contains('open')) return;
        const cur = ((state.agentBoard && state.agentBoard.tasks) || []).find((t) => t.id === task.id);
        if (cur) boardOpenDrawer(cur, { keepScroll: true });
      });
    }
    return true;
  } catch (err) {
    state.boardLastError = (err && err.message) || String(err);
    if (initial) {
      empty.textContent = '读取看板失败：' + state.boardLastError;
      empty.classList.remove('hidden');
    } else {
      // 后台刷新失败时保留当前看板，只在「最后更新」处提示，不闪空态。
      if (updated) {
        updated.textContent = '刷新失败：' + state.boardLastError;
        updated.title = prevUpdated || '';
      }
      console.warn('看板刷新失败', err);
    }
    return false;
  } finally {
    state.agentBoardLoading = false;
    if (state.boardDirty || state.boardPending.size || state.boardNeedFull) {
      state.boardDirty = false;
      boardSchedule(0);
    }
  }
}

async function boardShow(force = false, opts = {}) {
  if (!force && state.agentBoard) {
    renderBoard();
    return true;
  }
  if (!state.agentBoard) return boardLoadSnapshot({ manual: !!force });
  // 已有数据时一律后台刷新：不清空列、不显示 loading，滚动/抽屉/筛选保持。
  if (state.agentBoardLoading || state.boardSyncing) {
    state.boardNeedFull = true;
    state.boardDirty = true;
    return false;
  }
  return boardLoadSnapshot({ manual: !!(opts && opts.manual) });
}

$('#board-refresh').onclick = () => { boardShow(true, { manual: true }); };
$('#board-project-filter').onchange = () => renderBoard();
$('#board-drawer-close').onclick = () => boardCloseDrawer();
$('#board-drawer-mask').onclick = () => boardCloseDrawer();
bindBoardDrawerCopy();
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && $('#board-drawer').classList.contains('open')) {
    boardCloseDrawer();
  }
});
document.querySelectorAll('.chat-tab').forEach((b) => {
  b.onclick = () => switchChatTab(b.dataset.tab);
});

// 在没有 cwd 时禁用 composer
function applyWorkspaceGate(cwd) {
  const gate = $('#workspace-gate');
  const disabled = !cwd;
  gate.classList.toggle('hidden', !disabled);
  $('#input').disabled = disabled;
  $('#btn-attach').disabled = disabled;
  if (disabled) {
    $('#input').placeholder = '请先在新建会话时填写工作目录';
  } else {
    updateMobileInputHint();
  }
  syncComposerPrimaryButton();
}

// 地址名 / 主 Agent 对所有引擎开放（A2A 总线是引擎中立的）；面板里的「常驻进程」
// 开关才按引擎显隐（claude 独占，见 updateResidentUI）。所以按钮本身一直显示。
// 推理等级不随引擎一刀切隐藏：opencode 走 --variant、mcode/qoder 走各自的 effort
// 集合，都由 refreshSessionEffort 按模型元数据填充/隐藏（openSession 尾部触发）。
function setEngineUI(engine) {
  const btn = $('#btn-resident');
  if (btn) btn.classList.remove('hidden');
}

// 会话菜单随目标会话（而非当前打开的会话）引擎过滤；菜单每次打开前重设。
// fork 需要引擎提供的官方分叉能力：claude / qoder 复制 transcript 文件，
// codex 走 CLI 自己的 `codex exec fork`，pi 用 Pi 的 session-format fork
//（新 JSONL + parentSession）；opencode / mcode / dsh 没有分叉面。
function syncMenuForEngine(s) {
  const forkItem = document.querySelector('#session-menu [data-action="fork"]');
  if (forkItem) {
    const kind = s.engine || 'claude';
    forkItem.classList.toggle('hidden', kind !== 'claude' && kind !== 'qoder' && kind !== 'codex' && kind !== 'pi');
  }
  const branchesItem = document.querySelector('#session-menu [data-action="branches"]');
  if (branchesItem) {
    branchesItem.classList.toggle('hidden', (s.engine || 'claude') !== 'pi');
  }
}

// 附件按钮：任意模型都能拿文件让 agent 用工具处理（图片仍要求 input 含 image），
// 只在无 cwd 时禁用。
function applyAttachGate() {
  if (!state.current) return;
  const prov = state.providers.find((p) => p.name === state.current.provider);
  // opencode 的模型列表在 CLI 目录里，config 是空的，所以判定也得走目录。
  // 先用已缓存的（模型下拉刚拉过，命中率高）同步判一次；没命中再异步拉，拉到
  // 后回调里重判——否则首屏在目录回来之前按钮一直是禁用的。
  const cached = ocModelsCached(state.current.cli, state.current.provider);
  const gate = (models) => {
    const m = models.find((x) => x.name === state.current.model_override);
    const allow = !!(prov && m);
    const btn = $('#btn-attach');
    btn.disabled = !allow || $('#input').disabled;
    btn.title = allow
      ? '添加图片或文件（可粘贴/拖拽）'
      : '当前模型未声明能力；如需附件请检查模型配置';
  };
  gate(cached.length ? cached : providerModels(state.current.provider));
  if (!cached.length && state.current.cli) {
    const cli = state.current.cli;
    const provider = state.current.provider;
    const kind = provKind(provider);
    // opencode / mcode / qoder / codex 的模型清单是 CLI 侧的，config 里通常
    // 为空；这里异步拉一次再判，避免首屏附件按钮一直是禁用的。
    if (kind === 'opencode' || kind === 'mcode' || kind === 'qoder' || kind === 'codex' || kind === 'pi'
      || (kind === 'claude' && cliHasModelsCommand(cli))) {
      modelsForProvider(provider, cli).then((models) => {
        // 期间可能已经切了会话/provider，判定必须落在当前这一组上。
        if (!state.current || state.current.cli !== cli || state.current.provider !== provider) return;
        gate(models.length ? models : providerModels(provider));
      });
    }
  }
}

function fillSelect(sel, items, value, formatter) {
  sel.innerHTML = '';
  for (const item of items) {
    const opt = document.createElement('option');
    opt.value = item.name;
    opt.textContent = formatter ? formatter(item) : item.name;
    sel.appendChild(opt);
  }
  if (value) sel.value = value;
}

// clis/providers 各带 kind（"claude"|"opencode"|"mcode"|"qoder"，config 归一化后必有值）。
// 会话绑定单一 engine（不做跨引擎切换），所以按 kind 过滤下拉选项。
const kindOf = (item) => (item && item.kind) || 'claude';
const cliKind = (name) => kindOf(state.clis.find((c) => c.name === name));
const provKind = (name) => kindOf(state.providers.find((p) => p.name === name));

// 引擎是否接受内嵌 base64 图片。
// claude 与 qoder 都吃：qoderclicn 1.1.65 实测能正确读出 base64 PNG 的内容，
// 都走 --input-format stream-json 的多模态载荷。
// opencode 走 `opencode serve` 的 prompt file part，同样原样内嵌。
// Pi 走 `@<file>` 参数把图片作为原生 image 块送进首条 prompt（模型目录标了
// images 的模型可用）；mcode / codex / dsh 没有内嵌通道，图片降级成文件附件
// （见 attachFiles / nsAttachFiles）；codex 另外会把图片文件的路径以 -i 传给 CLI。
const engineTakesImages = (kind) => kind === 'claude' || kind === 'qoder' || kind === 'opencode' || kind === 'pi';

function fillCLISelect(sel, value, kind) {
  fillSelect(sel, kind ? state.clis.filter((c) => kindOf(c) === kind) : state.clis, value,
    (c) => (kindOf(c) === 'claude' ? c.name : `${c.name} · ${c.kind}`));
}

// provider 的 models 一律经此取，永远返回数组。服务端已保证空列表序列化成
// [] 而非 null，但前端不能依赖这一点：opencode / mcode / qoder 的 provider
// 正常就是 models 为空（模型由 CLI 运行时解析、经 /api/opencode-models 等取），
// 一旦某条路径拿到 null，`prov.models[0]` 会抛 TypeError 并中断 openSession
// 的后续渲染——表现为整个对话区空白，连刚发的 user prompt 都不显示。
function providerModels(providerName) {
  const p = state.providers.find((x) => x.name === providerName);
  return (p && Array.isArray(p.models)) ? p.models : [];
}

function fillProviderSelect(sel, value, kind) {
  fillSelect(sel, kind ? state.providers.filter((p) => kindOf(p) === kind) : state.providers, value);
}

// ---- 推理深度下拉（engine-aware）----
// claude 引擎用固定 --effort 集合（HTML 静态选项）；opencode 引擎走
// --variant，可选项 = 该模型 metadata 的 variants 键，模型间差异很大
// （gpt-5.6-luna 有六个、kimi-k3 只有 max、minimax-m3 是 none/thinking，
// 还有模型完全没有）。opencode 会话/新建视图按所选模型重建下拉，
// claude 会话恢复静态集合；无 variants 的模型隐藏控件。
const EFFORT_STATIC = {}; // select id -> 静态 HTML（claude 全集）

// 页面加载即快照（script 在 body 尾部，元素已就绪）：任何重建都发生在用户
// 操作之后，这里保证 claude 全集永远是初始 HTML。effortStaticHTML 的懒
// 缓存只作兜底——首个打开的会话若是 opencode 它也不会被污染（opencode
// 分支不读静态 HTML）。
for (const eid of ['session-effort', 'sheet-effort', 'ns-effort', 'new-effort']) {
  // 注意 '#'：$ 就是 querySelector，裸 id 会被当成标签名，永远匹配不到，
  // 快照会整张表都落空（只剩下面的懒缓存兜底）。
  const el = $('#' + eid);
  if (el) EFFORT_STATIC[eid] = el.innerHTML;
}

function effortStaticHTML(sel) {
  if (!EFFORT_STATIC[sel.id]) EFFORT_STATIC[sel.id] = sel.innerHTML;
  return EFFORT_STATIC[sel.id];
}

// 运行时动态建的 effort 下拉（群成员行、成员档案面板）没有 id，进不了上面的
// 按 id 快照，而懒缓存会把「第一次重建前的 innerHTML」当成 claude 全集——先开过
// opencode 的成员再切回 claude 就会拿到一份 opencode 的键。这里留一份 claude
// 模板，动态下拉由调用方显式传进 applyEffortOptions。
const EFFORT_CLAUDE_HTML = EFFORT_STATIC['ns-effort'] || EFFORT_STATIC['sheet-effort'] || '';

// 按 engine + 模型 variants 键重建/恢复一个 effort 下拉并决定显隐。
// wrap 可选：随下拉一起显隐的外层 label（sheet/new 面板里的 select 裸着
// 不好看）。staticHTML 可选：动态下拉的 claude 模板，见 EFFORT_CLAUDE_HTML。
// desired 可选：显式指定重建后要选中的值（undefined = 沿用下拉当前值）。
// 切换会话时必须传会话自己的 effort_override：旧下拉的 options 来自上一个
// 会话（例如 opencode 某模型没有 xhigh），先写 value 会被浏览器清成 ""，
// 不能靠读 sel.value 来恢复。
function applyEffortOptions(sel, kind, keys, wrap, staticHTML, desired) {
  if (!sel) return;
  const want = desired === undefined ? sel.value : desired;
  const show = (v) => {
    sel.classList.toggle('hidden', !v);
    if (wrap) wrap.classList.toggle('hidden', !v);
  };
  if (kind === 'claude') {
    sel.innerHTML = staticHTML || effortStaticHTML(sel);
    if (want) sel.value = want;
    show(true);
    return;
  }
  if (!keys || !keys.length) {
    show(false);
    return;
  }
  const firstText = sel.options[0] ? sel.options[0].textContent : '默认';
  sel.innerHTML = '';
  const def = document.createElement('option');
  def.value = '';
  def.textContent = firstText;
  sel.appendChild(def);
  for (const k of keys) {
    const opt = document.createElement('option');
    opt.value = k;
    opt.textContent = k;
    sel.appendChild(opt);
  }
  sel.value = keys.includes(want) ? want : '';
  show(true);
}

// ---- dsh 的推理档位 ----
// dsh 的 deepseek 适配器只认 off/low/high/max，且与模型无关（不像 opencode 的
// variants 或 codex 的逐模型档位），所以整个引擎共用一份固定集合。服务端
// effortOKFor 用的是同一个集合，两边必须一致。
const DSH_EFFORTS = ['off', 'low', 'high', 'max'];

// ---- 权限下拉按引擎过滤 ----
// dsh 的 headless 进程没有审批应答方（ask 等于直接拒绝），所以只开放两种：
// 默认（workspace-write + 不审批，越界即失败）与 bypassPermissions
// （danger-full-access）。其余引擎保持原来的完整列表。快照必须取页面初始
// innerHTML：任何重建都发生在用户操作之后，与 EFFORT_STATIC 同理。
const PERM_STATIC = {};
for (const pid of ['session-perm', 'sheet-perm', 'ns-perm', 'new-perm']) {
  const el = $('#' + pid);
  if (el) PERM_STATIC[pid] = el.innerHTML;
}

function permStaticHTML(sel) {
  if (!PERM_STATIC[sel.id]) PERM_STATIC[sel.id] = sel.innerHTML;
  return PERM_STATIC[sel.id];
}

function applyPermOptions(sel, kind, value) {
  if (!sel) return;
  const want = value === undefined ? sel.value : value;
  if (kind !== 'dsh') {
    // 只有被 dsh 裁剪过的下拉才需要恢复；用 data-dsh 标记避免把别的引擎的
    // 下拉无谓重建一遍（会丢掉用户刚选中但还没提交的值）。
    if (sel.dataset.dsh === '1') {
      sel.innerHTML = permStaticHTML(sel);
      delete sel.dataset.dsh;
    }
    sel.value = want || '';
    return;
  }
  sel.dataset.dsh = '1';
  sel.innerHTML = '<option value="">默认权限</option>' +
    '<option value="bypassPermissions">bypass</option>';
  sel.value = want === 'bypassPermissions' ? 'bypassPermissions' : '';
}

// 取模型 variants（服务端进程内缓存，前端缓存带 TTL）。缓存不能永久：// opencode 侧新模型上线后旧映射里没有对应条目，effort 下拉会凭空消失
// （选别的模型又正常），而用户不该为此硬刷新。客户端每次真拉都带 fresh=1
// 绕开服务端同样 10 分钟的缓存（页面加载正好落在服务端旧缓存窗口内时，
// 不带 fresh 会继续拿到旧映射）；config 热加载改了模型列表则立即作废
// （见 refreshProfiles）。
const OC_VARIANTS_TTL = 10 * 60 * 1000;
async function ocVariantsFor(cliName, providerName) {
  const key = `${cliName}/${providerName}`;
  const ent = state.ocVariants[key];
  if (ent && Date.now() - ent.ts < OC_VARIANTS_TTL) return ent.data;
  try {
    const data = await api(`/api/opencode-model-variants?cli=${encodeURIComponent(cliName)}&provider=${encodeURIComponent(providerName)}&fresh=1`);
    const models = (data && data.models) || null;
    state.ocVariants[key] = { ts: Date.now(), data: models };
    return models;
  } catch (_) {
    // 拉取失败（典型：cc-webui 重启期间连接被拒）——只返回 null，不写缓存。
    // 若把失败也存进去，一次启动窗口内的失败会把 effort 下拉整整藏 10 分钟，
    // 服务早就起来了也不恢复；不缓存则下次 openSession / 换模型即重试。
    return null;
  }
}

// 用 config 的 model 名从 variants 映射里取键。映射的键是 opencode CLI 打印的
// <providerID>/<modelID> 全路径，但 config 的 model 名两种形态都有：多数 provider
// 是裸 modelID（openCodeModelID 运行时补前缀），openrouter 那类带斜杠的模型名是
// 全路径原样配置（走 openCodeModelID 的原样透传）。两种都能对上，不能只查一种——
// 只按裸名查会让 opencode-go 整条 provider 的下拉全空。
function variantKeysFor(v, providerName, modelName) {
  if (!v || !modelName) return [];
  return v[modelName] || v[`${providerName}/${modelName}`] || [];
}

// ---- mcode 模型目录 ----
// mcode 的可用模型是动态的：`mcode provider list --json` 对每个 provider 都返回
// `models: []`（真实集合由凭据源在运行时解析），ACP 的 session/new 又要先完成
// 整轮 JSON-RPC 握手才肯应答。真正的清单在它自己的运行时配置里，服务端读出来
// 经 /api/mcode-models 提供（见 mcodehist.LoadCatalog）。
//
// 因此 mcode provider 的模型下拉不取 config 里的静态 models，而是拉这份目录；
// 缓存策略与 opencode variants 一致（10 分钟 TTL + 每次真拉带 fresh=1），这样
// 新装的模型不必硬刷新页面就出现。
const MCODE_CATALOG_TTL = 10 * 60 * 1000;
async function mcodeCatalogFor(cliName, providerName) {
  const key = `${cliName}/${providerName}`;
  const ent = state.mcodeCatalog[key];
  if (ent && Date.now() - ent.ts < MCODE_CATALOG_TTL) return ent.data;
  let data = null;
  try {
    data = await api(`/api/mcode-models?cli=${encodeURIComponent(cliName)}&provider=${encodeURIComponent(providerName)}&fresh=1`);
  } catch (_) {
    // 拉取失败 = 读不到 mcode 自己的配置，保持空目录，不打扰对话
  }
  state.mcodeCatalog[key] = { ts: Date.now(), data: data || null };
  return data;
}

// mcodeEffortsFor 取某模型的推理档位。目录的键是裸 modelId，而 config 里的
// model 名可能已带 provider 前缀，两种都试。
function mcodeEffortsFor(catalog, providerName, modelName) {
  if (!catalog || !modelName || !Array.isArray(catalog.models)) return [];
  const bare = modelName.includes('/') ? modelName.slice(modelName.indexOf('/') + 1) : modelName;
  const m = catalog.models.find((x) => x.id === modelName || x.id === bare);
  return (m && m.efforts) || [];
}

// ---- opencode 模型目录 ----
// opencode 的可用模型不在 config 里静态声明，而是 CLI 自己的注册表：v1 是
// `opencode models <provider> --verbose`（--refresh 才回 models.dev），v2 是
// `opencode api model.list --standalone`（没有 --refresh，目录本来就是活的；
// 版本由 opencodever 按二进制识别）。模型上下线、套餐变化都由上游决定，
// 写死必然过期。下拉改取这份目录（见 ocModelsFor），effort 下拉取同一份目录里的
// variants（ocVariantsFor）——服务端两个端点共用一个 memo，所以一次拉取两样都有。
// 缓存策略与 mcode / qoder 目录一致（10 分钟 TTL）。
const OC_MODELS_TTL = 10 * 60 * 1000;
async function ocModelsFor(cliName, providerName) {
  const key = `${cliName}/${providerName}`;
  const ent = state.ocModels[key];
  if (ent && Date.now() - ent.ts < OC_MODELS_TTL) return ent.data;
  let data = null;
  try {
    data = await api(`/api/opencode-models?cli=${encodeURIComponent(cliName)}&provider=${encodeURIComponent(providerName)}&fresh=1`);
  } catch (_) {
    // 目录读不到 = CLI 没装/没登录或 providerID 不对。保持 null，让调用方退回
    // config 的静态列表（旧配置还没清空 models 时仍然可用），而不是显示空下拉。
  }
  state.ocModels[key] = { ts: Date.now(), data: data || null };
  return data;
}

// 同步取已缓存的 opencode 模型列表（不触发请求）：applyAttachGate 这类需要在
// 当前调用栈里立刻判定的路径用。缓存未命中返回 []，调用方据此退回 config。
function ocModelsCached(cliName, providerName) {
  const ent = state.ocModels[`${cliName}/${providerName}`];
  return (ent && ent.data && Array.isArray(ent.data.models)) ? ent.data.models : [];
}

// ---- qoder 模型目录 ----
// qoder（Qoder CLI CN）的可用模型由账号决定，CLI 自己知道：`qoderclicn
// --list-models`。写死进 config.yaml 必然过期（换套餐/CLI 升级就变），所以模型
// 下拉与推理档位都拉这份目录——档位同样是 CLI 侧的固定集合（--reasoning-effort
// 认 auto/none/low/medium/high/xhigh/max/ultracode），由服务端一并下发，前端
// 不再自带一份副本。缓存策略与 opencode variants / mcode 目录一致。
const QODER_CATALOG_TTL = 10 * 60 * 1000;
async function qoderCatalogFor(cliName, providerName) {
  const key = `${cliName}/${providerName}`;
  const ent = state.qoderCatalog[key];
  if (ent && Date.now() - ent.ts < QODER_CATALOG_TTL) return ent.data;
  let data = null;
  try {
    data = await api(`/api/qoder-models?cli=${encodeURIComponent(cliName)}&provider=${encodeURIComponent(providerName)}&fresh=1`);
  } catch (_) {
    // 拉取失败 = CLI 没装或没登录，保持空目录，不打扰对话
  }
  state.qoderCatalog[key] = { ts: Date.now(), data: data || null };
  return data;
}

// qoder 的档位与模型无关（CLI 侧固定集合），所以整个 provider 共用一份。
function qoderEfforts(catalog) {
  return (catalog && Array.isArray(catalog.efforts)) ? catalog.efforts : [];
}

// ---- codex 模型目录 ----
// codex 的模型清单由 CLI 自己提供（原生 codex 走账号级 live `codex debug models`，
// 失败时服务端回退离线 `--bundled`），随 CLI 升级和账号档位变化，写进 config 必然
// 过期。服务端解析后经 /api/codex-models 下发；兼容 wrapper 是同一协议，只是 home 和
// 内置模型不同。缓存策略与其它目录一致。
const CODEX_CATALOG_TTL = 10 * 60 * 1000;
async function codexCatalogFor(cliName, providerName) {
  const key = `${cliName}/${providerName}`;
  const ent = state.codexCatalog[key];
  if (ent && Date.now() - ent.ts < CODEX_CATALOG_TTL) return ent.data;
  let data = null;
  try {
    data = await api(`/api/codex-models?cli=${encodeURIComponent(cliName)}&provider=${encodeURIComponent(providerName)}&fresh=1`);
  } catch (_) {
    // 拉取失败 = CLI 太老不支持 debug models；退回 config 的静态列表
  }
  state.codexCatalog[key] = { ts: Date.now(), data: data || null };
  return data;
}

function codexEffortsFor(catalog, modelName) {
  if (!catalog || !modelName || !Array.isArray(catalog.models)) return [];
  const m = catalog.models.find((x) => x.id === modelName);
  return (m && m.efforts) || [];
}

// ---- pi 模型目录 ----
// pi 的模型清单由 CLI 自己维护（`pi --offline --list-models`，只列当前已登录
// provider 的模型，带 thinking / images 能力），随账号和 CLI 升级变化，config
// 里 models 留空。服务端解析后经 /api/pi-models 下发；provider_id 允许 AgentDeck
// 的 provider 名与 pi 的 provider id 不同（例如 pi-opencode-go → opencode-go）。
// 缓存策略与其它目录一致（10 分钟 TTL + 每次真拉带 fresh=1）。
const PI_CATALOG_TTL = 10 * 60 * 1000;
async function piCatalogFor(cliName, providerName) {
  const key = `${cliName}/${providerName}`;
  const ent = state.piCatalog[key];
  if (ent && Date.now() - ent.ts < PI_CATALOG_TTL) return ent.data;
  let data = null;
  try {
    data = await api(`/api/pi-models?cli=${encodeURIComponent(cliName)}&provider=${encodeURIComponent(providerName)}&fresh=1`);
  } catch (_) {
    // 拉取失败 = pi 没装/没登录，保持空目录，退回 config 静态列表
  }
  state.piCatalog[key] = { ts: Date.now(), data: data || null };
  return data;
}

function piEffortsFor(catalog, modelName) {
  if (!catalog || !modelName || !Array.isArray(catalog.models)) return [];
  const m = catalog.models.find((x) => x.id === modelName);
  return (m && m.efforts) || [];
}

// ---- models_command 驱动的模型目录（launcher 类 CLI）----
// 有些 launcher 自己列出网关可用模型（`<cli> models` 输出 "Available Models:"
// + 逗号清单），账号/CLI 升级都会变。cli 配了 models_command 时，模型下拉改
// 拉 /api/cli-models；config 里的静态 models 只留作输入模态提示。
const CLI_MODELS_TTL = 10 * 60 * 1000;
function cliHasModelsCommand(cliName) {
  const c = state.clis.find((x) => x.name === cliName);
  return !!(c && Array.isArray(c.models_command) && c.models_command.length);
}
async function cliModelsFor(cliName, providerName) {
  const key = `${cliName}/${providerName}`;
  const ent = state.cliModels[key];
  if (ent && Date.now() - ent.ts < CLI_MODELS_TTL) return ent.data;
  let data = null;
  try {
    data = await api(`/api/cli-models?cli=${encodeURIComponent(cliName)}&provider=${encodeURIComponent(providerName)}&fresh=1`);
  } catch (_) {
    // 命令跑不起来（CLI 升级/未登录）时退回 config 静态列表
  }
  state.cliModels[key] = { ts: Date.now(), data: data || null };
  return data;
}

// 某 provider 的模型列表：opencode / mcode / qoder 走 CLI 侧目录，其余走 config
// 静态列表。
//
// mcode 的模型名带 provider 前缀（"<providerId>/<modelId>"）而不是裸 id：
// runner 的 mcodeModelID 见到斜杠就原样透传，spawn 的 --model 才是 mcode
// 真正认的形式。前缀取自目录返回的 provider_id，不能用 cc-webui 侧的
// provider 名——两者不必同名（config 里的 provider 名只需在本项目内唯一）。
async function modelsForProvider(providerName, cliName) {
  const kind = provKind(providerName);
  if (kind === 'opencode' && cliName) {
    const cat = await ocModelsFor(cliName, providerName);
    if (cat && Array.isArray(cat.models) && cat.models.length) {
      return cat.models;
    }
  }
  if (kind === 'mcode' && cliName) {
    const cat = await mcodeCatalogFor(cliName, providerName);
    if (cat && Array.isArray(cat.models) && cat.models.length) {
      const pid = cat.provider_id || '';
      return cat.models.map((m) => ({
        name: pid ? `${pid}/${m.id}` : m.id,
        input: m.input || [],
      }));
    }
  }
  if (kind === 'qoder' && cliName) {
    const cat = await qoderCatalogFor(cliName, providerName);
    if (cat && Array.isArray(cat.models) && cat.models.length) {
      return cat.models.map((m) => ({ name: m.name, input: m.input || [] }));
    }
  }
  if (kind === 'codex' && cliName) {
    const cat = await codexCatalogFor(cliName, providerName);
    if (cat && Array.isArray(cat.models) && cat.models.length) {
      return cat.models.map((m) => ({ name: m.id, input: m.input || [] }));
    }
  }
  if (kind === 'pi' && cliName) {
    const cat = await piCatalogFor(cliName, providerName);
    if (cat && Array.isArray(cat.models) && cat.models.length) {
      return cat.models.map((m) => ({ name: m.id, input: m.input || [] }));
    }
  }
  if (kind === 'claude' && cliName && cliHasModelsCommand(cliName)) {
    const cat = await cliModelsFor(cliName, providerName);
    if (cat && Array.isArray(cat.models) && cat.models.length) {
      return cat.models.map((m) => ({ name: m.name, input: m.input || [] }));
    }
  }
  return providerModels(providerName);
}

// 会话视图：按当前会话的 cli/provider/model 刷新 session 与 sheet 两处
// effort 下拉。挂在 rerenderProfileSelects / 各 PATCH 成功 / openSession 尾部。
let sessionEffortSeq = 0;
async function refreshSessionEffort() {
  const s = state.current;
  if (!s) return;
  const seq = ++sessionEffortSeq;
  const sid = s.id;
  const engine = s.engine || 'claude';
  const main = $('#session-effort');
  const sheet = $('#sheet-effort');
  const sheetWrap = sheet && sheet.closest('label');
  // 异步目录/元数据回来时可能已经切走会话或又发了新 PATCH：只让最新一轮写 DOM。
  const apply = (kind, keys) => {
    if (seq !== sessionEffortSeq || !state.current || state.current.id !== sid) return;
    // 选中值必须取会话存的 effort_override，不能读取旧下拉的当前值（见
    // applyEffortOptions：上一个会话的 option 集合可能不含这个档位）。
    const want = state.current.effort_override || '';
    applyEffortOptions(main, kind, keys, null, null, want);
    applyEffortOptions(sheet, kind, keys, sheetWrap, null, want);
  };
  if (engine === 'opencode') {
    // 模型列表来自 CLI 目录而非 config（见 ocModelsFor），所以「默认 = 首个模型」
    // 也得从目录取，否则 model_override 为空时拿不到任何模型名，effort 下拉会
    // 因为无从判断变体而整个隐藏。
    const ms = await modelsForProvider(s.provider, s.cli);
    const model = s.model_override || (ms[0] && ms[0].name) || '';
    const keys = model
      ? variantKeysFor(await ocVariantsFor(s.cli, s.provider), s.provider, model)
      : [];
    apply('opencode', keys);
    return;
  }
  if (engine === 'mcode') {
    // mcode 的档位随模型而异（default/low/…/max、none-thinking/thinking，
    // 或模型压根不支持），取自它自己的运行时配置。
    const ms = providerModels(s.provider);
    const model = s.model_override || (ms[0] && ms[0].name) || '';
    const cat = model ? await mcodeCatalogFor(s.cli, s.provider) : null;
    const keys = mcodeEffortsFor(cat, s.provider, model);
    apply('mcode', keys);
    return;
  }
  if (engine === 'qoder') {
    const keys = qoderEfforts(await qoderCatalogFor(s.cli, s.provider));
    apply('qoder', keys);
    return;
  }
  if (engine === 'codex') {
    const ms = await modelsForProvider(s.provider, s.cli);
    const model = s.model_override || (ms[0] && ms[0].name) || '';
    const keys = codexEffortsFor(await codexCatalogFor(s.cli, s.provider), model);
    apply('codex', keys);
    return;
  }
  if (engine === 'pi') {
    const ms = await modelsForProvider(s.provider, s.cli);
    const model = s.model_override || (ms[0] && ms[0].name) || '';
    const keys = piEffortsFor(await piCatalogFor(s.cli, s.provider), model);
    apply('pi', keys);
    return;
  }
  if (engine === 'dsh') {
    // dsh 的档位是固定集合（off/low/high/max），与模型无关。
    apply('dsh', DSH_EFFORTS);
    return;
  }
  apply('claude', null);
}

// ns 视图与 quick-create 弹窗：effort 跟随所选 cli/provider/model（读下拉值）
async function refreshNsEffort() {
  const cliName = $('#ns-cli').value;
  const sel = $('#ns-effort');
  const kind = cliKind(cliName);
  if (kind === 'opencode') {
    const v = await ocVariantsFor(cliName, $('#ns-provider').value);
    applyEffortOptions(sel, 'opencode', variantKeysFor(v, $('#ns-provider').value, $('#ns-model').value));
    return;
  }
  if (kind === 'mcode') {
    const cat = await mcodeCatalogFor(cliName, $('#ns-provider').value);
    applyEffortOptions(sel, 'mcode', mcodeEffortsFor(cat, $('#ns-provider').value, $('#ns-model').value));
    return;
  }
  if (kind === 'qoder') {
    applyEffortOptions(sel, 'qoder', qoderEfforts(await qoderCatalogFor(cliName, $('#ns-provider').value)));
    return;
  }
  if (kind === 'codex') {
    const cat = await codexCatalogFor(cliName, $('#ns-provider').value);
    applyEffortOptions(sel, 'codex', codexEffortsFor(cat, $('#ns-model').value));
    return;
  }
  if (kind === 'pi') {
    const cat = await piCatalogFor(cliName, $('#ns-provider').value);
    applyEffortOptions(sel, 'pi', piEffortsFor(cat, $('#ns-model').value));
    return;
  }
  if (kind === 'dsh') {
    applyEffortOptions(sel, 'dsh', DSH_EFFORTS);
    return;
  }
  applyEffortOptions(sel, 'claude');
}

async function refreshNewEffort() {
  const cliName = $('#new-cli').value;
  const sel = $('#new-effort');
  const wrap = sel.closest('label');
  const kind = cliKind(cliName);
  if (kind === 'opencode') {
    const v = await ocVariantsFor(cliName, $('#new-provider').value);
    applyEffortOptions(sel, 'opencode', variantKeysFor(v, $('#new-provider').value, $('#new-model').value), wrap);
    return;
  }
  if (kind === 'mcode') {
    const cat = await mcodeCatalogFor(cliName, $('#new-provider').value);
    applyEffortOptions(sel, 'mcode', mcodeEffortsFor(cat, $('#new-provider').value, $('#new-model').value), wrap);
    return;
  }
  if (kind === 'qoder') {
    applyEffortOptions(sel, 'qoder', qoderEfforts(await qoderCatalogFor(cliName, $('#new-provider').value)), wrap);
    return;
  }
  if (kind === 'codex') {
    const cat = await codexCatalogFor(cliName, $('#new-provider').value);
    applyEffortOptions(sel, 'codex', codexEffortsFor(cat, $('#new-model').value), wrap);
    return;
  }
  if (kind === 'pi') {
    const cat = await piCatalogFor(cliName, $('#new-provider').value);
    applyEffortOptions(sel, 'pi', piEffortsFor(cat, $('#new-model').value), wrap);
    return;
  }
  if (kind === 'dsh') {
    applyEffortOptions(sel, 'dsh', DSH_EFFORTS, wrap);
    return;
  }
  applyEffortOptions(sel, 'claude', null, wrap);
}

// Model 下拉随 provider 联动；空值 = provider 默认模型（models 第一个）
function renderModelList(sel, models, value, defaultLabel) {
  sel.innerHTML = '';
  const def = document.createElement('option');
  def.value = '';
  def.textContent = models.length ? `默认 (${defaultLabel || models[0].name})` : '(无)';
  sel.appendChild(def);
  for (const m of models) {
    const opt = document.createElement('option');
    opt.value = m.name;
    opt.textContent = m.name;
    sel.appendChild(opt);
  }
  sel.value = value || '';
  // 旧会话可能带着 config 里已经下线的模型名（旧版 [1m] 别名）。目录里
  // 没有这个值时 select 会落到空选中，这里退回「默认」，避免下拉显示空白。
  if (value && sel.value !== value) sel.value = '';
}

// mcode 的 provider 不在 config 里静态列模型——可用集合由 mcode 自己的运行时
// 配置决定，config 写死会立刻过期。所以这类 provider 走一次异步目录拉取
// （modelsForProvider），并用 dataset.provider 做竞态防护：用户连点切换
// provider 时，先发的请求后到也不能把下拉覆盖成上一个 provider 的模型。
function fillModelSelect(sel, providerName, value, cliName, defaultLabel) {
  const kind = provKind(providerName);
  if ((kind === 'opencode' || kind === 'mcode' || kind === 'qoder' || kind === 'codex' || kind === 'pi'
    || (kind === 'claude' && cliHasModelsCommand(cliName))) && cliName) {
    sel.dataset.provider = providerName;
    modelsForProvider(providerName, cliName).then((models) => {
      if (sel.dataset.provider !== providerName) return;
      renderModelList(sel, models, value, defaultLabel);
      // 快速新建弹窗切到动态目录引擎时，模型是异步落定的；落定后再刷一次
      // 推理档位，否则 applyNewEngineUI 那次刷新读到的还是空模型（档位下拉被隐藏）。
      if (sel.id === 'new-model') refreshNewEffort();
    });
    return;
  }
  const p = state.providers.find((x) => x.name === providerName);
  renderModelList(sel, providerModels(providerName), value, defaultLabel);
}

// config 热加载：后台 watch 到 config.yaml 变动后广播 config_changed（或前端
// 轮询兜底），这里重拉 clis/providers，有变动才重建当前会话的下拉，保留已选值。
async function refreshProfiles() {
  try {
    const [clis, providers] = await Promise.all([api('/api/clis'), api('/api/providers')]);
    const sig = JSON.stringify([clis, providers]);
    if (sig === state.profilesSig) return;
    state.profilesSig = sig;
    state.clis = clis;
    state.providers = providers;
    state.ocVariants = {}; // 模型列表变了 → variants 映射可能过期，重建下拉时重拉
    state.ocModels = {};   // 同理：opencode 目录按 cli/provider 缓存，改名/新增后失效
    state.mcodeCatalog = {}; // 同理：mcode provider 改名/新增后旧目录对不上
    state.qoderCatalog = {}; // 同理：qoder 目录按 cli/provider 缓存，改名后失效
    state.codexCatalog = {}; // 同理：codex 目录按 cli/provider 缓存，改名后失效
    state.piCatalog = {};    // 同理：pi 目录按 cli/provider 缓存，改名后失效
    state.cliModels = {};    // 同理：models_command 目录按 cli/provider 缓存，改名后失效
    rerenderProfileSelects();
  } catch (_) {
    // 网络抖动忽略：下一轮轮询/广播再试
  }
}

// 用最新 state.providers/state.clis 重建「当前会话」可见的 cli/provider/model
// 下拉（刷新选项不触发 change 事件，已选值原样保留；模型被删则退回默认项）。
function rerenderProfileSelects() {
  if (!state.current) return;
  if (state.pendingSwitch) {
    renderPendingSwitchSelects();
    renderSwitchPendingUI();
    patchSheetIfOpen(state.current);
    return;
  }
  const engine = state.current.engine || 'claude';
  fillCLISelect($('#session-cli'), state.current.cli, null);
  fillProviderSelect($('#session-provider'), state.current.provider, engine);
  fillModelSelect($('#session-model'), state.current.provider, state.current.model_override, state.current.cli);
  applyAttachGate();
  patchSheetIfOpen(state.current);
  refreshSessionEffort(); // fire-and-forget：opencode/mcode 需拉模型元数据重建 effort
}

function connectEvents(id) {
  if (state.es) state.es.close();
  const query = state.current && state.current.main_agent ? '?compact=1' : '';
  const es = new EventSource(`/api/sessions/${id}/events` + query);
  state.es = es;
  // 服务端每条连接的 seq 都从 1 重新编号，而 seenSeq 跨重连保留：EventSource
  // 自动重连后（网络抖动/服务重启/切后台），新 live 事件的 seq 与旧的撞车会被
  // 当重复事件静默丢弃，流式就此"死掉"。重连时重置视图状态，让新的全量回放重建。
  let opened = false;
  es.onopen = () => {
    if (state.es !== es) return;
    if (opened) resetChatForReplay();
    opened = true;
  };
  es.onmessage = (e) => {
    if (state.es !== es) return;
    const ev = JSON.parse(e.data);
    if (state.seenSeq.has(ev.seq)) return;
    state.seenSeq.add(ev.seq);
    if (ev.kind === 'replay_end') {
      state.hotHints = ev.data?.hot_hints || [];
      state.hotStart = ev.data?.hot_start;
      applyReplayStats(ev.data && ev.data.stats);
      flushHistory(ev.data);
      trajOnEvent(); // 回放补齐轨迹投影（若轨迹页开着）
      setHistoryMigrating(false);
      return;
    }
    // Live checkpoint notification: attach a rewind button to the last user
    // message (the turn just ended). Transient — not in replay history; the
    // button is persisted in the user event's data.checkpoint for reconnects.
    if (ev.kind === 'checkpoint') {
      attachCheckpointToLastUser(ev.data && ev.data.checkpoint);
      return;
    }
    // Live rewind broadcast: truncate the UI + show a marker. Replay-time
    // rewind events (already truncated server-side) fall through to render as
    // a history marker via renderEvent.
    if (ev.kind === 'rewind' && !state.replaying) {
      applyRewindInUI(ev, false);
      if (typeof agentUnreadOnLiveEvent === 'function') agentUnreadOnLiveEvent(ev);
      return;
    }
    // config 热加载广播：刷新 clis/providers 与模型下拉，不渲染为消息
    if (ev.kind === 'config_changed') {
      refreshProfiles();
      return;
    }
    if (ev.kind === 'history_status') {
      handleHistoryStatus(ev.data);
      return;
    }
    // 权限审批：transient 事件，不进回放缓冲，直接渲染/锁卡
    if (ev.kind === 'permission_request') {
      renderPermissionCard(ev.data);
      if (typeof agentRefreshNeeds === 'function') agentRefreshNeeds();
      return;
    }
    if (ev.kind === 'permission_resolved') {
      resolvePermissionCard(ev.data);
      if (typeof agentRefreshNeeds === 'function') agentRefreshNeeds();
      return;
    }
    // 子代理（Agent 工具）消息：实时流由父进程 stdout 以 parent_tool_use_id
    // 透传；回放侧由服务端 ConvertSubagents 从 subagents/*.jsonl 产出同形
    // 事件。两侧都经 renderEvent 渲染成折叠卡片，但不计入统计/轨迹。
    const isSubagent = ev.kind === 'stream' && ev.data && ev.data.parent_tool_use_id;
    if (!isSubagent) trackStats(ev);
    // Buffer replayed history; render only the latest page when the
    // replay_end marker arrives. Live events render immediately.
    if (state.replaying) {
      if (!piIsStreamControlEvent(ev)) state.historyBuf.push(ev);
      return;
    }
    safeRenderEvent(ev);
    if (typeof agentFoldSoon === 'function') agentFoldSoon(); // Personal Agent：新到的 worker 回报并入折叠组
    // live 事件同样进入 historyBuf，作为轨迹视图的数据源；
    // stream_event 增量太多且轨迹用不到（完整 assistant 事件兜底），不入；
    // Pi 的流式控制/增量事件同理只用于实时绘制，不进历史缓冲与轨迹。
    if (!piIsStreamControlEvent(ev) &&
        (ev.kind !== 'stream' || !ev.data || ev.data.type !== 'stream_event')) {
      state.historyBuf.push(ev);
      trajOnEvent();
      if (taskFoldEvent(ev)) syncTaskPanel(); // Task*/TodoWrite 变化 → 更新任务面板
    }
    scrollBottom();
    updateStatsUI();
    if (typeof agentUnreadOnLiveEvent === 'function') agentUnreadOnLiveEvent(ev);
  };
}

// EventSource 重连后重置会话视图：清空已渲染消息与 seq 去重集合，让服务端
// 新一轮全量回放重建视图（回放覆盖所有已持久化事件，不会丢内容；进行中的
// 流式消息由后续完整 assistant 事件兜底）。乐观气泡保留在末尾。
function resetChatForReplay() {
  // 清 DOM 前先摘悬浮条，防旧会话文本闪现（flushHistory 会重挂）
  if (typeof hidePinnedPrompt === 'function') hidePinnedPrompt();
  const box = $('#messages');
  const optimistic = [...box.querySelectorAll('.msg-optimistic')];
  clearMessageBox(box);
  for (const n of optimistic) box.appendChild(n);
  state.seenSeq = new Set();
  state.toolBlocks = {};
  for (const id of Object.keys(state.toolTimers || {})) {
    try { clearInterval(state.toolTimers[id].timer); } catch (_) {}
  }
  state.toolTimers = {};
  for (const id of Object.keys(state.permCards || {})) {
    const e = state.permCards[id];
    if (e && e.timer) { try { clearInterval(e.timer); } catch (_) {} }
  }
  state.permCards = {};
  const dock = permDock();
  if (dock) { dock.innerHTML = ''; syncPermDock(); }
  state.subagentCards = {};
  state.agentToolMeta = {};
  state.historyBuf = [];
  state.historyGeneration++;
  state.hotHints = [];
  state.hotStart = undefined;
  state.loadingMore = false;
  state.histBase = 0;
  state.histRenderedFrom = 0;
  state.replaying = true;
  state.live = null;
  // opencode 流式气泡不属于 state.live，切会话/重连时单独收尾。
  if (state.ocBubble) { liveFinalizeBlock(state.ocBubble); state.ocBubble = null; }
  state.ocPartID = ''; state.ocBuf = '';
  if (typeof piStreamDiscardAll === 'function') piStreamDiscardAll();
  taskFoldReset();
  state.stats = freshStats();
  trajReset();
  syncTaskPanel();
  updateLoadMoreBtn();
  if (typeof agentUnreadOnReplayStart === 'function') agentUnreadOnReplayStart();
}

// ---------- session stats (轮数 / 步数 / 累计耗时 / 最近一轮 tok/s) ----------
// 轮数 = user 事件数；步数 = assistant 消息里的 tool_use 块数；
// 耗时 = 首尾事件时间差（随实时事件增长）。
// `last*` 只统计「最近一轮」的事件，用来算输出速度：分子是该轮各步
// output_tokens 之和，分母是 LLM 时间（不含工具执行），见 updateStatsUI。
function freshStats() {
  return {
    turns: 0, steps: 0, firstTs: 0, lastTs: 0, llmMs: 0, toolMs: 0, llmEstMs: 0, toolEstMs: 0, prevTs: 0,
    lastOut: 0, lastLlmMs: 0, lastLlmEstMs: 0, lastSeen: {},
  };
}

// 开一轮新的统计窗口。两个触发点都重置，取「后到者」为准：
// - status.turn_start：worker 真正开始跑这一轮时才发，排队期间不会出现。
// - user 事件：轮次边界兜底（导入的会话可能没有 status 事件）。
// 为什么不能只认 user：user 事件在入队时就落盘广播，排在正在跑的那一轮
// 前面——若只认 user，上一轮剩余的 assistant 事件会被算进新一轮。
function resetLastTurn(st) {
  st.lastOut = 0;
  st.lastLlmMs = 0;
  st.lastLlmEstMs = 0;
  st.lastSeen = {};
}

// SSE 只回放尾部窗口，窗口之前的事件不会送到前端，所以服务端在 replay_end 里
// 带一份它们的统计（轮数/步数/耗时，见 server 的 computeReplayStats），这里并进
// state.stats。窗口自身的事件已随回放被 trackStats 记过，只补前缀，避免重复计。
function applyReplayStats(s) {
  const st = state.stats;
  if (!st || !s) return;
  st.turns += s.turns || 0;
  st.steps += s.steps || 0;
  if (s.first_ts) st.firstTs = st.firstTs ? Math.min(st.firstTs, s.first_ts) : s.first_ts;
  if (s.last_ts) st.lastTs = Math.max(st.lastTs, s.last_ts);
  st.llmMs += s.llm_ms || 0;
  st.toolMs += s.tool_ms || 0;
  st.llmEstMs += s.llm_est_ms || 0;
  st.toolEstMs += s.tool_est_ms || 0;
}

function trackStats(ev) {
  const st = state.stats;
  if (!st) return;
  // Pi 的流式增量/控制事件只负责实时绘制，不参与轮数/耗时估算（否则每个
  // delta 都会吃掉估算 LLM 时长所依赖的相邻事件间隔）。
  if (typeof piIsStreamControlEvent === 'function' && piIsStreamControlEvent(ev)) return;
  const ts = Date.parse(ev.ts) || 0;
  if (ts) {
    if (!st.firstTs || ts < st.firstTs) st.firstTs = ts;
    if (ts > st.lastTs) st.lastTs = ts;
  }
  if (ev.kind === 'user') {
    st.turns++;
    resetLastTurn(st);
  } else if (ev.kind === 'status' && ev.data && ev.data.state === 'turn_start') {
    resetLastTurn(st);
  } else if (ev.kind === 'stream' && ev.data && ev.data.type === 'assistant') {
    const msg = ev.data.message || {};
    const content = msg.content;
    if (Array.isArray(content)) {
      for (const b of content) if (b && b.type === 'tool_use') st.steps++;
    }
    // 输出 token 按 message.id 去重：claude 的 transcript 会把同一次 API
    // 调用的 thinking/tool_use 拆成多行，每行重复携带同一份 usage。
    // 没有 id 的 usage（mcode/codex 的整轮 usage 事件）每轮只出现一次。
    if (msg.usage) {
      const mid = msg.id || '';
      if (!mid || !st.lastSeen[mid]) {
        if (mid) st.lastSeen[mid] = true;
        st.lastOut += Number(msg.usage.output_tokens) || 0;
      }
    }
  } else if (ev.kind === 'stream' && ev.data && ev.data.type === 'result') {
    // LLM 耗时 = result.duration_api_ms（API 时间）；
    // 工具耗时 ≈ duration_ms - duration_api_ms（含少量进程开销的近似值）
    const total = ev.data.duration_ms || 0;
    const api = ev.data.duration_api_ms || 0;
    st.llmMs += api;
    st.toolMs += Math.max(0, total - api);
    st.lastLlmMs += api;
  }
  // 无 result 事件的会话（如 claude jsonl 重放的历史）退化为时间差估算：
  // assistant 前的间隙 ≈ LLM 耗时（上一事件到本条消息落定 = 首字延迟 +
  // 生成时间），tool_result 前的间隙 ≈ 工具耗时。单段封顶 2 分钟，避免
  // 权限确认等待等长停顿把估算打爆。
  if (ev.kind === 'stream' && ev.data && ts && st.prevTs) {
    const gap = Math.min(Math.max(0, ts - st.prevTs), 120000);
    if (ev.data.type === 'assistant') {
      st.llmEstMs += gap;
      st.lastLlmEstMs += gap;
    } else if (ev.data.type === 'user') {
      st.toolEstMs += gap;
    }
  }
  if (ts) st.prevTs = ts;
}

function fmtDuration(ms) {
  if (ms < 1000) return '<1 秒';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m} 分 ${s % 60} 秒` : `${m} 分钟`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h} 小时 ${m % 60} 分` : `${h} 小时`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d} 天 ${h % 24} 小时` : `${d} 天`;
}

function updateStatsUI() {
  const el = $('#session-stats');
  if (!el) return;
  const st = state.stats;
  if (!st || !st.turns) {
    el.textContent = '';
    return;
  }
  let out = `${st.turns} 轮对话 · ${st.steps} 步执行`;
  // 有 result 事件用精确值，否则用相邻事件时间差的估算值
  const exact = st.llmMs || st.toolMs;
  const llm = exact ? st.llmMs : st.llmEstMs;
  const tool = exact ? st.toolMs : st.toolEstMs;
  if (llm || tool) {
    out += `（LLM ${fmtDuration(llm)} · 工具 ${fmtDuration(tool)}${exact ? '' : '，估算'}）`;
  }
  const dur = st.lastTs > st.firstTs ? fmtDuration(st.lastTs - st.firstTs) : '—';
  el.textContent = `${out} · 累计 ${dur}`;
  // 最近一轮的输出速度 = 该轮 output_tokens ÷ LLM 时间。
  // 分母是「API 时间」：工具执行不含在内，但含每步的首字延迟（预填 + 首
  // token 往返），所以它是端到端有效吞吐，略低于纯解码速度。精确值取
  // result.duration_api_ms；回放里没有 result 就退回相邻事件间隙的估算
  // （前缀 ~ 标明）。没有 usage 的引擎（opencode 的流事件不带 usage）不显示。
  const lastMs = st.lastLlmMs || st.lastLlmEstMs || 0;
  if (st.lastOut > 0 && lastMs > 0) {
    const tps = st.lastOut / (lastMs / 1000);
    el.textContent += ` · 最近一轮 ${st.lastLlmMs ? '' : '~'}${tps.toFixed(1)} tok/s`;
  }
}

// 会话里「最后一条用户输入在窗口里的位置」现在由服务端决定：replayWindowStart
// 会把 SSE 回放窗口向前扩到最近一条 user 输入（data.text 非空），前端整窗渲染，
// 所以顶部悬浮条钉的那条输入必然在窗口里。判据与服务端 isUserTextEvent 一致：
// kind:"user" 且 data.text 非空（tool_result / peer 走 kind:"stream"，不算）。
// A2A 入站消息也落在 kind:"user" 上，但服务端 isUserTextEvent 排除 source==="a2a"，
// 否则悬浮条会指向一条 peer 消息。

// Render the replay window (called on replay_end). The server already trimmed
// it to the latest page extended back to the last user prompt, so render all
// of it; older events page in through loadMoreHistory.
// The replay hot window can be huge (main agent: history_rounds=100 can buffer
// thousands of events). Rendering the whole buffer synchronously freezes the
// main thread — measured 11.8s for 6k events, which is Chrome's "page not
// responding" territory on slower machines. Render only the newest page,
// extended back to the last real user prompt (pinned-prompt target), and let
// "加载更多" page the rest in from the already-buffered events.
//
// Mirrors the server's isUserTextEvent predicate: kind=user, non-empty text,
// not an A2A peer message.
function initialHistoryRenderStart(buf) {
  if (!buf || !buf.length) return 0;
  let start = Math.max(0, buf.length - HISTORY_PAGE);
  for (let i = buf.length - 1; i >= 0; i--) {
    const ev = buf[i];
    const d = ev && ev.data;
    if (ev && ev.kind === 'user' && d && d.text && d.source !== 'a2a') {
      if (i < start) start = i;
      break;
    }
  }
  return start;
}

function flushHistory(endData) {
  // EventSource auto-reconnect replays history again with fresh seqs; the
  // replayed events are dropped by seenSeq dedup, and the duplicate marker
  // must not re-render the buffer.
  if (!state.replaying) return;
  state.replaying = false;
  if (endData && typeof endData.start === 'number') state.histBase = endData.start;
  const box = $('#messages');
  // Optimistic bubbles sent while history was loading belong at the end.
  const optimistic = [...box.querySelectorAll('.msg-optimistic')];
  const buf = state.historyBuf;
  const renderFrom = initialHistoryRenderStart(buf);
  state.histRenderedFrom = renderFrom;
  // 历史渲染期间旧 status 事件不得触发副作用（旧 turn_end 会把待发送消息
  // 在轮次仍在跑时误提交；见 renderEvent 的 status 分支）。
  state.renderingHistory = true;
  try {
    for (let i = renderFrom; i < buf.length; i++) {
      safeRenderEvent(buf[i], box);
    }
  } finally {
    state.renderingHistory = false;
  }
  // 只回填仍在文档里的乐观气泡：新任务流程（nsSend）里回放已含本条 user
  // 事件，renderEvent 会摘掉已对账的乐观气泡，这里不能把摘掉的又接回来
  //（否则 prompt 显示两次，切走再切回才恢复一条）。
  for (const node of optimistic) if (node.isConnected) box.appendChild(node);
  if (typeof agentFoldNow === 'function') agentFoldNow(); // Personal Agent：回放里的 worker 回报折成组
  // 回放事件只渲染了最新一页，但任务面板要覆盖已加载的历史——从缓冲区全量重折。
  taskFoldAll();
  syncTaskPanel();
  // 切走期间本轮已结束的会话：回放里的旧 turn_end 被上面挡住，在这里按
  // 最新状态补交该会话的待发送消息。
  if (state.current && pendingItems(state.current.id).length && !isRunning()) flushPending();
  state.nearBottom = true;
  scrollBottom();
  updateLoadMoreBtn();
  updateStatsUI();
  refreshPinnedPrompt();
  if (typeof agentUnreadOnHistoryFlushed === 'function') agentUnreadOnHistoryFlushed();
}

// Prepend the previous page of buffered history, keeping the viewport anchored
// on the message the user was looking at.
function renderPrevHistoryPage() {
  if (state.histRenderedFrom <= 0) return;
  const box = $('#messages');
  const from = Math.max(0, state.histRenderedFrom - HISTORY_PAGE);
  const frag = document.createDocumentFragment();
  state.renderingHistory = true;
  try {
    for (let i = from; i < state.histRenderedFrom; i++) {
      safeRenderEvent(state.historyBuf[i], frag);
    }
  } finally {
    state.renderingHistory = false;
  }
  state.histRenderedFrom = from;
  const prevHeight = box.scrollHeight;
  const wrap = $('#load-more-wrap');
  box.insertBefore(frag, wrap ? wrap.nextSibling : box.firstChild);
  // 前插页的最后一组与已有第一组相邻时并成一组，保留已有组的展开状态。
  if (typeof mergeAdjacentInfoflowGroups === 'function') mergeAdjacentInfoflowGroups(box);
  if (typeof agentFoldNow === 'function') agentFoldNow(); // 先折叠再量高度，视口锚点才不会被折叠挪走
  box.scrollTop += box.scrollHeight - prevHeight;
  updateLoadMoreBtn();
  if (typeof agentUnreadOnDomChanged === 'function') agentUnreadOnDomChanged();
}

// 轨迹、手工翻页和检索跳转可能同时返回。仅补当前缓冲左侧
// 尚缺的连续区间，保持已渲染首条的绝对下标与滚动位置不变。
function prependHistory(events, from) {
  const count = state.histBase - from;
  if (count <= 0 || count > events.length) return;
  state.historyBuf = events.slice(0, count).concat(state.historyBuf);
  state.histBase = from;
  state.histRenderedFrom += count;
  trajReset(true);
  if (typeof trajActive === 'function' && trajActive()) trajOnEvent();
  taskFoldAll();
  syncTaskPanel();
}

// Load the next older page: render what is already buffered, or fetch it from
// the server when the buffer's front is exhausted.
async function loadMoreHistory() {
  if (state.histBase + state.histRenderedFrom <= 0) return;
  if (state.histRenderedFrom > 0) {
    renderPrevHistoryPage();
    return;
  }
  if (state.histBase <= 0 || state.loadingMore || !state.current) return;
  state.loadingMore = true;
  updateLoadMoreBtn(); // 显示「加载中…」并禁用
  const sid = state.current.id, generation = state.historyGeneration, before = state.histBase;
  const current = () => state.current && state.current.id === sid && generation === state.historyGeneration;
  try {
    const res = await api(`/api/sessions/${sid}/history?before=${before}&limit=${HISTORY_PAGE}`);
    if (!current()) return;
    const evs = (res && res.events) || [];
    if (evs.length) {
      prependHistory(evs, typeof res.from === 'number' ? res.from : Math.max(0, before - evs.length));
    } else if (before === state.histBase) {
      state.histBase = 0;
    }
  } catch (e) {
    if (!current()) return;
    setErrorBanner('加载更早的历史失败：' + (e && e.message ? e.message : e), { warning: true });
  } finally {
    if (current()) state.loadingMore = false;
  }
  if (state.histRenderedFrom > 0) renderPrevHistoryPage();
  else updateLoadMoreBtn();
}

// The pill button pinned at the top of the message list while older events
// remain (unrendered in the buffer, or not yet fetched from the server).
function updateLoadMoreBtn() {
  const remaining = state.histBase + state.histRenderedFrom;
  let wrap = $('#load-more-wrap');
  if (remaining <= 0) {
    if (wrap) wrap.classList.add('hidden');
    return;
  }
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.id = 'load-more-wrap';
    const btn = document.createElement('button');
    btn.className = 'load-more-btn';
    btn.onclick = loadMoreHistory;
    wrap.appendChild(btn);
    const box = $('#messages');
    box.insertBefore(wrap, box.firstChild);
  }
  const btn = wrap.firstChild;
  if (state.loadingMore) {
    btn.disabled = true;
    btn.textContent = '加载中…';
  } else {
    btn.disabled = false;
    btn.textContent = `加载更多（还有 ${remaining} 条）`;
  }
  wrap.classList.remove('hidden');
}

// ---------- 主 Agent 历史全文检索（本地 FTS5 索引） ----------
// 这是展示层的只读入口：索引由服务端在后台维护，检索结果带
// role / round / 时间 / snippet。点一条结果会把对话翻到该事件附近——
// 需要先把更早的历史从 /history 按页取回来（与「加载更多」同一条路径）。

function historyFormQuery(sid, q, role, sinceMs, untilMs, limit) {
  const params = new URLSearchParams();
  params.set('q', q || '');
  params.set('session', sid || '');
  params.set('limit', String(limit || 20));
  if (role && role !== 'all') params.set('role', role);
  if (sinceMs) params.set('since', String(sinceMs));
  if (untilMs) params.set('until', String(untilMs));
  return params.toString();
}

// 日期输入按本地时区解释：起点当天 00:00:00，终点当天 23:59:59.999。
function hsDateMs(value, endOfDay) {
  if (!value) return 0;
  const s = value + (endOfDay ? 'T23:59:59.999' : 'T00:00:00');
  const ms = new Date(s).getTime();
  return Number.isNaN(ms) ? 0 : ms;
}

function fmtIndexBytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / (1024 * 1024)).toFixed(1) + ' MB';
}

function openHistorySearch() {
  const s = state.current;
  if (!s || !s.main_agent) return;
  $('#hs-query').value = '';
  $('#hs-role').value = 'all';
  $('#hs-since').value = '';
  $('#hs-until').value = '';
  $('#hs-results').innerHTML = '';
  $('#hs-status').textContent = '';
  $('#modal-history-search').classList.remove('hidden');
  setTimeout(() => $('#hs-query').focus(), 0);
}

async function runHistorySearch() {
  const s = state.current;
  if (!s || !s.main_agent) return;
  const q = ($('#hs-query').value || '').trim();
  if (!q) return;
  const btn = $('#hs-search');
  btn.disabled = true;
  $('#hs-status').textContent = '检索中…（首次会在后台建索引）';
  $('#hs-results').innerHTML = '';
  try {
    const query = historyFormQuery(
      s.id, q, $('#hs-role').value,
      hsDateMs($('#hs-since').value, false),
      hsDateMs($('#hs-until').value, true),
      30
    );
    const res = await api(`/api/history-search?${query}`);
    renderHistoryHits(res);
  } catch (e) {
    $('#hs-status').textContent = '检索失败：' + (e && e.message ? e.message : e);
  } finally {
    btn.disabled = false;
  }
}

function renderHistoryHits(res) {
  const box = $('#hs-results');
  box.innerHTML = '';
  const hits = (res && res.hits) || [];
  const idx = (res && res.index) || {};
  const parts = [];
  parts.push(`命中 ${hits.length} 条${res && res.truncated ? '（已截断，缩小范围可看全）' : ''}`);
  if (typeof idx.docs === 'number') parts.push(`索引 ${idx.docs} 条 / ${fmtIndexBytes(idx.size_bytes)}`);
  parts.push(`查询 ${(res && res.elapsed_ms) || 0}ms`);
  if (res && res.indexing) parts.push('索引更新中…');
  $('#hs-status').textContent = parts.join(' · ');
  if (!hits.length) {
    box.innerHTML = '<div class="hs-empty">没有匹配的历史。换个关键词，或放宽角色/时间筛选。</div>';
    return;
  }
  const roleLabels = { user: '用户', assistant: '助手', tool: '工具', peer: 'Peer' };
  for (const h of hits) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'hs-hit';
    const role = roleLabels[h.role] || h.role || '?';
    const tool = h.tool ? ' · ' + escapeHtml(h.tool) : '';
    const where = h.session_id === state.current.id ? '' : `<span class="hs-session">${escapeHtml(h.session_name || h.session_id)}</span>`;
    row.innerHTML = `<div class="hs-hit-meta">` +
      `<span class="hs-role hs-role-${escapeHtml(h.role || '')}">${escapeHtml(role)}${tool}</span>` +
      `<span class="hs-round">第 ${Number(h.round) || 0} 轮</span>` +
      `<span class="hs-time">${escapeHtml(h.time || '')}</span>${where}</div>` +
      `<div class="hs-snippet">${h.snippet || ''}</div>`;
    row.onclick = () => historyJumpToHit(h);
    box.appendChild(row);
  }
}

// 等回放结束（切到别的会话时 openSession 会重新连 SSE）。
async function historyWaitReplay(sid, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 15000);
  while (Date.now() < deadline) {
    if (!state.current || state.current.id !== sid) return false;
    if (!state.replaying) return true;
    await new Promise((r) => setTimeout(r, 120));
  }
  return false;
}

// 把历史加载到 targetIndex 已经被渲染出来为止。翻页走与「加载更多」相同的
// /history?before= 接口，只在检索跳转时按需调用，不影响默认冷热分层。
async function historyLoadUntil(targetIndex) {
  if (!state.current || typeof targetIndex !== 'number') return false;
  const sid = state.current.id, generation = state.historyGeneration;
  let guard = 0;
  // Each fetch pulls 500 events (the server's per-page cap) while rendering
  // still walks one 50-event page at a time. The guard is deliberately
  // generous: a main-agent hit can be thousands of events behind the hot
  // window, and a jump to it must survive the full walk.
  while (guard++ < 600) {
    if (!state.current || state.current.id !== sid || generation !== state.historyGeneration) return false;
    const renderedStart = state.histBase + state.histRenderedFrom;
    if (renderedStart <= targetIndex) return true;
    if (state.histRenderedFrom > 0) {
      renderPrevHistoryPage();
      // A search hit can be thousands of events behind the initial page. Yield
      // between pages so jumping across the buffered hot window cannot block
      // the main thread for seconds (same failure mode as rendering the whole
      // replay window synchronously).
      await new Promise((resolve) => setTimeout(resolve, 0));
      continue;
    }
    if (state.histBase <= 0) return false;
    const before = state.histBase;
    const res = await api(`/api/sessions/${sid}/history?before=${before}&limit=500`);
    if (!state.current || state.current.id !== sid || generation !== state.historyGeneration) return false;
    const evs = (res && res.events) || [];
    if (!evs.length) {
      if (state.histBase === before) state.histBase = 0;
      return false;
    }
    prependHistory(evs, typeof res.from === 'number' ? res.from : Math.max(0, before - evs.length));
    renderPrevHistoryPage();
  }
  return false;
}

// 命中事件可能对应工具卡而不是独立消息；按事件时间找最近的已渲染消息。
function historyFlashNearest(ts) {
  const box = $('#messages');
  const msgs = [...box.querySelectorAll('.msg')];
  if (!msgs.length) return;
  let best = null;
  let bestDelta = Infinity;
  const target = Number(ts) || 0;
  for (const m of msgs) {
    const v = Number(m.dataset.ts || 0);
    if (!v) continue;
    const d = Math.abs(v - target);
    if (d < bestDelta) { best = m; bestDelta = d; }
  }
  if (!best) best = msgs[msgs.length - 1];
  best.classList.add('msg-hit-flash');
  best.scrollIntoView({ behavior: 'smooth', block: 'center' });
  setTimeout(() => best.classList.remove('msg-hit-flash'), 2200);
}

async function historyJumpToHit(h) {
  $('#modal-history-search').classList.add('hidden');
  let sid = state.current && state.current.id;
  if (!state.current || state.current.id !== h.session_id) {
    try {
      await openSession(h.session_id);
      sid = h.session_id;
    } catch (e) {
      setErrorBanner('打开会话失败：' + (e && e.message ? e.message : e), { warning: true });
      return;
    }
  }
  // openSession 会把 replaying 置 true；等回放落地再翻页。
  if (!(await historyWaitReplay(sid, 15000))) {
    setErrorBanner('历史回放超时，未能定位检索结果', { warning: true });
    return;
  }
  if (!(await historyLoadUntil(Number(h.event_index)))) {
    setErrorBanner('加载到该条历史失败（可能已被回滚或删除）', { warning: true });
    return;
  }
  historyFlashNearest(h.ts);
}

// 运行态徽标带一个「已等待 mm:ss」。模型在大上下文上要很久才吐第一个 token
// （实测某会话 prompt ≈65 万 token，首 token 60–300 秒），这段静默期里只有一个
// 静止的「● 运行中」，跟卡死看不出区别——计时器让「在等模型」变得可读。
let turnTick = null;
let turnStartedAt = 0;
function fmtWait(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? s + 's' : Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}
function paintTurnTick() {
  const badge = $('#status-badge');
  if (badge && turnStartedAt) badge.textContent = '● 运行中 · ' + fmtWait(Date.now() - turnStartedAt);
}
function startTurnTick() {
  if (!turnStartedAt) turnStartedAt = Date.now();
  if (turnTick) return;
  turnTick = setInterval(paintTurnTick, 1000);
  paintTurnTick();
}
function stopTurnTick() {
  if (turnTick) { clearInterval(turnTick); turnTick = null; }
  turnStartedAt = 0;
}

function updateStatusUI(st) {
  const badge = $('#status-badge');
  const stopBtn = $('#btn-stop');
  const hint = $('#queue-hint');
  const spinner = $('#composer-spinner');
  // Keep state.current.status in sync so isRunning() reflects the latest SSE
  // status event immediately (refreshCurrentStatus overwrites it async later).
  if (state.current) {
    state.current.status = { running: !!(st && st.running), queued: (st && st.queued) || 0 };
  }
  // Grey out rewind buttons while a turn is in flight (the API also 409s).
  document.body.classList.toggle('session-running', !!(st && st.running));
  if (st.running) {
    startTurnTick();
    badge.className = 'status-badge running';
    stopBtn.classList.remove('hidden');
    if (spinner) spinner.classList.remove('hidden');
  } else {
    stopTurnTick();
    badge.textContent = '';
    badge.className = 'status-badge';
    stopBtn.classList.add('hidden');
    if (spinner) spinner.classList.add('hidden');
  }
  hint.textContent = st.queued > 0 ? `队列中还有 ${st.queued} 条消息` : '';
}

// ---------- pinned prompt（钉住最后一条输入） ----------
// 悬浮条状态全派生、零持久化：内容 = 最后一条 .msg-user 的 textContent；显隐
// = 本端 IntersectionObserver；展开/折叠 = 本端内存瞬态（切会话/新消息即重置）。
// 单一幂等入口 refreshPinnedPrompt() 处理任何时序（回放/重连/多端乱序）。
const pinnedPrompt = {
  observer: null,
  target: null,
  expanded: false,
  fadeTimer: null,
};

// 幂等重算：摘旧 observer → 取最后一条 .msg-user → 无则隐藏，有则更新文本并
// 复位折叠/滚动/渐隐后重挂。任何调用点重复调用都安全。
function refreshPinnedPrompt() {
  if (pinnedPrompt.observer) {
    pinnedPrompt.observer.disconnect();
    pinnedPrompt.observer = null;
  }
  const pp = $('#pinned-prompt');
  const msgs = $('#messages');
  const text = $('#pp-text');
  if (!pp || !text) return;
  const users = msgs.querySelectorAll('.msg-user');
  if (!users.length) { hidePinnedPrompt(); return; }
  const last = users[users.length - 1];
  // 只取 .bubble 文本：rewind 按钮（「回滚」）与 role-tag（「你」+ 时间）挂在
  // .msg-user 直接子级，用整条 textContent 会把 UI 文字带进悬浮条；附件 chip
  // 文件名在 bubble 内，仍包含。看板来源的气泡只钉用户正文（.bd-body）——
  // 头部标题/状态/元信息是卡片上下文，不是用户输入。
  let src = last.querySelector('.bd-body') || last.querySelector('.bubble');
  if (!src) {
    const clone = last.cloneNode(true);
    clone.querySelectorAll('.role-tag, .msg-time, .rewind-btn').forEach((n) => n.remove());
    src = clone;
  }
  text.textContent = src.textContent || '';
  // 换钉一律复位折叠态 + 正文滚动 + 渐隐
  pinnedPrompt.expanded = false;
  pp.classList.remove('expanded');
  text.scrollTop = 0;
  const fade = pp.querySelector('.pp-fade');
  if (fade) fade.classList.add('hidden');
  renderIcons(pp);
  updatePpExpandBtn();
  // 先把目标就位再同步显隐：判定不看 observer 回调，直接按实时几何位置算。
  pinnedPrompt.target = last;
  const io = new IntersectionObserver(() => {
    // observer 只当触发源（进入/离开视口、布局变化），判定一律走实时几何值。
    syncPinnedVisibility();
  }, { root: msgs, threshold: 0 });
  io.observe(last);
  pinnedPrompt.observer = io;
  syncPinnedVisibility();
}

// 悬浮条显隐的唯一判定：最后一条用户输入**完全滚出消息区顶部**才显示；
// 仍可见、部分可见、或在视口下方一律隐藏。
//
// 为什么不能只靠 IntersectionObserver：它只在「相交比例跨过阈值」时回调。
// 从长回复底部一下拖到顶部（去点「加载更多」时最常见的动作）时，目标会从
// 视口上方直接跳到视口下方，两次都不相交、比例恒为 0，observer **一次都不
// 会回调**，悬浮条就停在 show 状态，正好盖住顶部的「加载更多」胶囊（按钮点
// 不到，见用户反馈）。所以滚动监听额外按 rAF 节流调本函数兜底。
function syncPinnedVisibility() {
  const pp = $('#pinned-prompt');
  if (!pp) return;
  const target = pinnedPrompt.target;
  const usable = !!(target && target.isConnected);
  if (target && !usable) pinnedPrompt.target = null; // 节点已被移除，等下一次 refresh 重钉
  let want = false;
  if (usable) {
    // gate：切轨迹 tab 或 #chat-view 被隐藏时一律不显示
    const mw = $('#msg-wrap');
    const cv = $('#chat-view');
    if (mw && mw.offsetParent !== null && cv && cv.offsetParent !== null) {
      const tr = target.getBoundingClientRect();
      const br = $('#messages').getBoundingClientRect();
      want = tr.bottom <= br.top;
    }
  }
  const shown = pp.classList.contains('shown');
  if (want && !shown) showPinnedPrompt();
  else if (!want && shown) hidePinnedPrompt(false);
}

function hidePinnedPrompt(disconnect) {
  const pp = $('#pinned-prompt');
  if (!pp) return;
  if (disconnect !== false && pinnedPrompt.observer) {
    pinnedPrompt.observer.disconnect();
    pinnedPrompt.observer = null;
  }
  // 目标只在真正断开（切会话 / DOM 重建）时清空。纯显隐切换必须保留目标：
  // 否则滚回去再滚下来时 syncPinnedVisibility 没有几何目标，悬浮条再也出不
  // 来，jumpToPinned 也无处可跳。
  if (disconnect !== false) pinnedPrompt.target = null;
  if (pinnedPrompt.expanded) {
    pinnedPrompt.expanded = false;
    pp.classList.remove('expanded');
    const text = $('#pp-text');
    if (text) text.scrollTop = 0;
    const fade = pp.querySelector('.pp-fade');
    if (fade) fade.classList.add('hidden');
    renderIcons(pp);
    updatePpExpandBtn();
  }
  pp.classList.remove('shown');
  clearTimeout(pinnedPrompt.fadeTimer);
  pinnedPrompt.fadeTimer = setTimeout(() => pp.classList.add('hidden'), 180);
}

function showPinnedPrompt() {
  const pp = $('#pinned-prompt');
  if (!pp) return;
  // 取消 hide 的延时 hidden：滚回（hide 180ms 后加 hidden）又立即滚出（show）
  // 时，若不清定时器，hidden 会在 show 之后补上，悬浮条再也看不见。
  clearTimeout(pinnedPrompt.fadeTimer);
  pp.classList.remove('hidden');
  void pp.offsetHeight;
  pp.classList.add('shown');
  // 刷新时若悬浮条处于 display:none 无法测量溢出，展开按钮判定会漏；现身时校正。
  updatePpExpandBtn();
}

// 折叠态下正文是否超过 2 行截断（决定展开按钮显隐）：
// line-clamp 只裁剪显示，scrollHeight 仍是全文高 → scrollHeight > clientHeight 即溢出。
// 只在可布局时有效（.hidden 的 display:none 下两者都算 0），showPinnedPrompt 会再校正。
function updatePpExpandBtn() {
  const btn = $('#pp-expand');
  const text = $('#pp-text');
  if (!btn || !text) return;
  const overflow = text.scrollHeight - text.clientHeight > 1;
  btn.classList.toggle('hidden', !overflow);
}

$('#pp-expand').addEventListener('click', (e) => {
  e.stopPropagation();
  const pp = $('#pinned-prompt');
  const text = $('#pp-text');
  const fade = pp.querySelector('.pp-fade');
  const expand = pp.querySelector('.pp-expand i');
  pinnedPrompt.expanded = !pinnedPrompt.expanded;
  pp.classList.toggle('expanded', pinnedPrompt.expanded);
  if (expand) {
    expand.dataset.lucide = pinnedPrompt.expanded ? 'chevron-up' : 'chevron-down';
    renderIcons(pp);
  }
  if (pinnedPrompt.expanded) {
    // 展开后立即按当前滚动位置校正遮罩（短文本不可滚时遮罩应隐藏，等 scroll 事件会漏）
    updatePpFade();
  } else {
    if (fade) fade.classList.add('hidden');
    if (text) text.scrollTop = 0;
    // 折叠后重新按溢出状态校正按钮显隐（收起只可能在内容溢出时发生，一般无变化）
    updatePpExpandBtn();
  }
});

// 渐隐遮罩显隐的唯一判定：正文可滚且未滚到底时显示。
// 展开、滚动、换钉都会经此校正，避免"内容不可滚但遮罩残留"。
function updatePpFade() {
  const text = $('#pp-text');
  const pp = $('#pinned-prompt');
  if (!text || !pp) return;
  const fade = pp.querySelector('.pp-fade');
  if (!fade) return;
  const canScroll = text.scrollHeight > text.clientHeight;
  const atBottom = text.scrollTop + text.clientHeight >= text.scrollHeight - 4;
  fade.classList.toggle('hidden', !canScroll || atBottom);
}

$('#pp-text').addEventListener('scroll', () => {
  updatePpFade();
});

$('#pp-text').addEventListener('click', (e) => {
  e.stopPropagation();
  if (pinnedPrompt.expanded) return;
  jumpToPinned();
});

function jumpToPinned() {
  if (pinnedPrompt.target && pinnedPrompt.target.isConnected) {
    pinnedPrompt.target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

// ---------- event rendering ----------
function scrollBottom() {
  const box = $('#messages');
  if (state.nearBottom) box.scrollTop = box.scrollHeight;
}
let pinScrollRaf = 0;
$('#messages').addEventListener('scroll', () => {
  const box = $('#messages');
  state.nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  if (typeof agentUnreadOnScroll === 'function') agentUnreadOnScroll();
  // 跳跃滚动（拖滚动条到顶部/Home）不会触发 observer 回调，显隐必须按几何
  // 位置自己重算；rAF 节流保证每帧最多一次 getBoundingClientRect。
  if (pinnedPrompt.target && !pinScrollRaf) {
    pinScrollRaf = requestAnimationFrame(() => {
      pinScrollRaf = 0;
      syncPinnedVisibility();
    });
  }
});

// 入站 peer 气泡的来源信息（发件人 / 时间 / 通道 / 发送会话 id），Personal Agent
// 的回报折叠按它分组去重、按 session id 解析 worker。
let peerNeedsTimer = 0;
function markPeerMsg(bubble, from, ts, via, sid) {
  const msg = bubble && bubble.parentElement;
  if (!msg) return;
  msg.dataset.peerFrom = from || '';
  msg.dataset.peerTs = ts || '';
  msg.dataset.peerVia = via;
  msg.dataset.peerSid = sid || '';
  // 新回报往往伴随卡片状态变化（待人工 / 待验收）：主动补拉一次「需要你」，
  // 不等 5s 轮询；回放 / 历史不触发。
  if (via === 'a2a' && !state.replaying && !state.renderingHistory
      && typeof agentModeOn === 'function' && agentModeOn()) {
    clearTimeout(peerNeedsTimer);
    peerNeedsTimer = setTimeout(() => {
      peerNeedsTimer = 0;
      if (typeof agentRefreshNeeds === 'function') agentRefreshNeeds();
    }, 250);
  }
}

function addMsg(cls, roleTag, box, ts) {
  box = box || $('#messages');
  const div = document.createElement('div');
  div.className = `msg ${cls}`;
  // Keep the event timestamp on the node: the history search "jump to hit"
  // path locates the nearest rendered message by time (one event index can
  // span several bubbles, and tool cards attach to a message).
  if (ts) {
    const ms = new Date(ts).getTime();
    if (!Number.isNaN(ms)) div.dataset.ts = String(ms);
  }
  const timeStr = ts ? formatMsgTime(ts) : '';
  const timeHTML = timeStr ? `<span class="msg-time">${timeStr}</span>` : '';
  div.innerHTML = `<div class="role-tag">${roleTag}${timeHTML}</div><div class="bubble"></div>`;
  box.appendChild(div);
  return div.querySelector('.bubble');
}

// ---------- rewind (file checkpoint + conversation truncation) ----------
// Each user message whose event carries data.checkpoint gets a ⏪ button.
// Clicking confirms, then POST /rewind: the CLI restores files, the server
// truncates both claude's jsonl and our event log, and broadcasts a `rewind`
// event. Live clients truncate their UI; the initiator also refills the
// composer with the rolled-back message text.

function addRewindBtn(msgDiv) {
  if (msgDiv.querySelector('.rewind-btn')) return;
  const btn = document.createElement('button');
  btn.className = 'rewind-btn';
  btn.type = 'button';
  btn.title = '回滚到这条消息之前';
  btn.innerHTML = '<i data-lucide="rotate-ccw"></i><span>回滚</span>';
  btn.onclick = (e) => {
    e.stopPropagation();
    if (document.body.classList.contains('session-running')) return;
    openRewindModal(msgDiv);
  };
  msgDiv.appendChild(btn);
  renderIcons(btn);
}

// Live checkpoint event → attach a button to the most recently rendered user
// message (the turn that just ended). Safe because the next user message can't
// be enqueued until this turn's cleanup (incl. this broadcast) finishes.
function attachCheckpointToLastUser(checkpoint) {
  if (!checkpoint) return;
  // 如流 IM 气泡也带 .msg-user（为了 pinned prompt），但它不是本机发起、
  // 没有 checkpoint 的回合，回滚按钮只能挂到真正的用户输入上。
  const msgs = $('#messages').querySelectorAll('.msg-user:not(.msg-infoflow-im)');
  if (!msgs.length) return;
  const last = msgs[msgs.length - 1];
  if (last.dataset.checkpoint) return; // already rewound-able
  last.dataset.checkpoint = checkpoint;
  addRewindBtn(last);
}

function appendRewindMarker(box, checkpoint, detail) {
  const marker = document.createElement('div');
  marker.className = 'rewind-marker';
  if (checkpoint) marker.dataset.checkpoint = checkpoint;
  marker.innerHTML = '<span class="rm-icon">⏪</span><span class="rm-text"></span>';
  marker.querySelector('.rm-text').textContent = '已回滚到此处' + (detail ? ' · ' + detail : '');
  box.appendChild(marker);
}

// Apply a rewind to the live UI: drop the target user message and everything
// after it (DOM + historyBuf), re-project the trajectory, render a marker, and
// optionally refill the composer (only the initiating client passes refill).
// Idempotent on the checkpoint uuid.
function applyRewindInUI(ev, refill) {
  const d = (ev && ev.data) || {};
  const checkpoint = d.checkpoint;
  if (!checkpoint) return;
  // 回滚会作废 Session Goal（服务端 handleRewind 里 InvalidateGoal）：被回滚掉的
  // 正是目标在追的那部分工作。这里同步清掉本地那份，否则目标条会继续显示一条
  // 服务端已经删掉的目标。放在这里而不是提交按钮里，是因为 SSE 转发给别的客户端
  // 也走这个函数——那一端同样需要清。回读服务端而不是就地改，尽量别让两端分叉。
  if (state.current) {
    api(`/api/sessions/${state.current.id}`)
      .then(applySession)
      .catch(() => {});
  }
  const box = $('#messages');
  if (box.querySelector(`.rewind-marker[data-checkpoint="${checkpoint}"]`)) {
    if (refill && d.draft_text) setDraftText(d.draft_text);
    return;
  }
  state.historyGeneration++;
  state.loadingMore = false;
  // DOM: remove the target user message and all following siblings.
  const target = box.querySelector(`.msg-user[data-checkpoint="${checkpoint}"]`);
  if (target) {
    let node = target;
    while (node) {
      const next = node.nextElementSibling;
      teardownArtifactsIn(node); // 被回滚掉的消息里可能有已渲染的 HTML/Mermaid
      node.remove();
      node = next;
    }
  }
  // Model: truncate historyBuf at the target user event, then make the rewind
  // event the new tail so reconnect replay would match.
  const buf = state.historyBuf;
  let cutAt = buf.length;
  for (let i = 0; i < buf.length; i++) {
    const e = buf[i];
    if (e.kind === 'user' && e.data && e.data.checkpoint === checkpoint) { cutAt = i; break; }
  }
  buf.splice(cutAt);
  buf.push(ev);
  if (state.histRenderedFrom > buf.length) state.histRenderedFrom = buf.length;
  trajReset();
  trajSync();
  if (trajActive()) trajRender();
  // 任务面板状态折叠自 historyBuf，截断后全量重折（被回滚的 Task* 调用随之消失）
  taskFoldAll();
  syncTaskPanel();
  appendRewindMarker(box, checkpoint, d.detail);
  box.querySelectorAll('.msg-optimistic').forEach((n) => n.remove());
  state.nearBottom = true;
  scrollBottom();
  updateLoadMoreBtn();
  // Recompute stats from the truncated buffer.
  state.stats = freshStats();
  for (const e of buf) trackStats(e);
  updateStatsUI();
  if (refill && d.draft_text) setDraftText(d.draft_text);
  refreshPinnedPrompt();
  if (typeof agentUnreadOnDomChanged === 'function') agentUnreadOnDomChanged();
}

function setDraftText(text) {
  if (!state.current) return;
  input.value = text;
  draft().text = text;
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 180) + 'px';
  renderInputMirror(); // 高度定案后再镜像（见 renderInputMirror）
  input.focus();
}

let rewindTarget = null; // {checkpoint, text} for the in-flight confirm modal
function openRewindModal(msgDiv) {
  const bubble = msgDiv.querySelector('.bubble');
  rewindTarget = {
    checkpoint: msgDiv.dataset.checkpoint,
    text: (bubble && bubble.textContent) || '',
  };
  const firstLine = (rewindTarget.text.split('\n').map((s) => s.trim()).find(Boolean) || '').slice(0, 120);
  $('#rewind-preview').textContent = firstLine || '(空)';
  openModal('#modal-rewind');
}

$('#rewind-submit').onclick = async () => {
  if (!rewindTarget || !state.current) return;
  const btn = $('#rewind-submit');
  const orig = btn.textContent;
  btn.disabled = true;
  btn.textContent = '回滚中…';
  try {
    const res = await api(`/api/sessions/${state.current.id}/rewind`, {
      method: 'POST',
      body: JSON.stringify({ checkpoint: rewindTarget.checkpoint }),
    });
    $('#modal-rewind').classList.add('hidden');
    // Apply locally immediately (the SSE rewind broadcast keeps other clients
    // in sync and is a no-op here thanks to idempotency).
    applyRewindInUI({ kind: 'rewind', data: {
      checkpoint: rewindTarget.checkpoint,
      detail: res.files,
      draft_text: res.draft_text,
    } }, true);
  } catch (e) {
    let msg = e.message || '回滚失败';
    if (/No file checkpoint found|not enabled|File rewinding/i.test(msg)) {
      msg = '该会话未开启文件 checkpoint（或 CLI 版本过低），无法回滚';
    }
    alert(msg);
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
    rewindTarget = null;
  }
};

function toolSummary(input) {
  if (!input || typeof input !== 'object') return '';
  // MCP render_html：摘要行别把整页 HTML 摊开成一坨 JSON
  if (typeof input.html === 'string') return `一页 HTML 文档 · ${input.html.length} 字符`;
  if (Array.isArray(input.todos)) {
    const done = input.todos.filter((t) => t && t.status === 'completed').length;
    return `${done}/${input.todos.length} 完成`;
  }
  if (input.command) return String(input.command).slice(0, 120);
  if (input.file_path) return input.file_path;
  const pathArg = typeof input.path === 'string' && input.path ? input.path : '';
  if (input.pattern) return pathArg && pathArg !== input.pattern ? `${input.pattern} · ${pathArg}` : input.pattern;
  if (pathArg) return pathArg;
  if (input.url) return input.url;
  if (input.prompt) return String(input.prompt).slice(0, 120);
  // opencode Code Mode：真正的工具调用埋在 input.code 里。摘要给「N 步 · 建卡
  // → 建会话 → 发送」，别把整段 JS 塞进折叠行（派工卡由 a2aSendInfo 另行覆盖）。
  if (typeof input.code === 'string') {
    const cm = codeModeOf('execute', input);
    if (cm) return codeModeSummary(cm.calls);
    return `Code Mode · ${input.code.split('\n').length} 行`;
  }
  // SendMessage（常驻会话间通信）：收件人 + 正文预览。summary 是模型给的
  // 5-10 词预览，优先于自己截断正文；轨迹视图也复用这条摘要。
  if (typeof input.to === 'string' && typeof input.message === 'string') {
    const preview = (typeof input.summary === 'string' && input.summary.trim())
      || input.message.trim().replace(/\s+/g, ' ').slice(0, 80);
    return `⇢ ${input.to} · ${preview}`;
  }
  // TaskCreate/TaskUpdate：任务详情看输入框上方的任务面板，摘要一行带过
  if (input.taskId != null && input.taskId !== '') return `#${input.taskId}` + (input.status ? ` → ${input.status}` : '');
  if (typeof input.subject === 'string' && input.subject) return input.subject;
  const keys = Object.keys(input);
  return keys.length ? JSON.stringify(input).slice(0, 120) : '';
}

function renderToolUse(block, box, ts, raw) {
  // 记录 Agent 工具调用的元数据：实时子代理事件只带 parent_tool_use_id，
  // 卡片标题从这里回查（回放侧由服务端在事件里直接给 d.subagent）。
  const bn = (block.name || '').toLowerCase();
  if ((bn === 'agent' || bn === 'task') && block.id && block.input) {
    state.agentToolMeta[block.id] = { title: block.input.description || '', type: block.input.subagent_type || '' };
  }
  const details = document.createElement('details');
  details.className = 'tool-block tool-running';
  const summary = document.createElement('summary');
  summary.innerHTML = `<span class="tool-status" title="执行中"></span><span class="tool-name"></span><span class="tool-summary-text"></span><span class="tool-elapsed"></span>`;
  summary.querySelector('.tool-status').textContent = '●';
  summary.querySelector('.tool-name').textContent = block.name || 'tool';
  // 出站 A2A：opencode 走 Code Mode 时工具名是 execute，调用埋在代码里，
  // a2aSendInfo 能认出来；摘要统一成「⇢ 收件人 · 预览」。
  const a2aSend = a2aSendInfo(bn, block.input);
  summary.querySelector('.tool-summary-text').textContent = a2aSend
    ? `⇢ ${a2aSend.to || '…'}${a2aSend.message ? ' · ' + cmDisplayText(a2aSend.message).trim().replace(/\s+/g, ' ').slice(0, 80) : ''}`
    : toolSummary(block.input);
  const body = document.createElement('div');
  body.className = 'tool-body';
  if (!buildToolView(block, details, body)) {
    body.textContent = JSON.stringify(block.input, null, 2);
  }
  details.append(summary, body);
  // Pi 流式工具调用：toolcall_start 阶段的占位卡（pi-tool-pending）在完整
  // tool_use 到达时就地换成真正的工具卡，位置/顺序不变、不出现两张卡。
  const prevCard = block.id && state.toolBlocks ? state.toolBlocks[block.id] : null;
  let piPending = prevCard && prevCard.classList && prevCard.classList.contains('pi-tool-pending') ? prevCard : null;
  if (!piPending && state.piStream && block.pi_stream_id && state.piStream.id === String(block.pi_stream_id)) {
    const ix = Number(block.pi_index);
    if (Number.isInteger(ix)) {
      const pb = state.piStream.blocks.find((x) => x.kind === 'tool' && x.index === ix && !x.taken && x.el && x.el.classList.contains('pi-tool-pending'));
      if (pb) piPending = pb.el;
    }
  }
  // raw：直接挂进调用方给的容器（子代理卡片体），不包消息气泡壳
  if (raw) box.appendChild(details);
  else if (piPending && piPending.isConnected) piPending.replaceWith(details);
  else wrapInMsg(details, box, ts);
  if (piPending) {
    if (state.piStream && state.piStream.blocks) {
      const st = state.piStream;
      const pb = st.blocks.find((x) => x.el === piPending);
      if (pb) {
        pb.taken = true;
        pb.done = true;
        pb.el = null;
        st.blocks = st.blocks.filter((x) => x !== pb);
      }
    }
    if (state.toolBlocks) {
      for (const k of Object.keys(state.toolBlocks)) {
        if (state.toolBlocks[k] === piPending) delete state.toolBlocks[k];
      }
    }
  }
  if (block.id) {
    state.toolBlocks[block.id] = details;
    if (state.piToolOut && state.piToolOut[block.id] && typeof applyPiToolOut === 'function') {
      applyPiToolOut(details, state.piToolOut[block.id]);
      delete state.piToolOut[block.id];
    }
    // 工具计时：tool_use 落盘即起表，每秒刷一次已用时长；tool_result 回来定格。
    const start = Date.now();
    const elapsedEl = summary.querySelector('.tool-elapsed');
    const tick = () => {
      const s = Math.max(0, Math.floor((Date.now() - start) / 1000));
      elapsedEl.textContent = s >= 60 ? `${Math.floor(s / 60)}m${s % 60}s` : `${s}s`;
    };
    tick();
    const timer = setInterval(tick, 1000);
    state.toolTimers[block.id] = { timer, start };
  }
}

// 工具 body 定制视图：bash 终端风 / read 文件头 / write 全绿 diff / edit 红绿 diff。
// bash、read 的关键信息已在 summary 行，保持折叠；write、edit 默认展开。
// 返回 true 表示 body 已被定制填充。
function buildToolView(block, details, body) {
  const input = block.input;
  const name = (block.name || '').toLowerCase();
  // MCP 的 render_html：工具名是 mcp__<server>__<tool>（stream-json 里就这个形状）。
  // 工具真被调用时 html 已经完整落定，不像正文会流式重绘，所以直接展开。
  if (/^mcp__[\w.-]+__render_html$/.test(name) && input && typeof input.html === 'string') {
    details.classList.add('tool-htmlframe');
    const pre = document.createElement('pre');
    const code = document.createElement('code');
    code.className = 'language-html';
    code.textContent = input.html; // textContent：绝不用 innerHTML，模型产物不进我们的 DOM
    pre.appendChild(code);
    const node = buildHtmlArtifactNode(pre);
    body.appendChild(node);
    if (input.html.trim()) {
      mountHtmlFrame(node);
      details.open = true;
    }
    return true;
  }
  if (name === 'todowrite' && input && Array.isArray(input.todos)) {
    details.classList.add('tool-todo');
    body.classList.add('todo-body');
    body.appendChild(buildTodoView(input.todos));
    details.open = true;
    return true;
  }
  if (/^task(create|update|list|get)$/.test(name)) {
    details.classList.add('tool-task');
    body.classList.add('task-body');
    body.appendChild(buildTaskToolView(input || {}));
    return true;
  }
  // opencode Code Mode：execute 的 input.code 里可能包着好几种 agentdeck 调用
  //（派工就是 board_list / board_create / new_session / bind / comment / update /
  // send_message 一大串）。整段 JS 摊在对话流里又长又难读，所以渲染成结构化
  // 步骤卡，原始代码收进卡尾的折叠块。单条纯 send_message 仍走下面的发件卡，
  // 保持与 claude 原生 SendMessage 一致的紫色样式和 Personal Agent 折叠规则。
  const cm = codeModeOf(name, input);
  if (cm && !(cm.calls.length === 1 && isA2ASendCall(cm.calls[0]))) {
    return buildCodeModeView(cm, details, body);
  }
  // 出站 A2A：claude 原生 SendMessage、agentdeck MCP 的 send_message
  //（mcp__agentdeck__send_message / agentdeck.send_message），或 opencode Code
  // Mode 里包在 execute 代码里的调用——都渲染成同一张「发件」卡片。
  const a2aSend = a2aSendInfo(name, input);
  if (a2aSend) {
    return buildPeerSendView(a2aSend, details, body);
  }
  if (name === 'bash' && input && typeof input.command === 'string') {
    details.classList.add('tool-bash');
    body.appendChild(buildBashView(input));
    return true;
  }
  if (name === 'read' && input && typeof (input.file_path || input.path) === 'string') {
    body.appendChild(buildReadView(input));
    return true;
  }
  if (name === 'write' && input && typeof input.content === 'string') {
    body.classList.add('edit-diff');
    body.appendChild(buildWriteView(input));
    details.open = true;
    return true;
  }
  const diff = buildEditDiff(input);
  if (diff) {
    // edit 类工具：old_string/new_string 渲染成红绿对比 diff，默认展开
    body.classList.add('edit-diff');
    body.appendChild(diff);
    details.open = true;
    return true;
  }
  return false;
}

// 收件人 chip：是本控制台托管的会话时可点击跳过去看对方怎么处理。
function buildPeerChip(to) {
  const chip = document.createElement('span');
  chip.className = 'peer-send-to';
  chip.textContent = to;
  const peer = findPeerSession(to);
  if (peer) {
    chip.classList.add('peer-send-to-link');
    chip.title = `打开会话「${peer.name}」`;
    chip.onclick = () => openSession(peer.id);
  } else {
    chip.title = `地址名 ${to}`;
  }
  return chip;
}

// 原始代码折叠块：Code Mode 的 JS 永远保留可查，但默认收起——直接摊开一大段
// `const taskCwd...` 正是用户反馈「发任务很丑」的来源。
function buildRawCodeDetails(code, label) {
  const raw = document.createElement('details');
  raw.className = 'cm-raw';
  const summary = document.createElement('summary');
  const lines = String(code || '').split('\n').length;
  summary.textContent = `${label || '查看代码'} · ${lines} 行`;
  const pre = document.createElement('pre');
  pre.className = 'cm-code';
  pre.textContent = String(code || '');
  raw.append(summary, pre);
  return raw;
}

// 派工单正文默认只露前几行：真实派工消息常带任务说明 + 路由信息 + Worker
// 规则，整段铺开会把真正的「发给谁 / 做了哪几步」压下去。点一下展开全文。
function buildCodeModeMessage(message) {
  const wrap = document.createElement('div');
  wrap.className = 'cm-msg-wrap';
  const msg = document.createElement('div');
  msg.className = 'peer-send-msg';
  // 先按可读形态渲染：解不出的 ${taskId} 显示成 …，等工具回执回来再由
  // cmApplyResult 用原始模板重新渲染成真实卡号。绝不让字面量 ${taskId}
  // 出现在正文里（用户反馈的就是这个）。
  msg.innerHTML = md(cmDisplayText(message));
  wrap.appendChild(msg);
  const lines = String(message || '').split('\n').length;
  if (String(message || '').length > 420 || lines > 6) {
    msg.classList.add('clip');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cm-msg-toggle';
    btn.textContent = `展开派工单（${lines} 行）`;
    btn.addEventListener('click', () => {
      const clipped = msg.classList.toggle('clip');
      btn.textContent = clipped ? `展开派工单（${lines} 行）` : '收起派工单';
    });
    wrap.appendChild(btn);
  }
  return wrap;
}

// opencode Code Mode 的 execute 卡：把 input.code 里的每一步 agentdeck 调用
// 摊成「看板 · 建卡 / 新建会话 / 发送消息…」的人话列表。含 send_message 时
// 保留发件卡语义（tool-peer-send + 收件人 / 正文），Personal Agent 仍会把它
// 归进 A2A 发送组；原始 JS 收进卡尾折叠块。
function buildCodeModeView(cm, details, body) {
  const calls = (cm && cm.calls) || [];
  if (!calls.length) return false;
  const send = [...calls].reverse().find(isA2ASendCall);
  const to = send ? cmArgText(send.args.to) : '';
  const message = send ? cmArgText(send.args.message) : '';
  const sendRef = send ? (cmArgText(send.args.send_id) || cmArgText(send.args.task_id)) : '';
  details.classList.add('tool-code-mode');
  body.classList.add('code-mode-body');
  // 这条 execute 里包含 A2A 发送：沿用发件卡的 class / data 字段，让
  // Personal Agent 的 A2A 发送组（agent-fold.js）仍能识别、汇总、折叠。
  if (send) {
    details.classList.add('tool-peer-send');
    details.dataset.peerSendTo = to;
    if (sendRef) details.dataset.peerSendId = sendRef;
    body.classList.add('peer-send-body');
    details.__cmMessage = message;
  }
  const head = document.createElement('div');
  head.className = 'peer-send-head cm-head';
  if (to) {
    const arrow = document.createElement('span');
    arrow.className = 'peer-send-arrow';
    arrow.textContent = '⇢';
    head.append(arrow, buildPeerChip(to));
  }
  const badge = document.createElement('span');
  badge.className = 'cm-badge';
  badge.textContent = `${calls.length} 步工具调用`;
  head.appendChild(badge);
  body.appendChild(head);
  if (message) {
    body.appendChild(buildCodeModeMessage(message));
  } else if (send) {
    const note = document.createElement('div');
    note.className = 'peer-send-note';
    note.textContent = '消息正文是运行时变量，没能静态解析出来；可展开下方代码查看。';
    body.appendChild(note);
  }
  const list = document.createElement('ol');
  list.className = 'cm-steps';
  calls.forEach((call, idx) => {
    const info = codeModeStepInfo(call);
    const li = document.createElement('li');
    li.className = 'cm-step cm-t-' + info.type;
    const n = document.createElement('span');
    n.className = 'cm-step-idx';
    n.textContent = String(idx + 1);
    const dot = document.createElement('span');
    dot.className = 'cm-dot';
    const main = document.createElement('span');
    main.className = 'cm-step-main';
    const label = document.createElement('span');
    label.className = 'cm-step-label';
    label.textContent = info.label;
    main.appendChild(label);
    if (info.detail) {
      const detail = document.createElement('span');
      detail.className = 'cm-step-detail';
      detail.textContent = info.detail;
      main.appendChild(detail);
    }
    li.append(n, dot, main);
    list.appendChild(li);
  });
  body.appendChild(list);
  body.appendChild(buildRawCodeDetails(cm.code, '查看 JS 代码'));
  // 派工 / 多步链路默认展开（要看的是步骤，不是代码）；单条只读操作保持折叠，
  // 折叠行摘要已经写清楚做了什么。
  details.open = Boolean(send) || calls.length > 1;
  return true;
}

// SendMessage（常驻会话间通信）：把一次调用渲染成"发件"卡片，与入站 msg-peer
// 气泡同一紫色系，进出两向在对话流里成对可读。折叠行只留收件人 + 预览
// （toolSummary 那条），展开是收件人 + 正文 markdown；投递结果由
// renderToolResult 追加在正文下方，失败时在折叠行补红字标记。
function buildPeerSendView(input, details, body) {
  details.classList.add('tool-peer-send');
  body.classList.add('peer-send-body');
  const to = String(input.to || '');
  // Personal Agent 的 A2A 发送折叠按这两个字段汇总收件人 / 任务 id（不改渲染）
  details.dataset.peerSendTo = to;
  const sendRef = String(input.send_id || '');
  if (sendRef) details.dataset.peerSendId = sendRef;
  if (to) {
    const head = document.createElement('div');
    head.className = 'peer-send-head';
    const arrow = document.createElement('span');
    arrow.className = 'peer-send-arrow';
    arrow.textContent = '⇢';
    head.append(arrow, buildPeerChip(to));
    body.appendChild(head);
  }
  const msg = document.createElement('div');
  msg.className = 'peer-send-msg';
  // 代码里抽不出正文时（运行时变量 / 被截断的代码）不把整段 JS 当 message
  // 渲染——这正是旧实现在派工卡里摊开 `const taskCwd...` 的原因。
  const hasMessage = Boolean(input.message && input.message !== input.code);
  if (hasMessage) {
    // 同 buildCodeModeView：先隐藏未求值的模板占位符，回执到了再填真实值。
    msg.innerHTML = md(cmDisplayText(input.message));
  } else if (!input.native && input.code) {
    const note = document.createElement('div');
    note.className = 'peer-send-note';
    note.textContent = '消息正文是运行时变量，没能静态解析出来；可展开下方代码查看。';
    msg.appendChild(note);
  }
  body.appendChild(msg);
  if (!input.native && input.code && !hasMessage) {
    body.appendChild(buildRawCodeDetails(input.code, '查看 JS 代码'));
  }
  details.__cmMessage = hasMessage ? input.message : '';
  details.open = true;
  return true;
}

// execute 返回的 JSON 里常带 card_id / worker / session：消息正文里的
// ${taskId} 这类占位符在工具完成时补成真实值，收件人 / 任务 id 也一并补上。
// 解析失败（不是 JSON）静默跳过，不影响正常结果展示。
function cmApplyResult(target, text) {
  if (!target || typeof text !== 'string') return;
  let obj;
  try { obj = JSON.parse(text.trim()); } catch (_) { return; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
  const cardId = String(obj.card_id || obj.task_id || obj.taskId || '');
  const worker = String(obj.worker || obj.worker_peer || obj.to || '');
  const session = String(obj.session || obj.session_id || obj.sessionId || '');
  if (worker) {
    if (!target.dataset.peerSendTo) target.dataset.peerSendTo = worker;
    const chip = target.querySelector('.peer-send-head .peer-send-to');
    if (chip && !chip.textContent.trim()) chip.textContent = worker;
  }
  if (cardId) {
    const cur = String(target.dataset.peerSendId || '');
    target.dataset.peerSendId = cur ? cur.replace(/\$\{taskId\}/g, cardId) : cardId;
  }
  const tpl = target.__cmMessage;
  let filled = '';
  if (typeof tpl === 'string' && /\$\{/.test(tpl) && (cardId || worker || session)) {
    filled = tpl
      .replace(/\$\{taskId\}/g, cardId)
      .replace(/\$\{workerPeer\}/g, worker)
      .replace(/\$\{workerSession\}/g, session);
    const msg = target.querySelector('.peer-send-msg');
    if (msg) msg.innerHTML = md(filled);
  }
  // 折叠行摘要也补上真实卡号（之前只显示「【派工】…」）。
  if (filled) {
    const sum = target.querySelector(':scope > summary .tool-summary-text');
    if (sum) {
      const line = filled.trim().replace(/\s+/g, ' ').slice(0, 80);
      sum.textContent = `⇢ ${target.dataset.peerSendTo || '…'} · ${line}`;
    }
  }
}

// 按地址名找本控制台托管的会话：`name [ref]` 的 ref 只在同名多活时消歧，
// 匹配前剥掉；peer_name 未显式设置时地址名回落为会话名（server 侧
// CleanPeerName(sess.Name) 兜底）。大小写不敏感——这里只做导航，不参与寻址。
function findPeerSession(to) {
  const key = String(to || '').split(/\s*\[/)[0].trim().toLowerCase();
  if (!key) return null;
  for (const s of state.sessions || []) {
    const name = (s.peer_name || s.name || '').trim().toLowerCase();
    if (name && name === key) return s;
  }
  return null;
}

// TodoWrite：checklist 视图 —— 状态着色（completed 绿勾 / in_progress 蓝点 / pending 空心）
function buildTodoView(todos) {
  const list = document.createElement('ul');
  list.className = 'todo-list';
  for (const t of todos) {
    if (!t || typeof t.content !== 'string') continue;
    const item = document.createElement('li');
    item.className = 'todo-item todo-' + (t.status || 'pending');
    const check = document.createElement('span');
    check.className = 'todo-check';
    const text = document.createElement('span');
    text.className = 'todo-text';
    text.textContent = t.content;
    item.append(check, text);
    list.appendChild(item);
  }
  return list;
}

// TaskCreate/TaskUpdate/TaskGet：字段键值对视图。任务的整体状态看输入框上方
// 的任务面板，这里只展示本次调用带了哪些参数。
function buildTaskToolView(input) {
  const kv = document.createElement('div');
  kv.className = 'task-kv';
  const rows = [
    ['任务', input.taskId != null && input.taskId !== '' ? `#${input.taskId}` : ''],
    ['主题', input.subject],
    ['状态', input.status],
    ['进行中显示', input.activeForm],
    ['描述', input.description],
  ];
  for (const [k, v] of rows) {
    if (!v) continue;
    const row = document.createElement('div');
    row.className = 'task-kv-row';
    const key = document.createElement('span');
    key.className = 'task-kv-key';
    key.textContent = k;
    const val = document.createElement('span');
    val.className = 'task-kv-val';
    val.textContent = String(v);
    row.append(key, val);
    kv.appendChild(row);
  }
  if (!kv.children.length) kv.textContent = '(无参数)';
  return kv;
}

// Bash：终端样式 —— 描述注释 + `$ 命令`，输出由 tool_result 追加（同色终端底）
function buildBashView(input) {
  const term = document.createElement('div');
  term.className = 'term-view';
  if (input.description) {
    const desc = document.createElement('div');
    desc.className = 'term-desc';
    desc.textContent = '# ' + input.description;
    term.appendChild(desc);
  }
  const cmd = document.createElement('div');
  cmd.className = 'term-cmd';
  const prompt = document.createElement('span');
  prompt.className = 'term-prompt';
  prompt.textContent = '$ ';
  cmd.appendChild(prompt);
  cmd.appendChild(document.createTextNode(input.command));
  term.appendChild(cmd);
  return term;
}

// 文件路径头部：路径文本 + 右侧复制按钮
function filePathHead(cls, text, path) {
  const head = document.createElement('div');
  head.className = cls;
  const span = document.createElement('span');
  span.className = 'path-text';
  span.textContent = text;
  span.title = path;
  head.appendChild(span);
  const btn = document.createElement('button');
  btn.className = 'copy-path-btn';
  btn.title = '复制文件路径';
  btn.innerHTML = '<i data-lucide="copy"></i>';
  btn.onclick = async (e) => {
    e.stopPropagation();
    try {
      await copyText(path);
      flashCheck(btn, btn.innerHTML);
    } catch (_) {
      prompt('复制失败，请手动复制：', path);
    }
  };
  head.appendChild(btn);
  renderIcons(head);
  return head;
}

// Read：文件路径 + 行范围；文件内容在 tool_result 里（等宽展示即可）
// file_path is Claude/opencode's spelling; path is Pi's.
function buildReadView(input) {
  const view = document.createElement('div');
  view.className = 'read-view';
  const path = input.file_path || input.path || '';
  view.appendChild(filePathHead('read-path', path, path));
  const meta = [];
  if (typeof input.offset === 'number') meta.push(`从第 ${input.offset} 行起`);
  if (typeof input.limit === 'number') meta.push(`共 ${input.limit} 行`);
  if (meta.length) {
    const m = document.createElement('div');
    m.className = 'read-meta';
    m.textContent = meta.join(' · ');
    view.appendChild(m);
  }
  return view;
}

// Write：新文件 = 全部新增，复用 diff 行的全绿样式；超长内容截断，避免大文件
// 把 DOM 撑爆（结果里另有完整回执）。
const WRITE_MAX_LINES = 200;
function buildWriteView(input) {
  const view = document.createElement('div');
  view.className = 'diff-view';
  const lines = input.content.split('\n');
  // 末尾换行导致的空行不算一行内容
  const count = lines.length && lines[lines.length - 1] === '' ? lines.length - 1 : lines.length;
  const filePath = input.file_path || input.path || '';
  view.appendChild(filePathHead('diff-file', `${filePath || '(新文件)'}（+${count} 行）`, filePath));
  const shown = lines.slice(0, WRITE_MAX_LINES);
  for (const l of shown) view.appendChild(diffLineEl('add', '+', l));
  if (lines.length > WRITE_MAX_LINES) {
    view.appendChild(diffLineEl('fold', '', `⋮ 还有 ${lines.length - WRITE_MAX_LINES} 行未展示`));
  }
  return view;
}

// ---------- edit diff view ----------
// 提取 edit 入参里的替换对：Claude/opencode 用 (old_string, new_string) 或
// edits[] 里的同名字段；Pi 用顶层或 edits[] 里的 (oldText, newText)。两种形状
// 都接受，单条/数组都兼容。
function editPairs(input) {
  if (!input || typeof input !== 'object') return [];
  const pairOf = (e) => {
    if (!e || typeof e !== 'object') return null;
    if (typeof e.old_string === 'string' && typeof e.new_string === 'string') return [e.old_string, e.new_string];
    if (typeof e.oldText === 'string' && typeof e.newText === 'string') return [e.oldText, e.newText];
    return null;
  };
  if (Array.isArray(input.edits)) {
    return input.edits.map(pairOf).filter(Boolean);
  }
  const single = pairOf(input);
  return single ? [single] : [];
}

function buildEditDiff(input) {
  const pairs = editPairs(input);
  if (!pairs.length) return null;
  const view = document.createElement('div');
  view.className = 'diff-view';
  let totalDel = 0, totalAdd = 0;
  for (const [oldStr, newStr] of pairs) {
    totalDel += oldStr.split('\n').length;
    totalAdd += newStr.split('\n').length;
  }
  const stat = `(−${totalDel} +${totalAdd}${pairs.length > 1 ? ` · ${pairs.length} 处` : ''})`;
  const editPath = input.file_path || input.path || '';
  if (editPath) {
    view.appendChild(filePathHead('diff-file', `${editPath} ${stat}`, editPath));
  } else {
    const s = document.createElement('div');
    s.className = 'diff-file diff-stat';
    s.textContent = stat;
    view.appendChild(s);
  }
  for (const [oldStr, newStr] of pairs) {
    appendDiffHunk(view, oldStr, newStr);
  }
  return view;
}

// 简单行级对比：剥掉公共前后缀作为上下文，中间差异段红/绿整段展示。
function diffLineEl(cls, sign, text) {
  const line = document.createElement('div');
  line.className = 'diff-line ' + cls;
  const g = document.createElement('span');
  g.className = 'diff-sign';
  g.textContent = sign;
  line.appendChild(g);
  line.appendChild(document.createTextNode(text));
  return line;
}

function appendDiffHunk(view, oldStr, newStr) {
  const a = oldStr.split('\n');
  const b = newStr.split('\n');
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const ctxPre = a.slice(0, pre);
  const del = a.slice(pre, a.length - suf);
  const add = b.slice(pre, b.length - suf);
  const ctxSuf = a.slice(a.length - suf);

  const addLine = (cls, sign, text) => view.appendChild(diffLineEl(cls, sign, text));
  const fold = (n) => addLine('fold', '', `⋮ ${n} 行未变化`);

  // 上下文只保留贴着差异段的 CTX 行，远端折叠（之前版本索引越界会吞行）。
  const CTX = 3;
  if (ctxPre.length > CTX) {
    fold(ctxPre.length - CTX);
    for (const l of ctxPre.slice(ctxPre.length - CTX)) addLine('ctx', ' ', l);
  } else {
    for (const l of ctxPre) addLine('ctx', ' ', l);
  }
  for (const l of del) addLine('del', '-', l);
  for (const l of add) addLine('add', '+', l);
  if (ctxSuf.length > CTX) {
    for (const l of ctxSuf.slice(0, CTX)) addLine('ctx', ' ', l);
    fold(ctxSuf.length - CTX);
  } else {
    for (const l of ctxSuf) addLine('ctx', ' ', l);
  }
}

function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((c) => (c && c.text) || '').filter(Boolean).join('\n');
  }
  return content ? JSON.stringify(content) : '';
}

function renderToolResult(block, box, raw) {
  const text = toolResultText(block.content);
  // 工具计时定格：无论结果是否展示（todo/task 成功结果会提前 return），状态都
  // 要从"执行中"翻成完成/失败，否则转圈停不下来。
  const finalizeTool = (target, isError) => {
    const t = block.tool_use_id && state.toolTimers[block.tool_use_id];
    if (t) {
      clearInterval(t.timer);
      delete state.toolTimers[block.tool_use_id];
    }
    if (!target) return;
    target.classList.remove('tool-running');
    target.classList.add(isError ? 'tool-error' : 'tool-done');
    const st = target.querySelector('.tool-status');
    if (st) {
      st.textContent = isError ? '✗' : '✓';
      st.title = isError ? '失败' : '完成';
    }
    const el = target.querySelector('.tool-elapsed');
    if (el && t) {
      const s = Math.max(0, Math.floor((Date.now() - t.start) / 1000));
      el.textContent = s >= 60 ? `${Math.floor(s / 60)}m${s % 60}s` : `${s}s`;
      el.title = '工具耗时';
    }
  };
  const target = block.tool_use_id && state.toolBlocks[block.tool_use_id];
  if (target) {
    // Pi tool_execution_update 的实时部分输出在卡片里单独占一块；最终结果
    // 到达时收掉它，避免和正式 tool-result 重复。
    const liveOut = target.querySelector(':scope > .tool-body > .tool-live-out');
    if (liveOut) liveOut.remove();
    if (state.piToolOut && block.tool_use_id) delete state.piToolOut[block.tool_use_id];
    // Code Mode 的 execute 回执是 JSON（card_id / worker / session）：先把消息
    // 正文里的 ${taskId} 之类补成真实值，再按普通工具结果追加。单条
    // send_message 的 execute 卡同理（native SendMessage 的回执不是 JSON，会静默跳过）。
    if (target.classList.contains('tool-code-mode') || target.classList.contains('tool-peer-send')) {
      cmApplyResult(target, text);
    }
    // TodoWrite 的结果固定是 "Todos have been modified…"，无信息量，不展示
    if (target.classList.contains('tool-todo')) { finalizeTool(target, !!block.is_error); return; }
    // Task* 的成功结果同理（"Task #N created successfully"），面板已反映状态；
    // 但错误结果（如输入校验失败）必须展示
    if (target.classList.contains('tool-task') && !block.is_error) { finalizeTool(target, false); return; }
    const r = document.createElement('div');
    r.className = 'tool-result';
    const body = document.createElement('div');
    body.className = 'tool-body';
    // bash 的输出沿用终端配色，和命令行连成一整个终端窗口
    if (target.classList.contains('tool-bash')) body.classList.add('term-out');
    // SendMessage 的返回是投递回执（一行状态），不用等宽代码块样式
    const isPeerSend = target.classList.contains('tool-peer-send');
    if (isPeerSend) body.classList.add('peer-send-status');
    body.textContent = text.length > 4000 ? text.slice(0, 4000) + '\n… (截断)' : text;
    if (block.is_error) body.style.color = 'var(--red)';
    r.appendChild(body);
    target.appendChild(r);
    finalizeTool(target, !!block.is_error);
    if (isPeerSend && block.is_error) markPeerSendFailed(target);
    return;
  }
  // Orphan result (e.g. from imported history without the tool_use block).
  const details = document.createElement('details');
  details.className = 'tool-block tool-result';
  const summary = document.createElement('summary');
  summary.innerHTML = '<span class="tool-name">tool_result</span>';
  const body = document.createElement('div');
  body.className = 'tool-body';
  body.textContent = text.length > 4000 ? text.slice(0, 4000) + '\n… (截断)' : text;
  details.append(summary, body);
  if (raw) box.appendChild(details); // 子代理卡片体：不包消息气泡壳
  else wrapInMsg(details, box);
}

// 投递失败（对端离线 / 名字不匹配 / 被拒收）：折叠行也要能看出，否则一串紫色
// 卡片看起来都像已送达。正文里的回执仍照常展示完整错误文案。
function markPeerSendFailed(details) {
  details.classList.add('peer-send-failed');
  const st = details.querySelector('.tool-summary-text');
  if (!st || st.querySelector('.peer-send-fail')) return;
  const m = document.createElement('span');
  m.className = 'peer-send-fail';
  m.textContent = ' · 投递失败';
  st.appendChild(m);
}

// ---------- 权限审批卡（claude/qoder hook；opencode serve；mcode 无） ----------
// 三条引擎路径，同一套卡片：
//   claude/qoder — 后端注入 PermissionRequest hook，工具调用前 CLI 起 helper
//                  问服务端；opencode — 引擎走 `opencode serve`，把 SSE 的
//                  permission.asked / question.asked 直接映射成本事件；
//   mcode — 无 headless 审批面，不走这里。
// 三档：允许本次 / 本次会话都允许（同名工具后续免问）/ 拒绝（可附理由回传模型）。
// 55s 无人审批自动拒绝。
// AskUserQuestion 不是"放不放行"，是模型在问你问题：答案要以问题原文为 key、
// 选项 label 为 value 经 updatedInput.answers 回传，否则 CLI 报
// "The user did not answer the questions"。畸形 input 才退回通用卡。
function parsePermQuestions(input) {
  if (!input || !Array.isArray(input.questions)) return [];
  return input.questions.filter((q) => q && typeof q.question === 'string');
}
const PERM_TIMEOUT_S = 55;
const PERM_OTHER = '__other__';
// 待审批卡停靠在输入框上方（composer 卡片顶部），位置固定不随消息流跑；
// 审批完（锁卡）才落进消息流随历史走。dock 在 composer 里，显隐撑高输入框，
// 高度变化由已有的 ResizeObserver 自动换算成消息区 padding。
// 群视图有自己的 composer+dock：永远用当前可见的那个。
function permDock() {
  const gv = $('#group-view');
  if (gv && !gv.classList.contains('hidden')) return $('#perm-dock-group');
  return $('#perm-dock');
}
function activeMsgBox() {
  const gv = $('#group-view');
  if (gv && !gv.classList.contains('hidden')) return $('#group-messages');
  return $('#messages');
}
function syncPermDock() {
  const dock = permDock();
  if (!dock) return;
  dock.classList.toggle('hidden', dock.children.length === 0);
}
// 卡片落进消息流：已锁定的卡从 dock 搬到消息区末尾（appendChild 即搬迁）。
// 成员审批结果归群时间线（toGroup），单聊卡走当前视图。
function landPermCard(entry, toGroup) {
  const box = toGroup ? $('#group-messages') : activeMsgBox();
  if (entry && entry.wrap && entry.wrap.parentElement !== box) box.appendChild(entry.wrap);
  document.querySelectorAll('#perm-dock, #perm-dock-group').forEach((dock) => {
    if (dock) dock.classList.toggle('hidden', dock.children.length === 0);
  });
}
// 切视图时把未锁卡搬到当前 dock，避免悬在隐藏的 composer 里
function relocatePermCards() {
  const dock = permDock();
  if (!dock) return;
  for (const id of Object.keys(state.permCards || {})) {
    const e = state.permCards[id];
    if (e && !e.locked && e.wrap && e.wrap.parentElement !== dock) dock.appendChild(e.wrap);
  }
  document.querySelectorAll('#perm-dock, #perm-dock-group').forEach((dd) => {
    if (dd) dd.classList.toggle('hidden', dd.children.length === 0);
  });
}
// 群转发的审批卡自带 member_id（决议 POST 到成员影子会话）；单聊卡走当前会话
function permResolveSid(d) {
  if (d && d.member_id) return d.member_id;
  return (state.current && state.current.id) || '';
}
function permInputSummary(tool, input) {
  if (tool === 'AskUserQuestion' && input && Array.isArray(input.questions)) {
    return `提问 ${input.questions.length} 个`;
  }
  return toolSummary(input);
}
// AskUserQuestion 选题卡：每题单选/多选 + "其他"自定义输入，提交把
// {问题原文: 选项label} 回传（多选逗号连接），跳过走 deny。
function buildAskUserCard(card, d, questions, box, wrap) {
  const picked = {}; // qi -> [label]
  const custom = {}; // qi -> text
  let html =
    '<div class="perm-head"><span class="perm-title">模型提问</span>' +
    '<span class="perm-countdown"></span></div>';
  questions.forEach((q, qi) => {
    const opts = Array.isArray(q.options) ? q.options : [];
    html += '<div class="perm-q" data-qi="' + qi + '">';
    if (q.header) html += '<div class="perm-q-header"></div>';
    html += '<div class="perm-q-text"></div><div class="perm-opts">';
    opts.forEach((o) => {
      const label = (o && o.label) || '';
      html += '<button class="perm-opt" type="button" data-label="' + escapeHtml(label).replace(/"/g, '&quot;') + '">' +
        '<span class="perm-opt-label"></span>' +
        (o && o.description ? '<span class="perm-opt-desc"></span>' : '') + '</button>';
    });
    html += '<button class="perm-opt perm-opt-other" type="button" data-label="' + PERM_OTHER + '">' +
      '<span class="perm-opt-label">其他（自定义）</span></button>' +
      '<input class="perm-opt-custom hidden" placeholder="自定义回答" maxlength="500">' +
      '</div></div>';
  });
  html += '<div class="perm-btns">' +
    '<button class="perm-btn perm-submit" type="button" disabled>提交回答</button>' +
    '<button class="perm-btn perm-deny" type="button">跳过</button></div>' +
    '<div class="perm-hint">超时未作答会自动拒绝，模型会重新提问，不会丢问题</div>' +
    '<div class="perm-state hidden"></div>';
  card.innerHTML = html;
  card.querySelectorAll('.perm-q').forEach((qEl) => {
    const qi = Number(qEl.dataset.qi);
    const q = questions[qi];
    if (q.header) qEl.querySelector('.perm-q-header').textContent = q.header;
    qEl.querySelector('.perm-q-text').textContent = q.question;
    const labels = qEl.querySelectorAll('.perm-opt[data-label]');
    labels.forEach((btn, bi) => {
      const opt = (q.options || [])[bi];
      if (opt && opt.label) {
        btn.querySelector('.perm-opt-label').textContent = opt.label;
        const desc = btn.querySelector('.perm-opt-desc');
        if (desc && opt.description) desc.textContent = opt.description;
      }
    });
  });
  const submitBtn = card.querySelector('.perm-submit');
  const customInputs = card.querySelectorAll('.perm-opt-custom');
  const answerFor = (qi) => {
    const cur = picked[qi] || [];
    return cur.map((l) => (l === PERM_OTHER ? (custom[qi] || '').trim() : l)).filter(Boolean).join('，');
  };
  const refresh = () => {
    submitBtn.disabled = !questions.every((_, qi) => answerFor(qi).length > 0);
  };
  card.querySelectorAll('.perm-opt').forEach((btn) => {
    btn.onclick = () => {
      const qEl = btn.closest('.perm-q');
      const qi = Number(qEl.dataset.qi);
      const label = btn.dataset.label;
      const multi = !!questions[qi].multiSelect;
      let cur = picked[qi] || [];
      if (!multi) cur = (cur[0] === label) ? [] : [label];
      else cur = cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label];
      picked[qi] = cur;
      qEl.querySelectorAll('.perm-opt').forEach((b) => {
        b.classList.toggle('picked', (picked[qi] || []).includes(b.dataset.label));
      });
      const customInput = qEl.querySelector('.perm-opt-custom');
      const showCustom = (picked[qi] || []).includes(PERM_OTHER);
      customInput.classList.toggle('hidden', !showCustom);
      if (showCustom) customInput.focus();
      refresh();
    };
  });
  customInputs.forEach((inp) => {
    inp.oninput = () => {
      const qi = Number(inp.closest('.perm-q').dataset.qi);
      custom[qi] = inp.value;
      refresh();
    };
  });
  const setBusy = (busy) => card.querySelectorAll('.perm-btns button').forEach((b) => { b.disabled = busy; });
  submitBtn.onclick = async () => {
    const answers = {};
    questions.forEach((q, qi) => {
      const a = answerFor(qi);
      if (a) answers[q.question] = a;
    });
    setBusy(true);
    try {
      await api(`/api/sessions/${permResolveSid(d)}/permissions/${d.id}`, {
        method: 'POST', body: JSON.stringify({ behavior: 'allow', answers }),
      });
      lockPermCard(card, 'allow', '已回答');
      state.permCards[d.id].locked = true;
      landPermCard(state.permCards[d.id], !!(d && d.member_id));
    } catch (e) {
      setBusy(false);
      refresh();
      const st = card.querySelector('.perm-state');
      st.classList.remove('hidden');
      st.textContent = '提交失败：' + e.message + '，可重试';
    }
  };
  card.querySelector('.perm-deny').onclick = async () => {
    setBusy(true);
    try {
      await api(`/api/sessions/${permResolveSid(d)}/permissions/${d.id}`, {
        method: 'POST', body: JSON.stringify({ behavior: 'deny', message: '用户跳过了这个提问' }),
      });
      lockPermCard(card, 'deny', '已跳过');
      state.permCards[d.id].locked = true;
      landPermCard(state.permCards[d.id], !!(d && d.member_id));
    } catch (e) {
      setBusy(false);
      const st = card.querySelector('.perm-state');
      st.classList.remove('hidden');
      st.textContent = '提交失败：' + e.message + '，可重试';
    }
  };
  const cd = card.querySelector('.perm-countdown');
  const deadline = Date.now() + PERM_TIMEOUT_S * 1000;
  const timer = setInterval(() => {
    const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    cd.textContent = left > 0 ? `${left}s` : '已超时';
    if (left <= 0) clearInterval(timer);
  }, 1000);
  cd.textContent = `${PERM_TIMEOUT_S}s`;
  wrap.appendChild(card);
  // 待审批停靠输入框上方（dock），不进消息流；锁卡后才落进历史
  permDock().appendChild(wrap);
  syncPermDock();
  state.permCards[d.id] = { wrap, card, locked: false, timer };
  // 提问卡和工具审批卡的紧迫度不一样：55s 到点作废、模型还得重问一遍。弹一条
  // 常驻浮层 + 侧栏徽标，保证人不在这个会话时也能看见，并能直接跳过来作答。
  raiseAskToast(askOf(d), permToastCtx(d));
}
// 提问摘要：从权限事件本身现取，给 SSE 这条路径当场起浮层用；形状与后端
// sessionView.pending_asks 一致（轮询那条路径直接用后端给的）。
function askOf(d) {
  const qs = parsePermQuestions(d && d.input);
  return {
    id: d && d.id,
    header: qs[0] ? qs[0].header : '',
    question: qs[0] ? qs[0].question : '',
    ts: (d && d.ts) || Date.now(),
  };
}
function permToastCtx(d) {
  if (d && d.member_id) return { gid: d.group_id, sid: d.member_id, where: (d.member_name || '群成员') + '（群聊）' };
  return { sid: (state.current && state.current.id) || '', where: (state.current && state.current.name) || '会话' };
}
function renderPermissionCard(d, box) {
  box = box || $('#messages');
  if (!d || !d.id || state.permCards[d.id]) return;
  const wrap = document.createElement('div');
  wrap.className = 'msg msg-perm';
  wrap.dataset.permId = d.id;
  const card = document.createElement('div');
  card.className = 'perm-card';
  const tool = d.tool || 'tool';
  card.dataset.tool = tool;
  const questions = tool === 'AskUserQuestion' ? parsePermQuestions(d.input) : [];
  if (questions.length > 0) {
    buildAskUserCard(card, d, questions, box, wrap);
    return;
  }
  const summary = permInputSummary(tool, d.input);
  card.innerHTML =
    '<div class="perm-head"><span class="perm-title">权限请求</span>' +
    '<span class="perm-dot">·</span><span class="perm-tool"></span>' +
    '<span class="perm-countdown"></span></div>' +
    (summary ? '<div class="perm-summary"></div>' : '') +
    '<details class="perm-detail"><summary>查看完整参数</summary><pre class="perm-json"></pre></details>' +
    '<div class="perm-reason-row hidden"><input class="perm-reason" placeholder="拒绝理由（会回传给模型，可空）" maxlength="500"></div>' +
    '<div class="perm-btns">' +
    '<button class="perm-btn perm-allow" type="button">允许本次</button>' +
    '<button class="perm-btn perm-allow-session" type="button">本次会话都允许</button>' +
    '<button class="perm-btn perm-deny" type="button">拒绝</button>' +
    '</div>' +
    '<div class="perm-state hidden"></div>';
  card.querySelector('.perm-tool').textContent = tool;
  if (summary) card.querySelector('.perm-summary').textContent = summary;
  card.querySelector('.perm-json').textContent = JSON.stringify(d.input || {}, null, 2);
  if (d.auto_allowed) {
    lockPermCard(card, 'allow', '已按规则允许（同名工具）');
    wrap.appendChild(card);
    box.appendChild(wrap);
    state.permCards[d.id] = { wrap, card, locked: true };
    return;
  }
  const btns = card.querySelector('.perm-btns');
  const reasonRow = card.querySelector('.perm-reason-row');
  const reasonInput = card.querySelector('.perm-reason');
  const setBusy = (busy) => btns.querySelectorAll('button').forEach((b) => { b.disabled = busy; });
  const answer = async (behavior, message) => {
    setBusy(true);
    try {
      await api(`/api/sessions/${permResolveSid(d)}/permissions/${d.id}`, {
        method: 'POST', body: JSON.stringify({ behavior, message }),
      });
      // 结果经 SSE permission_resolved 回来统一锁卡；这里先乐观锁，丢包也不悬空
      lockPermCard(card, behavior === 'deny' ? 'deny' : 'allow',
        behavior === 'deny' ? '已拒绝' : behavior === 'allow_tool_session' ? '已允许同名工具' : '已允许本次');
      state.permCards[d.id].locked = true;
      landPermCard(state.permCards[d.id], !!(d && d.member_id));
    } catch (e) {
      setBusy(false);
      const st = card.querySelector('.perm-state');
      st.classList.remove('hidden');
      st.textContent = '提交失败：' + e.message + '，可重试';
    }
  };
  card.querySelector('.perm-allow').onclick = () => answer('allow');
  card.querySelector('.perm-allow-session').onclick = () => answer('allow_tool_session');
  const denyBtn = card.querySelector('.perm-deny');
  denyBtn.onclick = () => {
    // 第一次点展开理由框，第二次点真正拒绝（理由可选填）
    if (reasonRow.classList.contains('hidden')) {
      reasonRow.classList.remove('hidden');
      reasonInput.focus();
      denyBtn.textContent = '确认拒绝';
      return;
    }
    answer('deny', reasonInput.value.trim());
  };
  // 倒计时：55s 到 helper 自动拒绝，卡片置灰提示
  const cd = card.querySelector('.perm-countdown');
  const deadline = Date.now() + PERM_TIMEOUT_S * 1000;
  const timer = setInterval(() => {
    const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    cd.textContent = left > 0 ? `${left}s` : '已超时';
    if (left <= 0) clearInterval(timer);
  }, 1000);
  cd.textContent = `${PERM_TIMEOUT_S}s`;
  wrap.appendChild(card);
  // 待审批停靠输入框上方（dock），不进消息流；锁卡后才落进历史
  permDock().appendChild(wrap);
  syncPermDock();
  state.permCards[d.id] = { wrap, card, locked: false, timer };
}
function lockPermCard(card, behavior, label) {
  card.classList.add('perm-locked');
  const btns = card.querySelector('.perm-btns');
  if (btns) btns.remove();
  const reasonRow = card.querySelector('.perm-reason-row');
  if (reasonRow) reasonRow.remove();
  const cd = card.querySelector('.perm-countdown');
  if (cd) cd.remove();
  const st = card.querySelector('.perm-state');
  st.classList.remove('hidden');
  st.textContent = label || (behavior === 'deny' ? '已拒绝' : '已允许');
  st.classList.toggle('perm-denied', behavior === 'deny');
}
function resolvePermissionCard(d) {
  if (!d || !d.id) return;
  // 卡锁了就作废，对应浮层立刻撤（跨会话时 resolve 事件收不到，由轮询 diff 兜）
  dropToast(ASK_TOAST_KEY(d.id));
  const permLabel = (card, behavior, timeout, auto) => {
    const isAsk = card && card.dataset && card.dataset.tool === 'AskUserQuestion';
    if (timeout) return isAsk ? '已超时，模型会重问' : '已超时自动拒绝';
    if (behavior === 'deny') return isAsk ? '已跳过' : '已拒绝';
    if (auto) return '已按规则允许（同名工具）';
    return isAsk ? '已回答' : '已允许';
  };
  const entry = state.permCards[d.id];
  if (entry) {
    if (entry.timer) clearInterval(entry.timer);
    if (!entry.locked) {
      lockPermCard(entry.card, d.behavior, permLabel(entry.card, d.behavior, d.timeout, d.auto_allowed));
      entry.locked = true;
      landPermCard(entry, !!(d && d.member_id));
    }
    return;
  }
  // 重连/刷新时错过 request：补一张已锁定的卡，避免"工具没动静"的 mystery gap
  if (d.behavior && state.current) {
    renderPermissionCard({ id: d.id, tool: 'tool', input: {}, auto_allowed: false }, $('#messages'));
    const e2 = state.permCards[d.id];
    if (e2) {
      if (e2.timer) clearInterval(e2.timer);
      lockPermCard(e2.card, d.behavior, d.timeout ? '已超时自动拒绝' : d.behavior === 'deny' ? '已拒绝' : '已允许');
      e2.locked = true;
      landPermCard(e2, !!(d && d.member_id));
    }
  }
}
async function fetchPendingPermissions(id) {
  try {
    const r = await api(`/api/sessions/${id}/permissions/pending`);
    for (const p of (r && r.pending) || []) renderPermissionCard(p);
  } catch (_) { /* 无待审批时静默 */ }
}

// ---------- file viewer（右侧栏预览本地文件） ----------
function escapeHtml(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function openFileViewer(path, line) {
  const panel = $('#file-viewer');
  panel.classList.remove('hidden');
  $('#fv-path').textContent = path;
  $('#fv-path').title = path;
  const body = $('#fv-body');
  body.innerHTML = '<div class="fv-status">加载中…</div>';
  renderIcons(panel);
  try {
    const data = await api(`/api/files?path=${encodeURIComponent(path)}`);
    renderFileContent(body, data, line);
  } catch (e) {
    body.innerHTML = '';
    const err = document.createElement('div');
    err.className = 'fv-status fv-error';
    err.textContent = '无法读取：' + e.message;
    body.appendChild(err);
  }
}

function closeFileViewer() {
  $('#file-viewer').classList.add('hidden');
}

const FV_MAX_LINES = 5000; // 大文件只渲染前 5000 行，避免 DOM 爆炸
function renderFileContent(body, data, line) {
  body.innerHTML = '';
  const lines = data.content.split('\n');
  const shown = lines.slice(0, FV_MAX_LINES);
  const list = document.createElement('div');
  list.className = 'fv-code';
  let target = null;
  shown.forEach((text, i) => {
    const row = document.createElement('div');
    row.className = 'fv-line';
    const no = document.createElement('span');
    no.className = 'fv-ln';
    no.textContent = i + 1;
    const lc = document.createElement('span');
    lc.className = 'fv-lc';
    lc.innerHTML = escapeHtml(text) || ' ';
    row.append(no, lc);
    if (line === i + 1) { row.classList.add('target'); target = row; }
    list.appendChild(row);
  });
  body.appendChild(list);
  if (lines.length > FV_MAX_LINES || data.truncated) {
    const more = document.createElement('div');
    more.className = 'fv-status';
    more.textContent = data.truncated ? '（文件过大，已截断）' : `（仅显示前 ${FV_MAX_LINES} 行）`;
    body.appendChild(more);
  }
  if (target) target.scrollIntoView({ block: 'center' });
}

// 点击消息里的本地文件链接 → 优先开工作区面板（Codex app 那种右侧文件区）。
// 文件落在当前会话工作区内时，面板能直接预览它，还能顺带在文件树里定位；
// 落在工作区外的（别的会话的项目）退回旧的文件预览浮层——/api/files 允许读
// 任一会话的 cwd，而工作区面板的接口只认当前会话。
$('#messages').addEventListener('click', (e) => {
  if (boardDeepLinkFromEvent(e)) return;
  const a = e.target.closest('a[data-file-path]');
  if (!a) return;
  e.preventDefault();
  const path = a.dataset.filePath;
  const line = parseInt(a.dataset.fileLine || '0', 10);
  if (typeof wsOpenPath === 'function' && wsOpenPath(path, line)) return;
  openFileViewer(path, line);
});

// 任务流里的本地文件链接：复用工作区面板/文件预览。
$('#board-drawer-timeline').addEventListener('click', (e) => {
  if (boardDeepLinkFromEvent(e)) return;
  const a = e.target.closest('a[data-file-path]');
  if (!a) return;
  e.preventDefault();
  const path = a.dataset.filePath;
  const line = parseInt(a.dataset.fileLine || '0', 10);
  if (typeof wsOpenPath === 'function' && wsOpenPath(path, line)) return;
  openFileViewer(path, line);
});

// PA 右栏（动态/回执里的 Markdown）也可能出现站内看板深链：同样当前页开卡。
const asideRoot = $('#agent-aside');
if (asideRoot) {
  asideRoot.addEventListener('click', (e) => { boardDeepLinkFromEvent(e); });
}

// 代码块复制按钮（md() 注入；主对话气泡和轨迹详情里的代码块都走这里）
document.addEventListener('click', async (e) => {
  const btn = e.target.closest('.code-copy-btn');
  if (!btn) return;
  const wrap = btn.closest('.code-block');
  const code = wrap && (wrap.querySelector('pre code') || wrap.querySelector('pre'));
  if (!code) return;
  try {
    await copyText(code.textContent);
    flashCheck(btn, btn.innerHTML);
  } catch (_) {}
});

// HTML / Mermaid 全屏开关（md 围栏和 render_html 工具块共用同一份工具条）
document.addEventListener('click', (e) => {
  if (e.target.closest('.html-fs-close')) { exitHtmlFullscreen(); return; }
  const fs = e.target.closest('.html-artifact-fs');
  if (!fs) return;
  const wrap = fs.closest('.code-block-artifact');
  if (!wrap) return;
  // 只有「在看的正是这个块」才收遮罩；在看别的块时要把全屏切过去，
  // 早先写成 if (isHtmlFullscreen()) exit... else enter...，结果全屏中点第二个块的
  // 按钮只会把遮罩关掉，永远切不过去。
  if (isHtmlFullscreen() && htmlFsReturn && htmlFsReturn.wrap === wrap) exitHtmlFullscreen();
  else enterHtmlFullscreen(wrap);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && isHtmlFullscreen()) exitHtmlFullscreen();
});

// 本地图片加载失败（路径不在会话工作区内、文件被删、不是图片类型）时给个说明。
// <img> 的 error 事件不冒泡，只能用捕获阶段在 document 上兜。
document.addEventListener('error', (e) => {
  const img = e.target;
  if (!img || img.tagName !== 'IMG' || !img.classList.contains('local-img')) return;
  if (img.dataset.failed) return;
  img.dataset.failed = '1';
  const box = document.createElement('div');
  box.className = 'img-missing';
  box.textContent = '图片无法显示（不在会话工作区内、已被删除，或不是受支持的图片类型）';
  if (img.parentNode) img.parentNode.replaceChild(box, img);
}, true);

// HTML 沙箱渲染的开关按钮（md() 注入）。已渲染则拆掉 iframe 回到源码，
// 未渲染则挂 iframe —— 切换即销毁/重建，不留上一页面的脚本和定时器。
document.addEventListener('click', (e) => {
  const btn = e.target.closest('.html-artifact-toggle');
  if (!btn) return;
  const wrap = btn.closest('.code-block-artifact');
  if (!wrap) return;
  if (wrap.classList.contains('rendered')) unmountHtmlFrame(wrap);
  else mountHtmlFrame(wrap);
});

// Mermaid 渲染开关（与上面的 HTML 同一套交互：渲染 / 源码切换）。
document.addEventListener('click', (e) => {
  const btn = e.target.closest('.mermaid-artifact-toggle');
  if (!btn) return;
  const wrap = btn.closest('.code-block-mermaid');
  if (!wrap) return;
  if (wrap.classList.contains('rendered')) unmountMermaid(wrap);
  else mountMermaid(wrap);
});

// 沙箱页面的 postMessage 入口。opaque origin 只能发 '*'，所以唯一的信任依据是
// 「发送方是不是某个我们自己挂载的 frame」——别的窗口冒名发什么都不认。
window.addEventListener('message', (e) => {
  const d = e.data;
  if (!d || typeof d !== 'object') return;
  let frame = null;
  for (const f of htmlFrames) {
    if (e.source === f.contentWindow) { frame = f; break; }
  }
  if (!frame) return;
  if (d.type === 'ccgw:htmlframe:size') {
    const h = Number(d.height);
    if (!Number.isFinite(h)) return;
    frame.style.height = Math.max(HTML_FRAME_MIN_H, Math.min(HTML_FRAME_MAX_H, Math.ceil(h))) + 'px';
  } else if (d.type === 'ccgw:htmlframe:link') {
    // frame 侧已经按协议筛过，这里再挡一道，只放 http(s)。
    if (/^https?:\/\//i.test(d.url || '')) window.open(d.url, '_blank', 'noopener,noreferrer');
  }
});

$('#fv-close').onclick = closeFileViewer;

$('#fv-copy').onclick = async (e) => {
  const btn = e.currentTarget;
  try {
    await copyText($('#fv-path').textContent);
    flashCheck(btn, btn.innerHTML);
  } catch (_) {}
};

function wrapInMsg(node, box, ts) {
  // Attach to the last assistant message if present, else create one.
  const msgs = box || $('#messages');
  const last = msgs.lastElementChild;
  if (last && last.classList.contains('msg-assistant')) {
    last.querySelector('.bubble').appendChild(node);
  } else {
    addMsg('msg-assistant', 'agent', msgs, ts).appendChild(node);
  }
}

// ---------- partial streaming (stream_event) ----------
// CLI 开了 --include-partial-messages 后，除完整 assistant 事件外还会推原
// 始 API 流事件（type=stream_event）。text/thinking 的 delta 增量渲染进一
// 个带光标的 live 元素；block 完成时 CLI 会发含完整内容的 assistant 事件，
// renderEvent 用完整版替换对应 live 元素（去重）。若后端把 thinking strip
// 成空（完整版里没有内容），则固化保留 live 版。
// live 事件不落盘，历史回放里没有 stream_event，刷新后由完整事件兜底。

function liveBlock(kind) {
  // 当前活跃的 live block；类型切换时固化上一个（同时只有一个在流）
  const l = state.live;
  if (l && l.cur && l.cur.kind !== kind) liveFinalizeBlock(l.cur);
  return l && l.cur && l.cur.kind === kind ? l.cur : null;
}

function livePush(b) {
  if (!state.live) state.live = { msgId: '', blocks: [], cur: null };
  state.live.blocks.push(b);
  state.live.cur = b;
}

function liveFinalizeBlock(b) {
  b.done = true;
  if (b.paintTimer) { clearTimeout(b.paintTimer); b.paintTimer = null; }
  if (b.raf) { cancelAnimationFrame(b.raf); b.raf = null; }
  livePaint(b); // 收尾必须同步画最后一次：没有高亮/节流的完整版本
  b.bodyEl.classList.remove('streaming');
  if (state.live && state.live.cur === b) state.live.cur = null;
}

function livePaint(b) {
  if (b.kind === 'text') b.bodyEl.innerHTML = md(b.buf);
  else b.bodyEl.textContent = b.buf;
}

// 流式 Markdown 重绘节流：60fps 全量 parse 一条长回复会在几分钟内制造几百 MB
// 的短命 HTML 字符串/DOM（V8 堆高水位上去后不一定还给系统）。120ms 一次足够
// 肉眼顺滑，解析次数直接降到 ~1/7。收尾时 liveFinalizeBlock 同步补最后一帧。
const LIVE_PAINT_MIN_MS = 120;
function liveSchedulePaint(b) {
  if (b.raf || b.paintTimer) return;
  const now = performance.now();
  const wait = Math.max(0, LIVE_PAINT_MIN_MS - (now - (b.lastPaintAt || 0)));
  if (wait > 0) {
    b.paintTimer = setTimeout(() => {
      b.paintTimer = null;
      liveSchedulePaint(b);
    }, wait);
    return;
  }
  b.raf = requestAnimationFrame(() => {
    b.raf = null;
    b.lastPaintAt = performance.now();
    livePaint(b);
    scrollBottom();
  });
}

// 取出最早创建的同类 live block（用于 assistant 完整事件到达时匹配替换）
function liveTake(kind) {
  const l = state.live;
  if (!l) return null;
  for (const b of l.blocks) {
    if (b.kind === kind && !b.taken) {
      b.taken = true;
      if (b.paintTimer) { clearTimeout(b.paintTimer); b.paintTimer = null; }
      if (b.raf) { cancelAnimationFrame(b.raf); b.raf = null; } // 元素将被移除或固化，取消挂起的重绘
      return b;
    }
  }
  return null;
}

// turn 结束/中断时兜底：固化所有未被完整事件替换的 live block
function liveFinalizeAll() {
  if (typeof piStreamFinalizeAll === 'function') piStreamFinalizeAll();
  const l = state.live;
  if (!l) return;
  for (const b of l.blocks) if (!b.taken && !b.done) liveFinalizeBlock(b);
  state.live = null;
}

// 新建一个流式 thinking 块。claude 的 content_block_start(thinking) 与 opencode
// 的 oc_reasoning_delta 共用它，所以两条引擎的「完整 thinking 块替换 live 块」
// 都走同一个 liveTake('thinking')，前端只有一套收尾逻辑。流式期间展开，完成后
// 用户可手动折叠。
function liveThinkingBlock(box, ts, initial) {
  const details = document.createElement('details');
  details.className = 'tool-block thinking-block';
  details.open = true;
  const summary = document.createElement('summary');
  summary.textContent = 'thinking…';
  const body = document.createElement('div');
  body.className = 'tool-body streaming';
  details.append(summary, body);
  wrapInMsg(details, box, ts);
  const b = { kind: 'thinking', el: details, bodyEl: body, buf: initial || '', done: false, taken: false, raf: null };
  livePush(b);
  liveSchedulePaint(b);
  return b;
}

function renderStreamEvent(d, box, ts) {
  const ev = d.event;
  if (!ev || typeof ev !== 'object') return;
  switch (ev.type) {
    case 'message_start':
      liveFinalizeAll();
      state.live = { msgId: (ev.message && ev.message.id) || '', blocks: [], cur: null };
      break;
    case 'content_block_start': {
      const cb = ev.content_block || {};
      const l = state.live;
      if (l && l.cur) liveFinalizeBlock(l.cur); // 新 block 开始，固化上一个（覆盖 text→text 等连续场景）
      if (cb.type === 'text') {
        const bubble = addMsg('msg-assistant', 'agent', box, ts);
        bubble.classList.add('streaming');
        const b = { kind: 'text', el: bubble.parentElement, bodyEl: bubble, buf: cb.text || '', done: false, taken: false, raf: null };
        livePush(b);
        liveSchedulePaint(b);
      } else if (cb.type === 'thinking') {
        liveThinkingBlock(box, ts, cb.thinking || '');
      } else {
        // tool_use 等：无增量渲染，等完整 assistant 事件（cur 已在上面固化）
      }
      break;
    }
    case 'content_block_delta': {
      const delta = ev.delta || {};
      const kind = delta.type === 'thinking_delta' ? 'thinking' : delta.type === 'text_delta' ? 'text' : null;
      if (!kind) break; // input_json_delta 等忽略
      const b = liveBlock(kind);
      if (!b) break;
      b.buf += kind === 'text' ? (delta.text || '') : (delta.thinking || '');
      liveSchedulePaint(b);
      break;
    }
    case 'content_block_stop': {
      const l = state.live;
      if (l && l.cur) liveFinalizeBlock(l.cur);
      break;
    }
    // message_delta/message_stop 无需处理：收尾由完整 assistant/result 事件承担
  }
}

// box defaults to the live message list; history pages render into a
// DocumentFragment which is then inserted at the top.
// opencode 的 token 级增量：后端把 message.part.delta 原样透出（只有
// field+delta，没有完整 part）。按 partID 聚进同一个气泡——同一 part 的
// 多次 delta 追加到同一处，换 part 则新起气泡。随后到达的完整
// message.part.updated（canonical assistant text block）会取代这个气泡里的
// 正文，因此流式与最终内容不会重复。
//
// 两个坑（都有 oc_empty_bubble.test.js 钉住）：
//  ① **纯空白前缀先不进 DOM**。opencode 每一步会在 reasoning 与工具之间吐一个
//     纯空白的 text part（实测正文就是 "\n\n"），如果 delta 一到就建气泡，随后
//     的完整 text 块会被 renderEvent 的「空正文过滤」跳过，气泡就永远挂着——
//     就是那串「只有时间戳、没有正文」的空气泡。等出现非空白内容再建气泡，
//     空 part 一点痕迹都不留。
//  ② **正文只画进自己的容器**（.oc-stream-seg），不画整个 .bubble。原因是工具
//     卡/thinking 会在正文收尾之前由 wrapInMsg 挂进同一个 .bubble（实测顺序：
//     text delta → thinking 块 → tool_use → text 结束），而正文的收尾是整段
//     innerHTML 替换；直接替换 .bubble 会把刚挂进来的工具卡一起擦掉，正是
//     「工具卡不见」。
function ocTextBubble(box, ts, text) {
  const bubble = addMsg('msg-assistant', 'agent', box, ts);
  const seg = document.createElement('div');
  seg.className = 'oc-stream-seg streaming';
  bubble.appendChild(seg);
  return {
    kind: 'text', el: bubble.parentElement, bodyEl: seg,
    buf: text, done: false, taken: false, raf: null,
  };
}

function renderOcTextDelta(d, box, ts) {
  const partId = d.partID || d.messageID;
  const text = d.delta || '';
  if (!partId || !text) return;
  if (state.ocPartID !== partId) {
    // 新 part：固化上一个气泡（如果建过）
    if (state.ocBubble) liveFinalizeBlock(state.ocBubble);
    state.ocBubble = null;
    state.ocPartID = partId;
    state.ocBuf = '';
  }
  state.ocBuf += text;
  if (!state.ocBuf.trim()) return; // 仍是纯空白（坑 ①）：先不建气泡
  if (!state.ocBubble) {
    state.ocBubble = ocTextBubble(box, ts, state.ocBuf);
  } else {
    state.ocBubble.buf = state.ocBuf;
  }
  liveSchedulePaint(state.ocBubble);
}

// opencode 的推理增量。v2 把 reasoning 和正文分成两个事件命名空间
// （session.reasoning.* / session.text.*），所以这里的增量必定是思考内容，不会
// 像 v1 那样和回答混在同一个 field 里。它复用 claude thinking_delta 的 live
// 块，完整 thinking 块到达时由既有的 liveTake('thinking') 原样替换。
function renderOcReasoningDelta(d, box, ts) {
  const text = d.delta || '';
  if (!text) return;
  // liveTake 只把被替换的块标成 taken，不清 cur；而 opencode 没有 claude 的
  // content_block_start/stop 来收尾，所以完整 thinking 块到达后 cur 仍指着那个
  // 已移出 DOM 的块。必须跳过 taken 的块另起一个，否则新一段思考会被追加进一个
  // 看不见的节点。
  const b = liveBlock('thinking');
  if (b && !b.taken) {
    b.buf += text;
    liveSchedulePaint(b);
    return;
  }
  liveThinkingBlock(box, ts, text);
}

// ---------- Pi token-level streaming (pi_text_delta / pi_thinking_delta) ----------
// Pi's `message_update` events explicitly separate text_delta / thinking_delta
// and carry a contentIndex; the backend mints a streamID at message_start and
// tags the complete assistant blocks at message_end with pi_stream_id /
// pi_index. Complete blocks replace the matching live block IN PLACE, so text
// and thinking both stream without duplicate bubbles or block reordering.
// Refresh replay has no deltas and just renders the complete blocks.

function piIsStreamControlEvent(ev) {
  if (!ev || ev.kind !== 'stream' || !ev.data) return false;
  const t = ev.data.type;
  return t === 'pi_stream_start' || t === 'pi_text_delta' || t === 'pi_thinking_delta'
    || t === 'pi_stream_complete' || t === 'pi_stream_discard'
    || t === 'pi_tool_prepare' || t === 'pi_tool_prepare_delta' || t === 'pi_tool_progress'
    || t === 'pi_retry_start' || t === 'pi_retry_end'
    || t === 'pi_compaction_start' || t === 'pi_compaction_end';
}

function piStreamDropBlock(b) {
  if (!b) return;
  if (b.paintTimer) { clearTimeout(b.paintTimer); b.paintTimer = null; }
  if (b.raf) { cancelAnimationFrame(b.raf); b.raf = null; }
  if (b.kind === 'tool' && b.id && state.toolBlocks && state.toolBlocks[b.id] === b.el) {
    delete state.toolBlocks[b.id];
  }
  if (b.el && b.el.isConnected) {
    const host = b.el.closest ? b.el.closest('.msg-assistant') : null;
    b.el.remove();
    if (host && host.isConnected) {
      const bubble = host.querySelector('.bubble');
      if (bubble && !bubble.children.length) host.remove();
    }
  }
  b.el = null;
  b.done = true;
}

function piStreamFinalizeBlock(b) {
  if (!b || b.taken || b.done) return;
  if (b.kind === 'tool') { piStreamDropBlock(b); return; } // unfinished pending call card
  if (!b.bodyEl) { b.done = true; return; } // 纯空白前缀从未建 DOM
  liveFinalizeBlock(b);
}

function piStreamFinalizeAll() {
  const st = state.piStream;
  if (!st) return;
  for (const b of st.blocks) piStreamFinalizeBlock(b);
  state.piStream = null;
}

function piStreamDiscardAll() {
  const st = state.piStream;
  if (st) {
    for (const b of st.blocks) piStreamDropBlock(b);
  }
  state.piStream = null;
  state.piToolOut = {};
}

function piStreamBegin(id) {
  if (state.piStream) piStreamFinalizeAll();
  state.piStream = { id: String(id), blocks: [] };
  return state.piStream;
}

function piStreamFor(id) {
  if (!id) return null;
  id = String(id);
  if (!state.piStream || state.piStream.id !== id) piStreamBegin(id);
  return state.piStream;
}

function piStreamFindBlock(st, index, kind) {
  for (const b of st.blocks) {
    if (b.index === index && b.kind === kind) return b;
  }
  return null;
}

function piStreamNewBlock(st, index, kind) {
  const b = {
    kind, index, streamID: st.id, buf: '', el: null, bodyEl: null,
    done: false, taken: false, raf: null, paintTimer: null, lastPaintAt: 0,
  };
  st.blocks.push(b);
  return b;
}

// 正文只画进自己的 .pi-stream-seg：thinking / 工具卡可能在正文收尾前挂进同一个
// .bubble，直接替换 .bubble 会把它们擦掉（同 opencode oc-stream-seg 的教训）。
function piStreamTextBubble(b, box, ts) {
  const bubble = addMsg('msg-assistant', 'agent', box, ts);
  const seg = document.createElement('div');
  seg.className = 'pi-stream-seg streaming';
  bubble.appendChild(seg);
  b.el = bubble.parentElement;
  b.bodyEl = seg;
  return b;
}

function piStreamThinkingBlock(b, box, ts) {
  const details = document.createElement('details');
  details.className = 'tool-block thinking-block';
  details.open = true;
  const summary = document.createElement('summary');
  summary.textContent = 'thinking…';
  const body = document.createElement('div');
  body.className = 'tool-body streaming';
  details.append(summary, body);
  wrapInMsg(details, box, ts);
  b.el = details;
  b.bodyEl = body;
  return b;
}

function renderPiStreamStart(d) {
  if (!d || !d.streamID) return;
  piStreamBegin(d.streamID);
}

function renderPiTextDelta(d, box, ts) {
  const id = d && d.streamID;
  const delta = d && d.delta;
  if (!id || typeof delta !== 'string' || !delta) return;
  const st = piStreamFor(id);
  const index = Number.isInteger(d.index) ? d.index : 0;
  let b = piStreamFindBlock(st, index, 'text');
  if (b && b.taken) return;
  if (!b) b = piStreamNewBlock(st, index, 'text');
  b.buf += delta;
  if (!b.bodyEl) {
    if (!b.buf.trim()) return; // 纯空白前缀不建空气泡，出现正文时连前缀一起画
    piStreamTextBubble(b, box, ts);
  }
  liveSchedulePaint(b);
}

function renderPiThinkingDelta(d, box, ts) {
  const id = d && d.streamID;
  const delta = d && d.delta;
  if (!id || typeof delta !== 'string' || !delta) return;
  const st = piStreamFor(id);
  const index = Number.isInteger(d.index) ? d.index : 0;
  let b = piStreamFindBlock(st, index, 'thinking');
  if (b && b.taken) return;
  if (!b) b = piStreamNewBlock(st, index, 'thinking');
  b.buf += delta;
  if (!b.bodyEl) {
    if (!b.buf.trim()) return;
    piStreamThinkingBlock(b, box, ts);
  }
  liveSchedulePaint(b);
}

// Pi toolcall_start：先挂一张轻量占位卡（工具名 + 参数生成中），完整
// tool_use 的 canonical 事件到达后由 renderToolUse 就地替换。
function renderPiToolPrepare(d, box, ts) {
  const id = d && d.streamID;
  if (!id) return;
  const st = piStreamFor(id);
  const index = Number.isInteger(d.index) ? d.index : 0;
  let b = piStreamFindBlock(st, index, 'tool');
  if (b && b.taken) return;
  if (b && b.el) return;
  const name = (d && d.name) || 'tool';
  const callId = (d && d.id) || ('pi-pending-' + id + '-' + index);
  const details = document.createElement('details');
  details.className = 'tool-block tool-running pi-tool-pending';
  details.dataset.tool = name;
  const summary = document.createElement('summary');
  const status = document.createElement('span'); status.className = 'tool-status'; status.textContent = '●';
  const nm = document.createElement('span'); nm.className = 'tool-name'; nm.textContent = name;
  const stText = document.createElement('span'); stText.className = 'tool-summary-text'; stText.textContent = '生成参数中…';
  const elapsed = document.createElement('span'); elapsed.className = 'tool-elapsed';
  summary.append(status, nm, stText, elapsed);
  const body = document.createElement('div');
  body.className = 'tool-body';
  const pre = document.createElement('pre'); pre.className = 'pi-tool-args';
  body.appendChild(pre);
  details.append(summary, body);
  wrapInMsg(details, box, ts);
  if (!b) b = piStreamNewBlock(st, index, 'tool');
  b.id = callId;
  b.name = name;
  b.el = details;
  b.bodyEl = pre;
  b.buf = '';
  if (state.toolBlocks) state.toolBlocks[callId] = details;
}

function renderPiToolPrepareDelta(d) {
  const id = d && d.streamID;
  if (!id || state.piStream == null || state.piStream.id !== String(id)) return;
  const index = Number.isInteger(d.index) ? d.index : 0;
  const b = piStreamFindBlock(state.piStream, index, 'tool');
  if (!b || b.taken || b.done) return;
  b.buf += (d && d.delta) || '';
  if (b.bodyEl) b.bodyEl.textContent = b.buf.length > 4000 ? b.buf.slice(0, 4000) + '…' : b.buf;
}

// 工具执行中的实时部分输出：卡片已存在就直接塞进卡片 body 的 .tool-live-out；
// 若进度先到（卡片未建），先缓存到 state.piToolOut，renderToolUse 建卡后补上。
function applyPiToolOut(card, text) {
  if (!card) return;
  const body = card.querySelector('.tool-body');
  if (!body) return;
  let out = body.querySelector(':scope > .tool-live-out');
  if (!out) {
    out = document.createElement('pre');
    out.className = 'tool-live-out';
    body.appendChild(out);
  }
  out.textContent = text;
  if (card.classList.contains('tool-running')) {
    const st = card.querySelector('.tool-status');
    if (st) st.textContent = '●';
  }
}

function renderPiToolProgress(d) {
  const id = d && d.toolCallId;
  if (!id) return;
  const text = typeof d.output === 'string' ? d.output : '';
  if (!text) return;
  const clipped = text.length > 8000 ? text.slice(0, 8000) + '\n…' : text;
  state.piToolOut = state.piToolOut || {};
  state.piToolOut[id] = clipped;
  const card = state.toolBlocks && state.toolBlocks[id];
  if (card && card.isConnected) applyPiToolOut(card, clipped);
}

// ---- Pi transient status / durable compaction summary blocks ----
function piNoteLine(box, key) {
  const host = box || $('#messages');
  if (!host) return null;
  let el = host.querySelector(`.pi-status-line[data-pi-status="${key}"]`);
  if (!el) {
    el = document.createElement('div');
    el.className = 'meta-line pi-status-line';
    el.dataset.piStatus = key;
    host.appendChild(el);
  }
  return el;
}

function piRemoveNote(box, key) {
  const host = box || $('#messages');
  const el = host && host.querySelector(`.pi-status-line[data-pi-status="${key}"]`);
  if (el) el.remove();
}

function piReasonLabel(reason) {
  switch (reason) {
    case 'threshold': return '上下文超过阈值';
    case 'manual': return '手动压缩';
    case 'overflow': return '上下文溢出恢复';
    case 'branchSummary': return '分支摘要';
    default: return reason || '自动';
  }
}

function renderPiRetryStart(d, box) {
  const line = piNoteLine(box, 'retry');
  if (!line) return;
  const what = d && d.scope === 'summary' ? '摘要生成' : '模型请求';
  const attempt = d && d.attempt ? `第 ${d.attempt}${d.maxAttempts ? '/' + d.maxAttempts : ''} 次，` : '';
  const delay = d && d.delayMs ? `${d.delayMs >= 1000 ? (d.delayMs / 1000).toFixed(d.delayMs % 1000 ? 1 : 0) + ' 秒' : d.delayMs + ' 毫秒'}后` : '';
  const err = d && d.errorMessage ? `：${d.errorMessage}` : '';
  line.textContent = `⟳ ${what}失败，${attempt}${delay}重试${err}`;
  line.classList.remove('pi-status-ok', 'pi-status-err');
}

function renderPiRetryEnd(d, box) {
  const line = piNoteLine(box, 'retry');
  if (!line) return;
  if (d && d.success) {
    line.textContent = `✓ 重试成功${d.attempt ? `（第 ${d.attempt} 次）` : ''}`;
    line.classList.add('pi-status-ok');
    line.classList.remove('pi-status-err');
  } else {
    const err = d && d.finalError ? `：${d.finalError}` : '';
    line.textContent = `✗ 重试失败${err}`;
    line.classList.add('pi-status-err');
    line.classList.remove('pi-status-ok');
  }
}

function renderPiCompactionStart(d, box) {
  const line = piNoteLine(box, 'compaction');
  if (!line) return;
  line.textContent = `🗜 正在压缩上下文（${piReasonLabel(d && d.reason)}）…`;
  line.classList.remove('pi-status-ok', 'pi-status-err');
}

function renderPiCompactionEnd(d, box) {
  const line = piNoteLine(box, 'compaction');
  if (!line) return;
  if (d && d.ok) {
    line.remove(); // the durable pi_summary block that follows takes over
  } else if (d && d.aborted) {
    line.textContent = `上下文压缩已取消（${piReasonLabel(d.reason)}）`;
  } else {
    line.textContent = `✗ 上下文压缩失败${d && d.errorMessage ? '：' + d.errorMessage : ''}`;
    line.classList.add('pi-status-err');
  }
}

function renderPiSummary(d, box) {
  if (!d || !String(d.summary || '').trim()) return;
  const host = box || $('#messages');
  const details = document.createElement('details');
  details.className = 'pi-summary';
  const summary = document.createElement('summary');
  const label = d.subtype === 'branch_summary' ? '分支摘要' : '上下文摘要';
  let tok = '';
  if (typeof d.tokensBefore === 'number' && d.tokensBefore > 0) {
    tok = ` · 压缩前约 ${d.tokensBefore.toLocaleString()} tokens`;
  }
  summary.textContent = `${label}${tok}`;
  const body = document.createElement('div');
  body.className = 'pi-summary-body';
  body.innerHTML = md(d.summary || '');
  details.append(summary, body);
  host.appendChild(details);
}

// 完整 assistant 块到达时按 (streamID, contentIndex, kind) 精确取走 live 块。
// 返回 null 表示不是本流的块（或元数据缺失），调用方退回既有的通用路径。
function piTakeLiveBlock(streamID, index, kind) {
  const st = state.piStream;
  if (!st || !streamID || st.id !== String(streamID)) return null;
  const ix = Number(index);
  if (!Number.isInteger(ix)) return null;
  for (const b of st.blocks) {
    if (b.kind === kind && b.index === ix && !b.taken) {
      b.taken = true;
      if (b.paintTimer) { clearTimeout(b.paintTimer); b.paintTimer = null; }
      if (b.raf) { cancelAnimationFrame(b.raf); b.raf = null; }
      return b;
    }
  }
  return null;
}

// 用最终 markdown 就地替换流式正文段（保留同一气泡里的兄弟节点）；去掉
// .pi-stream-seg 包装后 DOM 与刷新回放完全同形。
function piFinalizeTextLiveBlock(b, text) {
  const seg = b && b.bodyEl;
  if (!seg || !seg.parentNode) return false;
  const parent = seg.parentNode;
  const tmp = document.createElement('div');
  tmp.innerHTML = md(text);
  const frag = document.createDocumentFragment();
  while (tmp.firstChild) frag.appendChild(tmp.firstChild);
  seg.classList.remove('streaming');
  parent.replaceChild(frag, seg);
  b.buf = text;
  b.done = true;
  b.bodyEl = null;
  return true;
}

function piStreamComplete(d) {
  const id = d && d.streamID;
  const st = state.piStream;
  if (!st || (id && st.id !== String(id))) return;
  // Normal path: every displayable block was taken and replaced in place by its
  // canonical assistant event. Anything left is an empty/ignored block: keep
  // whatever was already painted, just settle it and clear the stream state.
  for (const b of st.blocks) piStreamFinalizeBlock(b);
  state.piStream = null;
}

function piStreamDiscard(d) {
  const id = d && d.streamID;
  const st = state.piStream;
  if (!st || (id && st.id !== String(id))) return;
  for (const b of st.blocks) piStreamDropBlock(b);
  state.piStream = null;
  state.piToolOut = {};
}

// 单条事件渲染失败不能拖垮整段回放。renderEvent 里全是 DOM 手术（md 的代码块壳、
// 工具卡片配对、流式气泡替换），历史内容又是模型自由输出的文本——一旦某条抛错，
// flushHistory 的循环会当场中断，用户看到的是"对话到一半就没了"，而且完全不知道
// 是哪条消息出的问题。这里兜住：占位一行说明跳过了哪条，其余事件继续渲染。
function safeRenderEvent(ev, box) {
  try {
    renderEvent(ev, box);
  } catch (err) {
    const what = (err && err.name) || 'Error';
    console.warn('renderEvent 失败，已跳过该事件', ev && ev.kind, err);
    try {
      const host = box || $('#messages');
      const line = document.createElement('div');
      line.className = 'meta-line';
      line.textContent = `⚠️ 一条消息渲染失败（${what}），已跳过，其余内容不受影响`;
      host.appendChild(line);
    } catch (_) { /* 连占位都放不下就算了，不能再抛 */ }
  }
}

// 错误横幅：长文本必须折叠，否则能把主对话整个盖掉。
//
// #error-banner 在 <footer id="composer"> 里，而 composer 是 position:absolute 的浮层
// （浮在 #messages 之上，z-index:10）。banner 原本 white-space:pre-wrap 且不限高，
// 一条 CLI 崩溃堆栈（node OOM 有 40+ 帧、几千行）灌进去，banner 就长到几千像素：
//   ① 从底部向上溢出，把主对话盖得看不见；
//   ② syncComposerSpace() 按 composer 的 offsetHeight 给 #messages 设 padding-bottom，
//      同样被撑成几千 px，消息被顶到视口外。
// 所以：短的照旧整段显示；长的默认折叠成「摘要 + 展开全文」，展开后也只占有限的
// 视口高度并在内部滚动——限高是硬约束，任何情况下都不许盖住主对话。
const ERROR_INLINE_MAX_CHARS = 400;
const ERROR_INLINE_MAX_LINES = 6;

// 摘要取第一行"像错误"的行。node 的 OOM 首行是 "<--- Last few GCs --->" 这类噪声，
// 真正有用的是后面那行 "FATAL ERROR: ... JavaScript heap out of memory"。
function errorSummary(text) {
  const noise = /^\s*(<[-=]{2,}|={2,})/;
  const lines = String(text).split('\n');
  let pick = lines.find((l) => /error/i.test(l) && !noise.test(l));
  if (!pick) pick = lines.find((l) => l.trim() && !noise.test(l));
  return (pick || '出错了').trim();
}

// 所有写 #error-banner 的地方都走这里，长短按同一套规则渲染。
function setErrorBanner(text, opts) {
  const banner = $('#error-banner');
  if (!banner) return;
  const o = opts || {};
  banner.textContent = '';
  banner.classList.toggle('warning', !!o.warning);
  const raw = text == null ? '' : String(text);
  const lines = raw.split('\n');
  if (raw.length <= ERROR_INLINE_MAX_CHARS && lines.length <= ERROR_INLINE_MAX_LINES) {
    const pre = document.createElement('div');
    pre.className = 'err-text';
    pre.textContent = raw || o.fallback || 'unknown error';
    banner.appendChild(pre);
  } else {
    const head = document.createElement('div');
    head.className = 'err-head';
    const sum = document.createElement('span');
    sum.className = 'err-summary';
    sum.textContent = errorSummary(raw);
    sum.title = errorSummary(raw);
    const btn = document.createElement('button');
    btn.className = 'err-toggle';
    btn.type = 'button';
    btn.textContent = '展开全文';
    head.appendChild(sum);
    head.appendChild(btn);
    banner.appendChild(head);

    const full = document.createElement('div');
    full.className = 'err-full';
    full.textContent = raw;
    banner.appendChild(full);

    btn.addEventListener('click', () => {
      const open = full.classList.toggle('open');
      btn.textContent = open ? '收起' : '展开全文';
    });
  }
  banner.classList.remove('hidden');
}

// 用户消息里的图片：事件只存文件名（见 runner.Message.ImageNames），图片本体在
// 会话上传目录里，经 /api/sessions/{id}/uploads/{name} 取回（server 的
// handleSessionUpload）。乐观气泡用的是本地 base64，回放/刷新后走这里，所以切
// 会话回来图片仍在。
//
// 排版：图片在上、正文在下成块。单图放大展示（宽不超气泡、高封顶），多图走
// 等宽两列网格（最后一行不足时左对齐）。每张图裹一个 <button>：天然可 Tab
// 聚焦、Enter/空格打开；加载中显示骨架、失败显示占位图标；点击开页面级灯箱。
function userImageSrc(name) {
  return `/api/sessions/${state.current.id}/uploads/${encodeURIComponent(name)}`;
}

// 单图展示上限，与 style.css 里 .user-imgs.n1 .user-img .thumb 的 max-* 保持一致。
const USER_IMG_MAX_W = 360;
const USER_IMG_MAX_H = 340;

// 单图在加载完成后按原始比例算一个落定的宽度并写成行内样式：否则 CSS 里的
// max-width:100% 在 shrink-to-fit 阶段会被当成 none，内联块会按原图宽度撑开，
// 图片右边留出一条空白。高度交给 aspect-ratio（宽已定 + height:auto）与
// max-height:340px 兜底；宽度的 max-width:100% 让窄屏还能等比缩小。
function sizeSingleUserImage(im) {
  const nw = im.naturalWidth || 0;
  const nh = im.naturalHeight || 0;
  if (!nw || !nh) return;
  const scale = Math.min(USER_IMG_MAX_W / nw, USER_IMG_MAX_H / nh, 1);
  im.style.width = Math.max(1, Math.round(nw * scale)) + 'px';
}

function buildUserImage(src, label) {
  const wrap = document.createElement('button');
  wrap.type = 'button';
  wrap.className = 'user-img loading';
  wrap.setAttribute('aria-label', label);
  const im = document.createElement('img');
  im.className = 'thumb';
  im.alt = '';
  im.decoding = 'async';
  im.src = src;
  im.addEventListener('load', () => {
    const boxEl = wrap.parentElement;
    if (boxEl && boxEl.classList.contains('n1')) sizeSingleUserImage(im);
    wrap.classList.remove('loading');
  }, { once: true });
  im.addEventListener('error', () => {
    wrap.classList.remove('loading');
    wrap.classList.add('error');
    wrap.setAttribute('aria-label', '图片加载失败');
  }, { once: true });
  wrap.appendChild(im);
  wrap.addEventListener('click', () => {
    if (!wrap.classList.contains('error')) openUserImageLightbox(src, label);
  });
  return wrap;
}

function appendUserImages(bubble, srcs) {
  const box = document.createElement('div');
  box.className = 'user-imgs n' + Math.min(srcs.length, 4);
  srcs.forEach((src, i) => {
    box.appendChild(buildUserImage(src, '查看图片 ' + (i + 1) + '/' + srcs.length));
  });
  bubble.appendChild(box);
}

function renderUserImages(bubble, names) {
  if (!Array.isArray(names) || !names.length || !state.current) return;
  appendUserImages(bubble, names.map((name) => userImageSrc(name)));
}

// 图片在上、正文在下：两条路径（回放/实时与乐观气泡）都按这个顺序追加。
function appendUserContent(bubble, text, names) {
  renderUserImages(bubble, names);
  if (text) bubble.appendChild(document.createTextNode(text));
}

// 页面级图片灯箱：所有用户消息图片共用一份，第一次点击才创建。Esc / 点遮罩 /
// 关闭按钮都能关；关闭后把焦点还给刚才那张缩略图。
let userImgLightbox = null;
let userImgLightboxReturnFocus = null;

function ensureUserImageLightbox() {
  if (userImgLightbox) return userImgLightbox;
  const mask = document.createElement('div');
  mask.className = 'user-img-lightbox hidden';
  mask.setAttribute('role', 'dialog');
  mask.setAttribute('aria-modal', 'true');
  mask.setAttribute('aria-label', '图片预览');
  const im = document.createElement('img');
  im.alt = '';
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'uib-close';
  close.setAttribute('aria-label', '关闭预览');
  close.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
  close.addEventListener('click', closeUserImageLightbox);
  mask.appendChild(im);
  mask.appendChild(close);
  mask.addEventListener('click', (e) => {
    if (e.target === mask) closeUserImageLightbox();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !mask.classList.contains('hidden')) {
      e.stopPropagation();
      closeUserImageLightbox();
    }
  }, true);
  document.body.appendChild(mask);
  userImgLightbox = mask;
  return mask;
}

function openUserImageLightbox(src, label) {
  const mask = ensureUserImageLightbox();
  const im = mask.querySelector('img');
  im.src = src;
  im.alt = label || '图片预览';
  userImgLightboxReturnFocus = document.activeElement;
  mask.classList.remove('hidden');
  mask.querySelector('.uib-close').focus();
}

function closeUserImageLightbox() {
  if (!userImgLightbox || userImgLightbox.classList.contains('hidden')) return;
  userImgLightbox.classList.add('hidden');
  userImgLightbox.querySelector('img').removeAttribute('src');
  const back = userImgLightboxReturnFocus;
  userImgLightboxReturnFocus = null;
  if (back && typeof back.focus === 'function' && document.contains(back)) back.focus();
}

// ---------- 如流（InfoFlow）订阅事件 ----------
// 如流桥接网关把订阅事件当作一轮 user 消息投进来：source=infoflow，正文是
// [EVENT_TASK] + [EVENT_METADATA] + [EXECUTION_GUIDE] + [SOURCE_EVENT] 的完整
// 信封（常 1 万～2 万字）。它和「如流直通 IM」共用 source=infoflow，靠信封里
// 的 [EVENT_TASK]/[EVENT_METADATA] 区分：普通 IM 消息没有这两个标记，仍走
// 右侧用户气泡。旧事件可能没带 source，回退看文本前缀（[InfoFlow 桥接] 或
// 直接以 [EVENT_TASK] 开头）。
const INFOFLOW_EVENT_NAMES = {
  'infoflow:calendar:meeting:end_v1': '会议结束',
  'infoflow:calendar:meeting:start_v1': '会议开始',
  'infoflow:calendar:meeting:reminder_v1': '会议提醒',
  'infoflow:calendar:event:start_v1': '日程开始',
  'infoflow:calendar:event:end_v1': '日程结束',
  'infoflow:calendar:event:reminder_v1': '日程提醒',
};

// subscription_type → 中文事件名。已知类型查表；未知类型退回最后两段
// （去掉 _vN 版本后缀），例如 foo:bar:baz_v1 → 「bar · baz」。
function infoflowEventName(type) {
  const t = String(type || '').trim();
  if (!t) return '未知事件';
  if (INFOFLOW_EVENT_NAMES[t]) return INFOFLOW_EVENT_NAMES[t];
  const parts = t.split(':').filter(Boolean);
  if (!parts.length) return '未知事件';
  return parts.slice(-2).map((s) => s.replace(/_v\d+$/i, '')).join(' · ');
}

// 识别并解析如流订阅事件（EVENT_TASK 信封）。普通如流 IM 消息返回 null。
function parseInfoflowEventTask(d) {
  if (!d || typeof d !== 'object') return null;
  // A2A 消息的正文本身也可能引用这些标记（比如用户在任务里贴了样例），
  // source=a2a 一律不认。
  if (d.source === 'a2a') return null;
  const text = typeof d.text === 'string' ? d.text : (typeof d.body === 'string' ? d.body : '');
  if (!text.includes('[EVENT_TASK]') || !text.includes('[EVENT_METADATA]')) return null;
  const head = text.trimStart();
  const fromInfoflow = d.source === 'infoflow' ||
    text.includes('[InfoFlow 桥接]') ||
    head.startsWith('[EVENT_TASK]');
  if (!fromInfoflow) return null;
  const block = (text.match(/\[EVENT_METADATA\]([\s\S]*?)\[\/EVENT_METADATA\]/) || [])[1] || '';
  const field = (name) => {
    const m = block.match(new RegExp('^\\s*' + name + '\\s*:\\s*(.+?)\\s*$', 'm'));
    return m ? m[1].trim() : '';
  };
  const taskId = field('task_id');
  const subscriptionId = field('subscription_id');
  const subscriptionType = field('subscription_type');
  return {
    text,
    taskId,
    subscriptionId,
    subscriptionType,
    eventName: infoflowEventName(subscriptionType),
  };
}

// ---------- 如流消息折叠壳 ----------
// 订阅事件与普通 IM 共用：整行长条、默认折叠。summary 两行——标题行
// （chevron / 标题 / 状态 / 右侧来源）和预览行（时间 / 类型 chip / 正文预览），
// 展开后隐藏预览、露出原有内容。用原生 <details>，键盘 Enter/Space 可操作；
// click 里 preventDefault 后手动切换，保证各端行为一致（jsdom 也能测）。
function infoflowPreviewLine(text, max) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  const cap = max || 160;
  return s.length > cap ? s.slice(0, cap) + '…' : s;
}

// 折叠行只展示 HH:MM（与 worker 回报组 time 宽度一致）；完整时间进 title。
function infoflowFoldTime(ts) {
  const full = ts ? formatMsgTime(ts) : '';
  return full.length >= 16 ? full.slice(11, 16) : full;
}

function addInfoflowRow(group, kind, cls, opts) {
  const details = document.createElement('details');
  details.className = `if-fold if-rep ${cls}`;
  const head = document.createElement('summary');
  head.className = 'if-fold-head';

  const top = document.createElement('span');
  top.className = 'if-fold-top';
  const chev = document.createElement('span');
  chev.className = 'if-fold-chev';
  // 与 worker 回报折叠（.pa-fold-h .chev）同一枚 13px chevron。
  chev.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>';
  const title = document.createElement('span');
  title.className = 'if-fold-title';
  title.textContent = opts.title || '';
  const state = document.createElement('span');
  state.className = 'if-fold-state';
  const source = document.createElement('span');
  source.className = 'if-fold-source';
  source.textContent = opts.source || 'InfoFlow';
  top.append(chev, title, state, source);

  const preview = document.createElement('span');
  preview.className = 'if-fold-preview';
  if (opts.ts) {
    const time = document.createElement('span');
    time.className = 'if-fold-time';
    time.textContent = infoflowFoldTime(opts.ts);
    time.title = formatMsgTime(opts.ts);
    preview.appendChild(time);
  }
  const chip = document.createElement('span');
  chip.className = 'if-chip';
  chip.textContent = opts.chip || '';
  const previewText = document.createElement('span');
  previewText.className = 'if-fold-text';
  previewText.textContent = opts.preview || '';
  preview.append(chip, previewText);
  head.append(top, preview);

  const body = document.createElement('div');
  body.className = 'if-fold-body';
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  body.appendChild(bubble);
  details.append(head, body);

  const sync = () => {
    const open = details.open;
    state.textContent = open ? '已展开' : '已折叠';
    preview.hidden = open;
  };
  head.addEventListener('click', (e) => {
    e.preventDefault(); // 关掉原生 toggle，统一走这里（键盘 Enter/Space 也走 click）
    details.open = !details.open;
    sync();
  });
  details.addEventListener('toggle', sync);
  sync();
  group.body.appendChild(details);
  group.counts[kind] = (group.counts[kind] || 0) + 1;
  updateInfoflowGroupHead(group);
  return { el: details, details, head, bubble, titleEl: title, stateEl: state, previewEl: preview, sourceEl: source };
}

// ---------- 如流消息组（两级折叠的外层） ----------
// 连续渲染的 source=infoflow 消息进同一个组；非如流消息（user/assistant/
// A2A/工具等）打断分组。外层默认展开、内层行默认折叠；用户手动折叠外层后，
// 后续新消息只更新计数，不再强制展开。
const INFOFLOW_GROUP_TYPES = [['dm', '私聊'], ['group', '群聊'], ['event', '订阅'], ['other', '消息']];
let infoflowGroupByBox = new WeakMap();

function activeInfoflowGroup(box) {
  const g = infoflowGroupByBox.get(box);
  if (g && g.el.parentNode === box) return g;
  if (g) infoflowGroupByBox.delete(box);
  return null;
}

function resetInfoflowGrouping(box) {
  if (box) infoflowGroupByBox.delete(box);
  else infoflowGroupByBox = new WeakMap();
}

function updateInfoflowGroupHead(g) {
  let total = 0;
  for (const [k] of INFOFLOW_GROUP_TYPES) total += g.counts[k] || 0;
  g.titleEl.textContent = `${total} 条如流消息`;
  g.chipsEl.textContent = '';
  for (const [k, label] of INFOFLOW_GROUP_TYPES) {
    const n = g.counts[k] || 0;
    if (!n) continue;
    const chip = document.createElement('span');
    chip.className = 'if-chip';
    chip.textContent = `${label} ${n}`;
    g.chipsEl.appendChild(chip);
  }
}

function ensureInfoflowGroup(box) {
  const cur = activeInfoflowGroup(box);
  if (cur) return cur;
  const div = document.createElement('div');
  div.className = 'msg if-group';
  const details = document.createElement('details');
  details.className = 'if-group-details';
  details.open = true; // 外层默认展开
  const head = document.createElement('summary');
  head.className = 'if-group-head';
  const top = document.createElement('span');
  top.className = 'if-group-top';
  const chev = document.createElement('span');
  chev.className = 'if-fold-chev if-group-chev';
  chev.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>';
  const title = document.createElement('b');
  title.className = 'if-group-title';
  const state = document.createElement('span');
  state.className = 'if-group-state';
  const chips = document.createElement('span');
  chips.className = 'if-group-chips';
  top.append(chev, title, state, chips);
  head.appendChild(top);
  const body = document.createElement('div');
  body.className = 'if-group-body';
  details.append(head, body);
  div.appendChild(details);
  box.appendChild(div);
  const g = { box, el: div, details, head, body, titleEl: title, stateEl: state, chipsEl: chips, counts: {} };
  const sync = () => {
    const open = details.open;
    state.textContent = open ? '已展开' : '已折叠';
  };
  head.addEventListener('click', (e) => {
    e.preventDefault();
    details.open = !details.open;
    sync();
  });
  details.addEventListener('toggle', sync);
  sync();
  div.__ifGroup = g;
  infoflowGroupByBox.set(box, g);
  updateInfoflowGroupHead(g);
  return g;
}

// 加载更早历史时，前插页与现有消息可能各形成一个组；边界相邻时把更早的
// 组并进较新的组（保留较新组上用户选择的展开状态），行顺序不变。
function mergeAdjacentInfoflowGroups(box) {
  let prev = null;
  for (const el of [...box.children]) {
    if (!el.classList || !el.classList.contains('if-group') || !el.__ifGroup) {
      prev = null;
      continue;
    }
    if (prev) {
      const older = prev.__ifGroup;
      const newer = el.__ifGroup;
      const rows = [...older.body.children];
      const first = newer.body.firstChild;
      for (const row of rows) newer.body.insertBefore(row, first);
      for (const k of Object.keys(older.counts)) {
        newer.counts[k] = (newer.counts[k] || 0) + older.counts[k];
      }
      older.el.remove();
      if (infoflowGroupByBox.get(newer.box) === older) infoflowGroupByBox.set(newer.box, newer);
      updateInfoflowGroupHead(newer);
    }
    prev = el;
  }
}

// 订阅事件行：summary 只放事件名/任务号；展开后是来源说明、事件类型、
// task_id、订阅 id，以及默认折叠的「查看事件原文」。不落成 .msg-user，
// 避免被顶部 pinned prompt 钉住。
function renderInfoflowEventTask(d, box, ts) {
  const info = parseInfoflowEventTask(d);
  if (!info) return false;
  const group = ensureInfoflowGroup(box || $('#messages'));
  const shortId = info.taskId ? info.taskId.slice(0, 8) : '';
  const row = addInfoflowRow(group, 'event', 'msg-infoflow', {
    title: `如流订阅事件 · ${info.eventName}`,
    chip: '订阅事件',
    source: 'InfoFlow',
    ts,
    preview: info.eventName + (shortId ? ` · 任务 ${shortId}` : ''),
  });
  const bubble = row.bubble;
  const lead = document.createElement('div');
  lead.className = 'if-lead';
  lead.textContent = '来自如流 IM，回复会发回如流';
  const meta = document.createElement('div');
  meta.className = 'if-meta';
  const typeCode = document.createElement('code');
  typeCode.textContent = info.subscriptionType || '未知类型';
  const taskCode = document.createElement('code');
  taskCode.textContent = shortId ? shortId + (info.taskId.length > 8 ? '…' : '') : '未知';
  if (info.taskId) taskCode.title = info.taskId;
  meta.append('事件类型 ', typeCode, ' · 任务 ', taskCode);
  if (info.subscriptionId) {
    const sub = document.createElement('span');
    sub.className = 'if-sub';
    sub.textContent = ` · 订阅 ${info.subscriptionId}`;
    meta.appendChild(sub);
  }
  const details = document.createElement('details');
  details.className = 'if-raw';
  const summary = document.createElement('summary');
  summary.textContent = `查看事件原文（${info.text.length.toLocaleString()} 字）`;
  const pre = document.createElement('pre');
  // 订阅信封常 1–2 万字。默认折叠还把整段文本塞进 DOM，等于每个事件多存一份
  // 纯文本；几十上百条事件就是几十 MB。第一次展开时才灌入（之后保留，重复
  // 开合不用反复复制大字符串）。
  let rawLoaded = false;
  const loadRaw = () => {
    if (rawLoaded) return;
    rawLoaded = true;
    pre.textContent = info.text; // 纯文本，不解析 markdown
  };
  summary.addEventListener('click', loadRaw);
  details.addEventListener('toggle', () => { if (details.open) loadRaw(); });
  details.append(summary, pre);
  bubble.append(lead, meta, details);
  return true;
}

// ---------- 如流（InfoFlow）普通 IM 消息 ----------
// 网关给普通私聊/群聊消息套了多层纯文本信封：[Access Guard]（群成员护栏）、
// [InfoFlow 桥接] 头、[InfoFlow Context]（userId/groupId/threadId/role 等）、
// [Bridge Security Policy]（群安全策略），每块以空行分隔，最后才是用户正文。
// 这里把这些前缀块剥掉，保留正文里的空行；没有 Context 的旧事件也能识别。
function infoflowContextField(block, name) {
  const m = block.match(new RegExp('^[ \\t]*' + name + '[ \\t]*:[ \\t]*(.*)$', 'm'));
  return m ? m[1].trim() : '';
}

// 取某个 [X] 块的内容（到第一个空行为止）。
function infoflowBlockBody(text, marker) {
  const src = String(text || '');
  const idx = src.indexOf(marker);
  if (idx < 0) return '';
  let rest = src.slice(idx + marker.length);
  const nl = rest.indexOf('\n');
  if (nl >= 0) rest = rest.slice(nl + 1);
  else return '';
  const blank = rest.match(/\r?\n[ \t]*\r?\n/);
  return blank ? rest.slice(0, blank.index) : rest;
}

// 剥掉信封前缀块。每块 = 标记行 + 直到第一个空行；块与块、块与正文之间都
// 以空行分隔，因此只按前缀顺序削，正文内部空行原样保留。
function stripInfoflowEnvelope(text) {
  let rest = String(text || '').replace(/^\uFEFF/, '').trimStart();
  const markers = ['[Access Guard]', '[InfoFlow 桥接]', '[InfoFlow Context]', '[Bridge Security Policy]'];
  // 上限只是防御异常输入；真实信封最多 4 块。
  for (let i = 0; i < 8; i++) {
    const marker = markers.find((m) => rest.startsWith(m));
    if (!marker) break;
    rest = rest.slice(marker.length);
    const blank = rest.match(/\r?\n[ \t]*\r?\n/);
    if (!blank) { rest = ''; break; }
    rest = rest.slice(blank.index + blank[0].length).trimStart();
  }
  return rest.trim();
}

function infoflowMessageLabel(info) {
  if (!info) return '如流消息';
  if (info.isGroup) {
    return '如流群聊 · ' + info.groupId + (info.userId ? ' · ' + info.userId : '');
  }
  if (info.userId) return '如流私聊 · ' + info.userId;
  return '如流消息';
}

// 识别并解析普通如流 IM 消息（非 EVENT_TASK 信封）。返回 null 表示不是。
function parseInfoflowMessage(d) {
  if (!d || typeof d !== 'object') return null;
  if (d.source !== 'infoflow') return null;
  const text = typeof d.text === 'string' ? d.text : (typeof d.body === 'string' ? d.body : '');
  if (!text.trim()) return null;
  // 订阅事件走事件气泡（parseInfoflowEventTask 已排除 A2A）。
  if (parseInfoflowEventTask(d)) return null;

  const ctx = infoflowBlockBody(text, '[InfoFlow Context]');
  const threadId = infoflowContextField(ctx, 'threadId');
  // Access Guard / threadId 作为旧事件（无 Context）的兜底来源。
  const guard = infoflowBlockBody(text, '[Access Guard]');
  const guardSender = infoflowContextField(guard, 'sender_user_id');
  const threadGroup = (threadId.match(/:group:([^:]+)/) || [])[1] || '';
  const threadUser = (threadId.match(/:user:([^:]+)/) || threadId.match(/:dm:([^:]+)/) || [])[1] || '';
  const userId = infoflowContextField(ctx, 'userId') || guardSender || threadUser;
  const groupId = infoflowContextField(ctx, 'groupId') || threadGroup || infoflowContextField(guard, 'groupId');
  const info = {
    text,
    body: stripInfoflowEnvelope(text),
    userId,
    groupId,
    threadId,
    role: infoflowContextField(ctx, 'role'),
    senderType: infoflowContextField(ctx, 'senderType'),
    isGroup: !!groupId,
  };
  info.label = infoflowMessageLabel(info);
  return info;
}

// 普通 IM 行：外层组整行（accent 色系），内层行默认折叠；展开后是现有
// 左侧 accent 正文（不再套第二层边框）。行上保留 .msg-user，顶部 pinned
// prompt 仍会钉住最后一条普通 IM；pinned 取 .bubble 里的清洗后正文。
function renderInfoflowMessage(d, box, ts) {
  const info = parseInfoflowMessage(d);
  if (!info) return false;
  const group = ensureInfoflowGroup(box || $('#messages'));
  const kind = info.isGroup ? 'group' : (info.userId ? 'dm' : 'other');
  const chipText = kind === 'group' ? '群聊' : (kind === 'dm' ? '私聊' : '消息');
  const row = addInfoflowRow(group, kind, 'msg-user msg-infoflow-im', {
    title: info.label,
    chip: chipText,
    source: info.isGroup ? '群 ' + info.groupId : 'InfoFlow',
    ts,
    preview: infoflowPreviewLine(info.body || '（空消息）'),
  });
  const tips = [];
  if (info.senderType) tips.push('senderType: ' + info.senderType);
  if (info.role) tips.push('role: ' + info.role);
  if (info.threadId) tips.push('threadId: ' + info.threadId);
  if (tips.length) row.head.title = tips.join('\n');
  row.bubble.innerHTML = md(info.body || '（空消息）');
  return true;
}

function setHistoryMigrating(on, text, warning) {
  const bar = $('#history-migrating');
  if (!bar) return;
  bar.classList.toggle('hidden', !on);
  bar.classList.toggle('warning', !!warning);
  const t = $('#history-migrating-text');
  if (t) t.textContent = on ? (text || '') : '';
}

function handleHistoryStatus(d) {
  const st = d && d.state;
  if (st === 'converting') {
    setHistoryMigrating(true, '正在把历史对话转换为新格式，首次可能需要几秒…');
  } else if (st === 'done') {
    setHistoryMigrating(false);
  } else if (st === 'error') {
    let msg = '历史转换失败，当前仍使用旧记录回放';
    if (d && d.error) msg += '：' + d.error;
    setHistoryMigrating(true, msg, true);
  }
}

function renderEvent(ev, box) {
  box = box || $('#messages');
  const d = ev.data;
  if (ev.kind === 'rewind') {
    // Replay-time marker: the server already truncated history, so just render.
    if (typeof resetInfoflowGrouping === 'function') resetInfoflowGrouping(box);
    appendRewindMarker(box, d && d.checkpoint, d && d.detail);
    return;
  }
  if (ev.kind === 'switch') {
    renderSwitchEvent(ev, box);
    return;
  }
  if (ev.kind === 'user') {
    if (typeof lockSwitchBackButtons === 'function') lockSwitchBackButtons();
    // A2A（会话间消息）入站：总线把消息当作一轮 user 事件落库，并带上
    // source/from/body。渲染成与 claude 原生 peer 消息同形的紫色气泡，
    // 轨迹视图里也归入 A2A 角色（见 trajectory.js 的 source==='a2a' 分支）。
    if (d && d.source === 'a2a') {
      if (typeof resetInfoflowGrouping === 'function') resetInfoflowGrouping(box);
      const bubble = addMsg('msg-peer', `⇢ 来自 ${escapeHtml(d.from || '另一个会话')}`, box, ev.ts);
      bubble.innerHTML = md(d.body || d.text || '');
      markPeerMsg(bubble, d.from, ev.ts, 'a2a', d.from_session);
      return;
    }
    // 看板抽屉 / worker 卡片详情来源：特殊卡片气泡（元信息折叠、正文突出、
    // 头部可点跳卡片）。旧消息没有 board_task_id 时按正文头部标签识别。
    const boardInfo = boardMsgParse(d);
    if (boardInfo) {
      if (typeof resetInfoflowGrouping === 'function') resetInfoflowGrouping(box);
      const last = box.lastElementChild;
      if (last && last.classList.contains('msg-optimistic')) last.remove();
      const boardBubble = boardMsgBubble(box, ev.ts, boardInfo, d.images);
      if (d && d.checkpoint) {
        const msgDiv = boardBubble.parentElement;
        msgDiv.dataset.checkpoint = d.checkpoint;
        addRewindBtn(msgDiv);
      }
      if (box === $('#messages')) refreshPinnedPrompt();
      return;
    }
    // 如流订阅事件 / 普通私聊群聊：进同一个「N 条如流消息」组（两级折叠）。
    if (renderInfoflowEventTask(d, box, ev.ts)) return;
    // 普通 IM 行保留 .msg-user，pinned prompt 仍能钉住清洗后的正文。
    if (renderInfoflowMessage(d, box, ev.ts)) {
      if (box === $('#messages')) refreshPinnedPrompt();
      return;
    }
    // 非如流用户消息打断当前组。
    if (typeof resetInfoflowGrouping === 'function') resetInfoflowGrouping(box);
    // Replace any pending optimistic bubble with the authoritative one.
    const last = box.lastElementChild;
    if (last && last.classList.contains('msg-optimistic')) last.remove();
    const bubble = addMsg('msg-user', '', box, ev.ts);
    appendUserContent(bubble, d.text, d.images);
    // A checkpoint uuid means this message can be rewound (files + dialogue).
    if (d && d.checkpoint) {
      const msgDiv = bubble.parentElement;
      msgDiv.dataset.checkpoint = d.checkpoint;
      addRewindBtn(msgDiv);
    }
    // User event authoritative bubble rendered → refresh pinned target
    if (box === $('#messages')) refreshPinnedPrompt();
  } else if (ev.kind === 'stream') {
    // assistant / 工具 / 子代理等任何可见消息都结束当前如流组。
    if (typeof resetInfoflowGrouping === 'function') resetInfoflowGrouping(box);
    if (d.type === 'system') {
      if (d.subtype === 'init') {
        if (Array.isArray(d.slash_commands) && state.current) {
          state.current.slash_commands = d.slash_commands;
          const key = (state.current.cli || '') + '\x00' + (state.current.cwd || '');
          state.slashCommandsCache[key] = d.slash_commands;
          try { localStorage.setItem('cc-webui:slash-cache', JSON.stringify(state.slashCommandsCache)); } catch (_) {}
        }
        const line = document.createElement('div');
        line.className = 'meta-line';
        line.textContent = `session ${String(d.session_id || '').slice(0, 8)} · model ${d.model || '?'} · ${d.cwd || ''}`;
        box.appendChild(line);
      }
      return; // ignore thinking_tokens and other system noise
    }
    if (d.type === 'assistant' && d.parent_tool_use_id) {
      // 子代理消息（Agent 工具派生）：聚合进按 parent_tool_use_id 分组的
      // 折叠卡片，不作为主对话气泡渲染。
      renderSubagentEvent(d, box, ev.ts);
    } else if (d.type === 'assistant' && d.message && Array.isArray(d.message.content)) {
      for (const block of d.message.content) {
        // 空消息过滤：无正文的 text/thinking 不占位（Claude 5 会发无文本 thinking，
        // 中断/空 delta 也会留下空壳），否则时间线被空白块切断。
        if (block.type === 'text') {
          // Pi：流式正文块带 pi_stream_id / pi_index，完整文本就地替换（换正文
          // 不换气泡、不挪位置，兄弟 thinking/工具卡不受影响）。
          const piLive = typeof piTakeLiveBlock === 'function'
            ? piTakeLiveBlock(block.pi_stream_id, block.pi_index, 'text') : null;
          if (piLive) {
            if (block.text && block.text.trim()) {
              if (piFinalizeTextLiveBlock(piLive, block.text)) continue;
              piLive.done = true;
            } else {
              if (piLive.bodyEl && piLive.bodyEl.isConnected) piLive.bodyEl.remove();
              if (piLive.el && piLive.el.isConnected && !piLive.el.querySelector('.bubble').children.length) piLive.el.remove();
              piLive.done = true;
              continue;
            }
          }
          if (!block.text || !block.text.trim()) {
            // 空正文不占位（Claude 5 会发无文本 thinking；opencode 每步还会在
            // reasoning 与工具之间吐一个纯空白的 text part，实测正文就是
            // "\n\n"）。流式占位必须一并收掉，否则会留下空气泡——见
            // scripts/frontend-tests/oc_empty_bubble.test.js。opencode 的纯空白
            // part 根本不会建 ocBubble（renderOcTextDelta 里纯空白前缀不进
            // DOM），这里若真有 ocBubble 只固化保留，绝不整颗删掉：那颗气泡里
            // 可能已经挂了 thinking / 工具卡。
            const lb = liveTake('text');
            if (lb) lb.el.remove();
            if (!block.id || state.ocPartID === block.id) {
              if (state.ocBubble) {
                liveFinalizeBlock(state.ocBubble);
                state.ocBubble = null;
              }
              state.ocPartID = '';
              state.ocBuf = '';
            }
            continue;
          }
          const lb = liveTake('text');
          if (lb) lb.el.remove(); // 完整版替换 live 气泡，避免重复
          // opencode 流式：完整 part 的 id 与正在累积的 partID 相同时，复用那个
          // 气泡（原文替换流式缓冲），否则会在正文上方留一个重复气泡。
          if (state.ocBubble && block.id && state.ocPartID === block.id) {
            const b = state.ocBubble;
            b.buf = block.text;
            liveFinalizeBlock(b);
            b.bodyEl.innerHTML = md(block.text);
            state.ocBubble = null;
            state.ocPartID = '';
            state.ocBuf = '';
            break;
          }
          const bubble = addMsg('msg-assistant', 'agent', box, ev.ts);
          bubble.innerHTML = md(block.text);
        } else if (block.type === 'tool_use') {
          if (!block.name) continue;
          renderToolUse(block, box, ev.ts);
        } else if (block.type === 'thinking') {
          const piLive = typeof piTakeLiveBlock === 'function'
            ? piTakeLiveBlock(block.pi_stream_id, block.pi_index, 'thinking') : null;
          const lb = piLive || liveTake('thinking');
          if (block.thinking && block.thinking.trim()) {
            const details = document.createElement('details');
            details.className = 'tool-block thinking-block';
            const summary = document.createElement('summary');
            summary.textContent = 'thinking…';
            const body = document.createElement('div');
            body.className = 'tool-body';
            body.textContent = block.thinking;
            details.append(summary, body);
            // 就地替换 live thinking：走 wrapInMsg 是「挂到最近一条 assistant
            // 消息」，而 opencode 的 text part 会插在中间（它会在正文气泡之后再
            // 收到完整 thinking 块），于是原消息里的 live 块被摘走后就剩一个空气
            // 泡，后到的工具卡又跟它分了家。就地替换既保住原气泡，也让同一事件的
            // thinking / 工具卡留在同一处。
            if (lb && lb.el && lb.el.isConnected) lb.el.replaceWith(details);
            else wrapInMsg(details, box, ev.ts);
            if (piLive) piLive.done = true;
          } else if (piLive) {
            if (piLive.el && piLive.el.isConnected) piLive.el.remove();
            piLive.done = true;
          } else if (lb) {
            liveFinalizeBlock(lb); // 完整版被后端 strip 成空，保留 live 版
          }
        }
      }
    } else if (d.type === 'pi_stream_start') {
      renderPiStreamStart(d);
    } else if (d.type === 'pi_text_delta') {
      renderPiTextDelta(d, box, ev.ts);
    } else if (d.type === 'pi_thinking_delta') {
      renderPiThinkingDelta(d, box, ev.ts);
    } else if (d.type === 'pi_stream_complete') {
      piStreamComplete(d);
    } else if (d.type === 'pi_stream_discard') {
      piStreamDiscard(d);
    } else if (d.type === 'pi_tool_prepare') {
      renderPiToolPrepare(d, box, ev.ts);
    } else if (d.type === 'pi_tool_prepare_delta') {
      renderPiToolPrepareDelta(d);
    } else if (d.type === 'pi_tool_progress') {
      renderPiToolProgress(d);
    } else if (d.type === 'pi_retry_start') {
      renderPiRetryStart(d, box);
    } else if (d.type === 'pi_retry_end') {
      renderPiRetryEnd(d, box);
    } else if (d.type === 'pi_compaction_start') {
      renderPiCompactionStart(d, box);
    } else if (d.type === 'pi_compaction_end') {
      renderPiCompactionEnd(d, box);
    } else if (d.type === 'pi_summary') {
      renderPiSummary(d, box);
    } else if (d.type === 'oc_text_delta') {
      renderOcTextDelta(d, box, ev.ts);
    } else if (d.type === 'oc_reasoning_delta') {
      renderOcReasoningDelta(d, box, ev.ts);
    } else if (d.type === 'stream_event') {
      renderStreamEvent(d, box, ev.ts);
    } else if (d.type === 'user' && d.origin && d.origin.kind === 'peer') {
      // 入站 peer 消息（其他会话 SendMessage 来的）：专用气泡，左边对齐、
      // 紫色描边以区别于自己的消息。body 是解码后的原文，按 md 渲染。
      const name = escapeHtml(d.origin.name || '另一个会话');
      const bubble = addMsg('msg-peer', `⇢ 来自 ${name}`, box, ev.ts);
      bubble.innerHTML = md(d.origin.body || '');
      markPeerMsg(bubble, d.origin.name, ev.ts, 'native');
    } else if (d.type === 'user' && d.parent_tool_use_id && d.message && Array.isArray(d.message.content)) {
      // 子代理的 tool_result：配对进对应卡片的工具视图（result 到得早于
      // 卡片创建时也会先把卡片壳建出来）
      const card = ensureSubagentCard(d.parent_tool_use_id, d, box, ev.ts);
      for (const b of d.message.content) {
        if (b && b.type === 'tool_result') renderToolResult(b, card.body, true);
      }
    } else if (d.type === 'user' && !d.parent_tool_use_id && d.message && Array.isArray(d.message.content)) {
      for (const block of d.message.content) {
        if (block && block.type === 'tool_result') renderToolResult(block, box);
      }
    } else if (d.type === 'result') {
      liveFinalizeAll(); // 兜底：未被完整 assistant 事件替换的 live block 固化保留
      const meta = document.createElement('div');
      meta.className = 'result-meta';
      const parts = [];
      if (d.subtype) parts.push(d.subtype);
      if (typeof d.duration_ms === 'number') parts.push(`${(d.duration_ms / 1000).toFixed(1)}s`);
      if (typeof d.total_cost_usd === 'number') parts.push(`$${d.total_cost_usd.toFixed(4)}`);
      if (d.usage) {
        const u = d.usage;
        parts.push(`tokens in:${u.input_tokens || 0} out:${u.output_tokens || 0}`);
      }
      meta.textContent = parts.join(' · ');
      box.appendChild(meta);
    }
  } else if (ev.kind === 'status') {
    // 翻旧页不能覆盖正在运行的会话状态。初次回放仍按尾页最新状态对齐。
    if (state.renderingHistory && box !== $('#messages')) return;
    if (d.state === 'turn_start') {
      updateStatusUI({ running: true, queued: 0 });
    } else if (d.state === 'goal_round' || d.state === 'goal_end') {
      // 目标状态由服务端判定：这里只回读一次会话把轮次/终态拉回来，不自己算。
      if (state.current && !state.renderingHistory) {
        api(`/api/sessions/${state.current.id}`).then((sess) => {
          applySession(sess);
          if (d.state === 'goal_end') {
            const msg = d.status === 'met' ? '自动续跑结束：目标已达标'
              : d.status === 'exhausted' ? '自动续跑结束：已达上限'
              : '自动续跑已停止';
            goalToast(msg, d.reason || '');
          }
        }).catch(() => {});
      }
    } else if (d.state === 'turn_end' || d.state === 'interrupted') {
      liveFinalizeAll(); // 中断时部分 block 永远等不到完整事件，固化已生成的内容
      updateStatusUI({ running: false, queued: 0 });
      // 一轮跑完，agent 可能改了一堆文件：刷新工作区面板的 git 改动标记、
      // 文件树（新增/删除的条目）以及正在预览的文件（内容变了才重绘）。
      if (!state.renderingHistory && typeof wsRefreshStatus === 'function') {
        wsRefreshStatus();
        if (typeof wsRefreshTree === 'function') wsRefreshTree();
        if (typeof wsRefreshCurrentFile === 'function') wsRefreshCurrentFile(true);
      }
      // Submit any message held while this turn was running. 历史回放里的旧
      // turn_end 不算数——由 flushHistory 在回放结束后按最新状态统一补交。
      if (!state.renderingHistory) {
        flushPending();
        refreshCurrentStatus();
      }
    } else if (d.state === 'error') {
      liveFinalizeAll();
      updateStatusUI({ running: false, queued: 0 });
      // For recoverable CLI errors (e.g. a launcher's unrecognized_model warning
      // after usable output has already streamed), show a warning banner and
      // allow the pending message to flush so the user can keep chatting.
      if (d.recoverable) {
        setErrorBanner(d.error || 'CLI 报告非致命错误', { warning: true });
        if (!state.renderingHistory) {
          flushPending();
          refreshCurrentStatus();
        }
      } else {
        // Don't auto-flush on hard error — leave the pending bubble visible so the
        // user can cancel or wait and resend after the failure is resolved.
        setErrorBanner(d.error || 'unknown error');
        if (!state.renderingHistory) refreshCurrentStatus();
      }
    }
  }
}

// 子代理消息卡片：Agent 工具派生的 subagent 在聊天流里按 parent_tool_use_id
// 聚合成一个可折叠卡片。标题优先用服务端回放给的 d.subagent（来自
// meta.json），实时流没有它时回查 agentToolMeta（Agent tool_use 的 input）。
// 渲染 text 块与 tool_use 块（与回放侧 ConvertSubagents 的产出一致，
// thinking 两侧都剔——CLI 实时透传会把完整事件里的 thinking strip 掉）；
// 子代理的 tool_result 经 renderEvent 的 user 分支配对进卡片。默认折叠。
function ensureSubagentCard(key, d, box, ts) {
  let card = state.subagentCards[key];
  if (card) return card;
  const sa = (d && d.subagent) || {};
  const meta = state.agentToolMeta[key] || {};
  const title = sa.title || meta.title || '子代理';
  const type = sa.type || meta.type || '';
  const details = document.createElement('details');
  details.className = 'tool-block subagent-block';
  const summary = document.createElement('summary');
  const body = document.createElement('div');
  body.className = 'tool-body subagent-body';
  details.append(summary, body);
  wrapInMsg(details, box, ts);
  const label = `🤖 子代理${type ? ' · ' + escapeHtml(type) : ''} · ${escapeHtml(title)}`;
  card = state.subagentCards[key] = { summary, body, count: 0, tools: 0, label };
  return card;
}

function subagentRefreshSummary(card) {
  const parts = [];
  if (card.count) parts.push(card.count + ' 条');
  if (card.tools) parts.push(card.tools + ' 次调用');
  card.summary.innerHTML = card.label + (parts.length ? `<span class="subagent-count">${parts.join(' · ')}</span>` : '');
}

function renderSubagentEvent(d, box, ts) {
  const blocks = (d.message && Array.isArray(d.message.content)) ? d.message.content : [];
  // 空消息过滤：整条 subagent 事件无有效内容时连卡片壳都不建，避免空白卡片。
  const hasContent = blocks.some((b) => b && ((b.type === 'text' && b.text && b.text.trim()) || (b.type === 'tool_use' && b.name)));
  if (!hasContent) return;
  const card = ensureSubagentCard(d.parent_tool_use_id, d, box, ts);
  for (const b of blocks) {
    if (!b) continue;
    if (b.type === 'text') {
      if (!b.text || !b.text.trim()) continue;
      const div = document.createElement('div');
      div.className = 'subagent-msg';
      div.innerHTML = md(b.text);
      card.body.appendChild(div);
      card.count++;
    } else if (b.type === 'tool_use' && b.name) {
      // raw：工具视图直接挂进卡片体，不包消息气泡壳；结果由 tool_result
      // 事件经 state.toolBlocks 配对回同一个 details 里
      renderToolUse(b, card.body, ts, true);
      card.tools++;
    }
  }
  subagentRefreshSummary(card);
}

async function refreshCurrentStatus() {
  if (!state.current) return;
  try {
    const sid = state.current.id;
    const s = await api(`/api/sessions/${sid}`);
    if (state.current?.id !== sid) return;
    state.current = s;
    updateStatusUI(s.status);
    updateResidentUI();
    loadSessions();
  } catch (_) {}
}

// ---------- composer ----------
const input = $('#input');

// The composer floats over #messages (absolute on desktop, fixed on mobile),
// which reserves room for it via padding-bottom. That padding must track the
// composer's real height — the textarea auto-grows, and attachments / error
// banner / workspace gate make it taller — otherwise an expanded composer
// covers the bottom of the last messages.
const composerEl = $('#composer');
const messagesEl = $('#messages');
const trajViewEl = $('#traj-view');
function syncComposerSpace() {
  const gap = parseFloat(getComputedStyle(composerEl).bottom) || 0;
  const pad = `${composerEl.offsetHeight + gap + 8}px`;
  messagesEl.style.paddingBottom = pad;
  if (trajViewEl) trajViewEl.style.paddingBottom = pad;
}
new ResizeObserver(() => {
  syncComposerSpace();
  // Padding grows downward; keep the view pinned if the user was at the bottom.
  if (state.nearBottom) messagesEl.scrollTop = messagesEl.scrollHeight;
}).observe(composerEl);
syncComposerSpace();

// ---------- slash command autocomplete ----------
// Slash commands come from the system/init event (persisted server-side in
// session.SlashCommands, also captured live in renderEvent). We detect `/` at
// the start of a word, show a filtered popup, and let the user navigate with
// arrow keys / Tab. Selected commands get a blue highlight in the input via
// a mirror div behind the transparent-text textarea.

const slashPopupEl = $('#slash-popup');
const inputMirror = $('#input-mirror');
const nsSlashPopupEl = $('#ns-slash-popup');
const nsInputEl = $('#ns-input');
let slashState = { open: false, items: [], active: 0 };
// 活跃的 slash 上下文：哪个 textarea + 哪个 popup 在用（focus 切换）
let slashPopup = slashPopupEl;
let slashTextarea = input;

function getSlashCommands() {
  if (state.current) {
    const key = (state.current.cli || '') + '\x00' + (state.current.cwd || '');
    return state.current.slash_commands || state.slashCommandsCache[key] || [];
  }
  // ns-view 上下文：用 nsPendingCwd + #ns-cli 查缓存
  const cli = (nsInputEl && $('#ns-cli')?.value) || '';
  const key = cli + '\x00' + (nsPendingCwd || '');
  return state.slashCommandsCache[key] || [];
}

// Find the slash token being typed: `/word` at start of input or after whitespace.
function currentSlashToken(text, pos) {
  const before = text.slice(0, pos);
  const m = before.match(/(?:^|\s)(\/[\w-]*)$/);
  return m ? { prefix: m[1], start: pos - m[1].length } : null;
}

function openSlashPopup(filter) {
  const commands = getSlashCommands();
  const q = filter.toLowerCase();
  const items = q ? commands.filter((c) => c.toLowerCase().includes(q)) : commands.slice();
  if (items.length === 0) { closeSlashPopup(); return; }
  slashState.open = true;
  slashState.items = items;
  slashState.active = 0;
  slashPopup.innerHTML = '';
  for (let i = 0; i < items.length; i++) {
    const el = document.createElement('div');
    el.className = 'slash-popup-item' + (i === 0 ? ' active' : '');
    el.innerHTML = `<span class="slash-name">/${escapeHtml(items[i])}</span>`;
    el.onclick = () => selectSlashItem(i);
    slashPopup.appendChild(el);
  }
  slashPopup.classList.remove('hidden');
}

function closeSlashPopup() {
  slashState.open = false;
  slashState.items = [];
  slashPopup.classList.add('hidden');
}

function moveSlashActive(delta) {
  if (!slashState.open) return;
  const n = slashState.items.length;
  slashState.active = (slashState.active + delta + n) % n;
  for (const el of slashPopup.children) el.classList.remove('active');
  slashPopup.children[slashState.active].classList.add('active');
  slashPopup.children[slashState.active].scrollIntoView({ block: 'nearest' });
}

function selectSlashItem(idx) {
  if (!slashState.open) return;
  const name = slashState.items[idx ?? slashState.active];
  if (!name) return;
  const ta = slashTextarea;
  const text = ta.value;
  const pos = ta.selectionStart;
  const before = text.slice(0, pos);
  const m = before.match(/(?:^|\s)(\/[\w-]*)$/);
  if (!m) { closeSlashPopup(); return; }
  const start = pos - m[1].length;
  const replacement = (m[0].startsWith(' ') ? ' ' : '') + '/' + name + ' ';
  const newText = text.slice(0, start) + replacement + text.slice(pos);
  ta.value = newText;
  const caret = start + replacement.length;
  ta.setSelectionRange(caret, caret);
  ta.focus();
  closeSlashPopup();
  onInputChange();
}

// Render the mirror: slash command tokens that match known commands get blue.
// The mirror ALWAYS renders the text so the transparent textarea stays readable.
function renderInputMirror() {
  const text = input.value;
  if (!text) { inputMirror.innerHTML = ''; return; }
  const commands = getSlashCommands();
  const cmdSet = commands.length ? new Set(commands) : null;
  const parts = text.split(/(\s+)/);
  let html = '';
  for (const part of parts) {
    if (cmdSet && part.startsWith('/') && cmdSet.has(part.slice(1))) {
      html += `<span class="slash-cmd">${escapeHtml(part)}</span>`;
    } else {
      html += escapeHtml(part);
    }
  }
  inputMirror.innerHTML = html;
  // 镜像高度钉到 textarea 实际高度（180 封顶），它才成为真正的滚动盒，
  // scrollTop 同步才会生效（内容超高后 textarea 内部滚动，镜像不滚则光标错位）。
  inputMirror.style.height = input.clientHeight + 'px';
  inputMirror.scrollTop = input.scrollTop;
}

function onInputChange() {
  const ta = slashTextarea;
  ta.style.height = 'auto';
  ta.style.height = Math.min(ta.scrollHeight, ta === input ? 180 : 320) + 'px';
  if (state.current && ta === input) draft().text = ta.value;
  // Slash popup detection
  const tok = currentSlashToken(ta.value, ta.selectionStart);
  if (tok) {
    const filter = tok.prefix.slice(1); // without the leading /
    openSlashPopup(filter);
  } else {
    closeSlashPopup();
  }
  if (ta === input) renderInputMirror();
}

input.addEventListener('focus', () => { slashTextarea = input; slashPopup = slashPopupEl; });
input.addEventListener('input', onInputChange);
input.addEventListener('scroll', renderInputMirror);
input.addEventListener('keydown', (e) => {
  if (slashState.open) {
    if (e.key === 'ArrowDown') { e.preventDefault(); moveSlashActive(1); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); moveSlashActive(-1); return; }
    if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
      e.preventDefault(); selectSlashItem(); return;
    }
    if (e.key === 'Escape') { e.preventDefault(); closeSlashPopup(); return; }
  }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    if (state.pendingSwitch) confirmPendingSwitch();
    else sendMessage();
  }
});
input.addEventListener('blur', () => { setTimeout(closeSlashPopup, 200); });
input.addEventListener('paste', async (e) => {
  const items = e.clipboardData && e.clipboardData.items;
  if (!items) return;
  const files = [];
  for (const item of items) {
    if (item.kind === 'file') {
      const f = item.getAsFile();
      if (f) files.push(f);
    }
  }
  if (files.length) {
    e.preventDefault();
    await attachFiles(files);
  }
});

$('#btn-send').onclick = () => {
  if (state.pendingSwitch) confirmPendingSwitch();
  else sendMessage();
};

// ---------- attachments ----------
// 两类附件：图片走流式多模态（base64 内联），其他文件上传到服务器落盘
// （data/uploads/<sid>/），agent 通过消息文本里的路径用 Read/Bash 处理。
const ALLOWED_MIME = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const MAX_IMAGES = 4;
const MAX_FILES = 8;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10MB per image
const MAX_FILE_BYTES = 40 * 1024 * 1024;  // 40MB per file
// 内嵌图片入队前先缩到这个长边。视觉模型看 4K 原图和 2K 没有区别，但 base64
// 内存是平方级的：4 张 10MB 截图光草稿就 ~53MB，切几个会话还不释放。
const IMAGE_INLINE_EDGE = 2048;
const IMAGE_INLINE_QUALITY = 0.86;

// 把图片压到长边 <= IMAGE_INLINE_EDGE 的 WebP。动态 GIF 不动（避免只剩首帧）；
// 已经够小 / 压完反而更大的情况直接返回原文件。
async function shrinkInlineImage(file) {
  if (!file || !file.type || file.type === 'image/gif') return file;
  if (typeof createImageBitmap !== 'function' || typeof document.createElement !== 'function') return file;
  let bmp = null;
  try {
    bmp = await createImageBitmap(file);
    const longEdge = Math.max(bmp.width || 0, bmp.height || 0);
    if (!longEdge) return file;
    if (longEdge <= IMAGE_INLINE_EDGE && file.size <= 1.5 * 1024 * 1024) return file;
    const scale = Math.min(1, IMAGE_INLINE_EDGE / longEdge);
    const w = Math.max(1, Math.round(bmp.width * scale));
    const h = Math.max(1, Math.round(bmp.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext && canvas.getContext('2d');
    if (!ctx) return file;
    ctx.drawImage(bmp, 0, 0, w, h);
    const blob = await new Promise((resolve) => {
      if (!canvas.toBlob) { resolve(null); return; }
      canvas.toBlob(resolve, 'image/webp', IMAGE_INLINE_QUALITY);
    });
    if (!blob || blob.size >= file.size) return file;
    // Safari 等实现可能忽略 image/webp 请求、回落成 PNG：按 blob 实际类型起名。
    const type = blob.type || 'image/webp';
    const ext = type === 'image/png' ? '.png' : type === 'image/jpeg' ? '.jpg' : '.webp';
    const name = String(file.name || 'image').replace(/\.[^.]+$/, '') + ext;
    return new File([blob], name, { type, lastModified: Date.now() });
  } catch (_) {
    return file; // 解码失败（损坏/格式不支持）就按原图走，别把附件弄丢
  } finally {
    if (bmp && bmp.close) { try { bmp.close(); } catch (_) {} }
  }
}

// 附件统一入口：先缩图，再转成服务端要的裸 base64。
async function inlineImageData(file) {
  const small = await shrinkInlineImage(file);
  const data = await readAsDataURL(small).then(stripDataURLPrefix);
  return { media_type: small.type || file.type, data };
}

$('#btn-attach').onclick = () => $('#file-input').click();
$('#file-input').addEventListener('change', async (e) => {
  await attachFiles([...e.target.files]);
  e.target.value = '';
});

input.addEventListener('dragover', (e) => {
  if (!e.dataTransfer || !e.dataTransfer.types.includes('Files')) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
});
input.addEventListener('drop', async (e) => {
  if (!e.dataTransfer || !e.dataTransfer.files.length) return;
  e.preventDefault();
  await attachFiles([...e.dataTransfer.files]);
});

async function attachFiles(files) {
  // mcode 引擎没有内嵌图片（base64）通道（服务端 400）；图片降级为文件附件
  // 上传，runner 以引擎自己的官方附件参数（mcode 的 --file）传给模型——视觉
  // 模型直接可见，文本模型也能用工具读取。
  // claude 与 qoder 走 --input-format stream-json 的多模态载荷，图片原样内嵌；
  // opencode 走 `opencode serve` 的 prompt file part，图片同样原样内嵌。
  const noInlineImages = state.current && !engineTakesImages(state.current.engine || 'claude');
  for (const f of files) {
    if (ALLOWED_MIME.includes(f.type) && !noInlineImages) {
      const imgs = state.attached.filter((a) => a.kind === 'image').length;
      if (imgs >= MAX_IMAGES) {
        alert(`最多 ${MAX_IMAGES} 张图片`);
        continue;
      }
      if (f.size > MAX_IMAGE_BYTES) {
        alert(`图片过大：${f.name}（${fmtMiB(f.size)}MB > ${MAX_IMAGE_BYTES >> 20}MB）`);
        continue;
      }
      const img = await inlineImageData(f);
      state.attached.push({ kind: 'image', media_type: img.media_type, data: img.data });
      continue;
    }
    // 非图片文件：先上传到服务器落盘，后面发送的消息只带路径元数据，
    // 待发送/草稿/切会话都不会带着大 base64 在内存里打转。
    const nFiles = state.attached.filter((a) => a.kind === 'file').length;
    if (nFiles >= MAX_FILES) {
      alert(`最多 ${MAX_FILES} 个文件附件`);
      continue;
    }
    if (f.size > MAX_FILE_BYTES) {
      alert(`文件过大：${f.name}（${fmtMiB(f.size)}MB > ${MAX_FILE_BYTES >> 20}MB）`);
      continue;
    }
    try {
      const up = await uploadAttachment(f, state.current.id);
      state.attached.push({ kind: 'file', name: up.name, size: up.size, path: up.path });
    } catch (e) {
      alert(`上传失败：${f.name}（${e.message || 'unknown error'}）`);
      continue;
    }
  }
  if (state.current) draft().attachments = state.attached;
  renderAttachedThumbs();
}

// POST the raw file bytes to the server; it persists them and returns the
// on-disk path that the agent will be told about. sid 显式传入——主 composer
// 传当前会话；新建会话流程在会话建成后才上传，也走这里。
async function uploadAttachment(f, sid) {
  if (!sid) throw new Error('请先进入一个会话再添加附件');
  const name = attachmentName(f);
  return api(`/api/sessions/${sid}/uploads?name=${encodeURIComponent(name)}`, {
    method: 'POST',
    body: f,
    headers: { 'Content-Type': 'application/octet-stream' },
  });
}

// 上传用的文件名。剪贴板里来的文件可能压根没有名字（Safari），服务端
// sanitizeUploadName 会直接 400，按 MIME 补一个即可。同一批剪贴板图片在
// 各浏览器里都叫 image.png——落盘重名由服务端去重（writeUploadExclusive
// 追加 -2/-3 后缀），这里不掺和，免得显示名和真实文件名对不上。
function attachmentName(f) {
  if (f.name && f.name.trim()) return f.name.trim();
  const ext = String(f.type || '').split('/')[1] || 'bin';
  return `attachment.${ext.replace(/[^a-z0-9]/gi, '')}`;
}

function fmtMiB(n) { return (n / 1024 / 1024).toFixed(1); }
function fmtBytes(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB';
  return fmtMiB(n) + ' MB';
}

function readAsDataURL(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}
function stripDataURLPrefix(s) {
  const i = s.indexOf(',');
  return i >= 0 ? s.slice(i + 1) : s;
}

function renderAttachmentThumbs(box, list, onRemove) {
  if (!box) return;
  box.innerHTML = '';
  list.forEach((att, i) => {
    const t = document.createElement('div');
    if (att.kind === 'image') {
      t.className = 'attached-thumb';
      t.innerHTML = `<img alt=""><button class="x" title="移除"><i data-lucide="x"></i></button>`;
      t.querySelector('img').src = `data:${att.media_type};base64,${att.data}`;
    } else {
      t.className = 'attached-thumb attached-file';
      t.innerHTML = `<i data-lucide="file" class="af-icon"></i><span class="af-name"></span><span class="af-size"></span><button class="x" title="移除"><i data-lucide="x"></i></button>`;
      t.querySelector('.af-name').textContent = att.name;
      t.querySelector('.af-name').title = att.name;
      t.querySelector('.af-size').textContent = fmtBytes(att.size);
    }
    t.querySelector('.x').onclick = () => {
      list.splice(i, 1);
      if (onRemove) onRemove();
      renderAttachmentThumbs(box, list, onRemove);
    };
    box.appendChild(t);
  });
  renderIcons(box);
}

function renderAttachedThumbs() {
  renderAttachmentThumbs($('#attached-images'), state.attached, () => {
    if (state.current) draft().attachments = state.attached;
  });
}

// 「给主 Agent 留言」composer 的共享结构：看板右栏留言框（agent-aside.js
// paRenderComposer 的 #pa-cnote）和 worker 卡片详情回复框（#wc-reply-input）
// 用同一套 DOM 与 .pa-c* 样式，避免两套视觉。这里只建结构，行为由调用方绑定。
function noteComposerBox(opts) {
  return CardPanel.composerBox(opts);
}

// Is a turn currently running for the open session? Derived from the session
// status (set live by status SSE events and refreshCurrentStatus).
function isRunning() {
  return !!(state.current && state.current.status && state.current.status.running);
}

async function sendMessage() {
  const text = input.value.trim();
  if ((!text && state.attached.length === 0) || !state.current) return;
  if (state.pendingSwitch) { confirmPendingSwitch(); return; }
  const images = state.attached.filter((a) => a.kind === 'image');
  // 文件附件只带服务端已落盘的路径元数据，不带上大文件字节。
  const files = state.attached.filter((a) => a.kind === 'file').map((a) => ({ name: a.name, path: a.path }));
  // Clear the composer regardless of path: the text now lives either in the
  // POST (sent now) or in state.pendingBySid (held for the running turn to end).
  input.value = '';
  input.style.height = 'auto';
  renderInputMirror();
  state.attached = [];
  if (state.current) { draft().text = ''; draft().attachments = []; }
  renderAttachedThumbs();
  $('#error-banner').classList.add('hidden');

  // 用户人工追问 = 这次回来过了：清掉 TODO 橙黄点（若标过）。落库在服务端，
  // 多端同步；乐观先清，不必等 PATCH 回包才消点。
  if (state.current.todo) patchSessionFlag(state.current.id, { todo: false });

  // While a turn is streaming, don't POST immediately — the backend would
  // queue it, but the optimistic bubble lands mid-stream and the on-screen
  // order diverges from the actual (post-turn) order. Hold the message and
  // auto-submit when the running turn ends. If a queue already exists (e.g.
  // the head failed), append instead of jumping the queue.
  if (isRunning() || state.boardMockBusy || pendingItems(state.current.id).length) {
    holdPending(text, images, files);
    return;
  }
  await postMessage({ text, images, files });
}

// 用户发出一条消息 = 这个会话刚刚有活动，侧栏立刻把它挪到最前。
// 服务端在 Enqueue 里也会把 updated_at 推到当前时间（跨端/刷新后仍然对），
// 这里只是不做本地乐观更新就得等 5s 轮询才换位置。
function bumpSessionActivity(id) {
  const now = new Date().toISOString();
  const s = (state.sessions || []).find((x) => x.id === id);
  if (s) {
    s.updated_at = now;
    // 服务端 Enqueue 已把它排进队列，状态点顺手翻成运行中，不用等下一拍
    // 轮询（真正的 status 下一拍拉回来，有排队时再显示 queued）。
    if (s.status) { s.status.running = true; s.status.queued = 0; }
  }
  if (state.current && state.current.id === id) state.current.updated_at = now;
  renderSessionList();
  renderWsActivity();
}

// POST a message and optimistically render its user bubble.
async function postMessage(payload) {
  if (state.boardMockBusy) {
    // 测试实例兜底：任何路径都不真正 POST，只入本地队列。
    holdPending(payload.text, payload.images, payload.files, {
      taskId: payload.taskId,
      boardTaskId: payload.board_task_id,
      bodyText: payload.bodyText,
    });
    return;
  }
  appendOptimisticUser(payload.text, payload.images, payload.files, { boardTaskId: payload.board_task_id });
  const sid = state.current.id;
  try {
    await api(`/api/sessions/${sid}/messages`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    bumpSessionActivity(sid);
    updateStatusUI({ running: true, queued: 0 });
  } catch (e) {
    // Send failed: drop the optimistic bubble and surface the error so the
    // user can retry, instead of leaving a ghost message.
    $('#messages').querySelectorAll('.msg-optimistic').forEach((n) => n.remove());
    throw e;
  }
}

// Hold messages until the running turn ends. Each session keeps an ordered
// queue; rapid sends append instead of replacing. The queue drains one message
// per idle transition, so the server never receives a burst out of order.
let pendingSeq = 0;

function pendingItems(sid) {
  return (sid && state.pendingBySid[sid]) || [];
}

function pendingQueue(sid) {
  if (!state.pendingBySid[sid]) state.pendingBySid[sid] = [];
  return state.pendingBySid[sid];
}

function enqueuePending(sid, text, images, files, meta = {}) {
  const item = {
    id: 'pend-' + (++pendingSeq),
    text: text || '',
    images: images || [],
    files: files || [],
    status: 'queued',
    error: '',
    at: Date.now(),
    ...meta,
  };
  pendingQueue(sid).push(item);
  return item;
}

function removePendingItem(sid, itemId) {
  const q = pendingItems(sid);
  const index = q.findIndex((item) => item.id === itemId);
  if (index >= 0) q.splice(index, 1);
  if (!q.length) delete state.pendingBySid[sid];
  return q;
}

function holdPending(text, images, files, meta) {
  if (!state.current) return null;
  const item = enqueuePending(state.current.id, text, images, files, meta);
  renderPendingBubble();
  return item;
}

// Submit the head of the queue now that the session is idle. Called from the
// status event handler on live turn_end / interrupted, and from flushHistory
// when the turn ended while the session was in the background. Only one item
// is submitted per idle transition; the rest stay queued for the next one.
async function flushPending() {
  if (!state.current) return;
  if (state.boardMockBusy) {
    // 测试实例：开关开启时只保留队列，绝不 POST。
    renderPendingBubble();
    return;
  }
  const sid = state.current.id;
  const q = pendingItems(sid);
  if (!q.length) { clearPendingBubble(); return; }
  const item = q[0];
  if (item.status === 'sending' || item.status === 'error') {
    renderPendingBubble();
    return;
  }
  item.status = 'sending';
  renderPendingBubble();
  const boardTaskId = item.boardTaskId || item.taskId || '';
  try {
    await postMessage({
      text: item.text,
      images: item.images,
      files: item.files,
      board_task_id: boardTaskId || undefined,
    });
    if (item.taskId) {
      await boardAppendUserEvent(item.taskId,
        boardEventText(item.bodyText || '', item.attachmentLinks));
    }
    if (boardTaskId) boardReplyMarkWait(boardTaskId, item.replyBaseline || '');
    removePendingItem(sid, item.id);
  } catch (e) {
    boardReplyClearWait(boardTaskId);
    // Keep the failed message at the head so order is preserved; the user can
    // retry or cancel it without losing the rest of the queue.
    item.status = 'error';
    item.error = (e && e.message) || 'unknown error';
    setErrorBanner('待发送消息提交失败：' + item.error);
  }
  renderPendingBubble();
}

function retryPending(itemId) {
  if (!state.current) return;
  const item = pendingItems(state.current.id).find((entry) => entry.id === itemId);
  if (!item) return;
  item.status = 'queued';
  item.error = '';
  renderPendingBubble();
  if (!isRunning()) flushPending();
}

function cancelPending(itemId) {
  if (!state.current) return;
  const sid = state.current.id;
  if (!itemId) {
    // 全部取消不回填：多条内容拼进输入框没有可读性。
    delete state.pendingBySid[sid];
    renderPendingBubble();
    if (!isRunning() && !state.boardMockBusy) flushPending();
    return;
  }
  const item = pendingItems(sid).find((entry) => entry.id === itemId);
  if (!item || item.status === 'sending') return;
  removePendingItem(sid, item.id);
  renderPendingBubble();
  // 取消一条排队消息时把正文回填到它的来源输入框，方便直接修改。
  boardRefillFromPending(item.taskId, item.bodyText || item.text);
  if (!isRunning() && !state.boardMockBusy) flushPending();
}

function refillChatInput(text) {
  const input = $('#input');
  if (!input || !text) return;
  const existing = input.value.trimEnd();
  input.value = existing ? `${existing}\n${text}` : text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}

// 把取消的排队消息回填到来源卡片抽屉；跨卡片时先切到看板并打开原卡。
async function boardRefillFromPending(taskId, text) {
  if (!text) return;
  if (!taskId) { refillChatInput(text); return; }
  const boardTab = document.querySelector('.chat-tab[data-tab="board"]');
  if (!boardTab || !boardTab.classList.contains('active')) switchChatTab('board');
  for (let i = 0; i < 50 && !state.agentBoard; i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!state.agentBoard) await boardShow(true);
  const task = ((state.agentBoard && state.agentBoard.tasks) || [])
    .find((entry) => entry.id === taskId);
  if (!task) { refillChatInput(text); return; }
  boardOpenDrawer(task);
  const input = $('#board-composer-input');
  if (!input) return;
  const existing = input.value.trimEnd();
  input.value = existing ? `${existing}\n${text}` : text;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}

// ---------- pending message queue (pinned to the composer) ----------
// Held messages show as a dashed list docked at the top of the composer card,
// above the attachments row. The list is a composer affordance, not part of the
// message stream; it stays put while the turn streams and the composer's
// ResizeObserver grows the #messages padding to make room.
function pendingEl() { return $('#pending-bubble'); }

function boardQueueStatus() {
  if (!state.current) return;
  const statusEl = $('#board-composer-status');
  if (!statusEl) return;
  const q = pendingItems(state.current.id);
  if (!q.length) {
    if ((statusEl.textContent || '').includes('队列')) boardComposerStatus('');
    return;
  }
  const failed = q.some((item) => item.status === 'error');
  if (failed) boardComposerStatus(`队列 ${q.length} 条 · 有发送失败`, 'error');
  else if (state.boardMockBusy) boardComposerStatus(`模拟忙碌 · 队列 ${q.length} 条`, 'queued');
  else boardComposerStatus(`已排队 · 队列 ${q.length} 条`, 'queued');
}

function renderBoardMockBusyToggle() {
  const wrap = $('#board-mock-busy-wrap');
  if (!wrap) return;
  wrap.classList.toggle('hidden', !state.boardMockBusyAvailable);
  const box = $('#board-mock-busy');
  if (box) box.checked = !!state.boardMockBusy;
}

// 任务 ID 太长时中间省略，保留可辨认的头尾；完整值放 title。
function middleEllipsis(value, max = 34) {
  const text = String(value || '');
  if (text.length <= max) return text;
  const head = Math.ceil((max - 1) / 2);
  const tail = Math.floor((max - 1) / 2);
  return text.slice(0, head) + '…' + text.slice(-tail);
}

// 排队项的预览正文：看板抽屉入队时带 bodyText（用户原文），优先用它；
// 旧队列项没有 bodyText 时剥掉注入的【来自看板任务抽屉】/task_id:/--- 上下文，
// 避免与任务 chip 重复。
function pendingPreviewText(item) {
  if (!item) return '';
  const body = (item.bodyText || '').trim();
  if (body) return body;
  let text = (item.text || '').trim();
  if (item.taskId && text) {
    const sep = text.match(/\n---\s*\n/);
    if (sep) {
      text = text.slice(sep.index + sep[0].length);
    } else {
      text = text
        .replace(/^【来自看板任务抽屉】\s*\n?/, '')
        .replace(/^task_id:.*\n?/m, '');
    }
    text = text.trim();
  }
  if (text) return text;
  const attachments = ((item.images && item.images.length) || 0)
    + ((item.files && item.files.length) || 0);
  return attachments ? `(仅附件 · ${attachments} 个)` : '';
}

function renderPendingBubble() {
  const sid = state.current && state.current.id;
  const q = pendingItems(sid);
  if (!q.length) { clearPendingBubble(); boardQueueStatus(); return; }
  let el = pendingEl();
  if (!el) {
    el = document.createElement('div');
    el.id = 'pending-bubble';
    el.className = 'pending-bubble pending-queue';
  }
  // 固定在输入框卡片顶部（insertBefore 对已有节点是移动），与消息流无关，
  // 流式事件再多也不会把它顶走。
  const card = $('.composer-card');
  card.insertBefore(el, card.firstChild);
  el.textContent = '';

  // 头部只保留一个主信息（待发送 N 条），提交时机降级成辅助说明；
  // 「全部取消」放右侧但弱化，避免和标题抢视觉。
  const head = document.createElement('div');
  head.className = 'pb-head';
  const tag = document.createElement('span');
  tag.className = 'pb-tag';
  const title = document.createElement('span');
  title.className = 'pb-title';
  title.textContent = `待发送 ${q.length} 条`;
  const sub = document.createElement('span');
  sub.className = 'pb-sub';
  sub.textContent = '本轮结束后逐条提交';
  tag.append(title, sub);
  const cancelAll = document.createElement('button');
  cancelAll.className = 'pb-cancel-all';
  cancelAll.type = 'button';
  cancelAll.textContent = '全部取消';
  cancelAll.onclick = () => cancelPending();
  head.append(tag, cancelAll);

  const list = document.createElement('div');
  list.className = 'pb-list';
  q.forEach((item, index) => {
    // 三列：序号 / 内容（任务 chip + 正文）/ 状态与操作。内容列 minmax(0,1fr)
    // 保证长 ID 和长正文只会内部截断，不会把状态挤出视野。
    const row = document.createElement('div');
    row.className = 'pb-item' + (item.status === 'error' ? ' has-error' : '');
    const idx = document.createElement('span');
    idx.className = 'pb-index';
    idx.textContent = String(index + 1);

    const main = document.createElement('div');
    main.className = 'pb-main';
    if (item.taskId) {
      const meta = document.createElement('div');
      meta.className = 'pb-meta';
      const task = document.createElement('span');
      task.className = 'pb-task';
      task.title = item.taskId;
      const taskLabel = document.createElement('span');
      taskLabel.className = 'pb-task-label';
      taskLabel.textContent = '看板任务';
      const taskId = document.createElement('span');
      taskId.className = 'pb-task-id';
      taskId.textContent = middleEllipsis(item.taskId);
      task.append(taskLabel, taskId);
      meta.append(task);
      main.append(meta);
    }
    const text = document.createElement('div');
    text.className = 'pb-text';
    const label = pendingPreviewText(item);
    text.textContent = label;
    if (label) text.title = label;
    main.append(text);

    const side = document.createElement('div');
    side.className = 'pb-side';
    const badge = document.createElement('span');
    badge.className = 'pb-state ' + (item.status || 'queued');
    badge.textContent = item.status === 'sending' ? '发送中'
      : item.status === 'error' ? '失败' : '排队';
    if (item.status === 'error' && item.error) badge.title = item.error;
    side.append(badge);
    if (item.status === 'error') {
      const retry = document.createElement('button');
      retry.className = 'pb-retry';
      retry.type = 'button';
      retry.textContent = '重试';
      retry.onclick = () => retryPending(item.id);
      side.append(retry);
    }
    if (item.status !== 'sending') {
      const cancel = document.createElement('button');
      cancel.className = 'pb-cancel';
      cancel.type = 'button';
      cancel.title = '取消这条待发送并回填输入框';
      cancel.setAttribute('aria-label', '取消这条待发送');
      cancel.textContent = '×';
      cancel.onclick = () => cancelPending(item.id);
      side.append(cancel);
    }

    row.append(idx, main, side);
    list.append(row);
  });
  el.append(head, list);
  boardQueueStatus();
}

function clearPendingBubble() {
  const el = pendingEl();
  if (el) el.remove();
}

// ---------- 任务列表面板（dock 在输入框卡片顶部） ----------
// 数据源是 historyBuf：回放、实时事件、rewind 截断都汇聚到它，面板状态从它
// 折叠（fold）出来，单一事实来源。重置点（切会话/重连/rewind）全量重折，
// 实时事件增量折叠。追踪 TaskCreate/TaskUpdate（新任务系统），旧会话的
// TodoWrite 作为回退（其入参每次都是全量快照，最后一次调用生效）。
// 任务 id 由 CLI 分配，TaskCreate 入参里没有——先以 callId 占位，等
// tool_result（"Task #N created successfully"）到达后换成真实 id。

function taskFoldReset() {
  state.taskFold = { tasks: {}, order: [], pendingCreates: {}, pendingLists: {}, todos: null };
  state.taskPanelTouched = false;
}

// 全量重折：回放 flush / rewind 截断后调用（缓冲区的增删使增量状态失效）
function taskFoldAll() {
  taskFoldReset();
  for (const hint of state.hotHints || []) {
    if (hint.index < state.histBase && hint.task) taskFoldEvent(hint.task);
  }
  for (const ev of state.historyBuf) taskFoldEvent(ev);
}

// 增量折叠单个事件；返回任务状态是否有变化
function taskFoldEvent(ev) {
  const f = state.taskFold;
  if (!f || ev.kind !== 'stream' || !ev.data) return false;
  const d = ev.data;
  const content = d.message && Array.isArray(d.message.content) ? d.message.content : null;
  if (!content) return false;
  let changed = false;
  if (d.type === 'assistant') {
    for (const b of content) {
      if (!b || b.type !== 'tool_use') continue;
      const input = b.input || {};
      switch ((b.name || '').toLowerCase()) {
        case 'todowrite':
          if (Array.isArray(input.todos)) { f.todos = input.todos; changed = true; }
          break;
        case 'taskcreate': {
          const tmp = 'tmp:' + (b.id || f.order.length);
          f.tasks[tmp] = { id: tmp, subject: input.subject || '', description: input.description || '', activeForm: input.activeForm || '', status: 'pending' };
          f.order.push(tmp);
          if (b.id) f.pendingCreates[b.id] = tmp;
          changed = true;
          break;
        }
        case 'taskupdate': {
          const id = String(input.taskId || '');
          if (!id) break;
          if (input.status === 'deleted') { // deleted 任务直接移除，与 CLI 行为一致
            if (f.tasks[id]) { delete f.tasks[id]; f.order = f.order.filter((x) => x !== id); changed = true; }
            break;
          }
          // 引用了未知 id（任务建在本会话之外）→ 先立占位，字段后续补齐
          const t = f.tasks[id] || (f.tasks[id] = { id, subject: '', description: '', activeForm: '', status: 'pending' }, f.order.push(id), f.tasks[id]);
          if (input.subject) t.subject = input.subject;
          if (input.description) t.description = input.description;
          if (input.activeForm) t.activeForm = input.activeForm;
          if (input.status) t.status = input.status;
          changed = true;
          break;
        }
        case 'tasklist': // 状态在结果里，记下 callId 等 tool_result
          if (b.id) f.pendingLists[b.id] = true;
          break;
      }
    }
  } else if (d.type === 'user') {
    for (const b of content) {
      if (!b || b.type !== 'tool_result') continue;
      const tmp = f.pendingCreates[b.tool_use_id];
      if (tmp) {
        delete f.pendingCreates[b.tool_use_id];
        const m = /Task #(\d+) created/i.exec(toolResultText(b.content));
        const t = f.tasks[tmp];
        if (m && t && !f.tasks[m[1]]) {
          // 换真实 id，保持列表位置不变
          delete f.tasks[tmp];
          t.id = m[1];
          f.tasks[t.id] = t;
          f.order = f.order.map((x) => (x === tmp ? t.id : x));
        } else {
          // 创建失败（错误结果）或同 id 已存在 → 丢弃占位项
          delete f.tasks[tmp];
          f.order = f.order.filter((x) => x !== tmp);
        }
        changed = true;
      } else if (f.pendingLists[b.tool_use_id]) {
        delete f.pendingLists[b.tool_use_id];
        // TaskList 结果为 JSON 数组时并入（任务建在本会话之外的兜底）；纯文本
        // 格式不解析——常规流程已被 create/update 折叠覆盖
        let arr = null;
        try { arr = JSON.parse(toolResultText(b.content)); } catch (_) {}
        if (Array.isArray(arr)) {
          for (const it of arr) {
            if (!it || it.id == null) continue;
            const id = String(it.id);
            if (it.status === 'deleted') {
              if (f.tasks[id]) { delete f.tasks[id]; f.order = f.order.filter((x) => x !== id); }
              continue;
            }
            const t = f.tasks[id] || (f.tasks[id] = { id, subject: '', description: '', activeForm: '', status: 'pending' }, f.order.push(id), f.tasks[id]);
            if (it.subject) t.subject = it.subject;
            if (it.description) t.description = it.description;
            if (it.activeForm) t.activeForm = it.activeForm;
            if (it.status) t.status = it.status;
          }
          changed = true;
        }
      }
    }
  }
  return changed;
}

// 面板当前应展示的条目：Task* 模型优先，为空则回退 TodoWrite 快照
function taskPanelItems() {
  const f = state.taskFold;
  if (!f) return [];
  if (f.order.length) return f.order.map((id) => f.tasks[id]).filter(Boolean);
  return (f.todos || []).filter((t) => t && typeof t.content === 'string').map((t) => ({
    id: '', subject: t.content, activeForm: t.activeForm || '', status: t.status || 'pending',
  }));
}

function taskPanelEl() {
  let el = $('#task-panel');
  if (!el) {
    el = document.createElement('div');
    el.id = 'task-panel';
    el.className = 'task-panel hidden';
    el.innerHTML = '<button type="button" class="tp-head">' +
      '<span class="tp-chevron"><i data-lucide="chevron-down"></i></span>' +
      '<span class="tp-title">任务</span><span class="tp-progress"></span>' +
      '<span class="tp-spin ct-spinner hidden"></span>' +
      '<span class="tp-current"></span>' +
      '</button><div class="tp-list"></div>';
    el.querySelector('.tp-head').onclick = () => {
      state.taskPanelOpen = !state.taskPanelOpen;
      state.taskPanelTouched = true;
      syncTaskPanel();
    };
    renderIcons(el);
  }
  return el;
}

function syncTaskPanel() {
  const el = taskPanelEl();
  const items = state.current ? taskPanelItems() : [];
  if (!items.length) { el.classList.add('hidden'); return; }
  // 固定在输入框卡片顶部、附件行之上（insertBefore 对已有节点是移动）；
  // 待发送 chip 在更上面。与消息流无关，流式事件不会把它顶走。
  const card = $('.composer-card');
  if (card && el.parentElement !== card) card.insertBefore(el, $('#attached-images'));
  el.classList.remove('hidden');
  const done = items.filter((t) => t.status === 'completed').length;
  const allDone = done === items.length;
  el.querySelector('.tp-progress').textContent = `${done}/${items.length}`;
  const cur = items.find((t) => t.status === 'in_progress');
  el.querySelector('.tp-spin').classList.toggle('hidden', !cur);
  const curEl = el.querySelector('.tp-current');
  curEl.textContent = cur ? (cur.activeForm || cur.subject) : (allDone ? '全部完成' : '');
  curEl.title = curEl.textContent;
  // 未手动开合过时自动收展：全部完成收起成一行，来了新任务重新展开
  if (!state.taskPanelTouched) state.taskPanelOpen = !allDone;
  el.classList.toggle('open', state.taskPanelOpen);
  const list = el.querySelector('.tp-list');
  list.innerHTML = '';
  if (!state.taskPanelOpen) return;
  for (const t of items) {
    const row = document.createElement('div');
    // 复用 TodoWrite 的状态着色（todo-check 绿勾/蓝点/空心）
    row.className = 'tp-item todo-item todo-' + (t.status || 'pending');
    const check = document.createElement('span');
    check.className = 'todo-check';
    row.appendChild(check);
    if (t.id) {
      const idEl = document.createElement('span');
      idEl.className = 'tp-id';
      idEl.textContent = '#' + t.id;
      row.appendChild(idEl);
    }
    const text = document.createElement('span');
    text.className = 'todo-text';
    // 进行中的行优先显示 activeForm（"正在做某事"），与 CLI 一致
    text.textContent = (t.status === 'in_progress' && t.activeForm) ? t.activeForm : (t.subject || '(未命名)');
    text.title = text.textContent;
    row.appendChild(text);
    list.appendChild(row);
  }
}

function appendOptimisticUser(text, images, files, opts) {
  const o = opts || {};
  if (typeof lockSwitchBackButtons === 'function') lockSwitchBackButtons();
  const boardInfo = o.boardTaskId ? boardMsgParse({ text, board_task_id: o.boardTaskId }) : null;
  if (boardInfo) {
    boardMsgBubble(null, new Date(), boardInfo, images, { optimistic: true, files });
    scrollBottom();
    refreshPinnedPrompt();
    return;
  }
  const bubble = addMsg('msg-user msg-optimistic', '你', null, new Date());
  if (images && images.length) {
    appendUserImages(bubble, images.map((img) => `data:${img.media_type};base64,${img.data}`));
  }
  if (files && files.length) {
    for (const f of files) {
      const chip = document.createElement('span');
      chip.className = 'file-chip';
      const ic = document.createElement('i');
      ic.dataset.lucide = 'file';
      chip.appendChild(ic);
      chip.appendChild(document.createTextNode(f.name));
      bubble.appendChild(chip);
    }
  }
  if (text) bubble.appendChild(document.createTextNode((files && files.length ? ' ' : '') + text));
  if (bubble.querySelector('i')) renderIcons(bubble);
  scrollBottom();
  refreshPinnedPrompt();
}

$('#btn-stop').onclick = async () => {
  if (state.current) await api(`/api/sessions/${state.current.id}/stop`, { method: 'POST' });
};

// 历史全文检索（主 Agent 专属，按钮由 syncMainAgentTabs 显隐）。
$('#btn-history-search').onclick = openHistorySearch;
$('#hs-search').onclick = runHistorySearch;
$('#hs-query').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); runHistorySearch(); }
});

async function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    return navigator.clipboard.writeText(text);
  }
  return new Promise((resolve, reject) => {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy') ? resolve() : reject(new Error('copy failed')); }
    catch (e) { reject(e); }
    finally { ta.remove(); }
  });
}

async function flashCheck(btn, originalHTML) {
  btn.innerHTML = '<i data-lucide="check"></i>';
  renderIcons(btn);
  setTimeout(() => { btn.innerHTML = originalHTML; renderIcons(btn); }, 1200);
}

$('#btn-resume').onclick = async () => {
  if (!state.current) return;
  const btn = $('#btn-resume');
  const cmd = state.current.resume_command;
  if (!cmd) {
    alert((state.current.engine || 'claude') !== 'claude'
      ? `该会话还没有产生 ${state.current.engine} session（发过首轮消息后可用）`
      : '该会话还没有产生 claude session（发过首轮消息后可用）');
    return;
  }
  try {
    await copyText(cmd);
    flashCheck(btn, originalHTML);
  } catch (_) {
    prompt('复制失败，请手动复制：', cmd);
  }
};

// ---------- header controls ----------
let nameTimer = null;
$('#session-name').addEventListener('input', (e) => {
  clearTimeout(nameTimer);
  const name = e.target.value;
  nameTimer = setTimeout(async () => {
    if (!state.current) return;
    await api(`/api/sessions/${state.current.id}`, {
      method: 'PATCH', body: JSON.stringify({ name }),
    });
    loadSessions();
  }, 600);
});

// 工作区（cwd）编辑：项目目录迁移/改名后把会话指到新路径。服务端会顺带迁移
// claude transcript（--resume / 回放跟随新 slug），失败时回滚输入框显示。
let cwdTimer = null;
$('#session-cwd').addEventListener('input', (e) => {
  clearTimeout(cwdTimer);
  const cwd = e.target.value.trim();
  cwdTimer = setTimeout(async () => {
    if (!state.current || cwd === state.current.cwd) return;
    try {
      const updated = await api(`/api/sessions/${state.current.id}`, {
        method: 'PATCH', body: JSON.stringify({ cwd }),
      });
      state.current = updated;
      $('#session-cwd').value = updated.cwd || '';
      $('#session-cwd').title = updated.cwd || '';
      patchSheetIfOpen(updated);
      applyWorkspaceGate(updated.cwd);
      loadSessions();
      // 迁移后重连：服务端从新 cwd 的 transcript 回放，补出此前因旧路径失效
      // 而缺失的历史消息。
      openSession(state.current.id);
    } catch (err) {
      alert('修改工作区失败：' + err.message);
      $('#session-cwd').value = (state.current && state.current.cwd) || '';
    }
  }, 600);
});

// ---------- 跨引擎 CLI 切换（不弹窗，草稿态 + 发送键变「重建会话」） ----------
// 选到不同 kind 的 CLI 时先不 PATCH 会话，也不弹 modal；右侧的
// provider/model/effort 变成目标引擎的待选草稿，发送键临时变成「重建会话」，
// 点取消原样恢复；点重建调后端 switch-engine 转换历史并重建会话，插入分隔线。
const SWITCH_PROFILE_KEY = 'cc-webui:switch-profile:';

function providersOfKind(kind) {
  return (state.providers || []).filter((p) => kindOf(p) === (kind || 'claude'));
}

function loadLastSwitchProfile(kind, cliName) {
  try {
    const raw = localStorage.getItem(SWITCH_PROFILE_KEY + (kind || 'claude') + ':' + (cliName || ''));
    return raw ? JSON.parse(raw) : null;
  } catch (_) {
    return null;
  }
}

function saveLastSwitchProfile(kind, cliName, profile) {
  try {
    localStorage.setItem(SWITCH_PROFILE_KEY + (kind || 'claude') + ':' + (cliName || ''), JSON.stringify(profile));
  } catch (_) {}
}

function pendingSelectIds() {
  return ['session-cli', 'session-provider', 'session-model', 'session-effort', 'session-perm',
    'sheet-cli', 'sheet-provider', 'sheet-model', 'sheet-effort', 'sheet-perm'];
}

function markPendingSelects(on) {
  for (const id of pendingSelectIds()) {
    const el = document.getElementById(id);
    if (el) el.classList.toggle('pill-pending', !!on);
  }
}

function syncComposerPrimaryButton() {
  const btn = $('#btn-send');
  if (!btn) return;
  const inputOff = !!($('#input') && $('#input').disabled);
  btn.disabled = inputOff || !!(state.pendingSwitch && !state.pendingSwitch.provider);
}

function fillPendingProviderSelect(sel, value, kind) {
  if (!sel) return;
  sel.innerHTML = '';
  const def = document.createElement('option');
  def.value = '';
  def.disabled = true;
  def.textContent = '选择 Provider…';
  def.selected = !value;
  sel.appendChild(def);
  for (const p of providersOfKind(kind)) {
    const o = document.createElement('option');
    o.value = p.name;
    o.textContent = p.name;
    sel.appendChild(o);
  }
  sel.value = value || '';
  if (sel.value !== (value || '')) sel.value = '';
}

function fillPendingModelSelect(sel, p, isMain) {
  if (!sel) return;
  sel.dataset.provider = p.provider || '';
  if (!p.provider) {
    sel.innerHTML = '<option value="">先选 Provider</option>';
    sel.value = '';
    return;
  }
  const prov = p.provider;
  const model = p.model || '';
  sel.innerHTML = '<option value="">加载模型…</option>';
  modelsForProvider(prov, p.cli).then((models) => {
    if (state.pendingSwitch !== p || sel.dataset.provider !== prov) return;
    renderModelList(sel, models, model, undefined);
    if (isMain) {
      if (model && models.length && !models.some((m) => m.name === model)) {
        p.model = '';
        fillPendingModelSelect($('#sheet-model'), p, false);
      }
      renderSwitchPendingUI();
    }
  }).catch(() => {
    if (state.pendingSwitch !== p || sel.dataset.provider !== prov) return;
    renderModelList(sel, [], model, undefined);
  });
}

async function refreshPendingEffort() {
  const p = state.pendingSwitch;
  if (!p) return;
  const main = $('#session-effort');
  const sheet = $('#sheet-effort');
  const sheetWrap = sheet && sheet.closest('label');
  const seq = (p._effortSeq = (p._effortSeq || 0) + 1);
  if (!p.provider) {
    for (const sel of [main, sheet]) {
      if (!sel) continue;
      sel.innerHTML = '<option value="">默认</option>';
      sel.value = '';
      sel.disabled = true;
    }
    p.effort = '';
    if (state.pendingSwitch === p) renderSwitchPendingUI();
    return;
  }
  const engine = p.kind || 'claude';
  let keys = null;
  try {
    if (engine === 'opencode') {
      const ms = await modelsForProvider(p.provider, p.cli);
      const model = p.model || (ms[0] && ms[0].name) || '';
      keys = model ? variantKeysFor(await ocVariantsFor(p.cli, p.provider), p.provider, model) : [];
    } else if (engine === 'mcode') {
      const ms = await modelsForProvider(p.provider, p.cli);
      const model = p.model || (ms[0] && ms[0].name) || '';
      const cat = model ? await mcodeCatalogFor(p.cli, p.provider) : null;
      keys = mcodeEffortsFor(cat, p.provider, model);
    } else if (engine === 'qoder') {
      keys = qoderEfforts(await qoderCatalogFor(p.cli, p.provider));
    } else if (engine === 'codex') {
      const ms = await modelsForProvider(p.provider, p.cli);
      const model = p.model || (ms[0] && ms[0].name) || '';
      keys = codexEffortsFor(await codexCatalogFor(p.cli, p.provider), model);
    } else if (engine === 'pi') {
      const ms = await modelsForProvider(p.provider, p.cli);
      const model = p.model || (ms[0] && ms[0].name) || '';
      keys = piEffortsFor(await piCatalogFor(p.cli, p.provider), model);
    } else if (engine === 'dsh') {
      keys = DSH_EFFORTS;
    }
  } catch (_) {
    keys = [];
  }
  if (state.pendingSwitch !== p || seq !== p._effortSeq) return;
  if (main) main.disabled = false;
  if (sheet) sheet.disabled = false;
  applyEffortOptions(main, engine, keys);
  applyEffortOptions(sheet, engine, keys, sheetWrap);
  const keep = p.effort && main && [...main.options].some((o) => o.value === p.effort) ? p.effort : '';
  p.effort = keep;
  if (main) main.value = keep;
  if (sheet) sheet.value = keep;
  renderSwitchPendingUI();
}

function renderPendingSwitchSelects() {
  const p = state.pendingSwitch;
  if (!p || !state.current) return;
  const provs = providersOfKind(p.kind);
  if (p.provider && !provs.some((x) => x.name === p.provider)) p.provider = '';
  for (const sel of [$('#session-cli'), $('#sheet-cli')]) {
    if (!sel) continue;
    fillCLISelect(sel, p.cli, null);
    sel.value = p.cli;
  }
  for (const sel of [$('#session-provider'), $('#sheet-provider')]) {
    fillPendingProviderSelect(sel, p.provider, p.kind);
  }
  for (const id of ['session-effort', 'sheet-effort']) {
    const sel = document.getElementById(id);
    if (sel) sel.disabled = false;
  }
  applyPermOptions($('#session-perm'), p.kind, p.permission_mode || '');
  applyPermOptions($('#sheet-perm'), p.kind, p.permission_mode || '');
  fillPendingModelSelect($('#session-model'), p, true);
  fillPendingModelSelect($('#sheet-model'), p, false);
  markPendingSelects(true);
  refreshPendingEffort();
}

function renderSwitchPendingUI() {
  const p = state.pendingSwitch;
  const bar = $('#switch-pending-bar');
  const btn = $('#btn-send');
  const input = $('#input');
  if (!bar || !btn) return;
  if (!p || !state.current) {
    bar.classList.add('hidden');
    bar.classList.remove('warn');
    btn.classList.remove('switch-build-btn', 'is-busy');
    btn.innerHTML = '<i data-lucide="arrow-up"></i>';
    btn.title = '发送';
    btn.setAttribute('aria-label', '发送');
    renderIcons(btn);
    markPendingSelects(false);
    if (input && !input.disabled) updateMobileInputHint();
    syncComposerPrimaryButton();
    return;
  }
  bar.classList.remove('hidden');
  bar.classList.toggle('warn', !!p.warn);
  renderIcons(bar);
  const kindLabel = p.kind && p.kind !== 'claude' ? `${p.cli} · ${p.kind}` : (p.cli || '');
  const textEl = $('#switch-pending-text');
  if (!p.provider) {
    textEl.textContent = `待切换到 ${kindLabel}：请手动选择目标 Provider（不会自动套用默认配置）`;
  } else {
    const msel = $('#session-model');
    const opt = msel && msel.selectedOptions && msel.selectedOptions[0];
    let modelLabel = p.model || (opt ? opt.textContent : '') || '模型默认';
    if (/^加载/.test(modelLabel)) modelLabel = p.model || '模型默认';
    const effortLabel = p.effort || '档位默认';
    textEl.textContent = `待切换到 ${kindLabel}：${p.provider} / ${modelLabel} / ${effortLabel} · 将开启新原生会话并携带最近上下文`;
  }
  if (state._switching) {
    btn.disabled = true;
    return;
  }
  btn.classList.add('switch-build-btn');
  btn.classList.remove('is-busy');
  btn.innerHTML = '<i data-lucide="rotate-cw"></i><span class="sb-label">重建会话</span>';
  btn.title = p.provider ? '确认并重建会话' : '请先选择目标 Provider';
  btn.setAttribute('aria-label', '重建会话');
  renderIcons(btn);
  if (input && !input.disabled) updateMobileInputHint();
  syncComposerPrimaryButton();
}

function renderSessionControlsBase() {
  const s = state.current;
  if (!s) return;
  const engine = s.engine || 'claude';
  for (const id of ['session-effort', 'sheet-effort']) {
    const sel = document.getElementById(id);
    if (sel) sel.disabled = false;
  }
  fillCLISelect($('#session-cli'), s.cli, null);
  fillProviderSelect($('#session-provider'), s.provider, engine);
  fillModelSelect($('#session-model'), s.provider, s.model_override, s.cli);
  $('#session-effort').value = s.effort_override || '';
  applyPermOptions($('#session-perm'), engine, s.permission_mode || '');
  refreshSessionEffort();
  applyAttachGate();
  patchSheetIfOpen(s);
  updateMobileInputHint();
}

function beginPendingSwitch(cliName, kind) {
  const s = state.current;
  if (!s) return;
  if (!state.pendingSwitch) {
    state.pendingSwitch = {
      sessionId: s.id,
      original: {
        cli: s.cli,
        provider: s.provider,
        model: s.model_override || '',
        effort: s.effort_override || '',
        permission_mode: s.permission_mode || '',
        engine: s.engine || 'claude',
      },
      warn: false,
    };
  }
  const p = state.pendingSwitch;
  p.cli = cliName || s.cli;
  p.kind = kind || cliKind(p.cli) || 'claude';
  p.warn = false;
  const provs = providersOfKind(p.kind);
  const saved = loadLastSwitchProfile(p.kind, p.cli);
  if (saved && saved.cli === p.cli && provs.some((x) => x.name === saved.provider)) {
    p.provider = saved.provider;
    p.model = saved.model || '';
    p.effort = saved.effort || '';
    p.permission_mode = saved.permission_mode || '';
  } else {
    // 只有目标引擎只有一个 provider 时才预选；有多个时留空，让用户明确选择，
    // 不替用户猜"第一个 provider"。
    p.provider = provs.length === 1 ? provs[0].name : '';
    p.model = '';
    p.effort = '';
    p.permission_mode = '';
  }
  renderPendingSwitchSelects();
  renderSwitchPendingUI();
  patchSheetIfOpen(s);
}

function cancelPendingSwitch() {
  if (!state.pendingSwitch) return;
  state.pendingSwitch = null;
  renderSwitchPendingUI();
  renderSessionControlsBase();
}

function renderSwitchEvent(ev, box) {
  box = box || $('#messages');
  const d = ev && ev.data;
  if (!d || !d.id) return;
  const sel = `#messages .engine-switch-msg[data-switch-id="${String(d.id).replace(/["\\]/g, '\\$&')}"]`;
  if (document.querySelector(sel)) return;
  renderSwitchDivider(d.from || {}, d.to || {}, d, box);
}

function renderSwitchDivider(from, to, data, box) {
  box = box || $('#messages');
  const isRollback = data.action === 'rollback';
  const turns = (data.handoff && data.handoff.turns) || Math.max(1, box.querySelectorAll('.msg-user').length);
  const modelText = to.model || '模型默认';
  const effortText = to.effort || '档位默认';
  const fromModel = (from && from.model) || '模型默认';
  const fromEffort = (from && from.effort) || '档位默认';
  // 只允许最新一次切换的分隔条"切回"；更早的分隔条在产生新分隔线时锁定。
  lockSwitchBackButtons();
  const canBack = !isRollback && !!data.rollbackable && !!(from && from.cli) && !state.switchBackUsed;
  const labelPrefix = isRollback ? '已回退到' : '已切换到';
  const detailHTML = ` <b>${escapeHtml(to.cli || '')}</b> · ${escapeHtml(to.provider || '')} / ${escapeHtml(modelText)} / ${escapeHtml(effortText)}`;
  const wrap = document.createElement('div');
  wrap.className = 'msg engine-switch-msg';
  wrap.dataset.switchId = data.id || '';
  if (canBack) {
    wrap.innerHTML = '<div class="engine-switch-line"></div>' +
      '<button type="button" class="engine-switch-label">' +
      '<span class="esc-ico"><i data-lucide="rotate-cw"></i></span>' +
      `<span class="esc-main">${labelPrefix}${detailHTML}</span>` +
      '<span class="esc-back">切回</span>' +
      '</button><div class="engine-switch-line"></div>';
    const btn = wrap.querySelector('.engine-switch-label');
    btn.title = `点击切回 ${from.cli} · ${from.provider || ''} / ${fromModel} / ${fromEffort}` +
      '；未产生新对话，回退到切换前的原生会话';
    btn.onclick = () => rollbackSwitch(data.id);
  } else {
    // 已锁定/已回退的分隔线不再有图标和按钮形态：只是一行静态历史标记
    wrap.innerHTML = '<div class="engine-switch-line"></div>' +
      `<span class="engine-switch-label is-static"><span class="esc-main">${labelPrefix}${detailHTML}</span></span>` +
      '<div class="engine-switch-line"></div>';
    const lbl = wrap.querySelector('.engine-switch-label');
    if (lbl) {
      lbl.title = isRollback
        ? '已回退到切换前的原生会话，后续切换请使用下方 CLI 选择'
        : `已切回或已产生新对话，不能从这里切回；如需切换请使用下方 CLI 选择（携带此前 ${turns} 轮上下文）`;
    }
  }
  box.appendChild(wrap);
  renderIcons(wrap);
  state.nearBottom = true;
  scrollBottom();
}

// 用户在新引擎里发了 query（或页面收到该会话新的 user 事件）后，历史分隔条
// 不再提供"切回"：否则中间已经产生了新回合，必须走底部 CLI 的正常切换流程。
function lockSwitchBackButtons() {
  const btns = document.querySelectorAll('#messages .engine-switch-label:not(:disabled)');
  btns.forEach((btn) => {
    btn.disabled = true;
    btn.onclick = null;
    btn.title = '切换后已经产生了新对话，不能从这里切回；如需切回请使用下方 CLI 选择';
    const wrap = btn.closest('.engine-switch-msg');
    if (wrap) {
      wrap.classList.add('is-locked');
      wrap.title = btn.title;
    }
    const back = btn.querySelector('.esc-back');
    if (back) back.remove();
    const ico = btn.querySelector('.esc-ico');
    if (ico) ico.remove();
  });
}

// 点击分隔条上的「切回」：调用后端一次性回退接口，恢复切换前的原生会话。
async function rollbackSwitch(switchId) {
  const s = state.current;
  if (!s || state._switching || state.switchBackUsed || !switchId) return;
  state._switching = true;
  try {
    const res = await api(`/api/sessions/${s.id}/switch-engine/rollback`, {
      method: 'POST',
      body: JSON.stringify({ switch_id: switchId }),
    });
    const updated = res && (res.session || res);
    if (updated) {
      state.current = updated;
      state.switchBackUsed = !!updated.switch_back_used;
    }
    lockSwitchBackButtons();
    if (res && res.event) renderSwitchEvent(res.event);
    renderSessionControlsBase();
    if (state.current) {
      applyPermOptions($('#session-perm'), state.current.engine, state.current.permission_mode || '');
      applyPermOptions($('#sheet-perm'), state.current.engine, state.current.permission_mode || '');
      setEngineUI(state.current.engine);
      syncMenuForEngine(state.current);
    }
    renderSessionList();
    updateResidentUI();
    loadSessions();
    $('#error-banner').classList.add('hidden');
  } catch (err) {
    lockSwitchBackButtons();
    setErrorBanner('切回失败：' + ((err && err.message) || err), { warning: true });
  } finally {
    state._switching = false;
  }
}

async function confirmPendingSwitch() {
  const p = state.pendingSwitch;
  const s = state.current;
  if (!p || !s) return;
  if (!p.provider) {
    p.warn = true;
    renderSwitchPendingUI();
    const sel = $('#session-provider');
    if (sel && sel.offsetParent) sel.focus();
    else mcOpenPane('provider'); // C2：原生 provider select 视觉隐藏，改开组合菜单的 Provider 列表
    return;
  }
  if (state._switching) return;
  state._switching = true;
  const btn = $('#btn-send');
  try {
    if (btn) {
      btn.classList.add('is-busy');
      btn.disabled = true;
      const label = btn.querySelector('.sb-label');
      if (label) label.textContent = '切换中…';
    }
    const spText = $('#switch-pending-text');
    if (spText) spText.textContent = '正在转换历史并重建会话，首次可能需要几秒…';
    const res = await api(`/api/sessions/${s.id}/switch-engine`, {
      method: 'POST',
      body: JSON.stringify({
        cli: p.cli,
        provider: p.provider,
        model: p.model || '',
        effort: p.effort || '',
        permission_mode: p.permission_mode || '',
      }),
    });
    const updated = res && (res.session || res);
    saveLastSwitchProfile(p.kind, p.cli, {
      cli: p.cli,
      engine: p.kind,
      provider: p.provider,
      model: p.model || '',
      effort: p.effort || '',
      permission_mode: p.permission_mode || '',
    });
    if (state.pendingSwitch === p) state.pendingSwitch = null;
    if (updated) {
      state.current = updated;
      state.switchBackUsed = !!updated.switch_back_used;
    }
    renderSwitchPendingUI();
    renderSessionControlsBase();
    if (state.current) {
      applyPermOptions($('#session-perm'), state.current.engine, state.current.permission_mode || '');
      applyPermOptions($('#sheet-perm'), state.current.engine, state.current.permission_mode || '');
      setEngineUI(state.current.engine);
      syncMenuForEngine(state.current);
    }
    if (res && res.event) renderSwitchEvent(res.event);
    loadSessions();
    renderSessionList();
    updateResidentUI();
    $('#error-banner').classList.add('hidden');
    if (!$('#input').disabled) $('#input').focus();
  } catch (err) {
    setErrorBanner('切换引擎失败：' + ((err && err.message) || err), { warning: true });
  } finally {
    state._switching = false;
    renderSwitchPendingUI();
  }
}

async function patchSessionCliSameEngine(nextCli) {
  if (!state.current) return;
  try {
    const updated = await api(`/api/sessions/${state.current.id}`, {
      method: 'PATCH', body: JSON.stringify({ cli: nextCli }),
    });
    state.current = updated;
    patchSheetIfOpen(updated);
    loadSessions();
    refreshSessionEffort();
    applyAttachGate();
  } catch (err) {
    alert('切换 CLI 失败：' + ((err && err.message) || err));
    renderSessionControlsBase();
  }
}

$('#btn-switch-cancel').onclick = () => cancelPendingSwitch();

$('#session-cli').addEventListener('change', async (e) => {
  if (!state.current) return;
  const nextCli = e.target.value;
  const nextKind = cliKind(nextCli) || 'claude';
  const curKind = state.current.engine || 'claude';
  if (state.pendingSwitch) {
    if (nextKind === curKind) {
      if (nextCli === state.current.cli) {
        cancelPendingSwitch();
        return;
      }
      cancelPendingSwitch();
      await patchSessionCliSameEngine(nextCli);
      return;
    }
    beginPendingSwitch(nextCli, nextKind);
    return;
  }
  if (nextKind === curKind) {
    if (nextCli === state.current.cli) return;
    await patchSessionCliSameEngine(nextCli);
    return;
  }
  beginPendingSwitch(nextCli, nextKind);
});

$('#session-provider').addEventListener('change', async (e) => {
  if (!state.current) return;
  if (state.pendingSwitch) {
    const p = state.pendingSwitch;
    p.provider = e.target.value;
    p.model = '';
    p.effort = '';
    p.warn = false;
    renderPendingSwitchSelects();
    renderSwitchPendingUI();
    patchSheetIfOpen(state.current);
    return;
  }
  const updated = await api(`/api/sessions/${state.current.id}`, {
    method: 'PATCH', body: JSON.stringify({ provider: e.target.value }),
  });
  state.current = updated;
  // 服务端会清掉新 provider 里不存在的 model override，以返回值为准重建下拉
  fillModelSelect($('#session-model'), updated.provider, updated.model_override, updated.cli);
  patchSheetIfOpen(updated);
  loadSessions();
  refreshSessionEffort();
});

$('#session-model').addEventListener('change', async (e) => {
  if (!state.current) return;
  if (state.pendingSwitch) {
    const p = state.pendingSwitch;
    p.model = e.target.value;
    const sheetModel = $('#sheet-model');
    if (sheetModel) sheetModel.value = e.target.value;
    refreshPendingEffort();
    renderSwitchPendingUI();
    return;
  }
  const updated = await api(`/api/sessions/${state.current.id}`, {
    method: 'PATCH', body: JSON.stringify({ model: e.target.value }),
  });
  state.current = updated;
  patchSheetIfOpen(updated);
  refreshSessionEffort(); // 模型变了 → opencode 的 variants 键集合可能变
});

$('#session-effort').addEventListener('change', async (e) => {
  if (!state.current) return;
  if (state.pendingSwitch) {
    state.pendingSwitch.effort = e.target.value;
    const sheetEffort = $('#sheet-effort');
    if (sheetEffort) sheetEffort.value = e.target.value;
    renderSwitchPendingUI();
    return;
  }
  const updated = await api(`/api/sessions/${state.current.id}`, {
    method: 'PATCH', body: JSON.stringify({ effort: e.target.value }),
  });
  state.current = updated;
  patchSheetIfOpen(updated);
});

$('#session-perm').addEventListener('change', async (e) => {
  if (!state.current) return;
  if (state.pendingSwitch) {
    state.pendingSwitch.permission_mode = e.target.value;
    const sheetPerm = $('#sheet-perm');
    if (sheetPerm) sheetPerm.value = e.target.value;
    return;
  }
  const updated = await api(`/api/sessions/${state.current.id}`, {
    method: 'PATCH', body: JSON.stringify({ permission_mode: e.target.value }),
  });
  state.current = updated;
  patchSheetIfOpen(updated);
});

$('#btn-delete').onclick = async () => {
  if (!state.current) return;
  if (!confirm(`删除会话「${state.current.name}」？历史事件将被清除。`)) return;
  await api(`/api/sessions/${state.current.id}`, { method: 'DELETE' });
  if (state.es) state.es.close();
  state.current = null;
  if (typeof wcDisconnect === 'function') wcDisconnect();
  $('#chat-view').classList.add('hidden');
  $('#empty-state').classList.remove('hidden');
  loadSessions();
};

function setSidebarCollapsed(collapsed) {
  document.body.classList.toggle('sidebar-collapsed', collapsed);
}
$('#btn-collapse').onclick = () => setSidebarCollapsed(true);
$('#btn-expand').onclick = () => setSidebarCollapsed(false);

// ---------- sidebar drag-to-resize ----------
(function initSidebarResize() {
  const splitter = $('#sidebar-splitter');
  const sidebar = $('#sidebar');
  if (!splitter || !sidebar) return;
  const KEY = 'cc-webui-sidebar-width';
  const MIN = 220, MAX = 480;
  const saved = parseInt(localStorage.getItem(KEY), 10);
  if (saved >= MIN && saved <= MAX) {
    sidebar.style.width = saved + 'px';
    sidebar.style.minWidth = saved + 'px';
  }
  let dragging = false, startX = 0, startW = 0;
  splitter.addEventListener('pointerdown', (e) => {
    if (document.body.classList.contains('sidebar-collapsed')) return;
    dragging = true;
    startX = e.clientX;
    startW = sidebar.getBoundingClientRect().width;
    splitter.setPointerCapture(e.pointerId);
    splitter.classList.add('dragging');
    sidebar.style.transition = 'none';
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  });
  splitter.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const w = Math.min(MAX, Math.max(MIN, startW + e.clientX - startX));
    sidebar.style.width = w + 'px';
    sidebar.style.minWidth = w + 'px';
  });
  const end = () => {
    if (!dragging) return;
    dragging = false;
    splitter.classList.remove('dragging');
    sidebar.style.transition = '';
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    const w = Math.round(parseFloat(sidebar.style.width));
    if (w >= MIN && w <= MAX) localStorage.setItem(KEY, w);
  };
  splitter.addEventListener('pointerup', end);
  splitter.addEventListener('pointercancel', end);
})();

// ---------- modals ----------
function openModal(sel) { $(sel).classList.remove('hidden'); }
function closeModal(el) {
  const m = el.closest('.modal');
  m.classList.add('hidden');
  if (m.id === 'modal-pi-tree' && typeof piTreeTarget !== 'undefined') piTreeTarget = null;
}
document.querySelectorAll('[data-close]').forEach((b) => {
  b.onclick = () => closeModal(b);
});
document.querySelectorAll('.modal').forEach((m) => {
  m.addEventListener('click', (e) => {
    if (e.target !== m) return;
    m.classList.add('hidden');
    if (m.id === 'modal-pi-tree' && typeof piTreeTarget !== 'undefined') piTreeTarget = null;
  });
});

// ---------- 设置 modal（通知开关，存 localStorage，见上方通知模块） ----------
function notifyPermText() {
  if (!('Notification' in window)) return '当前浏览器不支持系统通知';
  if (Notification.permission === 'granted') return '浏览器已授权';
  if (Notification.permission === 'denied') return '已被浏览器拒绝，请在地址栏的站点设置中允许通知';
  return '未授权，打开开关时将请求浏览器权限';
}

$('#btn-settings').onclick = () => {
  const prefs = notifyPrefs();
  $('#pref-banner').checked = prefs.banner;
  $('#pref-sound').checked = prefs.sound;
  $('#notify-perm-hint').textContent = notifyPermText();
  applyFontSize(fontSizePref(), false);
  openModal('#modal-settings');
  loadMaWorkerSettings();
  loadMaAutocreateSetting();
  refreshPiAuthStatus();
};

// Settings → Pi 登录状态：逐个 Pi provider 调 /api/pi-auth（服务端跑
// `pi auth check --provider <id> --json`），显示已就绪/未登录与登录命令提示。
async function refreshPiAuthStatus() {
  const el = $('#pi-auth-status');
  if (!el) return;
  el.style.whiteSpace = 'pre-line';
  const clis = (state.clis || []).filter((c) => c.kind === 'pi');
  if (!clis.length) {
    el.textContent = '未配置 Pi CLI（config.yaml 中 kind: pi）';
    return;
  }
  const provs = (state.providers || []).filter((p) => p.kind === 'pi');
  if (!provs.length) {
    el.textContent = '未发现 Pi provider：可在 config.yaml 声明，或运行 pi auth login <provider> 后等待自动发现';
    return;
  }
  el.textContent = '正在检测…';
  const cliName = clis[0].name;
  const lines = [];
  for (const p of provs) {
    try {
      const res = await api(`/api/pi-auth?cli=${encodeURIComponent(cliName)}&provider=${encodeURIComponent(p.name)}`);
      const pid = res.provider_id || p.provider_id || p.name;
      if (res.status === 'ready') {
        lines.push(`${p.name}（${pid}）：已就绪${res.auth_type ? ' · ' + res.auth_type : ''}`);
      } else {
        const reason = res.reason ? ' · ' + res.reason : '';
        lines.push(`${p.name}（${pid}）：${res.status || '未就绪'}${reason}（可运行 pi auth login ${pid}）`);
      }
    } catch (err) {
      lines.push(`${p.name}：检测失败（${err.message}）`);
    }
  }
  el.textContent = lines.join('\n');
}

$('#pref-banner').addEventListener('change', async (e) => {
  const prefs = notifyPrefs();
  prefs.banner = e.target.checked;
  saveNotifyPrefs(prefs);
  // 打开开关顺手请求权限（change 由点击触发，满足手势要求）
  if (prefs.banner && 'Notification' in window && Notification.permission === 'default') {
    try { await Notification.requestPermission(); } catch (_) {}
  }
  $('#notify-perm-hint').textContent = notifyPermText();
});

$('#pref-sound').addEventListener('change', (e) => {
  const prefs = notifyPrefs();
  prefs.sound = e.target.checked;
  saveNotifyPrefs(prefs);
  if (prefs.sound) playNotifySound(false); // 打开时试听一声，顺带解锁 AudioContext
});

$('#btn-test-sound').onclick = () => playNotifySound(false);

$('#pref-font-size').addEventListener('input', (e) => {
  applyFontSize(e.target.value, true);
});
$('#btn-font-size-reset').onclick = () => applyFontSize(FONT_SIZE_DEFAULT, true);

// ---------- 设置：首次启动自动创建主 Agent ----------
// 服务端持久化在 <data_dir>/main-agent/autocreate.json；缺省继承 config.yaml
// 的 main_agent.autocreate（代码默认关闭）。打开后启动时按 main_agent.worker
// 自动建主 Agent。
let maAutocreateView = null;

function maAutocreateHintText() {
  const hint = $('#ma-autocreate-hint');
  if (!hint) return;
  const on = !!(maAutocreateView && maAutocreateView.enabled);
  hint.textContent = on
    ? '开启：首次启动且没有主 Agent 时，按 worker 默认档（cli / provider / model）自动创建。已有主 Agent 不受影响。'
    : '关闭：首次进入 Personal Agent 时，由你选择 CLI 和模型创建主 Agent。';
}

function maAutocreateStatus(text, isError) {
  const el = $('#ma-autocreate-status');
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('hidden', !text);
  el.classList.toggle('error', !!isError);
}

async function loadMaAutocreateSetting() {
  const toggle = $('#pref-ma-autocreate');
  if (!toggle) return;
  try {
    maAutocreateView = await api('/api/main-agent/autocreate');
    toggle.checked = !!maAutocreateView.enabled;
    maAutocreateHintText();
    maAutocreateStatus('');
  } catch (err) {
    maAutocreateStatus('读取失败：' + err.message, true);
  }
}

async function saveMaAutocreateSetting(e) {
  const toggle = e.currentTarget;
  const want = !!toggle.checked;
  toggle.disabled = true;
  maAutocreateStatus('保存中…', false);
  try {
    maAutocreateView = await api('/api/main-agent/autocreate', {
      method: 'PUT',
      body: JSON.stringify({ enabled: want }),
    });
    toggle.checked = !!maAutocreateView.enabled;
    maAutocreateHintText();
    maAutocreateStatus('已保存。', false);
  } catch (err) {
    toggle.checked = !want;
    maAutocreateStatus('保存失败：' + err.message, true);
  } finally {
    toggle.disabled = false;
  }
}

// ---------- 设置：worker 默认档（服务端持久化） ----------
// 主 Agent 默认提示里「默认 cli / provider / model / effort / 常驻」那一句由
// 服务端拼：运行期设置（本弹窗保存到 <data_dir>/main-agent/worker.json）→
// config.yaml 的 main_agent.worker → 内置模板（未设置则整句省略）。GET 返回
// 合并结果、每项来源和 config 原值；前端只渲染，不自己决定优先级。
// 留空（常驻为「继承」）= 清除该字段的运行期覆盖。
let maWorkerView = null;

// 与服务端 workerDefaultLine 逐项对齐：非空字段按固定顺序用 " / " 连接，
// resident 是三态（null = 提示里不写）。
function workerDefaultLineOf(w) {
  if (!w) return '';
  const parts = [];
  for (const k of ['cli', 'provider', 'model', 'effort']) {
    const v = (w[k] || '').trim();
    if (v) parts.push(v);
  }
  if (typeof w.resident === 'boolean') parts.push(w.resident ? '常驻' : '非常驻');
  return parts.join(' / ');
}

// 「继承 config」占位文案：把 config.yaml 的当前值带出来，用户不用去翻文件。
function maWorkerInheritLabel(field, cfg) {
  const v = cfg ? cfg[field] : undefined;
  if (field === 'resident') {
    return typeof v === 'boolean'
      ? `继承 config（${v ? '常驻' : '非常驻'}）`
      : '继承 config（config 未设置）';
  }
  return v ? `继承 config（${v}）` : '继承 config（config 未设置）';
}

// 带「继承 config」首项的 cli/provider 下拉。运行期存着但已不在当前可选列表
// 里的值不静默丢掉：显式列出来，保存时服务端也会拒绝。
function fillMaWorkerSelect(sel, items, value, inheritLabel) {
  fillSelect(sel, items, '', null);
  const def = document.createElement('option');
  def.value = '';
  def.textContent = inheritLabel;
  sel.insertBefore(def, sel.firstChild);
  const names = new Set((items || []).map((it) => it.name));
  if (value && !names.has(value)) {
    const stale = document.createElement('option');
    stale.value = value;
    stale.textContent = `${value}（不在当前可选列表）`;
    sel.appendChild(stale);
  }
  sel.value = value || '';
}

function maWorkerSelectedCli() {
  const el = $('#ma-worker-cli');
  if (el && el.value) return el.value;
  return ((maWorkerView && maWorkerView.config_worker) || {}).cli || '';
}

function maWorkerSelectedProvider() {
  const el = $('#ma-worker-provider');
  if (el && el.value) return el.value;
  return ((maWorkerView && maWorkerView.config_worker) || {}).provider || '';
}

// 模型下拉与会话创建一致：opencode / mcode / qoder / codex 以及配了
// models_command 的 claude 走 CLI 侧动态目录，其余走 config 静态列表。
async function refreshMaWorkerModel(value) {
  const sel = $('#ma-worker-model');
  if (!sel) return;
  const cfg = (maWorkerView && maWorkerView.config_worker) || {};
  const cliName = maWorkerSelectedCli();
  const providerName = maWorkerSelectedProvider();
  const cur = value !== undefined ? value : sel.value;
  const label = maWorkerInheritLabel('model', cfg);
  const render = (models) => {
    sel.innerHTML = '';
    const def = document.createElement('option');
    def.value = '';
    def.textContent = label;
    sel.appendChild(def);
    const names = new Set();
    for (const m of models || []) {
      names.add(m.name);
      const opt = document.createElement('option');
      opt.value = m.name;
      opt.textContent = m.name;
      sel.appendChild(opt);
    }
    if (cur && !names.has(cur)) {
      const stale = document.createElement('option');
      stale.value = cur;
      stale.textContent = `${cur}（不在当前可选列表）`;
      sel.appendChild(stale);
    }
    sel.value = cur || '';
  };
  if (!providerName) { render([]); return; }
  const kind = provKind(providerName);
  const dynamic = !!cliName && (kind === 'opencode' || kind === 'mcode' || kind === 'qoder'
    || kind === 'codex' || kind === 'pi' || (kind === 'claude' && cliHasModelsCommand(cliName)));
  if (!dynamic) { render(providerModels(providerName)); return; }
  // 竞态防护：连点切换 provider/cli 时，先发后到的请求不能覆盖当前下拉。
  const token = providerName + '|' + cliName;
  sel.dataset.provider = token;
  const models = await modelsForProvider(providerName, cliName);
  if (sel.dataset.provider !== token) return;
  render(models);
}

// 档位下拉随引擎/模型变化：claude 固定集合，其余来自 CLI 目录（与会话创建
// 的 refreshSessionEffort / refreshNewEffort 同源）。空值 = 继承 config。
function renderMaWorkerEffortOptions(sel, keys, value, inheritLabel) {
  sel.innerHTML = '';
  const def = document.createElement('option');
  def.value = '';
  def.textContent = inheritLabel;
  sel.appendChild(def);
  const names = new Set();
  for (const k of keys || []) {
    names.add(k);
    const opt = document.createElement('option');
    opt.value = k;
    opt.textContent = k;
    sel.appendChild(opt);
  }
  if (value && !names.has(value)) {
    const stale = document.createElement('option');
    stale.value = value;
    stale.textContent = `${value}（不在当前可选列表）`;
    sel.appendChild(stale);
  }
  sel.value = value || '';
}

async function refreshMaWorkerEffort(value) {
  const sel = $('#ma-worker-effort');
  if (!sel) return;
  const cfg = (maWorkerView && maWorkerView.config_worker) || {};
  const cliName = maWorkerSelectedCli();
  const providerName = maWorkerSelectedProvider();
  const modelName = $('#ma-worker-model').value || cfg.model || '';
  const kind = cliName ? cliKind(cliName) : (providerName ? provKind(providerName) : 'claude');
  const cur = value !== undefined ? value : sel.value;
  let keys = [];
  if (kind === 'opencode' && cliName && providerName) {
    keys = variantKeysFor(await ocVariantsFor(cliName, providerName), providerName, modelName);
  } else if (kind === 'mcode' && cliName && providerName) {
    keys = mcodeEffortsFor(await mcodeCatalogFor(cliName, providerName), providerName, modelName);
  } else if (kind === 'qoder' && cliName && providerName) {
    keys = qoderEfforts(await qoderCatalogFor(cliName, providerName));
  } else if (kind === 'codex' && cliName && providerName) {
    keys = codexEffortsFor(await codexCatalogFor(cliName, providerName), modelName);
  } else if (kind === 'pi' && cliName && providerName) {
    keys = piEffortsFor(await piCatalogFor(cliName, providerName), modelName);
  } else if (kind === 'dsh') {
    keys = DSH_EFFORTS;
  } else if (kind === 'claude') {
    keys = ['low', 'medium', 'high', 'xhigh', 'max'];
  }
  renderMaWorkerEffortOptions(sel, keys, cur, maWorkerInheritLabel('effort', cfg));
}

// 表单当前值 + 继承 config 后的有效档，用于实时预览。
function maWorkerEffectiveFromForm() {
  const cfg = (maWorkerView && maWorkerView.config_worker) || {};
  const pick = (id, field) => {
    const el = $('#' + id);
    const v = el ? el.value : '';
    if (field === 'resident') {
      if (v === 'true') return true;
      if (v === 'false') return false;
      return typeof cfg.resident === 'boolean' ? cfg.resident : null;
    }
    return v || cfg[field] || '';
  };
  return {
    cli: pick('ma-worker-cli', 'cli'),
    provider: pick('ma-worker-provider', 'provider'),
    model: pick('ma-worker-model', 'model'),
    effort: pick('ma-worker-effort', 'effort'),
    resident: pick('ma-worker-resident', 'resident'),
  };
}

function renderMaWorkerPreview() {
  const eff = maWorkerEffectiveFromForm();
  const line = workerDefaultLineOf(eff);
  const preview = $('#ma-worker-preview');
  if (preview) {
    preview.textContent = line
      ? `主 Agent 提示预览：默认 ${line}`
      : '主 Agent 提示预览：未设置默认档，提示会写「cli/provider/model 按任务选或问用户」。';
  }
  const note = $('#ma-worker-note');
  if (note) {
    const customized = !!(maWorkerView && maWorkerView.prompt_customized);
    note.textContent = customized
      ? '注意：config.yaml 的 main_agent.prompt 已整段替换内置模板，worker 默认档不会出现在主 Agent 提示里。'
      : '保存后，新建 / 重新安装的主 Agent 提示使用这份默认档；已有主 Agent 需在 📡 面板重装提示。';
    note.classList.toggle('warn', customized);
  }
}

function maWorkerStatus(text, isError) {
  const el = $('#ma-worker-status');
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('hidden', !text);
  el.classList.toggle('error', !!isError);
}

// 按服务端返回的视图重建整张表单：overrides 决定选中值，config_worker 提供
// 「继承 config（值）」标签与预览回退。
async function renderMaWorkerForm() {
  const view = maWorkerView || {};
  const cfg = view.config_worker || {};
  const ov = view.overrides || {};
  const cliSel = $('#ma-worker-cli');
  const provSel = $('#ma-worker-provider');
  if (!cliSel || !provSel) return;
  fillMaWorkerSelect(cliSel, state.clis || [], ov.cli, maWorkerInheritLabel('cli', cfg));
  const cliName = maWorkerSelectedCli();
  let providers = state.providers || [];
  if (cliName) providers = providers.filter((p) => kindOf(p) === cliKind(cliName));
  fillMaWorkerSelect(provSel, providers, ov.provider, maWorkerInheritLabel('provider', cfg));
  const residentSel = $('#ma-worker-resident');
  if (residentSel) {
    residentSel.innerHTML = '';
    for (const [v, text] of [
      ['', maWorkerInheritLabel('resident', cfg)],
      ['true', '常驻'],
      ['false', '非常驻'],
    ]) {
      const opt = document.createElement('option');
      opt.value = v;
      opt.textContent = text;
      residentSel.appendChild(opt);
    }
    residentSel.value = ov.resident === true ? 'true' : ov.resident === false ? 'false' : '';
  }
  await refreshMaWorkerModel(ov.model || '');
  await refreshMaWorkerEffort(ov.effort || '');
  renderMaWorkerPreview();
}

async function loadMaWorkerSettings() {
  try {
    maWorkerView = await api('/api/main-agent/worker');
    await renderMaWorkerForm();
    maWorkerStatus('');
  } catch (err) {
    maWorkerStatus('读取失败：' + err.message, true);
  }
}

async function saveMaWorkerSettings() {
  const saveBtn = $('#ma-worker-save');
  const resident = $('#ma-worker-resident').value;
  const payload = {
    cli: $('#ma-worker-cli').value,
    provider: $('#ma-worker-provider').value,
    model: $('#ma-worker-model').value,
    effort: $('#ma-worker-effort').value,
    resident: resident === '' ? null : resident === 'true',
  };
  if (saveBtn) saveBtn.disabled = true;
  try {
    maWorkerView = await api('/api/main-agent/worker', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
    // 默认提示的缓存可能还是旧拼装结果，清掉让下次安装拿到新档。
    state.mainAgentPrompt = null;
    await renderMaWorkerForm();
    maWorkerStatus('已保存。新建 / 重新安装的主 Agent 提示将使用这份默认档。');
  } catch (err) {
    maWorkerStatus('保存失败：' + err.message, true);
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
}

(function initMaWorkerSettings() {
  const cliSel = $('#ma-worker-cli');
  if (!cliSel) return;
  const autoToggle = $('#pref-ma-autocreate');
  if (autoToggle) autoToggle.addEventListener('change', saveMaAutocreateSetting);
  const provSel = $('#ma-worker-provider');
  const modelSel = $('#ma-worker-model');
  const effortSel = $('#ma-worker-effort');
  const residentSel = $('#ma-worker-resident');
  if (!provSel || !modelSel || !effortSel || !residentSel) return;

  // 换 cli：provider 只留同引擎的（与会话创建一致）；原值不再可选就清空。
  cliSel.addEventListener('change', async () => {
    const cfg = (maWorkerView && maWorkerView.config_worker) || {};
    let providers = state.providers || [];
    if (cliSel.value) providers = providers.filter((p) => kindOf(p) === cliKind(cliSel.value));
    const prev = provSel.value;
    const keep = providers.some((p) => p.name === prev) ? prev : '';
    fillMaWorkerSelect(provSel, providers, keep, maWorkerInheritLabel('provider', cfg));
    await refreshMaWorkerModel('');
    await refreshMaWorkerEffort('');
    renderMaWorkerPreview();
  });
  provSel.addEventListener('change', async () => {
    await refreshMaWorkerModel('');
    await refreshMaWorkerEffort('');
    renderMaWorkerPreview();
  });
  modelSel.addEventListener('change', async () => {
    await refreshMaWorkerEffort('');
    renderMaWorkerPreview();
  });
  effortSel.addEventListener('change', renderMaWorkerPreview);
  residentSel.addEventListener('change', renderMaWorkerPreview);
  $('#ma-worker-save').addEventListener('click', saveMaWorkerSettings);
})();

// ---------- 待办备忘（服务端持久化，重启不丢） ----------
// 全局便签：整列表 PUT /api/notes 落盘 data/notes.json。前端为权威源，
// 每次增删改后整表提交（ack 即可，不回填响应）；打开弹窗时 GET 一次回显。
// ID 由前端生成；保存串行化——在途请求期间的新改动合并为一次后续提交，
// 避免并发 PUT 对 notes.json 的 lost-update。
let notes = [];
let notesSaving = false;
let notesDirty = false;
let notesFlashTimer = null;

function newNoteId() {
  if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
  return Date.now().toString(36) + Math.random().toString(36).slice(2);
}

$('#btn-notes').onclick = () => { openModal('#modal-notes'); loadNotes(); };

async function loadNotes() {
  try {
    notes = await api('/api/notes');
  } catch (e) {
    notes = [];
    notesFlash('加载失败：' + e.message);
  }
  renderNotes();
  $('#notes-new').focus();
}

function renderNotes() {
  const list = $('#notes-list');
  list.innerHTML = '';
  $('#notes-empty').classList.toggle('hidden', notes.length > 0);
  for (const n of notes) {
    const row = document.createElement('div');
    row.className = 'note-row' + (n.done ? ' done' : '');

    const check = document.createElement('button');
    check.className = 'note-check';
    check.title = n.done ? '标记为未完成' : '标记为已完成';
    check.innerHTML = n.done
      ? '<i data-lucide="circle-check"></i>'
      : '<i data-lucide="circle"></i>';
    check.onclick = () => { n.done = !n.done; saveNotes(); };

    const text = document.createElement('span');
    text.className = 'note-text';
    text.textContent = n.text;

    const del = document.createElement('button');
    del.className = 'note-del';
    del.title = '删除';
    del.innerHTML = '<i data-lucide="x"></i>';
    del.onclick = () => {
      notes = notes.filter(x => x.id !== n.id);
      saveNotes();
    };

    row.append(check, text, del);
    list.append(row);
  }
  renderIcons(list);
}

// saveNotes 先即时重渲染反映本地改动，再串行化提交：在途时仅置 dirty，
// 其 finally 触发一次携带最新状态的后续提交。
async function saveNotes() {
  renderNotes();
  if (notesSaving) { notesDirty = true; return; }
  notesSaving = true;
  try {
    await api('/api/notes', { method: 'PUT', body: JSON.stringify(notes) });
    notesFlash('已保存', true);
  } catch (e) {
    notesFlash('保存失败：' + e.message);
  } finally {
    notesSaving = false;
    if (notesDirty) { notesDirty = false; saveNotes(); }
  }
}

function notesFlash(msg, ok) {
  const el = $('#notes-status');
  el.textContent = msg;
  el.classList.toggle('ok', !!ok);
  el.classList.remove('hidden');
  clearTimeout(notesFlashTimer);
  notesFlashTimer = setTimeout(() => el.classList.add('hidden'), 1800);
}

function addNote() {
  const input = $('#notes-new');
  const text = input.value.trim();
  if (!text) return;
  notes.unshift({ id: newNoteId(), text, done: false });
  input.value = '';
  saveNotes();
  input.focus();
}

$('#notes-add').onclick = addNote;
$('#notes-new').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); addNote(); }
});
$('#notes-clear').onclick = () => {
  if (!notes.some(n => n.done)) return;
  notes = notes.filter(n => !n.done);
  saveNotes();
};

// ---------- 使用统计弹窗 ----------
// 数据来自 GET /api/stats。服务端增量聚合：仅重扫 mtime/size 变了的会话文件，
// 其余复用逐文件缓存再合并，打开弹窗通常只重扫当前活跃会话一个文件。
// 前端再叠加 stale-while-revalidate：有旧数据先秒渲染、后台静默刷新。
// 热力图评分移植自 cc-haha ActivitySettings：score = 当日会话数*3 +
// ceil(tokens/50000)。档位用 GitHub 贡献图式分位（见 heatLevelFn），
// 不再按全期 max 相对分档——单日峰值会把其余活跃日全压成最浅的 lv1。
const HEAT_COLS = 52; // 周列数（GitHub 贡献图口径：一年）
const HEAT_CELL = 10; // 格子边长 px
const HEAT_GAP = 3;

// 每天的聚合数据（hover/click tooltip 用），renderHeatmap 时重建
let heatByDate = new Map();
let heatPinned = null; // 点击固定的日期
let lastStats = null; // 上次拉取的统计，打开弹窗时即时渲染（stale-while-revalidate）

function fmtTokens(n) {
  if (n >= 1e9) return (n / 1e9).toFixed(n >= 1e10 ? 0 : 1) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + 'M';
  if (n >= 1e3) return Math.round(n / 1e3) + 'K';
  return String(n);
}

function fmtInt(n) { return Number(n).toLocaleString('zh-CN'); }

function dayKey(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

$('#btn-stats').onclick = () => { openModal('#modal-stats'); loadStats(false); };
$('#stats-refresh').onclick = () => loadStats(true);

async function loadStats(fresh) {
  const loading = $('#stats-loading');
  const body = $('#stats-body');
  const btn = $('#stats-refresh');
  const hasOld = !!lastStats;
  if (hasOld) {
    // 已有数据：先即时渲染旧数据，再后台静默刷新（fresh 整页重扫可能稍慢）
    loading.classList.add('hidden');
    body.classList.remove('hidden');
    renderStats(lastStats);
  } else {
    loading.textContent = '统计中…（首次扫描较慢）';
    loading.classList.remove('hidden');
    body.classList.add('hidden');
  }
  if (fresh) { btn.disabled = true; btn.textContent = '刷新中…'; }
  let stats;
  try {
    stats = await api('/api/stats' + (fresh ? '?fresh=1' : ''));
  } catch (e) {
    if (!hasOld) loading.textContent = '统计失败：' + e.message;
    if (fresh) { btn.disabled = false; btn.textContent = '刷新'; }
    return; // 有旧数据则保持显示，不弹错误
  }
  lastStats = stats;
  if (fresh) { btn.disabled = false; btn.textContent = '刷新'; }
  // 弹窗已关闭则不重渲染（避免无谓 DOM 操作）
  if (!$('#modal-stats').classList.contains('hidden')) {
    loading.classList.add('hidden');
    body.classList.remove('hidden');
    renderStats(stats);
  }
}

function renderStats(stats) {
  // 统计口径说明：按引擎拆出各自贡献的会话数（四引擎合并统计）
  const engines = stats.engines || {};
  const scopeParts = [];
  if (engines.claude) scopeParts.push(`Claude Code ${fmtInt(engines.claude)} 个（~/.claude/projects）`);
  if (engines.opencode) scopeParts.push(`opencode ${fmtInt(engines.opencode)} 个`);
  if (engines.mcode) scopeParts.push(`mcode ${fmtInt(engines.mcode)} 个`);
  if (engines.qoder) scopeParts.push(`qoder ${fmtInt(engines.qoder)} 个（~/.qoder-cn/projects）`);
  if (engines.codex) scopeParts.push(`codex ${fmtInt(engines.codex)} 个`);
  if (engines.dsh) scopeParts.push(`dsh ${fmtInt(engines.dsh)} 个（~/.dsh/sessions）`);
  if (engines.pi) scopeParts.push(`pi ${fmtInt(engines.pi)} 个（~/.pi/agent/sessions）`);
  $('#stats-scope').textContent = scopeParts.join(' + ') || (stats.total_sessions ? '本机全部会话' : '无');
  const daily = stats.daily_activity || [];
  const totalTokens = (stats.daily_model_tokens || []).reduce(
    (s, d) => s + Object.values(d.tokens_by_model).reduce((a, b) => a + b, 0), 0);
  const peakHour = stats.peak_activity_hour == null ? '—' : `${stats.peak_activity_hour}:00`;
  const tile = (v, l) => `<div class="stat-tile"><div class="v">${v}</div><div class="l">${l}</div></div>`;
  $('#stats-tiles').innerHTML = [
    tile(fmtInt(stats.total_sessions), '会话'),
    tile(fmtInt(stats.total_messages), '消息'),
    tile(fmtTokens(totalTokens), '总 tokens'),
    tile(`${fmtInt(stats.active_days)} / ${fmtInt(stats.total_days)}`, '活跃天数'),
    tile(`${fmtInt(stats.streaks.current)} 天`, '当前连续'),
    tile(`${fmtInt(stats.streaks.longest)} 天`, '最长连续'),
    tile(peakHour, '峰值时段'),
    tile(stats.favorite_model || '—', '常用模型'),
  ].join('');
  // renderHeatmap 返回"近 30 天"那段尾部；这里一次性拼好热力图脚注
  // （旧写法先由 renderHeatmap 写入、再被这里整体覆盖，近 30 天信息永远丢失）
  const toolCalls = fmtInt(daily.reduce((s, d) => s + d.tool_call_count, 0));
  const heatTail = renderHeatmap(stats);
  $('#heat-detail').textContent = `工具调用共 ${toolCalls} 次 · ${heatTail}`;
}

// 热力图档位：GitHub 贡献图式的非零日分位映射。
// 旧实现按全年 maxScore 线性分档，一个 2.4B tokens 的峰值日就能把其余
// 100 个活跃日里的 86 天压成 lv1（用户反馈「天天高强度用，格子几乎全浅色」）。
// 现在只看非零日的分数分布：排序后按 midrank 百分位分档
// （≤25% lv1、≤50% lv2、≤75% lv3、更高 lv4），并列分数共享同一档，
// 最高分日恒 lv4；零活动日恒 lv0。活跃日太少或分数全相等时没有相对强弱
// 可分，保底统一给中间档 lv2，避免退化回全 lv1。
function heatLevelFn(scores) {
  const active = scores.filter((s) => s > 0).sort((a, b) => a - b);
  const n = active.length;
  if (!n) return () => 0;
  if (active[0] === active[n - 1]) return (s) => (s > 0 ? 2 : 0);
  const max = active[n - 1];
  // 每个分数的并列区间取中点作为百分位：pct = (首个下标 + 末后下标) / 2n
  const pct = new Map();
  for (let i = 0; i < n;) {
    let j = i;
    while (j < n && active[j] === active[i]) j++;
    pct.set(active[i], (i + j) / (2 * n));
    i = j;
  }
  return (s) => {
    if (s <= 0) return 0;
    if (s === max) return 4;
    const p = pct.get(s);
    return p <= 0.25 ? 1 : p <= 0.5 ? 2 : p <= 0.75 ? 3 : 4;
  };
}

function renderHeatmap(stats) {
  const act = new Map((stats.daily_activity || []).map((d) => [d.date, d]));
  const tok = new Map((stats.daily_model_tokens || []).map((d) => [
    d.date, Object.values(d.tokens_by_model).reduce((a, b) => a + b, 0)]));
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const weekStart = new Date(today); weekStart.setDate(weekStart.getDate() - weekStart.getDay()); // 本周日
  const start = new Date(weekStart); start.setDate(start.getDate() - (HEAT_COLS - 1) * 7);
  const dates = [];
  for (let d = new Date(start); d <= today; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) {
    dates.push(new Date(d));
  }
  const scores = dates.map((d) => {
    const a = act.get(dayKey(d));
    if (!a && !tok.has(dayKey(d))) return 0;
    return ((a ? a.session_count : 0) * 3) + Math.ceil((tok.get(dayKey(d)) || 0) / 50000);
  });
  const level = heatLevelFn(scores);
  // tooltip 数据：每天会话/消息/工具/tokens/模型构成
  const tokByModel = new Map((stats.daily_model_tokens || []).map((d) => [d.date, d.tokens_by_model]));
  heatByDate = new Map(dates.map((d) => {
    const key = dayKey(d);
    const a = act.get(key) || null;
    const tm = tokByModel.get(key);
    return [key, {
      a,
      tokens: tok.get(key) || 0,
      models: tm ? Object.entries(tm).sort((x, y) => y[1] - x[1]).slice(0, 3) : [],
    }];
  }));
  const cells = dates.map((d, i) =>
    `<div class="heat-cell lv${level(scores[i])}" data-date="${dayKey(d)}"></div>`).join('');
  $('#heatmap').innerHTML = `
    <div class="heat-days">
      <span class="heat-day-label" style="grid-row:2">周一</span>
      <span class="heat-day-label" style="grid-row:4">周三</span>
      <span class="heat-day-label" style="grid-row:6">周五</span>
    </div>
    <div class="heat-grid">${cells}</div>`;
  // 月份标签：每列（周）首日所在月份变化时标一个
  const labels = [];
  let prevMonth = -1;
  for (let col = 0; col < HEAT_COLS; col++) {
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + col * 7);
    if (d > today) break;
    if (d.getMonth() !== prevMonth) {
      labels.push(`<span class="heat-month-label" style="left:${col * (HEAT_CELL + HEAT_GAP)}px">${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}</span>`);
      prevMonth = d.getMonth();
    }
  }
  $('#heat-months').innerHTML = labels.join('');
  const l30 = dates.slice(-30).filter((d) => act.has(dayKey(d)) || tok.has(dayKey(d)));
  $('#heat-legend').innerHTML = `少 ${[0, 1, 2, 3, 4].map((i) => `<span class="heat-cell lv${i}"></span>`).join('')} 多`;
  // 返回"近 30 天"尾部，由 renderStats 一次性写入 #heat-detail（避免读写顺序丢信息）
  return `近 30 天：${fmtInt(l30.length)} 天活跃，${fmtTokens(l30.reduce((s, d) => s + (tok.get(dayKey(d)) || 0), 0))} tokens`;
}

// ---------- 热力图 tooltip：hover 跟随，点击固定（再点同一天取消） ----------
function heatTipHtml(date) {
  const d = heatByDate.get(date);
  const head = `<div class="ht-date">${date}</div>`;
  if (!d || (!d.a && d.tokens === 0)) return head + '<div class="ht-empty">这一天没有活动</div>';
  const rows = [];
  if (d.a) {
    rows.push(`<div class="ht-row"><span>会话</span><span class="v">${d.a.session_count}</span></div>`);
    rows.push(`<div class="ht-row"><span>消息</span><span class="v">${fmtInt(d.a.message_count)}</span></div>`);
    rows.push(`<div class="ht-row"><span>工具调用</span><span class="v">${fmtInt(d.a.tool_call_count)}</span></div>`);
  }
  rows.push(`<div class="ht-row"><span>tokens</span><span class="v">${fmtTokens(d.tokens)}</span></div>`);
  for (const [model, n] of d.models) {
    rows.push(`<div class="ht-row"><span class="ht-model" title="${escHtml(model)}">${escHtml(model)}</span><span class="v">${fmtTokens(n)}</span></div>`);
  }
  return head + rows.join('');
}

function showHeatTip(cell) {
  const tip = $('#heat-tooltip');
  const wrap = document.querySelector('.stats-heat');
  if (!tip || !wrap) return;
  tip.innerHTML = heatTipHtml(cell.dataset.date);
  tip.classList.remove('hidden');
  const w = wrap.getBoundingClientRect();
  const r = cell.getBoundingClientRect();
  const tw = tip.offsetWidth || 170;
  const th = tip.offsetHeight || 90;
  let left = r.left - w.left + 14;                        // 默认贴右侧
  if (left + tw > w.width - 4) left = r.left - w.left - tw - 6; // 越界翻到左侧
  let top = r.top - w.top - th - 6;                       // 默认放上方
  if (top < 2) top = r.top - w.top + 16;                  // 上方没空间放下方
  tip.style.left = Math.max(2, left) + 'px';
  tip.style.top = Math.max(2, top) + 'px';
}

function hideHeatTip() {
  heatPinned = null;
  $('#heat-tooltip').classList.add('hidden');
}

$('#heatmap').addEventListener('mouseover', (e) => {
  const cell = e.target.closest ? e.target.closest('.heat-cell') : null;
  if (!cell || heatPinned) return; // 点击固定后 hover 不打扰
  showHeatTip(cell);
});
$('#heatmap').addEventListener('mouseleave', () => {
  if (!heatPinned) $('#heat-tooltip').classList.add('hidden');
});
$('#heatmap').addEventListener('click', (e) => {
  const cell = e.target.closest ? e.target.closest('.heat-cell') : null;
  if (!cell) return;
  if (heatPinned === cell.dataset.date) { hideHeatTip(); return; }
  heatPinned = cell.dataset.date;
  showHeatTip(cell);
});

$('#btn-new').onclick = async () => {
  const firstCli = state.clis[0] && state.clis[0].name;
  fillCLISelect($('#new-cli'), firstCli);
  const k0 = cliKind(firstCli);
  fillProviderSelect($('#new-provider'), '', k0);
  fillModelSelect($('#new-model'), $('#new-provider').value, '', $('#new-cli').value);
  applyNewEngineUI(k0);
  $('#new-resident').checked = false;
  $('#new-peer-name').value = '';
  $('#new-peer-wrap').classList.add('hidden');
  const cfg = await api('/api/config');
  $('#new-cwd').placeholder = cfg.default_cwd || '/path/to/project';
  openModal('#modal-new');
};

// quick-create 弹窗：clis 列表本就带 kind 后缀（fillCLISelect 标签），切 cli
// 时 provider 归位同 kind 首个；effort 下拉由 refreshNewEffort 按模型 variants
// 动态填充（原「opencode 无此概念」的固定隐藏不再适用）。常驻开关只有 claude
// 引擎支持，其余隐藏（后端对其它 kind 的 resident/peer_name 直接 400）。
function applyNewEngineUI(kind) {
  refreshNewEffort();
  applyPermOptions($('#new-perm'), kind || 'claude', $('#new-perm').value);
  const claude = (kind || 'claude') === 'claude';
  $('#new-resident-wrap').classList.toggle('hidden', !claude);
  if (!claude) {
    $('#new-resident').checked = false;
    $('#new-peer-name').value = '';
    $('#new-peer-wrap').classList.add('hidden');
  }
}

$('#new-resident').addEventListener('change', (e) => {
  $('#new-peer-wrap').classList.toggle('hidden', !e.target.checked);
  if (e.target.checked) $('#new-peer-name').focus();
});

$('#new-cli').addEventListener('change', () => {
  const kind = cliKind($('#new-cli').value);
  fillProviderSelect($('#new-provider'), '', kind);
  fillModelSelect($('#new-model'), $('#new-provider').value, '', $('#new-cli').value);
  applyNewEngineUI(kind);
});

$('#new-provider').addEventListener('change', (e) => {
  // cli 名必须传下去：mcode / qoder 的模型列表来自 CLI 侧目录（按 cli+provider
  // 拉取），漏了它就会退回 config 的静态 models——对这两个引擎恒为空。
  fillModelSelect($('#new-model'), e.target.value, '', $('#new-cli').value);
  refreshNewEffort();
});

$('#new-model').addEventListener('change', refreshNewEffort);

$('#new-submit').onclick = async () => {
  const resident = cliKind($('#new-cli').value) === 'claude' && $('#new-resident').checked;
  const body = {
    name: $('#new-name').value.trim(),
    cli: $('#new-cli').value,
    provider: $('#new-provider').value,
    cwd: $('#new-cwd').value.trim(),
    model: $('#new-model').value,
    effort: $('#new-effort').value,
    permission_mode: $('#new-perm').value,
    resident: resident || undefined,
    peer_name: resident ? ($('#new-peer-name').value.trim() || undefined) : undefined,
  };
  try {
    const s = await api('/api/sessions', { method: 'POST', body: JSON.stringify(body) });
    $('#modal-new').classList.add('hidden');
    $('#new-name').value = ''; $('#new-cwd').value = '';
    await loadSessions();
    openSession(s.id);
  } catch (e) {
    alert('新建会话失败：' + e.message);
  }
};

// 各引擎共用一套列表/预览 UI，源由 #import-cli 的 kind 决定；顶部页签是
// 快捷切换（把 import-cli 指到该 kind 的第一个 cli 并重扫）。
const IMPORT_HINTS = {
  claude: 'SSH 里找 session id：<code>ls -t ~/.claude/projects/*/*.jsonl | head</code>（文件名 <code>~/.claude/projects/&lt;cwd-slug&gt;/&lt;session-id&gt;.jsonl</code>）',
  opencode: 'opencode 会话存于 opencode 自己的存储（<code>opencode session list</code>）。导入时会话按导出里的模型对齐到所选 provider。',
  mcode: 'mcode 会话存于它自己的运行时数据目录（<code>~/.minimax/v2/sessions/</code>，每个会话一个日期目录，session id 是 <code>mvs_</code> 开头的串）。导入时按 transcript 里的模型对齐到所选 provider；工作区需在下一步自行填写。',
  qoder: 'qoder 会话存于 <code>~/.qoder-cn/projects/&lt;cwd-slug&gt;/&lt;session-id&gt;.jsonl</code>（与 Claude Code 同构，只是 home 不同）。也可以 <code>qoderclicn --list-sessions</code> 看当前项目的会话。',
  codex: 'codex 会话存于 <code>$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*-&lt;session-id&gt;.jsonl</code>（wrapper 的 home 以 <code>cli.home</code> 为准）。导入时按 transcript 里的模型对齐到所选 provider。',
  dsh: 'dsh 会话存于 <code>$DSH_HOME/sessions/&lt;cwd-slug&gt;/&lt;session-id&gt;/session.vN.jsonl.zstd</code>（默认 home 是 <code>~/.dsh</code>）。导入时按 transcript 里的模型对齐到所选 provider。',
  pi: 'pi 会话存于 <code>~/.pi/agent/sessions/&lt;cwd-slug&gt;/&lt;timestamp&gt;_&lt;session-id&gt;.jsonl</code>（<code>cli.home</code> 或 <code>PI_CODING_AGENT_DIR</code> 可改 agent 目录）。导入时按 transcript 里的模型对齐到所选 provider。',
};

function syncImportTabs(kind) {
  $('#import-hint').innerHTML = IMPORT_HINTS[kind] || '';
  document.querySelectorAll('#import-tabs .import-tab').forEach((t) => {
    t.classList.toggle('active', t.dataset.kind === kind);
  });
}

$('#import-tabs').addEventListener('click', (e) => {
  const tab = e.target.closest('.import-tab');
  if (!tab || tab.classList.contains('hidden') || tab.classList.contains('active')) return;
  const cli = state.clis.find((c) => kindOf(c) === tab.dataset.kind);
  if (!cli) return;
  $('#import-cli').value = cli.name;
  $('#import-cli').dispatchEvent(new Event('change'));
});

$('#btn-import').onclick = () => {
  // 页签只显示有对应 kind cli 的引擎
  document.querySelectorAll('#import-tabs .import-tab').forEach((t) => {
    const has = state.clis.some((c) => kindOf(c) === t.dataset.kind);
    t.classList.toggle('hidden', !has);
  });
  const cli = state.clis[0];
  fillCLISelect($('#import-cli'), cli && cli.name);
  fillProviderSelect($('#import-provider'), '', cli && kindOf(cli));
  state.importList = [];
  $('#import-cwd').value = '';
  $('#import-prefix').value = '';
  syncImportTabs(cli && kindOf(cli));
  openModal('#modal-import');
  scanImport();
};

$('#import-scan').onclick = scanImport;
$('#import-prefix').addEventListener('input', renderImportList);
$('#import-cwd').addEventListener('input', renderImportList);
// 切 cli（含页签驱动）→ provider 归位到同 kind 首个 + 重扫
$('#import-cli').addEventListener('change', () => {
  const kind = cliKind($('#import-cli').value);
  syncImportTabs(kind);
  fillProviderSelect($('#import-provider'), '', kind);
  scanImport();
});

async function scanImport() {
  const el = $('#import-list');
  el.innerHTML = '<div style="color:var(--dim);padding:20px;text-align:center">扫描中...</div>';
  const cliSel = $('#import-cli');
  const kind = cliKind(cliSel.value);
  state.importKind = kind;
  const cwd = $('#import-cwd').value.trim();
  const prefix = $('#import-prefix').value.trim();
  // mcode 的会话目录不记录工作目录（那份信息只在它的运行时 sqlite 里，而本项目
  // 刻意不链接 sqlite 驱动），所以这个输入框对 mcode 从"过滤"变成"导入时使用"，
  // 必须让用户看见并填。
  $('#import-cwd').placeholder = kind === 'mcode'
    ? '工作目录（mcode 不记录会话目录，导入时按此设置）'
    : (kind === 'opencode' ? '工作目录过滤（留空 = 全部项目）' : '工作目录过滤');
  const params = new URLSearchParams();
  if (kind === 'opencode' || kind === 'mcode' || kind === 'codex' || kind === 'dsh' || kind === 'pi') {
    // opencode / mcode / codex / dsh / pi 的会话源在各自 CLI 自己的存储里，按 cli 查询
    params.set('cli', cliSel.value);
  }
  // claude / qoder / opencode / codex / dsh / pi 都记录会话目录，cwd 是过滤条件；
  // 留空时服务端列全部项目。
  if (cwd && (kind === 'claude' || kind === 'qoder' || kind === 'opencode' || kind === 'codex' || kind === 'dsh' || kind === 'pi')) params.set('cwd', cwd);
  if (prefix) params.set('prefix', prefix);
  const url = (kind === 'claude'
      ? '/api/claude-sessions'
      : (kind === 'mcode' ? '/api/mcode-sessions'
        : (kind === 'qoder' ? '/api/qoder-sessions'
          : (kind === 'codex' ? '/api/codex-sessions'
            : (kind === 'dsh' ? '/api/dsh-sessions'
              : (kind === 'pi' ? '/api/pi-sessions' : '/api/opencode-sessions'))))))
    + '?' + params.toString();
  try {
    state.importList = await api(url);
  } catch (e) {
    el.innerHTML = '<div style="color:var(--red);padding:20px">' + e.message + '</div>';
    return;
  }
  renderImportList();
}

function renderImportList() {
  const cwd = $('#import-cwd').value.trim();
  const prefix = $('#import-prefix').value.trim().toLowerCase();
  // 客户端二次筛选（扫描时 cwd 已传给服务端，但 prefix 实时生效更顺手）
  let list = state.importList || [];
  if (cwd && list.length && !list[0].cwd) { /* 服务端 cwd 已过滤；这里不重复 */ }
  if (prefix) {
    list = list.filter((it) => it.session_id.toLowerCase().startsWith(prefix));
  }
  const el = $('#import-list');
  el.innerHTML = '';
  if (!list.length) {
    el.innerHTML = '<div style="color:var(--dim);padding:20px;text-align:center">没有匹配的会话</div>';
    return;
  }
  for (const item of list) {
    const row = document.createElement('div');
    row.className = 'import-item';
    row.innerHTML = `
      <div class="info">
        <div class="t"></div>
        <div class="m"></div>
      </div>
      <button class="ghost-btn copy-id" title="复制完整 session id"><i data-lucide="copy"></i></button>
      <button class="primary-btn import-btn">导入</button>`;
    row.querySelector('.t').textContent = item.title || '(untitled)';
    row.querySelector('.m').textContent = `${item.session_id.slice(0, 8)} · ${item.cwd || '?'} · ${timeAgo(item.updated_at)}`;
    row.onclick = (e) => {
      if (e.target.closest('button')) return;
      selectImportPreview(item, row);
    };
    row.querySelector('.copy-id').onclick = async (e) => {
      const btn = e.target.closest('button') || e.target;
      try {
        await copyText(item.session_id);
        flashCheck(btn, btn.innerHTML);
      } catch (_) {
        prompt('复制失败，请手动复制：', item.session_id);
      }
    };
    row.querySelector('.import-btn').onclick = async () => {
      if (state.importKind === 'mcode' && !cwd) {
        alert('mcode 会话不记录创建时的目录，请先在上方填写该会话的工作目录再导入。');
        $('#import-cwd').focus();
        return;
      }
      try {
        const s = await api('/api/sessions/import', {
          method: 'POST',
          body: JSON.stringify({
            claude_session_id: item.session_id,
            cwd: item.cwd || cwd,
            cli: $('#import-cli').value,
            provider: $('#import-provider').value,
            name: item.title.slice(0, 60),
          }),
        });
        $('#modal-import').classList.add('hidden');
        await loadSessions();
        openSession(s.id);
      } catch (e) {
        alert('导入失败：' + e.message);
      }
    };
    el.appendChild(row);
  }
  renderIcons(el);
}

// ---------- 导入预览（右侧面板）：选中列表行后拉取该会话最近消息 ----------
const importPreviewCache = new Map(); // key: session_id|updated_at（文件 mtime 变化即过期）

async function selectImportPreview(item, row) {
  document.querySelectorAll('.import-item.sel').forEach((el) => el.classList.remove('sel'));
  row.classList.add('sel');
  const pane = $('#import-preview');
  const cacheKey = item.session_id + '|' + item.updated_at;
  let p = importPreviewCache.get(cacheKey);
  if (!p) {
    pane.innerHTML = '<div class="ip-empty">加载中…</div>';
    const params = new URLSearchParams({ id: item.session_id });
    const kind = state.importKind;
    if (kind === 'opencode' || kind === 'mcode' || kind === 'codex' || kind === 'dsh' || kind === 'pi') {
      params.set('cli', $('#import-cli').value);
    } else if (item.cwd) {
      params.set('cwd', item.cwd);
    }
    try {
      const base = kind === 'claude' ? 'claude-sessions'
        : (kind === 'mcode' ? 'mcode-sessions'
          : (kind === 'qoder' ? 'qoder-sessions'
            : (kind === 'codex' ? 'codex-sessions'
              : (kind === 'dsh' ? 'dsh-sessions'
                : (kind === 'pi' ? 'pi-sessions' : 'opencode-sessions')))));
      p = await api('/api/' + base + '/preview?' + params.toString());
    } catch (e) {
      pane.innerHTML = '<div class="ip-empty">加载失败：' + e.message + '</div>';
      return;
    }
    importPreviewCache.set(cacheKey, p);
    if (importPreviewCache.size > 50) importPreviewCache.delete(importPreviewCache.keys().next().value);
  }
  pane.innerHTML = renderImportPreview(p, item.title);
  renderIcons(pane);
}

function escHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

function renderImportPreview(p, title) {
  const msgs = (p.messages || []).map((m) => `
    <div class="ip-msg">
      <div class="ip-msg-head">
        <span class="role-badge ${m.role === 'user' ? 'user' : 'asst'}">${m.role === 'user' ? '用户' : '助手'}</span>
        <span class="ip-msg-ts">${m.ts ? formatMsgTime(m.ts).slice(0, 16) : ''}</span>
      </div>
      <div class="ip-msg-text">${escHtml(m.text)}</div>
    </div>`).join('');
  return `
    <div class="ip-title">${escHtml(title || '(empty)')}</div>
    <div class="ip-meta">
      <span class="ip-cwd" title="${escHtml(p.cwd || '')}">${escHtml(p.cwd || '?')}</span>
      ${p.branch ? `<span class="ip-branch"><i data-lucide="git-branch"></i>${escHtml(p.branch)}</span>` : ''}
      <span class="ip-active">最后活跃 ${timeAgo(p.updated_at)}</span>
    </div>
    <div class="ip-where">离开时</div>
    ${msgs || '<div class="ip-empty">（无消息）</div>'}`;
}

// ---------- new-session composer view ----------
let nsPendingCwd = '';

async function openNewSessionView(cwd) {
  nsPendingCwd = cwd || '';
  if (typeof agentHideNeedsView === 'function') agentHideNeedsView();
  $('#chat-view').classList.add('hidden');
  $('#group-view').classList.add('hidden');
  const sharesView = $('#shares-view');
  if (sharesView) sharesView.classList.add('hidden');
  clearSharesHash();
  relocatePermCards();
  $('#empty-state').classList.add('hidden');
  $('#new-session-view').classList.remove('hidden');
  $('#ns-cwd-display').textContent = cwd ? `工作区: ${cwd}` : '';
  const inp = $('#ns-input');
  inp.value = '';
  inp.style.height = 'auto';
  state.nsAttached = [];
  renderNsAttached();
  // 每次进入清空名称/常驻，避免上一次的输入残留到新会话
  $('#ns-name').value = '';
  $('#ns-resident-check').checked = false;
  $('#ns-resident-name').value = '';
  $('#ns-resident-name').classList.add('hidden');
  inp.focus();

  const cliSel = $('#ns-cli');
  const providerSel = $('#ns-provider');
  const modelSel = $('#ns-model');
  cliSel.innerHTML = state.clis.map((c) => `<option value="${c.name}">${c.name}${kindOf(c) === 'claude' ? '' : ' · ' + c.kind}</option>`).join('');
  if (state.clis.length) cliSel.value = state.clis[0].name;
  const k0 = cliKind(cliSel.value);
  renderProviderOptions(providerSel, k0);
  renderModelOptions(modelSel, providerSel.value);
  applyNsEngineUI(k0);
  // cli 决定引擎 → provider 列表、推理等级控件、已附图片随之联动
  cliSel.onchange = () => {
    const kind = cliKind(cliSel.value);
    renderProviderOptions(providerSel, kind);
    renderModelOptions(modelSel, providerSel.value);
    applyNsEngineUI(kind);
    if (!engineTakesImages(kind)) dropNsImages(`已切换到 ${kind} 引擎，暂不支持图片消息，已移除图片附件`);
  };
  providerSel.onchange = () => {
    renderModelOptions(modelSel, providerSel.value);
    refreshNsEffort(); // provider/模型变了 → variants 键集合可能变
  };
  modelSel.onchange = () => {
    refreshNsEffort(); // 模型变了 → variants 键集合可能变
  };
}

function renderProviderOptions(sel, kind) {
  const items = kind ? state.providers.filter((p) => kindOf(p) === kind) : state.providers;
  sel.innerHTML = items.map((p) => `<option value="${p.name}">${p.name}</option>`).join('');
  if (items.length) sel.value = items[0].name;
}

// 新建会话视图的引擎可见面：effort 下拉由 refreshNsEffort 按所选模型
// variants 动态填充（opencode 无 variants 的模型自然隐藏）；常驻开关只有
// claude 引擎支持（后端对其它 kind 的 resident/peer_name 直接 400），其余隐藏。
function applyNsEngineUI(kind) {
  refreshNsEffort();
  applyPermOptions($('#ns-perm'), kind || 'claude', $('#ns-perm').value);
  const claude = (kind || 'claude') === 'claude';
  $('#ns-resident-wrap').classList.toggle('hidden', !claude);
  if (!claude) {
    $('#ns-resident-check').checked = false;
    $('#ns-resident-name').value = '';
    $('#ns-resident-name').classList.add('hidden');
  }
}

function dropNsImages(msg) {
  if (!(state.nsAttached || []).some((a) => a.kind === 'image')) return;
  state.nsAttached = state.nsAttached.filter((a) => a.kind !== 'image');
  renderNsAttached();
  alert(msg);
}
function renderModelOptions(sel, providerName) {
  // opencode / mcode / qoder 的模型不在 config 里静态声明（可用集合由 CLI 自己
  // 决定），异步拉目录后重建；dataset.provider 防止连点切换时旧请求覆盖新结果。
  const kind = provKind(providerName);
  if (kind === 'opencode' || kind === 'mcode' || kind === 'qoder' || kind === 'codex' || kind === 'pi'
    || (kind === 'claude' && cliHasModelsCommand($('#ns-cli').value))) {
    const cliName = $('#ns-cli').value;
    sel.dataset.provider = providerName;
    modelsForProvider(providerName, cliName).then((models) => {
      if (sel.dataset.provider !== providerName) return;
      sel.innerHTML = models.map((m) => `<option value="${m.name}">${m.name}</option>`).join('');
      if (models.length) sel.value = models[0].name;
      // 目录是异步到的：模型真正落定后重建一次档位下拉，否则首屏会
      // 因为 model.value 还是空而把 reasoning 控件整个隐藏。
      refreshNsEffort();
    });
    return;
  }
  const models = providerModels(providerName);
  sel.innerHTML = models.map((m) => `<option value="${m.name}">${m.name}</option>`).join('');
  if (models.length) sel.value = models[0].name;
}

function renderNsAttached() {
  const box = $('#ns-attached');
  box.innerHTML = '';
  box.classList.toggle('hidden', !state.nsAttached || state.nsAttached.length === 0);
  (state.nsAttached || []).forEach((att, idx) => {
    const t = document.createElement('div');
    if (att.kind === 'file') {
      t.className = 'attached-thumb attached-file';
      t.innerHTML = `<i data-lucide="file" class="af-icon"></i><span class="af-name"></span><span class="af-size"></span><button class="remove" title="移除">×</button>`;
      t.querySelector('.af-name').textContent = att.name;
      t.querySelector('.af-name').title = att.name;
      t.querySelector('.af-size').textContent = fmtBytes(att.size);
    } else {
      t.className = 'thumb';
      t.innerHTML = `<img src="${att.data}"><button class="remove">×</button>`;
    }
    t.querySelector('.remove').onclick = () => {
      state.nsAttached.splice(idx, 1);
      renderNsAttached();
    };
    box.appendChild(t);
  });
  renderIcons(box);
}

async function nsSend() {
  const content = $('#ns-input').value.trim();
  if (!content && !(state.nsAttached && state.nsAttached.length)) return;
  const cli = $('#ns-cli').value;
  const provider = $('#ns-provider').value;
  const model = $('#ns-model').value;
  const effort = $('#ns-effort').value;
  const perm = $('#ns-perm').value;
  const nameInput = $('#ns-name').value.trim();
  // 常驻只有 claude 支持；地址名留空则后端 effectivePeerName 回退到会话名
  const resident = cliKind(cli) === 'claude' && $('#ns-resident-check').checked;
  const peerName = resident ? $('#ns-resident-name').value.trim() : '';
  if (!cli || !provider || !model) { alert('请先选择配置'); return; }

  // Backend runner.Image expects {media_type, data} with data being raw
  // base64 (no "data:...;base64," prefix). nsAttached keeps the full dataURL
  // for thumbnails, so normalize here.
  const images = (state.nsAttached || []).filter((a) => a.kind === 'image').map((img) => ({
    media_type: img.mime,
    data: stripDataURLPrefix(img.data),
  }));
  if (images.length && !engineTakesImages(cliKind(cli))) {
    alert(`${cliKind(cli)} 引擎暂不支持图片消息（文件附件可用）`);
    return;
  }
  const nAttach = state.nsAttached ? state.nsAttached.length : 0;
  const autoName = content
    ? (content.length > 30 ? content.slice(0, 30) + '…' : content)
    : (nAttach ? (images.length ? '[图片]' : '[附件]') : '新会话');
  const name = nameInput || autoName;
  let sess;
  try {
    sess = await api('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({
        name, cli, provider, model, cwd: nsPendingCwd,
        effort: effort || undefined,
        permission_mode: perm || undefined,
        resident: resident || undefined,
        peer_name: peerName || undefined,
      }),
    });
  } catch (e) {
    alert('新建会话失败：' + e.message);
    return;
  }
  $('#new-session-view').classList.add('hidden');
  const nsFiles = [...(state.nsAttached || [])];
  state.nsAttached = [];
  // 文件附件：会话建成后才拿到 sid，此时才上传到 data/uploads/<sid>/。
  // 失败则停在当前会话，用户可在聊天里补传。
  const files = [];
  for (const a of nsFiles) {
    if (a.kind !== 'file') continue;
    try {
      const up = await uploadAttachment(a.file, sess.id);
      files.push({ name: up.name, path: up.path });
    } catch (e) {
      setErrorBanner(`上传失败：${a.name}（${e.message || 'unknown error'}）`);
      files.length = 0; // 半截文件不发给模型，整条附件作废
      break;
    }
  }
  await loadSessions();
  await openSession(sess.id);
  // Optimistic bubble so the user sees their message immediately even if SSE
  // hasn't connected yet (race between EventSource open + first event push).
  appendOptimisticUser(content, images, files);
  scrollBottom();
  await api(`/api/sessions/${sess.id}/messages`, {
    method: 'POST',
    body: JSON.stringify({ text: content, images, files }),
  });
  updateStatusUI({ running: true, queued: 0 });
}

$('#ns-send').onclick = nsSend;
// 勾选常驻才显示地址名输入（留空则取会话名）
$('#ns-resident-check').onchange = (e) => {
  const on = e.target.checked;
  $('#ns-resident-name').classList.toggle('hidden', !on);
  if (on) $('#ns-resident-name').focus();
};
$('#ns-input').onkeydown = (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    nsSend();
  }
};
// textarea auto-grow
$('#ns-input').addEventListener('focus', () => { slashTextarea = nsInputEl; slashPopup = nsSlashPopupEl; });
$('#ns-input').addEventListener('input', onInputChange);
$('#ns-input').addEventListener('blur', () => { setTimeout(closeSlashPopup, 200); });
$('#ns-input').onkeydown = (e) => {
  if (slashState.open) {
    if (e.key === 'ArrowDown') { e.preventDefault(); moveSlashActive(1); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); moveSlashActive(-1); return; }
    if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
      e.preventDefault(); selectSlashItem(); return;
    }
    if (e.key === 'Escape') { e.preventDefault(); closeSlashPopup(); return; }
  }
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    nsSend();
  }
};
$('#ns-attach').onclick = () => $('#ns-attach-file').click();
$('#ns-attach-file').onchange = async (e) => {
  await nsAttachFiles([...e.target.files]);
  e.target.value = '';
};

// 与主 composer 不同的地方：文件在会话建成那一刻才上传（先要拿到 sid），
// 这里先把 File 对象留在内存里，nsSend 里统一上传。
async function nsAttachFiles(files) {
  for (const f of files) {
    if (!nsAttachOk(f)) continue;
    state.nsAttached = state.nsAttached || [];
    const noInlineImages = !engineTakesImages(cliKind($('#ns-cli').value));
    if (ALLOWED_MIME.includes(f.type) && noInlineImages) {
      // mcode 引擎没有内嵌图片通道：图片按文件附件走（`mcode exec --file`），
      // 视觉模型可直接看到。会话建成后 nsSend 统一上传为 path。
      state.nsAttached.push({ kind: 'file', name: f.name, size: f.size, file: f });
      continue;
    }
    if (ALLOWED_MIME.includes(f.type)) {
      // 新建会话页先留在内存里（拿到 sid 前无法上传）：这里同样先缩图，
      // 缩完再拼回 dataURL 给缩略图用。
      const img = await inlineImageData(f);
      state.nsAttached.push({
        kind: 'image',
        data: `data:${img.media_type};base64,${img.data}`,
        mime: img.media_type,
      });
    } else {
      state.nsAttached.push({ kind: 'file', name: f.name, size: f.size, file: f });
    }
  }
  renderNsAttached();
}

function nsAttachOk(f) {
  const atts = state.nsAttached || [];
  // 无内嵌图片通道的引擎，图片按文件附件计（见 nsAttachFiles）
  const asFile = ALLOWED_MIME.includes(f.type) && !engineTakesImages(cliKind($('#ns-cli').value));
  if (!ALLOWED_MIME.includes(f.type) || asFile) {
    if (atts.filter((a) => a.kind === 'file').length >= MAX_FILES) {
      alert(`最多 ${MAX_FILES} 个文件附件`);
      return false;
    }
    if (f.size > MAX_FILE_BYTES) {
      alert(`文件过大：${f.name}（${fmtMiB(f.size)}MB > ${MAX_FILE_BYTES >> 20}MB）`);
      return false;
    }
  } else {
    if (atts.filter((a) => a.kind === 'image').length >= MAX_IMAGES) {
      alert(`最多 ${MAX_IMAGES} 张图片`);
      return false;
    }
    if (f.size > MAX_IMAGE_BYTES) {
      alert(`图片过大：${f.name}（${(f.size / 1024 / 1024).toFixed(1)}MB > ${MAX_IMAGE_BYTES / 1024 / 1024}MB）`);
      return false;
    }
  }
  return true;
}
// paste 支持图片与文件
$('#ns-input').addEventListener('paste', async (e) => {
  const items = e.clipboardData && e.clipboardData.items;
  if (!items) return;
  const files = [];
  for (const it of items) {
    if (it.kind === 'file') {
      const f = it.getAsFile();
      if (f) files.push(f);
    }
  }
  if (files.length) {
    e.preventDefault();
    await nsAttachFiles(files);
  }
});

// ---------- mobile: drawer nav + bottom sheet ----------
const isMobile = () => window.matchMedia('(max-width: 640px)').matches;

function openDrawer() {
  document.body.classList.add('drawer-open');
  $('#drawer-overlay').classList.remove('hidden');
  renderIcons();
}
function closeDrawer() {
  document.body.classList.remove('drawer-open');
  $('#drawer-overlay').classList.add('hidden');
}

function syncSheetFromCurrent() {
  if (!state.current) return;
  if (state.pendingSwitch) {
    renderPendingSwitchSelects();
    applyPermOptions($('#sheet-perm'), state.pendingSwitch.kind, state.pendingSwitch.permission_mode || '');
    const cwd = state.current.cwd || '';
    $('#sheet-cwd').value = cwd;
    $('#sheet-cwd').title = cwd;
    renderIcons();
    return;
  }
  const engine = state.current.engine || 'claude';
  fillCLISelect($('#sheet-cli'), state.current.cli, null);
  fillProviderSelect($('#sheet-provider'), state.current.provider, engine);
  fillModelSelect($('#sheet-model'), state.current.provider, state.current.model_override, state.current.cli);
  $('#sheet-effort').value = state.current.effort_override || '';
  applyPermOptions($('#sheet-perm'), engine, state.current.permission_mode || '');
  const cwd = state.current.cwd || '';
  $('#sheet-cwd').value = cwd;
  $('#sheet-cwd').title = cwd;
  renderIcons();
  refreshSessionEffort(); // sheet 的 effort options 也要按当前会话重建（见 applyEffortOptions）
}

function openSheet() {
  if (!state.current) return;
  syncSheetFromCurrent();
  document.body.classList.add('sheet-open');
  $('#chat-sheet').classList.remove('hidden');
  renderIcons();
}
function closeSheet() {
  document.body.classList.remove('sheet-open');
  $('#chat-sheet').classList.add('hidden');
}

$('#btn-drawer').onclick = openDrawer;
$('#btn-drawer-standalone').onclick = openDrawer;
$('#btn-chat-menu').onclick = () => {
  if (document.body.classList.contains('sheet-open')) closeSheet();
  else openSheet();
};
$('#drawer-overlay').onclick = closeDrawer;

// click outside the bottom sheet closes it
document.addEventListener('pointerdown', (e) => {
  if (!document.body.classList.contains('sheet-open')) return;
  if (!e.target.closest('#chat-sheet')) closeSheet();
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    // 层级链：最上层先关，一次 Esc 只退一层
    if (gmOpen) closeGroupMemberPanel();
    else if (state.showSearch) $('#btn-search-toggle').click();
    else if (!$('#file-viewer').classList.contains('hidden')) closeFileViewer();
    else if (document.body.classList.contains('sheet-open')) closeSheet();
    else if (document.body.classList.contains('drawer-open')) closeDrawer();
  }
});

// sheet 里的选择要先同步到主下拉再派发 change（主处理器读的是 e.target.value）
const syncSheetSelect = (sheetSel, mainSel) => {
  sheetSel.onchange = (e) => {
    mainSel.value = e.target.value;
    mainSel.dispatchEvent(new Event('change'));
  };
};
syncSheetSelect($('#sheet-cli'), $('#session-cli'));
syncSheetSelect($('#sheet-provider'), $('#session-provider'));
syncSheetSelect($('#sheet-model'), $('#session-model'));
syncSheetSelect($('#sheet-effort'), $('#session-effort'));
syncSheetSelect($('#sheet-perm'), $('#session-perm'));
// 工作区输入框同样从 sheet 同步到主输入框再派发（主处理器在 input 事件上）
$('#sheet-cwd').oninput = () => {
  $('#session-cwd').value = $('#sheet-cwd').value;
  $('#session-cwd').dispatchEvent(new Event('input'));
};

$('#sheet-resume').onclick = () => { closeSheet(); $('#btn-resume').click(); };
$('#sheet-delete').onclick = () => { closeSheet(); $('#btn-delete').click(); };
$('#sheet-archive').onclick = async () => {
  if (!state.current) return;
  const id = state.current.id;
  const archived = !state.current.archived;
  await api(`/api/sessions/${id}`, { method: 'PATCH', body: JSON.stringify({ archived }) });
  closeSheet();
  loadSessions();
};

// 主下拉 change 处理器在 PATCH 成功后调用，把最新会话状态回填到 sheet
// （重建选项列表，保证 provider 切换后 model 列表联动刷新）
function patchSheetIfOpen(s) {
  if (!document.body.classList.contains('sheet-open')) return;
  if (state.pendingSwitch) {
    syncSheetFromCurrent();
    return;
  }
  const engine = s.engine || 'claude';
  fillCLISelect($('#sheet-cli'), s.cli, null);
  fillProviderSelect($('#sheet-provider'), s.provider, engine);
  fillModelSelect($('#sheet-model'), s.provider, s.model_override, s.cli);
  $('#sheet-effort').value = s.effort_override || '';
  applyPermOptions($('#sheet-perm'), engine, s.permission_mode || '');
  $('#sheet-cwd').value = s.cwd || '';
  $('#sheet-cwd').title = s.cwd || '';
}

// When the user picks a session in the list while the drawer is open,
// close the drawer so they see the chat.
const _origOpenSession = openSession;
openSession = async function(id) {
  await _origOpenSession(id);
  if (isMobile()) closeDrawer();
};

// Mobile Enter behavior: on a touch device, soft keyboards usually lack
// Shift+Enter. Switch the placeholder/hint so the user knows Enter sends.
function updateMobileInputHint() {
  const el = $('#input');
  if (!el) return;
  if (state.pendingSwitch) {
    el.placeholder = '先选好目标 Provider / Model / Effort，再点「重建会话」；也可以点「取消」回到当前引擎';
    return;
  }
  el.placeholder = isMobile() ? '发消息…' : '输入消息，Enter 发送，Shift+Enter 换行';
}
window.addEventListener('resize', updateMobileInputHint);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    loadSessions().catch(() => {});
    refreshProfiles();
    if (state.current) refreshCurrentStatus();
    if (typeof agentUnreadOnVisibility === 'function') agentUnreadOnVisibility();
  }
});


// ---------- PWA ----------
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}

// ---------- 群聊（影子成员会话＋并行编排） ----------
// 群时间线只看正文（user/成员回复）；工具调用、审批之外的细节去成员会话看
// （成员是真实会话，点名字直接打开，回放/工具卡全量）。审批卡经群 SSE 转发，
// 挂同一个 dock，决议 POST 到成员影子会话。
async function loadGroups() {
  const previous = state.groups;
  try {
    state.groups = await api('/api/groups') || [];
  } catch (_) {
    state.groups = [];
  }
  if (JSON.stringify(previous) === JSON.stringify(state.groups)) return;
  renderSessionList(); // 群与单聊合并渲染（按工作区分组，群挂群聊小标签）
  renderWsActivity(); // 群也可能有待回答提问（成员卡只在群视图里），徽标得跟着刷
}
// 群条目：与会话同行，挂「群聊」小标签，点开进群视图
function appendGroupItem(box, g) {
  const el = document.createElement('div');
  const asking = (g.pending_asks || []).length > 0;
  el.className = 'session-item group-item' + (state.currentGroup && state.currentGroup.id === g.id ? ' active' : '') +
    (asking ? ' has-ask' : '');
  el.innerHTML = '<span class="dot"></span><span class="sess-name"></span><span class="group-tag">群聊</span>' +
    askFlagHTML(g.pending_asks) + '<span class="sess-meta"></span>';
  el.querySelector('.sess-name').textContent = g.name;
  el.querySelector('.sess-meta').textContent = `${(g.members || []).length} 成员${g.running ? ' · 跑着' : ''}`;
  // 成员提问只在群视图里有卡，所以群条目也得自己标出来（成员影子会话不进侧栏）
  el.querySelector('.dot').className = asking ? 'dot ask' : 'dot' + (g.running ? ' running' : '');
  el.title = [askTip(g.pending_asks), g.cwd].filter(Boolean).join('\n');
  el.onclick = () => openGroup(g.id);
  box.appendChild(el);
}
function hideAllViews() {
  if (typeof agentHideNeedsView === 'function') agentHideNeedsView();
  if (typeof wcDisconnect === 'function') wcDisconnect();
  $('#empty-state').classList.add('hidden');
  $('#chat-view').classList.add('hidden');
  $('#new-session-view').classList.add('hidden');
  $('#group-view').classList.add('hidden');
  const shares = $('#shares-view');
  if (shares) shares.classList.add('hidden');
  const schedules = $('#schedules-view');
  if (schedules) schedules.classList.add('hidden');
  if (typeof schedStopPoll === 'function') schedStopPoll();
  clearSharesHash();
  closeGroupMemberPanel();
  closeGroupMentionPopup();
}
async function openGroup(gid) {
  let data;
  try {
    data = await api(`/api/groups/${gid}`);
  } catch (e) {
    alert('打开群聊失败：' + e.message);
    return;
  }
  if (state.es) { state.es.close(); state.es = null; }
  state.currentGroup = data.group;
  state.groupSeen = new Set();
  state.groupLive = {};
  hideAllViews();
  $('#group-view').classList.remove('hidden');
  $('#group-name').textContent = data.group.name;
  renderGroupMembers(data.group);
  // 时间线只由 SSE 回放画（与单聊一致）：这里若先把 data.transcript 画一遍，
  // 紧接着 connectGroupEvents 的回放会把同一批条目再发一次，而 groupSeen 刚
  // 被清空、没有任何东西能拦它——每条消息都会出现两遍。断开重连时 onopen 又
  // 走一遍 openGroup，清空 + 新连接回放，同样只画一次。
  clearMessageBox($('#group-messages'));
  updateGroupStatus(data.group.running);
  relocatePermCards();
  connectGroupEvents(gid);
  // 各成员的未决审批补卡（transient，不进回放）
  for (const mb of (data.group.members || [])) {
    try {
      const r = await api(`/api/sessions/${mb.id}/permissions/pending`);
      for (const p of (r && r.pending) || []) {
        p.member_id = mb.id;
        p.member_name = mb.name;
        p.group_id = gid; // 提示的「去回答」据此留在群视图里，而不是跳去成员影子会话
        renderPermissionCard(p);
      }
    } catch (_) {}
  }
  renderSessionList(); // 刷新合并列表里的 active 高亮
  if (!isMobile()) $('#group-input').focus();
}
$('#ng-add-member').onclick = () => {
  const { row } = ngMemberRow();
  $('#ng-members').appendChild(row);
};
$('#ng-submit').onclick = async () => {
  const name = $('#ng-name').value.trim();
  const cwd = $('#ng-cwd').value.trim();
  const members = [...$('#ng-members').querySelectorAll('.ng-member')].map((row) => ({
    name: row.querySelector('.ng-name').value.trim(),
    cli: row.querySelector('.ng-cli').value,
    provider: row.querySelector('.ng-prov').value,
    // 空 = 继承：provider 默认模型 / 不指定档位
    model: row.querySelector('.ng-model').value,
    effort: row.querySelector('.ng-effort').value,
  })).filter((m) => m.name && m.cli && m.provider);
  if (!name || !cwd || members.length === 0) {
    alert('群名、工作目录、至少一个完整成员必填');
    return;
  }
  try {
    const g = await api('/api/groups', { method: 'POST', body: JSON.stringify({ name, cwd, members }) });
    $('#modal-new-group').classList.add('hidden');
    await loadGroups();
    openGroup(g.id);
  } catch (e) {
    alert('建群失败：' + e.message);
  }
};
$('#btn-group-send').onclick = () => sendGroupMessage();
// ---------- 群聊 @成员 自动补全 ----------
// 打 @ 列出本群成员（外加 @all 群发），↑↓/Tab/Enter 选中，鼠标点选也行；选中后
// 把光标前的 @词 替换成 "@名 "。只认词首的 @——服务端 parseGroupRecipients 按空白
// 切 token 识别 @"名字"（成员名本身不含空格），非词首的 @ 不弹正好与它一致。
const groupInputEl = $('#group-input');
const groupMentionPopupEl = $('#group-mention-popup');
const groupMention = { open: false, items: [], active: 0 };

// 光标前正在输入的 @词。成员名按建群校验不含空格/@，但可以是中文，所以 token
// 用「非空白非 @」而不是 \w。只认词首：开头、空白之后，或紧跟中文/全角标点
// （中文里「看下@小王」这种不带空格的写法很常见）；邮箱/URL 里的 @ 不弹。
// 这条判定与服务端 parseGroupRecipients 对齐——那边按空白切 token、要求 token
// 以 @ 开头，所以选中时若前一个字不是空白会补一个空格，否则这条 @ 不会被路由。
const CJK_OR_SPACE = /[\s぀-鿿　-〿＀-￯]/;

function currentMentionToken(text, pos) {
  const before = text.slice(0, pos);
  const m = before.match(/@[^\s@]*$/);
  if (!m) return null;
  const start = pos - m[0].length;
  if (start > 0 && !CJK_OR_SPACE.test(before[start - 1])) return null;
  return { prefix: m[0], start };
}
// 候选项：@all 固定排第一，后面是本群成员（右侧提示模型/后端，分辨同名近似的人）
function groupMentionCandidates() {
  const ms = (state.currentGroup && state.currentGroup.members) || [];
  return [{ name: 'all', hint: '群发全体' }]
    .concat(ms.map((m) => ({ name: m.name, hint: m.model || m.provider || '' })));
}
function openGroupMentionPopup(filter) {
  const q = filter.toLowerCase();
  const items = groupMentionCandidates().filter((x) => !q || x.name.toLowerCase().includes(q));
  if (!items.length) { closeGroupMentionPopup(); return; }
  groupMention.open = true;
  groupMention.items = items;
  groupMention.active = 0;
  groupMentionPopupEl.innerHTML = '';
  items.forEach((it, i) => {
    const el = document.createElement('div');
    el.className = 'slash-popup-item' + (i === 0 ? ' active' : '');
    el.innerHTML = `<span class="slash-name">@${escapeHtml(it.name)}</span>` +
      (it.hint ? `<span class="slash-desc">${escapeHtml(it.hint)}</span>` : '');
    // 用 mousedown 而不是 click：先 preventDefault 掉失焦，弹窗不会被 blur 的
    // 延时关闭抢在 click 之前收掉，textarea 也保持焦点。
    el.onmousedown = (e) => { e.preventDefault(); selectGroupMention(i); };
    el.onmouseenter = () => setGroupMentionActive(i);
    groupMentionPopupEl.appendChild(el);
  });
  groupMentionPopupEl.classList.remove('hidden');
}
function setGroupMentionActive(i) {
  groupMention.active = i;
  for (const el of groupMentionPopupEl.children) el.classList.remove('active');
  const el = groupMentionPopupEl.children[i];
  if (el) {
    el.classList.add('active');
    el.scrollIntoView({ block: 'nearest' });
  }
}
function moveGroupMentionActive(delta) {
  if (!groupMention.open) return;
  const n = groupMention.items.length;
  setGroupMentionActive((groupMention.active + delta + n) % n);
}
function closeGroupMentionPopup() {
  groupMention.open = false;
  groupMention.items = [];
  groupMentionPopupEl.classList.add('hidden');
}
function selectGroupMention(idx) {
  if (!groupMention.open) return;
  const it = groupMention.items[idx ?? groupMention.active];
  if (!it) return;
  const ta = groupInputEl;
  const tok = currentMentionToken(ta.value, ta.selectionStart);
  closeGroupMentionPopup();
  if (!tok) return;
  // 前一个字不是空白就补一个空格：中文常写成「看下@小王」，不补服务端切不出
  // 这个 token，这条 @ 就白发了。
  const lead = tok.start > 0 && !/\s/.test(ta.value[tok.start - 1]) ? ' ' : '';
  const rep = lead + '@' + it.name + ' ';
  const caret = tok.start + rep.length;
  ta.value = ta.value.slice(0, tok.start) + rep + ta.value.slice(ta.selectionStart);
  ta.setSelectionRange(caret, caret);
  ta.focus();
  syncGroupInputHeight();
}
function syncGroupInputHeight() {
  const ta = groupInputEl;
  ta.style.height = 'auto';
  ta.style.height = Math.min(ta.scrollHeight, 180) + 'px';
}
groupInputEl.addEventListener('input', () => {
  syncGroupInputHeight();
  const tok = currentMentionToken(groupInputEl.value, groupInputEl.selectionStart);
  if (tok) openGroupMentionPopup(tok.prefix.slice(1));
  else closeGroupMentionPopup();
});
groupInputEl.addEventListener('keydown', (e) => {
  if (groupMention.open) {
    if (e.key === 'ArrowDown') { e.preventDefault(); moveGroupMentionActive(1); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); moveGroupMentionActive(-1); return; }
    if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !e.isComposing)) {
      e.preventDefault(); selectGroupMention(); return;
    }
    if (e.key === 'Escape') { e.preventDefault(); closeGroupMentionPopup(); return; }
  }
  // isComposing：中文输入法选词时按 Enter 只是确认候选词，不能拿去发消息
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    sendGroupMessage();
  }
});
groupInputEl.addEventListener('blur', () => setTimeout(closeGroupMentionPopup, 150));
$('#btn-group-stop').onclick = async () => {
  if (!state.currentGroup) return;
  try {
    await api(`/api/groups/${state.currentGroup.id}/stop`, { method: 'POST' });
  } catch (e) {
    alert('停止失败：' + e.message);
  }
};
$('#btn-group-delete').onclick = async () => {
  const g = state.currentGroup;
  if (!g) return;
  if (!confirm(`解散群聊「${g.name}」？成员影子会话一并删除，群记录清除。`)) return;
  try {
    await api(`/api/groups/${g.id}`, { method: 'DELETE' });
    if (state.groupEs) state.groupEs.close();
    state.groupEs = null;
    state.currentGroup = null;
    $('#group-view').classList.add('hidden');
    $('#empty-state').classList.remove('hidden');
    await loadGroups();
  } catch (e) {
    alert('解散失败：' + e.message);
  }
};
$('#btn-group-drawer').onclick = openDrawer;
function renderGroupMembers(g) {
  const bar = $('#group-members');
  bar.innerHTML = '';
  for (const mb of (g.members || [])) {
    const item = document.createElement('span');
    item.className = 'group-member-item';
    const b = document.createElement('button');
    b.className = 'group-member-chip';
    b.title = `打开成员会话 ${mb.name}（看工具调用与完整回放）`;
    b.textContent = `👤 ${mb.name}`;
    b.onclick = () => openSession(mb.id);
    const tune = document.createElement('button');
    tune.className = 'icon-btn group-member-tune';
    tune.title = '调整该成员的 CLI / Provider / 模型 / 推理档位';
    tune.innerHTML = '<i data-lucide="sliders-horizontal"></i>';
    tune.onclick = () => openGroupMemberPanel(g, mb, tune);
    item.appendChild(b);
    item.appendChild(tune);
    bar.appendChild(item);
  }
  const hint = document.createElement('span');
  hint.className = 'group-members-hint';
  hint.textContent = '点成员看它的单独回放（含工具调用）';
  bar.appendChild(hint);
  renderIcons(bar);
}
// 成员档案面板：运行时改单个成员的 CLI/Provider/模型/档位，落
// PATCH /api/groups/{id}/members/{memberId}。服务端同时改影子会话（真正跑的那
// 份）与群 meta（这里显示的那份），改动从下一轮派发生效。
let gmOpen = null; // { gid, memberId }
function closeGroupMemberPanel() {
  $('#group-member-panel').classList.add('hidden');
  gmOpen = null;
}
// 把一条成员记录灌进面板：初值与「改失败后回滚」共用一份。
function gmFillPanel(row, mb) {
  const p = ngProfileParts(row);
  const engine = cliKind(mb.cli);
  // 会话绑定单一引擎，所以 cli 下拉只列同 kind 的（与单聊视图一致）。
  fillCLISelect(p.cli, mb.cli, engine);
  fillProviderSelect(p.prov, mb.provider, engine);
  fillModelSelect(p.model, mb.provider, mb.model, mb.cli);
  p.effort.value = mb.effort || '';
  // 档位按 engine+模型重建（动态下拉：模板显式传，不走按 id 的懒缓存），
  // 重建完再落回成员自己的值。
  return refreshNgEffort(row, p.effort.closest('label')).then(() => { p.effort.value = mb.effort || ''; });
}
async function openGroupMemberPanel(g, mb, anchor) {
  const panel = $('#group-member-panel');
  if (gmOpen && gmOpen.memberId === mb.id) { closeGroupMemberPanel(); return; }
  closeGroupMemberPanel();
  gmOpen = { gid: g.id, memberId: mb.id };
  const row = panel.querySelector('.gm-profile');
  const p = ngProfileParts(row);
  panel.querySelector('.gm-title').textContent = `成员设置 · ${mb.name}`;
  panel.classList.remove('hidden');
  const rect = anchor.getBoundingClientRect();
  const box = panel.getBoundingClientRect();
  panel.style.left = Math.max(8, Math.min(rect.right + 4, window.innerWidth - box.width - 8)) + 'px';
  panel.style.top = Math.max(8, Math.min(rect.top - 4, window.innerHeight - box.height - 8)) + 'px';
  gmFillPanel(row, mb);
  // 落库 + 按服务端返回的成员重建联动下拉。cascade 在「改了会连带别的下拉」的
  // 情况下重拉它们（cli→provider→模型→档位），否则服务端已清掉的 model/effort
  // 会留在下拉上。
  const patch = async (body, cascade) => {
    try {
      const updated = await api(`/api/groups/${g.id}/members/${mb.id}`, { method: 'PATCH', body: JSON.stringify(body) });
      const me = (updated.members || []).find((x) => x.id === mb.id);
      if (!me) return;
      mb = me; // 成功后才推进「当前值」，失败时 catch 里回滚到的仍是它
      gmOpen = { gid: g.id, memberId: me.id };
      state.currentGroup = updated;
      renderGroupMembers(updated);
      if (cascade) cascade(me);
    } catch (e) {
      alert('改成员配置失败：' + e.message);
      gmFillPanel(row, mb); // 拨回服务端那份，别停在一个没生效的值上
    }
  };
  p.cli.onchange = () => patch({ cli: p.cli.value }, (me) => {
    fillProviderSelect(p.prov, me.provider, cliKind(me.cli));
    fillModelSelect(p.model, me.provider, me.model, me.cli);
    refreshNgEffort(row, p.effort.closest('label')).then(() => { p.effort.value = me.effort || ''; });
  });
  p.prov.onchange = () => patch({ provider: p.prov.value }, (me) => {
    fillModelSelect(p.model, me.provider, me.model, me.cli);
    refreshNgEffort(row, p.effort.closest('label')).then(() => { p.effort.value = me.effort || ''; });
  });
  p.model.onchange = () => patch({ model: p.model.value }, (me) => {
    refreshNgEffort(row, p.effort.closest('label')).then(() => { p.effort.value = me.effort || ''; });
  });
  p.effort.onchange = () => patch({ effort: p.effort.value });
}
function updateGroupStatus(running) {
  $('#group-status').textContent = running ? '跑着…' : '';
  $('#group-status').classList.toggle('running', !!running);
  $('#btn-group-stop').classList.toggle('hidden', !running);
}
// 群成员竖线颜色：按成员在 meta.members 里的序号取色板（相邻序号冷暖交替，
// 并排发言的两个成员一定不同色；名字本来就在 role-tag 里，颜色只是辅助）。
// 写的是 var(--agent-N) 而不是具体色值——切深浅主题时 CSS 变量重新解析，
// 不用重渲染 DOM。取不到该成员（如成员刚被删）就退回名字的哈希，稳定不随
// 成员增删漂移。
function applyMemberColor(bubble, memberID) {
  const ms = (state.currentGroup && state.currentGroup.members) || [];
  let idx = ms.findIndex((m) => m.id === memberID);
  if (idx < 0) {
    let h = 0;
    const key = String(memberID || '');
    for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
    idx = h % 8;
  }
  const row = bubble.closest('.msg') || bubble.parentElement;
  if (row) row.style.setProperty('--agent-color', `var(--agent-${(idx % 8) + 1})`);
}
// 群成员流式草稿：已完成块（buf）+ 仍在生成的 Pi token 增量（partials）拼成
// 纯文本；member_end 时由完整文本 md() 替换。非流式引擎没有 partials，退化成
// 原来的「整块追加」。
function groupLiveRender(live) {
  if (!live || !live.bubble) return;
  const parts = [];
  if (live.buf) parts.push(live.buf);
  for (const key of (live.partialOrder || [])) {
    const t = live.partials && live.partials[key];
    if (t) parts.push(t);
  }
  live.bubble.textContent = parts.join('\n\n');
}
function gStatusLine(key, text) {
  const box = $('#group-messages');
  let el = box.querySelector(`[data-gstatus="${key}"]`);
  if (!el) {
    el = document.createElement('div');
    el.className = 'meta-line';
    el.dataset.gstatus = key;
    box.appendChild(el);
  }
  el.textContent = text;
  return el;
}
function gClearStatus(key) {
  const el = $('#group-messages').querySelector(`[data-gstatus="${key}"]`);
  if (el) el.remove();
}
function connectGroupEvents(gid) {
  if (state.groupEs) state.groupEs.close();
  const es = new EventSource(`/api/groups/${gid}/events`);
  state.groupEs = es;
  let opened = false;
  es.onopen = () => {
    if (opened && state.currentGroup && state.currentGroup.id === gid) openGroup(gid);
    opened = true;
  };
  es.onmessage = (e) => {
    const ev = JSON.parse(e.data);
    if (!state.groupSeen) state.groupSeen = new Set();
    if (state.groupSeen.has(ev.seq)) return;
    state.groupSeen.add(ev.seq);
    if (ev.kind === 'replay_end') return;
    // 成员审批卡：与单聊同一渲染器，决议挂成员会话
    if (ev.kind === 'permission_request') {
      const d = ev.data || {};
      renderPermissionCard(d);
      return;
    }
    if (ev.kind === 'permission_resolved') {
      resolvePermissionCard(ev.data);
      return;
    }
    if (ev.kind !== 'group') return;
    const d = ev.data || {};
    const box = $('#group-messages');
    if (d.type === 'user') {
      const bubble = addMsg('msg-user', '你', box);
      bubble.textContent = d.text || '';
      updateGroupStatus(true);
    } else if (d.type === 'member_begin') {
      gStatusLine(`begin-${d.turn_id}-${d.member_id}`, `👤 ${d.member_name} 正在输入…`);
      updateGroupStatus(true);
    } else if (d.type === 'member_text') {
      state.groupLive = state.groupLive || {};
      const turn = (state.groupLive[d.turn_id] = state.groupLive[d.turn_id] || {});
      let live = turn[d.member_id];
      if (!live) {
        const bubble = addMsg('msg-assistant group-member-msg', escapeHtml(d.member_name || '成员'), box);
        applyMemberColor(bubble, d.member_id);
        live = turn[d.member_id] = { bubble, buf: '', partials: {}, partialOrder: [] };
      }
      if (d.stream_id) {
        const key = `${d.stream_id}:${d.index || 0}`;
        if (live.partials && live.partials[key] != null) {
          delete live.partials[key];
          live.partialOrder = (live.partialOrder || []).filter((k) => k !== key);
        }
      }
      live.buf += (live.buf ? '\n\n' : '') + (d.text || '');
      groupLiveRender(live);
      gClearStatus(`begin-${d.turn_id}-${d.member_id}`);
    } else if (d.type === 'member_delta') {
      state.groupLive = state.groupLive || {};
      const turn = (state.groupLive[d.turn_id] = state.groupLive[d.turn_id] || {});
      let live = turn[d.member_id];
      if (!live) {
        const bubble = addMsg('msg-assistant group-member-msg', escapeHtml(d.member_name || '成员'), box);
        applyMemberColor(bubble, d.member_id);
        live = turn[d.member_id] = { bubble, buf: '', partials: {}, partialOrder: [] };
      }
      live.partials = live.partials || {};
      live.partialOrder = live.partialOrder || [];
      const key = `${d.stream_id || ''}:${d.index || 0}`;
      if (live.partials[key] == null) {
        live.partials[key] = '';
        live.partialOrder.push(key);
      }
      live.partials[key] += d.delta || '';
      groupLiveRender(live);
      gClearStatus(`begin-${d.turn_id}-${d.member_id}`);
    } else if (d.type === 'member_stream_discard') {
      const turn = state.groupLive && state.groupLive[d.turn_id];
      const live = turn && turn[d.member_id];
      if (live && live.partials) {
        const prefix = `${d.stream_id || ''}:`;
        for (const k of Object.keys(live.partials)) {
          if (k.startsWith(prefix)) delete live.partials[k];
        }
        live.partialOrder = (live.partialOrder || []).filter((k) => !k.startsWith(prefix));
        groupLiveRender(live);
      }
    } else if (d.type === 'member_end') {
      const turn = state.groupLive && state.groupLive[d.turn_id];
      const live = turn && turn[d.member_id];
      if (live) {
        if (d.ok && d.text) live.bubble.innerHTML = md(d.text);
        else if (!d.ok) live.bubble.innerHTML = `<span class="group-error">（${escapeHtml(d.error || '无回复')}）</span>`;
        delete turn[d.member_id];
      } else if (d.ok && d.text) {
        // 重连/刷新错过直播：直接落正文（回放里也有，不会丢）
        const bubble = addMsg('msg-assistant group-member-msg', escapeHtml(d.member_name || '成员'), box);
        applyMemberColor(bubble, d.member_id);
        bubble.innerHTML = md(d.text);
      }
      gClearStatus(`begin-${d.turn_id}-${d.member_id}`);
    } else if (d.type === 'turn_end') {
      updateGroupStatus(false);
      loadGroups().catch(() => {});
    }
    box.scrollTop = box.scrollHeight;
  };
}
async function sendGroupMessage() {
  const g = state.currentGroup;
  if (!g) return;
  const ta = $('#group-input');
  const text = ta.value.trim();
  if (!text) return;
  $('#group-hint').textContent = '';
  try {
    await api(`/api/groups/${g.id}/messages`, { method: 'POST', body: JSON.stringify({ text }) });
    ta.value = '';
    ta.style.height = 'auto';
  } catch (e) {
    // 409 本轮未结束：留着草稿提示，不吞消息
    $('#group-hint').textContent = e.message.includes('in flight') ? '本轮还没跑完，稍等再发（草稿已保留）' : ('发送失败：' + e.message);
  }
}
// ---------- 新建群聊弹窗 ----------
// 成员行 = 成员名 + CLI + Provider + 模型 + 推理档位（最后两列与单聊视图同一套
// 下拉：模型随 provider 联动、档位随 engine+模型重建）。群视图的成员档案面板
// 复用同一批 ng-* 类名，所以联动只有这一份。
function ngProfileParts(row) {
  return {
    cli: row.querySelector('.ng-cli'),
    prov: row.querySelector('.ng-prov'),
    model: row.querySelector('.ng-model'),
    effort: row.querySelector('.ng-effort'),
  };
}

// cli 变了：provider 归位同 kind 首个，模型/档位跟着重建
function ngResetProvider(row) {
  const { cli, prov, model } = ngProfileParts(row);
  fillProviderSelect(prov, '', cliKind(cli.value));
  fillModelSelect(model, prov.value, '', cli.value);
  return refreshNgEffort(row);
}
// provider 变了：模型列表重建，档位跟着重建
function ngResetModel(row) {
  const { prov, model, cli } = ngProfileParts(row);
  fillModelSelect(model, prov.value, '', cli.value);
  return refreshNgEffort(row);
}

// 成员行的推理档位：与 ns/新建/会话视图同一套 engine 分流（见 refreshNsEffort）。
// wrap 是随下拉显隐的 label——建群弹窗里下拉是裸的，面板里包在 label 里。
async function refreshNgEffort(row, wrap) {
  const { cli, prov, model, effort } = ngProfileParts(row);
  const cliName = cli.value;
  const provName = prov.value;
  const kind = cliKind(cliName);
  const apply = (k, keys) => {
    applyEffortOptions(effort, k, keys, wrap, EFFORT_CLAUDE_HTML);
    // 该模型没有档位时下拉是隐藏的，留着的选中值会被当档位提交——
    // 置空，让它回到继承。
    if (effort.classList.contains('hidden')) effort.value = '';
  };
  if (kind === 'opencode') {
    apply('opencode', variantKeysFor(await ocVariantsFor(cliName, provName), provName, model.value));
    return;
  }
  if (kind === 'mcode') {
    apply('mcode', mcodeEffortsFor(await mcodeCatalogFor(cliName, provName), provName, model.value));
    return;
  }
  if (kind === 'qoder') {
    apply('qoder', qoderEfforts(await qoderCatalogFor(cliName, provName)));
    return;
  }
  if (kind === 'codex') {
    apply('codex', codexEffortsFor(await codexCatalogFor(cliName, provName), model.value));
    return;
  }
  if (kind === 'pi') {
    apply('pi', piEffortsFor(await piCatalogFor(cliName, provName), model.value));
    return;
  }
  if (kind === 'dsh') {
    apply('dsh', DSH_EFFORTS);
    return;
  }
  apply('claude');
}
function ngMemberRow() {
  const row = document.createElement('div');
  row.className = 'ng-member';
  row.innerHTML =
    '<input class="ng-name" placeholder="成员名（@用，无空格）">' +
    '<select class="ng-cli"></select>' +
    '<select class="ng-prov"></select>' +
    '<select class="ng-model"></select>' +
    '<select class="ng-effort"></select>' +
    '<button class="icon-btn ng-del" title="删成员">✕</button>';
  const p = ngProfileParts(row);
  p.effort.innerHTML = EFFORT_CLAUDE_HTML;
  fillCLISelect(p.cli, '', null);
  ngResetProvider(row);
  p.cli.onchange = () => ngResetProvider(row);
  p.prov.onchange = () => ngResetModel(row);
  p.model.onchange = () => refreshNgEffort(row);
  row.querySelector('.ng-del').onclick = () => row.remove();
  return { row, cliSel: p.cli };
}
// 工作区加号：单聊 / 群聊二选一（群聊预填该工作区）
let wsAddCwd = '';
function openWsAddMenu(cwd, anchor) {
  wsAddCwd = cwd;
  const pop = $('#ws-add-menu');
  pop.classList.remove('hidden');
  const rect = anchor.getBoundingClientRect();
  const pw = 180, ph = 90;
  let x = rect.right + 4;
  let y = rect.top - 4;
  if (x + pw > window.innerWidth - 8) x = rect.right - pw;
  x = Math.max(8, Math.min(x, window.innerWidth - pw - 8));
  if (y + ph > window.innerHeight - 8) y = Math.max(8, rect.top - ph - 6);
  pop.style.left = x + 'px';
  pop.style.top = y + 'px';
}
function closeWsAddMenu() { $('#ws-add-menu').classList.add('hidden'); }
document.addEventListener('pointerdown', (e) => {
  // 点在菜单/加号之外才关。反过来写成「点在菜单里就关」，菜单会在 pointerdown
  // 就 display:none，mouseup 打不中按钮，click 被改派到 body——菜单项点了没反应。
  if (!e.target.closest('#ws-add-menu') && !e.target.closest('.group-add-btn')) closeWsAddMenu();
  // 成员档案面板同 ws 菜单：点外面关
  if (gmOpen && !e.target.closest('#group-member-panel') && !e.target.closest('.group-member-tune')) closeGroupMemberPanel();
});
$('#ws-add-menu').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-add-kind]');
  if (!btn) return;
  closeWsAddMenu();
  if (btn.dataset.addKind === 'group') {
    $('#ng-cwd').value = wsAddCwd;
    openNewGroupDialog(wsAddCwd);
  } else {
    openNewSessionView(wsAddCwd);
  }
});
function openNewGroupDialog(cwd) {
  $('#ng-name').value = '';
  $('#ng-cwd').value = cwd || (state.current && state.current.cwd) || state.home || '';
  const box = $('#ng-members');
  box.innerHTML = '';
  // 默认两个成员位：名取前两个 cli，省手工
  for (let i = 0; i < 2; i++) {
    const { row, cliSel } = ngMemberRow();
    if (state.clis[i]) cliSel.value = state.clis[i].name;
    row.querySelector('.ng-name').value = state.clis[i] ? state.clis[i].name : '';
    ngResetProvider(row);
    box.appendChild(row);
  }
  openModal('#modal-new-group');
  renderIcons($('#modal-new-group'));
}

// Start /api/config before the async boot so agent.js can resolve the
// first-load UI mode without flashing the ordinary page. The same promise is
// consumed by boot() below; failures fall back to the built-in agent default.
window.__ccConfigReady = api('/api/config')
  .then((cfg) => {
    window.__ccDefaultUiMode = cfg && cfg.default_ui_mode === 'chat' ? 'chat' : 'agent';
    // agent.js may finish paInit before boot() resumes; expose the cwd defaults
    // here so the empty-state form does not render with an empty workdir.
    state.home = (cfg && cfg.home) || state.home;
    state.defaultCwd = (cfg && cfg.default_cwd) || state.defaultCwd;
    return cfg;
  })
  .catch(() => {
    window.__ccDefaultUiMode = 'agent';
    return {};
  });

// ---------- 升级说明（只弹一次） ----------
// 老版本升级上来时侧栏的主 Agent 行没了，第一次打开容易以为会话丢了。判定：
// localStorage 里已有任意其它 cc-webui* 键 = 用过旧版 → 弹一次；全新安装（一个
// 键都没有）只写标记不打扰；标记值变了才算下一次更新。必须在 boot 的最前面跑，
// 否则后面的代码（running snapshot 等）会先写进 cc-webui* 键，把新装误判成升级。
const WHATS_NEW_ID = '2026-11-mainagent-sidebar';
function maybeShowWhatsNew() {
  let seen;
  try { seen = localStorage.getItem('cc-webui:whats-new'); } catch (_) { return; }
  if (seen === WHATS_NEW_ID) return;
  let usedBefore = false;
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith('cc-webui') && k !== 'cc-webui:whats-new') { usedBefore = true; break; }
    }
    localStorage.setItem('cc-webui:whats-new', WHATS_NEW_ID);
  } catch (_) { return; }
  if (!usedBefore) return;
  const modal = $('#modal-whats-new');
  if (modal) modal.classList.remove('hidden');
}
function closeWhatsNew() {
  const modal = $('#modal-whats-new');
  if (modal) modal.classList.add('hidden');
}
if ($('#whats-new-close')) $('#whats-new-close').addEventListener('click', closeWhatsNew);
if ($('#modal-whats-new')) {
  $('#modal-whats-new').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeWhatsNew();
  });
}
document.addEventListener('keydown', (e) => {
  const modal = $('#modal-whats-new');
  if (e.key === 'Escape' && modal && !modal.classList.contains('hidden')) closeWhatsNew();
});

(async function boot() {
  maybeShowWhatsNew();
  applyFontSize(fontSizePref(), false);
  await api('/api/me'); // redirects to login when unauthorized
  applyTheme(document.documentElement.dataset.theme || 'light', false);
  state.clis = await api('/api/clis');
  state.providers = await api('/api/providers');
  state.profilesSig = JSON.stringify([state.clis, state.providers]);
  const cfg = await window.__ccConfigReady;
  state.home = cfg.home || '';
  state.defaultCwd = cfg.default_cwd || '';
  state.boardMockBusyAvailable = !!cfg.agent_board_mock_busy;
  state.boardMockBusy = state.boardMockBusyAvailable;
  renderBoardMockBusyToggle();
  await loadSessions();
  renderIcons();
  updateMobileInputHint();
  setInterval(() => {
    loadSessions().catch(() => {});
  }, 5000);
  // config 热加载有 session SSE 的 config_changed 广播；这里只留 60s 低频兜底
  // （队列页没有 session SSE 连接时也能看到配置变化），不必跟随 5s 轮询每轮拉。
  setInterval(() => {
    refreshProfiles();
  }, 60000);
})();

// ---------- Session Goals（自动续跑） ----------
// 服务端在每轮干净结束后判定：达标就停，没达标就自动再排一轮。UI 只做三件事——
// 设目标、显示当前轮次/状态、手动停。不在客户端做任何判定逻辑，否则和服务端的
// 熔断计数会各说各话。
let goalTarget = null;

// pushToast 接的是对象（id/title/body/actions），不是 (文案, 类型)——goal 这几处
// 统一走它，避免同一条提示反复弹。
function goalToast(title, body) {
  pushToast({ id: 'goal-toast-' + (state.current ? state.current.id : 'x'), title, body: body || '' });
}

const GOAL_STATUS_TEXT = {
  active: '续跑中',
  met: '已达标',
  stopped: '已停止',
  exhausted: '已达上限',
};

async function setSessionGoal(id, payload) {
  const res = await fetch(`/api/sessions/${id}/goal`, {
    method: payload == null ? 'DELETE' : 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: payload == null ? undefined : JSON.stringify(payload),
  });
  if (!res.ok) {
    const b = await res.json().catch(() => ({}));
    throw new Error(b.error || `HTTP ${res.status}`);
  }
  return res.json();
}

function openGoalDialog(s) {
  goalTarget = s;
  const g = s.goal;
  $('#goal-text').value = g ? g.text : '';
  $('#goal-turns').value = (g && g.max_turns) || 20;
  $('#goal-hours').value = (g && g.max_hours) || 4;
  $('#modal-goal').classList.remove('hidden');
  setTimeout(() => $('#goal-text').focus(), 0);
}

function closeGoalDialog() {
  $('#modal-goal').classList.add('hidden');
  goalTarget = null;
}

async function submitGoal() {
  const s = goalTarget;
  if (!s) return;
  const text = $('#goal-text').value.trim();
  if (!text) return;
  closeGoalDialog();
  try {
    applySession(await setSessionGoal(s.id, {
      text,
      max_turns: parseInt($('#goal-turns').value, 10) || 20,
      max_hours: parseFloat($('#goal-hours').value) || 4,
    }));
    renderGoalBar();
  } catch (e) {
    goalToast('设置目标失败', e.message);
  }
}

// 目标条只挂在当前会话的 composer 上：目标是 per-session 的，侧栏列表里再塞一条
// 会让窄屏完全没法用。
function renderGoalBar() {
  const bar = $('#goal-bar');
  const s = state.current;
  if (!s || !s.goal) {
    bar.classList.add('hidden');
    bar.textContent = '';
    return;
  }
  const g = s.goal;
  bar.className = 'goal-bar status-' + (g.status || 'active');
  bar.textContent = '';

  const icon = document.createElement('i');
  icon.dataset.lucide = 'target';
  bar.appendChild(icon);

  const body = document.createElement('div');
  body.className = 'goal-bar-body';
  const t = document.createElement('div');
  t.className = 'goal-bar-text';
  t.textContent = g.text;
  const meta = document.createElement('div');
  meta.className = 'goal-bar-meta';
  const status = GOAL_STATUS_TEXT[g.status] || g.status;
  meta.textContent = `${status} · 第 ${g.rounds}/${g.max_turns} 轮` +
    (g.last_reason ? ` · ${g.last_reason}` : '');
  body.append(t, meta);
  bar.appendChild(body);

  const stop = document.createElement('button');
  stop.className = 'goal-bar-stop';
  stop.type = 'button';
  stop.textContent = '停止';
  stop.title = '停止自动续跑（不影响当前这一轮）';
  stop.onclick = async () => {
    try {
      applySession(await setSessionGoal(s.id, null));
      renderGoalBar();
    } catch (e) {
      goalToast('停止失败', e.message);
    }
  };
  bar.appendChild(stop);

  renderIcons(bar);
}

// 把 PATCH/goal 返回的会话视图并回本地状态。goal 是 server-owned 的，别让前端
// 各处自己改，否则侧栏点、目标条、弹窗三份状态会打架。
function applySession(sess) {
  if (!sess) return;
  const i = state.sessions.findIndex((x) => x.id === sess.id);
  if (i >= 0) state.sessions[i] = sess;
  if (state.current && state.current.id === sess.id) state.current = sess;
  renderGoalBar();
  // main_agent / peer_name / name 可能在这里变化（PATCH 回读、goal 轮次），
  // 绑定卡片面板的可见性与匹配键都要跟着刷新。
  if (typeof wcOnSession === 'function' && state.current && state.current.id === sess.id) {
    wcOnSession(state.current);
  }
}

// 弹窗接线（goal 代码块在文件末尾，这里补事件绑定）
document.addEventListener('click', (e) => {
  if (e.target.closest('#modal-goal [data-close]')) closeGoalDialog();
});
$('#goal-submit').onclick = submitGoal;
$('#goal-clear').onclick = async () => {
  const s = goalTarget;
  if (!s) return;
  closeGoalDialog();
  try {
    applySession(await setSessionGoal(s.id, null));
  } catch (err) {
    goalToast('清除目标失败', err.message);
  }
};
$('#modal-goal').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submitGoal();
});

// ---------- 模型组合触发器（provider · 模型 · 推理；composer 与新建会话页共用） ----------
// 右组：CLI 原生胶囊 + 一颗自绘组合触发器（provider · 模型 · effort）。
// provider/model/effort 三个原生 select 仍保留在 DOM 里（CSS 隐藏），作为唯一
// 状态源：菜单只做「改 select 值 + dispatch change」，既有 change handler
// （PATCH、pendingSwitch 草稿、provider→model→effort 联动、新建会话的
// refreshNsEffort / nsSend）都不用改。根层三行（Provider / 模型 / 推理档位）→
// 钻入各自选项列表（选项文案直接取原生 select 的 option）。
// 同一套代码通过 MC_INSTANCES 服务主 composer（session-*，默认实例）和
// 新建会话页（ns-*）；新增入口只需加一份 id 映射，不要复制交互逻辑。
const mcState = { pane: 'root', slide: '', skipMorph: false, filter: '' };
const mcStateNs = { pane: 'root', slide: '', skipMorph: false, filter: '' };
const MC_INSTANCES = [
  {
    key: 'session', state: mcState,
    cli: 'session-cli', provider: 'session-provider', model: 'session-model', effort: 'session-effort',
    combo: 'session-model-combo', trigger: 'session-model-trigger', menu: 'session-model-menu',
    closeTimer: null, slideTimer: null,
  },
  {
    key: 'ns', state: mcStateNs,
    cli: 'ns-cli', provider: 'ns-provider', model: 'ns-model', effort: 'ns-effort',
    combo: 'ns-model-combo', trigger: 'ns-model-trigger', menu: 'ns-model-menu',
    closeTimer: null, slideTimer: null,
  },
];
const mcDefaultInst = MC_INSTANCES[0];

function mcInst(inst) { return inst || mcDefaultInst; }
function mcById(inst, key) { return document.getElementById(mcInst(inst)[key]); }

function mcLabel(sel) {
  if (!sel) return '';
  const o = sel.options && sel.options[sel.selectedIndex];
  return o ? o.textContent : '';
}

function mcMenuOpen(inst) {
  const menu = mcById(inst, 'menu');
  return !!menu && !menu.classList.contains('hidden') && !menu.classList.contains('closing');
}

function mcOpenInst() {
  return MC_INSTANCES.find((inst) => mcMenuOpen(inst)) || null;
}

function mcReducedMotion() {
  return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
}

// CLI 原生胶囊按当前选项贴合宽度（否则会占最宽 option 的 150px 留白）；
// 超过 max 才省略 + title 显示全名。
function fitCliPill(inst) {
  const sel = mcById(inst, 'cli');
  if (!sel) return;
  const cs = getComputedStyle(sel);
  const ctx = fitCliPill._ctx || (fitCliPill._ctx = document.createElement('canvas').getContext('2d'));
  ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
  const txt = mcLabel(sel);
  const pad = parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight) + 2;
  const w = Math.ceil(ctx.measureText(txt).width) + pad;
  sel.style.width = Math.max(48, Math.min(168, w)) + 'px';
  sel.title = txt || 'CLI';
}

function mcFocusFirstRow(inst) {
  const menu = mcById(inst, 'menu');
  if (!menu || !mcMenuOpen(inst)) return;
  // 模型子面板有实时筛选框：打开就把焦点放进去，直接打字即可筛选。
  const filter = menu.querySelector('.mc-filter-input');
  if (filter) { filter.focus(); return; }
  const first = menu.querySelector('.mc-row:not([disabled])');
  if (first) first.focus();
}

function renderModelMenu(inst) {
  const I = mcInst(inst);
  const st = I.state;
  const menu = mcById(I, 'menu');
  if (!menu || !mcMenuOpen(I)) return;
  const pSel = mcById(I, 'provider');
  const mSel = mcById(I, 'model');
  const eSel = mcById(I, 'effort');
  const effHidden = !eSel || eSel.classList.contains('hidden');
  if (st.pane === 'effort' && effHidden) st.pane = 'root';
  const pane = st.pane;
  menu._mcApplyFilter = null;

  // 根层只变了值（如 provider 选中后的异步 PATCH 重建了 model/effort select）时
  // 原地改文本即可：整表重建会把刚起的回退滑动动画打断。
  if (pane === 'root') {
    const want = effHidden ? 2 : 3;
    const rows = menu.querySelectorAll(':scope > .mc-row');
    if (rows.length === want && menu.dataset.pane === 'root') {
      const vals = [mcLabel(pSel), mcLabel(mSel)];
      if (!effHidden) vals.push(mcLabel(eSel));
      rows.forEach((row, i) => {
        const v = row.querySelector('.mc-val');
        if (v) v.textContent = vals[i] || '—';
      });
      st.slide = '';
      st.skipMorph = false;
      return;
    }
  }

  const slide = st.slide;
  st.slide = '';
  // 选项重建（如 provider 切换后异步刷新模型列表）时若用户正在筛选框里打字，
  // 保留筛选词并把焦点放回输入框，别让一次重建把输入打断。
  const activeEl = document.activeElement;
  const filterWasFocused = pane === 'model' && !!activeEl &&
    activeEl.classList && activeEl.classList.contains('mc-filter-input') && menu.contains(activeEl);
  const prevH = (st.skipMorph || mcReducedMotion()) ? 0 : menu.offsetHeight;
  st.skipMorph = false;
  if (menu._mcMorph) {
    try { menu._mcMorph.cancel(); } catch (_) {}
    menu._mcMorph = null;
  }
  menu.classList.remove('mc-morphing', 'mc-slide-fwd', 'mc-slide-back');
  if (I.slideTimer) { clearTimeout(I.slideTimer); I.slideTimer = null; }
  menu.dataset.pane = pane;
  menu.innerHTML = '';
  let rowIdx = 0;
  const addRow = (row) => {
    row.style.setProperty('--i', String(Math.min(rowIdx++, 5)));
    menu.appendChild(row);
    return row;
  };

  if (pane === 'root') {
    const rootRow = (label, value, next) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'mc-row'; b.setAttribute('role', 'menuitem');
      b.innerHTML = '<span class="mc-lbl"></span><span class="mc-val"></span><span class="mc-arrow" aria-hidden="true">›</span>';
      b.querySelector('.mc-lbl').textContent = label;
      b.querySelector('.mc-val').textContent = value || '—';
      b.addEventListener('click', () => {
        st.pane = next;
        st.slide = 'fwd';
        renderModelMenu(I);
        mcFocusFirstRow(I);
      });
      return addRow(b);
    };
    rootRow('Provider', mcLabel(pSel), 'provider');
    rootRow('模型', mcLabel(mSel), 'model');
    if (!effHidden) rootRow('推理档位', mcLabel(eSel), 'effort');
  } else {
    // 子面板：返回行 + 原生 select 的选项列表（selected 打勾，行 title 全名）
    const back = document.createElement('button');
    back.type = 'button'; back.className = 'mc-row mc-back'; back.setAttribute('role', 'menuitem');
    back.innerHTML = '<span class="mc-lbl">‹</span><span class="mc-val"></span>';
    back.querySelector('.mc-val').textContent = pane === 'provider' ? 'Provider' : pane === 'model' ? '模型' : '推理档位';
    back.addEventListener('click', () => {
      st.pane = 'root';
      st.slide = 'back';
      st.filter = '';
      renderModelMenu(I);
      mcFocusFirstRow(I);
    });
    addRow(back);

    const sel = pane === 'provider' ? pSel : pane === 'model' ? mSel : eSel;
    const cur = sel ? sel.value : '';
    const optRows = [];
    let filterInput = null;
    let applyFilter = null;
    if (pane === 'model' && sel) {
      const wrap = document.createElement('div');
      wrap.className = 'mc-search';
      filterInput = document.createElement('input');
      filterInput.type = 'text';
      filterInput.className = 'mc-filter-input';
      filterInput.placeholder = '筛选模型…';
      filterInput.setAttribute('aria-label', '筛选模型');
      filterInput.autocomplete = 'off';
      filterInput.spellcheck = false;
      filterInput.value = st.filter || '';
      filterInput.addEventListener('input', () => {
        st.filter = filterInput.value;
        if (applyFilter) applyFilter();
      });
      wrap.appendChild(filterInput);
      menu.appendChild(wrap);
    }
    if (sel) {
      for (const o of sel.options) {
        // 跳过占位项（如 pendingSwitch 未选 Provider 时的「选择 Provider…」）
        if (o.disabled && !o.value) continue;
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'mc-row mc-opt';
        b.setAttribute('role', 'menuitemradio');
        b.setAttribute('aria-checked', o.value === cur ? 'true' : 'false');
        b.title = o.textContent;
        b.innerHTML = '<span class="mc-opt-name"></span><span class="mc-check" aria-hidden="true"></span>';
        b.querySelector('.mc-opt-name').textContent = o.textContent;
        b.querySelector('.mc-check').textContent = o.value === cur ? '✓' : '';
        b.addEventListener('click', () => mcPick(sel.id, o.value, I));
        addRow(b);
        if (pane === 'model') {
          optRows.push({ row: b, hay: (o.textContent + ' ' + o.value).toLowerCase() });
        }
      }
    }
    const empty = document.createElement('div');
    empty.className = 'mc-group mc-empty';
    menu.appendChild(empty);
    if (pane === 'model' && filterInput) {
      applyFilter = () => {
        const q = (st.filter || '').trim().toLowerCase();
        let shown = 0;
        for (const it of optRows) {
          const hit = !q || it.hay.includes(q);
          it.row.classList.toggle('hidden', !hit);
          if (hit) shown++;
        }
        if (!optRows.length) {
          empty.textContent = '暂无可选项';
          empty.classList.remove('hidden');
        } else if (!shown) {
          empty.textContent = '没有匹配的模型';
          empty.classList.remove('hidden');
        } else {
          empty.textContent = '';
          empty.classList.add('hidden');
        }
      };
      applyFilter();
      menu._mcApplyFilter = applyFilter;
    } else if (!optRows.length && !sel) {
      empty.textContent = '暂无可选项';
    } else {
      // provider / effort 无筛选框：沿用原来的空态判断
      const hasAny = sel && [...sel.options].some((o) => !(o.disabled && !o.value));
      if (!hasAny) empty.textContent = '暂无可选项';
      else empty.classList.add('hidden');
    }
    if (filterWasFocused && filterInput) {
      filterInput.focus();
      try { filterInput.setSelectionRange(filterInput.value.length, filterInput.value.length); } catch (_) {}
    }
  }

  // 钻入 / 返回的方向滑动（行元素刚重建，加类即触发 keyframes）
  if ((slide === 'fwd' || slide === 'back') && !mcReducedMotion()) {
    menu.classList.add(slide === 'fwd' ? 'mc-slide-fwd' : 'mc-slide-back');
    I.slideTimer = setTimeout(() => {
      menu.classList.remove('mc-slide-fwd', 'mc-slide-back');
      I.slideTimer = null;
    }, 260);
  }

  // 面板高度平滑过渡（根层 3 行 ↔ 长列表）：WAAPI 不可用或减少动态效果时直接跳变
  if (prevH && typeof menu.animate === 'function' && !mcReducedMotion()) {
    const newH = menu.offsetHeight;
    if (newH && Math.abs(newH - prevH) > 1) {
      menu.classList.add('mc-morphing');
      const anim = menu.animate(
        [{ height: prevH + 'px' }, { height: newH + 'px' }],
        { duration: 180, easing: 'cubic-bezier(0.4, 0, 0.2, 1)' }
      );
      menu._mcMorph = anim;
      const done = () => {
        if (menu._mcMorph !== anim) return;
        menu._mcMorph = null;
        menu.classList.remove('mc-morphing');
      };
      if (anim.finished && anim.finished.then) anim.finished.then(done, done);
      else setTimeout(done, 190);
    }
  }
}

function mcPick(selId, value, inst) {
  const I = mcInst(inst);
  const st = I.state;
  const sel = document.getElementById(selId);
  if (!sel) return;
  const prev = sel.value;
  sel.value = value;
  if (sel.value !== value) return; // 选项被并发重建、值不存在：不动
  if (selId === I.model || selId === I.effort) {
    st.filter = '';
    if (prev !== value) sel.dispatchEvent(new Event('change', { bubbles: true }));
    closeModelMenu(true, I);
  } else {
    // provider 选完回根层（带方向滑动）；模型列表由既有 handler 按新 provider 重建
    st.pane = 'root';
    st.slide = 'back';
    st.filter = '';
    if (prev !== value) sel.dispatchEvent(new Event('change', { bubbles: true }));
    syncModelCombo(I);
    mcFocusFirstRow(I);
  }
}

function mcOpenPane(pane, inst) {
  const I = mcInst(inst);
  const menu = mcById(I, 'menu');
  if (!menu) return;
  openModelMenu(I);
  I.state.pane = pane;
  I.state.slide = 'fwd';
  I.state.filter = '';
  I.state.skipMorph = true;
  renderModelMenu(I);
  mcFocusFirstRow(I);
}

function openModelMenu(inst) {
  const I = mcInst(inst);
  const menu = mcById(I, 'menu');
  const trigger = mcById(I, 'trigger');
  if (!menu || !trigger) return;
  // 同一时间只保持一个组合菜单展开（主 composer / 新建会话页共用页面）。
  for (const other of MC_INSTANCES) {
    if (other !== I && mcMenuOpen(other)) closeModelMenu(false, other);
  }
  if (I.closeTimer) { clearTimeout(I.closeTimer); I.closeTimer = null; }
  const wasClosing = menu.classList.contains('closing');
  menu.classList.remove('closing');
  const st = I.state;
  st.pane = 'root';
  st.slide = '';
  st.skipMorph = true;
  st.filter = '';
  if (I.slideTimer) { clearTimeout(I.slideTimer); I.slideTimer = null; }
  menu.classList.remove('mc-slide-fwd', 'mc-slide-back');
  menu.classList.remove('hidden');
  if (wasClosing) {
    // 关闭动画进行中又点开：清掉 out 动画让 in 动画从头播
    menu.style.animation = 'none';
    void menu.offsetWidth;
    menu.style.animation = '';
  }
  trigger.setAttribute('aria-expanded', 'true');
  syncModelCombo(I);
  mcFocusFirstRow(I);
}

function closeModelMenu(refocus, inst) {
  const I = mcInst(inst);
  const menu = mcById(I, 'menu');
  const trigger = mcById(I, 'trigger');
  if (!menu || menu.classList.contains('hidden') || menu.classList.contains('closing')) return;
  if (trigger) {
    trigger.setAttribute('aria-expanded', 'false');
    if (refocus) trigger.focus();
  }
  const st = I.state;
  st.pane = 'root';
  st.slide = '';
  st.skipMorph = false;
  st.filter = '';
  if (I.slideTimer) { clearTimeout(I.slideTimer); I.slideTimer = null; }
  if (menu._mcMorph) {
    try { menu._mcMorph.cancel(); } catch (_) {}
    menu._mcMorph = null;
  }
  menu.classList.remove('mc-slide-fwd', 'mc-slide-back', 'mc-morphing');
  menu.classList.add('closing');
  const finish = () => {
    if (!menu.classList.contains('closing')) return;
    menu.classList.remove('closing');
    menu.classList.add('hidden');
    I.closeTimer = null;
  };
  if (mcReducedMotion()) { finish(); return; }
  if (I.closeTimer) clearTimeout(I.closeTimer);
  I.closeTimer = setTimeout(finish, 120);
}

// 触发器 / 菜单都从三个原生 select 派生；任何选项重建、值变化、class 变化
// （effort 的 .hidden、pendingSwitch 的 .pill-pending）后调它同步。
function syncModelCombo(inst) {
  const I = mcInst(inst);
  const trigger = mcById(I, 'trigger');
  const menu = mcById(I, 'menu');
  if (!trigger) return;
  const pSel = mcById(I, 'provider');
  const mSel = mcById(I, 'model');
  const eSel = mcById(I, 'effort');
  const prov = mcLabel(pSel), model = mcLabel(mSel), effort = mcLabel(eSel);
  const effHidden = !eSel || eSel.classList.contains('hidden') || !effort;
  const provEl = trigger.querySelector('.mc-prov');
  const sepEl = trigger.querySelector('.mc-sep');
  provEl.textContent = prov;
  provEl.classList.toggle('hidden', !prov);
  if (sepEl) sepEl.classList.toggle('hidden', !prov || !model);
  trigger.querySelector('.mc-name').textContent = model;
  const effEl = trigger.querySelector('.mc-eff');
  effEl.textContent = effort;
  effEl.classList.toggle('hidden', effHidden);
  trigger.title = [prov, model, effHidden ? '' : effort].filter(Boolean).join(' · ');
  trigger.classList.toggle('pill-pending', !!(mSel && mSel.classList.contains('pill-pending')));
  fitCliPill(I);
  if (menu && mcMenuOpen(I)) renderModelMenu(I);
}

function initModelCombo() {
  // 每个实例绑定自己的 trigger / select；DOM 中不存在的实例（测试或未渲染视图）跳过。
  for (const I of MC_INSTANCES) {
    const trigger = mcById(I, 'trigger');
    const menu = mcById(I, 'menu');
    if (!trigger || !menu) continue;
    trigger.addEventListener('click', () => {
      if (mcMenuOpen(I)) closeModelMenu(false, I);
      else openModelMenu(I);
    });
    // 原生 select 是唯一状态源：选项/子节点重建或 class 变（hidden / pill-pending）都同步
    const mo = new MutationObserver(() => syncModelCombo(I));
    for (const key of ['provider', 'model', 'effort']) {
      const sel = mcById(I, key);
      if (!sel) continue;
      mo.observe(sel, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
      sel.addEventListener('change', () => syncModelCombo(I));
    }
    const cliSel = mcById(I, 'cli');
    if (cliSel) {
      new MutationObserver(() => fitCliPill(I)).observe(cliSel, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
      cliSel.addEventListener('change', () => fitCliPill(I));
    }
    syncModelCombo(I);
  }
  document.addEventListener('pointerdown', (e) => {
    for (const I of MC_INSTANCES) {
      if (!mcMenuOpen(I)) continue;
      const combo = mcById(I, 'combo');
      if (combo && !combo.contains(e.target)) closeModelMenu(false, I);
    }
  });
  // capture 阶段拦 Esc（先退子面板再关闭），避免同一次按键触发其它全局 Esc 逻辑。
  // 筛选框里的按键也走这里（capture 先于 target，在这里统一处理）：
  // Esc 有词先清空、空词回退/关闭；上下键从输入框跳到可见选项，跳过被筛掉的行。
  document.addEventListener('keydown', (e) => {
    const I = mcOpenInst();
    if (!I) return;
    const menu = mcById(I, 'menu');
    if (!menu) return;
    const active = document.activeElement;
    const inFilter = !!(active && active.classList && active.classList.contains('mc-filter-input'));
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (inFilter && active.value) {
        active.value = '';
        I.state.filter = '';
        if (menu._mcApplyFilter) menu._mcApplyFilter();
        return;
      }
      if (I.state.pane !== 'root') {
        I.state.pane = 'root';
        I.state.slide = 'back';
        I.state.filter = '';
        renderModelMenu(I);
        mcFocusFirstRow(I);
      } else {
        closeModelMenu(true, I);
      }
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      if (inFilter) {
        const opts = [...menu.querySelectorAll('.mc-opt:not([disabled]):not(.hidden)')];
        if (!opts.length) return;
        opts[step > 0 ? 0 : opts.length - 1].focus();
        return;
      }
      const rows = [...menu.querySelectorAll('.mc-row:not([disabled]):not(.hidden)')];
      if (!rows.length) return;
      const i = rows.indexOf(active);
      const next = i < 0
        ? (step > 0 ? 0 : rows.length - 1)
        : (i + step + rows.length) % rows.length;
      rows[next].focus();
    }
  }, true);
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => { for (const I of MC_INSTANCES) fitCliPill(I); });
  }
}

initModelCombo();
