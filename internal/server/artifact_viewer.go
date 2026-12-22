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
{{if not .Public}}<link rel="stylesheet" href="/card-panel.css">{{end}}
<title>{{.Title}} · AgentDeck</title>
<style>
:root {
  color-scheme: light;
  --bg: #ffffff; --bg2: #f6f8fa; --bg3: #eaeef2; --fg: #1f2328; --dim: #656d76;
  --border: #d0d7de; --accent: #0969da; --accent-dim: rgba(9, 105, 218, .15);
  --green: #1a7f37; --red: #cf222e; --orange: #9a6700; --todo: #db6d28;
  --thinking: #8250df; --dot-off: #c2c8d0; --code-bg: #f6f8fa;
  --danger-bg: rgba(207, 34, 46, .08); --warning-fg: #9a6700;
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  --font-mono: "SF Mono", "JetBrains Mono", "Fira Code", Consolas, "Liberation Mono", Menlo, Courier, "PingFang SC", "Microsoft YaHei", monospace;
  --font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Helvetica Neue", Helvetica, Arial, sans-serif;
  --sp-1: 4px; --sp-2: 6px; --sp-3: 8px; --sp-4: 12px; --sp-5: 16px; --sp-6: 20px; --sp-7: 24px; --sp-8: 32px;
  --r-sm: 4px; --r-md: 6px; --r-lg: 8px; --r-xl: 10px; --r-2xl: 12px; --r-full: 9999px;
  --fs-xs: 11px; --fs-sm: 12px; --fs-base: 13px; --fs-md: 14px; --fs-lg: 15px; --fs-xl: 16px;
  --lh-tight: 1.4; --lh-normal: 1.55; --lh-relaxed: 1.75;
  --t-fast: .12s; --t-normal: .18s; --ease: cubic-bezier(.4, 0, .2, 1);
}
@media (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark;
    --bg: #0d1117; --bg2: #161b22; --bg3: #21262d; --fg: #e6edf3; --dim: #8b949e;
    --border: #30363d; --accent: #58a6ff; --accent-dim: rgba(88, 166, 255, .2);
    --green: #3fb950; --red: #f85149; --orange: #d29922; --todo: #f0883e;
    --thinking: #a371f7; --dot-off: #484f58; --code-bg: #161b22;
    --danger-bg: rgba(248, 81, 73, .12); --warning-fg: #d29922;
  }
}
html, body { height: 100%; margin: 0; }
body {
  display: flex; flex-direction: column; background: var(--bg); color: var(--fg);
  font: 14px/1.55 var(--font-sans);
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
/* 绑定卡片面板：点顶部卡片胶囊直接在查看器里展开卡片详情/时间线，并给主
   Agent 投送留言。内层头部 / 标签页 / 概览 / 时间线 / composer 全部复用
   /card-panel.css 的看板卡片样式（与看板抽屉、PA 右栏、worker 卡片一致）。 */
.av-card {
  position: fixed; top: 0; right: 0; bottom: 0; z-index: 5;
  width: min(460px, 100vw); box-sizing: border-box;
  display: flex; flex-direction: column;
  background: var(--bg); border-left: 1px solid var(--border);
  box-shadow: -12px 0 32px rgba(0, 0, 0, .14);
}
.av-card.hidden { display: none; }
body.av-card-open { padding-right: min(460px, 100vw); box-sizing: border-box; }
.av-card *, .av-card *::before, .av-card *::after { box-sizing: border-box; }
.av-card button, .av-card textarea { font-family: inherit; }
.av-card-tabs { padding: 0; margin-top: 14px; }
.av-card-lead { font-size: 11.5px; color: var(--dim); }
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
  body.av-card-open { padding-right: 0; }
}
</style>
</head>
<body data-mode="{{.Mode}}" data-public="{{if .Public}}1{{else}}0{{end}}" data-raw-query="{{.RawQuery}}">
<header class="av-head">
  <div class="av-head-info">
    <div class="av-title" title="{{.Title}}">{{.Title}}</div>
    <div class="av-meta"><span class="av-kind">{{.KindLabel}}</span>{{if .HasFilename}}<span class="av-filename" title="{{.Filename}}">{{.Filename}}</span>{{end}}{{if .HasSize}}<span>{{.SizeLabel}}</span>{{end}}</div>
    {{if and (not .Public) .HasTask}}<div class="av-task-row">{{if .TaskArchived}}<span class="av-task av-task-dead" title="卡片已归档，看板不再展示"><span class="av-task-label">卡片</span><span class="av-task-title">{{.TaskTitle}}</span><span class="av-task-id">{{.TaskID}}</span></span>{{else}}<a class="av-task" id="av-task" href="{{.TaskHref}}" data-task-id="{{.TaskID}}" aria-controls="av-card" aria-expanded="false" title="展开卡片 {{.TaskID}}（新标签打开看板）"><span class="av-task-label">卡片</span><span class="av-task-title">{{.TaskTitle}}</span><span class="av-task-id">{{.TaskID}}</span></a>{{end}}</div>{{end}}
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
{{if and (not .Public) .HasTask (not .TaskArchived)}}
<aside class="av-card hidden" id="av-card" aria-label="卡片详情">
  <header class="pa-ah av-card-head">
    <span class="pa-pill" id="avc-status">卡片</span>
    <span class="pa-id-wrap">
      <span class="mono pa-dim pa-ell pa-id" id="avc-id">{{.TaskID}}</span>
    </span>
    <span class="pa-sp"></span>
    <a class="av-btn" id="avc-open-board" href="{{.TaskHref}}">在看板打开</a>
    <button class="av-btn" type="button" id="avc-close" title="收起卡片">收起</button>
  </header>
  <div class="pa-ab av-card-body" id="avc-body">
    <h2 class="pa-dt" id="avc-title">{{.TaskTitle}}</h2>
    <div class="pa-prov" id="avc-prov"></div>
    <div class="pa-ctabs av-card-tabs" id="avc-tabs" role="tablist">
      <button type="button" class="on" data-av-tab="overview" role="tab" aria-selected="true">概览</button>
      <button type="button" data-av-tab="feed" role="tab" aria-selected="false">动态 <em id="avc-tab-count"></em></button>
    </div>
    <div id="avc-overview" class="av-card-pane">
      <div id="avc-callout"></div>
      <div id="avc-tags"></div>
      <div id="avc-artifacts"></div>
      <div id="avc-recent"></div>
      <div id="avc-profile"></div>
    </div>
    <div id="avc-feed" class="av-card-pane hidden">
      <div id="avc-filters" class="board-drawer-filters"></div>
      <div id="avc-timeline" class="board-drawer-timeline"></div>
    </div>
  </div>
  <div class="pa-acmp av-card-composer">
    <div class="pa-cstatus hidden" id="avc-note" role="status" aria-live="polite"></div>
    <div class="board-recipient-row" id="avc-recipient"></div>
    <div class="pa-cbox">
      <textarea id="avc-input" class="pa-cnote" rows="1" aria-label="给主 Agent 留言" placeholder="给主 Agent 留言（带上这张卡的上下文）…"></textarea>
      <button class="pa-csend" type="button" id="avc-send">发送</button>
    </div>
    <div class="pa-cmeta"><span>Enter 发送 · Shift+Enter 换行</span><span class="pa-sp"></span></div>
  </div>
