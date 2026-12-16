package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"cc-webui/internal/claudehist"
	"cc-webui/internal/config"
	"cc-webui/internal/runner"
	"cc-webui/internal/store"
)

func switchTestServer(t *testing.T) (*Server, *store.Store, string) {
	t.Helper()
	dir := t.TempDir()
	cfg := &config.Config{
		DataDir: dir,
		CLIs: []config.CLI{
			{Name: "claude", Kind: config.KindClaude, Path: filepath.Join(dir, "no-claude")},
			{Name: "codex", Kind: config.KindCodex, Path: filepath.Join(dir, "no-codex")},
		},
		Providers: []config.Provider{
			{Name: "gw-a", Kind: config.KindClaude, Models: []config.Model{{Name: "m1"}, {Name: "m2"}}},
			{Name: "gw-b", Kind: config.KindClaude, Models: []config.Model{{Name: "mb"}}},
			{Name: "codex-p", Kind: config.KindCodex, Models: []config.Model{{Name: "cx-model"}}},
		},
	}
	cm := config.NewManager(filepath.Join(dir, "config.yaml"), cfg)
	st, err := store.Open(filepath.Join(dir, "data"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	s := &Server{cm: cm, st: st, mgr: runner.NewManager(cm, st), replayCache: map[string]*replayCacheEntry{}}
	return s, st, dir
}

func seedSwitchSession(t *testing.T, st *store.Store, id, cwd string) *store.Session {
	t.Helper()
	now := time.Now()
	sess := &store.Session{
		ID: id, Name: id, CLI: "claude", Provider: "gw-a", ModelOverride: "m1",
		EffortOverride: "low", PermissionMode: "bypassPermissions", Cwd: cwd,
		CreatedAt: now, UpdatedAt: now,
		Segments: []store.SessionSegment{{
			Engine: config.KindClaude, CLI: "claude", Provider: "gw-a", Model: "m1",
			Effort: "low", PermissionMode: "bypassPermissions", Cwd: cwd,
			StartedAt: now, Materialized: true,
		}},
	}
	if err := st.Upsert(sess, nil); err != nil {
		t.Fatal(err)
	}
	if err := st.Upsert(sess, store.WithClaudeSID("claude-sid-"+id)); err != nil {
		t.Fatal(err)
	}
	if _, err := st.AppendEvent(id, "user", map[string]any{"text": "hi"}); err != nil {
		t.Fatal(err)
	}
	if err := st.AppendCanonicalEvents(id, []*store.Event{{
		Kind: "stream",
		Ts:   time.Now(),
		Data: json.RawMessage(`{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"hello"}]}}`),
	}}); err != nil {
		t.Fatal(err)
	}
	return st.Get(id)
}

func callJSONWithID(t *testing.T, s *Server, method, id string, body any, fn http.HandlerFunc) *httptest.ResponseRecorder {
	t.Helper()
	var raw []byte
	if body != nil {
		var err error
		raw, err = json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
	}
	req := httptest.NewRequest(method, "/api/sessions/"+id+"/switch-engine", bytes.NewReader(raw))
	req.SetPathValue("id", id)
	w := httptest.NewRecorder()
	fn(w, req)
	return w
}

func decodeSwitchResp(t *testing.T, w *httptest.ResponseRecorder) (map[string]any, map[string]any) {
	t.Helper()
	var out map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode response %q: %v", w.Body.String(), err)
	}
	sess, _ := out["session"].(map[string]any)
	ev, _ := out["event"].(map[string]any)
	if sess == nil || ev == nil {
		t.Fatalf("response missing session/event: %v", out)
	}
	return sess, ev
}

func TestSwitchEngineAndRollbackRestoreNativeSession(t *testing.T) {
	s, st, dir := switchTestServer(t)
	sess := seedSwitchSession(t, st, "sess1", dir)

	w := callJSONWithID(t, s, http.MethodPost, "sess1", map[string]any{
		"cli": "codex", "provider": "codex-p", "model": "cx-model", "effort": "", "permission_mode": "",
	}, s.handleSwitchEngine)
	if w.Code != http.StatusOK {
		t.Fatalf("switch code = %d body=%s", w.Code, w.Body.String())
	}
	sessResp, ev := decodeSwitchResp(t, w)
	if sessResp["cli"] != "codex" || sessResp["provider"] != "codex-p" {
		t.Fatalf("switch response session = %v", sessResp)
	}
	if sid, _ := sessResp["claude_session_id"].(string); sid != "" {
		t.Fatalf("switch must clear native id, got %q", sid)
	}
	evData, _ := ev["data"].(map[string]any)
	swID, _ := evData["id"].(string)
	if evData["action"] != "switch" || evData["rollbackable"] != true || swID == "" {
		t.Fatalf("switch event data = %v", evData)
	}
	cur := st.Get("sess1")
	if cur.CLI != "codex" || cur.Provider != "codex-p" || cur.ModelOverride != "cx-model" ||
		cur.ClaudeSessionID != "" || len(cur.Segments) != 2 {
		t.Fatalf("after switch session = %+v", cur)
	}
	if cur.Segments[0].NativeSessionID != "claude-sid-sess1" || cur.Segments[1].NativeSessionID != "" ||
		cur.Segments[1].SwitchID != swID || cur.Segments[1].Engine != config.KindCodex {
		t.Fatalf("segments = %+v", cur.Segments)
	}
	hSID, handoff, ok, err := st.PeekHandoff("sess1")
	if err != nil || !ok || hSID != swID {
		t.Fatalf("handoff = %q %v %v", hSID, ok, err)
	}
	if !strings.Contains(handoff, "hi") || !strings.Contains(handoff, "hello") {
		t.Fatalf("handoff text = %q", handoff)
	}
	if events, _ := st.Events("sess1"); len(events) == 0 || events[len(events)-1].Kind != "switch" {
		t.Fatalf("control events missing switch: %+v", events)
	}

	// One-shot rollback restores the previous config AND native session id.
	w = callJSONWithID(t, s, http.MethodPost, "sess1", map[string]any{"switch_id": swID}, s.handleSwitchEngineRollback)
	if w.Code != http.StatusOK {
		t.Fatalf("rollback code = %d body=%s", w.Code, w.Body.String())
	}
	sessResp, ev = decodeSwitchResp(t, w)
	if sessResp["cli"] != "claude" || sessResp["provider"] != "gw-a" {
		t.Fatalf("rollback response session = %v", sessResp)
	}
	if sid, _ := sessResp["claude_session_id"].(string); sid != "claude-sid-sess1" {
		t.Fatalf("rollback must restore native id, got %q", sid)
	}
	if sessResp["switch_back_used"] != true {
		t.Fatalf("switch_back_used = %v", sessResp["switch_back_used"])
	}
	evData, _ = ev["data"].(map[string]any)
	if evData["action"] != "rollback" || evData["rollbackable"] != false {
		t.Fatalf("rollback event data = %v", evData)
	}
	cur = st.Get("sess1")
	if cur.CLI != "claude" || cur.Provider != "gw-a" || cur.ModelOverride != "m1" ||
		cur.ClaudeSessionID != "claude-sid-sess1" || len(cur.Segments) != 1 ||
		!cur.SwitchBackUsed || !cur.Segments[0].Materialized {
		t.Fatalf("after rollback session = %+v", cur)
	}
	if cur.Segments[0].NativeSessionID != "claude-sid-sess1" || cur.Segments[0].EndedAt != nil {
		t.Fatalf("previous segment not restored: %+v", cur.Segments[0])
	}
	if _, _, ok, _ := st.PeekHandoff("sess1"); ok {
		t.Fatal("rollback must clear pending handoff")
	}
	_ = sess

	// Once used, later switches are not rollbackable.
	w = callJSONWithID(t, s, http.MethodPost, "sess1", map[string]any{
		"cli": "codex", "provider": "codex-p", "model": "cx-model",
	}, s.handleSwitchEngine)
	if w.Code != http.StatusOK {
		t.Fatalf("second switch code = %d body=%s", w.Code, w.Body.String())
	}
	_, ev = decodeSwitchResp(t, w)
	evData, _ = ev["data"].(map[string]any)
	swID2, _ := evData["id"].(string)
	if evData["rollbackable"] != false {
		t.Fatalf("second switch should not be rollbackable: %v", evData)
	}
	w = callJSONWithID(t, s, http.MethodPost, "sess1", map[string]any{"switch_id": swID2}, s.handleSwitchEngineRollback)
	if w.Code != http.StatusConflict {
		t.Fatalf("second rollback code = %d, want 409 (%s)", w.Code, w.Body.String())
	}
}

func TestSwitchRollbackRejectedAfterUserQueryAndMissingProvider(t *testing.T) {
	s, st, dir := switchTestServer(t)
	seedSwitchSession(t, st, "sess2", dir)

	// Provider is mandatory on cross-engine switches (no implicit first pick).
	w := callJSONWithID(t, s, http.MethodPost, "sess2", map[string]any{"cli": "codex"}, s.handleSwitchEngine)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("missing provider code = %d, want 400", w.Code)
	}

	w = callJSONWithID(t, s, http.MethodPost, "sess2", map[string]any{
		"cli": "codex", "provider": "codex-p", "model": "cx-model",
	}, s.handleSwitchEngine)
	if w.Code != http.StatusOK {
		t.Fatalf("switch code = %d body=%s", w.Code, w.Body.String())
	}
	_, ev := decodeSwitchResp(t, w)
	evData, _ := ev["data"].(map[string]any)
	swID, _ := evData["id"].(string)

	// A user query in the new segment locks the divider rollback.
	if _, err := st.AppendEvent("sess2", "user", map[string]any{"text": "aaa"}); err != nil {
		t.Fatal(err)
	}
	if err := st.AppendCanonicalEvents("sess2", []*store.Event{{
		Kind: "stream", Ts: time.Now().Add(time.Second),
		Data: json.RawMessage(`{"type":"assistant","message":{"role":"assistant","content":[]}}`),
	}}); err != nil {
		t.Fatal(err)
	}
	w = callJSONWithID(t, s, http.MethodPost, "sess2", map[string]any{"switch_id": swID}, s.handleSwitchEngineRollback)
	if w.Code != http.StatusConflict {
		t.Fatalf("rollback after query code = %d, want 409 (%s)", w.Code, w.Body.String())
	}
	cur := st.Get("sess2")
	if cur.CLI != "codex" || len(cur.Segments) != 2 {
		t.Fatalf("failed rollback mutated session: %+v", cur)
	}

	// PATCH must refuse cross-engine changes.
	w = callJSONWithID(t, s, http.MethodPatch, "sess2", map[string]any{"cli": "claude", "provider": "gw-a"}, s.handlePatchSession)
	if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "switch-engine") {
		t.Fatalf("cross-engine PATCH code=%d body=%s", w.Code, w.Body.String())
	}
}

