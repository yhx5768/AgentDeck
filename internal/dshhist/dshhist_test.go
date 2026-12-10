package dshhist

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/klauspost/compress/zstd"
)

func TestParseLiveAdapt(t *testing.T) {
	tx := NewToolTx()
	lines := []string{
		`{"type":"session","sessionId":"session-abc","cwd":"/tmp/ws"}`,
		`{"type":"status","phase":"turn_start","turn":1}`,
		`{"type":"status","phase":"step_start","turn":1,"step":1}`,
		`{"type":"thinking","text":""}`,
		`{"type":"thinking","text":"let me look"}`,
		`{"type":"tool_call","callId":"call_1","tool":"bash","input":{"command":"ls"}}`,
		`{"type":"tool_result","callId":"call_1","status":"completed","result":"a.txt"}`,
		`{"type":"text","text":"done"}`,
		`{"type":"status","phase":"step_end","turn":1,"step":1,"usage":{"inputTokens":10,"outputTokens":2,"cacheReadTokens":3}}`,
		`{"type":"tool_call","callId":"call_1","tool":"bash","input":{"command":"ls"}}`,
		`{"type":"tool_result","callId":"call_1","status":"completed","result":"a.txt"}`,
		`{"type":"status","phase":"turn_end","turn":1,"reason":{"kind":"completed"}}`,
		`{"type":"final","sessionId":"session-abc","reason":{"kind":"completed"},"text":"done"}`,
	}
	var payloads []any
	var sid string
	for _, line := range lines {
		ev, ok := ParseLive([]byte(line))
		if !ok {
			t.Fatalf("line did not parse: %s", line)
		}
		if s := ev.SessionIDOf(); s != "" {
			sid = s
		}
		payloads = append(payloads, ev.Adapt(tx)...)
	}
	if sid != "session-abc" {
		t.Fatalf("session id = %q", sid)
	}
	// thinking + tool_use + tool_result + text + usage = 5. Empty thinking and
	// the duplicated call/result pair must not add payloads.
	if len(payloads) != 5 {
		t.Fatalf("payload count = %d, want 5: %#v", len(payloads), payloads)
	}
	if got := blockType(t, payloads[0]); got != "thinking" {
		t.Fatalf("first block type = %q", got)
	}
	if got := blockType(t, payloads[1]); got != "tool_use" {
		t.Fatalf("second block type = %q", got)
	}
	if got := payloadType(t, payloads[2]); got != "user" {
		t.Fatalf("third payload type = %q", got)
	}
	if got := blockType(t, payloads[3]); got != "text" {
		t.Fatalf("fourth block type = %q", got)
	}
	usage := payloads[4].(map[string]any)["message"].(map[string]any)["usage"].(map[string]any)
	if usage["input_tokens"] != int64(10) || usage["cache_read_input_tokens"] != int64(3) {
		t.Fatalf("usage = %#v", usage)
	}
}

func TestParseLiveError(t *testing.T) {
	ev, ok := ParseLive([]byte(`{"type":"error","message":"MISSING_CREDENTIAL: no key"}`))
	if !ok || ev.ErrorMessage() != "MISSING_CREDENTIAL: no key" {
		t.Fatalf("error line = %#v ok=%v", ev, ok)
	}
	ev, _ = ParseLive([]byte(`{"type":"status","phase":"turn_end","turn":1,"reason":{"kind":"error","error":{"message":"boom"}}}`))
	if got := ev.ErrorMessage(); got != "boom" {
		t.Fatalf("turn_end error = %q", got)
	}
	ev, _ = ParseLive([]byte(`{"type":"status","phase":"turn_end","turn":1,"reason":{"kind":"completed"}}`))
	if got := ev.ErrorMessage(); got != "" {
		t.Fatalf("clean turn_end reported error %q", got)
	}
}

func blockType(t *testing.T, payload any) string {
	t.Helper()
	m, ok := payload.(map[string]any)
	if !ok {
		t.Fatalf("payload is not a map: %#v", payload)
	}
	msg, _ := m["message"].(map[string]any)
	content, _ := msg["content"].([]any)
	if len(content) == 0 {
		return ""
	}
	b, _ := content[0].(map[string]any)
	s, _ := b["type"].(string)
	return s
}

