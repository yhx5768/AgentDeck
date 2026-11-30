package server

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"cc-webui/internal/claudehist"
	"cc-webui/internal/store"
)

func claudeCacheFixture(t *testing.T, lines ...string) (*Server, *store.Session, string) {
	t.Helper()
	root := t.TempDir()
	t.Setenv("HOME", root)
	cwd := filepath.Join(root, "proj")
	if err := os.MkdirAll(cwd, 0o700); err != nil {
		t.Fatal(err)
	}
	path := claudehist.HistoryPath(cwd, "s1")
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	writeLines(t, path, lines...)
	s := &Server{replayCache: map[string]*replayCacheEntry{}}
	sess := &store.Session{ID: "sess1", Cwd: cwd, ClaudeSessionID: "s1"}
	return s, sess, path
}

func writeLines(t *testing.T, path string, lines ...string) {
	t.Helper()
	raw := ""
	for _, l := range lines {
		raw += l + "\n"
	}
	if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}
}

func appendLine(t *testing.T, path, line string) {
	t.Helper()
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString(line + "\n"); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
}

func cacheUserLine(text string) string {
	return `{"type":"user","uuid":"u-` + text + `","timestamp":"2026-11-30T10:00:00Z","message":{"role":"user","content":"` + text + `"}}`
}

func cacheAssistantLine(id, text string) string {
	return `{"type":"assistant","uuid":"a-` + id + `","timestamp":"2026-11-30T10:00:01Z","message":{"id":"` + id + `","role":"assistant","content":[{"type":"text","text":"` + text + `"}]}}`
}

func eventTexts(evs []*store.Event) []string {
	out := make([]string, 0, len(evs))
	for _, e := range evs {
		out = append(out, string(e.Data))
	}
	return out
}

func TestClaudeReplayCacheIncrementalAppend(t *testing.T) {
	s, sess, path := claudeCacheFixture(t, cacheUserLine("hello"), cacheAssistantLine("a1", "one"))
	evs, fps := s.cachedClaudeReplay(sess, claudehist.ClaudeProfile)
	if len(evs) != 2 || len(fps) != 2 {
		t.Fatalf("cold = %d events %d fps", len(evs), len(fps))
	}
	fi, _ := os.Stat(path)
	entry := s.replayCache[sess.ID]
	if entry == nil || entry.mainOffset != fi.Size() {
		t.Fatalf("cache entry = %+v, want offset %d", entry, fi.Size())
	}
	firstPointer := evs[0]

	appendLine(t, path, cacheAssistantLine("a2", "delta"))
	evs2, fps2 := s.cachedClaudeReplay(sess, claudehist.ClaudeProfile)
	if len(evs2) != 3 || len(fps2) != 3 {
		t.Fatalf("after append = %d events %d fps", len(evs2), len(fps2))
	}
	// The cached prefix must be reused, not re-parsed into new events.
	if evs2[0] != firstPointer {
		t.Fatal("cached prefix was replaced on append")
	}
	if !strings.Contains(string(evs2[2].Data), "delta") {
		t.Fatalf("new event = %s", evs2[2].Data)
	}
	fi2, _ := os.Stat(path)
	if entry.mainOffset != fi2.Size() {
		t.Fatalf("offset = %d, want %d", entry.mainOffset, fi2.Size())
	}

	// Warm hit: no file read or re-parse, same slice.
	evs3, _ := s.cachedClaudeReplay(sess, claudehist.ClaudeProfile)
	if len(evs3) != 3 || evs3[0] != firstPointer {
		t.Fatalf("warm hit = %d events", len(evs3))
	}

	// A fresh Server (process restart) falls back to a full parse.
	fresh := &Server{replayCache: map[string]*replayCacheEntry{}}
	evs4, _ := fresh.cachedClaudeReplay(sess, claudehist.ClaudeProfile)
	if len(evs4) != 3 {
		t.Fatalf("restart full parse = %d events", len(evs4))
	}
}

func TestClaudeReplayCacheWaitsForHalfLine(t *testing.T) {
	line := cacheAssistantLine("a9", "half")
	s, sess, path := claudeCacheFixture(t, cacheUserLine("hello"))
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString(line[:len(line)/2]); err != nil {
		t.Fatal(err)
	}
	f.Close()
	if evs, _ := s.cachedClaudeReplay(sess, claudehist.ClaudeProfile); len(evs) != 1 {
		t.Fatalf("half line leaked into events: %d", len(evs))
	}
	f, _ = os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0o600)
	f.WriteString(line[len(line)/2:] + "\n")
	f.Close()
	evs, _ := s.cachedClaudeReplay(sess, claudehist.ClaudeProfile)
	if len(evs) != 2 || !strings.Contains(string(evs[1].Data), "half") {
		t.Fatalf("completed half line = %v", eventTexts(evs))
	}
}

