package server

import (
	"database/sql"
	"encoding/json"
	"html"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"
)

// viewerRawQuery extracts the viewer's data-raw-query attribute — the query the
// wrapper uses for its iframe / markdown fetch / "原文" link.
func viewerRawQuery(t *testing.T, body string) string {
	t.Helper()
	match := regexp.MustCompile(`data-raw-query="([^"]*)"`).FindStringSubmatch(body)
	if match == nil {
		t.Fatalf("viewer body has no data-raw-query: %s", body)
	}
	return html.UnescapeString(match[1])
}

// viewerDocumentRequest simulates a top-level browser navigation (address bar
// / new tab). The wrapper page is only served for these.
func viewerDocumentRequest(target string) *http.Request {
	req := artifactReq(http.MethodGet, target, nil)
	req.Header.Set("Sec-Fetch-Dest", "document")
	req.Header.Set("Sec-Fetch-Mode", "navigate")
	req.Header.Set("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
	return req
}

// rawIframeRequest simulates the board preview iframe / embed (same Accept but
// a non-document destination).
func rawIframeRequest(target string) *http.Request {
	req := artifactReq(http.MethodGet, target, nil)
	req.Header.Set("Sec-Fetch-Dest", "iframe")
	req.Header.Set("Sec-Fetch-Mode", "navigate")
	req.Header.Set("Accept", "text/html,application/xhtml+xml,*/*;q=0.8")
	return req
}

func serveArtifactGET(s *Server, req *http.Request) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	s.handleAgentBoardArtifact(rec, req)
	return rec
}

func serveShareGET(s *Server, req *http.Request) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	s.handleArtifactShare(rec, req)
	return rec
}

func viewerSharePVUV(t *testing.T, s *Server, shareID string) (int64, int64) {
	t.Helper()
	shares, err := s.boardDB.ListShares()
	if err != nil {
		t.Fatal(err)
	}
	for _, share := range shares {
		if share["id"] == shareID {
			pv, _ := share["pv"].(int64)
			uv, _ := share["uv"].(int64)
			return pv, uv
		}
	}
	t.Fatalf("share %s not found", shareID)
	return 0, 0
}

func TestArtifactViewerWrapsDocumentRequestsOnly(t *testing.T) {
	s, _ := boardMCPServer(t)
	createArtifactTestTask(t, s)
	const unique = "RAW-MARKDOWN-UNIQUE-BODY"
	artifact := publishShareTestArtifact(t, s, "T-1", map[string]any{
		"title": "Markdown 验收报告", "kind": "markdown", "filename": "report.md",
		"content": "# 标题\n\n" + unique + "\n\n- 列表\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n```go\nfmt.Println(\"hi\")\n```\n",
	})
	id, _ := artifact["id"].(string)
	url := "http://deck.local/api/agent-board/artifacts/" + id

	// Top-level navigation: HTML wrapper with the share bar, no inlined content.
	req := viewerDocumentRequest(url)
	req.SetPathValue("id", id)
	rec := serveArtifactGET(s, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("viewer status = %d body=%s", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/html") {
		t.Fatalf("viewer content-type = %q", ct)
	}
	body := rec.Body.String()
	for _, want := range []string{
		`data-mode="markdown"`,
		`id="av-share"`,
		`data-artifact-id="` + id + `"`,
		`src="/vendor/marked.min.js"`,
		`src="/vendor/purify.min.js"`,
		`?raw=1`,
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("viewer body missing %q", want)
		}
	}
	if strings.Contains(body, unique) {
		t.Fatal("viewer inlined the raw markdown content")
	}
	csp := rec.Header().Get("Content-Security-Policy")
	if !strings.Contains(csp, "nonce-") || strings.Contains(csp, "sandbox") {
		t.Fatalf("viewer csp = %q", csp)
	}
	if rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatal("viewer missing nosniff")
	}

	// iframe embed still gets the raw bytes (existing preview contract).
	req = rawIframeRequest(url)
	req.SetPathValue("id", id)
	rec = serveArtifactGET(s, req)
	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/markdown") {
		t.Fatalf("iframe content-type = %q", ct)
	}
	if !strings.Contains(rec.Body.String(), unique) {
		t.Fatalf("iframe body = %s", rec.Body.String())
	}
	if got := rec.Header().Get("Content-Security-Policy"); !strings.Contains(got, "sandbox") {
		t.Fatalf("iframe csp = %q", got)
	}

	// ?raw=1 on a document request also stays raw (explicit bypass).
	req = viewerDocumentRequest(url + "?raw=1")
	req.SetPathValue("id", id)
	rec = serveArtifactGET(s, req)
	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/markdown") {
		t.Fatalf("raw content-type = %q", ct)
	}
	if !strings.Contains(rec.Body.String(), unique) {
		t.Fatalf("raw body = %s", rec.Body.String())
	}

	// API clients with no browser headers keep the pre-existing raw contract.
	req = artifactReq(http.MethodGet, url, nil)
	req.SetPathValue("id", id)
	rec = serveArtifactGET(s, req)
	if !strings.Contains(rec.Body.String(), unique) {
		t.Fatalf("api body = %s", rec.Body.String())
	}

	// Downloads never wrap.
	req = viewerDocumentRequest(url + "?download=1")
	req.SetPathValue("id", id)
	rec = serveArtifactGET(s, req)
	if cd := rec.Header().Get("Content-Disposition"); !strings.HasPrefix(cd, "attachment") {
		t.Fatalf("download disposition = %q", cd)
	}
}