func payloadType(t *testing.T, payload any) string {
	t.Helper()
	m, ok := payload.(map[string]any)
	if !ok {
		t.Fatalf("payload is not a map: %#v", payload)
	}
	s, _ := m["type"].(string)
	return s
}

func TestParseSessionAndToEvents(t *testing.T) {
	home := t.TempDir()
	dir := filepath.Join(home, "sessions", "--tmp-ws--", "session-1")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	lines := []string{
		`{"type":"session","version":4,"id":"session-1","createdAt":1700000000000,"cwd":"/tmp/ws"}`,
		`{"type":"session/title","seq":1,"time":1700000000100,"data":{"title":"fix the bug"}}`,
		`{"type":"user/message","seq":2,"time":1700000000200,"data":{"id":"u1","role":"user","source":{"kind":"user"},"content":[{"type":"text","text":"please fix it"}]},"surfaceOp":"append"}`,
		`{"type":"user/message","seq":3,"time":1700000000250,"data":{"id":"u2","role":"user","source":{"kind":"tool"},"content":[{"type":"text","text":"tool plumbing"}]},"surfaceOp":"append"}`,
		`{"type":"assistant/message","seq":4,"time":1700000001000,"data":{"turn":1,"step":1,"message":{"id":"m1","role":"assistant","source":{"model":"deepseek-v4-flash","provider":"deepseek-official"},"content":[{"type":"reasoning","text":"thinking…"},{"type":"text","text":"I'll look."},{"type":"tool-call","id":"c1","name":"bash","arguments":"{\"command\":\"ls\"}"}]},"usage":{"inputTokens":100,"outputTokens":10,"cacheReadTokens":5,"reasoningTokens":2}}}`,
		`{"type":"tool/result","seq":5,"time":1700000001100,"data":{"message":{"toolCallId":"c1","content":[{"type":"text","text":"a.txt"}],"isError":false}},"surfaceOp":"append"}`,
		`{"type":"tool/result","seq":6,"time":1700000001200,"data":{"message":{"toolCallId":"c1","content":[{"type":"text","text":"replaced by compaction"}],"isError":false}},"surfaceOp":"replace"}`,
		`{"type":"assistant/message","seq":7,"time":1700000002000,"data":{"turn":1,"step":2,"message":{"id":"m2","role":"assistant","source":{"model":"deepseek-v4-flash"},"content":[{"type":"text","text":"fixed"}]},"usage":{"inputTokens":20,"outputTokens":3}}}`,
	}
	var buf bytes.Buffer
	zw, err := zstd.NewWriter(&buf)
	if err != nil {
		t.Fatal(err)
	}
	for _, l := range lines {
		if _, err := zw.Write([]byte(l + "\n")); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "session.v4.jsonl.zstd")
	if err := os.WriteFile(path, buf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}

	sess, err := FetchSessionIn(home, "session-1")
	if err != nil {
		t.Fatal(err)
	}
	if sess.Title != "fix the bug" || sess.Cwd != "/tmp/ws" {
		t.Fatalf("header = %#v", sess)
	}
	if got := sess.Created.UnixMilli(); got != 1700000000000 {
		t.Fatalf("created = %d", got)
	}
	// user + assistant text + thinking + tool_use + tool_result(text) +
	// assistant text; the tool-sourced user message and the replaced result
	// are dropped.
	kinds := []string{}
	for _, m := range sess.Messages {
		kinds = append(kinds, m.Kind)
	}
	want := []string{"user", "thinking", "assistant", "toolUse", "toolResult", "assistant"}
	if len(kinds) != len(want) {
		t.Fatalf("message kinds = %v, want %v", kinds, want)
	}
	for i := range want {
		if kinds[i] != want[i] {
			t.Fatalf("message kinds = %v, want %v", kinds, want)
		}
	}
	if len(sess.Steps) != 2 {
		t.Fatalf("steps = %d", len(sess.Steps))
	}
	if sess.Steps[0].Usage["reasoning_tokens"] != int64(2) {
		t.Fatalf("step usage = %#v", sess.Steps[0].Usage)
	}

	evs := sess.ToEvents()
	// 1 user + 3 assistant blocks + 1 tool result + 2 usage frames = 8.
	if len(evs) != 8 {
		t.Fatalf("events = %d", len(evs))
	}
	if evs[0].Kind != "user" {
		t.Fatalf("first event kind = %q", evs[0].Kind)
	}
	var userData map[string]string
	if err := json.Unmarshal(evs[0].Data, &userData); err != nil || userData["text"] != "please fix it" {
		t.Fatalf("user data = %s", evs[0].Data)
	}
	// The replay usage frames must carry the real counters, not zeros: the
	// step usage is already normalized, and re-normalizing it would read
	// camelCase keys that are gone (bitten once in the e2e run).
	var usagePayload map[string]any
	if err := json.Unmarshal(evs[len(evs)-2].Data, &usagePayload); err != nil {
		t.Fatal(err)
	}
	umsg, _ := usagePayload["message"].(map[string]any)
	uusage, _ := umsg["usage"].(map[string]any)
	num := func(v any) int64 { f, _ := v.(float64); return int64(f) }
	if num(uusage["input_tokens"]) != 100 || num(uusage["cache_read_input_tokens"]) != 5 {
		t.Fatalf("replay usage frame = %#v", uusage)
	}

	agg := ScanSession(sess)
	if agg.Counted != 3 { // one user prompt + two assistant steps
		t.Fatalf("counted = %d", agg.Counted)
	}
	if agg.ToolUsage["bash"] != 1 {
		t.Fatalf("tool usage = %#v", agg.ToolUsage)
	}
	mu := agg.ModelUsage["deepseek-v4-flash"]
	if mu.InputTokens != 120 || mu.OutputTokens != 13 || mu.CacheReadTokens != 5 || mu.ReasoningTokens != 2 {
		t.Fatalf("model usage = %#v", mu)
	}
	if mu.Messages != 2 {
		t.Fatalf("model messages = %d", mu.Messages)
	}
}

