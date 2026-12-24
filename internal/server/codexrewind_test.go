package server

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	_ "modernc.org/sqlite"

	"cc-webui/internal/codexhist"
	"cc-webui/internal/config"
	"cc-webui/internal/runner"
	"cc-webui/internal/store"
)

const codexTestThreadID = "01a2a40b-bdde-7290-b1ff-0687e8f04587"

type codexTestServer struct {
	s       *Server
	st      *store.Store
	home    string
	cfg     *config.Config
	dataDir string
}

func newCodexTestServer(t *testing.T, cli config.CLI) *codexTestServer {
	t.Helper()
	dir := t.TempDir()
	dataDir := dir
	if cli.Home == "" {
		cli.Home = filepath.Join(dir, "codex-home")
	}
	cli.Name = "codex"
	cli.Kind = config.KindCodex
	if cli.Path == "" {
		cli.Path = "/fake/codex"
	}
	cfg := &config.Config{
		DataDir: dataDir,
		CLIs:    []config.CLI{cli},
		Providers: []config.Provider{{
			Name: "codex-p", Kind: config.KindCodex, Models: []config.Model{{Name: "gpt-6.3-astra"}},
		}},
	}
	cm := config.NewManager(filepath.Join(dir, "config.yaml"), cfg)
	st, err := store.Open(filepath.Join(dir, "data"))
	if err != nil {
		t.Fatal(err)
	}
	mgr := runner.NewManager(cm, st)
	t.Cleanup(func() {
		mgr.Close()
		_ = st.Close()
	})
	s := &Server{cm: cm, st: st, mgr: mgr, replayCache: map[string]*replayCacheEntry{}}
	return &codexTestServer{s: s, st: st, home: cli.Home, cfg: cfg, dataDir: dataDir}
}

func codexTestLine(ts time.Time, ordinal int, typ string, payload any) string {
	b, _ := json.Marshal(map[string]any{
		"timestamp": ts.UTC().Format(time.RFC3339Nano),
		"ordinal":   ordinal,
		"type":      typ,
		"payload":   payload,
	})
	return string(b)
}

func codexTestUserMsg(ts time.Time, ordinal int, msgID, turnID, text string) string {
	return codexTestLine(ts, ordinal, "response_item", map[string]any{
		"type": "message",
		"id":   msgID,
		"role": "user",
		"content": []map[string]any{
			{"type": "input_text", "text": text},
		},
		"internal_chat_message_metadata_passthrough": map[string]any{
			"turn_id":            turnID,
			"content_item_kinds": []string{"user.text"},
		},
	})
}

func codexTestTask(ts time.Time, ordinal int, kind, turnID string) string {
	return codexTestLine(ts, ordinal, "event_msg", map[string]any{
		"type": kind, "turn_id": turnID,
	})
}

func codexTestRolloutLines(base time.Time, turns int) []string {
	lines := []string{
		codexTestLine(base, 0, "session_meta", map[string]any{"id": codexTestThreadID, "session_id": codexTestThreadID}),
	}
	ord := 1
	for i := 1; i <= turns; i++ {
		ts := base.Add(time.Duration(i) * time.Minute)
		turnID := fmt.Sprintf("turn-%d", i)
		msgID := fmt.Sprintf("msg_%d", i)
		lines = append(lines,
			codexTestTask(ts, ord, "task_started", turnID),
			codexTestUserMsg(ts.Add(time.Second), ord+1, msgID, turnID, fmt.Sprintf("prompt %d", i)),
			codexTestTask(ts.Add(2*time.Second), ord+2, "task_complete", turnID),
		)
		ord += 3
	}
	return lines
}

