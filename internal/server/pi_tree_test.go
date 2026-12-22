package server

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"cc-webui/internal/config"
	"cc-webui/internal/pihist"
	"cc-webui/internal/runner"
	"cc-webui/internal/store"
)

func piTreeTestFixture() string {
	return `{"type":"session","version":3,"id":"pi-tree-1","timestamp":"2026-12-22T09:00:00.000Z","cwd":"/tmp/x"}
{"type":"session_info","id":"e1","parentId":null,"timestamp":"2026-12-22T09:00:00.100Z","name":"Tree Test"}
{"type":"message","id":"u1","parentId":"e1","timestamp":"2026-12-22T09:00:01.000Z","message":{"role":"user","content":"hello pi","timestamp":1}}
{"type":"message","id":"a1","parentId":"u1","timestamp":"2026-12-22T09:00:02.000Z","message":{"role":"assistant","provider":"opencode-go","model":"m1","content":[{"type":"text","text":"first reply"}],"usage":{"input":10,"output":5,"totalTokens":15},"stopReason":"stop","timestamp":2}}
{"type":"message","id":"b1","parentId":"a1","timestamp":"2026-12-22T09:00:03.000Z","message":{"role":"user","content":"abandoned","timestamp":3}}
{"type":"message","id":"b2","parentId":"b1","timestamp":"2026-12-22T09:00:04.000Z","message":{"role":"assistant","provider":"opencode-go","model":"m1","content":[{"type":"text","text":"old branch reply"}],"usage":{"input":3,"output":2,"totalTokens":5},"stopReason":"stop","timestamp":4}}
{"type":"message","id":"a2","parentId":"a1","timestamp":"2026-12-22T09:00:05.000Z","message":{"role":"user","content":"continued","timestamp":5}}
{"type":"message","id":"a3","parentId":"a2","timestamp":"2026-12-22T09:00:06.000Z","message":{"role":"assistant","provider":"opencode-go","model":"m1","content":[{"type":"text","text":"final reply"}],"usage":{"input":2,"output":2,"totalTokens":4},"stopReason":"stop","timestamp":6}}
`
}

