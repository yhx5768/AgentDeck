package runner

import (
	"os"
	"strings"
	"testing"

	"cc-webui/internal/config"
	"cc-webui/internal/store"
)

// TestBuildCodexForkArgs: `codex exec fork` has no --sandbox flag, so the
// sandbox rides on `-c sandbox_mode=...` (bypassPermissions keeps its dedicated
// flag); the model rides on -m; effort on -c model_reasoning_effort; and any
// -c override pins cli.model_provider (some wrappers drop their injected provider as soon
// as -c appears). The source thread id is the last argument.
func TestBuildCodexForkArgs(t *testing.T) {
	cli, prov := codexTestProfile(t)
	cli.PermissionMode = "default"
	sess := &store.Session{
		ModelOverride: "gpt-6.1-sol", EffortOverride: "high", ClaudeSessionID: "thread-src",
	}
	args := (&Manager{}).buildCodexForkArgs(sess, cli, prov)
	got := joined(args)
	for _, want := range []string{
		"exec fork --json --skip-git-repo-check",
		"-m gpt-6.1-sol",
		"-c sandbox_mode=workspace-write",
		"-c model_provider=custom-provider",
		"-c model_reasoning_effort=high",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("fork args missing %q: %s", want, got)
		}
	}
	if !strings.HasSuffix(got, "thread-src") {
		t.Errorf("thread id must be last: %s", got)
	}
	if strings.Contains(got, "--sandbox") {
		t.Errorf("exec fork rejects --sandbox: %s", got)
	}
}

func TestBuildCodexForkArgsBypass(t *testing.T) {
	cli, prov := codexTestProfile(t) // bypassPermissions
	sess := &store.Session{ModelOverride: "gpt-6.1-sol", ClaudeSessionID: "thread-src"}
	got := joined((&Manager{}).buildCodexForkArgs(sess, cli, prov))
	if !strings.Contains(got, "--dangerously-bypass-approvals-and-sandbox") {
		t.Errorf("bypass mode missing dedicated flag: %s", got)
	}
	if strings.Contains(got, "sandbox_mode") {
		t.Errorf("bypass must not also pass sandbox_mode: %s", got)
	}
}

func TestBuildCodexForkArgsPlanReadOnly(t *testing.T) {
	for _, mode := range []string{"plan", "readOnly"} {
		cli, prov := codexTestProfile(t)
		sess := &store.Session{PermissionMode: mode, ClaudeSessionID: "thread-src"}
		got := joined((&Manager{}).buildCodexForkArgs(sess, cli, prov))
		if !strings.Contains(got, "-c sandbox_mode=read-only") {
			t.Errorf("%s mode: %s", mode, got)
		}
	}
}

// TestForkCodexRunsCLI: ForkCodex invokes the cli with the fork argv and
// captures the new thread id from thread.started on stdout. A fake CLI script
// keeps the test offline.
func TestForkCodexRunsCLI(t *testing.T) {
	dir := t.TempDir()
	logPath := dir + "/args.log"
	script := "#!/bin/sh\nprintf '%s\\n' \"$*\" > " + logPath + "\ncat <<'EOF'\n{\"type\":\"thread.started\",\"thread_id\":\"forked-thread-1\"}\nEOF\n"
	cliPath := dir + "/fakecodex"
	if err := os.WriteFile(cliPath, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	cfg := &config.Config{
		DataDir: dir,
		CLIs: []config.CLI{
			{Name: "codex-wrapper", Kind: config.KindCodex, Path: cliPath, PermissionMode: "bypassPermissions", ModelProvider: "custom-provider"},
		},
		Providers: []config.Provider{
			{Name: "codex", Kind: config.KindCodex, Models: []config.Model{{Name: "gpt-6.1-sol"}}},
		},
	}
	m := NewManager(config.NewManager(dir+"/config.yaml", cfg), nil)
	cwd := t.TempDir()
	sess := &store.Session{
		ID: "s1", CLI: "codex-wrapper", Provider: "codex", Cwd: cwd,
		ModelOverride: "gpt-6.1-sol", ClaudeSessionID: "thread-src",
	}
	id, err := m.ForkCodex(sess)
	if err != nil {
		t.Fatalf("ForkCodex: %v", err)
	}
	if id != "forked-thread-1" {
		t.Fatalf("fork id = %q", id)
	}
	raw, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	got := strings.TrimSpace(string(raw))
	if !strings.Contains(got, "exec fork --json --skip-git-repo-check") || !strings.HasSuffix(got, "thread-src") {
		t.Fatalf("argv = %s", got)
	}
}

// TestForkCodexErrors: no source thread id, and a CLI that exits non-zero,
// both surface an error instead of a bogus id.
func TestForkCodexErrors(t *testing.T) {
	dir := t.TempDir()
	script := "#!/bin/sh\necho 'boom: no rollout' >&2\nexit 1\n"
	cliPath := dir + "/fakecodex"
	if err := os.WriteFile(cliPath, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	cfg := &config.Config{
		DataDir: dir,
		CLIs:    []config.CLI{{Name: "codex-wrapper", Kind: config.KindCodex, Path: cliPath}},
		Providers: []config.Provider{
			{Name: "codex", Kind: config.KindCodex, Models: []config.Model{{Name: "m"}}},
		},
	}
	m := NewManager(config.NewManager(dir+"/config.yaml", cfg), nil)
	sess := &store.Session{ID: "s1", CLI: "codex-wrapper", Provider: "codex", Cwd: t.TempDir(), ClaudeSessionID: "thread-src"}
	if _, err := m.ForkCodex(sess); err == nil || !strings.Contains(err.Error(), "boom") {
		t.Fatalf("want stderr surfaced, got %v", err)
	}
	sess.ClaudeSessionID = ""
	if _, err := m.ForkCodex(sess); err == nil {
		t.Fatal("missing source thread id must error")
	}
}