func TestArtifactViewerHTMLEmbedsSandboxedRaw(t *testing.T) {
	s, _ := boardMCPServer(t)
	createArtifactTestTask(t, s)
	const unique = "HTML-UNIQUE-BODY"
	artifact := publishShareTestArtifact(t, s, "T-1", map[string]any{
		"title": "HTML 报告", "kind": "html", "filename": "report.html",
		"content": "<!doctype html><html><body><h1>" + unique + "</h1><script>document.title='x'</script></body></html>",
	})
	id, _ := artifact["id"].(string)
	url := "http://deck.local/api/agent-board/artifacts/" + id

	req := viewerDocumentRequest(url)
	req.SetPathValue("id", id)
	rec := serveArtifactGET(s, req)
	body := rec.Body.String()
	if !strings.Contains(body, `data-mode="html"`) || !strings.Contains(body, `<iframe`) {
		t.Fatalf("html viewer body = %s", body)
	}
	if !strings.Contains(body, `sandbox="allow-scripts allow-forms allow-popups allow-modals allow-downloads"`) {
		t.Fatalf("html viewer sandbox = %s", body)
	}
	if strings.Contains(body, unique) {
		t.Fatal("html viewer inlined the artifact content")
	}

	req = rawIframeRequest(url)
	req.SetPathValue("id", id)
	rec = serveArtifactGET(s, req)
	if !strings.Contains(rec.Body.String(), unique) {
		t.Fatalf("raw html body = %s", rec.Body.String())
	}
	csp := rec.Header().Get("Content-Security-Policy")
	if !strings.Contains(csp, "sandbox") || strings.Contains(csp, "allow-same-origin") {
		t.Fatalf("raw html csp = %q", csp)
	}
}