func TestClaudeReplayCacheRewriteAndTruncate(t *testing.T) {
	s, sess, path := claudeCacheFixture(t, cacheUserLine("AAA"))
	if evs, _ := s.cachedClaudeReplay(sess, claudehist.ClaudeProfile); len(evs) != 1 {
		t.Fatal(len(evs))
	}
	// Same size, different content, newer mtime: must not be treated as append.
	if err := os.WriteFile(path, []byte(cacheUserLine("BBB")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	future := time.Now().Add(2 * time.Second)
	if err := os.Chtimes(path, future, future); err != nil {
		t.Fatal(err)
	}
	evs, _ := s.cachedClaudeReplay(sess, claudehist.ClaudeProfile)
	if len(evs) != 1 || !strings.Contains(string(evs[0].Data), "BBB") || strings.Contains(string(evs[0].Data), "AAA") {
		t.Fatalf("same-size rewrite not detected: %v", eventTexts(evs))
	}

	// Shrink: full re-parse of the truncated file.
	if err := os.Truncate(path, 10); err != nil {
		t.Fatal(err)
	}
	if evs, _ := s.cachedClaudeReplay(sess, claudehist.ClaudeProfile); len(evs) != 0 {
		t.Fatalf("truncated file events = %d, want 0", len(evs))
	}
}

func TestClaudeReplayCacheRotation(t *testing.T) {
	s, sess, path := claudeCacheFixture(t, cacheUserLine("old"))
	if evs, _ := s.cachedClaudeReplay(sess, claudehist.ClaudeProfile); len(evs) != 1 {
		t.Fatal(len(evs))
	}
	replacement := path + ".new"
	writeLines(t, replacement, cacheUserLine("new-one"), cacheAssistantLine("r1", "new-two"))
	if err := os.Rename(replacement, path); err != nil {
		t.Fatal(err)
	}
	evs, _ := s.cachedClaudeReplay(sess, claudehist.ClaudeProfile)
	if len(evs) != 2 {
		t.Fatalf("rotated file events = %d, want 2", len(evs))
	}
	if strings.Contains(string(evs[0].Data), "old") || !strings.Contains(string(evs[1].Data), "new-two") {
		t.Fatalf("rotation left stale events: %v", eventTexts(evs))
	}
}

func TestClaudeReplayCacheSubagents(t *testing.T) {
	s, sess, path := claudeCacheFixture(t, cacheUserLine("main"))
	dir := filepath.Join(filepath.Dir(path), "s1", "subagents")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	subPath := filepath.Join(dir, "agent-x.jsonl")
	writeLines(t, subPath, cacheAssistantLine("s1", "sub-one"))
	if err := os.WriteFile(filepath.Join(dir, "agent-x.meta.json"),
		[]byte(`{"agentType":"Explore","description":"probe","toolUseId":"toolu-1"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	evs, _ := s.cachedClaudeReplay(sess, claudehist.ClaudeProfile)
	if len(evs) != 2 || !strings.Contains(string(evs[1].Data), "sub-one") {
		t.Fatalf("subagent cold = %v", eventTexts(evs))
	}
	mainOffset := s.replayCache[sess.ID].mainOffset

	appendLine(t, subPath, cacheAssistantLine("s2", "sub-two"))
	evs, _ = s.cachedClaudeReplay(sess, claudehist.ClaudeProfile)
	if len(evs) != 3 || !strings.Contains(string(evs[2].Data), "sub-two") {
		t.Fatalf("subagent append = %v", eventTexts(evs))
	}
	if s.replayCache[sess.ID].mainOffset != mainOffset {
		t.Fatal("subagent change must not re-read the main transcript")
	}

	if err := os.Remove(subPath); err != nil {
		t.Fatal(err)
	}
	evs, _ = s.cachedClaudeReplay(sess, claudehist.ClaudeProfile)
	if len(evs) != 1 {
		t.Fatalf("subagent removal events = %d, want 1", len(evs))
	}
}

func TestComputeReplayStatsPrecomputed(t *testing.T) {
	assistantData := []byte(`{"type":"assistant","message":{"content":[{"type":"tool_use"},{"type":"tool_use"},{"type":"text"}]}}`)
	userData := []byte(`{"type":"user","message":{"content":[{"type":"tool_result"}]}}`)
	resultData := []byte(`{"type":"result","duration_ms":900,"duration_api_ms":700}`)
	base := time.UnixMilli(1000)
	decoded := []*store.Event{
		{Kind: "user", Ts: base, Data: json.RawMessage(`{"text":"hi"}`)},
		{Kind: "stream", Ts: base.Add(time.Second), Data: json.RawMessage(assistantData)},
		{Kind: "stream", Ts: base.Add(2 * time.Second), Data: json.RawMessage(userData)},
		{Kind: "stream", Ts: base.Add(3 * time.Second), Data: json.RawMessage(resultData)},
	}
	precomputed := []*store.Event{
		{Kind: "user", Ts: base, Data: decoded[0].Data},
		{Kind: "stream", Ts: decoded[1].Ts, Data: json.RawMessage(assistantData), Stat: &store.EventStat{Type: "assistant", ToolUses: 2}},
		{Kind: "stream", Ts: decoded[2].Ts, Data: json.RawMessage(userData), Stat: &store.EventStat{Type: "user"}},
		{Kind: "stream", Ts: decoded[3].Ts, Data: json.RawMessage(resultData), Stat: &store.EventStat{Type: "result", DurationMs: 900, DurationAPIMs: 700}},
	}
	want := computeReplayStats(decoded)
	got := computeReplayStats(precomputed)
	if got != want {
		t.Fatalf("precomputed stats = %+v, decoded = %+v", got, want)
	}
	if got.Turns != 1 || got.Steps != 2 || got.LLMMs != 700 || got.ToolMs != 200 {
		t.Fatalf("stats = %+v", got)
	}
}

// legacyEventFingerprint is the pre-optimization map-based implementation,
// kept here as the reference for the typed fast path.
func legacyEventFingerprint(e *store.Event) string {
	if e.Kind != "stream" {
		return string(e.Kind) + "|" + e.Ts.Format(time.RFC3339Nano)
	}
	var d map[string]any
	if err := json.Unmarshal(e.Data, &d); err != nil {
		return string(e.Kind) + "|" + e.Ts.Format(time.RFC3339Nano)
	}
	switch d["type"] {
	case "assistant":
		if msg, ok := d["message"].(map[string]any); ok {
			id, _ := msg["id"].(string)
			var sig string
			if content, ok := msg["content"].([]any); ok {
				parts := make([]string, 0, len(content))
				for _, b := range content {
					if bm, ok := b.(map[string]any); ok {
						t, _ := bm["type"].(string)
						bid, _ := bm["id"].(string)
						parts = append(parts, t+":"+bid)
					}
				}
				sig = strings.Join(parts, ",")
			}
			return "assistant|" + id + "|" + sig
		}
	case "user":
		if msg, ok := d["message"].(map[string]any); ok {
			if content, ok := msg["content"].([]any); ok && len(content) > 0 {
				if first, ok := content[0].(map[string]any); ok {
					if id, ok := first["tool_use_id"].(string); ok {
						return "tool_result|" + id + "|" + e.Ts.Format(time.RFC3339Nano)
					}
				}
			}
		}
	case "system":
		if sub, ok := d["subtype"].(string); ok && sub == "init" {
			if sid, ok := d["session_id"].(string); ok {
				return "init|" + sid
			}
		}
	}
	return string(e.Kind) + "|" + e.Ts.Format(time.RFC3339Nano)
}

func TestEventFingerprintFastMatchesLegacy(t *testing.T) {
	ts := time.UnixMilli(1234)
	cases := []string{
		`{"type":"assistant","message":{"id":"m1","content":[{"type":"thinking","id":"t1"},{"type":"tool_use","id":"tu1"}]}}`,
		`{"type":"assistant","message":{"id":"m2","content":"string content"}}`,
		`{"type":"assistant"}`,
		`{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"toolu_1"}]}}`,
		`{"type":"user","message":{"content":[{"type":"text","text":"echo"}]}}`,
		`{"type":"system","subtype":"init","session_id":"sid-1"}`,
		`{"type":"system","subtype":"other"}`,
		`not-json`,
	}
	for _, data := range cases {
		e := &store.Event{Kind: "stream", Ts: ts, Data: json.RawMessage(data)}
		if got, want := eventFingerprint(e), legacyEventFingerprint(e); got != want {
			t.Fatalf("fingerprint(%s) = %q, want %q", data, got, want)
		}
	}
	user := &store.Event{Kind: "user", Ts: ts, Data: json.RawMessage(`{"text":"hi"}`)}
	if got, want := eventFingerprint(user), legacyEventFingerprint(user); got != want {
		t.Fatalf("user fingerprint = %q, want %q", got, want)
	}
}
