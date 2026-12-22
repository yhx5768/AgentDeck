package pihist

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"cc-webui/internal/config"
)

const fixtureSession = `{"type":"session","version":3,"id":"sess-1","timestamp":"2026-12-22T09:00:00.000Z","cwd":"/tmp/proj"}
{"type":"session_info","id":"e1","parentId":null,"timestamp":"2026-12-22T09:00:00.100Z","name":"Pi Test"}
{"type":"message","id":"e2","parentId":"e1","timestamp":"2026-12-22T09:00:01.000Z","message":{"role":"user","content":[{"type":"text","text":"hello pi"}],"timestamp":1797930001000}}
{"type":"message","id":"e3","parentId":"e2","timestamp":"2026-12-22T09:00:02.000Z","message":{"role":"assistant","provider":"opencode-go","model":"m1","content":[{"type":"thinking","thinking":"hmm"},{"type":"toolCall","id":"c1","name":"bash","arguments":{"command":"echo hi"}}],"usage":{"input":100,"output":20,"cacheRead":30,"cacheWrite":5,"reasoning":4,"totalTokens":155},"stopReason":"toolUse","timestamp":1797930002000}}
{"type":"message","id":"e4","parentId":"e3","timestamp":"2026-12-22T09:00:03.000Z","message":{"role":"toolResult","toolCallId":"c1","toolName":"bash","content":[{"type":"text","text":"hi\n"}],"isError":false,"timestamp":1797930003000}}
{"type":"message","id":"branch","parentId":"e3","timestamp":"2026-12-22T09:00:04.000Z","message":{"role":"user","content":"abandoned","timestamp":1797930004000}}
{"type":"message","id":"e5","parentId":"e4","timestamp":"2026-12-22T09:00:05.000Z","message":{"role":"assistant","provider":"opencode-go","model":"m1","content":[{"type":"text","text":"done"},{"type":"text","text":"   "}],"usage":{"input":10,"output":5,"cacheRead":2,"cacheWrite":0,"reasoning":1,"totalTokens":17},"stopReason":"stop","timestamp":1797930005000}}
`