func TestPublicMarkdownShareViewerAndVisitCounting(t *testing.T) {
	s, _ := boardMCPServer(t)
	createArtifactTestTask(t, s)
	const unique = "PUBLIC-MD-UNIQUE-BODY"
	artifact := publishShareTestArtifact(t, s, "T-1", map[string]any{
		"title": "公开 Markdown", "kind": "markdown", "filename": "public.md",
		"content": "# 公开\n\n" + unique + "\n\n- 列表\n",
	})
	id, _ := artifact["id"].(string)
	share := createShareTestLink(t, s, id, 0, http.StatusCreated)
	token := shareTokenFromURL(t, share["url"].(string))
	shareID, _ := share["id"].(string)

	// A browser opening the share link gets the rendered viewer, but no bar and
	// no task metadata.
	req := viewerDocumentRequest("http://deck.local/s/" + token)
	req.SetPathValue("token", token)
	rec := serveShareGET(s, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("public viewer = %d %s", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/html") {
		t.Fatalf("public viewer content-type = %q", ct)
	}
	body := rec.Body.String()
	if !strings.Contains(body, `data-mode="markdown"`) {
		t.Fatalf("public viewer mode = %s", body)
	}
	for _, forbidden := range []string{`id="av-share"`, "/api/agent-board/shares", "创建分享", "取消分享", "T-1", "验证主"} {
		if strings.Contains(body, forbidden) {
			t.Fatalf("public viewer leaked %q", forbidden)
		}
	}
	if strings.Contains(body, unique) {
		t.Fatal("public viewer inlined markdown")
	}
	pv, uv := viewerSharePVUV(t, s, shareID)
	if pv != 1 || uv != 1 {
		t.Fatalf("after viewer open PV/UV = %d/%d, want 1/1", pv, uv)
	}

	// The viewer's raw fetch (?raw=1) must not count another visit.
	req = artifactReq(http.MethodGet, "http://deck.local/s/"+token+"?raw=1", nil)
	req.SetPathValue("token", token)
	rec = serveShareGET(s, req)
	if !strings.Contains(rec.Body.String(), unique) {
		t.Fatalf("public raw body = %s", rec.Body.String())
	}
	if pv, uv = viewerSharePVUV(t, s, shareID); pv != 1 || uv != 1 {
		t.Fatalf("raw fetch changed PV/UV = %d/%d", pv, uv)
	}

	// A second browser (different UA) still counts a new PV and a new UV.
	req = viewerDocumentRequest("http://deck.local/s/" + token)
	req.SetPathValue("token", token)
	req.RemoteAddr = "192.0.2.9:3333"
	req.Header.Set("User-Agent", "viewer-test-browser-2")
	serveShareGET(s, req)
	if pv, uv = viewerSharePVUV(t, s, shareID); pv != 2 || uv != 2 {
		t.Fatalf("second open PV/UV = %d/%d, want 2/2", pv, uv)
	}

	// Plain API / app-webview clients without browser headers now default to
	// the viewer too. Same IP+UA as the first open (no cookie): PV grows, UV stays.
	req = artifactReq(http.MethodGet, "http://deck.local/s/"+token, nil)
	req.SetPathValue("token", token)
	rec = serveShareGET(s, req)
	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/html") {
		t.Fatalf("headerless viewer content-type = %q", ct)
	}
	body = rec.Body.String()
	if !strings.Contains(body, `data-mode="markdown"`) || strings.Contains(body, unique) {
		t.Fatalf("headerless viewer body = %s", body)
	}
	if pv, uv = viewerSharePVUV(t, s, shareID); pv != 3 || uv != 2 {
		t.Fatalf("after headerless open PV/UV = %d/%d, want 3/2", pv, uv)
	}

	// ?download=1 keeps the download semantics and the old counting behavior.
	req = artifactReq(http.MethodGet, "http://deck.local/s/"+token+"?download=1", nil)
	req.SetPathValue("token", token)
	rec = serveShareGET(s, req)
	if cd := rec.Header().Get("Content-Disposition"); !strings.HasPrefix(cd, "attachment") {
		t.Fatalf("public download disposition = %q", cd)
	}
	if !strings.Contains(rec.Body.String(), unique) {
		t.Fatalf("public download body = %s", rec.Body.String())
	}
	if pv, uv = viewerSharePVUV(t, s, shareID); pv != 4 || uv != 2 {
		t.Fatalf("download changed PV/UV = %d/%d, want 4/2", pv, uv)
	}

	// HEAD is a probe: original file headers, no body, no viewer, no visit.
	req = artifactReq(http.MethodHead, "http://deck.local/s/"+token, nil)
	req.SetPathValue("token", token)
	rec = serveShareGET(s, req)
	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/markdown") {
		t.Fatalf("HEAD content-type = %q", ct)
	}
	if strings.Contains(rec.Body.String(), "<!doctype html>") {
		t.Fatalf("HEAD served the viewer: %s", rec.Body.String())
	}
	if pv, uv = viewerSharePVUV(t, s, shareID); pv != 4 || uv != 2 {
		t.Fatalf("HEAD changed PV/UV = %d/%d, want 4/2", pv, uv)
	}
}

func TestPublicHTMLShareStaysRaw(t *testing.T) {
	s, _ := boardMCPServer(t)
	createArtifactTestTask(t, s)
	const unique = "PUBLIC-HTML-UNIQUE"
	artifact := publishShareTestArtifact(t, s, "T-1", map[string]any{
		"title": "公开 HTML", "kind": "html", "filename": "public.html",
		"content": "<h1>" + unique + "</h1>",
	})
	id, _ := artifact["id"].(string)
	share := createShareTestLink(t, s, id, 0, http.StatusCreated)
	token := shareTokenFromURL(t, share["url"].(string))

	req := viewerDocumentRequest("http://deck.local/s/" + token)
	req.SetPathValue("token", token)
	rec := serveShareGET(s, req)
	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/html") {
		t.Fatalf("public html content-type = %q", ct)
	}
	if !strings.Contains(rec.Body.String(), unique) {
		t.Fatalf("public html body = %s", rec.Body.String())
	}
	csp := rec.Header().Get("Content-Security-Policy")
	if !strings.Contains(csp, "sandbox") || strings.Contains(csp, "allow-same-origin") {
		t.Fatalf("public html csp = %q", csp)
	}
}

