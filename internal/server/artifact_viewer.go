package server

// Artifact viewer wrapper.
//
// Hosted artifact URLs (/api/agent-board/artifacts/{id}) serve raw bytes for
// API clients, iframe embeds and downloads, and a small wrapping page for
// top-level browser navigations. The wrapper adds the share management bar
// (reusing /api/agent-board/shares) and renders Markdown instead of showing it
// as plain text. Public /s/{token} links use the same page for Markdown but
// never expose the management bar or any task metadata.
//
// Compatibility: the internal artifact route negotiates per request. Raw bytes
// stay the default for non-document requests (fetch/curl/iframe/download) and
// an explicit ?raw=1 never wraps, so existing embedders and API consumers keep
// working. Public /s/{token} Markdown shares are the exception: they default to
// the viewer for every GET (app-embedded webviews and clients without
// Sec-Fetch-* headers included); only ?raw=1, ?download=1 and HEAD return the
// original file. HTML artifacts are framed with a sandbox (and the raw response
// still carries the server-side CSP sandbox), so the wrapper cannot loosen the
// artifact's isolation.

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"fmt"
	"html/template"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"cc-webui/internal/boarddb"
)

const (
	viewerModeHTML     = "html"
	viewerModeMarkdown = "markdown"
	viewerModeImage    = "image"
	viewerModeFile     = "file"
)

// artifactWantsViewer reports whether this request is a top-level document
// navigation that should receive the wrapper page. Explicit raw/download
// requests and non-navigation destinations always get the raw bytes.
func artifactWantsViewer(r *http.Request) bool {
	if r.Method == http.MethodHead {
		return false
	}
	q := r.URL.Query()
	if _, ok := q["raw"]; ok {
		return false
	}
	if q.Get("download") != "" {
		return false
	}
	dest := strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Dest")))
	if dest != "" {
		return dest == "document"
	}
	mode := strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Mode")))
	if mode != "" {
		return mode == "navigate" && artifactAcceptsHTML(r)
	}
	// Browsers that predate Sec-Fetch-* still send Accept: text/html for a
	// address-bar navigation; API clients normally send */* and stay raw.
	return artifactAcceptsHTML(r)
}

// artifactShareWantsViewer reports whether a public /s/{token} request should
// get the rendered viewer. Public Markdown shares default to the viewer for
// every GET: app-embedded webviews and clients that send neither Sec-Fetch-*
// nor Accept: text/html must still see the rendered page, not the source.
// Only explicit raw/download requests and HEAD probes get the original bytes.
func artifactShareWantsViewer(r *http.Request) bool {
	if r.Method == http.MethodHead {
		return false
	}
	q := r.URL.Query()
	if _, ok := q["raw"]; ok {
		return false
	}
	if q.Get("download") != "" {
		return false
	}
	return true
}

func artifactAcceptsHTML(r *http.Request) bool {
	accept := strings.ToLower(r.Header.Get("Accept"))
	return strings.Contains(accept, "text/html") || strings.Contains(accept, "application/xhtml+xml")
}

func artifactViewerModeFor(a *boarddb.TaskArtifact) string {
	switch a.Kind {
	case "html":
		return viewerModeHTML
	case "markdown":
		return viewerModeMarkdown
	}
	mimeType := strings.TrimSpace(a.MIME)
	if mimeType == "" {
		mimeType = artifactMIME(a.Kind, a.Filename, "")
	}
	if strings.HasPrefix(strings.ToLower(mimeType), "image/") {
		return viewerModeImage
	}
	return viewerModeFile
}

func artifactViewerKindLabel(kind string) string {
	switch kind {
	case "html":
		return "HTML"
	case "markdown":
		return "Markdown"
	case "url":
		return "链接"
	default:
		return "文件"
	}
}

func artifactViewerSizeLabel(size int64) string {
	if size <= 0 {
		return ""
	}
	if size < 1024 {
		return fmt.Sprintf("%d B", size)
	}
	if size < 1024*1024 {
		return strings.TrimSuffix(fmt.Sprintf("%.1f", float64(size)/1024), ".0") + " KB"
	}
	return strings.TrimSuffix(fmt.Sprintf("%.1f", float64(size)/1024/1024), ".0") + " MB"
}

