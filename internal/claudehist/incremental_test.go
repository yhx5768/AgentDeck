package claudehist

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// incTestFile writes raw lines (each ending in \n) to a transcript under a
// temp HOME and returns the session cwd/id plus the file path.
func incTestFile(t *testing.T, lines ...string) (string, string, string) {
	t.Helper()
	root := t.TempDir()
	t.Setenv("HOME", root)
	cwd := filepath.Join(root, "proj")
	if err := os.MkdirAll(cwd, 0o700); err != nil {
		t.Fatal(err)
	}
	path := HistoryPath(cwd, "s1")
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	raw := ""
	for _, l := range lines {
		raw += l + "\n"
	}
	if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}
	return cwd, "s1", path
}

func appendRaw(t *testing.T, path, raw string) {
	t.Helper()
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString(raw); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
}

func assistantLine(id, text string) string {
	return `{"type":"assistant","uuid":"` + id + `","timestamp":"2026-11-30T10:00:00Z","message":{"id":"` + id + `","role":"assistant","content":[{"type":"text","text":"` + text + `"}]}}`
}

func TestReadEventsFromInAppendsOnlyNewLines(t *testing.T) {
	cwd, sid, path := incTestFile(t, realUserLine("u1", "hello"), assistantLine("a1", "hi"))
	first, err := ReadEventsFromIn(ClaudeProfile, cwd, sid, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(first.Events) != 2 || first.Reset || first.Lines != 2 {
		t.Fatalf("first = %+v", first)
	}
	fi, _ := os.Stat(path)
	if first.Offset != fi.Size() {
		t.Fatalf("offset = %d, want size %d", first.Offset, fi.Size())
	}

	appendRaw(t, path, assistantLine("a2", "delta")+"\n")
	second, err := ReadEventsFromIn(ClaudeProfile, cwd, sid, first.Offset)
	if err != nil {
		t.Fatal(err)
	}
	if len(second.Events) != 1 || second.Reset {
		t.Fatalf("second = %d events reset=%v", len(second.Events), second.Reset)
	}
	if second.Offset <= first.Offset {
		t.Fatalf("offset did not advance: %d -> %d", first.Offset, second.Offset)
	}

	third, err := ReadEventsFromIn(ClaudeProfile, cwd, sid, second.Offset)
	if err != nil {
		t.Fatal(err)
	}
	if len(third.Events) != 0 || third.Offset != second.Offset {
		t.Fatalf("no-op read = %+v", third)
	}
}

func TestReadEventsFromInWaitsForCompleteLine(t *testing.T) {
	line1 := realUserLine("u1", "hello")
	line2 := assistantLine("a2", "half")
	half := line2[:len(line2)/2]
	root := t.TempDir()
	t.Setenv("HOME", root)
	cwd := filepath.Join(root, "proj")
	path := HistoryPath(cwd, "s1")
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(line1+"\n"+half), 0o600); err != nil {
		t.Fatal(err)
	}
	first, err := ReadEventsFromIn(ClaudeProfile, cwd, "s1", 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(first.Events) != 1 || first.Reset {
		t.Fatalf("half-line read = %d events reset=%v", len(first.Events), first.Reset)
	}
	if first.Offset != int64(len(line1)+1) {
		t.Fatalf("offset = %d, want %d (end of complete line)", first.Offset, len(line1)+1)
	}
	appendRaw(t, path, line2[len(line2)/2:]+"\n")
	second, err := ReadEventsFromIn(ClaudeProfile, cwd, "s1", first.Offset)
	if err != nil {
		t.Fatal(err)
	}
	if len(second.Events) != 1 || second.Reset {
		t.Fatalf("completed line read = %d events reset=%v", len(second.Events), second.Reset)
	}
}

func TestReadEventsFromInResetsOnTruncateAndBadOffset(t *testing.T) {
	cwd, sid, path := incTestFile(t,
		realUserLine("u1", "one"),
		assistantLine("a1", "two"),
		realUserLine("u2", "three"),
	)
	first, err := ReadEventsFromIn(ClaudeProfile, cwd, sid, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(first.Events) != 3 {
		t.Fatal(len(first.Events))
	}
	if err := os.Truncate(path, int64(len(realUserLine("u1", "one"))+1)); err != nil {
		t.Fatal(err)
	}
	truncated, err := ReadEventsFromIn(ClaudeProfile, cwd, sid, first.Offset)
	if err != nil {
		t.Fatal(err)
	}
	if !truncated.Reset || len(truncated.Events) != 1 {
		t.Fatalf("truncated read = %d events reset=%v", len(truncated.Events), truncated.Reset)
	}

	// An offset that points into the middle of a line must force a full read
	// rather than decoding a fragment as a line.
	mid, err := ReadEventsFromIn(ClaudeProfile, cwd, sid, truncated.Offset-3)
	if err != nil {
		t.Fatal(err)
	}
	if !mid.Reset {
		t.Fatalf("mid-line offset did not reset: %+v", mid)
	}
	if len(mid.Events) != 1 {
		t.Fatalf("mid-line offset events = %d, want full 1", len(mid.Events))
	}
}

func TestConvertInMatchesIncrementalChunks(t *testing.T) {
	cwd, sid, path := incTestFile(t,
		realUserLine("u1", "hello"),
		assistantLine("a1", "one"),
		realUserLine("u2", "again"),
		assistantLine("a2", "two"),
	)
	full, err := ConvertIn(ClaudeProfile, cwd, sid)
	if err != nil {
		t.Fatal(err)
	}
	var chunks []string
	raw, _ := os.ReadFile(path)
	lines := strings.SplitAfter(string(raw), "\n")
	for i := 0; i < len(lines); i += 2 {
		chunk := lines[i]
		if i+1 < len(lines) {
			chunk += lines[i+1]
		}
		if chunk != "" {
			chunks = append(chunks, chunk)
		}
	}
	if err := os.WriteFile(path, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	var got int
	var events int
	for _, chunk := range chunks {
		appendRaw(t, path, chunk)
		res, err := ReadEventsFromIn(ClaudeProfile, cwd, sid, int64(got))
		if err != nil {
			t.Fatal(err)
		}
		if res.Reset {
			t.Fatalf("chunk read reset at offset %d", got)
		}
		events += len(res.Events)
		got = int(res.Offset)
	}
	if events != len(full) {
		t.Fatalf("incremental events = %d, full = %d", events, len(full))
	}
}
