package runner

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"cc-webui/internal/config"
	"cc-webui/internal/store"
)

func dshTestProfile() (*config.CLI, *config.Provider) {
	cli := &config.CLI{
		Name: "dsh", Kind: config.KindDsh, Path: "dsh",
		PermissionMode: "default",
	}
	prov := &config.Provider{
		Name: "deepseek-official", Kind: config.KindDsh,
		Models: []config.Model{{Name: "deepseek-v4-flash"}, {Name: "deepseek-v4-pro"}},
	}
	return cli, prov
}

func dshTestManager(t *testing.T) *Manager {
	t.Helper()
	return NewManager(config.NewManager("", &config.Config{
		DataDir:      t.TempDir(),
		Listen:       "127.0.0.1:8321",
		GatewayToken: "tok",
	}), nil)
}

func TestBuildDshArgsNewSession(t *testing.T) {
	cli, prov := dshTestProfile()
	sess := &store.Session{ModelOverride: "deepseek-v4-pro", EffortOverride: "high", Cwd: "/tmp/ws"}
	m := dshTestManager(t)
	args := m.buildDshArgs(Message{Text: "hi"}, sess, cli, prov, "/tmp/ws")
	got := joined(args)
	for _, want := range []string{
		"--profile headless",
		"--json",
		"--permission-mode workspace-write",
		"--approval-policy never",
		"--patch ",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("args missing %q: %s", want, got)
		}
	}
	if strings.Contains(got, "--session-id") {
		t.Errorf("new session must not pass --session-id: %s", got)
	}
	if args[len(args)-1] != "-" {
		t.Errorf("prompt must be the last arg (stdin marker): %v", args)
	}
	// --patch is a launcher option and must precede the app's own options.
	if indexOf(args, "--patch") > indexOf(args, "--json") {
		t.Errorf("--patch must come before app options: %v", args)
	}

	patch := args[indexOf(args, "--patch")+1]
	raw, err := os.ReadFile(patch)
	if err != nil {
		t.Fatal(err)
	}
	text := string(raw)
	for _, want := range []string{
		"provider: deepseek-official",
		"model: deepseek-v4-pro",
		"reasoningEffort: high",
		"personaPrefix:",
	} {
		if !strings.Contains(text, want) {
			t.Errorf("patch missing %q:\n%s", want, text)
		}
	}
	if !strings.Contains(text, "id: agent-default-model") {
		t.Errorf("patch missing model row:\n%s", text)
	}
	// Role prompt / HTML hint are off by default in this Manager (cm mounted,
	// hint enabled by default) — the hint is on, so a personaSuffix row exists.
	if !strings.Contains(text, "personaSuffix:") {
		t.Errorf("patch missing personaSuffix:\n%s", text)
	}
	if st, err := os.Stat(patch); err != nil || st.Mode().Perm() != 0o600 {
		t.Errorf("patch mode = %v err=%v", st, err)
	}
}

func TestBuildDshArgsBypassResume(t *testing.T) {
	cli, prov := dshTestProfile()
	cli.PermissionMode = "bypassPermissions"
	sess := &store.Session{ClaudeSessionID: "session-abc"}
	m := dshTestManager(t)
	got := joined(m.buildDshArgs(Message{Text: "hi"}, sess, cli, prov, "/tmp/ws"))
	if !strings.Contains(got, "--permission-mode danger-full-access") {
		t.Errorf("bypass must map to danger-full-access: %s", got)
	}
	if !strings.Contains(got, "--session-id session-abc") {
		t.Errorf("resume must pass --session-id: %s", got)
	}
}

func TestBuildDshArgsPlanReadOnly(t *testing.T) {
	cli, prov := dshTestProfile()
	cli.PermissionMode = "plan"
	m := dshTestManager(t)
	got := joined(m.buildDshArgs(Message{Text: "hi"}, &store.Session{}, cli, prov, "/tmp/ws"))
	if !strings.Contains(got, "--permission-mode read-only") {
		t.Errorf("plan must map to read-only: %s", got)
	}
}

func TestBuildDshArgsAddsFileDirs(t *testing.T) {
	cli, prov := dshTestProfile()
	m := dshTestManager(t)
	msg := Message{
		Text: "see files",
		Files: []UploadedFile{
			{Name: "a.png", Path: "/uploads/s1/a.png"},
			{Name: "b.txt", Path: "/uploads/s1/b.txt"},
			{Name: "c.pdf", Path: "/uploads/s2/c.pdf"},
		},
	}
	// Attachments live outside the workspace; each distinct directory must be
	// granted so the sandbox can read it under workspace-write.
	args := m.buildDshArgs(msg, &store.Session{}, cli, prov, "/tmp/ws")
	got := joined(args)
	if strings.Count(got, "--add-dir /uploads/s1") != 1 || strings.Count(got, "--add-dir /uploads/s2") != 1 {
		t.Fatalf("add-dir dedup/coverage wrong: %s", got)
	}
}

func TestDshMCPRowsUseWrapper(t *testing.T) {
	cli, prov := dshTestProfile()
	m := dshTestManager(t)
	sess := &store.Session{ID: "sess-1"}
	patch, err := m.writeDshPatch(sess, cli, prov, "/tmp/ws")
	if err != nil || patch == "" {
		t.Fatalf("patch = %q err=%v", patch, err)
	}
	raw, err := os.ReadFile(patch)
	if err != nil {
		t.Fatal(err)
	}
	text := string(raw)
	if !strings.Contains(text, "name: '@deepseek-ai/dsh-mcp-client'") {
		t.Fatalf("agentdeck MCP row missing:\n%s", text)
	}
	if !strings.Contains(text, "serverName: agentdeck") {
		t.Fatalf("MCP server name missing:\n%s", text)
	}
	// The wrapper (0700) carries the token, not the patch (0600).
	if strings.Contains(text, "tok") {
		t.Fatalf("gateway token leaked into the patch:\n%s", text)
	}
	wrapperDir := filepath.Join(m.cfg().DataDir, "mcp", "wrappers")
	entries, err := os.ReadDir(wrapperDir)
	if err != nil || len(entries) == 0 {
		t.Fatalf("wrapper not written: %v", err)
	}
}

func indexOf(args []string, name string) int {
	for i, a := range args {
		if a == name {
			return i
		}
	}
	return -1
}