func TestArtifactViewerImageAndBinaryModes(t *testing.T) {
	s, _ := boardMCPServer(t)
	createArtifactTestTask(t, s)
	png := publishShareTestArtifact(t, s, "T-1", map[string]any{
		"title": "截图", "kind": "file", "filename": "shot.png", "content": "\x89PNG\r\n\x1a\n",
	})
	pngID, _ := png["id"].(string)
	req := viewerDocumentRequest("http://deck.local/api/agent-board/artifacts/" + pngID)
	req.SetPathValue("id", pngID)
	body := serveArtifactGET(s, req).Body.String()
	if !strings.Contains(body, `data-mode="image"`) || !strings.Contains(body, `<img`) {
		t.Fatalf("image viewer = %s", body)
	}

	bin := publishShareTestArtifact(t, s, "T-1", map[string]any{
		"title": "归档", "kind": "file", "filename": "bundle.bin", "content": "binary-bytes",
	})
	binID, _ := bin["id"].(string)
	req = viewerDocumentRequest("http://deck.local/api/agent-board/artifacts/" + binID)
	req.SetPathValue("id", binID)
	body = serveArtifactGET(s, req).Body.String()
	if !strings.Contains(body, `data-mode="file"`) || !strings.Contains(body, "下载文件") {
		t.Fatalf("binary viewer = %s", body)
	}
}

func TestArtifactViewerRawURLVersionsOverwrittenFile(t *testing.T) {
	s, _ := boardMCPServer(t)
	createArtifactTestTask(t, s)
	artifact := publishShareTestArtifact(t, s, "T-1", map[string]any{
		"title": "版本缓存", "kind": "markdown", "filename": "version.md", "content": "# v1\n",
	})
	id, _ := artifact["id"].(string)
	storagePath, _ := artifact["storage_path"].(string)
	if storagePath == "" {
		t.Fatalf("artifact has no storage_path: %+v", artifact)
	}
	abs := filepath.Join(s.artifactsRoot(), storagePath)
	url := "http://deck.local/api/agent-board/artifacts/" + id

	openViewer := func() (string, string) {
		t.Helper()
		req := viewerDocumentRequest(url)
		req.SetPathValue("id", id)
		rec := serveArtifactGET(s, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("viewer status = %d body=%s", rec.Code, rec.Body.String())
		}
		body := rec.Body.String()
		return body, viewerRawQuery(t, body)
	}

	// First publish: the raw URL is versioned by the file mtime and the size
	// label shows the on-disk size.
	info, err := os.Stat(abs)
	if err != nil {
		t.Fatal(err)
	}
	body, firstRaw := openViewer()
	if want := "raw=1&v=" + strconv.FormatInt(info.ModTime().Unix(), 10); firstRaw != want {
		t.Fatalf("first raw query = %q, want %q", firstRaw, want)
	}
	if !strings.Contains(body, "<span>5 B</span>") {
		t.Fatalf("first viewer size label is not the file size: %s", body)
	}

	// Overwrite the artifact in place and move the mtime forward. The DB row
	// (size included) stays stale, exactly like a republished file.
	next := []byte(strings.Repeat("x", 2048))
	if err := os.WriteFile(abs, next, 0o644); err != nil {
		t.Fatal(err)
	}
	mtime := time.Now().Add(2 * time.Second)
	if err := os.Chtimes(abs, mtime, mtime); err != nil {
		t.Fatal(err)
	}
	body, secondRaw := openViewer()
	if want := "raw=1&v=" + strconv.FormatInt(mtime.Unix(), 10); secondRaw != want {
		t.Fatalf("raw query after overwrite = %q, want %q", secondRaw, want)
	}
	if secondRaw == firstRaw {
		t.Fatalf("raw query did not change after overwrite: %q", secondRaw)
	}
	if strings.Contains(body, "<span>5 B</span>") || !strings.Contains(body, "<span>2 KB</span>") {
		t.Fatalf("viewer size label did not follow the overwritten file: %s", body)
	}

	// The versioned raw URL is what the viewer's iframe / markdown fetch will
	// request; it must serve the new bytes (the cache entry is bypassed by the
	// changed URL alone).
	req := rawIframeRequest(url + "?" + secondRaw)
	req.SetPathValue("id", id)
	rec := serveArtifactGET(s, req)
	if rec.Code != http.StatusOK || rec.Body.Len() != len(next) {
		t.Fatalf("versioned raw response = %d, %d bytes, want 200, %d", rec.Code, rec.Body.Len(), len(next))
	}
}