func TestListHomeAndPreview(t *testing.T) {
	home := t.TempDir()
	writeSession := func(slug, id string, createdMs int64, userText string) {
		t.Helper()
		dir := filepath.Join(home, "sessions", slug, id)
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		var buf bytes.Buffer
		zw, _ := zstd.NewWriter(&buf)
		lines := []string{
			`{"type":"session","version":4,"id":"` + id + `","createdAt":` + itoa(createdMs) + `,"cwd":"/tmp/ws"}`,
			`{"type":"user/message","time":` + itoa(createdMs+10) + `,"data":{"id":"u1","source":{"kind":"user"},"content":[{"type":"text","text":"` + userText + `"}]},"surfaceOp":"append"}`,
			`{"type":"assistant/message","time":` + itoa(createdMs+20) + `,"data":{"turn":1,"step":1,"message":{"id":"m1","content":[{"type":"text","text":"reply"}]}}}`,
		}
		for _, l := range lines {
			zw.Write([]byte(l + "\n"))
		}
		zw.Close()
		if err := os.WriteFile(filepath.Join(dir, "session.v4.jsonl.zstd"), buf.Bytes(), 0o600); err != nil {
			t.Fatal(err)
		}
		// Backdate the mtime so Updated ordering is deterministic.
		tm := time.UnixMilli(createdMs + 20)
		_ = os.Chtimes(filepath.Join(dir, "session.v4.jsonl.zstd"), tm, tm)
	}
	writeSession("--tmp-ws--", "session-old", 1700000000000, "old prompt")
	writeSession("--tmp-ws--", "session-new", 1700000100000, "new prompt")

	list, err := ListHome(home)
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 2 {
		t.Fatalf("list = %d", len(list))
	}
	if list[0].ID != "session-new" {
		t.Fatalf("newest first: %#v", list[0])
	}
	if list[0].Title != "new prompt" {
		t.Fatalf("fallback title = %q", list[0].Title)
	}

	sess, err := FetchSessionIn(home, "session-new")
	if err != nil {
		t.Fatal(err)
	}
	preview := sess.Preview(10)
	if len(preview) != 2 || preview[0].Role != "user" || preview[1].Role != "assistant" {
		t.Fatalf("preview = %#v", preview)
	}
}
