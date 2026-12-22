package runner

import (
	"encoding/json"
	"testing"
	"time"

	"cc-webui/internal/config"
	"cc-webui/internal/store"
)

func TestGroupForwardMemberPiStreamingEvents(t *testing.T) {
	dir := t.TempDir()
	st, err := store.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	m := NewManager(config.NewManager("", &config.Config{DataDir: dir}), st)
	mb := &GroupMember{ID: "m1", Name: "Pi"}
	ch, unsub := m.SubscribeGroup("g1")
	defer unsub()

	next := func() GroupEvent {
		t.Helper()
		select {
		case ev := <-ch:
			var ge GroupEvent
			if err := json.Unmarshal(ev.Data, &ge); err != nil {
				t.Fatalf("decode group event: %v", err)
			}
			return ge
		case <-time.After(time.Second):
			t.Fatal("timed out waiting for group event")
		}
		return GroupEvent{}
	}
	streamEv := func(v any) *store.Event {
		raw, _ := json.Marshal(v)
		return &store.Event{Kind: "stream", Data: raw}
	}

	var texts []string
	// Pi text delta → member_delta, not appended to persisted member texts.
	m.groupForwardMemberEvent("g1", "t1", mb, streamEv(map[string]any{
		"type": "pi_text_delta", "streamID": "s1", "index": 1, "delta": "你",
	}), &texts)
	if ge := next(); ge.Type != "member_delta" || ge.MemberID != "m1" || ge.StreamID != "s1" || ge.Index != 1 || ge.Delta != "你" {
		t.Fatalf("member_delta = %+v", ge)
	}
	if len(texts) != 0 {
		t.Fatalf("delta appended to final texts: %v", texts)
	}
	// Thinking delta stays out of the group timeline (no broadcast).
	m.groupForwardMemberEvent("g1", "t1", mb, streamEv(map[string]any{
		"type": "pi_thinking_delta", "streamID": "s1", "index": 0, "delta": "想",
	}), &texts)
	select {
	case ev := <-ch:
		t.Fatalf("thinking delta should not broadcast: %s", ev.Data)
	case <-time.After(50 * time.Millisecond):
	}
	// Discard/complete clean up live partials by stream id.
	m.groupForwardMemberEvent("g1", "t1", mb, streamEv(map[string]any{
		"type": "pi_stream_discard", "streamID": "s1",
	}), &texts)
	if ge := next(); ge.Type != "member_stream_discard" || ge.StreamID != "s1" || ge.MemberID != "m1" {
		t.Fatalf("member_stream_discard = %+v", ge)
	}
	// Completed Pi text block carries pi_stream_id / pi_index for live replacement
	// and is appended to the persisted member texts.
	asst := map[string]any{
		"type": "assistant",
		"message": map[string]any{
			"role": "assistant",
			"content": []any{map[string]any{
				"type": "text", "text": "你好！", "pi_stream_id": "s1", "pi_index": 1,
			}},
		},
	}
	m.groupForwardMemberEvent("g1", "t1", mb, streamEv(asst), &texts)
	if ge := next(); ge.Type != "member_text" || ge.Text != "你好！" || ge.StreamID != "s1" || ge.Index != 1 {
		t.Fatalf("member_text = %+v", ge)
	}
	if len(texts) != 1 || texts[0] != "你好！" {
		t.Fatalf("texts = %v", texts)
	}
	// Non-Pi canonical assistant events still work (no stream metadata).
	m.groupForwardMemberEvent("g1", "t1", mb, streamEv(map[string]any{
		"type": "assistant",
		"message": map[string]any{
			"role":    "assistant",
			"content": []any{map[string]any{"type": "text", "text": "plain"}},
		},
	}), &texts)
	if ge := next(); ge.Type != "member_text" || ge.Text != "plain" || ge.StreamID != "" {
		t.Fatalf("plain member_text = %+v", ge)
	}
	if len(texts) != 2 || texts[1] != "plain" {
		t.Fatalf("texts after plain = %v", texts)
	}
}
