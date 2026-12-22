package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"testing"
	"time"

	"cc-webui/internal/store"
)

func indexedServer(t *testing.T) (*Server, string) {
	t.Helper()
	s, id := replayTestServer(t, 0)
	t.Cleanup(func() { s.st.Close() })
	if err := s.st.Upsert(s.st.Get(id), func(sess *store.Session) {
		sess.MainAgent = true
		sess.Segments = []store.SessionSegment{{Engine: "claude", Materialized: true}}
	}); err != nil {
		t.Fatal(err)
	}
	return s, id
}

func TestDisplayIndexMatchesCanonical(t *testing.T) {
	s, id := indexedServer(t)
	ctx := context.Background()
	u, err := s.st.AppendEvent(id, "user", map[string]string{"text": "same"})
	if err != nil {
		t.Fatal(err)
	}
	event := func(ms int, kind, data string) *store.Event {
		return &store.Event{Ts: u.Ts.Add(time.Duration(ms) * time.Millisecond), Kind: kind, Data: json.RawMessage(data)}
	}
	appendRows := func(rows ...*store.Event) {
		t.Helper()
		if err := s.st.AppendCanonicalEvents(id, rows); err != nil {
			t.Fatal(err)
		}
	}
	check := func() replayView {
		t.Helper()
		v, err := s.replayForDisplay(ctx, s.st.Get(id))
		if err != nil || v.epoch == 0 {
			t.Fatalf("display index: %v", err)
		}
		want, err := s.replayEvents(s.st.Get(id))
		if err != nil {
			t.Fatal(err)
		}
		got, err := v.page(ctx, s.st, id, 0, len(v.events))
		if err != nil {
			t.Fatal(err)
		}
		a, _ := json.Marshal(got)
		b, _ := json.Marshal(want)
		if !bytes.Equal(a, b) {
			t.Fatalf("page = %s, want %s", a, b)
		}
		if computeReplayStats(v.events) != computeReplayStats(want) {
			t.Fatal("footer stats differ")
		}
		return v
	}
	appendRows(
		event(1, "user", `{"text":"same"}`),
		event(2, "user", `{"text":"same"}`),
		event(4, "stream", `{"type":"assistant","message":{"id":"a","content":[{"type":"tool_use","id":"t"}]}}`),
		event(4, "stream", `{"type":"assistant","message":{"id":"a","content":[{"type":"text","text":"ok"}]}}`),
		event(5, "stream", `{"type":"assistant","message":{"id":"a","content":[{"type":"text","text":"duplicate"}]}}`),
		event(6, "stream", `{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t","content":"large"}]}}`),
		event(7, "stream", `{"type":"user","message":{"content":"plain string"}}`),
		event(8, "stream", `{"type":"result","duration_ms":800,"duration_api_ms":600}`),
	)
	v := check()
	if v.events[2].Data != nil || v.events[2].CanonicalSeq != 3 {
		t.Fatal("stream payload not deferred")
	}
	if next := check(); &next.events[0] != &v.events[0] {
		t.Fatal("unchanged merge was rebuilt")
	}
	// An out-of-order append changes which duplicate survives, not just the tail.
	appendRows(event(3, "stream", `{"type":"assistant","message":{"id":"a","content":[{"type":"text","text":"earlier"}]}}`))
	check()
	if _, err := s.st.UpdateEvent(id, u.Seq, func(ev *store.Event) { ev.Data = json.RawMessage(`{"text":"same","checkpoint":"abc"}`) }); err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(v.events[0].Data, []byte("abc")) {
		t.Fatal("checkpoint mutated old view")
	}
	check()
	if err := s.st.TruncateCanonicalFrom(id, u.Ts.Add(3*time.Millisecond)); err != nil {
		t.Fatal(err)
	}
	appendRows(event(4, "stream", `{"type":"assistant","message":{"id":"new","content":[]}}`))
	if _, err := v.page(ctx, s.st, id, 2, 3); err == nil {
		t.Fatal("old view used a recycled seq")
	}
	check()
	if err := s.st.DeleteCanonicalSession(id); err != nil {
		t.Fatal(err)
	}
	appendRows(event(1, "stream", `{"type":"result","duration_ms":100}`))
	check()
}