func writePiSession(t *testing.T, home, slug, name, content string) string {
	t.Helper()
	dir := filepath.Join(home, "sessions", slug)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestSessionParseActiveBranchAndEvents(t *testing.T) {
	home := t.TempDir()
	path := writePiSession(t, home, "--tmp-proj--", "2026-12-22T09-00-00-000Z_sess-1.jsonl", fixtureSession)

	got, ok := FindSessionPath(home, "sess-1")
	if !ok || got != path {
		t.Fatalf("FindSessionPath = %q, %v; want %q", got, ok, path)
	}
	list, err := ListHome(home)
	if err != nil || len(list) != 1 {
		t.Fatalf("ListHome = %v, %v", list, err)
	}
	if list[0].ID != "sess-1" || list[0].Title != "Pi Test" || list[0].Cwd != "/tmp/proj" {
		t.Fatalf("unexpected list info: %+v", list[0])
	}

	sess, err := FetchSessionIn(home, "sess-1")
	if err != nil {
		t.Fatal(err)
	}
	if sess.Title != "Pi Test" || len(sess.Steps) != 2 {
		t.Fatalf("title=%q steps=%d", sess.Title, len(sess.Steps))
	}
	for _, m := range sess.Messages {
		if m.Text == "abandoned" {
			t.Fatal("abandoned branch leaked into active messages")
		}
	}
	if sess.LastModel() != "m1" || sess.LastProvider() != "opencode-go" {
		t.Fatalf("last model/provider = %q/%q", sess.LastModel(), sess.LastProvider())
	}
	steps := sess.Steps[0]
	if steps.Usage["input_tokens"].(int64) != 100 ||
		steps.Usage["output_tokens"].(int64) != 16 ||
		steps.Usage["reasoning_tokens"].(int64) != 4 ||
		steps.Usage["cache_read_input_tokens"].(int64) != 30 ||
		steps.Usage["cache_creation_input_tokens"].(int64) != 5 {
		t.Fatalf("normalized usage = %+v", steps.Usage)
	}

	evs := sess.ToEvents()
	var kinds []string
	var assistantBlocks []map[string]any
	for _, ev := range evs {
		if ev.Kind == "user" {
			kinds = append(kinds, "user")
			continue
		}
		var d map[string]any
		_ = json.Unmarshal(ev.Data, &d)
		typ, _ := d["type"].(string)
		kinds = append(kinds, typ)
		if typ == "assistant" {
			msg := d["message"].(map[string]any)
			for _, b := range msg["content"].([]any) {
				assistantBlocks = append(assistantBlocks, b.(map[string]any))
			}
		}
	}
	wantKinds := []string{"user", "assistant", "assistant", "user", "assistant"}
	if strings.Join(kinds, ",") != strings.Join(wantKinds, ",") {
		t.Fatalf("event kinds = %v, want %v", kinds, wantKinds)
	}
	var types []string
	for _, b := range assistantBlocks {
		types = append(types, b["type"].(string))
	}
	if strings.Join(types, ",") != "thinking,tool_use,text" {
		t.Fatalf("assistant block types = %v", types)
	}
	// Only one event per step should carry usage.
	usageEvents := 0
	for _, ev := range evs {
		if ev.Kind != "stream" {
			continue
		}
		var d struct {
			Message struct {
				Usage map[string]any `json:"usage"`
			} `json:"message"`
		}
		_ = json.Unmarshal(ev.Data, &d)
		if len(d.Message.Usage) > 0 {
			usageEvents++
		}
	}
	if usageEvents != 2 {
		t.Fatalf("usage events = %d, want 2", usageEvents)
	}

	pv := sess.Preview(10)
	if len(pv) != 2 || pv[0].Role != "user" || pv[1].Role != "assistant" || pv[1].Text != "done" {
		t.Fatalf("preview = %+v", pv)
	}
}

func TestSessionStripsHandoffAndUserStringContent(t *testing.T) {
	home := t.TempDir()
	body := `{"type":"session","id":"s2","timestamp":"2026-12-22T09:00:00Z","cwd":"/p"}
{"type":"message","id":"u1","parentId":null,"timestamp":"2026-12-22T09:00:01Z","message":{"role":"user","content":"<cc-webui-handoff>\nold context\n</cc-webui-handoff>\n\nreal prompt","timestamp":1}}
{"type":"message","id":"a1","parentId":"u1","timestamp":"2026-12-22T09:00:02Z","message":{"role":"assistant","model":"m","content":[{"type":"text","text":"ok"}],"usage":{"input":1,"output":1},"stopReason":"stop"}}
`
	writePiSession(t, home, "--p--", "2026-12-22T09-00-00Z_s2.jsonl", body)
	sess, err := FetchSessionIn(home, "s2")
	if err != nil {
		t.Fatal(err)
	}
	if len(sess.Messages) != 2 || sess.Messages[0].Text != "real prompt" {
		t.Fatalf("user text = %+v", sess.Messages)
	}
}

func TestScanSessionAndStatsCache(t *testing.T) {
	home := t.TempDir()
	writePiSession(t, home, "--tmp-proj--", "2026-12-22T09-00-00-000Z_sess-1.jsonl", fixtureSession)
	sess, err := FetchSessionIn(home, "sess-1")
	if err != nil {
		t.Fatal(err)
	}
	fa := ScanSession(sess)
	if !fa.Active || fa.Engine != "pi" || fa.Counted != 3 {
		t.Fatalf("unexpected aggregate: %+v", fa)
	}
	if fa.ToolUsage["bash"] != 1 {
		t.Fatalf("tool usage = %+v", fa.ToolUsage)
	}
	mu := fa.ModelUsage["opencode-go/m1"]
	if mu.InputTokens != 110 || mu.OutputTokens != 20 || mu.ReasoningTokens != 5 ||
		mu.CacheReadTokens != 32 || mu.CacheCreationTokens != 5 || mu.Messages != 2 {
		t.Fatalf("model usage = %+v", mu)
	}
	cache := NewStatsCache(home)
	fas := cache.Refresh(false)
	if len(fas) != 1 || fas[0].Counted != 3 {
		t.Fatalf("cache.Refresh = %+v", fas)
	}
	if again := cache.Refresh(false); len(again) != 1 {
		t.Fatalf("cached refresh = %+v", again)
	}
}

func TestLiveAdapterAndErrorSignals(t *testing.T) {
	line := `{"type":"session","version":3,"id":"live-1","cwd":"/p","timestamp":"2026-12-22T09:00:00Z"}`
	ev, ok := ParseLive([]byte(line))
	if !ok || ev.SessionIDOf() != "live-1" {
		t.Fatalf("session parse = %+v, %v", ev, ok)
	}

	tx := NewToolTx()
	end := `{"type":"message_end","message":{"role":"assistant","provider":"opencode-go","model":"m1","responseId":"r1","stopReason":"toolUse","usage":{"input":10,"output":5,"cacheRead":2,"cacheWrite":0,"reasoning":1,"totalTokens":17},"content":[{"type":"thinking","thinking":"plan"},{"type":"text","text":"hi"},{"type":"toolCall","id":"call_1","name":"bash","arguments":{"command":"echo hi"}}]}}`
	ev, _ = ParseLive([]byte(end))
	if finished, succ := ev.AssistantFinished(); !finished || !succ {
		t.Fatalf("AssistantFinished = %v,%v", finished, succ)
	}
	payloads := ev.Adapt(tx)
	if len(payloads) != 3 {
		t.Fatalf("payloads = %d, want 3", len(payloads))
	}
	var usageCount int
	var toolID string
	for i, p := range payloads {
		b, _ := json.Marshal(p)
		var d struct {
			Type    string `json:"type"`
			Message struct {
				ID      string           `json:"id"`
				Usage   map[string]any   `json:"usage"`
				Content []map[string]any `json:"content"`
			} `json:"message"`
		}
		_ = json.Unmarshal(b, &d)
		if len(d.Message.Usage) > 0 {
			usageCount++
			if d.Message.Usage["output_tokens"].(float64) != 4 || d.Message.Usage["reasoning_tokens"].(float64) != 1 {
				t.Fatalf("usage = %+v", d.Message.Usage)
			}
		}
		if i == 0 && d.Message.Usage == nil {
			t.Fatal("first emitted block should carry usage")
		}
		if len(d.Message.Content) > 0 && d.Message.Content[0]["type"] == "tool_use" {
			toolID, _ = d.Message.Content[0]["id"].(string)
		}
	}
	if usageCount != 1 || toolID != "call_1" {
		t.Fatalf("usageCount=%d toolID=%q", usageCount, toolID)
	}

	// Tool result arrives from tool_execution_end; duplicate ends are ignored.
	endTool := `{"type":"tool_execution_end","toolCallId":"call_1","toolName":"bash","result":{"content":[{"type":"text","text":"hi\n"}]},"isError":false}`
	ev, _ = ParseLive([]byte(endTool))
	if ps := ev.Adapt(tx); len(ps) != 1 {
		t.Fatalf("tool end payloads = %d, want 1", len(ps))
	}
	if ps := ev.Adapt(tx); len(ps) != 0 {
		t.Fatalf("duplicate tool end should be ignored, got %d", len(ps))
	}
	// message_end toolResult is a no-op once the result was sent.
	tr := `{"type":"message_end","message":{"role":"toolResult","toolCallId":"call_1","toolName":"bash","content":[{"type":"text","text":"hi\n"}],"isError":false}}`
	ev, _ = ParseLive([]byte(tr))
	if ps := ev.Adapt(tx); len(ps) != 0 {
		t.Fatalf("fallback toolResult should be deduped, got %d", len(ps))
	}

	// Usage-only assistant message still produces one accounting event.
	uonly := `{"type":"message_end","message":{"role":"assistant","responseId":"r2","stopReason":"stop","content":[],"usage":{"input":1,"output":2}}}`
	ev, _ = ParseLive([]byte(uonly))
	if ps := ev.Adapt(tx); len(ps) != 1 {
		t.Fatalf("usage-only payloads = %d, want 1", len(ps))
	}

	// Error message_end / retry failure carry the error text; a successful
	// message_end clears it via AssistantFinished.
	errLine := `{"type":"message_end","message":{"role":"assistant","stopReason":"error","errorMessage":"400 bad model"}}`
	ev, _ = ParseLive([]byte(errLine))
	if ev.ErrorMessage() != "400 bad model" {
		t.Fatalf("err = %q", ev.ErrorMessage())
	}
	if finished, succ := ev.AssistantFinished(); !finished || succ {
		t.Fatalf("error AssistantFinished = %v,%v", finished, succ)
	}
	retry := `{"type":"auto_retry_end","success":false,"finalError":"retry exhausted"}`
	ev, _ = ParseLive([]byte(retry))
	if ev.ErrorMessage() != "retry exhausted" {
		t.Fatalf("retry err = %q", ev.ErrorMessage())
	}
	okLine := `{"type":"message_end","message":{"role":"assistant","stopReason":"stop","content":[{"type":"text","text":"ok"}]}}`
	ev, _ = ParseLive([]byte(okLine))
	if finished, succ := ev.AssistantFinished(); !finished || !succ || ev.ErrorMessage() != "" {
		t.Fatalf("success signal = %v,%v err=%q", finished, succ, ev.ErrorMessage())
	}
}

func TestLiveStreamingAdapter(t *testing.T) {
	tx := NewToolTx()
	adapt := func(line string) []map[string]any {
		t.Helper()
		ev, ok := ParseLive([]byte(line))
		if !ok {
			t.Fatalf("ParseLive failed: %s", line)
		}
		var out []map[string]any
		for _, p := range ev.Adapt(tx) {
			raw, err := json.Marshal(p)
			if err != nil {
				t.Fatal(err)
			}
			var m map[string]any
			if err := json.Unmarshal(raw, &m); err != nil {
				t.Fatal(err)
			}
			out = append(out, m)
		}
		return out
	}

	// Non-assistant message_start is not a stream boundary.
	if got := adapt(`{"type":"message_start","message":{"role":"user","content":"hi"}}`); len(got) != 0 {
		t.Fatalf("user message_start adapted to %v", got)
	}
	start := adapt(`{"type":"message_start","message":{"role":"assistant","stopReason":"pending","content":[]}}`)
	if len(start) != 1 || start[0]["type"] != "pi_stream_start" {
		t.Fatalf("assistant message_start = %v", start)
	}
	sid, _ := start[0]["streamID"].(string)
	if sid == "" {
		t.Fatal("missing streamID")
	}

	// start/end/unknown events are ignored; deltas carry streamID/index/delta.
	if got := adapt(`{"type":"message_update","assistantMessageEvent":{"type":"thinking_start","contentIndex":0}}`); len(got) != 0 {
		t.Fatalf("thinking_start adapted to %v", got)
	}
	got := adapt(`{"type":"message_update","usage":{"input":1},"assistantMessageEvent":{"type":"thinking_delta","contentIndex":0,"delta":"想"}}`)
	if len(got) != 1 || got[0]["type"] != "pi_thinking_delta" || got[0]["streamID"] != sid ||
		got[0]["delta"] != "想" || got[0]["index"].(float64) != 0 {
		t.Fatalf("thinking_delta = %v", got)
	}
	got = adapt(`{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":1,"delta":"你"}}`)
	if len(got) != 1 || got[0]["type"] != "pi_text_delta" || got[0]["streamID"] != sid ||
		got[0]["delta"] != "你" || got[0]["index"].(float64) != 1 {
		t.Fatalf("text_delta = %v", got)
	}
	if got := adapt(`{"type":"message_update","assistantMessageEvent":{"type":"toolcall_start","contentIndex":2,"id":"call_9","toolName":"bash"}}`); len(got) != 1 || got[0]["type"] != "pi_tool_prepare" ||
		got[0]["streamID"] != sid || got[0]["index"].(float64) != 2 || got[0]["id"] != "call_9" || got[0]["name"] != "bash" {
		t.Fatalf("toolcall_start = %v", got)
	}
	got = adapt(`{"type":"message_update","assistantMessageEvent":{"type":"toolcall_delta","contentIndex":2,"delta":"{\"a\":1}"}}`)
	if len(got) != 1 || got[0]["type"] != "pi_tool_prepare_delta" || got[0]["streamID"] != sid ||
		got[0]["index"].(float64) != 2 || got[0]["delta"] != `{"a":1}` {
		t.Fatalf("toolcall_delta = %v", got)
	}
	if got := adapt(`{"type":"message_update","assistantMessageEvent":{"type":"toolcall_delta","contentIndex":2,"delta":""}}`); len(got) != 0 {
		t.Fatalf("empty toolcall_delta should be ignored: %v", got)
	}
	if got := adapt(`{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":1,"delta":""}}`); len(got) != 0 {
		t.Fatalf("empty delta should be ignored: %v", got)
	}
	if got := adapt(`{"type":"message_update"}`); len(got) != 0 {
		t.Fatalf("message_update without assistantMessageEvent = %v", got)
	}

	// message_end succeeds: canonical blocks carry the matching pi_stream_id /
	// pi_index metadata, followed by pi_stream_complete for the same stream.
	msgEnd := `{"type":"message_end","message":{"role":"assistant","provider":"opencode-go","model":"m1","responseId":"r1","stopReason":"stop","usage":{"input":10,"output":5,"reasoning":1},"content":[{"type":"thinking","thinking":"想法"},{"type":"text","text":"你好"},{"type":"toolCall","id":"call_1","name":"bash","arguments":{"command":"echo hi"}}]}}`
	payloads := adapt(msgEnd)
	if len(payloads) != 4 {
		t.Fatalf("message_end payloads = %d, want thinking+text+tool_use+complete: %v", len(payloads), payloads)
	}
	wantTypes := []string{"thinking", "text", "tool_use"}
	for i, typ := range wantTypes {
		if payloads[i]["type"] != "assistant" {
			t.Fatalf("payload %d = %v", i, payloads[i])
		}
		msg := payloads[i]["message"].(map[string]any)
		block := msg["content"].([]any)[0].(map[string]any)
		if block["type"] != typ {
			t.Fatalf("block %d type = %v, want %s", i, block["type"], typ)
		}
		if typ != "tool_use" {
			if block["pi_stream_id"] != sid || block["pi_index"].(float64) != float64(i) {
				t.Fatalf("block %d metadata = %v", i, block)
			}
		}
	}
	if payloads[3]["type"] != "pi_stream_complete" || payloads[3]["streamID"] != sid {
		t.Fatalf("complete payload = %v", payloads[3])
	}
	// message_end consumed the stream: a delta without a new message_start
	// lazily starts a fresh stream id (idempotent wrappers).
	fallback := adapt(`{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"x"}}`)
	if len(fallback) != 2 || fallback[0]["type"] != "pi_stream_start" || fallback[1]["type"] != "pi_text_delta" {
		t.Fatalf("fallback stream start = %v", fallback)
	}
	if fallback[0]["streamID"] == sid || fallback[1]["streamID"] != fallback[0]["streamID"] {
		t.Fatalf("fallback stream ids = %v / %v (old %s)", fallback[0]["streamID"], fallback[1]["streamID"], sid)
	}

	// Without a message_start (legacy / synthetic fixtures) message_end emits no
	// metadata and no complete carrier.
	tx2 := NewToolTx()
	ev, _ := ParseLive([]byte(`{"type":"message_end","message":{"role":"assistant","responseId":"r2","stopReason":"stop","content":[{"type":"text","text":"plain"}]}}`))
	var plain []map[string]any
	for _, p := range ev.Adapt(tx2) {
		raw, _ := json.Marshal(p)
		var m map[string]any
		_ = json.Unmarshal(raw, &m)
		plain = append(plain, m)
	}
	if len(plain) != 1 {
		t.Fatalf("plain message_end = %v", plain)
	}
	blk := plain[0]["message"].(map[string]any)["content"].([]any)[0].(map[string]any)
	if _, has := blk["pi_stream_id"]; has {
		t.Fatalf("unstreamed block must not carry streaming metadata: %v", blk)
	}

	// Failed/aborted assistant message discards its live stream; second error
	// with no active stream is a no-op.
	tx3 := NewToolTx()
	ev, _ = ParseLive([]byte(`{"type":"message_start","message":{"role":"assistant","content":[]}}`))
	start3 := ev.Adapt(tx3)
	var sid3 string
	if len(start3) == 1 {
		sid3, _ = start3[0].(map[string]any)["streamID"].(string)
	}
	ev, _ = ParseLive([]byte(`{"type":"message_end","message":{"role":"assistant","stopReason":"error","errorMessage":"stream broke"}}`))
	discard := ev.Adapt(tx3)
	if len(discard) != 1 {
		t.Fatalf("error discard = %v", discard)
	}
	raw, _ := json.Marshal(discard[0])
	var dm map[string]any
	_ = json.Unmarshal(raw, &dm)
	if dm["type"] != "pi_stream_discard" || dm["streamID"] != sid3 || sid3 == "" {
		t.Fatalf("discard payload = %v (sid %q)", dm, sid3)
	}
	ev, _ = ParseLive([]byte(`{"type":"message_end","message":{"role":"assistant","stopReason":"error","errorMessage":"again"}}`))
	if again := ev.Adapt(tx3); len(again) != 0 {
		t.Fatalf("error discard without active stream = %v", again)
	}
}

func TestLiveToolProgressRetryAndCompactionEvents(t *testing.T) {
	tx := NewToolTx()
	adapt := func(line string) []map[string]any {
		t.Helper()
		ev, ok := ParseLive([]byte(line))
		if !ok {
			t.Fatalf("ParseLive failed: %s", line)
		}
		var out []map[string]any
		for _, p := range ev.Adapt(tx) {
			raw, err := json.Marshal(p)
			if err != nil {
				t.Fatal(err)
			}
			var m map[string]any
			if err := json.Unmarshal(raw, &m); err != nil {
				t.Fatal(err)
			}
			out = append(out, m)
		}
		return out
	}

	// tool_execution_update forwards cumulative partialResult text; empty
	// partials and missing ids are ignored.
	got := adapt(`{"type":"tool_execution_update","toolCallId":"call_1","toolName":"bash","partialResult":{"content":[{"type":"text","text":"line1\n"}]}}`)
	if len(got) != 1 || got[0]["type"] != "pi_tool_progress" || got[0]["toolCallId"] != "call_1" || got[0]["toolName"] != "bash" || got[0]["output"] != "line1\n" {
		t.Fatalf("tool_execution_update = %v", got)
	}
	if got := adapt(`{"type":"tool_execution_update","toolCallId":"call_1","partialResult":{"content":[]}}`); len(got) != 0 {
		t.Fatalf("empty partialResult = %v", got)
	}
	if got := adapt(`{"type":"tool_execution_update","partialResult":{"content":[{"type":"text","text":"x"}]}}`); len(got) != 0 {
		t.Fatalf("missing toolCallId = %v", got)
	}

	// Retry events.
	got = adapt(`{"type":"auto_retry_start","attempt":1,"maxAttempts":3,"delayMs":2000,"errorMessage":"529 overloaded"}`)
	if len(got) != 1 || got[0]["type"] != "pi_retry_start" || got[0]["scope"] != "turn" ||
		got[0]["attempt"].(float64) != 1 || got[0]["maxAttempts"].(float64) != 3 ||
		got[0]["delayMs"].(float64) != 2000 || got[0]["errorMessage"] != "529 overloaded" {
		t.Fatalf("auto_retry_start = %v", got)
	}
	got = adapt(`{"type":"auto_retry_end","success":true,"attempt":2}`)
	if len(got) != 1 || got[0]["type"] != "pi_retry_end" || got[0]["success"] != true || got[0]["attempt"].(float64) != 2 {
		t.Fatalf("auto_retry_end success = %v", got)
	}
	got = adapt(`{"type":"auto_retry_end","success":false,"attempt":3,"finalError":"give up"}`)
	if len(got) != 1 || got[0]["success"] != false || got[0]["finalError"] != "give up" {
		t.Fatalf("auto_retry_end failure = %v", got)
	}
	got = adapt(`{"type":"summarization_retry_scheduled","attempt":1,"maxAttempts":2,"delayMs":1000,"errorMessage":"terminated"}`)
	if len(got) != 1 || got[0]["type"] != "pi_retry_start" || got[0]["scope"] != "summary" || got[0]["errorMessage"] != "terminated" {
		t.Fatalf("summarization_retry_scheduled = %v", got)
	}

	// Compaction start/end; a successful end also emits the durable pi_summary
	// block (persisted by the runner), aborted/failed ends do not.
	got = adapt(`{"type":"compaction_start","reason":"threshold"}`)
	if len(got) != 1 || got[0]["type"] != "pi_compaction_start" || got[0]["reason"] != "threshold" {
		t.Fatalf("compaction_start = %v", got)
	}
	got = adapt(`{"type":"compaction_end","reason":"threshold","result":{"summary":"早期对话摘要","firstKeptEntryId":"e5","tokensBefore":50000,"estimatedTokensAfter":32000},"aborted":false,"willRetry":false}`)
	if len(got) != 2 || got[0]["type"] != "pi_compaction_end" || got[0]["ok"] != true || got[0]["reason"] != "threshold" {
		t.Fatalf("compaction_end payloads = %v", got)
	}
	if got[1]["type"] != "pi_summary" || got[1]["subtype"] != "compaction" || got[1]["summary"] != "早期对话摘要" || got[1]["tokensBefore"].(float64) != 50000 {
		t.Fatalf("compaction summary payload = %v", got[1])
	}
	got = adapt(`{"type":"compaction_end","reason":"manual","aborted":true,"willRetry":false}`)
	if len(got) != 1 || got[0]["type"] != "pi_compaction_end" || got[0]["ok"] != false || got[0]["aborted"] != true {
		t.Fatalf("aborted compaction = %v", got)
	}
	got = adapt(`{"type":"compaction_end","reason":"overflow","aborted":false,"willRetry":false,"errorMessage":"summary failed"}`)
	if len(got) != 1 || got[0]["ok"] != false || got[0]["errorMessage"] != "summary failed" {
		t.Fatalf("failed compaction = %v", got)
	}
}

func TestRenameAndForkSession(t *testing.T) {
	home := t.TempDir()
	srcPath := writePiSession(t, home, "--tmp-proj--", "2026-12-22T09-00-00-000Z_sess-1.jsonl", fixtureSession)
	orig, err := os.ReadFile(srcPath)
	if err != nil {
		t.Fatal(err)
	}

	// Rename appends a Pi session_info entry; actual content is untouched.
	if err := RenameSessionIn(home, "sess-1", "  Renamed\nSession  "); err != nil {
		t.Fatal(err)
	}
	sess, err := FetchSessionIn(home, "sess-1")
	if err != nil {
		t.Fatal(err)
	}
	if sess.Title != "Renamed Session" {
		t.Fatalf("title after rename = %q", sess.Title)
	}
	list, err := ListHome(home)
	if err != nil || len(list) != 1 || list[0].Title != "Renamed Session" {
		t.Fatalf("ListHome after rename = %+v, %v", list, err)
	}
	rawAfter, _ := os.ReadFile(srcPath)
	if !strings.HasPrefix(string(rawAfter), string(orig)) {
		t.Fatal("rename must append only, never rewrite existing entries")
	}
	if !strings.Contains(string(rawAfter), `"type":"session_info"`) {
		t.Fatalf("no session_info appended:\n%s", rawAfter[len(rawAfter)-200:])
	}
	// Rename again: latest session_info wins.
	if err := RenameSessionIn(home, "sess-1", "Second Name"); err != nil {
		t.Fatal(err)
	}
	sess, _ = FetchSessionIn(home, "sess-1")
	if sess.Title != "Second Name" {
		t.Fatalf("second rename title = %q", sess.Title)
	}
	rawAfter, _ = os.ReadFile(srcPath)

	// Fork copies non-header entries verbatim under a new id/cwd with parentSession.
	target := filepath.Join(t.TempDir(), "target-project")
	if err := os.MkdirAll(target, 0o755); err != nil {
		t.Fatal(err)
	}
	newID, newPath, err := ForkSessionIn(home, "sess-1", target)
	if err != nil {
		t.Fatal(err)
	}
	if newID == "" || newID == "sess-1" {
		t.Fatalf("forked id = %q", newID)
	}
	if fi, err := os.Stat(newPath); err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("fork file = %v, err=%v", fi, err)
	}
	forkedRaw, _ := os.ReadFile(newPath)
	lines := strings.Split(strings.TrimSpace(string(forkedRaw)), "\n")
	if len(lines) != len(strings.Split(strings.TrimSpace(string(rawAfter)), "\n")) {
		t.Fatalf("forked line count = %d, source lines = %d", len(lines), len(strings.Split(strings.TrimSpace(string(rawAfter)), "\n")))
	}
	var header struct {
		Type          string `json:"type"`
		Version       int    `json:"version"`
		ID            string `json:"id"`
		Cwd           string `json:"cwd"`
		ParentSession string `json:"parentSession"`
	}
	if err := json.Unmarshal([]byte(lines[0]), &header); err != nil {
		t.Fatal(err)
	}
	wantTarget := target
	if real, err := filepath.EvalSymlinks(target); err == nil {
		wantTarget = real
	}
	if header.Type != "session" || header.Version != 3 || header.ID != newID || header.Cwd != wantTarget || header.ParentSession != srcPath {
		t.Fatalf("fork header = %+v (want parent %s, cwd %s)", header, srcPath, wantTarget)
	}
	fsess, err := FetchSessionIn(home, newID)
	if err != nil {
		t.Fatal(err)
	}
	if fsess.Title != "Second Name" || len(fsess.Messages) != len(sess.Messages) {
		t.Fatalf("fork parsed title=%q messages=%d, source title=%q messages=%d", fsess.Title, len(fsess.Messages), sess.Title, len(sess.Messages))
	}
	// Source file unchanged by fork.
	rawNow, _ := os.ReadFile(srcPath)
	if string(rawNow) != string(rawAfter) {
		t.Fatal("fork modified source session file")
	}
	// Forking a missing session errors.
	if _, _, err := ForkSessionIn(home, "missing", target); err == nil {
		t.Fatal("expected error for missing source session")
	}
}