</aside>
{{end}}
{{if or (eq .Mode "markdown") (and (not .Public) .HasTask (not .TaskArchived))}}
<script src="/vendor/marked.min.js"></script>
<script src="/vendor/purify.min.js"></script>
<script src="/vendor/highlight.min.js"></script>
{{end}}
{{if and (not .Public) .HasTask (not .TaskArchived)}}
<script src="/card-panel.js"></script>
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

// 绑定卡片面板只随已登录的 viewer 下发：点顶部卡片胶囊直接在查看器里展开
// 卡片详情 / 时间线，并复用看板抽屉的投送链路（主 Agent 的
// /api/sessions/{id}/messages + board_task_id，或直投 worker 的
// /api/agent-board/tasks/{id}/messages）给卡片发消息。公开 /s/ 页面不带这段。
const artifactViewerCardScript = `(function () {
  'use strict';
  var chip = document.getElementById('av-task');
  var panel = document.getElementById('av-card');
  if (!chip || !panel || !window.CardPanel) return;
  var taskId = chip.getAttribute('data-task-id') || '';
  if (!taskId) return;
  var CP = window.CardPanel;

  function make(tag, cls, text) {
    var el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = String(text);
    return el;
  }
  var authToken = '';
  try { authToken = new URLSearchParams(location.search).get('token') || ''; } catch (_) {}
  function apiURL(target) {
    if (!authToken) return target;
    return target + (target.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(authToken);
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
  if (window.marked && marked.setOptions) {
    try { marked.setOptions({ breaks: true }); } catch (_) {}
  }
  // 时间线正文用与 SPA 同一套 Markdown 渲染（marked + DOMPurify；链接新标签打开）。
  function viewerMd(text) {
    var raw = String(text == null ? '' : text);
    if (window.marked && window.DOMPurify) {
      try {
        var box = document.createElement('div');
        box.innerHTML = DOMPurify.sanitize(marked.parse(raw));
        Array.prototype.forEach.call(box.querySelectorAll('a[href]'), function (a) {
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
        });
        return box.innerHTML;
      } catch (_) {}
    }
    return CP.escapeHtml(raw).replace(/\n/g, '<br>');
  }
  // 同源产物地址在 ?token= 打开且禁用 cookie 时带上 token（仅对托管产物路由）。
  function artifactUrlFor(artifact) {
    var url = CP.artifactViewURL(artifact);
    if (!authToken || !url) return url;
    if (url.indexOf('/api/agent-board/artifacts/') < 0) return url;
    if (/[?&]token=/.test(url)) return url;
    return url + (url.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(authToken);
  }

  var statusEl = document.getElementById('avc-status');
  var idEl = document.getElementById('avc-id');
  var titleEl = document.getElementById('avc-title');
  var provEl = document.getElementById('avc-prov');
  var tabsEl = document.getElementById('avc-tabs');
  var countEl = document.getElementById('avc-tab-count');
  var overviewEl = document.getElementById('avc-overview');
  var feedEl = document.getElementById('avc-feed');
  var calloutEl = document.getElementById('avc-callout');
  var tagsEl = document.getElementById('avc-tags');
  var artifactsEl = document.getElementById('avc-artifacts');
  var recentEl = document.getElementById('avc-recent');
  var profileEl = document.getElementById('avc-profile');
  var filtersEl = document.getElementById('avc-filters');
  var timelineEl = document.getElementById('avc-timeline');
  var closeBtn = document.getElementById('avc-close');
  var recipientEl = document.getElementById('avc-recipient');
  var inputEl = document.getElementById('avc-input');
  var noteEl = document.getElementById('avc-note');
  var sendBtn = document.getElementById('avc-send');

  if (idEl && idEl.parentNode) {
    var copyBtn = CP.copyButton(taskId, '复制');
    copyBtn.classList.add('pa-id-copy');
    copyBtn.title = '复制完整卡号：' + taskId;
    copyBtn.setAttribute('aria-label', '复制完整卡号 ' + taskId);
    idEl.parentNode.appendChild(copyBtn);
  }

  var state = {
    task: null,
    sessions: [],
    sessionsLoaded: false,
    main: null,
    worker: null,
    recipient: 'main',
    tab: 'overview',
    filter: 'all',
    busy: false,
    wait: null,
    timer: 0,
    ticks: 0,
    started: false
  };

  function note(text, kind) {
    if (!noteEl) return;
    noteEl.className = 'pa-cstatus' + (kind ? ' ' + kind : '') + (text ? '' : ' hidden');
    noteEl.textContent = text || '';
  }
  function isOpen() { return !panel.classList.contains('hidden'); }

  function pickMain(list) {
    var mains = [];
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].main_agent) mains.push(list[i]);
    }
    // 和 SPA 同一偏好：localStorage 里记住的「当前主 Agent」优先。
    var want = '';
    try { want = localStorage.getItem('cc-webui:pa-main') || ''; } catch (_) {}
    if (want) {
      for (var w = 0; w < mains.length; w++) {
        if (mains[w].id === want) return mains[w];
      }
    }
    mains.sort(function (a, b) {
      var ar = a.resident ? 1 : 0, br = b.resident ? 1 : 0;
      if (ar !== br) return br - ar;
      return new Date(b.updated_at) - new Date(a.updated_at);
    });
    return mains[0] || null;
  }
  function pickWorker(task, list) {
    if (!task) return null;
    if (!list) list = [];
    function usable(s) {
      return !!(s && !s.main_agent && !s.archived && String(s.cwd || '').trim());
    }
    var sid = String(task.session || '').trim();
    var i, s;
    if (sid) {
      for (i = 0; i < list.length; i++) {
        s = list[i];
        if (usable(s) && s.id === sid) return s;
      }
    }
    var addr = String(task.worker || '').trim().toLowerCase();
    if (!addr) return null;
    for (i = 0; i < list.length; i++) {
      s = list[i];
      if (!usable(s)) continue;
      if ((s.peer_name && String(s.peer_name).trim().toLowerCase() === addr) ||
          (s.name && String(s.name).trim().toLowerCase() === addr)) return s;
    }
    return null;
  }
  function mainName() {
    var m = state.main;
    return m ? (m.name || m.peer_name || '主 Agent') : '主 Agent';
  }
  function workerName(w) {
    if (!w) return '';
    return w.name || w.peer_name || w.id || '';
  }

  function renderRecipient() {
    if (!recipientEl) return;
    recipientEl.textContent = '';
    var hasMain = !!state.main;
    if (!state.sessionsLoaded) {
      recipientEl.appendChild(make('span', 'av-card-lead', '读取会话…'));
    } else if (!hasMain) {
      recipientEl.appendChild(make('span', 'av-card-lead', '还没有主 Agent 会话，暂不能投送'));
    } else {
      recipientEl.appendChild(CP.recipientRow(state.task, state.recipient === 'worker' && !!state.worker,
        function (direct) {
          state.recipient = direct ? 'worker' : 'main';
          renderRecipient();
          if (inputEl) inputEl.focus();
        }, { mainName: mainName(), worker: state.worker }));
    }
    if (inputEl) {
      inputEl.disabled = !hasMain;
      inputEl.placeholder = !hasMain
        ? '还没有主 Agent 会话'
        : (state.recipient === 'worker' && state.worker
          ? '直接给 ' + workerName(state.worker) + ' 留言（不经过主 Agent）…'
          : '给 ' + mainName() + ' 留言（带上这张卡的上下文）…');
    }
    if (sendBtn) sendBtn.disabled = !hasMain || state.busy;
  }

  function renderTab() {
    if (tabsEl) {
      Array.prototype.forEach.call(tabsEl.querySelectorAll('[data-av-tab]'), function (btn) {
        var on = btn.getAttribute('data-av-tab') === state.tab;
        btn.classList.toggle('on', on);
        btn.setAttribute('aria-selected', on ? 'true' : 'false');
      });
    }
    if (overviewEl) overviewEl.classList.toggle('hidden', state.tab !== 'overview');
    if (feedEl) feedEl.classList.toggle('hidden', state.tab !== 'feed');
  }
  function setTab(tab) {
    state.tab = tab === 'feed' ? 'feed' : 'overview';
    renderTab();
  }

  function renderOverview(task, events) {
    if (calloutEl) {
      calloutEl.textContent = '';
      calloutEl.appendChild(CP.calloutNode(task));
    }
    if (tagsEl) {
      tagsEl.textContent = '';
      var tags = CP.tagsRow(task);
      if (tags) tagsEl.appendChild(tags);
    }
    if (artifactsEl) {
      artifactsEl.textContent = '';
      if (task.artifacts_omitted && !Array.isArray(task.artifacts)) {
        artifactsEl.appendChild(make('p', 'pa-none', '读取产物…'));
      } else {
        artifactsEl.appendChild(CP.artifactsSection(task, { artifactOpts: { urlFor: artifactUrlFor } }));
      }
    }
    if (recentEl) {
      recentEl.textContent = '';
      var recent = CP.recentSection(task, { md: viewerMd, onShowFeed: function () { setTab('feed'); } });
      if (recent) recentEl.appendChild(recent);
    }
    if (profileEl) {
      profileEl.textContent = '';
      var rows = [];
      var row = function (k, v, mono) { if (v) rows.push([k, v, !!mono]); };
      var w = state.worker;
      row('任务 ID', task.id, true);
      row('worker', w ? workerName(w) : task.worker);
      if (w) row('引擎', [w.engine || w.cli, w.provider, w.model_override, w.effort_override].filter(Boolean).join(' · '));
      row('会话', task.session, true);
      row('工作区', task.cwd, true);
      row('项目', task.project);
      row('状态', task.status);
      row('更新时间', task.updated_at);
      row('最近事件', task.last_event);
      row('说明', task.status_reason || task.progress);
      profileEl.appendChild(CP.profileSection(task, { rows: rows }));
    }
  }

  function renderFeed(task) {
    if (!timelineEl || !filtersEl) return;
    CP.renderTimeline(task, {
      timeline: timelineEl,
      filters: filtersEl,
      filter: state.filter,
      onFilter: function (key) { state.filter = key; renderFeed(state.task); },
      md: viewerMd
    });
  }

  function render() {
    var task = state.task;
    if (!task) return;
    var events = CP.taskEvents(task);
    if (statusEl) {
      var tone = CP.taskPillClass(task.status || '');
      statusEl.className = 'pa-pill' + (tone ? ' ' + tone : '');
      statusEl.textContent = task.status || '卡片';
    }
    if (idEl) idEl.textContent = task.id || taskId;
    if (titleEl) titleEl.textContent = task.full_title || task.title || task.id || taskId;
    state.worker = pickWorker(task, state.sessions);
    if (state.recipient === 'worker' && !state.worker) state.recipient = 'main';
    if (provEl) {
      provEl.textContent = '';
      var w = state.worker;
      provEl.appendChild(make('b', '', w ? workerName(w) : (task.worker || '未派工')));
      if (task.project) {
        provEl.appendChild(make('i', '', '·'));
        provEl.appendChild(make('span', '', task.project));
      }
      if (task.updated_at) {
        provEl.appendChild(make('i', '', '·'));
        provEl.appendChild(make('span', '', '更新于 ' + task.updated_at));
      }
    }
    if (countEl) countEl.textContent = String(events.length);
    renderTab();
    renderOverview(task, events);
    renderFeed(task);
    renderRecipient();
    if (state.wait) {
      var keys = CP.replyKeys(task);
      var hasNew = false;
      for (var k = 0; k < keys.length; k++) {
        if (state.wait.baseline.indexOf(keys[k]) < 0) { hasNew = true; break; }
      }
      if (hasNew && !state.busy) {
        state.wait = null;
        setTab('feed');
        note('已回复 · 最新回复见动态', 'ok');
      }
    }
  }

  function loadTask(initial) {
    return fetchJSON(apiURL('/api/agent-board/tasks/' + encodeURIComponent(taskId)))
      .then(function (out) {
        state.task = (out && out.task) ? out.task : null;
        if (state.task) {
          if (initial && noteEl && noteEl.textContent === '读取卡片…') note('');
          render();
        } else if (initial) {
          note('读取卡片失败：任务不存在', 'error');
        }
      })
      .catch(function (err) {
        if (initial) note('读取卡片失败：' + ((err && err.message) ? err.message : err), 'error');
      });
  }

  function loadSessions() {
    return fetchJSON(apiURL('/api/sessions?lite=1'))
      .then(function (list) {
        state.sessions = Array.isArray(list) ? list : [];
        state.sessionsLoaded = true;
        state.main = pickMain(state.sessions);
        if (state.task) {
          state.worker = pickWorker(state.task, state.sessions);
          if (state.recipient === 'worker' && !state.worker) state.recipient = 'main';
          render();
        } else {
          renderRecipient();
        }
      })
      .catch(function (err) {
        state.sessionsLoaded = true;
        if (!state.main) {
          renderRecipient();
          note('读取会话失败：' + ((err && err.message) ? err.message : err), 'error');
        }
      });
  }

  var POLL_MS = 5000;
  function startPoll() {
    if (state.timer) return;
    state.timer = setInterval(function () {
      if (!isOpen() || document.hidden) return;
      state.ticks++;
      loadTask(false);
      if (state.ticks % 6 === 0) loadSessions();
    }, POLL_MS);
  }
  function stopPoll() {
    if (state.timer) { clearInterval(state.timer); state.timer = 0; }
  }
  function openPanel() {
    panel.classList.remove('hidden');
    document.body.classList.add('av-card-open');
    chip.setAttribute('aria-expanded', 'true');
    if (!state.started) {
      state.started = true;
      note('读取卡片…');
      loadTask(true);
      loadSessions();
    } else {
      loadTask(false);
      if (!state.sessionsLoaded) loadSessions();
      else renderRecipient();
    }
    startPoll();
  }
  function closePanel() {
    panel.classList.add('hidden');
    document.body.classList.remove('av-card-open');
    chip.setAttribute('aria-expanded', 'false');
    stopPoll();
  }

  function taskContext(task) {
    var lines = [
      '【来自产物查看页】',
      'task_id: ' + (task.id || '—'),
      '标题: ' + (task.full_title || task.title || '—'),
      '状态: ' + (task.status || '—') + ' · 项目: ' + (task.project || '—'),
      'worker: ' + (task.worker || '未派工') + ' · 会话: ' + (task.session || '—'),
      'cwd: ' + (task.cwd || '—'),
      '最近事件: ' + (task.last_event || '—'),
      '报告: ' + (task.report_file || '—'),
      '---'
    ];
    if (Array.isArray(task.tags) && task.tags.length) {
      lines.splice(4, 0, '标签: ' + task.tags.join(' / '));
    }
    return lines.join('\n');
  }

  function send() {
    if (state.busy) return;
    var text = inputEl ? String(inputEl.value || '').trim() : '';
    if (!text) return;
    if (!state.main) { note('还没有主 Agent 会话，暂不能投送', 'error'); return; }
    var task = state.task;
    if (!task) { note('卡片数据还没加载完，请稍候', 'error'); return; }
    var worker = state.worker;
    var useWorker = state.recipient === 'worker' && !!worker;
    var context = taskContext(task);
    var baseline = CP.replyKeys(task);
    state.busy = true;
    renderRecipient();
    note(useWorker ? '发送给 ' + workerName(worker) + '…' : '发送中…', 'queued');

    var sendMain = function (failover) {
      return fetchJSON(apiURL('/api/sessions/' + encodeURIComponent(state.main.id) + '/messages'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: context + '\n' + text, board_task_id: task.id })
      }).then(function () {
        return fetchJSON(apiURL('/api/agent-board/tasks/' + encodeURIComponent(task.id) + '/events'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind: '用户消息', text: text, source: 'artifact' })
        }).catch(function () {});
      }).then(function () {
        state.wait = { baseline: baseline };
        if (inputEl) inputEl.value = '';
        note(failover ? 'worker 直投失败，已转交主 Agent（' + failover + '）' : '已发送 · 回复中…', 'queued');
      });
    };

    var job;
    if (useWorker) {
      job = fetchJSON(apiURL('/api/agent-board/tasks/' + encodeURIComponent(task.id) + '/messages'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source_session: state.main.id, text: context + '\n' + text, body: text })
      }).then(function () {
        state.wait = { baseline: baseline };
        if (inputEl) inputEl.value = '';
        note('已发送给 ' + workerName(worker) + ' · 回复中…', 'queued');
      }).catch(function (err) {
        var why = (err && err.message) ? err.message : String(err);
        state.recipient = 'main';
        return sendMain(why);
      });
    } else {
      job = sendMain('');
    }
    var finish = function () {
      state.busy = false;
      renderRecipient();
      loadTask(false);
    };
    job.then(finish, function (err) {
      note('发送失败：' + ((err && err.message) ? err.message : err), 'error');
      finish();
    });
  }

  if (tabsEl) {
    Array.prototype.forEach.call(tabsEl.querySelectorAll('[data-av-tab]'), function (btn) {
      btn.addEventListener('click', function () { setTab(btn.getAttribute('data-av-tab')); });
    });
  }
  chip.addEventListener('click', function (ev) {
    if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || (ev.button && ev.button !== 0)) return;
    ev.preventDefault();
    if (isOpen()) closePanel(); else openPanel();
  });
  if (closeBtn) closeBtn.onclick = closePanel;
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && isOpen()) closePanel();
  });
  if (inputEl) {
    inputEl.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        send();
      }
    });
  }
  if (sendBtn) sendBtn.onclick = send;
})();`

// artifactViewerScript returns the inline script for one page. Public viewers
// only render Markdown; share management is authenticated-only.
func artifactViewerScript(public bool) string {
	if public {
		return artifactViewerMarkdownScript
	}
	return artifactViewerMarkdownScript + "\n" + artifactViewerShareScript + "\n" + artifactViewerCardScript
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