func TestArtifactViewerTokenQuerySetsCookie(t *testing.T) {
	s, _ := boardMCPServer(t)
	createArtifactTestTask(t, s)
	s.cfg().GatewayToken = "viewer-secret"
	artifact := publishShareTestArtifact(t, s, "T-1", map[string]any{
		"title": "Token 打开", "kind": "markdown", "filename": "token.md", "content": "# x",
	})
	id, _ := artifact["id"].(string)
	req := viewerDocumentRequest("http://deck.local/api/agent-board/artifacts/" + id + "?token=viewer-secret")
	req.SetPathValue("id", id)
	rec := serveArtifactGET(s, req)
	cookies := rec.Result().Cookies()
	ok := false
	for _, cookie := range cookies {
		if cookie.Name == cookieName && cookie.Value == "viewer-secret" && cookie.HttpOnly {
			ok = true
		}
	}
	if !ok {
		t.Fatalf("viewer token query did not set the gateway cookie: %+v", cookies)
	}
	body := rec.Body.String()
	rawQuery := viewerRawQuery(t, body)
	if !strings.HasPrefix(rawQuery, "raw=1&v=") || !strings.HasSuffix(rawQuery, "&token=viewer-secret") {
		t.Fatalf("viewer raw query did not carry the file version and validated token: %q", rawQuery)
	}

	// A wrong token never sets a cookie (even though this direct handler call
	// bypasses auth; the guard is independent).
	req = viewerDocumentRequest("http://deck.local/api/agent-board/artifacts/" + id + "?token=wrong")
	req.SetPathValue("id", id)
	rec = serveArtifactGET(s, req)
	if len(rec.Result().Cookies()) != 0 {
		t.Fatalf("wrong token set cookies: %+v", rec.Result().Cookies())
	}
	if strings.Contains(rec.Body.String(), "wrong") || !strings.Contains(rec.Body.String(), `data-raw-query="raw=1`) {
		t.Fatalf("wrong token was reflected into the viewer: %s", rec.Body.String())
	}
}

func TestArtifactViewerShareBarUsesExistingAPI(t *testing.T) {
	s, _ := boardMCPServer(t)
	createArtifactTestTask(t, s)
	artifact := publishShareTestArtifact(t, s, "T-1", map[string]any{
		"title": "分享栏", "kind": "markdown", "filename": "share.md", "content": "# x",
	})
	id, _ := artifact["id"].(string)
	// Create a share, then confirm the viewer page carries only the artifact id
	// and the existing share-management endpoints (no bespoke share API).
	createShareTestLink(t, s, id, 1, http.StatusCreated)
	req := viewerDocumentRequest("http://deck.local/api/agent-board/artifacts/" + id)
	req.SetPathValue("id", id)
	body := serveArtifactGET(s, req).Body.String()
	for _, want := range []string{
		"/api/agent-board/shares",
		"/api/agent-board/artifacts/",
		"data-artifact-id=\"" + id + "\"",
		"创建分享",
		"取消分享",
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("share bar missing %q", want)
		}
	}
	// PV/UV and expiry come from the management list response at runtime; the
	// viewer must not mint its own share state. Sanity-check the list shape.
	req = artifactReq(http.MethodGet, "http://deck.local/api/agent-board/shares", nil)
	listRec := httptest.NewRecorder()
	s.handleAgentBoardListShares(listRec, req)
	var out struct {
		Shares []map[string]any `json:"shares"`
	}
	if err := json.Unmarshal(listRec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if len(out.Shares) != 1 || out.Shares[0]["artifact_id"] != id {
		t.Fatalf("share list = %+v", out.Shares)
	}
}

// viewerTaskChip extracts the bound-card chip markup (its href / state) from
// the viewer body. Returns "" when the chip is absent.
func viewerTaskChip(body string) string {
	start := strings.Index(body, `<div class="av-task-row">`)
	if start < 0 {
		return ""
	}
	end := strings.Index(body[start:], "</div>")
	if end < 0 {
		return ""
	}
	return body[start : start+end]
}