func TestParseProviderIDsAndCompactionReplay(t *testing.T) {
	out := `provider     model        context  max-out  thinking  images
opencode-go  deepseek    1M       384K     yes       yes
acme         m1          128K     16K      no        no
opencode-go  deepseek-2  1M       384K     yes       no
`
	ids, err := ParseProviderIDs(out)
	if err != nil || strings.Join(ids, ",") != "opencode-go,acme" {
		t.Fatalf("ParseProviderIDs = %v, %v", ids, err)
	}
	if ids, err := ParseProviderIDs("No models available. Run /login\n"); err != nil || len(ids) != 0 {
		t.Fatalf("no-models parse = %v, %v", ids, err)
	}
	if _, err := ParseProviderIDs("garbage\n"); err == nil {
		t.Fatal("expected error for missing table")
	}

	home := t.TempDir()
	body := `{"type":"session","version":3,"id":"s-compact","timestamp":"2026-12-22T09:00:00.000Z","cwd":"/tmp/p"}
{"type":"message","id":"u1","parentId":null,"timestamp":"2026-12-22T09:00:01.000Z","message":{"role":"user","content":"old prompt","timestamp":1}}
{"type":"compaction","id":"c1","parentId":"u1","timestamp":"2026-12-22T09:00:02.000Z","summary":"summary of old work","firstKeptEntryId":"u1","tokensBefore":42000}
{"type":"message","id":"a1","parentId":"c1","timestamp":"2026-12-22T09:00:03.000Z","message":{"role":"assistant","model":"m","content":[{"type":"text","text":"after"}],"usage":{"input":1,"output":1},"stopReason":"stop"}}
{"type":"branch_summary","id":"b1","parentId":"a1","timestamp":"2026-12-22T09:00:04.000Z","fromId":"a1","summary":"abandoned branch notes"}
`
	writePiSession(t, home, "--tmp-p--", "2026-12-22T09-00-00-000Z_s-compact.jsonl", body)
	sess, err := FetchSessionIn(home, "s-compact")
	if err != nil {
		t.Fatal(err)
	}
	var kinds []string
	for _, m := range sess.Messages {
		kinds = append(kinds, m.Kind)
	}
	if strings.Join(kinds, ",") != "user,compaction,assistant,branch_summary" {
		t.Fatalf("message kinds = %v", kinds)
	}
	var summaries []map[string]any
	for _, ev := range sess.ToEvents() {
		if ev.Kind != "stream" {
			continue
		}
		var d map[string]any
		_ = json.Unmarshal(ev.Data, &d)
		if d["type"] == "pi_summary" {
			summaries = append(summaries, d)
		}
	}
	if len(summaries) != 2 || summaries[0]["subtype"] != "compaction" || summaries[0]["summary"] != "summary of old work" ||
		summaries[0]["tokensBefore"].(float64) != 42000 || summaries[1]["subtype"] != "branch_summary" ||
		summaries[1]["summary"] != "abandoned branch notes" {
		t.Fatalf("replayed summaries = %v", summaries)
	}
}

