package runner

import (
	"encoding/json"
	"path/filepath"
	"testing"
	"time"

	"cc-webui/internal/config"
	"cc-webui/internal/opencodev2"
	"cc-webui/internal/store"
)

// TestV2ConsumeMapping feeds a real-shaped v2 event sequence through the turn
// adapter and asserts the canonical blocks the frontend receives: streamed
// text, the full text block, a tool card + result, and the content-less usage
// carry event. It also pins the turn terminal event.
func TestV2ConsumeMapping(t *testing.T) {
	dir := t.TempDir()
	st, err := store.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	cm := config.NewManager(filepath.Join(dir, "config.yaml"), &config.Config{DataDir: dir})
	m := NewManager(cm, st)
	defer m.Close()

	const sid = "s1"
	ch, unsub := m.Subscribe(sid)
	defer unsub()

	turn := newOpenCodeTurnV2(nil, m, sid)
	turn.ocSessionID = "ses_x"

	events := make(chan opencodev2.Event, 16)
	done := make(chan struct{})
	go func() {
		turn.consume(events)
		close(done)
	}()

	mk := func(typ, data string) opencodev2.Event {
		return opencodev2.Event{Type: typ, Data: json.RawMessage(data)}
	}
	feed := []opencodev2.Event{
		mk("session.text.delta", `{"sessionID":"ses_x","assistantMessageID":"msg_a","ordinal":0,"delta":"Hi"}`),
		mk("session.text.ended", `{"sessionID":"ses_x","assistantMessageID":"msg_a","ordinal":0,"text":"Hi there"}`),
		mk("session.tool.called", `{"sessionID":"ses_x","assistantMessageID":"msg_a","id":"call_1","name":"shell","input":{"command":"echo hi"}}`),
		mk("session.tool.success", `{"sessionID":"ses_x","assistantMessageID":"msg_a","id":"call_1","content":[{"type":"text","text":"hi\n"}]}`),
		mk("session.step.ended", `{"sessionID":"ses_x","assistantMessageID":"msg_a","tokens":{"input":10,"output":2,"reasoning":1,"cache":{"read":5,"write":0}}}`),
		mk("session.execution.succeeded", `{"sessionID":"ses_x"}`),
	}
	for _, ev := range feed {
		events <- ev
	}
	close(events)
	<-done

	var got []map[string]any
	for {
		select {
		case ev := <-ch:
			if ev.Kind != "stream" {
				continue
			}
			var d map[string]any
			_ = json.Unmarshal(ev.Data, &d)
			got = append(got, d)
		default:
			goto collected
		}
	}
collected:
	if len(got) != 5 {
		t.Fatalf("stream events = %d, want 5: %+v", len(got), got)
	}
	if got[0]["type"] != "oc_text_delta" || got[0]["partID"] != "msg_a:text-0" {
		t.Fatalf("delta = %+v", got[0])
	}
	// Full text block.
	msg := got[1]["message"].(map[string]any)
	blk := msg["content"].([]any)[0].(map[string]any)
	if blk["type"] != "text" || blk["text"] != "Hi there" || msg["id"] != "msg_a" {
		t.Fatalf("text block = %+v", got[1])
	}
	// Tool card, promoted to the frontend's Bash view.
	msg = got[2]["message"].(map[string]any)
	blk = msg["content"].([]any)[0].(map[string]any)
	if blk["type"] != "tool_use" || blk["name"] != "Bash" || blk["id"] != "call_1" {
		t.Fatalf("tool_use = %+v", blk)
	}
	// Tool result.
	msg = got[3]["message"].(map[string]any)
	blk = msg["content"].([]any)[0].(map[string]any)
	if blk["type"] != "tool_result" || blk["tool_use_id"] != "call_1" {
		t.Fatalf("tool_result = %+v", blk)
	}
	// Usage-only carry event: no message id, empty content, snake_case usage.
	msg = got[4]["message"].(map[string]any)
	if len(msg["content"].([]any)) != 0 || msg["id"] != nil {
		t.Fatalf("usage carry must be id-less and content-less: %+v", msg)
	}
	usage := msg["usage"].(map[string]any)
	if usage["output_tokens"].(float64) != 2 || usage["reasoning_tokens"].(float64) != 1 {
		t.Fatalf("usage = %+v", usage)
	}
	// The execution terminal event closes the turn.
	select {
	case <-turn.turnCh:
	case <-time.After(time.Second):
		t.Fatal("turn was not marked done by session.execution.succeeded")
	}
}

