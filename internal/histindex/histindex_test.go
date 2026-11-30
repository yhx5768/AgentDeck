package histindex

import (
	"path/filepath"
	"strings"
	"testing"
)

func testDocs() []Doc {
	return []Doc{
		{SessionID: "s1", EventIndex: 0, Round: 1, Ts: 1000, Role: "user", Kind: "text", Text: "请把历史压缩索引做好，再部署到生产。"},
		{SessionID: "s1", EventIndex: 1, Round: 1, Ts: 1100, Role: "tool", Kind: "tool", Tool: "Bash", Text: "Bash go test ./... 运行测试"},
		{SessionID: "s1", EventIndex: 2, Round: 1, Ts: 1200, Role: "assistant", Kind: "text", Text: "历史压缩索引已经完成，测试通过。"},
		{SessionID: "s2", EventIndex: 0, Round: 1, Ts: 2000, Role: "user", Kind: "text", Text: "Another session mentions deployment."},
	}
}

func openTest(t *testing.T) *Store {
	t.Helper()
	s, err := Open(filepath.Join(t.TempDir(), "idx.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return s
}

func TestSearchChineseSubstringAndSnippet(t *testing.T) {
	s := openTest(t)
	if err := s.ReplaceSession("s1", "fp1", testDocs()[:3]); err != nil {
		t.Fatal(err)
	}
	hits, err := s.Search(Query{Text: "历史压缩", Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	if len(hits) != 2 {
		t.Fatalf("hits = %d, want 2: %+v", len(hits), hits)
	}
	// The marked snippet must contain both query characters and be readable
	// (no CJK segmentation spaces).
	if !strings.Contains(hits[0].Snippet, "<mark>") || !strings.Contains(hits[0].Snippet, "历史") {
		t.Fatalf("snippet = %q", hits[0].Snippet)
	}
	if strings.Contains(hits[0].Snippet, "历 史") {
		t.Fatalf("snippet must use the original text, got %q", hits[0].Snippet)
	}
}

func TestSearchTwoCharQuery(t *testing.T) {
	s := openTest(t)
	if err := s.ReplaceSession("s1", "fp1", testDocs()[:3]); err != nil {
		t.Fatal(err)
	}
	hits, err := s.Search(Query{Text: "部署", Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	if len(hits) != 1 || hits[0].Role != "user" {
		t.Fatalf("two-char hits = %+v", hits)
	}
}

func TestSearchRoleTimeAndSessionFilters(t *testing.T) {
	s := openTest(t)
	if err := s.ReplaceSession("s1", "fp1", testDocs()[:3]); err != nil {
		t.Fatal(err)
	}
	if err := s.ReplaceSession("s2", "fp2", testDocs()[3:]); err != nil {
		t.Fatal(err)
	}

	if hits, _ := s.Search(Query{Text: "测试", Roles: []string{"tool"}, Limit: 10}); len(hits) != 1 || hits[0].Tool != "Bash" {
		t.Fatalf("role filter = %+v", hits)
	}
	if hits, _ := s.Search(Query{Text: "索引", Since: 1150, Limit: 10}); len(hits) != 1 || hits[0].Role != "assistant" {
		t.Fatalf("since filter = %+v", hits)
	}
	if hits, _ := s.Search(Query{Text: "索引", SessionID: "s2", Limit: 10}); len(hits) != 0 {
		t.Fatalf("session filter = %+v", hits)
	}
	if hits, _ := s.Search(Query{Text: "deployment", Limit: 10}); len(hits) != 1 || hits[0].SessionID != "s2" {
		t.Fatalf("cross-session english = %+v", hits)
	}
	if hits, _ := s.Search(Query{Text: "deploy", Limit: 10}); len(hits) != 1 {
		t.Fatalf("prefix english = %+v", hits)
	}
}

func TestReplaceSessionIsIncremental(t *testing.T) {
	s := openTest(t)
	if err := s.ReplaceSession("s1", "fp1", testDocs()[:3]); err != nil {
		t.Fatal(err)
	}
	if err := s.ReplaceSession("s2", "fp2", testDocs()[3:]); err != nil {
		t.Fatal(err)
	}
	// Rebuilding s1 must not touch s2.
	if err := s.ReplaceSession("s1", "fp3", []Doc{{SessionID: "s1", Round: 1, Ts: 3000, Role: "user", Kind: "text", Text: "完全不同的内容"}}); err != nil {
		t.Fatal(err)
	}
	if hits, _ := s.Search(Query{Text: "历史", Limit: 10}); len(hits) != 0 {
		t.Fatalf("old s1 rows survived: %+v", hits)
	}
	if hits, _ := s.Search(Query{Text: "deployment", Limit: 10}); len(hits) != 1 {
		t.Fatalf("s2 rows were lost: %+v", hits)
	}
	info, ok, _ := s.Session("s1")
	if !ok || info.Fingerprint != "fp3" || info.Docs != 1 {
		t.Fatalf("session info = %+v ok=%v", info, ok)
	}
}

func TestStats(t *testing.T) {
	s := openTest(t)
	if err := s.ReplaceSession("s1", "fp1", testDocs()[:3]); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Search(Query{Text: "索引", Limit: 10}); err != nil {
		t.Fatal(err)
	}
	st, err := s.Stats()
	if err != nil {
		t.Fatal(err)
	}
	if st.Docs != 3 || st.Sessions != 1 || st.Queries != 1 || st.SizeBytes <= 0 {
		t.Fatalf("stats = %+v", st)
	}
}

func TestBuildMatchEscapesOperators(t *testing.T) {
	cases := map[string]string{
		`foo-bar`:  `"foo-bar"`,
		`"quoted"`: `quoted*`,
		`hello`:    `hello*`,
	}
	for in, want := range cases {
		got, err := buildMatch(in)
		if err != nil {
			t.Fatalf("%q: %v", in, err)
		}
		if got != want {
			t.Fatalf("buildMatch(%q) = %q, want %q", in, got, want)
		}
	}
	if _, err := buildMatch("   "); err == nil {
		t.Fatal("empty query must error")
	}
	if _, err := buildMatch("!!! …"); err != ErrNoTerms {
		t.Fatalf("punctuation-only query must return ErrNoTerms, got %v", err)
	}
}