func TestParseModelsListAndLoadCatalog(t *testing.T) {
	out := `provider     model                    context  max-out  thinking  images
opencode-go  deepseek-v4.1-flash       1M       384K     yes       yes   
opencode-go  beam-contributor          1.0M     131.1K   yes       no    
other        plain                    512K     16K      no        no    
`
	cat, err := ParseModelsList(out, "opencode-go")
	if err != nil {
		t.Fatal(err)
	}
	if len(cat.Models) != 2 {
		t.Fatalf("models = %+v", cat.Models)
	}
	m := cat.Find("deepseek-v4.1-flash")
	if m == nil || m.ContextWindow != 1000000 || m.MaxTokens != 384000 ||
		strings.Join(m.Input, ",") != "text,image" || len(m.Efforts) != len(ThinkingLevels) {
		t.Fatalf("model = %+v", m)
	}
	beam := cat.Find("beam-contributor")
	if beam == nil || strings.Join(beam.Input, ",") != "text" || !cat.EffortOK("beam-contributor", "high") {
		t.Fatalf("beam = %+v", beam)
	}
	if _, err := ParseModelsList("No models available. Use /login...", "opencode-go"); err == nil {
		t.Fatal("expected error for no available models")
	}
	if _, err := ParseModelsList(out, "missing"); err == nil {
		t.Fatal("expected error for provider with no rows")
	}

	// Execute a fake pi binary and verify the home/env wiring and memo.
	home := t.TempDir()
	bin := filepath.Join(t.TempDir(), "pi")
	script := "#!/bin/sh\n" +
		"if [ \"$PI_CODING_AGENT_DIR\" != \"" + home + "\" ]; then echo bad-home >&2; exit 1; fi\n" +
		"if [ \"$1\" != \"--offline\" ] || [ \"$2\" != \"--list-models\" ]; then echo bad-args >&2; exit 1; fi\n" +
		"echo 'provider     model  context  max-out  thinking  images'\n" +
		"echo 'opencode-go  m1     1M       131K     yes       yes'\n"
	if err := os.WriteFile(bin, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	got, err := LoadCatalogForEnv(bin, home, "opencode-go", map[string]string{"PI_CODING_AGENT_DIR": "/wrong"}, true)
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Models) != 1 || got.Models[0].ID != "m1" || got.Models[0].MaxTokens != 131000 {
		t.Fatalf("catalog = %+v", got.Models)
	}
}

func TestResolveHomePrecedence(t *testing.T) {
	t.Setenv("PI_CODING_AGENT_DIR", "/env/pi")
	if got := ResolveHome(nil); got != "/env/pi" {
		t.Fatalf("env home = %q", got)
	}
	if got := ResolveHome(&config.CLI{Home: "~/custom-pi"}); !strings.HasSuffix(got, "/custom-pi") {
		t.Fatalf("cli home = %q", got)
	}
}
