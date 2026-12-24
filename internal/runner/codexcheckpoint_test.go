package runner

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"cc-webui/internal/config"
	"cc-webui/internal/store"
)

func codexRolloutFixtures(now time.Time, entries ...struct{ id, turn, text string }) string {
	lines := []string{
		`{"timestamp":"` + now.UTC().Format(time.RFC3339Nano) + `","ordinal":0,"type":"session_meta","payload":{"id":"thread-test","session_id":"thread-test"}}`,
	}
	ord := 1
	for i, e := range entries {
		turnID := e.turn
		ts := now.Add(time.Duration(i) * time.Minute).UTC().Format(time.RFC3339Nano)
		lines = append(lines,
			`{"timestamp":"`+ts+`","ordinal":`+itoa(ord)+`,"type":"event_msg","payload":{"type":"task_started","turn_id":"`+turnID+`"}}`,
			`{"timestamp":"`+ts+`","ordinal":`+itoa(ord+1)+`,"type":"response_item","payload":{"type":"message","id":"`+e.id+`","role":"user","content":[{"type":"input_text","text":`+mustJSON(e.text)+`}],"internal_chat_message_metadata_passthrough":{"turn_id":"`+turnID+`","content_item_kinds":["user.text"]}}}`,
			`{"timestamp":"`+ts+`","ordinal":`+itoa(ord+2)+`,"type":"event_msg","payload":{"type":"task_complete","turn_id":"`+turnID+`"}}`,
		)
		ord += 3
	}
	return strings.Join(lines, "\n") + "\n"
}

func itoa(n int) string {
	b, _ := json.Marshal(n)
	return string(b)
}

func mustJSON(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

func TestCaptureCodexCheckpointStampsUserEvent(t *testing.T) {
	dir := t.TempDir()
	home := filepath.Join(dir, "codex-home")
	st, err := store.Open(filepath.Join(dir, "data"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	cli := &config.CLI{Name: "codex", Kind: config.KindCodex, Path: "/fake/codex", Home: home}
	cfg := &config.Config{DataDir: dir, CLIs: []config.CLI{*cli}}
	m := NewManager(config.NewManager(filepath.Join(dir, "config.yaml"), cfg), st)
	defer m.Close()

	const sid = "s-codex"
	const threadID = "thread-test"
	now := time.Now()
	rollout := codexRolloutFixtures(now,
		struct{ id, turn, text string }{"msg_old", "turn-1", "old prompt"},
		struct{ id, turn, text string }{"msg_new", "turn-2", "new prompt"},
	)
	rolloutPath := filepath.Join(home, "sessions", "2026", "12", "24", "rollout-2026-12-24T01-00-00-"+threadID+".jsonl")
	if err := os.MkdirAll(filepath.Dir(rolloutPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(rolloutPath, []byte(rollout), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := st.AppendEvent(sid, "user", map[string]any{"text": "new prompt", "source": "user"}); err != nil {
		t.Fatal(err)
	}

	ch, unsub := m.Subscribe(sid)
	defer unsub()
	sess := &store.Session{ID: sid, ClaudeSessionID: threadID}
	m.captureCodexCheckpoint(sid, Message{Text: "new prompt"}, sess, cli, now.Add(time.Minute))

	events, err := st.Events(sid)
	if err != nil {
		t.Fatal(err)
	}
	if len(events) != 1 {
		t.Fatalf("events = %d, want 1", len(events))
	}
	var d map[string]any
	if err := json.Unmarshal(events[0].Data, &d); err != nil {
		t.Fatal(err)
	}
	if d["checkpoint"] != "msg_new" || d["text"] != "new prompt" || d["source"] != "user" {
		t.Fatalf("user event after capture = %+v", d)
	}
	select {
	case ev := <-ch:
		if ev.Kind != "checkpoint" {
			t.Fatalf("broadcast kind = %q, want checkpoint", ev.Kind)
		}
		var cd struct {
			Checkpoint string `json:"checkpoint"`
		}
		_ = json.Unmarshal(ev.Data, &cd)
		if cd.Checkpoint != "msg_new" {
			t.Fatalf("broadcast checkpoint = %q", cd.Checkpoint)
		}
	default:
		t.Fatal("expected transient checkpoint broadcast")
	}
}

// End-to-end through runCodexTurn/Enqueue: a fake codex CLI emits
// thread.started and writes a rollout for the turn's prompt; the stored user
// event must end up with that user message's id as its checkpoint.
func TestRunCodexTurnCapturesCheckpoint(t *testing.T) {
	dir := t.TempDir()
	home := filepath.Join(dir, "codex-home")
	now := time.Now()
	rollout := codexRolloutFixtures(now, struct{ id, turn, text string }{"msg_e2e", "turn-e2e", "hello"})
	rolloutPath := filepath.Join(home, "sessions", "2026", "12", "24", "rollout-2026-12-24T01-00-00-thread-run-1.jsonl")
	script := "#!/bin/sh\n" +
		"cat >/dev/null\n" +
		"mkdir -p " + shellQuotePath(filepath.Dir(rolloutPath)) + "\n" +
		"cat > " + shellQuotePath(rolloutPath) + " <<'ROLLOUT'\n" + rollout + "ROLLOUT\n" +
		"cat <<'CODEXEOF'\n" +
		`{"type":"thread.started","thread_id":"thread-run-1"}` + "\n" +
		`{"type":"turn.started"}` + "\n" +
		`{"type":"turn.completed"}` + "\n" +
		"CODEXEOF\n"
	bin := filepath.Join(dir, "fake-codex.sh")
	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	cfg := &config.Config{
		DataDir: dir,
		CLIs: []config.CLI{{
			Name: "codex", Kind: config.KindCodex, Path: bin, Home: home,
			PermissionMode: "bypassPermissions",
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
	defer st.Close()
	m := NewManager(cm, st)
	defer m.Close()

	const sid = "s-codex-turn"
	cwd := t.TempDir()
	sess := &store.Session{
		ID: sid, Name: "codex", CLI: "codex", Provider: "codex-p", Cwd: cwd,
		CreatedAt: now, UpdatedAt: now,
		Segments: []store.SessionSegment{{
			Engine: config.KindCodex, CLI: "codex", Provider: "codex-p",
			Cwd: cwd, StartedAt: now, Materialized: true,
		}},
	}
	if err := st.Upsert(sess, nil); err != nil {
		t.Fatal(err)
	}
	if err := m.Enqueue(sid, Message{Text: "hello"}); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		cur := st.Get(sid)
		if cur != nil && cur.ClaudeSessionID == "thread-run-1" && !m.Busy(sid) {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if cur := st.Get(sid); cur == nil || cur.ClaudeSessionID != "thread-run-1" {
		t.Fatalf("codex session id not captured")
	}
	events, err := st.Events(sid)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, ev := range events {
		if ev.Kind != "user" {
			continue
		}
		var d map[string]any
		_ = json.Unmarshal(ev.Data, &d)
		if d["text"] == "hello" {
			found = true
			if d["checkpoint"] != "msg_e2e" {
				t.Fatalf("checkpoint = %v, want msg_e2e", d["checkpoint"])
			}
		}
	}
	if !found {
		t.Fatalf("user event not found in %d events", len(events))
	}
}

func shellQuotePath(p string) string {
	return "'" + strings.ReplaceAll(p, "'", `'\''`) + "'"
}