func TestArtifactViewerBoundTaskChipAuthenticatedOnly(t *testing.T) {
	s, _ := boardMCPServer(t)
	createArtifactTestTask(t, s)
	artifact := publishShareTestArtifact(t, s, "T-1", map[string]any{
		"title": "绑定卡片测试", "kind": "markdown", "filename": "bound.md", "content": "# x\n",
	})
	id, _ := artifact["id"].(string)
	url := "http://deck.local/api/agent-board/artifacts/" + id

	// Authenticated viewer: chip shows the bound card title + id and links to
	// the SPA board deep link (relative so it survives a reverse-proxy prefix).
	req := viewerDocumentRequest(url)
	req.SetPathValue("id", id)
	body := serveArtifactGET(s, req).Body.String()
	chip := viewerTaskChip(body)
	if chip == "" {
		t.Fatalf("authenticated viewer missing bound-card chip: %s", body)
	}
	for _, want := range []string{
		`id="av-task"`,
		`href="../../../?view=board&amp;task=T-1"`,
		`产物托管`,
		`T-1`,
		`展开卡片 T-1`,
	} {
		if !strings.Contains(chip, want) {
			t.Fatalf("bound-card chip missing %q: %s", want, chip)
		}
	}

	// A validated ?token= is carried onto the deep link so a cookie-less
	// viewer can still land logged in.
	s.cfg().GatewayToken = "viewer-secret"
	req = viewerDocumentRequest(url + "?token=viewer-secret")
	req.SetPathValue("id", id)
	body = serveArtifactGET(s, req).Body.String()
	chip = viewerTaskChip(body)
	if !strings.Contains(chip, `href="../../../?view=board&amp;task=T-1&amp;token=viewer-secret"`) {
		t.Fatalf("bound-card chip did not carry validated token: %s", chip)
	}
	s.cfg().GatewayToken = ""

	// Public share page: the same artifact's /s/ viewer must never leak the
	// task id, title, or link (only the content renders).
	share := createShareTestLink(t, s, id, 0, http.StatusCreated)
	token := shareTokenFromURL(t, share["url"].(string))
	req = viewerDocumentRequest("http://deck.local/s/" + token)
	req.SetPathValue("token", token)
	publicBody := serveShareGET(s, req).Body.String()
	if viewerTaskChip(publicBody) != "" || strings.Contains(publicBody, `id="av-task"`) {
		t.Fatalf("public share viewer leaked the bound-card chip: %s", publicBody)
	}
	for _, forbidden := range []string{"T-1", "产物托管", "view=board"} {
		if strings.Contains(publicBody, forbidden) {
			t.Fatalf("public share viewer leaked %q", forbidden)
		}
	}
}

