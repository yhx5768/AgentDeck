package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"

	"cc-webui/internal/config"
	"cc-webui/internal/runner"
	"cc-webui/internal/store"
)

func appendHistoryFixture(t *testing.T, st *store.Store, sid string) {
	t.Helper()
	events := []struct {
		kind string
		data any
	}{
		{"user", map[string]string{"text": "请把历史压缩索引做好，然后部署到生产。"}},
		{"stream", map[string]any{"type": "assistant", "message": map[string]any{
			"role": "assistant",
			"content": []any{
				map[string]any{"type": "thinking", "thinking": "SECRET_REASONING"},
				map[string]any{"type": "text", "text": "我先运行测试，再整理部署步骤。"},
				map[string]any{"type": "tool_use", "name": "Bash", "input": map[string]any{
					"command": "go test ./...", "description": "运行全量测试",
				}},
			},
		}}},
		{"stream", map[string]any{"type": "user", "message": map[string]any{
			"role": "user",
			"content": []any{
				map[string]any{"type": "tool_result", "content": "SECRET_TOOL_OUTPUT"},
			},
		}}},
		{"user", map[string]string{"text": "部署完成了吗？"}},
		{"stream", map[string]any{"type": "assistant", "message": map[string]any{
			"role":    "assistant",
			"content": []any{map[string]any{"type": "text", "text": "部署完成，索引已经就绪。"}},
		}}},
	}
	for _, e := range events {
		if _, err := st.AppendEvent(sid, e.kind, e.data); err != nil {
			t.Fatal(err)
		}
	}
}

