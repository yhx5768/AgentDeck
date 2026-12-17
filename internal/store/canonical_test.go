package store

import (
	"encoding/json"
	"path/filepath"
	"testing"
	"time"
)

func TestCanonicalEventsStoreAndTruncate(t *testing.T) {
	st, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	base := time.Unix(100, 0)
	evs := []*Event{
		{Kind: "user", Ts: base, Data: json.RawMessage(`{"text":"hi"}`)},
		{Kind: "stream", Ts: base.Add(time.Second), Data: json.RawMessage(`{"type":"assistant"}`)},
		{Kind: "stream", Ts: base.Add(2 * time.Second), Data: json.RawMessage(`{"type":"assistant","later":true}`)},
	}
	if err := st.AppendCanonicalEvents("s1", evs); err != nil {
		t.Fatal(err)
	}
	got, err := st.CanonicalEvents("s1")
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 3 || got[0].Kind != "user" || got[1].Seq != 2 {
		t.Fatalf("canonical events = %+v", got)
	}
	if fp := st.CanonicalFingerprint("s1"); fp == "" {
		t.Fatal("empty canonical fingerprint")
	}
	if err := st.TruncateCanonicalFrom("s1", base.Add(2*time.Second)); err != nil {
		t.Fatal(err)
	}
	got, _ = st.CanonicalEvents("s1")
	if len(got) != 2 {
		t.Fatalf("after truncate = %d, want 2", len(got))
	}
	if err := st.SetHandoff("s1", "sw1", "context"); err != nil {
		t.Fatal(err)
	}
	sid, text, ok, err := st.PeekHandoff("s1")
	if err != nil || !ok || sid != "sw1" || text != "context" {
		t.Fatalf("handoff = %q %q %v %v", sid, text, ok, err)
	}
	if err := st.ClearHandoff("s1"); err != nil {
		t.Fatal(err)
	}
	if _, _, ok, _ := st.PeekHandoff("s1"); ok {
		t.Fatal("handoff not cleared")
	}
	if err := st.DeleteCanonicalSession("s1"); err != nil {
		t.Fatal(err)
	}
	got, _ = st.CanonicalEvents("s1")
	if len(got) != 0 {
		t.Fatalf("after delete = %d", len(got))
	}
}

func TestSegmentsCloneAndWithClaudeSID(t *testing.T) {
	dir := t.TempDir()
	st, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	now := time.Now()
	sess := &Session{
		ID: "s1", Name: "n", CLI: "claude", Provider: "gw", Cwd: dir,
		CreatedAt: now, UpdatedAt: now,
		Segments: []SessionSegment{{
			Engine: "claude", CLI: "claude", Provider: "gw", Model: "m1",
			Cwd: dir, StartedAt: now, Materialized: true,
		}},
	}
	if err := st.Upsert(sess, nil); err != nil {
		t.Fatal(err)
	}
	if err := st.Upsert(sess, WithClaudeSID("sid-1")); err != nil {
		t.Fatal(err)
	}
	got := st.Get("s1")
	if got.ClaudeSessionID != "sid-1" || len(got.Segments) != 1 || got.Segments[0].NativeSessionID != "sid-1" {
		t.Fatalf("sid sync = %+v / %+v", got.ClaudeSessionID, got.Segments)
	}
	got.Segments[0].Model = "mutated"
	again := st.Get("s1")
	if again.Segments[0].Model != "m1" {
		t.Fatal("Get did not deep-copy Segments")
	}
	_ = filepath.Separator
}