func TestArtifactViewerBoundTaskChipDegradesGracefully(t *testing.T) {
	s, _ := boardMCPServer(t)
	createArtifactTestTask(t, s)

	// An artifact whose task row is gone (legacy / orphaned DB row, e.g. a
	// card deleted out from under the artifact) must render without the chip.
	artifact := publishShareTestArtifact(t, s, "T-1", map[string]any{
		"title": "孤儿产物", "kind": "markdown", "filename": "orphan.md", "content": "# x\n",
	})
	id, _ := artifact["id"].(string)
	// Remove the task row on a separate connection (its FK pragma is off by
	// default) so the artifact record is left pointing at a missing card —
	// exactly what an old DB or a hand-edited board can contain.
	db, err := sql.Open("sqlite", s.boardDB.Path()+"?_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`PRAGMA foreign_keys=OFF`); err != nil {
		db.Close()
		t.Fatal(err)
	}
	if _, err := db.Exec(`DELETE FROM tasks WHERE id=?`, "T-1"); err != nil {
		db.Close()
		t.Fatal(err)
	}
	db.Close()
	req := viewerDocumentRequest("http://deck.local/api/agent-board/artifacts/" + id)
	req.SetPathValue("id", id)
	rec := serveArtifactGET(s, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("orphan viewer status = %d: %s", rec.Code, rec.Body.String())
	}
	if viewerTaskChip(rec.Body.String()) != "" || strings.Contains(rec.Body.String(), `id="av-task"`) {
		t.Fatalf("orphan artifact rendered a bound-card chip: %s", rec.Body.String())
	}

	// Archived card: show the association but as a non-link (the board hides
	// archived cards, so the deep link would only toast).
	if _, err := s.boardDB.CreateTask(map[string]any{"id": "T-2", "title": "已归档卡片"}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.boardDB.UpdateTask("T-2", map[string]any{"archived": true}); err != nil {
		t.Fatal(err)
	}
	artifact2 := publishShareTestArtifact(t, s, "T-2", map[string]any{
		"title": "归档产物", "kind": "markdown", "filename": "arch.md", "content": "# y\n",
	})
	id2, _ := artifact2["id"].(string)
	req = viewerDocumentRequest("http://deck.local/api/agent-board/artifacts/" + id2)
	req.SetPathValue("id", id2)
	body := serveArtifactGET(s, req).Body.String()
	chip := viewerTaskChip(body)
	if chip == "" {
		t.Fatalf("archived-card viewer missing chip: %s", body)
	}
	if strings.Contains(chip, "<a ") || strings.Contains(chip, "href=") {
		t.Fatalf("archived card chip must not be a link: %s", chip)
	}
	if !strings.Contains(chip, "已归档卡片") || !strings.Contains(chip, "T-2") {
		t.Fatalf("archived card chip missing title/id: %s", chip)
	}
}

// viewerCardPanel extracts the bound-card panel markup (<aside id="av-card">)
// from the authenticated viewer body. Returns "" when the panel is absent.
func viewerCardPanel(body string) string {
	start := strings.Index(body, `<aside class="av-card hidden" id="av-card"`)
	if start < 0 {
		return ""
	}
	end := strings.Index(body[start:], "</aside>")
	if end < 0 {
		return ""
	}
	return body[start : start+end]
}

func TestArtifactViewerBoundCardPanelAuthenticatedOnly(t *testing.T) {
	s, _ := boardMCPServer(t)
	createArtifactTestTask(t, s)
	artifact := publishShareTestArtifact(t, s, "T-1", map[string]any{
		"title": "绑定卡片面板", "kind": "markdown", "filename": "panel.md", "content": "# x\n",
	})
	id, _ := artifact["id"].(string)
	url := "http://deck.local/api/agent-board/artifacts/" + id

	// Authenticated viewer carries the expandable card panel (details, timeline
	// and the send-to-main/worker composer) hooked to the chip.
	req := viewerDocumentRequest(url)
	req.SetPathValue("id", id)
	body := serveArtifactGET(s, req).Body.String()
	panel := viewerCardPanel(body)
	if panel == "" {
		t.Fatalf("authenticated viewer missing bound-card panel: %s", body)
	}
	for _, want := range []string{
		`id="av-card"`,
		`data-task-id="T-1"`,
		`id="avc-timeline"`,
		`id="avc-input"`,
		`id="avc-send"`,
		`id="avc-recipient"`,
		`id="avc-open-board"`,
		`href="../../../?view=board&amp;task=T-1"`,
		`href="/card-panel.css"`,
		`src="/card-panel.js"`,
		`产物托管`,
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("viewer missing %q", want)
		}
	}
	// The panel script is only shipped to the authenticated viewer; it reuses
	// the same task/session/message endpoints as the SPA board drawer.
	for _, want := range []string{
		"/api/agent-board/tasks/",
		"/api/sessions?lite=1",
		"/api/sessions/",
		"board_task_id",
		"来自产物查看页",
		"av-card-open",
		"window.CardPanel",
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("authenticated viewer script missing %q", want)
		}
	}
	// The chip must stay a link to the board deep link (middle-click/new tab)
	// and opt into the panel with aria-controls/aria-expanded.
	chip := viewerTaskChip(body)
	if !strings.Contains(chip, `aria-controls="av-card"`) || !strings.Contains(chip, `aria-expanded="false"`) {
		t.Fatalf("chip is not wired to the panel: %s", chip)
	}

	// Public share page: no panel markup, no panel script, no task metadata.
	share := createShareTestLink(t, s, id, 0, http.StatusCreated)
	token := shareTokenFromURL(t, share["url"].(string))
	req = viewerDocumentRequest("http://deck.local/s/" + token)
	req.SetPathValue("token", token)
	publicBody := serveShareGET(s, req).Body.String()
	if viewerCardPanel(publicBody) != "" || strings.Contains(publicBody, `id="av-card"`) {
		t.Fatalf("public share viewer leaked the card panel: %s", publicBody)
	}
	for _, forbidden := range []string{
		"avc-timeline", "avc-input", "avc-send", "/api/agent-board/tasks/",
		"/api/sessions?lite=1", "来自产物查看页", "T-1", "产物托管", "view=board",
		"card-panel.css", "card-panel.js",
	} {
		if strings.Contains(publicBody, forbidden) {
			t.Fatalf("public share viewer leaked %q", forbidden)
		}
	}
}

