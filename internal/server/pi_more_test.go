package server

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"cc-webui/internal/config"
	"cc-webui/internal/pihist"
	"cc-webui/internal/runner"
	"cc-webui/internal/store"
)

func TestMergePiProviders(t *testing.T) {
	cfg := &config.Config{
		CLIs: []config.CLI{
			{Name: "pi", Kind: config.KindPi},
			{Name: "pi2", Kind: config.KindPi},
			{Name: "claude", Kind: config.KindClaude},
		},
		Providers: []config.Provider{
			{Name: "custom-pi", Kind: config.KindPi, ProviderID: "openai"},
			{Name: "pi-declared", Kind: config.KindPi, ProviderID: "declared-id"},
		},
	}
	got := mergePiProviders(cfg, map[string][]string{
		"pi":     {"openai", "anthropic", "declared-id", "anthropic"},
		"pi2":    {"anthropic", "groq"},
		"claude": {"ignored"},
	})
	var names, ids []string
	for _, p := range got {
		if p.Kind != config.KindPi {
			t.Errorf("provider %q kind = %q", p.Name, p.Kind)
		}
		names = append(names, p.Name)
		ids = append(ids, p.ProviderID)
		if want := strings.TrimPrefix(p.Name, "pi-"); p.ProviderID != want {
			t.Errorf("provider %q provider_id = %q", p.Name, p.ProviderID)
		}
	}
	if !reflect.DeepEqual(names, []string{"pi-anthropic", "pi-groq"}) {
		t.Fatalf("names = %v", names)
	}
	if !reflect.DeepEqual(ids, []string{"anthropic", "groq"}) {
		t.Fatalf("provider ids = %v", ids)
	}
	if mergePiProviders(nil, map[string][]string{"pi": {"x"}}) != nil {
		t.Fatal("nil config must yield no providers")
	}
	// A declared display name shadows the same generated name even if provider_id differs.
	cfg2 := &config.Config{
		CLIs:      []config.CLI{{Name: "pi", Kind: config.KindPi}},
		Providers: []config.Provider{{Name: "pi-anthropic", Kind: config.KindPi, ProviderID: "something-else"}},
	}
	if got := mergePiProviders(cfg2, map[string][]string{"pi": {"anthropic"}}); len(got) != 0 {
		t.Fatalf("declared name shadow failed: %+v", got)
	}
}