func writeCodexTestRollout(t *testing.T, home, threadID string, lines []string) string {
	t.Helper()
	dir := filepath.Join(home, "sessions", "2026", "12", "24")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "rollout-2026-12-24T01-56-02-"+threadID+".jsonl")
	if err := os.WriteFile(path, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func seedCodexTestProjections(t *testing.T, home, threadID string) {
	t.Helper()
	th, err := sql.Open("sqlite", filepath.Join(home, "thread_history_1.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer th.Close()
	for _, q := range []string{
		`CREATE TABLE thread_turns (thread_id TEXT NOT NULL, turn_id TEXT NOT NULL, rollout_ordinal INTEGER NOT NULL, status TEXT NOT NULL, PRIMARY KEY (thread_id, turn_id))`,
		`CREATE TABLE thread_items (thread_id TEXT NOT NULL, turn_id TEXT NOT NULL, item_id TEXT NOT NULL, rollout_ordinal INTEGER NOT NULL, created_at_ms INTEGER NOT NULL, item_json TEXT NOT NULL, PRIMARY KEY (thread_id, turn_id, item_id))`,
		`CREATE TABLE thread_history_projection_state (thread_id TEXT PRIMARY KEY, next_rollout_byte_offset INTEGER NOT NULL, next_rollout_ordinal INTEGER NOT NULL)`,
		fmt.Sprintf(`INSERT INTO thread_turns VALUES ('%s','turn-1',1,'completed')`, threadID),
		fmt.Sprintf(`INSERT INTO thread_items VALUES ('%s','turn-1','i1',1,1,'{}')`, threadID),
		fmt.Sprintf(`INSERT INTO thread_history_projection_state VALUES ('%s',999,3)`, threadID),
		`INSERT INTO thread_turns VALUES ('other-thread','turn-x',1,'completed')`,
		`INSERT INTO thread_items VALUES ('other-thread','turn-x','ix',1,1,'{}')`,
	} {
		if _, err := th.Exec(q); err != nil {
			t.Fatalf("thread_history sql %q: %v", q, err)
		}
	}
	tm, err := sql.Open("sqlite", filepath.Join(home, "turn_metadata_1.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer tm.Close()
	for _, q := range []string{
		`CREATE TABLE turns (id INTEGER PRIMARY KEY, rollout TEXT NOT NULL, turn_id TEXT NOT NULL, position INTEGER NOT NULL, final_agent_ordinal INTEGER, UNIQUE(rollout,turn_id))`,
		`CREATE TABLE facts (turn INTEGER NOT NULL, ordinal INTEGER NOT NULL, fact_index INTEGER NOT NULL, item_id TEXT, payload BLOB, PRIMARY KEY(turn,ordinal,fact_index))`,
		fmt.Sprintf(`INSERT INTO turns VALUES (1,'%s','turn-1',1,1)`, threadID),
		`INSERT INTO facts VALUES (1,1,0,'i1',NULL)`,
		`INSERT INTO turns VALUES (2,'other-thread','turn-x',1,1)`,
		`INSERT INTO facts VALUES (2,1,0,'ix',NULL)`,
	} {
		if _, err := tm.Exec(q); err != nil {
			t.Fatalf("turn_metadata sql %q: %v", q, err)
		}
	}
}

func seedCodexTestSessionAndEvents(t *testing.T, ts *codexTestServer, turns int, targetMsgID string) (*store.Session, *store.Event) {
	t.Helper()
	id := "sess-codex"
	now := time.Now()
	sess := &store.Session{
		ID: id, Name: "codex session", CLI: "codex", Provider: "codex-p", Cwd: t.TempDir(),
		ClaudeSessionID: codexTestThreadID, CreatedAt: now, UpdatedAt: now,
		Segments: []store.SessionSegment{{
			Engine: config.KindCodex, CLI: "codex", Provider: "codex-p",
			Cwd: t.TempDir(), StartedAt: now, Materialized: true,
			NativeSessionID: codexTestThreadID,
		}},
	}
	if err := ts.st.Upsert(sess, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := ts.st.AppendEvent(id, "user", map[string]any{"text": "prompt 1", "checkpoint": "msg_1"}); err != nil {
		t.Fatal(err)
	}
	if _, err := ts.st.AppendEvent(id, "status", map[string]string{"state": "turn_end"}); err != nil {
		t.Fatal(err)
	}
	var target *store.Event
	for i := 2; i <= turns; i++ {
		msgID := fmt.Sprintf("msg_%d", i)
		ev, err := ts.st.AppendEvent(id, "user", map[string]any{
			"text": fmt.Sprintf("prompt %d", i), "checkpoint": msgID,
		})
		if err != nil {
			t.Fatal(err)
		}
		if msgID == targetMsgID {
			target = ev
		}
		if _, err := ts.st.AppendEvent(id, "status", map[string]string{"state": "turn_start"}); err != nil {
			t.Fatal(err)
		}
		if _, err := ts.st.AppendEvent(id, "status", map[string]string{"state": "turn_end"}); err != nil {
			t.Fatal(err)
		}
	}
	if target == nil {
		// target may be the first turn
		events, _ := ts.st.Events(id)
		target = events[0]
	}
	return ts.st.Get(id), target
}

func callCodexRewind(t *testing.T, s *Server, id string, body any) *httptest.ResponseRecorder {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/sessions/"+id+"/rewind", strings.NewReader(string(raw)))
	req.SetPathValue("id", id)
	w := httptest.NewRecorder()
	s.handleRewind(w, req)
	return w
}

func countCodexTestRows(t *testing.T, dbPath, query string, args ...any) int {
	t.Helper()
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var n int
	if err := db.QueryRow(query, args...).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func TestCodexRewind(t *testing.T) {
	ts := newCodexTestServer(t, config.CLI{})
	base := time.Date(2026, 12, 24, 8, 0, 0, 0, time.UTC)
	lines := codexTestRolloutLines(base, 3)
	rolloutPath := writeCodexTestRollout(t, ts.home, codexTestThreadID, lines)
	seedCodexTestProjections(t, ts.home, codexTestThreadID)
	sess, target := seedCodexTestSessionAndEvents(t, ts, 3, "msg_2")

	before := &store.Event{Kind: "stream", Ts: target.Ts.Add(-time.Minute), Data: json.RawMessage(`{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"before"}]}}`)}
	after := &store.Event{Kind: "stream", Ts: target.Ts.Add(time.Minute), Data: json.RawMessage(`{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"after"}]}}`)}
	if err := ts.st.AppendCanonicalEvents(sess.ID, []*store.Event{before, after}); err != nil {
		t.Fatal(err)
	}
	origRollout, err := os.ReadFile(rolloutPath)
	if err != nil {
		t.Fatal(err)
	}

	w := callCodexRewind(t, ts.s, sess.ID, map[string]any{"checkpoint": "msg_2"})
	if w.Code != http.StatusOK {
		t.Fatalf("rewind code = %d body=%s", w.Code, w.Body.String())
	}
	var resp map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if resp["ok"] != true || resp["draft_text"] != "prompt 2" {
		t.Fatalf("response = %v", resp)
	}
	if files, _ := resp["files"].(string); !strings.Contains(files, "codex") {
		t.Fatalf("files note = %q", files)
	}

	// Rollout truncated to session_meta + turn 1 through its task_complete.
	gotRollout, err := os.ReadFile(rolloutPath)
	if err != nil {
		t.Fatal(err)
	}
	wantRollout := strings.Join(lines[:4], "\n") + "\n"
	if string(gotRollout) != wantRollout {
		t.Fatalf("truncated rollout mismatch:\n got: %q\nwant: %q", gotRollout, wantRollout)
	}

	// Backup exists with the original bytes.
	backups, err := os.ReadDir(filepath.Join(ts.dataDir, "backups"))
	if err != nil {
		t.Fatal(err)
	}
	if len(backups) != 1 || !strings.HasPrefix(backups[0].Name(), "codex-") {
		t.Fatalf("backups = %v", backups)
	}
	backupRaw, err := os.ReadFile(filepath.Join(ts.dataDir, "backups", backups[0].Name()))
	if err != nil {
		t.Fatal(err)
	}
	if string(backupRaw) != string(origRollout) {
		t.Fatal("backup bytes differ from original rollout")
	}

	// Projections for the thread removed; unrelated thread preserved.
	thPath := filepath.Join(ts.home, "thread_history_1.sqlite")
	tmPath := filepath.Join(ts.home, "turn_metadata_1.sqlite")
	for _, q := range []string{
		`SELECT COUNT(*) FROM thread_turns WHERE thread_id='` + codexTestThreadID + `'`,
		`SELECT COUNT(*) FROM thread_items WHERE thread_id='` + codexTestThreadID + `'`,
		`SELECT COUNT(*) FROM thread_history_projection_state WHERE thread_id='` + codexTestThreadID + `'`,
	} {
		if n := countCodexTestRows(t, thPath, q); n != 0 {
			t.Fatalf("%s = %d, want 0", q, n)
		}
	}
	if n := countCodexTestRows(t, thPath, `SELECT COUNT(*) FROM thread_items WHERE thread_id='other-thread'`); n != 1 {
		t.Fatalf("other thread items = %d, want 1", n)
	}
	if n := countCodexTestRows(t, tmPath, `SELECT COUNT(*) FROM turns WHERE rollout='`+codexTestThreadID+`'`); n != 0 {
		t.Fatalf("turns for thread = %d, want 0", n)
	}
	if n := countCodexTestRows(t, tmPath, `SELECT COUNT(*) FROM facts f JOIN turns t ON f.turn=t.id WHERE t.rollout='`+codexTestThreadID+`'`); n != 0 {
		t.Fatalf("facts for thread = %d, want 0", n)
	}
	if n := countCodexTestRows(t, tmPath, `SELECT COUNT(*) FROM turns WHERE rollout='other-thread'`); n != 1 {
		t.Fatalf("other thread turns = %d, want 1", n)
	}

	// Canonical events at/after target.Ts removed; earlier ones preserved.
	canon, err := ts.st.CanonicalEvents(sess.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(canon) != 1 || !canon[0].Ts.Equal(before.Ts) {
		t.Fatalf("canonical after rewind = %+v", canon)
	}

	// Stored events: target and later removed, rewind marker appended.
	events, err := ts.st.Events(sess.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(events) != 3 { // user1 + status + rewind
		t.Fatalf("events after rewind = %d: %+v", len(events), events)
	}
	last := events[len(events)-1]
	if last.Kind != "rewind" {
		t.Fatalf("last event kind = %q, want rewind", last.Kind)
	}
	var rd map[string]any
	if err := json.Unmarshal(last.Data, &rd); err != nil {
		t.Fatal(err)
	}
	if rd["checkpoint"] != "msg_2" || rd["draft_text"] != "prompt 2" || rd["ok"] != true || rd["detail"] == "" {
		t.Fatalf("rewind event data = %+v", rd)
	}
	// Turn 1 remains, so the thread id is kept.
	if cur := ts.st.Get(sess.ID); cur.ClaudeSessionID != codexTestThreadID {
		t.Fatalf("thread id = %q, want kept", cur.ClaudeSessionID)
	}
}

func TestCodexRewindFirstTurnClearsThreadID(t *testing.T) {
	ts := newCodexTestServer(t, config.CLI{})
	base := time.Date(2026, 12, 24, 8, 0, 0, 0, time.UTC)
	lines := codexTestRolloutLines(base, 1)
	rolloutPath := writeCodexTestRollout(t, ts.home, codexTestThreadID, lines)
	sess, _ := seedCodexTestSessionAndEvents(t, ts, 1, "msg_1")
	// Use a single-turn event log (the helper also stamps checkpoint msg_1).
	if err := ts.st.ReplaceEvents(sess.ID, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := ts.st.AppendEvent(sess.ID, "user", map[string]any{"text": "prompt 1", "checkpoint": "msg_1"}); err != nil {
		t.Fatal(err)
	}

	w := callCodexRewind(t, ts.s, sess.ID, map[string]any{"checkpoint": "msg_1"})
	if w.Code != http.StatusOK {
		t.Fatalf("rewind code = %d body=%s", w.Code, w.Body.String())
	}
	gotRollout, err := os.ReadFile(rolloutPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(gotRollout) != lines[0]+"\n" {
		t.Fatalf("rollout after first-turn rewind = %q", gotRollout)
	}
	if cur := ts.st.Get(sess.ID); cur.ClaudeSessionID != "" {
		t.Fatalf("thread id = %q, want cleared when no prompt remains", cur.ClaudeSessionID)
	}
	events, _ := ts.st.Events(sess.ID)
	if len(events) != 1 || events[0].Kind != "rewind" {
		t.Fatalf("events = %+v", events)
	}
}

func TestCodexRewindErrors(t *testing.T) {
	ts := newCodexTestServer(t, config.CLI{})
	base := time.Date(2026, 12, 24, 8, 0, 0, 0, time.UTC)
	lines := codexTestRolloutLines(base, 2)
	rolloutPath := writeCodexTestRollout(t, ts.home, codexTestThreadID, lines)
	sess, _ := seedCodexTestSessionAndEvents(t, ts, 2, "msg_2")
	orig, err := os.ReadFile(rolloutPath)
	if err != nil {
		t.Fatal(err)
	}

	if w := callCodexRewind(t, ts.s, sess.ID, map[string]any{}); w.Code != http.StatusBadRequest {
		t.Fatalf("missing checkpoint code = %d body=%s", w.Code, w.Body.String())
	}
	if w := callCodexRewind(t, ts.s, sess.ID, map[string]any{"checkpoint": "msg_unknown"}); w.Code != http.StatusBadRequest {
		t.Fatalf("unknown checkpoint code = %d body=%s", w.Code, w.Body.String())
	}
	// Checkpoint on the event exists but not in the rollout -> 400 and no changes.
	if _, err := ts.st.AppendEvent(sess.ID, "user", map[string]any{"text": "ghost", "checkpoint": "msg_ghost"}); err != nil {
		t.Fatal(err)
	}
	if w := callCodexRewind(t, ts.s, sess.ID, map[string]any{"checkpoint": "msg_ghost"}); w.Code != http.StatusBadRequest {
		t.Fatalf("missing rollout checkpoint code = %d body=%s", w.Code, w.Body.String())
	}
	got, err := os.ReadFile(rolloutPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != string(orig) {
		t.Fatal("failed rewind must leave rollout untouched")
	}

	// Running session -> 409.
	if !ts.s.mgr.LockForRewind(sess.ID) {
		t.Fatal("could not acquire rewind lock")
	}
	w := callCodexRewind(t, ts.s, sess.ID, map[string]any{"checkpoint": "msg_2"})
	ts.s.mgr.UnlockFromRewind(sess.ID)
	if w.Code != http.StatusConflict {
		t.Fatalf("running rewind code = %d body=%s", w.Code, w.Body.String())
	}

	// A session without a thread id -> 400.
	if err := ts.st.Upsert(sess, store.WithClaudeSID("")); err != nil {
		t.Fatal(err)
	}
	if w := callCodexRewind(t, ts.s, sess.ID, map[string]any{"checkpoint": "msg_2"}); w.Code != http.StatusBadRequest {
		t.Fatalf("missing thread id code = %d body=%s", w.Code, w.Body.String())
	}
}

// Both codex-kind CLIs are handled: without an explicit home, the ducx binary
// resolves to ~/.baidu-cx while codex resolves to ~/.codex.
func TestCodexRewindResolvesDucxHome(t *testing.T) {
	base := t.TempDir()
	ducxHome := filepath.Join(base, ".baidu-cx")
	if err := os.MkdirAll(ducxHome, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", base)
	t.Setenv(codexhist.HomeEnv, "")

	// newCodexTestServer defaults cli.Home when empty; build config manually so
	// the handler must resolve the home from the binary basename.
	dir := t.TempDir()
	cfg := &config.Config{
		DataDir: dir,
		CLIs: []config.CLI{{
			Name: "ducx", Kind: config.KindCodex, Path: "/opt/baidu-cx/bin/ducx",
		}},
		Providers: []config.Provider{{
			Name: "codex-p", Kind: config.KindCodex, Models: []config.Model{{Name: "gpt-6.3-astra"}},
		}},
	}
	cm := config.NewManager(filepath.Join(dir, "config.yaml"), cfg)
	st, err := store.Open(filepath.Join(dir, "data"))
	if err != nil {
		t.Fatal(err)
	}
	mgr := runner.NewManager(cm, st)
	t.Cleanup(func() {
		mgr.Close()
		_ = st.Close()
	})
	s := &Server{cm: cm, st: st, mgr: mgr, replayCache: map[string]*replayCacheEntry{}}

	now := time.Now()
	sess := &store.Session{
		ID: "sess-ducx", Name: "ducx", CLI: "ducx", Provider: "codex-p", Cwd: t.TempDir(),
		ClaudeSessionID: codexTestThreadID, CreatedAt: now, UpdatedAt: now,
	}
	if err := st.Upsert(sess, nil); err != nil {
		t.Fatal(err)
	}
	rolloutPath := writeCodexTestRollout(t, ducxHome, codexTestThreadID, codexTestRolloutLines(time.Date(2026, 12, 24, 8, 0, 0, 0, time.UTC), 2))
	if _, err := st.AppendEvent(sess.ID, "user", map[string]any{"text": "prompt 1", "checkpoint": "msg_1"}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.AppendEvent(sess.ID, "user", map[string]any{"text": "prompt 2", "checkpoint": "msg_2"}); err != nil {
		t.Fatal(err)
	}
	w := callCodexRewind(t, s, sess.ID, map[string]any{"checkpoint": "msg_2"})
	if w.Code != http.StatusOK {
		t.Fatalf("ducx rewind code = %d body=%s", w.Code, w.Body.String())
	}
	got, err := os.ReadFile(rolloutPath)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(got), "msg_2") || !strings.Contains(string(got), "msg_1") {
		t.Fatalf("ducx rollout not truncated correctly: %q", got)
	}
}