func TestArtifactViewerCardPanelCarriesArtifactContext(t *testing.T) {
	s, _ := boardMCPServer(t)
	createArtifactTestTask(t, s)
	artifact := publishShareTestArtifact(t, s, "T-1", map[string]any{
		"title": "多产物验收 A", "kind": "markdown", "filename": "report-a.md", "content": "# A\n",
	})
	id, _ := artifact["id"].(string)
	url := "http://deck.local/api/agent-board/artifacts/" + id

	// Viewer opened with ?token=: the card panel must carry the current
	// artifact's metadata for the message context, but its artifact link must
	// never include the query token.
	s.cfg().GatewayToken = "viewer-secret"
	req := viewerDocumentRequest(url + "?token=viewer-secret")
	req.SetPathValue("id", id)
	body := serveArtifactGET(s, req).Body.String()
	s.cfg().GatewayToken = ""

	panel := viewerCardPanel(body)
	if panel == "" {
		t.Fatalf("authenticated viewer missing bound-card panel: %s", body)
	}
	for _, want := range []string{
		`data-artifact-id="` + id + `"`,
		`data-artifact-title="多产物验收 A"`,
		`data-artifact-kind="Markdown"`,
		`data-artifact-filename="report-a.md"`,
		`data-artifact-size="4 B"`,
		`data-artifact-url="http://deck.local/api/agent-board/artifacts/` + id + `"`,
	} {
		if !strings.Contains(panel, want) {
			t.Fatalf("viewer card panel missing %q: %s", want, panel)
		}
	}
	if strings.Contains(panel, `data-artifact-url="http://deck.local/api/agent-board/artifacts/`+id+`?token=`) {
		t.Fatalf("viewer card panel artifact context link leaked token: %s", panel)
	}
	for _, want := range []string{"artifactContext", "产物 ID:", "产物类型:", "产物链接:"} {
		if !strings.Contains(body, want) {
			t.Fatalf("authenticated viewer script missing %q", want)
		}
	}

	// Public share page: no card panel, no artifact context metadata/script.
	share := createShareTestLink(t, s, id, 0, http.StatusCreated)
	token := shareTokenFromURL(t, share["url"].(string))
	req = viewerDocumentRequest("http://deck.local/s/" + token)
	req.SetPathValue("token", token)
	publicBody := serveShareGET(s, req).Body.String()
	for _, forbidden := range []string{"data-artifact-url", `data-artifact-title="多产物验收 A"`, "artifactContext", "产物 ID:"} {
		if strings.Contains(publicBody, forbidden) {
			t.Fatalf("public share viewer leaked %q", forbidden)
		}
	}
}

func TestArtifactViewerBoundCardPanelHiddenForArchivedAndOrphan(t *testing.T) {
	s, _ := boardMCPServer(t)
	createArtifactTestTask(t, s)

	// Archived card: chip is a non-link; the panel must not render either.
	if _, err := s.boardDB.CreateTask(map[string]any{"id": "T-2", "title": "归档卡片"}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.boardDB.UpdateTask("T-2", map[string]any{"archived": true}); err != nil {
		t.Fatal(err)
	}
	artifact := publishShareTestArtifact(t, s, "T-2", map[string]any{
		"title": "归档产物", "kind": "markdown", "filename": "arch.md", "content": "# y\n",
	})
	id, _ := artifact["id"].(string)
	req := viewerDocumentRequest("http://deck.local/api/agent-board/artifacts/" + id)
	req.SetPathValue("id", id)
	body := serveArtifactGET(s, req).Body.String()
	if viewerCardPanel(body) != "" || strings.Contains(body, `id="av-card"`) {
		t.Fatalf("archived card rendered the panel: %s", body)
	}
	if strings.Contains(body, `id="avc-input"`) {
		t.Fatalf("archived card rendered the composer: %s", body)
	}

	// Orphan artifact (no task row): neither chip nor panel.
	artifact2 := publishShareTestArtifact(t, s, "T-1", map[string]any{
		"title": "孤儿产物", "kind": "markdown", "filename": "orphan.md", "content": "# x\n",
	})
	id2, _ := artifact2["id"].(string)
	db, err := sql.Open("sqlite", s.boardDB.Path()+"?_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`PRAGMA foreign_keys=OFF`); err != nil {
		db.Close()
		t.Fatal(err)
	}
	if _, err := db.Exec(`DELETE FROM tasks WHERE id=?`, "T-1"); err != nil {
		db.Close()
		t.Fatal(err)
	}
	db.Close()
	req = viewerDocumentRequest("http://deck.local/api/agent-board/artifacts/" + id2)
	req.SetPathValue("id", id2)
	body = serveArtifactGET(s, req).Body.String()
	if viewerCardPanel(body) != "" || strings.Contains(body, `id="av-card"`) {
		t.Fatalf("orphan artifact rendered the panel: %s", body)
	}
}