func TestPiSessionRenameSync(t *testing.T) {
	dir := t.TempDir()
	home := filepath.Join(dir, "pi-home")
	srcDir := filepath.Join(home, "sessions", "--w--")
	if err := os.MkdirAll(srcDir, 0o700); err != nil {
		t.Fatal(err)
	}
	fixture := `{"type":"session","version":3,"id":"pi-ren-1","timestamp":"2026-12-22T09:00:00.000Z","cwd":"/tmp/x"}
{"type":"message","id":"u1","parentId":null,"timestamp":"2026-12-22T09:00:01.000Z","message":{"role":"user","content":[{"type":"text","text":"hi"}],"timestamp":1}}
`
	if err := os.WriteFile(filepath.Join(srcDir, "2026-12-22T09-00-00-000Z_pi-ren-1.jsonl"), []byte(fixture), 0o600); err != nil {
		t.Fatal(err)
	}
	work := filepath.Join(dir, "work")
	if err := os.MkdirAll(work, 0o755); err != nil {
		t.Fatal(err)
	}
	cfg := &config.Config{
		DataDir: dir,
		CLIs:    []config.CLI{{Name: "pi", Kind: config.KindPi, Path: "pi", Home: home, PermissionMode: "bypassPermissions"}},
		Providers: []config.Provider{
			{Name: "pi-opencode-go", Kind: config.KindPi, ProviderID: "opencode-go"},
		},
	}
	cm := config.NewManager("", cfg)
	st, err := store.Open(filepath.Join(dir, "data"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	mgr := runner.NewManager(cm, st)
	defer mgr.Close()
	s := &Server{cm: cm, st: st, mgr: mgr}
	now := time.Now()
	sess := &store.Session{
		ID: "s1", Name: "Old", CLI: "pi", Provider: "pi-opencode-go", Cwd: work,
		ClaudeSessionID: "pi-ren-1", CreatedAt: now, UpdatedAt: now,
	}
	if err := st.Upsert(sess, nil); err != nil {
		t.Fatal(err)
	}
	w := patchSession(t, s, "s1", map[string]any{"name": "New Pi Name"})
	if w.Code != 200 {
		t.Fatalf("patch rename = %d: %s", w.Code, w.Body.String())
	}
	if cur := st.Get("s1"); cur == nil || cur.Name != "New Pi Name" {
		t.Fatalf("store name after patch = %+v", cur)
	}
	ps, err := pihist.FetchSessionIn(home, "pi-ren-1")
	if err != nil || ps.Title != "New Pi Name" {
		t.Fatalf("pi transcript title = %q, err=%v", ps.Title, err)
	}
}

func TestPiProviderDiscovery(t *testing.T) {
	dir := t.TempDir()
	home := filepath.Join(dir, "home")
	if err := os.MkdirAll(home, 0o700); err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(dir, "pi")
	script := "#!/bin/sh\necho 'provider     model    context  max-out  thinking  images'\n" +
		"echo 'opencode-go  m1       1M       128K     yes       yes'\n" +
		"echo 'acme         m2       512K     64K      no        no'\n"
	if err := os.WriteFile(bin, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	cfg := &config.Config{
		DataDir: dir,
		CLIs:    []config.CLI{{Name: "pi", Kind: config.KindPi, Path: bin, Home: home}},
		Providers: []config.Provider{
			{Name: "pi-opencode-go", Kind: config.KindPi, ProviderID: "opencode-go"},
		},
	}
	cm := config.NewManager("", cfg)
	s := &Server{cm: cm}
	s.discoverOpenCodeProviders()
	got := cm.Get().ProviderByName("pi-acme")
	if got == nil || got.Kind != config.KindPi || got.ProviderID != "acme" {
		t.Fatalf("discovered pi-acme = %+v", got)
	}
	if p := cm.Get().ProviderByName("pi-opencode-go"); p == nil || p.ProviderID != "opencode-go" {
		t.Fatalf("declared pi-opencode-go = %+v", p)
	}
	// Explicit config covers opencode-go: no duplicate discovered entry with that id.
	for _, p := range cm.Get().DiscoveredProviders {
		if p.ProviderID == "opencode-go" {
			t.Fatalf("declared-covered provider leaked into discovered list: %+v", p)
		}
	}
}

func TestPiAuthEndpoint(t *testing.T) {
	dir := t.TempDir()
	bin := filepath.Join(dir, "pi")
	script := "#!/bin/sh\n" +
		"if [ \"$1\" = auth ] && [ \"$2\" = check ] && [ \"$3\" = --provider ]; then\n" +
		"  if [ \"$4\" = bad-provider ]; then echo '{\"status\":\"not_ready\",\"provider\":\"bad-provider\",\"reason\":\"provider_not_found\"}'; exit 1; fi\n" +
		"  echo '{\"status\":\"ready\",\"provider\":\"opencode-go\",\"authType\":\"api_key\"}'; exit 0\n" +
		"fi\n" +
		"echo bad-args >&2; exit 1\n"
	if err := os.WriteFile(bin, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	cfg := &config.Config{
		DataDir: dir,
		CLIs:    []config.CLI{{Name: "pi", Kind: config.KindPi, Path: bin, Home: filepath.Join(dir, "home")}},
		Providers: []config.Provider{
			{Name: "pi-opencode-go", Kind: config.KindPi, ProviderID: "opencode-go"},
			{Name: "pi-bad", Kind: config.KindPi, ProviderID: "bad-provider"},
		},
	}
	s := &Server{cm: config.NewManager("", cfg)}

	call := func(provider string) (int, map[string]any) {
		req := httptest.NewRequest("GET", "/api/pi-auth?cli=pi&provider="+provider, nil)
		w := httptest.NewRecorder()
		s.handlePiAuth(w, req)
		var out map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
			t.Fatalf("decode response (%d): %v: %s", w.Code, err, w.Body.String())
		}
		return w.Code, out
	}
	if code, out := call("pi-opencode-go"); code != 200 || out["status"] != "ready" || out["auth_type"] != "api_key" || out["provider_id"] != "opencode-go" {
		t.Fatalf("ready auth = %d %+v", code, out)
	}
	// Non-ready exits nonzero in the CLI but still prints JSON: 200 + status/reason.
	if code, out := call("pi-bad"); code != 200 || out["status"] != "not_ready" || out["reason"] != "provider_not_found" {
		t.Fatalf("not_ready auth = %d %+v", code, out)
	}
	if code, _ := call("pi-missing"); code != 400 {
		t.Fatalf("unknown provider code = %d, want 400", code)
	}
}

func TestPiForkHandler(t *testing.T) {
	dir := t.TempDir()
	home := filepath.Join(dir, "pi-home")
	work := filepath.Join(dir, "work")
	if err := os.MkdirAll(work, 0o755); err != nil {
		t.Fatal(err)
	}
	srcDir := filepath.Join(home, "sessions", "--old--")
	if err := os.MkdirAll(srcDir, 0o700); err != nil {
		t.Fatal(err)
	}
	fixture := `{"type":"session","version":3,"id":"pi-src-1","timestamp":"2026-12-22T09:00:00.000Z","cwd":"/tmp/x"}
{"type":"message","id":"u1","parentId":null,"timestamp":"2026-12-22T09:00:01.000Z","message":{"role":"user","content":[{"type":"text","text":"hi"}],"timestamp":1}}
{"type":"message","id":"a1","parentId":"u1","timestamp":"2026-12-22T09:00:02.000Z","message":{"role":"assistant","model":"m","content":[{"type":"text","text":"hello"}],"usage":{"input":1,"output":1},"stopReason":"stop","timestamp":2}}
`
	if err := os.WriteFile(filepath.Join(srcDir, "2026-12-22T09-00-00-000Z_pi-src-1.jsonl"), []byte(fixture), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg := &config.Config{
		DataDir: dir,
		CLIs:    []config.CLI{{Name: "pi", Kind: config.KindPi, Path: "pi", Home: home, PermissionMode: "bypassPermissions"}},
		Providers: []config.Provider{
			{Name: "pi-opencode-go", Kind: config.KindPi, ProviderID: "opencode-go"},
		},
	}
	cm := config.NewManager("", cfg)
	st, err := store.Open(filepath.Join(dir, "data"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	mgr := runner.NewManager(cm, st)
	defer mgr.Close()
	s := &Server{cm: cm, st: st, mgr: mgr}
	now := time.Now()
	src := &store.Session{
		ID: "src", Name: "Source", CLI: "pi", Provider: "pi-opencode-go", Cwd: work,
		ClaudeSessionID: "pi-src-1", PermissionMode: "plan", RolePrompt: "ROLE",
		CreatedAt: now, UpdatedAt: now,
	}
	if err := st.Upsert(src, nil); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest("POST", "/api/sessions/src/fork", strings.NewReader(`{"name":"Forked"}`))
	w := httptest.NewRecorder()
	s.handlePiFork(w, req, src)
	if w.Code != 200 {
		t.Fatalf("fork status = %d: %s", w.Code, w.Body.String())
	}
	var view map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &view); err != nil {
		t.Fatal(err)
	}
	newSessID, _ := view["id"].(string)
	if newSessID == "" || newSessID == "src" {
		t.Fatalf("forked view id = %v", view["id"])
	}
	cur := st.Get(newSessID)
	if cur == nil || cur.Name != "Forked" || cur.CLI != "pi" || cur.Provider != "pi-opencode-go" ||
		cur.Cwd != work || cur.PermissionMode != "plan" || cur.RolePrompt != "ROLE" || cur.ClaudeSessionID == "" ||
		cur.ClaudeSessionID == "pi-src-1" {
		t.Fatalf("forked session = %+v", cur)
	}
	forked, err := pihist.FetchSessionIn(home, cur.ClaudeSessionID)
	if err != nil {
		t.Fatalf("fetch forked pi session: %v", err)
	}
	if len(forked.Messages) != 2 || forked.Messages[0].Text != "hi" || forked.Messages[1].Text != "hello" {
		t.Fatalf("forked messages = %+v", forked.Messages)
	}
	// Source transcript untouched.
	if srcSess, err := pihist.FetchSessionIn(home, "pi-src-1"); err != nil || len(srcSess.Messages) != 2 {
		t.Fatalf("source session after fork = %+v, %v", srcSess, err)
	}
	// Session without a Pi id cannot be forked yet.
	bad := *src
	bad.ID = "src-empty"
	bad.ClaudeSessionID = ""
	w2 := httptest.NewRecorder()
	s.handlePiFork(w2, httptest.NewRequest("POST", "/api/sessions/src-empty/fork", nil), &bad)
	if w2.Code != 400 {
		t.Fatalf("fork without session id = %d, want 400", w2.Code)
	}
}

func TestPiCatalogStaleWhileRevalidate(t *testing.T) {
	dir := t.TempDir()
	home := filepath.Join(dir, "home")
	if err := os.MkdirAll(home, 0o700); err != nil {
		t.Fatal(err)
	}
	modelsFile := filepath.Join(home, "models.txt")
	writeModels := func(model string) {
		body := "provider     model    context  max-out  thinking  images\nopencode-go  " + model + "  1M       128K     yes       yes\n"
		if err := os.WriteFile(modelsFile, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	writeModels("m1")
	bin := filepath.Join(dir, "pi")
	script := "#!/bin/sh\ncat \"$PI_CODING_AGENT_DIR/models.txt\"\n"
	if err := os.WriteFile(bin, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	cfg := &config.Config{
		DataDir: dir,
		CLIs:    []config.CLI{{Name: "pi", Kind: config.KindPi, Path: bin, Home: home}},
		Providers: []config.Provider{
			{Name: "pi-opencode-go", Kind: config.KindPi, ProviderID: "opencode-go"},
		},
	}
	s := &Server{cm: config.NewManager("", cfg)}
	cli := &cfg.CLIs[0]
	prov := &cfg.Providers[0]

	// Cold cache fetches synchronously.
	cat, err := s.piCatalogFor(cli, prov, true)
	if err != nil || cat.Find("m1") == nil {
		t.Fatalf("cold catalog = %+v, %v", cat, err)
	}
	// Change the CLI output; fresh=true returns the cached catalog immediately
	// and refreshes in the background; a later non-fresh read sees m2.
	writeModels("m2")
	quick, err := s.piCatalogFor(cli, prov, true)
	if err != nil || quick.Find("m1") == nil {
		t.Fatalf("stale-while-revalidate read = %+v, %v (want cached m1 returned immediately)", quick, err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for {
		cat, err = s.piCatalogFor(cli, prov, false)
		if err == nil && cat.Find("m2") != nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("background refresh did not land m2: %+v, %v", cat, err)
		}
		time.Sleep(20 * time.Millisecond)
	}
}