func TestSwitchInitializesLegacyMaterializedHistoryAndHandoff(t *testing.T) {
	root := t.TempDir()
	t.Setenv("HOME", root)
	dir := t.TempDir()
	cfg := &config.Config{
		DataDir: dir,
		CLIs: []config.CLI{
			{Name: "claude", Kind: config.KindClaude, Path: filepath.Join(dir, "no-claude")},
			{Name: "codex", Kind: config.KindCodex, Path: filepath.Join(dir, "no-codex")},
		},
		Providers: []config.Provider{
			{Name: "gw-a", Kind: config.KindClaude, Models: []config.Model{{Name: "m1"}}},
			{Name: "codex-p", Kind: config.KindCodex, Models: []config.Model{{Name: "cx-model"}}},
		},
	}
	cm := config.NewManager(filepath.Join(dir, "config.yaml"), cfg)
	st, err := store.Open(filepath.Join(dir, "data"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	s := &Server{cm: cm, st: st, mgr: runner.NewManager(cm, st), replayCache: map[string]*replayCacheEntry{}}

	now := time.Now()
	sess := &store.Session{
		ID: "legacy", Name: "legacy", CLI: "claude", Provider: "gw-a", Cwd: dir,
		ClaudeSessionID: "legacy-sid", CreatedAt: now, UpdatedAt: now,
	}
	if err := st.Upsert(sess, nil); err != nil {
		t.Fatal(err)
	}
	path := claudehist.HistoryPath(dir, "legacy-sid")
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	writeLines(t, path, cacheUserLine("legacy hi"), cacheAssistantLine("a-legacy", "legacy ans"))

	evs, err := s.replayEvents(sess)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, e := range evs {
		if strings.Contains(string(e.Data), "legacy ans") {
			found = true
		}
	}
	if !found {
		t.Fatalf("replay missing materialized assistant: %v", eventTexts(evs))
	}
	cur := st.Get("legacy")
	if len(cur.Segments) != 1 || !cur.Segments[0].Materialized {
		t.Fatalf("legacy segments = %+v", cur.Segments)
	}
	canon, _ := st.CanonicalEvents("legacy")
	if len(canon) == 0 {
		t.Fatal("canonical events were not materialized")
	}
	// Replay again must not duplicate canonical events.
	_, _ = s.replayEvents(cur)
	canon2, _ := st.CanonicalEvents("legacy")
	if len(canon2) != len(canon) {
		t.Fatalf("canonical duplicated: %d -> %d", len(canon), len(canon2))
	}

	w := callJSONWithID(t, s, http.MethodPost, "legacy", map[string]any{
		"cli": "codex", "provider": "codex-p", "model": "cx-model",
	}, s.handleSwitchEngine)
	if w.Code != http.StatusOK {
		t.Fatalf("legacy switch code = %d body=%s", w.Code, w.Body.String())
	}
	_, handoff, ok, _ := st.PeekHandoff("legacy")
	if !ok || !strings.Contains(handoff, "legacy ans") {
		t.Fatalf("legacy handoff = %v %q", ok, handoff)
	}
}

func TestMaterializeFailureDoesNotMarkDoneAndRetries(t *testing.T) {
	root := t.TempDir()
	t.Setenv("HOME", root)
	dir := t.TempDir()
	cfg := &config.Config{
		DataDir: dir,
		CLIs:    []config.CLI{{Name: "claude", Kind: config.KindClaude, Path: filepath.Join(dir, "no-claude")}},
		Providers: []config.Provider{{
			Name: "gw-a", Kind: config.KindClaude, Models: []config.Model{{Name: "m1"}},
		}},
	}
	cm := config.NewManager(filepath.Join(dir, "config.yaml"), cfg)
	st, err := store.Open(filepath.Join(dir, "data"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	s := &Server{cm: cm, st: st, mgr: runner.NewManager(cm, st), replayCache: map[string]*replayCacheEntry{}}

	now := time.Now()
	sess := &store.Session{
		ID: "missing", Name: "missing", CLI: "claude", Provider: "gw-a", Cwd: dir,
		ClaudeSessionID: "no-such-sid", CreatedAt: now, UpdatedAt: now,
	}
	if err := st.Upsert(sess, nil); err != nil {
		t.Fatal(err)
	}
	if !s.view(sess).HistoryPending {
		t.Fatal("legacy session with native sid should report HistoryPending")
	}
	if _, err := s.replayEvents(sess); err != nil {
		t.Fatal(err)
	}
	cur := st.Get("missing")
	if len(cur.Segments) != 1 || cur.Segments[0].Materialized ||
		cur.Segments[0].MaterializeError == "" || cur.Segments[0].MaterializeFailedAt == nil {
		t.Fatalf("failed materialization state = %+v", cur.Segments)
	}
	if canon, _ := st.CanonicalEvents("missing"); len(canon) != 0 {
		t.Fatalf("failed materialization must not write canonical events: %d", len(canon))
	}
	if s.historyPending(cur) {
		t.Fatal("recent failure should back off instead of re-reporting pending")
	}

	// Make the transcript appear and age the failure past the retry backoff:
	// the next replay imports it and clears the error.
	path := claudehist.HistoryPath(dir, "no-such-sid")
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	writeLines(t, path, cacheUserLine("retry hi"), cacheAssistantLine("a-retry", "retry ans"))
	old := time.Now().Add(-2 * materializeRetryInterval)
	if err := st.Upsert(cur, func(sc *store.Session) {
		sc.Segments[0].MaterializeFailedAt = &old
	}); err != nil {
		t.Fatal(err)
	}
	if !s.historyPending(st.Get("missing")) {
		t.Fatal("aged failure should be pending again")
	}
	if _, err := s.replayEvents(st.Get("missing")); err != nil {
		t.Fatal(err)
	}
	cur = st.Get("missing")
	if len(cur.Segments) != 1 || !cur.Segments[0].Materialized ||
		cur.Segments[0].MaterializeError != "" || cur.Segments[0].MaterializeFailedAt != nil {
		t.Fatalf("retry materialization state = %+v", cur.Segments)
	}
	canon, _ := st.CanonicalEvents("missing")
	if len(canon) == 0 {
		t.Fatal("retry did not import canonical events")
	}
}
