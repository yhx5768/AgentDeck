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

// TestRunPiTurnEmitsLiveStreamAndDurableCanonicalBlocks drives runPiTurn end to
// end with a fake `pi --mode json` executable. It pins the streaming contract:
//
//   - text/thinking deltas reach live subscribers with a streamID/index/delta
//     before the complete assistant events;
//   - the complete assistant blocks carry matching pi_stream_id/pi_index and are
//     followed by pi_stream_complete;
//   - durable canonical storage holds ONLY the complete assistant blocks (no
//     deltas / control events), so refresh replay renders the final answer with
//     no duplicates.
func TestRunPiTurnEmitsLiveStreamAndDurableCanonicalBlocks(t *testing.T) {
	dir := t.TempDir()
	bin := filepath.Join(dir, "fake-pi.sh")
	fixture := strings.Join([]string{
		`{"type":"session","version":3,"id":"pi-sid-1","cwd":"` + dir + `"}`,
		`{"type":"agent_start"}`,
		`{"type":"turn_start"}`,
		`{"type":"message_start","message":{"role":"assistant","model":"m1","provider":"opencode-go","stopReason":"pending","content":[]}}`,
		`{"type":"message_update","assistantMessageEvent":{"type":"thinking_start","contentIndex":0}}`,
		`{"type":"message_update","assistantMessageEvent":{"type":"thinking_delta","contentIndex":0,"delta":"想"}}`,
		`{"type":"message_update","assistantMessageEvent":{"type":"thinking_delta","contentIndex":0,"delta":"法"}}`,
		`{"type":"message_update","assistantMessageEvent":{"type":"thinking_end","contentIndex":0}}`,
		`{"type":"message_update","assistantMessageEvent":{"type":"text_start","contentIndex":1}}`,
		`{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":1,"delta":"你好"}}`,
		`{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":1,"delta":"！"}}`,
		`{"type":"message_update","assistantMessageEvent":{"type":"text_end","contentIndex":1}}`,
		`{"type":"message_end","message":{"role":"assistant","responseId":"r1","model":"m1","provider":"opencode-go","stopReason":"stop","content":[{"type":"thinking","thinking":"想法"},{"type":"text","text":"你好！"}],"usage":{"input":10,"output":5,"reasoning":1,"cacheRead":2,"cacheWrite":0,"totalTokens":18}}}`,
		`{"type":"turn_end"}`,
		`{"type":"agent_end","willRetry":false}`,
		`{"type":"agent_settled","aborted":false}`,
	}, "\n") + "\n"
	script := "#!/bin/sh\ncat >/dev/null\ncat <<'PIEOF'\n" + fixture + "PIEOF\n"
	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}

	cfg := &config.Config{
		DataDir: dir,
		CLIs: []config.CLI{{
			Name: "pi", Kind: config.KindPi, Path: bin,
			PermissionMode: "bypassPermissions",
		}},
		Providers: []config.Provider{{
			Name: "pi-opencode-go", Kind: config.KindPi, ProviderID: "opencode-go",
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

	const sid = "s-pi"
	now := time.Now()
	sess := &store.Session{
		ID: sid, Name: "pi stream", CLI: "pi", Provider: "pi-opencode-go", Cwd: dir,
		CreatedAt: now, UpdatedAt: now,
		Segments: []store.SessionSegment{{
			Engine: config.KindPi, CLI: "pi", Provider: "pi-opencode-go",
			Cwd: dir, StartedAt: now, Materialized: true,
		}},
	}
	if err := st.Upsert(sess, nil); err != nil {
		t.Fatal(err)
	}

	ch, unsub := m.Subscribe(sid)
	defer unsub()
	if err := m.Enqueue(sid, Message{Text: "hi"}); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		cur := st.Get(sid)
		if cur != nil && cur.ClaudeSessionID == "pi-sid-1" && !m.Busy(sid) {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	cur := st.Get(sid)
	if cur == nil || cur.ClaudeSessionID != "pi-sid-1" {
		t.Fatalf("pi session id = %v, busy=%v", cur, m.Busy(sid))
	}
	if m.Busy(sid) {
		t.Fatal("turn did not finish")
	}

	type gotEvent struct {
		kind string
		data map[string]any
	}
	var evs []gotEvent
	for {
		select {
		case ev := <-ch:
			var d map[string]any
			if len(ev.Data) > 0 {
				_ = json.Unmarshal(ev.Data, &d)
			}
			evs = append(evs, gotEvent{ev.Kind, d})
		default:
			goto drained
		}
	}
drained:

	var startID, completeID string
	var thinkBuf, textBuf string
	var thinkIdx, textIdx []float64
	var canonical []map[string]any
	var order []string
	for _, ev := range evs {
		if ev.kind != "stream" {
			continue
		}
		typ, _ := ev.data["type"].(string)
		switch typ {
		case "pi_stream_start":
			startID, _ = ev.data["streamID"].(string)
			order = append(order, typ)
		case "pi_thinking_delta":
			if ev.data["streamID"] != startID {
				t.Fatalf("thinking delta stream id = %v, want %q", ev.data["streamID"], startID)
			}
			d, _ := ev.data["delta"].(string)
			thinkBuf += d
			thinkIdx = append(thinkIdx, ev.data["index"].(float64))
			order = append(order, typ)
		case "pi_text_delta":
			if ev.data["streamID"] != startID {
				t.Fatalf("text delta stream id = %v, want %q", ev.data["streamID"], startID)
			}
			d, _ := ev.data["delta"].(string)
			textBuf += d
			textIdx = append(textIdx, ev.data["index"].(float64))
			order = append(order, typ)
		case "pi_stream_complete":
			completeID, _ = ev.data["streamID"].(string)
			order = append(order, typ)
		case "assistant":
			canonical = append(canonical, ev.data)
			order = append(order, "assistant")
		}
	}
	if startID == "" || completeID != startID {
		t.Fatalf("stream ids start=%q complete=%q (order=%v)", startID, completeID, order)
	}
	if thinkBuf != "想法" || textBuf != "你好！" {
		t.Fatalf("deltas thinking=%q text=%q", thinkBuf, textBuf)
	}
	for _, ix := range thinkIdx {
		if ix != 0 {
			t.Fatalf("thinking index = %v, want 0", ix)
		}
	}
	for _, ix := range textIdx {
		if ix != 1 {
			t.Fatalf("text index = %v, want 1", ix)
		}
	}
	first := func(typ string) int {
		for i, x := range order {
			if x == typ {
				return i
			}
		}
		return -1
	}
	if !(first("pi_stream_start") < first("pi_thinking_delta") &&
		first("pi_thinking_delta") < first("pi_text_delta") &&
		first("pi_text_delta") < first("assistant") &&
		first("assistant") < first("pi_stream_complete")) {
		t.Fatalf("event order = %v", order)
	}
	if len(canonical) != 2 {
		t.Fatalf("canonical assistant payloads = %d, want 2: %v", len(canonical), canonical)
	}
	wants := []struct {
		typ string
		idx float64
	}{{"thinking", 0}, {"text", 1}}
	for i, w := range wants {
		msg, _ := canonical[i]["message"].(map[string]any)
		blocks, _ := msg["content"].([]any)
		if len(blocks) != 1 {
			t.Fatalf("assistant %d content = %v", i, msg["content"])
		}
		block := blocks[0].(map[string]any)
		if block["type"] != w.typ {
			t.Fatalf("assistant %d block type = %v, want %s", i, block["type"], w.typ)
		}
		if block["pi_stream_id"] != startID || block["pi_index"].(float64) != w.idx {
			t.Fatalf("assistant %d metadata = %v, want %q/%v", i, block, startID, w.idx)
		}
	}
	if got, _ := canonical[0]["message"].(map[string]any)["content"].([]any)[0].(map[string]any)["thinking"].(string); got != "想法" {
		t.Fatalf("canonical thinking = %q", got)
	}
	if got, _ := canonical[1]["message"].(map[string]any)["content"].([]any)[0].(map[string]any)["text"].(string); got != "你好！" {
		t.Fatalf("canonical text = %q", got)
	}

	// Delta/control events are live-only: neither the canonical SQLite store nor
	// the JSONL event log may contain them (refresh replays complete blocks only).
	canon, err := st.CanonicalEvents(sid)
	if err != nil {
		t.Fatal(err)
	}
	assistantCount := 0
	for _, ev := range canon {
		var m map[string]any
		_ = json.Unmarshal(ev.Data, &m)
		typ, _ := m["type"].(string)
		if typ == "assistant" {
			assistantCount++
			continue
		}
		t.Fatalf("canonical store holds non-assistant event: %s", ev.Data)
	}
	if assistantCount != 2 {
		t.Fatalf("canonical assistant rows = %d, want 2", assistantCount)
	}
	stored, err := st.Events(sid)
	if err != nil {
		t.Fatal(err)
	}
	for _, ev := range stored {
		if ev.Kind == "stream" || strings.Contains(string(ev.Data), "pi_stream") ||
			strings.Contains(string(ev.Data), "pi_text_delta") || strings.Contains(string(ev.Data), "pi_thinking_delta") {
			t.Fatalf("event log holds transient stream payload: kind=%s data=%s", ev.Kind, ev.Data)
		}
	}
}