func artifactViewerNonce() (string, error) {
	buf := make([]byte, 16)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

// setGatewayCookieFromQuery lets a viewer opened with ?token= make its
// subsequent same-origin API calls (share status) authenticated. The static
// index does the same for the main app.
func (s *Server) queryToken(r *http.Request) string {
	value := r.URL.Query().Get("token")
	if value == "" {
		return ""
	}
	if subtle.ConstantTimeCompare([]byte(value), []byte(s.cfg().GatewayToken)) != 1 {
		return ""
	}
	return value
}

func (s *Server) setGatewayCookieFromQuery(w http.ResponseWriter, r *http.Request) {
	value := s.queryToken(r)
	if value == "" {
		return
	}
	http.SetCookie(w, &http.Cookie{
		Name:     cookieName,
		Value:    value,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		MaxAge:   30 * 24 * 3600,
	})
}

type artifactViewerData struct {
	Title        string
	KindLabel    string
	Filename     string
	SizeLabel    string
	Mode         string
	Nonce        string
	ArtifactID   string
	HasFilename  bool
	HasSize      bool
	Public       bool
	HasTask      bool
	TaskID       string
	TaskTitle    string
	TaskArchived bool
	TaskHref     template.URL
	RawQuery     string
	RawURL       template.URL
	DownloadURL  template.URL
	Script       template.JS
}

// artifactViewerTask is the bound board card shown in the authenticated
// viewer header, so a viewer can jump back to the card it belongs to.
type artifactViewerTask struct {
	ID, Title string
	Archived  bool
	Href      template.URL
}

// artifactViewerTaskLink resolves the artifact's bound card for the viewer
// header. ok=false means the artifact has no usable task id or the card row
// is gone (legacy/orphan rows), in which case the chip is simply omitted.
// Callers must only invoke this for the authenticated viewer: public /s/
// pages must never expose task metadata.
func (s *Server) artifactViewerTaskLink(taskID, token string) (artifactViewerTask, bool) {
	taskID = strings.TrimSpace(taskID)
	if taskID == "" || s.boardDB == nil {
		return artifactViewerTask{}, false
	}
	brief, err := s.boardDB.GetTaskBrief(taskID)
	if err != nil || brief == nil {
		return artifactViewerTask{}, false
	}
	title := strings.TrimSpace(brief.Title)
	if title == "" {
		title = brief.ID
	}
	task := artifactViewerTask{ID: brief.ID, Title: title, Archived: brief.Archived}
	if !task.Archived {
		// Repository-relative link back to the app root: the viewer always
		// lives at .../api/agent-board/artifacts/{id}, so three levels up is
		// the app root even behind a reverse-proxy path prefix. The
		// ?view=board&task=<id> deep link is consumed by the SPA on load.
		href := "../../../?view=board&task=" + url.QueryEscape(brief.ID)
		if token != "" {
			href += "&token=" + url.QueryEscape(token)
		}
		task.Href = template.URL(href)
	}
	return task, true
}

// The wrapper page is static apart from escaped metadata and a per-request
// CSP nonce. User-controlled artifact text is never inlined: Markdown is
// fetched at runtime from the raw endpoint and sanitized with DOMPurify.
var artifactViewerTemplate = template.Must(template.New("artifact-viewer").Parse(`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow, noarchive">
<link rel="icon" type="image/png" sizes="192x192" href="/icons/icon-192.png">
<title>{{.Title}} · AgentDeck</title>
<style>
:root {
  --bg: #ffffff; --bg2: #f6f7f9; --fg: #1f2328; --dim: #68717c;
  --border: #d8dee4; --accent: #2f6feb; --accent-dim: rgba(47, 111, 235, .10);
  --green: #1a7f37; --red: #cf222e; --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0d1117; --bg2: #161b22; --fg: #e6edf3; --dim: #9198a1;
    --border: #30363d; --accent: #4493f8; --accent-dim: rgba(68, 147, 248, .15);
    --green: #3fb950; --red: #f85149;
  }
}
html, body { height: 100%; margin: 0; }
body {
  display: flex; flex-direction: column; background: var(--bg); color: var(--fg);
  font: 14px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
}
.av-head {
  flex: none; display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px;
  padding: 10px 16px; border-bottom: 1px solid var(--border); background: var(--bg2);
  position: sticky; top: 0; z-index: 2;
}
.av-head-info { flex: 1 1 220px; min-width: 0; }
.av-title { font-size: 14px; font-weight: 650; line-height: 1.4; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.av-meta { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 2px; font-size: 11.5px; color: var(--dim); }
.av-meta .av-filename { max-width: 46ch; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.av-kind { padding: 0 6px; border: 1px solid var(--border); border-radius: 999px; background: var(--bg); color: var(--dim); font-size: 10px; line-height: 1.6; }
.av-task-row { display: flex; flex-wrap: wrap; margin-top: 4px; }
.av-task {
  display: inline-flex; align-items: center; gap: 5px; max-width: 100%; min-width: 0;
  padding: 1px 8px; border: 1px solid var(--border); border-radius: 999px;
  background: var(--bg); color: var(--fg); font-size: 11.5px; line-height: 1.7; text-decoration: none;
}
a.av-task:hover { color: var(--accent); border-color: var(--accent); }
.av-task-label { flex: none; color: var(--dim); }
.av-task-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.av-task-id { flex: none; font-family: var(--mono); font-size: 10.5px; color: var(--dim); }
.av-task-dead { opacity: .75; }
.av-task-dead .av-task-title { text-decoration: line-through; }
.av-head-actions { flex: 0 1 auto; display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.av-btn {
  display: inline-flex; align-items: center; gap: 4px; padding: 4px 10px;
  border: 1px solid var(--border); border-radius: 6px; background: var(--bg); color: var(--fg);
  font: inherit; font-size: 12px; line-height: 1.4; text-decoration: none; cursor: pointer;
}
.av-btn:hover { color: var(--accent); border-color: var(--accent); }
.av-btn:disabled { opacity: .55; cursor: default; }
.av-btn-primary { border-color: var(--accent); background: var(--accent); color: #fff; }
.av-btn-primary:hover { color: #fff; filter: brightness(1.06); }
.av-share { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding-left: 14px; border-left: 1px solid var(--border); }
.av-share-label { color: var(--dim); font-size: 11.5px; }
.av-share-url { max-width: 34ch; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--accent); font-size: 12px; }
.av-share-dead { max-width: 34ch; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dim); font-size: 12px; text-decoration: line-through; }
.av-share-meta, .av-share-hint, .av-share-note { font-size: 11px; color: var(--dim); }
.av-share-note.ok { color: var(--green); }
.av-share-note.error { color: var(--red); }
.av-share select { border: 1px solid var(--border); border-radius: 6px; background: var(--bg); color: var(--fg); font: inherit; font-size: 12px; padding: 3px 6px; }
.av-main { flex: 1; min-height: 0; display: flex; overflow: auto; }
.av-md {
  box-sizing: border-box; width: 100%; max-width: 960px; margin: 0 auto;
  padding: 28px 28px 72px; overflow-y: auto;
}
.av-loading { color: var(--dim); text-align: center; padding: 40px 0; }
.av-html { flex: 1; width: 100%; height: 100%; border: 0; background: #fff; }
.av-image-wrap { flex: 1; overflow: auto; padding: 24px; text-align: center; }
.av-image { max-width: 100%; height: auto; border-radius: 6px; box-shadow: 0 2px 12px rgba(0,0,0,.12); }
.av-file {
  margin: auto; padding: 28px 32px; border: 1px solid var(--border); border-radius: 10px;
  background: var(--bg2); text-align: center; max-width: min(560px, 90vw);
}
.av-file-name { font-weight: 650; word-break: break-all; }
.av-file-meta { margin-top: 6px; color: var(--dim); font-size: 12px; }
.av-file-actions { margin-top: 16px; display: flex; justify-content: center; gap: 8px; flex-wrap: wrap; }
.av-md h1, .av-md h2, .av-md h3, .av-md h4, .av-md h5, .av-md h6 { margin: 18px 0 8px; font-weight: 650; line-height: 1.3; }
.av-md h1 { font-size: 1.7em; border-bottom: 1px solid var(--border); padding-bottom: 6px; }
.av-md h2 { font-size: 1.4em; border-bottom: 1px solid var(--border); padding-bottom: 4px; }
.av-md h3 { font-size: 1.18em; }
.av-md p, .av-md ul, .av-md ol, .av-md blockquote, .av-md table, .av-md pre { margin: 0 0 12px; }
.av-md ul, .av-md ol { padding-left: 24px; }
.av-md li + li { margin-top: 3px; }
.av-md a { color: var(--accent); }
.av-md code { font-family: var(--mono); font-size: 88%; padding: 2px 5px; border-radius: 5px; background: var(--bg2); }
.av-md pre { padding: 12px 14px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg2); overflow-x: auto; }
.av-md pre code { padding: 0; background: none; font-size: 12.5px; }
.av-md blockquote { padding: 2px 12px; border-left: 3px solid var(--border); color: var(--dim); }
.av-md table { display: block; overflow-x: auto; border-collapse: collapse; }
.av-md th, .av-md td { border: 1px solid var(--border); padding: 6px 10px; text-align: left; vertical-align: top; }
.av-md th { background: var(--bg2); font-weight: 600; }
.av-md img { max-width: 100%; }
.av-md hr { border: 0; border-top: 1px solid var(--border); margin: 20px 0; }
@media (max-width: 720px) {
  .av-head { padding: 8px 12px; }
  .av-head-actions { flex-basis: 100%; }
  .av-share { padding-left: 0; border-left: 0; }
  .av-md { padding: 18px 16px 56px; }
}
</style>
</head>
<body data-mode="{{.Mode}}" data-public="{{if .Public}}1{{else}}0{{end}}" data-raw-query="{{.RawQuery}}">
<header class="av-head">
  <div class="av-head-info">
    <div class="av-title" title="{{.Title}}">{{.Title}}</div>
    <div class="av-meta"><span class="av-kind">{{.KindLabel}}</span>{{if .HasFilename}}<span class="av-filename" title="{{.Filename}}">{{.Filename}}</span>{{end}}{{if .HasSize}}<span>{{.SizeLabel}}</span>{{end}}</div>
    {{if and (not .Public) .HasTask}}<div class="av-task-row">{{if .TaskArchived}}<span class="av-task av-task-dead" title="卡片已归档，看板不再展示"><span class="av-task-label">卡片</span><span class="av-task-title">{{.TaskTitle}}</span><span class="av-task-id">{{.TaskID}}</span></span>{{else}}<a class="av-task" id="av-task" href="{{.TaskHref}}" title="打开任务卡 {{.TaskID}}"><span class="av-task-label">卡片</span><span class="av-task-title">{{.TaskTitle}}</span><span class="av-task-id">{{.TaskID}}</span></a>{{end}}</div>{{end}}
  </div>
  <div class="av-head-actions">
    {{if not .Public}}<div class="av-share" id="av-share" data-artifact-id="{{.ArtifactID}}"><span class="av-share-hint">读取分享状态…</span></div>{{end}}
    <a class="av-btn" href="{{.RawURL}}" target="_blank" rel="noopener">原文</a>
    <a class="av-btn" href="{{.DownloadURL}}" download>下载</a>
  </div>
</header>
<main class="av-main">
{{if eq .Mode "markdown"}}
  <article class="av-md" id="av-md"><div class="av-loading">加载中…</div></article>
{{else if eq .Mode "html"}}
  <iframe class="av-html" sandbox="allow-scripts allow-forms allow-popups allow-modals allow-downloads" referrerpolicy="no-referrer" src="{{.RawURL}}" title="{{.Title}}"></iframe>
{{else if eq .Mode "image"}}
  <div class="av-image-wrap"><img class="av-image" src="{{.RawURL}}" alt="{{.Title}}"></div>
{{else}}
  <div class="av-file">
    <div class="av-file-name">{{if .HasFilename}}{{.Filename}}{{else}}{{.Title}}{{end}}</div>
    <div class="av-file-meta">{{.KindLabel}}{{if .HasSize}} · {{.SizeLabel}}{{end}}</div>
    <div class="av-file-actions">
      <a class="av-btn av-btn-primary" href="{{.DownloadURL}}" download>下载文件</a>
      <a class="av-btn" href="{{.RawURL}}" target="_blank" rel="noopener">打开原文</a>
    </div>
  </div>
{{end}}
</main>
{{if eq .Mode "markdown"}}
<script src="/vendor/marked.min.js"></script>
<script src="/vendor/purify.min.js"></script>
<script src="/vendor/highlight.min.js"></script>
{{end}}
<script nonce="{{.Nonce}}">{{.Script}}</script>
</body>
</html>
`))

const artifactViewerMarkdownScript = `(function () {
  'use strict';
  var mode = document.body.getAttribute('data-mode');
  if (mode !== 'markdown') return;
  var target = document.getElementById('av-md');
  var rawQuery = document.body.getAttribute('data-raw-query') || 'raw=1';
  fetch('?' + rawQuery, { credentials: 'same-origin' })
    .then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.text();
    })
    .then(function (text) {
      if (!window.marked || !window.DOMPurify) {
        target.textContent = text;
        return;
      }
      marked.setOptions({
        breaks: true,
        highlight: function (code, lang) {
          if (lang && window.hljs && hljs.getLanguage(lang)) {
            try { return hljs.highlight(code, { language: lang }).value; } catch (_) {}
          }
          return code;
        }
      });
      target.innerHTML = DOMPurify.sanitize(marked.parse(text || ''));
      Array.prototype.forEach.call(target.querySelectorAll('a[href]'), function (a) {
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
      });
    })
    .catch(function (err) {
      target.textContent = '加载失败：' + (err && err.message ? err.message : String(err));
    });
})();`

// 分享栏只随已登录的 viewer 下发；公开 /s/ 页面连管理代码都不带。
const artifactViewerShareScript = `(function () {
  'use strict';
  function make(tag, cls, text) {
    var el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = String(text);
    return el;
  }

  function fetchJSON(url, opts) {
    var init = { credentials: 'same-origin' };
    if (opts) { for (var k in opts) init[k] = opts[k]; }
    return fetch(url, init).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (payload) {
        if (!res.ok) throw new Error((payload && payload.error) || ('HTTP ' + res.status));
        return payload;
      });
    });
  }

  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(String(text));
    return new Promise(function (resolve, reject) {
      var ta = document.createElement('textarea');
      ta.value = String(text);
      ta.style.cssText = 'position:fixed;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy') ? resolve() : reject(new Error('copy failed')); }
      catch (e) { reject(e); }
      finally { ta.remove(); }
    });
  }

  function flashCopy(button, text) {
    function reset() {
      button.textContent = text;
      button.disabled = false;
    }
    button.disabled = true;
    button.textContent = '已复制';
    setTimeout(reset, 1200);
  }

  var shareRoot = document.getElementById('av-share');
  if (!shareRoot) return;
  (function initShare(root) {
    var artifactId = root.getAttribute('data-artifact-id') || '';
    var busy = false;
    // 用 ?token= 打开时，后续 API 调用也要带 token（浏览器禁用 cookie 时仍可用）。
    var authToken = '';
    try { authToken = new URLSearchParams(location.search).get('token') || ''; } catch (_) {}
    function apiURL(target) {
      if (!authToken) return target;
      return target + (target.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(authToken);
    }

    function setNote(text, kind) {
      var el = root.querySelector('.av-share-note');
      if (!el) { el = make('span', 'av-share-note'); root.appendChild(el); }
      el.className = 'av-share-note' + (kind ? ' ' + kind : '');
      el.textContent = text || '';
    }

    function renderLink(share, active) {
      var url = String(share.url || '');
      if (active && url) {
        var a = make('a', 'av-share-url');
        a.href = url;
        a.target = '_blank';
        a.rel = 'noopener';
        a.textContent = url;
        a.title = url;
        root.appendChild(a);
        var copy = make('button', 'av-btn', '复制链接');
        copy.type = 'button';
        copy.onclick = function () {
          copyText(url).then(function () { flashCopy(copy, '复制链接'); })
            .catch(function () { copy.disabled = false; copy.textContent = '复制失败'; });
        };
        root.appendChild(copy);
      } else if (url) {
        var dead = make('span', 'av-share-dead', url);
        dead.title = share.status === 'expired' ? '链接已过期' : '链接已取消';
        root.appendChild(dead);
      }
    }

    function renderShare(share, active) {
      root.textContent = '';
      root.appendChild(make('span', 'av-share-label', active ? '已分享' : (share.status === 'expired' ? '已过期' : '已取消')));
      renderLink(share, active);
      var pv = Number(share.pv) || 0;
      var uv = Number(share.uv) || 0;
      var meta = 'PV ' + pv + ' · UV ' + uv + ' · ' + (share.expires_at ? '有效期至 ' + share.expires_at : '永久有效');
      if (share.created_at) meta += ' · 创建 ' + share.created_at;
      root.appendChild(make('span', 'av-share-meta', meta));
      if (share.status !== 'revoked') {
        var cancel = make('button', 'av-btn', '取消分享');
        cancel.type = 'button';
        cancel.onclick = function () {
          if (busy) return;
          busy = true;
          cancel.disabled = true;
          cancel.textContent = '取消中…';
          fetchJSON(apiURL('/api/agent-board/shares/' + encodeURIComponent(share.id)), { method: 'DELETE' })
            .then(function () { busy = false; load(); })
            .catch(function (err) {
              busy = false;
              cancel.disabled = false;
              cancel.textContent = '取消分享';
              setNote('取消失败：' + (err && err.message ? err.message : err), 'error');
            });
        };
        root.appendChild(cancel);
      }
      var refresh = make('button', 'av-btn', '刷新');
      refresh.type = 'button';
      refresh.onclick = function () { if (!busy) load(); };
      root.appendChild(refresh);
      if (!active) renderCreate();
      setNote('', '');
    }

    function renderCreate() {
      var row = make('div', 'av-share-create');
      var select = document.createElement('select');
      select.title = '分享有效期';
      [['1', '1 天'], ['3', '3 天'], ['7', '7 天'], ['0', '永久']].forEach(function (pair) {
        var option = document.createElement('option');
        option.value = pair[0];
        option.textContent = pair[1];
        select.appendChild(option);
      });
      var btn = make('button', 'av-btn av-btn-primary', '创建分享');
      btn.type = 'button';
      btn.onclick = function () {
        if (busy) return;
        busy = true;
        btn.disabled = true;
        btn.textContent = '创建中…';
        fetchJSON(apiURL('/api/agent-board/artifacts/' + encodeURIComponent(artifactId) + '/shares'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ expiry_days: Number(select.value) || 0 }),
        }).then(function () { busy = false; load(); })
          .catch(function (err) {
            busy = false;
            btn.disabled = false;
            btn.textContent = '创建分享';
            setNote('创建失败：' + (err && err.message ? err.message : err), 'error');
          });
      };
      row.appendChild(select);
      row.appendChild(btn);
      root.appendChild(row);
    }

    function renderError(err) {
      root.textContent = '';
      root.appendChild(make('span', 'av-share-label', '分享'));
      root.appendChild(make('span', 'av-share-note error', '读取失败：' + (err && err.message ? err.message : err)));
      var retry = make('button', 'av-btn', '重试');
      retry.type = 'button';
      retry.onclick = function () { load(); };
      root.appendChild(retry);
    }

    function render(list) {
      var active = list.filter(function (s) { return s.status === 'active'; });
      var fallback = list.filter(function (s) { return s.status !== 'revoked'; });
      var shown = active[0] || fallback[0] || null;
      if (!shown) { root.textContent = ''; renderCreate(); setNote('', ''); return; }
      renderShare(shown, active.length > 0);
    }

    function load() {
      if (busy) return;
      root.textContent = '';
      root.appendChild(make('span', 'av-share-hint', '读取分享状态…'));
      fetchJSON(apiURL('/api/agent-board/shares'))
        .then(function (out) {
          var list = (out && Array.isArray(out.shares) ? out.shares : [])
            .filter(function (s) { return s && s.artifact_id === artifactId; });
          render(list);
        })
        .catch(renderError);
    }

    load();
    window.addEventListener('focus', load);
  })(shareRoot);
})();`

// artifactViewerScript returns the inline script for one page. Public viewers
// only render Markdown; share management is authenticated-only.
func artifactViewerScript(public bool) string {
	if public {
		return artifactViewerMarkdownScript
	}
	return artifactViewerMarkdownScript + "\n" + artifactViewerShareScript
}

// artifactViewerFileInfo returns the on-disk state of a hosted artifact, or nil
// when the record points at bytes that cannot be read (legacy rows, URL
// artifacts, missing files). The viewer uses it to version the raw URL and to
// report the actual size: artifacts can be overwritten in place, so the DB row
// may be older than the bytes stored at its path.
func (s *Server) artifactViewerFileInfo(artifact *boarddb.TaskArtifact) os.FileInfo {
	storagePath := strings.TrimSpace(artifact.StoragePath)
	if storagePath == "" {
		return nil
	}
	root := s.artifactsRoot()
	abs := filepath.Join(root, storagePath)
	if !pathWithin(root, abs) {
		return nil
	}
	info, err := os.Stat(abs)
	if err != nil || info.IsDir() {
		return nil
	}
	return info
}

func (s *Server) serveArtifactViewer(w http.ResponseWriter, artifact *boarddb.TaskArtifact, public bool, token string) error {
	nonce, err := artifactViewerNonce()
	if err != nil {
		return err
	}
	// The bound-card chip only exists on the authenticated viewer page; the
	// public /s/ viewer must never leak task metadata (id, title, link).
	var taskLink artifactViewerTask
	hasTask := false
	if !public {
		taskLink, hasTask = s.artifactViewerTaskLink(artifact.TaskID, token)
	}
	title := strings.TrimSpace(artifact.Title)
	if title == "" {
		title = strings.TrimSpace(artifact.Filename)
	}
	if title == "" {
		title = "产物"
	}
	fileInfo := s.artifactViewerFileInfo(artifact)
	// The authenticated raw endpoint is served with a year-long immutable
	// cache. Artifacts can be overwritten in place at the same URL, so the
	// viewer's raw URLs carry the file mtime as a version: changed bytes yield
	// a changed URL, which bypasses the stale cache entry.
	rawQuery := "raw=1"
	if fileInfo != nil {
		rawQuery += "&v=" + strconv.FormatInt(fileInfo.ModTime().Unix(), 10)
	}
	downloadQuery := "download=1"
	if token != "" {
		escaped := url.QueryEscape(token)
		rawQuery += "&token=" + escaped
		downloadQuery += "&token=" + escaped
	}
	size := artifact.Size
	if fileInfo != nil {
		size = fileInfo.Size()
	}
	data := artifactViewerData{
		Title:       title,
		KindLabel:   artifactViewerKindLabel(artifact.Kind),
		Filename:    artifact.Filename,
		SizeLabel:   artifactViewerSizeLabel(size),
		Mode:        artifactViewerModeFor(artifact),
		Nonce:       nonce,
		ArtifactID:  artifact.ID,
		HasFilename: strings.TrimSpace(artifact.Filename) != "",
		HasSize:     size > 0,
		Public:      public,
		RawQuery:    rawQuery,
		// The validated token is already query-escaped; template.URL keeps the
		// query separators intact (plain strings would be percent-encoded as a
		// URL path segment in this context).
		RawURL:      template.URL("?" + rawQuery),
		DownloadURL: template.URL("?" + downloadQuery),
		Script:      template.JS(artifactViewerScript(public)),
	}
	// The authenticated viewer links back to the card the artifact belongs to.
	// Public /s/ pages never carry task metadata (or the link), and artifacts
	// whose card is missing simply omit the chip.
	if hasTask {
		data.HasTask = true
		data.TaskID = taskLink.ID
		data.TaskTitle = taskLink.Title
		data.TaskArchived = taskLink.Archived
		data.TaskHref = taskLink.Href
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Cache-Control", "no-store")
	if public {
		w.Header().Set("X-Robots-Tag", "noindex, nofollow, noarchive")
	}
	// The wrapper is our own code and needs same-origin requests (share
	// management, raw fetch) plus a sandboxed frame. Inline script is pinned
	// by a per-request nonce; artifact content is never inlined.
	w.Header().Set("Content-Security-Policy", fmt.Sprintf(
		"default-src 'self'; script-src 'self' 'nonce-%s'; style-src 'self' 'unsafe-inline'; "+
			"img-src 'self' data: blob: http: https:; media-src 'self' data: blob: http: https:; "+
			"frame-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; object-src 'none';",
		nonce))
	if err := artifactViewerTemplate.Execute(w, data); err != nil {
		return err
	}
	return nil
}
