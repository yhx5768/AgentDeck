package codexhist

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const testThreadID = "01a2a40b-bdde-7290-b1ff-0687e8f04587"

// mkRolloutLine builds one rollout JSONL line with the given timestamp/ordinal.
func mkRolloutLine(ts time.Time, ordinal int, typ string, payload any) string {
	b, err := json.Marshal(map[string]any{
		"timestamp": ts.UTC().Format(time.RFC3339Nano),
		"ordinal":   ordinal,
		"type":      typ,
		"payload":   payload,
	})
	if err != nil {
		panic(err)
	}
	return string(b)
}

func userMsgLine(ts time.Time, ordinal int, msgID, turnID, text string) string {
	return mkRolloutLine(ts, ordinal, "response_item", map[string]any{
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

func taskLine(ts time.Time, ordinal int, kind, turnID string) string {
	return mkRolloutLine(ts, ordinal, "event_msg", map[string]any{
		"type":    kind,
		"turn_id": turnID,
		"turn_attribution": map[string]any{
			"turn_id": turnID,
		},
	})
}

func assistantLine(ts time.Time, ordinal int, msgID, turnID, text string) string {
	return mkRolloutLine(ts, ordinal, "response_item", map[string]any{
		"type": "message",
		"id":   msgID,
		"role": "assistant",
		"content": []map[string]any{
			{"type": "output_text", "text": text},
		},
		"internal_chat_message_metadata_passthrough": map[string]any{
			"turn_id": turnID,
		},
	})
}

func writeRollout(t *testing.T, home, threadID string, lines []string) string {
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

func threeTurnRollout(base time.Time) []string {
	t1 := base
	t2 := base.Add(time.Minute)
	t3 := base.Add(2 * time.Minute)
	return []string{
		mkRolloutLine(t1, 0, "session_meta", map[string]any{"id": testThreadID, "session_id": testThreadID}),
		taskLine(t1, 1, "task_started", "turn-1"),
		userMsgLine(t1.Add(time.Second), 2, "msg_1", "turn-1", "first prompt"),
		assistantLine(t1.Add(2*time.Second), 3, "amsg_1", "turn-1", "first answer"),
		taskLine(t1.Add(3*time.Second), 4, "task_complete", "turn-1"),
		// per-turn metadata the CLI writes between turns; a ready-to-resume
		// rollout should drop it with the next turn.
		taskLine(t2.Add(-2*time.Second), 5, "thread_settings_applied", ""),
		taskLine(t2, 6, "task_started", "turn-2"),
		userMsgLine(t2.Add(time.Second), 7, "msg_2", "turn-2", "second prompt"),
		assistantLine(t2.Add(2*time.Second), 8, "amsg_2", "turn-2", "second answer"),
		taskLine(t2.Add(3*time.Second), 9, "task_complete", "turn-2"),
		taskLine(t3, 10, "task_started", "turn-3"),
		userMsgLine(t3.Add(time.Second), 11, "msg_3", "turn-3", "third prompt"),
		assistantLine(t3.Add(2*time.Second), 12, "amsg_3", "turn-3", "third answer"),
		taskLine(t3.Add(3*time.Second), 13, "task_complete", "turn-3"),
	}
}

func TestLastUserCheckpoint(t *testing.T) {
	home := t.TempDir()
	base := time.Date(2026, 12, 24, 8, 0, 0, 0, time.UTC)
	writeRollout(t, home, testThreadID, threeTurnRollout(base))

	cp, ok := LastUserCheckpoint(home, testThreadID, "second prompt", time.Time{})
	if !ok {
		t.Fatal("expected checkpoint for second prompt")
	}
	if cp.Checkpoint != "msg_2" || cp.MessageID != "msg_2" || cp.TurnID != "turn-2" {
		t.Fatalf("checkpoint = %+v", cp)
	}
	if cp.Text != "second prompt" || cp.Line != 7 {
		t.Fatalf("checkpoint details = %+v", cp)
	}

	// A repeated prompt must resolve to the last matching message.
	lines := []string{
		mkRolloutLine(base, 0, "session_meta", map[string]any{"id": testThreadID}),
		taskLine(base, 1, "task_started", "turn-1"),
		userMsgLine(base.Add(time.Second), 2, "msg_old", "turn-1", "same"),
		taskLine(base.Add(2*time.Second), 3, "task_complete", "turn-1"),
		taskLine(base.Add(time.Minute), 4, "task_started", "turn-2"),
		userMsgLine(base.Add(time.Minute+time.Second), 5, "msg_new", "turn-2", "same"),
		taskLine(base.Add(time.Minute+2*time.Second), 6, "task_complete", "turn-2"),
	}
	writeRollout(t, home, testThreadID, lines)
	cp, ok = LastUserCheckpoint(home, testThreadID, "same", time.Time{})
	if !ok || cp.Checkpoint != "msg_new" {
		t.Fatalf("repeated prompt = %+v, ok=%v", cp, ok)
	}

	// The time window rejects an old matching prompt when this turn wrote none.
	since := base.Add(time.Minute + 10*time.Second)
	if cp, ok := LastUserCheckpoint(home, testThreadID, "same", since); ok {
		t.Fatalf("old prompt must not be restamped: %+v", cp)
	}

	// Fallback to the last prompt seen since the turn started when the CLI
	// normalized the text in the rollout.
	since2 := base.Add(time.Minute + time.Second)
	cp, ok = LastUserCheckpoint(home, testThreadID, "wrapped/different text", since2)
	if !ok || cp.Checkpoint != "msg_new" {
		t.Fatalf("since fallback = %+v, ok=%v", cp, ok)
	}

	if _, ok := LastUserCheckpoint(home, "missing-thread", "same", time.Time{}); ok {
		t.Fatal("missing thread must not match")
	}
}

func TestPlanRolloutRewind(t *testing.T) {
	home := t.TempDir()
	base := time.Date(2026, 12, 24, 8, 0, 0, 0, time.UTC)
	lines := threeTurnRollout(base)
	path := writeRollout(t, home, testThreadID, lines)

	plan, err := PlanRolloutRewind(path, "msg_2")
	if err != nil {
		t.Fatal(err)
	}
	// Keep session_meta + turn 1 through its task_complete; drop the
	// interleaved thread_settings_applied and everything from turn 2 on.
	if plan.KeepLines != 5 || plan.RemovedLines != 9 {
		t.Fatalf("keep/removed = %d/%d, want 5/9", plan.KeepLines, plan.RemovedLines)
	}
	if plan.TargetLine != 7 || plan.TurnStartLine != 6 || plan.TurnID != "turn-2" {
		t.Fatalf("plan = %+v", plan)
	}
	if !plan.HasUserPrompt {
		t.Fatal("turn 1 prompt must remain")
	}
	if got := strings.Split(strings.TrimRight(readFile(t, path), "\n"), "\n"); len(got) != len(lines) {
		t.Fatalf("plan must not modify file: lines=%d", len(got))
	}

	// Rewinding the first turn keeps only the session_meta prefix.
	plan1, err := PlanRolloutRewind(path, "msg_1")
	if err != nil {
		t.Fatal(err)
	}
	if plan1.KeepLines != 1 || plan1.HasUserPrompt {
		t.Fatalf("first-turn plan = %+v", plan1)
	}

	// A checkpoint given as the turn id resolves via the user metadata.
	planByTurn, err := PlanRolloutRewind(path, "turn-2")
	if err != nil || planByTurn.KeepLines != plan.KeepLines {
		t.Fatalf("turn-id plan = %+v, err=%v", planByTurn, err)
	}

	if _, err := PlanRolloutRewind(path, "msg_missing"); err == nil {
		t.Fatal("unknown checkpoint must error")
	}

	// Apply is atomic and preserves the exact kept prefix bytes.
	if err := ApplyRolloutRewind(path, plan); err != nil {
		t.Fatal(err)
	}
	raw := readFile(t, path)
	want := strings.Join(lines[:5], "\n") + "\n"
	if raw != want {
		t.Fatalf("truncated rollout mismatch:\n got: %q\nwant: %q", raw, want)
	}
	entries, err := os.ReadDir(filepath.Dir(path))
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".codex-rollout-rewind-") {
			t.Fatalf("leftover temp file %s", e.Name())
		}
	}
}

func TestPlanRolloutRewindPreservesInterruptedTurn(t *testing.T) {
	home := t.TempDir()
	base := time.Date(2026, 12, 24, 8, 0, 0, 0, time.UTC)
	lines := []string{
		mkRolloutLine(base, 0, "session_meta", map[string]any{"id": testThreadID}),
		// turn 1 was interrupted: task_started + user but no task_complete.
		taskLine(base, 1, "task_started", "turn-1"),
		userMsgLine(base.Add(time.Second), 2, "msg_1", "turn-1", "interrupted prompt"),
		taskLine(base.Add(2*time.Minute), 3, "task_started", "turn-2"),
		userMsgLine(base.Add(2*time.Minute+time.Second), 4, "msg_2", "turn-2", "second prompt"),
		assistantLine(base.Add(2*time.Minute+2*time.Second), 5, "amsg_2", "turn-2", "answer"),
		taskLine(base.Add(2*time.Minute+3*time.Second), 6, "task_complete", "turn-2"),
	}
	path := writeRollout(t, home, testThreadID, lines)

	plan, err := PlanRolloutRewind(path, "msg_2")
	if err != nil {
		t.Fatal(err)
	}
	if plan.KeepLines != 3 || !plan.HasUserPrompt {
		t.Fatalf("plan = %+v, want keep through interrupted turn 1 (3 lines)", plan)
	}
	if _, err := TruncateRolloutAtCheckpoint(path, "msg_2"); err != nil {
		t.Fatal(err)
	}
	if got, want := readFile(t, path), strings.Join(lines[:3], "\n")+"\n"; got != want {
		t.Fatalf("truncated = %q, want %q", got, want)
	}
}

func readFile(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func createProjectionDBs(t *testing.T, home, threadA, threadB string) {
	t.Helper()
	exec := func(db *sql.DB, stmts ...string) {
		t.Helper()
		for _, s := range stmts {
			if _, err := db.Exec(s); err != nil {
				t.Fatalf("sql %q: %v", s, err)
			}
		}
	}
	th, err := sql.Open("sqlite", filepath.Join(home, "thread_history_1.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer th.Close()
	exec(th,
		`CREATE TABLE thread_turns (thread_id TEXT NOT NULL, turn_id TEXT NOT NULL, rollout_ordinal INTEGER NOT NULL, status TEXT NOT NULL, PRIMARY KEY (thread_id, turn_id))`,
		`CREATE TABLE thread_items (thread_id TEXT NOT NULL, turn_id TEXT NOT NULL, item_id TEXT NOT NULL, rollout_ordinal INTEGER NOT NULL, created_at_ms INTEGER NOT NULL, item_json TEXT NOT NULL, PRIMARY KEY (thread_id, turn_id, item_id))`,
		`CREATE TABLE thread_history_projection_state (thread_id TEXT PRIMARY KEY, next_rollout_byte_offset INTEGER NOT NULL, next_rollout_ordinal INTEGER NOT NULL)`,
		`CREATE TABLE thread_realtime_items (thread_id TEXT NOT NULL, item_id TEXT NOT NULL, rollout_ordinal INTEGER NOT NULL, created_at_ms INTEGER NOT NULL, item_type TEXT NOT NULL, item_json TEXT NOT NULL, PRIMARY KEY (thread_id, item_id))`,
	)
	for _, tid := range []string{threadA, threadB} {
		exec(th,
			fmt.Sprintf(`INSERT INTO thread_turns VALUES ('%s','t1',1,'completed')`, tid),
			fmt.Sprintf(`INSERT INTO thread_turns VALUES ('%s','t2',2,'completed')`, tid),
			fmt.Sprintf(`INSERT INTO thread_items VALUES ('%s','t1','i1',1,1,'{}')`, tid),
			fmt.Sprintf(`INSERT INTO thread_items VALUES ('%s','t2','i2',2,2,'{}')`, tid),
			fmt.Sprintf(`INSERT INTO thread_history_projection_state VALUES ('%s',123,3)`, tid),
			fmt.Sprintf(`INSERT INTO thread_realtime_items VALUES ('%s','r1',1,1,'x','{}')`, tid),
		)
	}

	tm, err := sql.Open("sqlite", filepath.Join(home, "turn_metadata_1.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer tm.Close()
	exec(tm,
		`CREATE TABLE turns (id INTEGER PRIMARY KEY, rollout TEXT NOT NULL, turn_id TEXT NOT NULL, position INTEGER NOT NULL, final_agent_ordinal INTEGER, UNIQUE(rollout,turn_id))`,
		`CREATE TABLE facts (turn INTEGER NOT NULL REFERENCES turns(id) ON DELETE CASCADE, ordinal INTEGER NOT NULL, fact_index INTEGER NOT NULL, item_id TEXT, payload BLOB, PRIMARY KEY(turn,ordinal,fact_index))`,
	)
	for i, tid := range []string{threadA, threadB} {
		base := i * 10
		exec(tm,
			fmt.Sprintf(`INSERT INTO turns VALUES (%d,'%s','t1',1,1)`, base+1, tid),
			fmt.Sprintf(`INSERT INTO turns VALUES (%d,'%s','t2',2,2)`, base+2, tid),
			fmt.Sprintf(`INSERT INTO facts VALUES (%d,1,0,'i1',NULL)`, base+1),
			fmt.Sprintf(`INSERT INTO facts VALUES (%d,2,0,'i2',NULL)`, base+2),
		)
	}
}

func countRows(t *testing.T, dbPath, query string, args ...any) int {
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

func TestCleanThreadProjections(t *testing.T) {
	home := t.TempDir()
	const threadA = testThreadID
	const threadB = "other-thread"
	createProjectionDBs(t, home, threadA, threadB)

	got, err := CleanThreadProjections(home, threadA)
	if err != nil {
		t.Fatal(err)
	}
	if got.ThreadTurns != 2 || got.ThreadItems != 2 || got.ThreadRealtimeItems != 1 ||
		got.ProjectionStates != 1 || got.MetadataTurns != 2 || got.MetadataFacts != 2 || got.Total() != 10 {
		t.Fatalf("cleanup counts = %+v", got)
	}
	thPath := filepath.Join(home, "thread_history_1.sqlite")
	tmPath := filepath.Join(home, "turn_metadata_1.sqlite")
	for _, q := range []string{
		`SELECT COUNT(*) FROM thread_turns WHERE thread_id='` + threadA + `'`,
		`SELECT COUNT(*) FROM thread_items WHERE thread_id='` + threadA + `'`,
		`SELECT COUNT(*) FROM thread_realtime_items WHERE thread_id='` + threadA + `'`,
		`SELECT COUNT(*) FROM thread_history_projection_state WHERE thread_id='` + threadA + `'`,
	} {
		if n := countRows(t, thPath, q); n != 0 {
			t.Fatalf("%s = %d, want 0", q, n)
		}
	}
	for _, q := range []string{
		`SELECT COUNT(*) FROM turns WHERE rollout='` + threadA + `'`,
		`SELECT COUNT(*) FROM facts f JOIN turns t ON f.turn=t.id WHERE t.rollout='` + threadA + `'`,
	} {
		if n := countRows(t, tmPath, q); n != 0 {
			t.Fatalf("%s = %d, want 0", q, n)
		}
	}
	// Unrelated threads stay intact.
	if n := countRows(t, thPath, `SELECT COUNT(*) FROM thread_items WHERE thread_id=?`, threadB); n != 2 {
		t.Fatalf("other thread items = %d, want 2", n)
	}
	if n := countRows(t, tmPath, `SELECT COUNT(*) FROM turns WHERE rollout=?`, threadB); n != 2 {
		t.Fatalf("other thread turns = %d, want 2", n)
	}
	if n := countRows(t, tmPath, `SELECT COUNT(*) FROM facts f JOIN turns t ON f.turn=t.id WHERE t.rollout=?`, threadB); n != 2 {
		t.Fatalf("other thread facts = %d, want 2", n)
	}

	// Idempotent: nothing left to delete.
	again, err := CleanThreadProjections(home, threadA)
	if err != nil || again.Total() != 0 {
		t.Fatalf("second cleanup = %+v, err=%v", again, err)
	}

	// Missing databases are skipped without creating files.
	empty := t.TempDir()
	if c, err := CleanThreadProjections(empty, threadA); err != nil || c.Total() != 0 {
		t.Fatalf("missing db cleanup = %+v, err=%v", c, err)
	}
	if _, err := os.Stat(filepath.Join(empty, "thread_history_1.sqlite")); !os.IsNotExist(err) {
		t.Fatal("cleanup must not create missing projection db")
	}
}

func TestResolveHomeForCodexAndDucx(t *testing.T) {
	base := t.TempDir()
	if err := os.MkdirAll(filepath.Join(base, ".baidu-cx"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", base)
	t.Setenv(HomeEnv, "")
	if got, want := ResolveHome("", "/usr/local/bin/codex"), filepath.Join(base, ".codex"); got != want {
		t.Fatalf("codex home = %q, want %q", got, want)
	}
	if got, want := ResolveHome("", "/opt/baidu-cx/bin/ducx"), filepath.Join(base, ".baidu-cx"); got != want {
		t.Fatalf("ducx home = %q, want %q", got, want)
	}
	// Explicit cli.home always wins.
	if got := ResolveHome("/custom/home", "/opt/ducx"); got != "/custom/home" {
		t.Fatalf("explicit home = %q", got)
	}
}
