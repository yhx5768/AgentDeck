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

func TestEnginePromptTextHandoff(t *testing.T) {
	msg := Message{
		Text:    "继续",
		Handoff: "用户：之前的问题\n助手：之前的结果",
		Files:   []UploadedFile{{Name: "a.txt", Path: "/tmp/a.txt"}},
	}
	plain := turnText(msg)
	if strings.Contains(plain, "cc-webui-handoff") {
		t.Fatalf("turnText must stay clean for persisted echo: %q", plain)
	}
	sent := enginePromptText(msg)
	if !strings.Contains(sent, "<cc-webui-handoff>") || !strings.Contains(sent, "之前的问题") ||
		!strings.Contains(sent, "继续") || !strings.Contains(sent, "/tmp/a.txt") {
		t.Fatalf("engine prompt missing handoff/content: %q", sent)
	}
	if !strings.HasSuffix(sent, plain) {
		t.Fatalf("handoff must prefix the original turn text: %q", sent)
	}
	if got := enginePromptText(Message{Text: "hi"}); got != "hi" {
		t.Fatalf("no handoff = %q", got)
	}
}

func TestEmitPersistsDurableStreamOnly(t *testing.T) {
	dir := t.TempDir()
	cfg := &config.Config{DataDir: dir}
	cm := config.NewManager(dir+"/config.yaml", cfg)
	st, err := store.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	m := NewManager(cm, st)
	defer m.Close()

	assistant := map[string]any{
		"type": "assistant",
		"message": map[string]any{
			"role":    "assistant",
			"content": []any{map[string]any{"type": "text", "text": "hello"}},
		},
	}
	m.emit("s1", "stream", assistant)
	m.emit("s1", "stream", map[string]any{"type": "stream_event", "event": map[string]any{"type": "content_block_delta"}})
	m.emit("s1", "stream", map[string]any{"type": "oc_text_delta", "delta": "h"})
	m.emit("s1", "stream", map[string]any{"type": "pi_stream_start", "streamID": "p1"})
	m.emit("s1", "stream", map[string]any{"type": "pi_text_delta", "streamID": "p1", "index": 0, "delta": "p"})
	m.emit("s1", "stream", map[string]any{"type": "pi_thinking_delta", "streamID": "p1", "index": 0, "delta": "t"})
	m.emit("s1", "stream", map[string]any{"type": "pi_stream_complete", "streamID": "p1"})
	m.emit("s1", "stream", map[string]any{"type": "pi_summary", "subtype": "compaction", "summary": "早期摘要", "tokensBefore": 42000})
	m.emit("s1", "stream", map[string]any{
		"type":    "user",
		"message": map[string]any{"role": "user", "content": []any{map[string]any{"type": "tool_result", "content": "ok"}}},
	})
	got, err := st.CanonicalEvents("s1")
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 3 {
		t.Fatalf("canonical events = %d, want 3 (assistant + pi_summary + user)", len(got))
	}
	if !strings.Contains(string(got[0].Data), "hello") {
		t.Fatalf("first event = %s", got[0].Data)
	}
	var d map[string]any
	if err := json.Unmarshal(got[1].Data, &d); err != nil || d["type"] != "pi_summary" {
		t.Fatalf("second event = %s", got[1].Data)
	}
	if err := json.Unmarshal(got[2].Data, &d); err != nil || d["type"] != "user" {
		t.Fatalf("third event = %s", got[2].Data)
	}
	// Transient event still reaches subscribers live.
	ch, unsub := m.Subscribe("s1")
	defer unsub()
	m.emit("s1", "stream", map[string]any{"type": "stream_event"})
	select {
	case ev := <-ch:
		if ev.Kind != "stream" {
			t.Fatalf("live event kind = %q", ev.Kind)
		}
	case <-time.After(time.Second):
		t.Fatal("live transient stream event was not broadcast")
	}
}

func TestWorkInjectsHandoffAndClearsItAfterNativeSID(t *testing.T) {
	dir := t.TempDir()
	promptFile := filepath.Join(dir, "prompt.txt")
	script := filepath.Join(dir, "fake-claude.sh")
	body := "#!/bin/sh\ncat > " + promptFile + "\n" +
		"printf '%s\\n' '{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"new-sid\"}'\n" +
		"printf '%s\\n' '{\"type\":\"assistant\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"ok\"}]}}'\n" +
		"printf '%s\\n' '{\"type\":\"result\",\"subtype\":\"success\"}'\n"
	if err := os.WriteFile(script, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	cfg := &config.Config{
		DataDir: dir,
		CLIs:    []config.CLI{{Name: "claude", Kind: config.KindClaude, Path: script}},
		Providers: []config.Provider{{
			Name: "gw", Kind: config.KindClaude, Models: []config.Model{{Name: "m1"}},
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
	now := time.Now()
	sess := &store.Session{
		ID: "s1", Name: "s1", CLI: "claude", Provider: "gw", Cwd: dir,
		CreatedAt: now, UpdatedAt: now,
		Segments: []store.SessionSegment{{
			Engine: config.KindClaude, CLI: "claude", Provider: "gw",
			Cwd: dir, StartedAt: now, Materialized: true, SwitchID: "sw1",
		}},
	}
	if err := st.Upsert(sess, nil); err != nil {
		t.Fatal(err)
	}
	if err := st.SetHandoff("s1", "sw1", "用户：之前的问题\n助手：之前的结果"); err != nil {
		t.Fatal(err)
	}
	if err := m.Enqueue("s1", Message{Text: "继续"}); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		cur := st.Get("s1")
		if cur != nil && cur.ClaudeSessionID == "new-sid" && !m.Busy("s1") {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	raw, err := os.ReadFile(promptFile)
	if err != nil {
		t.Fatalf("fake CLI did not receive prompt: %v", err)
	}
	prompt := string(raw)
	if !strings.Contains(prompt, "<cc-webui-handoff>") || !strings.Contains(prompt, "之前的结果") ||
		!strings.Contains(prompt, "继续") {
		t.Fatalf("prompt missing handoff: %q", prompt)
	}
	cur := st.Get("s1")
	if cur.ClaudeSessionID != "new-sid" || cur.Segments[0].NativeSessionID != "new-sid" {
		t.Fatalf("native sid after turn = %q / %+v", cur.ClaudeSessionID, cur.Segments)
	}
	if _, _, ok, _ := st.PeekHandoff("s1"); ok {
		t.Fatal("handoff must be cleared after native sid assigned")
	}
	canon, err := st.CanonicalEvents("s1")
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, ev := range canon {
		if strings.Contains(string(ev.Data), `"text":"ok"`) {
			found = true
		}
	}
	if !found {
		t.Fatalf("live assistant event was not persisted: %+v", canon)
	}
}