func TestHistorySearchEndpoint(t *testing.T) {
	s, st := boardMCPServer(t)
	appendHistoryFixture(t, st, "main")

	get := func(query string) map[string]any {
		req := httptest.NewRequest(http.MethodGet, "/api/history-search?"+query, nil)
		w := httptest.NewRecorder()
		s.handleHistorySearch(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("status %d: %s", w.Code, w.Body.String())
		}
		var out map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
			t.Fatalf("decode: %v", err)
		}
		return out
	}

	out := get("q=" + url.QueryEscape("历史压缩") + "&session=main&wait=1")
	hits, _ := out["hits"].([]any)
	if len(hits) != 1 {
		t.Fatalf("hits = %d: %s", len(hits), out)
	}
	hit := hits[0].(map[string]any)
	if hit["role"] != "user" || !strings.Contains(hit["snippet"].(string), "<mark>") || !strings.Contains(hit["snippet"].(string), "历史") {
		t.Fatalf("hit = %+v", hit)
	}
	if out["indexing"] == true {
		t.Fatalf("first wait=1 search must be fully indexed: %s", out)
	}

	// Tool names and command summaries are indexed; thinking and tool output
	// are not.
	out = get("q=" + url.QueryEscape("Bash") + "&session=main&role=tool&wait=1")
	hits, _ = out["hits"].([]any)
	if len(hits) != 1 || hits[0].(map[string]any)["tool"] != "Bash" {
		t.Fatalf("tool hit = %+v", out)
	}
	if !strings.Contains(hits[0].(map[string]any)["snippet"].(string), "go test") {
		t.Fatalf("tool snippet = %+v", hits[0])
	}
	for _, secret := range []string{"SECRET_REASONING", "SECRET_TOOL_OUTPUT"} {
		out = get("q=" + url.QueryEscape(secret) + "&session=main&wait=1")
		if hits, _ := out["hits"].([]any); len(hits) != 0 {
			t.Fatalf("index leaked %s: %+v", secret, hits)
		}
	}

	// Two-char Chinese query (a substring, not a token).
	out = get("q=" + url.QueryEscape("部署") + "&session=main&wait=1")
	if hits, _ := out["hits"].([]any); len(hits) != 4 {
		t.Fatalf("部署 hits = %d: %+v", len(hits), out)
	}

	// Unknown role is a 400, not a silently empty result.
	req := httptest.NewRequest(http.MethodGet, "/api/history-search?q=x&role=robot", nil)
	w := httptest.NewRecorder()
	s.handleHistorySearch(w, req)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("unknown role status = %d", w.Code)
	}

	// A query made only of punctuation has no searchable terms → 400, not 500.
	req = httptest.NewRequest(http.MethodGet, "/api/history-search?q=%21%21%21&session=main&wait=1", nil)
	w = httptest.NewRecorder()
	s.handleHistorySearch(w, req)
	if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "no searchable terms") {
		t.Fatalf("punctuation-only status = %d: %s", w.Code, w.Body.String())
	}

	// Status endpoint reports the index footprint.
	req = httptest.NewRequest(http.MethodGet, "/api/history-index/status", nil)
	w = httptest.NewRecorder()
	s.handleHistoryIndexStatus(w, req)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"ok":true`) {
		t.Fatalf("status = %d: %s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), `"size_bytes"`) || !strings.Contains(w.Body.String(), `"last_query_ms"`) {
		t.Fatalf("status missing metrics: %s", w.Body.String())
	}
}

func TestHistorySearchIsIncremental(t *testing.T) {
	s, st := boardMCPServer(t)
	appendHistoryFixture(t, st, "main")
	if _, err := s.handleSearchSessionHistory(map[string]any{
		"query": "索引", "session_id": "main", "limit": float64(10),
	}); err != nil {
		t.Fatal(err)
	}
	idx, err := s.historyIndexStore()
	if err != nil {
		t.Fatal(err)
	}
	before, ok, _ := idx.Session("main")
	if !ok || before.Docs == 0 {
		t.Fatalf("index before = %+v ok=%v", before, ok)
	}
	// Appending an event changes the event-log fingerprint → rebuild, and the
	// new row becomes searchable.
	if _, err := st.AppendEvent("main", "user", map[string]string{"text": "增量索引验证：新的内容"}); err != nil {
		t.Fatal(err)
	}
	out, err := s.handleSearchSessionHistory(map[string]any{
		"query": "增量索引", "session_id": "main", "limit": float64(10),
	})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, `"event_index": 5`) {
		t.Fatalf("new content not indexed: %s", out)
	}
	after, ok, _ := idx.Session("main")
	if !ok || after.Docs <= before.Docs || after.Fingerprint == before.Fingerprint {
		t.Fatalf("index did not rebuild: before=%+v after=%+v", before, after)
	}
}

func TestSearchSessionHistoryMCPToolTaskID(t *testing.T) {
	s, st := boardMCPServer(t)
	appendHistoryFixture(t, st, "worker")
	if _, err := s.boardDB.CreateTask(map[string]any{
		"id": "T-1", "title": "索引验证", "session": "worker",
	}); err != nil {
		t.Fatal(err)
	}
	out, err := s.agentdeckToolCall("main", "search_session_history", map[string]any{
		"query": "部署", "task_id": "T-1", "role": "assistant", "limit": float64(5),
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"task_id": "T-1"`, `"session_id": "worker"`, `"round": 2`, `"role": "assistant"`} {
		if !strings.Contains(out, want) {
			t.Fatalf("tool output missing %q:\n%s", want, out)
		}
	}
	// A worker session is indexed on demand even though only main agents are
	// auto-indexed.
	if !strings.Contains(out, `"docs"`) || !strings.Contains(out, `"snippet"`) {
		t.Fatalf("tool output missing index metadata:\n%s", out)
	}
}

func TestSearchSessionHistoryMCPToolUnknownTask(t *testing.T) {
	s, _ := boardMCPServer(t)
	_, err := s.agentdeckToolCall("main", "search_session_history", map[string]any{
		"query": "x", "task_id": "T-404",
	})
	if err == nil {
		t.Fatal("unknown task must error")
	}
}