func newPiTreeTestServer(t *testing.T) (*Server, *store.Store, *runner.Manager, string, string) {
	t.Helper()
	dir := t.TempDir()
	home := filepath.Join(dir, "pi-home")
	work := filepath.Join(dir, "work")
	if err := os.MkdirAll(work, 0o755); err != nil {
		t.Fatal(err)
	}
	sessDir := filepath.Join(home, "sessions", "--old--")
	if err := os.MkdirAll(sessDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sessDir, "2026-12-22T09-00-00-000Z_pi-tree-1.jsonl"),
		[]byte(piTreeTestFixture()), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg := &config.Config{
		DataDir: dir,
		CLIs: []config.CLI{
			{Name: "pi", Kind: config.KindPi, Path: "pi", Home: home, PermissionMode: "bypassPermissions"},
			{Name: "claude", Kind: config.KindClaude, Path: "claude", PermissionMode: "bypassPermissions"},
		},
		Providers: []config.Provider{
			{Name: "pi-opencode-go", Kind: config.KindPi, ProviderID: "opencode-go"},
		},
	}
	cm := config.NewManager("", cfg)
	st, err := store.Open(filepath.Join(dir, "data"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	mgr := runner.NewManager(cm, st)
	t.Cleanup(func() { mgr.Close() })
	s := &Server{cm: cm, st: st, mgr: mgr}
	return s, st, mgr, home, work
}

func TestPiTreeHandlers(t *testing.T) {
	s, st, mgr, _, work := newPiTreeTestServer(t)
	now := time.Now()
	sess := &store.Session{
		ID: "s1", Name: "Tree", CLI: "pi", Provider: "pi-opencode-go", Cwd: work,
		ClaudeSessionID: "pi-tree-1", PermissionMode: "bypassPermissions",
		CreatedAt: now, UpdatedAt: now,
	}
	if err := st.Upsert(sess, nil); err != nil {
		t.Fatal(err)
	}
	// Stored user events from the two branches, one carrying image metadata
	// and one carrying A2A source metadata.
	if _, err := st.AppendEvent("s1", "user", map[string]any{
		"text": "hello pi", "images": []string{"a.png"},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.AppendEvent("s1", "user", map[string]any{
		"text": "abandoned", "source": "a2a", "from": "worker",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.AppendEvent("s1", "status", map[string]any{"state": "error", "error": "old status"}); err != nil {
		t.Fatal(err)
	}
	if err := st.AppendCanonicalEvents("s1", []*store.Event{{
		Ts: now, Kind: "stream", Data: []byte(`{"type":"text_delta","text":"stale canonical"}`),
	}}); err != nil {
		t.Fatal(err)
	}

	// GET /api/sessions/{id}/pi-tree
	req := httptest.NewRequest("GET", "/api/sessions/s1/pi-tree", nil)
	req.SetPathValue("id", "s1")
	w := httptest.NewRecorder()
	s.handlePiTree(w, req)
	if w.Code != 200 {
		t.Fatalf("pi-tree = %d: %s", w.Code, w.Body.String())
	}
	var list struct {
		ActiveLeaf string              `json:"active_leaf"`
		Branches   []pihist.BranchInfo `json:"branches"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	if list.ActiveLeaf != "a3" || len(list.Branches) != 2 {
		t.Fatalf("tree response = %+v", list)
	}
	if !list.Branches[0].Active || list.Branches[0].LeafID != "a3" || list.Branches[0].Preview != "final reply" {
		t.Fatalf("active branch = %+v", list.Branches[0])
	}
	oldLeaf := ""
	for _, b := range list.Branches {
		if !b.Active && b.TipID == "b2" {
			oldLeaf = b.LeafID
		}
	}
	if oldLeaf != "b2" {
		t.Fatalf("abandoned branch leaf = %q, branches=%+v", oldLeaf, list.Branches)
	}

	// POST switch to the old branch.
	req = httptest.NewRequest("POST", "/api/sessions/s1/pi-tree/switch", strings.NewReader(`{"leaf":"b2"}`))
	req.SetPathValue("id", "s1")
	w = httptest.NewRecorder()
	s.handlePiTreeSwitch(w, req)
	if w.Code != 200 {
		t.Fatalf("pi-tree switch = %d: %s", w.Code, w.Body.String())
	}
	cur := st.Get("s1")
	evs, err := s.replayEvents(cur)
	if err != nil {
		t.Fatal(err)
	}
	joined := eventsText(evs)
	if !strings.Contains(joined, "abandoned") || !strings.Contains(joined, "old branch reply") {
		t.Fatalf("replay missing selected branch: %s", joined)
	}
	if strings.Contains(joined, "final reply") || strings.Contains(joined, "continued") || strings.Contains(joined, "stale canonical") {
		t.Fatalf("replay leaked abandoned branch/canonical events: %s", joined)
	}
	// Stored user events on the selected branch survive with metadata; status
	// from the old branch is gone.
	stored, err := st.Events("s1")
	if err != nil {
		t.Fatal(err)
	}
	if len(stored) != 2 {
		t.Fatalf("stored events after switch = %d: %+v", len(stored), stored)
	}
	if stored[0].Kind != "user" || !strings.Contains(string(stored[0].Data), `"images":["a.png"]`) {
		t.Fatalf("hello pi stored metadata lost: %s", stored[0].Data)
	}
	if stored[1].Kind != "user" || !strings.Contains(string(stored[1].Data), `"source":"a2a"`) ||
		!strings.Contains(string(stored[1].Data), "abandoned") {
		t.Fatalf("abandoned stored metadata lost: %s", stored[1].Data)
	}
	// Canonical now contains the branch transcript and no old canonical event.
	canon, err := st.CanonicalEvents("s1")
	if err != nil {
		t.Fatal(err)
	}
	if len(canon) == 0 || strings.Contains(eventsText(canon), "stale canonical") {
		t.Fatalf("canonical after switch = %d events", len(canon))
	}
	// GET tree now marks the newly appended marker leaf active.
	req = httptest.NewRequest("GET", "/api/sessions/s1/pi-tree", nil)
	req.SetPathValue("id", "s1")
	w = httptest.NewRecorder()
	s.handlePiTree(w, req)
	if err := json.Unmarshal(w.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	if len(list.Branches) != 2 || !list.Branches[0].Active || list.Branches[0].Preview != "old branch reply" ||
		list.Branches[0].LeafID != list.ActiveLeaf || list.ActiveLeaf == "b2" {
		t.Fatalf("tree after switch = %+v", list)
	}
	// Selecting the already-active leaf is a no-op 200.
	req = httptest.NewRequest("POST", "/api/sessions/s1/pi-tree/switch", strings.NewReader(`{"leaf":"`+list.ActiveLeaf+`"}`))
	req.SetPathValue("id", "s1")
	w = httptest.NewRecorder()
	s.handlePiTreeSwitch(w, req)
	if w.Code != 200 {
		t.Fatalf("no-op switch = %d: %s", w.Code, w.Body.String())
	}

	// Switch back to the original branch by its leaf id.
	req = httptest.NewRequest("POST", "/api/sessions/s1/pi-tree/switch", strings.NewReader(`{"leaf":"a3"}`))
	req.SetPathValue("id", "s1")
	w = httptest.NewRecorder()
	s.handlePiTreeSwitch(w, req)
	if w.Code != 200 {
		t.Fatalf("switch back = %d: %s", w.Code, w.Body.String())
	}
	evs, err = s.replayEvents(st.Get("s1"))
	if err != nil {
		t.Fatal(err)
	}
	joined = eventsText(evs)
	if !strings.Contains(joined, "continued") || !strings.Contains(joined, "final reply") {
		t.Fatalf("replay missing restored branch: %s", joined)
	}
	if strings.Contains(joined, "abandoned") || strings.Contains(joined, "old branch reply") {
		t.Fatalf("replay leaked abandoned branch after restoring: %s", joined)
	}

	// Busy session refuses with 409 and leaves the transcript untouched.
	if !mgr.LockForRewind("s1") {
		t.Fatal("session unexpectedly busy")
	}
	before, _ := os.ReadFile(pihistSessionPath(t, s, "s1"))
	req = httptest.NewRequest("POST", "/api/sessions/s1/pi-tree/switch", strings.NewReader(`{"leaf":"b2"}`))
	req.SetPathValue("id", "s1")
	w = httptest.NewRecorder()
	s.handlePiTreeSwitch(w, req)
	mgr.UnlockFromRewind("s1")
	if w.Code != 409 {
		t.Fatalf("busy switch = %d: %s", w.Code, w.Body.String())
	}
	after, _ := os.ReadFile(pihistSessionPath(t, s, "s1"))
	if string(before) != string(after) {
		t.Fatal("refused switch modified transcript")
	}

	// Unknown leaf and empty leaf are 400.
	for _, body := range []string{`{"leaf":"nope"}`, `{"leaf":""}`, `{}`} {
		req = httptest.NewRequest("POST", "/api/sessions/s1/pi-tree/switch", strings.NewReader(body))
		req.SetPathValue("id", "s1")
		w = httptest.NewRecorder()
		s.handlePiTreeSwitch(w, req)
		if w.Code != 400 {
			t.Fatalf("bad switch body %s = %d: %s", body, w.Code, w.Body.String())
		}
	}

	// Non-Pi session is rejected by both endpoints.
	other := &store.Session{
		ID: "c1", Name: "Claude", CLI: "claude", Cwd: work, CreatedAt: now, UpdatedAt: now,
	}
	if err := st.Upsert(other, nil); err != nil {
		t.Fatal(err)
	}
	req = httptest.NewRequest("GET", "/api/sessions/c1/pi-tree", nil)
	req.SetPathValue("id", "c1")
	w = httptest.NewRecorder()
	s.handlePiTree(w, req)
	if w.Code != 400 {
		t.Fatalf("non-pi tree = %d", w.Code)
	}
	req = httptest.NewRequest("POST", "/api/sessions/c1/pi-tree/switch", strings.NewReader(`{"leaf":"x"}`))
	req.SetPathValue("id", "c1")
	w = httptest.NewRecorder()
	s.handlePiTreeSwitch(w, req)
	if w.Code != 400 {
		t.Fatalf("non-pi switch = %d", w.Code)
	}

	// A Pi session with no native session id yet lists no branches.
	empty := &store.Session{ID: "p2", Name: "New", CLI: "pi", Provider: "pi-opencode-go", Cwd: work, CreatedAt: now, UpdatedAt: now}
	if err := st.Upsert(empty, nil); err != nil {
		t.Fatal(err)
	}
	req = httptest.NewRequest("GET", "/api/sessions/p2/pi-tree", nil)
	req.SetPathValue("id", "p2")
	w = httptest.NewRecorder()
	s.handlePiTree(w, req)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"branches":[]`) {
		t.Fatalf("empty pi tree = %d: %s", w.Code, w.Body.String())
	}
}

func TestPiTreeSwitchPreservesEarlierSegments(t *testing.T) {
	s, st, _, _, work := newPiTreeTestServer(t)
	t0 := time.Now().Add(-2 * time.Hour).UTC().Truncate(time.Second)
	t1 := t0.Add(time.Hour)
	sess := &store.Session{
		ID: "multi", Name: "Multi", CLI: "pi", Provider: "pi-opencode-go", Cwd: work,
		ClaudeSessionID: "pi-tree-1", PermissionMode: "bypassPermissions",
		CreatedAt: t0, UpdatedAt: t1,
		Segments: []store.SessionSegment{
			{Engine: "claude", CLI: "claude", Cwd: work, StartedAt: t0, EndedAt: &t1, Materialized: true},
			{Engine: "pi", CLI: "pi", Provider: "pi-opencode-go", Cwd: work, StartedAt: t1, Materialized: true, SwitchID: "sw-1", NativeSessionID: "pi-tree-1"},
		},
	}
	if err := st.Upsert(sess, nil); err != nil {
		t.Fatal(err)
	}
	oldTs := t0.Add(time.Minute)
	curTs := t1.Add(time.Minute)
	switchTs := t1.Add(time.Millisecond)
	if err := st.AppendCanonicalEvents("multi", []*store.Event{
		{Ts: oldTs, Kind: "stream", Data: []byte(`{"type":"text_delta","text":"old claude canonical"}`)},
		{Ts: curTs, Kind: "stream", Data: []byte(`{"type":"text_delta","text":"stale pi canonical"}`)},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.AppendEvent("multi", "user", map[string]any{"text": "old claude prompt", "source": "a2a"}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.AppendEvent("multi", "switch", map[string]any{
		"id": "sw-1", "action": "switch",
		"from": map[string]any{"engine": "claude", "cli": "claude"},
		"to":   map[string]any{"engine": "pi", "cli": "pi"},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.AppendEvent("multi", "user", map[string]any{"text": "hello pi", "images": []string{"p.png"}}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.AppendEvent("multi", "status", map[string]any{"state": "error", "error": "old"}); err != nil {
		t.Fatal(err)
	}
	// Timestamps of stored old events must be before the segment cutoff.
	stored, _ := st.Events("multi")
	for _, ev := range stored {
		if ev.Kind == "switch" {
			ev.Ts = switchTs
		}
	}
	if err := st.ReplaceEvents("multi", stored); err != nil {
		t.Fatal(err)
	}
	// ReplaceEvents assigns seq; the first event still needs an old ts.
	stored, _ = st.Events("multi")
	for _, ev := range stored {
		if ev.Kind == "user" && strings.Contains(string(ev.Data), "old claude prompt") {
			ev.Ts = oldTs
		}
	}
	if err := st.ReplaceEvents("multi", stored); err != nil {
		t.Fatal(err)
	}
	// AppendCanonicalEvents overrides zero timestamps with now; reset old ts after.
	canon, _ := st.CanonicalEvents("multi")
	for _, ev := range canon {
		if strings.Contains(string(ev.Data), "old claude canonical") {
			ev.Ts = oldTs
		} else {
			ev.Ts = curTs
		}
	}
	if err := st.DeleteCanonicalSession("multi"); err != nil {
		t.Fatal(err)
	}
	if err := st.AppendCanonicalEvents("multi", canon); err != nil {
		t.Fatal(err)
	}

	req := httptest.NewRequest("POST", "/api/sessions/multi/pi-tree/switch", strings.NewReader(`{"leaf":"b2"}`))
	req.SetPathValue("id", "multi")
	w := httptest.NewRecorder()
	s.handlePiTreeSwitch(w, req)
	if w.Code != 200 {
		t.Fatalf("multi switch = %d: %s", w.Code, w.Body.String())
	}
	canon, err := st.CanonicalEvents("multi")
	if err != nil {
		t.Fatal(err)
	}
	joined := eventsText(canon)
	if !strings.Contains(joined, "old claude canonical") {
		t.Fatalf("earlier segment canonical lost: %s", joined)
	}
	if strings.Contains(joined, "stale pi canonical") {
		t.Fatalf("stale pi canonical survived: %s", joined)
	}
	if !strings.Contains(joined, "abandoned") || !strings.Contains(joined, "old branch reply") ||
		strings.Contains(joined, "final reply") || strings.Contains(joined, "continued") {
		t.Fatalf("selected branch not materialized in canonical: %s", joined)
	}
	stored, _ = st.Events("multi")
	joinedStore := ""
	for _, ev := range stored {
		joinedStore += string(ev.Data) + "\n"
	}
	if !strings.Contains(joinedStore, "old claude prompt") || !strings.Contains(joinedStore, `"images":["p.png"]`) {
		t.Fatalf("preserved stored events = %+v", stored)
	}
	if !strings.Contains(joinedStore, `"id":"sw-1"`) {
		t.Fatalf("switch divider lost: %+v", stored)
	}
	if strings.Contains(joinedStore, `"state":"error"`) {
		t.Fatalf("old segment status leaked: %+v", stored)
	}
}

func eventsText(evs []*store.Event) string {
	var b strings.Builder
	for _, ev := range evs {
		b.WriteString(ev.Kind)
		b.WriteByte(':')
		b.Write(ev.Data)
		b.WriteByte('\n')
	}
	return b.String()
}

func pihistSessionPath(t *testing.T, s *Server, id string) string {
	t.Helper()
	sess := s.st.Get(id)
	cli := s.cfg().CLIByName(sess.CLI)
	path, ok := pihist.FindSessionPath(piHome(cli), sess.ClaudeSessionID)
	if !ok {
		t.Fatalf("pi session path not found for %s", id)
	}
	return path
}
