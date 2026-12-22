package pihist

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
)

func TestPiTreeListAndSwitchBranches(t *testing.T) {
	home := t.TempDir()
	path := writePiSession(t, home, "--tmp-proj--", "2026-12-22T09-00-00-000Z_sess-1.jsonl", fixtureSession)

	branches, active, err := ListBranchesIn(home, "sess-1")
	if err != nil {
		t.Fatal(err)
	}
	if active != "e5" {
		t.Fatalf("active leaf = %q, want e5", active)
	}
	if len(branches) != 2 {
		t.Fatalf("branches = %+v, want 2", branches)
	}
	if !branches[0].Active || branches[0].LeafID != "e5" || branches[0].TipID != "e5" ||
		branches[0].Title != "hello pi" || branches[0].Preview != "done" || branches[0].Messages != 3 {
		t.Fatalf("active branch = %+v", branches[0])
	}
	if branches[1].Active || branches[1].LeafID != "branch" || branches[1].TipID != "branch" ||
		branches[1].Preview != "abandoned" || branches[1].Messages != 3 {
		t.Fatalf("abandoned branch = %+v", branches[1])
	}
	if branches[1].UpdatedAt.IsZero() {
		t.Fatal("branch updated_at should be parsed")
	}

	// Selecting a leaf for preview resolves that branch's messages.
	ps, err := FetchSessionAtLeafIn(home, "sess-1", "branch")
	if err != nil {
		t.Fatal(err)
	}
	var previewUser string
	foundAbandoned := false
	for _, m := range ps.Messages {
		if m.Kind == "user" {
			previewUser = m.Text
		}
		if m.Text == "abandoned" {
			foundAbandoned = true
		}
		if m.Text == "done" {
			t.Fatal("active branch message leaked into selected leaf preview")
		}
	}
	if !foundAbandoned || previewUser != "abandoned" {
		t.Fatalf("preview messages = %+v", ps.Messages)
	}

	// Switch to the abandoned branch: appends an invisible custom leaf marker,
	// preserving all existing bytes/entries and making Pi resume from there.
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := SwitchBranchIn(home, "sess-1", "branch"); err != nil {
		t.Fatal(err)
	}
	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(string(after), string(before)) {
		t.Fatal("SwitchBranchIn rewrote existing transcript bytes")
	}
	lines := strings.Split(strings.TrimSpace(string(after)), "\n")
	lastLine := lines[len(lines)-1]
	var marker struct {
		Type       string `json:"type"`
		ID         string `json:"id"`
		ParentID   string `json:"parentId"`
		CustomType string `json:"customType"`
	}
	if err := json.Unmarshal([]byte(lastLine), &marker); err != nil {
		t.Fatalf("parse marker %q: %v", lastLine, err)
	}
	if marker.Type != "custom" || marker.ParentID != "branch" || marker.CustomType != "cc-webui.branch-switch" || marker.ID == "" {
		t.Fatalf("marker = %+v", marker)
	}

	// After switching, the active branch is the marker leaf; the two distinct
	// branch tips are still deduplicated (not counted as an extra branch).
	branches, active, err = ListBranchesIn(home, "sess-1")
	if err != nil {
		t.Fatal(err)
	}
	if active != marker.ID {
		t.Fatalf("active leaf after switch = %q, want marker %q", active, marker.ID)
	}
	if len(branches) != 2 {
		t.Fatalf("branches after switch = %+v", branches)
	}
	if !branches[0].Active || branches[0].LeafID != marker.ID || branches[0].Preview != "abandoned" {
		t.Fatalf("active branch after switch = %+v", branches[0])
	}
	cur, err := FetchSessionIn(home, "sess-1")
	if err != nil {
		t.Fatal(err)
	}
	hasAbandoned, hasDone := false, false
	for _, m := range cur.Messages {
		if m.Text == "abandoned" {
			hasAbandoned = true
		}
		if m.Text == "done" {
			hasDone = true
		}
	}
	if !hasAbandoned || hasDone {
		t.Fatalf("active messages after switch = %+v", cur.Messages)
	}

	// Switch back to the original branch by its leaf id.
	if err := SwitchBranchIn(home, "sess-1", "e5"); err != nil {
		t.Fatal(err)
	}
	cur, err = FetchSessionIn(home, "sess-1")
	if err != nil {
		t.Fatal(err)
	}
	hasAbandoned, hasDone = false, false
	for _, m := range cur.Messages {
		if m.Text == "abandoned" {
			hasAbandoned = true
		}
		if m.Text == "done" {
			hasDone = true
		}
	}
	if hasAbandoned || !hasDone {
		t.Fatalf("restored active messages = %+v", cur.Messages)
	}

	if err := SwitchBranchIn(home, "sess-1", "missing"); err == nil {
		t.Fatal("unknown leaf should fail")
	}
}