func TestHistoryDocsProjection(t *testing.T) {
	s, st := boardMCPServer(t)
	appendHistoryFixture(t, st, "main")
	merged, err := s.replayEvents(st.Get("main"))
	if err != nil {
		t.Fatal(err)
	}
	docs := historyDocs(st.Get("main"), merged)
	roles := map[string]int{}
	var toolText string
	for _, d := range docs {
		roles[d.Role]++
		if d.Role == "tool" {
			toolText = d.Text
		}
	}
	if roles["user"] != 2 || roles["assistant"] != 2 || roles["tool"] != 1 {
		t.Fatalf("roles = %+v", roles)
	}
	if !strings.Contains(toolText, "Bash") || !strings.Contains(toolText, "go test") {
		t.Fatalf("tool text = %q", toolText)
	}
	// User prompts start rounds; the tool call and assistant text belong to
	// the round of the prompt before them.
	rounds := map[int]int{}
	for _, d := range docs {
		rounds[d.Round]++
	}
	if rounds[1] != 3 || rounds[2] != 2 {
		t.Fatalf("rounds = %+v", rounds)
	}
}

// roundsTestServer builds a stored-only session marked MainAgent with `users`
// user prompts separated by one assistant event each.
func roundsTestServer(t *testing.T, users int, hotRounds int) (*Server, string) {
	t.Helper()
	dir := t.TempDir()
	cfg := &config.Config{
		DataDir:   dir,
		CLIs:      []config.CLI{{Name: "claude", Kind: config.KindClaude, Path: filepath.Join(dir, "no-such-claude")}},
		Providers: []config.Provider{{Name: "gw", Kind: config.KindClaude, Models: []config.Model{{Name: "m1"}}}},
		MainAgent: &config.MainAgentConfig{HistoryRounds: hotRounds},
	}
	cm := config.NewManager(filepath.Join(dir, "config.yaml"), cfg)
	st, err := store.Open(filepath.Join(dir, "data"))
	if err != nil {
		t.Fatal(err)
	}
	s := &Server{cm: cm, st: st, mgr: runner.NewManager(cm, st), replayCache: map[string]*replayCacheEntry{}}
	sess := &store.Session{ID: "s1", Name: "main", MainAgent: true, CLI: "claude", Provider: "gw", Cwd: dir}
	if err := st.Upsert(sess, nil); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < users; i++ {
		if _, err := st.AppendEvent("s1", "user", map[string]string{"text": fmt.Sprintf("第 %d 轮", i)}); err != nil {
			t.Fatal(err)
		}
		if _, err := st.AppendEvent("s1", "stream", map[string]any{"type": "assistant", "message": map[string]any{
			"role": "assistant", "content": []any{map[string]any{"type": "text", "text": fmt.Sprintf("回答 %d", i)}},
		}}); err != nil {
			t.Fatal(err)
		}
	}
	return s, "s1"
}

func TestMainAgentReplayUsesRoundWindow(t *testing.T) {
	s, id := roundsTestServer(t, 6, 2)
	frames := sseFrames(t, handleEventsStream(t, s, id, false).Body.Bytes())
	// 6 rounds = 12 events; the last 2 rounds start at event 8, so 4 events +
	// replay_end.
	if len(frames) != 5 {
		t.Fatalf("frames = %d, want 5", len(frames))
	}
	var end struct {
		Kind string `json:"kind"`
		Data struct {
			Start     int `json:"start"`
			Total     int `json:"total"`
			HotRounds int `json:"hot_rounds"`
		} `json:"data"`
	}
	if err := json.Unmarshal(frames[len(frames)-1], &end); err != nil {
		t.Fatal(err)
	}
	if end.Data.Start != 8 || end.Data.Total != 12 || end.Data.HotRounds != 2 {
		t.Fatalf("replay_end = %+v, want start=8 total=12 hot_rounds=2", end.Data)
	}
}

func TestMainAgentReplayRoundWindowDisabled(t *testing.T) {
	s, id := roundsTestServer(t, 6, -1)
	frames := sseFrames(t, handleEventsStream(t, s, id, false).Body.Bytes())
	// Negative = no cap: ordinary tail window (50) covers the whole 12-event
	// session, and hot_rounds stays 0.
	if len(frames) != 13 {
		t.Fatalf("frames = %d, want 13", len(frames))
	}
	var end struct {
		Data struct {
			HotRounds int `json:"hot_rounds"`
		} `json:"data"`
	}
	_ = json.Unmarshal(frames[len(frames)-1], &end)
	if end.Data.HotRounds != 0 {
		t.Fatalf("hot_rounds = %d, want 0", end.Data.HotRounds)
	}
}
