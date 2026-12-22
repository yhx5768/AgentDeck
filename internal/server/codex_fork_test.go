package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"cc-webui/internal/config"
	"cc-webui/internal/runner"
	"cc-webui/internal/store"
)

// codexForkServer wires a Server whose codex cli is a fake script: it answers
// `exec fork ...` with a thread.started line and exits 0, so handleFork can be
// exercised end to end without spawning a real codex.
func codexForkServer(t *testing.T) (*Server, *store.Store, string) {
	t.Helper()
	dir := t.TempDir()
	logPath := filepath.Join(dir, "fork-args.log")
	script := "#!/bin/sh\nprintf '%s\\n' \"$*\" > " + logPath + "\ncat <<'EOF'\n{\"type\":\"thread.started\",\"thread_id\":\"forked-codex-thread\"}\nEOF\n"
	cliPath := filepath.Join(dir, "fakecodex")
	if err := os.WriteFile(cliPath, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	cfg := &config.Config{
		DataDir: dir,
		CLIs: []config.CLI{
			{Name: "codex-wrapper", Kind: config.KindCodex, Path: cliPath, PermissionMode: "bypassPermissions", ModelProvider: "custom-provider"},
			{Name: "oc", Kind: config.KindOpenCode, Path: "opencode"},
		},
		Providers: []config.Provider{
			{Name: "codex-wrapper-provider", Kind: config.KindCodex, Models: []config.Model{{Name: "gpt-6.3-astra"}}},
			{Name: "oc-p", Kind: config.KindOpenCode, Models: []config.Model{{Name: "kimi-k3"}}},
		},
	}
	cm := config.NewManager(filepath.Join(dir, "config.yaml"), cfg)
	st, err := store.Open(filepath.Join(dir, "data"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	return &Server{cm: cm, st: st, mgr: runner.NewManager(cm, st)}, st, logPath
}

// TestForkCodexSession: POST /api/sessions/{id}/fork on a codex session runs
// the CLI's official fork, stores the new thread id, and keeps the fork a
// sibling of the source (same ParentID/owner) inheriting CLI/Provider/Model/
// Effort/PermissionMode/RolePrompt/Cwd/MainAgent — while NOT copying Goal.
func TestForkCodexSession(t *testing.T) {
	s, st, logPath := codexForkServer(t)
	cwd := t.TempDir()
	src := &store.Session{
		ID: "src-codex", Name: "codex worker", CLI: "codex-wrapper", Provider: "codex-wrapper-provider",
		ModelOverride: "gpt-6.3-astra", EffortOverride: "xhigh", PermissionMode: "bypassPermissions",
		RolePrompt: "routing rules", MainAgent: true, ParentID: "parent-1",
		Cwd: cwd, ClaudeSessionID: "source-thread-id",
		Goal: &store.Goal{Text: "keep going", MaxTurns: 3, MaxHours: 1, Status: store.GoalActive},
	}
	if err := st.Upsert(src, nil); err != nil {
		t.Fatal(err)
	}

	req := httptest.NewRequest(http.MethodPost, "/api/sessions/src-codex/fork", nil)
	req.SetPathValue("id", src.ID)
	w := httptest.NewRecorder()
	s.handleFork(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("fork: code = %d, body=%s", w.Code, w.Body.String())
	}
	var view sessionView
	if err := json.Unmarshal(w.Body.Bytes(), &view); err != nil {
		t.Fatal(err)
	}
	forked := st.Get(view.Session.ID)
	if forked == nil {
		t.Fatal("forked session not stored")
	}
	if forked.ClaudeSessionID != "forked-codex-thread" {
		t.Fatalf("forked thread id = %q", forked.ClaudeSessionID)
	}
	if forked.CLI != src.CLI || forked.Provider != src.Provider ||
		forked.ModelOverride != src.ModelOverride || forked.EffortOverride != src.EffortOverride ||
		forked.PermissionMode != src.PermissionMode || forked.RolePrompt != src.RolePrompt ||
		forked.Cwd != src.Cwd || forked.MainAgent != src.MainAgent || forked.ParentID != src.ParentID {
		t.Fatalf("fork must inherit the source profile: %+v", forked)
	}
	if forked.Name != "codex worker (fork)" {
		t.Fatalf("default name = %q", forked.Name)
	}
	if forked.Goal != nil {
		t.Fatalf("fork must not inherit Goal: %+v", forked.Goal)
	}
	if forked.ID == src.ID {
		t.Fatal("fork must get a fresh session id")
	}

	raw, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	got := strings.TrimSpace(string(raw))
	if !strings.Contains(got, "exec fork --json --skip-git-repo-check") ||
		!strings.Contains(got, "--dangerously-bypass-approvals-and-sandbox") ||
		!strings.Contains(got, "-m gpt-6.3-astra") ||
		!strings.Contains(got, "-c model_reasoning_effort=xhigh") ||
		!strings.HasSuffix(got, "source-thread-id") {
		t.Fatalf("fork argv = %s", got)
	}
}

// TestForkCodexWithoutThreadID: a codex session that never had a turn has no
// thread id — fork must 400 like the claude/qoder path.
func TestForkCodexWithoutThreadID(t *testing.T) {
	s, st, _ := codexForkServer(t)
	src := &store.Session{ID: "src-codex", Name: "fresh", CLI: "codex-wrapper", Provider: "codex-wrapper-provider", Cwd: t.TempDir()}
	if err := st.Upsert(src, nil); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/sessions/src-codex/fork", nil)
	req.SetPathValue("id", src.ID)
	w := httptest.NewRecorder()
	s.handleFork(w, req)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("code = %d, want 400 (body=%s)", w.Code, w.Body.String())
	}
}

// TestForkRefusesOtherEngines: opencode (and mcode/dsh) still have no fork
// surface and must be refused up front.
func TestForkRefusesOtherEngines(t *testing.T) {
	s, st, _ := codexForkServer(t)
	src := &store.Session{ID: "src-oc", Name: "oc", CLI: "oc", Provider: "oc-p", Cwd: t.TempDir(), ClaudeSessionID: "ses_1"}
	if err := st.Upsert(src, nil); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/sessions/src-oc/fork", nil)
	req.SetPathValue("id", src.ID)
	w := httptest.NewRecorder()
	s.handleFork(w, req)
	if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "暂不支持 fork") {
		t.Fatalf("code = %d, body=%s", w.Code, w.Body.String())
	}
}