func TestPiTreeBranchPlainMessagesAndTrailingNewline(t *testing.T) {
	home := t.TempDir()
	// Two root-level questions; no trailing newline on the file.
	body := `{"type":"session","version":3,"id":"tree-2","timestamp":"2026-12-22T09:00:00.000Z","cwd":"/tmp/x"}
{"type":"message","id":"u1","parentId":null,"timestamp":"2026-12-22T09:00:01.000Z","message":{"role":"user","content":"first path","timestamp":1}}
{"type":"message","id":"a1","parentId":"u1","timestamp":"2026-12-22T09:00:02.000Z","message":{"role":"assistant","model":"m","content":[{"type":"text","text":"answer one"}],"stopReason":"stop"}}
{"type":"message","id":"u2","parentId":"a1","timestamp":"2026-12-22T09:00:03.000Z","message":{"role":"user","content":"second path","timestamp":2}}
{"type":"message","id":"a2","parentId":"u2","timestamp":"2026-12-22T09:00:04.000Z","message":{"role":"assistant","model":"m","content":[{"type":"text","text":"answer two"}],"stopReason":"stop"}}`
	path := writePiSession(t, home, "--tmp-x--", "2026-12-22T09-00-00-000Z_tree-2.jsonl", body)
	branches, active, err := ListBranchesIn(home, "tree-2")
	if err != nil {
		t.Fatal(err)
	}
	// Linear session: a1 is not a leaf (it has child u2), only a2 is a tip.
	if len(branches) != 1 || branches[0].LeafID != "a2" || active != "a2" || branches[0].Title != "first path" || branches[0].Preview != "answer two" {
		t.Fatalf("linear branches = %+v, active=%q", branches, active)
	}
	// Append a branch at a1 using an explicit fork message entry (simulating
	// Pi /tree branch behavior), so a1 gets two children.
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString("\n" + `{"type":"message","id":"u3","parentId":"a1","timestamp":"2026-12-22T09:00:05.000Z","message":{"role":"user","content":"alternate path","timestamp":3}}` + "\n"); err != nil {
		t.Fatal(err)
	}
	f.Close()
	branches, _, err = ListBranchesIn(home, "tree-2")
	if err != nil {
		t.Fatal(err)
	}
	if len(branches) != 2 {
		t.Fatalf("branches after split = %+v", branches)
	}
	leaf := ""
	for _, b := range branches {
		if b.Preview == "alternate path" {
			leaf = b.LeafID
		}
	}
	if leaf != "u3" {
		t.Fatalf("alternate branch = %+v", branches)
	}
	// File lacking trailing newline still gets exactly one newline before the marker.
	trim := strings.TrimRight(string(mustRead(t, path)), "\n")
	if err := os.WriteFile(path, []byte(trim), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := SwitchBranchIn(home, "tree-2", leaf); err != nil {
		t.Fatal(err)
	}
	got := string(mustRead(t, path))
	if strings.Contains(got, "\n\n") {
		t.Fatalf("double newline inserted: %q", got[len(got)-80:])
	}
	lines := strings.Split(strings.TrimRight(got, "\n"), "\n")
	var lastMarker struct {
		Type     string `json:"type"`
		ParentID string `json:"parentId"`
	}
	if err := json.Unmarshal([]byte(lines[len(lines)-1]), &lastMarker); err != nil ||
		lastMarker.Type != "custom" || lastMarker.ParentID != "u3" {
		t.Fatalf("marker not on fresh last line: %q (%v)", lines[len(lines)-1], err)
	}
}

func mustRead(t *testing.T, path string) []byte {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return b
}