// TestV2ConsumeCodeModeToolName pins the live Code Mode tool name. The v2
// event stream reports the execute tool as `tool` (the exported/replayed
// transcript calls it `execute`); the canonical event must use `execute` so
// the frontend's Code Mode card and A2A send detection work live as well as
// on replay.
func TestV2ConsumeCodeModeToolName(t *testing.T) {
	dir := t.TempDir()
	st, err := store.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	cm := config.NewManager(filepath.Join(dir, "config.yaml"), &config.Config{DataDir: dir})
	m := NewManager(cm, st)
	defer m.Close()

	const sid = "s1"
	ch, unsub := m.Subscribe(sid)
	defer unsub()

	turn := newOpenCodeTurnV2(nil, m, sid)
	events := make(chan opencodev2.Event, 2)
	done := make(chan struct{})
	go func() { turn.consume(events); close(done) }()
	events <- opencodev2.Event{Type: "session.tool.called",
		Data: json.RawMessage(`{"sessionID":"ses_x","assistantMessageID":"msg_a","id":"call_1","name":"tool","input":{"code":"await tools.agentdeck.list_sessions({});"}}`)}
	close(events)
	<-done

	var got map[string]any
	for {
		select {
		case ev := <-ch:
			if ev.Kind != "stream" {
				continue
			}
			_ = json.Unmarshal(ev.Data, &got)
		default:
			goto checked
		}
	}
checked:
	if got == nil || got["type"] != "assistant" {
		t.Fatalf("no assistant event: %+v", got)
	}
	msg := got["message"].(map[string]any)
	blk := msg["content"].([]any)[0].(map[string]any)
	if blk["name"] != "execute" {
		t.Fatalf("code mode tool name = %v, want execute", blk["name"])
	}
}

// TestV2ConsumeStreamsReasoning pins the live-reasoning path. v2 namespaces
// reasoning separately from the answer (session.reasoning.* vs session.text.*),
// so its deltas are safe to forward — and they must be, or the frontend sits
// silent through the model's (often minutes-long) thinking. Each delta becomes
// an oc_reasoning_delta, and the finished part still lands as one canonical
// thinking block whose id matches the deltas' partID, so the frontend's
// liveTake('thinking') pairs and replaces them.
func TestV2ConsumeStreamsReasoning(t *testing.T) {
	dir := t.TempDir()
	st, err := store.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	cm := config.NewManager(filepath.Join(dir, "config.yaml"), &config.Config{DataDir: dir})
	m := NewManager(cm, st)
	defer m.Close()

	const sid = "s1"
	ch, unsub := m.Subscribe(sid)
	defer unsub()

	turn := newOpenCodeTurnV2(nil, m, sid)
	turn.ocSessionID = "ses_x"

	events := make(chan opencodev2.Event, 8)
	done := make(chan struct{})
	go func() {
		turn.consume(events)
		close(done)
	}()

	mk := func(typ, data string) opencodev2.Event {
		return opencodev2.Event{Type: typ, Data: json.RawMessage(data)}
	}
	for _, ev := range []opencodev2.Event{
		mk("session.reasoning.started", `{"sessionID":"ses_x","assistantMessageID":"msg_a","ordinal":0}`),
		mk("session.reasoning.delta", `{"sessionID":"ses_x","assistantMessageID":"msg_a","ordinal":0,"delta":"17*23"}`),
		mk("session.reasoning.delta", `{"sessionID":"ses_x","assistantMessageID":"msg_a","ordinal":0,"delta":" = 391"}`),
		mk("session.reasoning.ended", `{"sessionID":"ses_x","assistantMessageID":"msg_a","ordinal":0,"text":"17*23 = 391"}`),
	} {
		events <- ev
	}
	close(events)
	<-done

	var got []map[string]any
	for {
		select {
		case ev := <-ch:
			if ev.Kind != "stream" {
				continue
			}
			var d map[string]any
			_ = json.Unmarshal(ev.Data, &d)
			got = append(got, d)
		default:
			goto collected
		}
	}
collected:
	if len(got) != 3 {
		t.Fatalf("stream events = %d, want 3: %+v", len(got), got)
	}
	for i, want := range []string{"17*23", " = 391"} {
		if got[i]["type"] != "oc_reasoning_delta" || got[i]["delta"] != want {
			t.Fatalf("reasoning delta %d = %+v", i, got[i])
		}
		if got[i]["partID"] != "msg_a:reasoning-0" {
			t.Fatalf("reasoning delta %d partID = %v", i, got[i]["partID"])
		}
	}
	msg := got[2]["message"].(map[string]any)
	blk := msg["content"].([]any)[0].(map[string]any)
	if blk["type"] != "thinking" || blk["thinking"] != "17*23 = 391" {
		t.Fatalf("thinking block = %+v", blk)
	}
	if blk["id"] != "msg_a:reasoning-0" {
		t.Fatalf("thinking id = %v, must equal the deltas' partID", blk["id"])
	}
}