// Stop at replay_end, after all lazy SQLite reads have completed.
type replayRecorder struct {
	*httptest.ResponseRecorder
	cancel context.CancelFunc
}

func (w replayRecorder) Flush() {
	w.ResponseRecorder.Flush()
	if bytes.Contains(w.Body.Bytes(), []byte(`"kind":"replay_end"`)) {
		w.cancel()
	}
}

func TestCompactMainAgentReplay(t *testing.T) {
	s, id := indexedServer(t)
	var rows []*store.Event
	add := func(kind, data string) {
		rows = append(rows, &store.Event{Kind: kind, Ts: time.Unix(10+int64(len(rows)), 0), Data: json.RawMessage(data)})
	}
	add("user", `{"text":"start"}`)
	add("stream", `{"type":"assistant","message":{"id":"1","content":[{"type":"text","text":"a"},{"type":"text","text":"b"}]}}`)
	add("stream", `{"type":"assistant","message":{"id":"2","content":[{"type":"tool_use","name":"TaskCreate","id":"tc"}]}}`)
	add("stream", `{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tc","content":"Task #1 created"}]}}`)
	add("stream", `{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"other","content":"NOT IN PREVIEW"}]}}`)
	add("stream", `{"type":"user","origin":{"kind":"peer"}}`)
	add("stream", `{"type":"assistant","parent_tool_use_id":"p","message":{"id":"child","content":[{"type":"text","text":"subagent"}]}}`)
	add("user", `{"text":"inbound","source":"a2a"}`)
	for i := 0; i < 600; i++ {
		add("stream", fmt.Sprintf(`{"type":"assistant","message":{"id":"a%d","content":[{"type":"thinking"}]}}`, i))
	}
	add("user", `{"text":"latest"}`)
	for i := 0; i < 70; i++ {
		add("status", `{"state":"turn_end"}`)
	}
	if err := s.st.AppendCanonicalEvents(id, rows); err != nil {
		t.Fatal(err)
	}
	replay := func(query string) [][]byte {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		req := httptest.NewRequest("GET", "/events"+query, nil).WithContext(ctx)
		req.SetPathValue("id", id)
		w := replayRecorder{httptest.NewRecorder(), cancel}
		s.handleEvents(w, req)
		return sseFrames(t, w.Body.Bytes())
	}
	full := replay("")
	compact := replay("?compact=1")
	if len(full) != len(rows)+1 || len(compact) != 71+3*replayWindow+1 {
		t.Fatalf("full=%d compact=%d", len(full), len(compact))
	}
	var end struct {
		Data struct {
			Start, Total int
			HotStart     *int         `json:"hot_start"`
			Hints        []replayHint `json:"hot_hints"`
			Stats        replayStats
		}
	}
	if err := json.Unmarshal(compact[len(compact)-1], &end); err != nil {
		t.Fatal(err)
	}
	m := end.Data
	if m.HotStart == nil || *m.HotStart != 0 || m.Total != len(rows) || m.Start != len(full)-len(compact) || m.Stats.Steps != 1 {
		t.Fatalf("bad replay metadata: %+v", m)
	}
	if len(m.Hints) != 6 || m.Hints[1].Unread != 2 || m.Hints[2].Task == nil || m.Hints[3].Task == nil || m.Hints[4].Index != 5 || m.Hints[5].Index != 7 || bytes.Contains(compact[len(compact)-1], []byte("NOT IN PREVIEW")) {
		t.Fatalf("hot hints: %+v", m.Hints)
	}
	for i, line := range compact[:len(compact)-1] {
		var got, want store.Event
		if err := json.Unmarshal(line, &got); err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(full[i+m.Start], &want); err != nil {
			t.Fatal(err)
		}
		if got.Seq != int64(i+1) || !got.Ts.Equal(want.Ts) || got.Kind != want.Kind || !bytes.Equal(got.Data, want.Data) {
			t.Fatalf("tail mismatch at %d", i)
		}
	}
}
