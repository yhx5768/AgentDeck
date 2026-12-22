package runner

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"cc-webui/internal/config"
	"cc-webui/internal/store"
)

func piTestProfile() (*config.CLI, *config.Provider) {
	cli := &config.CLI{
		Name: "pi", Kind: config.KindPi, Path: "pi",
		PermissionMode: "bypassPermissions",
	}
	prov := &config.Provider{
		Name: "pi-opencode-go", Kind: config.KindPi,
		ProviderID: "opencode-go",
	}
	return cli, prov
}

func TestBuildPiArgsUsesProviderIDModelSessionAndRolePrompt(t *testing.T) {
	cli, prov := piTestProfile()
	sess := &store.Session{
		ModelOverride:  "deepseek-v4.1-flash",
		EffortOverride: "high",
		RolePrompt:     "ROLE-MARKER",
	}
	m := NewManager(config.NewManager("", &config.Config{DataDir: t.TempDir(), Listen: "127.0.0.1:8321", GatewayToken: "tok"}), nil)
	args := m.buildPiArgs(sess, cli, prov, "sid-1", "/tmp/pi-ext.js", "/tmp/pi-append.md")
	got := joined(args)
	for _, want := range []string{
		"--mode json",
		"--provider opencode-go",
		"--model deepseek-v4.1-flash",
		"--thinking high",
		"--session-id sid-1",
		"-e /tmp/pi-ext.js",
		"--append-system-prompt /tmp/pi-append.md",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("args missing %q: %s", want, got)
		}
	}
	if strings.Contains(got, "--tools") {
		t.Errorf("bypassPermissions must not restrict tools: %s", got)
	}
	// The prompt is never an argv element (it is piped on stdin).
	if strings.Contains(got, "hi from user") {
		t.Errorf("prompt leaked into argv: %s", got)
	}
}

func TestBuildPiArgsImageArguments(t *testing.T) {
	cli, prov := piTestProfile()
	m := NewManager(config.NewManager("", &config.Config{DataDir: t.TempDir()}), nil)
	args := m.buildPiArgs(&store.Session{}, cli, prov, "sid-1", "", "", "/tmp/a b.png", "/tmp/red.png")
	got := joined(args)
	if !strings.Contains(got, "@/tmp/a b.png") || !strings.Contains(got, "@/tmp/red.png") {
		t.Fatalf("image arg missing: %s", got)
	}
	if !strings.HasSuffix(got, "@/tmp/a b.png @/tmp/red.png") {
		t.Fatalf("image args should be trailing positional args: %s", got)
	}
}

func TestPiImagePathsPrefersUploadsAndFallsBackToTemp(t *testing.T) {
	dir := t.TempDir()
	m := NewManager(config.NewManager("", &config.Config{DataDir: dir}), nil)
	upDir := filepath.Join(dir, "uploads", "s1")
	if err := os.MkdirAll(upDir, 0o700); err != nil {
		t.Fatal(err)
	}
	upPath := filepath.Join(upDir, "red.png")
	if err := os.WriteFile(upPath, []byte("png-bytes"), 0o600); err != nil {
		t.Fatal(err)
	}
	msg := Message{
		ImageNames: []string{"red.png"},
		Images:     []Image{{MediaType: "image/png", Data: "cG5nLWJ5dGVz"}},
	}
	got := m.piImagePaths("s1", msg)
	if len(got) != 1 || got[0] != upPath {
		t.Fatalf("upload image path = %v, want [%s]", got, upPath)
	}
	// No persisted upload name → decode base64 into data/pi/images (0600, content-addressed).
	msg2 := Message{Images: []Image{{MediaType: "image/png", Data: "data:image/png;base64,cG5nLWJ5dGVz"}}}
	got2 := m.piImagePaths("s1", msg2)
	if len(got2) != 1 {
		t.Fatalf("fallback image paths = %v", got2)
	}
	raw, err := os.ReadFile(got2[0])
	if err != nil || string(raw) != "png-bytes" {
		t.Fatalf("fallback image content = %q, err=%v", raw, err)
	}
	if st, err := os.Stat(got2[0]); err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("fallback image mode = %v err=%v", st, err)
	}
	// Missing upload file also falls back to the base64 temp copy.
	msg3 := Message{ImageNames: []string{"gone.png"}, Images: []Image{{MediaType: "image/jpeg", Data: "anBn"}}}
	got3 := m.piImagePaths("s1", msg3)
	if len(got3) != 1 || !strings.HasSuffix(got3[0], ".jpg") {
		t.Fatalf("missing upload fallback = %v", got3)
	}
	// Unsafe upload names are ignored.
	if got := m.piImagePaths("s1", Message{ImageNames: []string{"../secret.png"}}); len(got) != 0 {
		t.Fatalf("unsafe upload name accepted: %v", got)
	}
}

func TestBuildPiArgsPlanReadOnlyTools(t *testing.T) {
	cli, prov := piTestProfile()
	cli.PermissionMode = "default"
	m := NewManager(config.NewManager("", &config.Config{DataDir: t.TempDir()}), nil)
	got := joined(m.buildPiArgs(&store.Session{PermissionMode: "plan"}, cli, prov, "", "", ""))
	if !strings.Contains(got, "--tools read,grep,find,ls") {
		t.Errorf("plan mode must restrict to read-only tools: %s", got)
	}
	// User-supplied --tools in cli.args wins wholesale.
	cli.Args = []string{"--tools", "read"}
	got = joined(m.buildPiArgs(&store.Session{PermissionMode: "plan"}, cli, prov, "", "", ""))
	if strings.Count(got, "--tools") != 1 || !strings.Contains(got, "--tools read ") && !strings.HasSuffix(got, "--tools read") {
		t.Errorf("user --tools should not be duplicated: %s", got)
	}
}

func TestBuildPiArgsProviderFallbackAndUserAppendPrompt(t *testing.T) {
	cli, prov := piTestProfile()
	prov.ProviderID = ""
	prov.Name = "my-pi-provider"
	prov.Models = []config.Model{{Name: "m-default"}}
	cli.Args = []string{"--append-system-prompt", "USER-OWN-PROMPT"}
	m := NewManager(config.NewManager("", &config.Config{DataDir: t.TempDir()}), nil)
	got := joined(m.buildPiArgs(&store.Session{RolePrompt: "ROLE-MARKER"}, cli, prov, "", "", ""))
	if !strings.Contains(got, "--provider my-pi-provider") || !strings.Contains(got, "--model m-default") {
		t.Errorf("provider/model fallback wrong: %s", got)
	}
	if strings.Count(got, "--append-system-prompt") != 1 {
		t.Errorf("user-supplied append prompt must win: %s", got)
	}
}

func TestPreparePiAppendPromptWritesFile(t *testing.T) {
	dir := t.TempDir()
	m := NewManager(config.NewManager("", &config.Config{DataDir: dir}), nil)
	cli, _ := piTestProfile()
	sess := &store.Session{ID: "sess-1", RolePrompt: "ROLE-MARKER"}
	path, err := m.preparePiAppendPrompt(sess, cli)
	if err != nil || path == "" {
		t.Fatalf("preparePiAppendPrompt = %q, %v", path, err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), "ROLE-MARKER") || !strings.Contains(string(raw), "HTML") {
		t.Fatalf("append prompt missing content:\n%s", raw)
	}
	if st, err := os.Stat(path); err != nil || st.Mode().Perm() != 0o600 {
		t.Errorf("append prompt mode = %v err=%v", st, err)
	}
	// A user-supplied --append-system-prompt in cli.args disables ours.
	cli.Args = []string{"--append-system-prompt", "USER"}
	if p, err := m.preparePiAppendPrompt(sess, cli); err != nil || p != "" {
		t.Errorf("user append flag should win: p=%q err=%v", p, err)
	}
}

func TestPreparePiMCPExtensionWritesDirectRegistrations(t *testing.T) {
	dir := t.TempDir()
	cm := config.NewManager("", &config.Config{
		DataDir: dir, Listen: "127.0.0.1:8321", GatewayToken: "secret-token",
	})
	m := NewManager(cm, nil, func() bool { return true })
	ext, err := m.preparePiMCPExtension("sess/1")
	if err != nil {
		t.Fatal(err)
	}
	if ext == "" {
		t.Fatal("expected an extension path")
	}
	raw, err := os.ReadFile(ext)
	if err != nil {
		t.Fatal(err)
	}
	text := string(raw)
	for _, want := range []string{
		`pi.registerMcpServer("agentdeck"`,
		`pi.registerMcpServer("browser"`,
		`exposure: "direct"`,
	} {
		if !strings.Contains(text, want) {
			t.Errorf("extension missing %q:\n%s", want, text)
		}
	}
	if strings.Contains(text, "secret-token") {
		t.Errorf("token must not be embedded in the extension file:\n%s", text)
	}
	if st, err := os.Stat(ext); err != nil || st.Mode().Perm() != 0o600 {
		t.Errorf("extension mode = %v err=%v", st, err)
	}
	// The wrapper env file carries the token (0600), the wrapper itself is 0700.
	mcpDir := filepath.Join(dir, "mcp", "wrappers")
	found := false
	entries, _ := os.ReadDir(mcpDir)
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), "-agentdeck.env") {
			found = true
			p := filepath.Join(mcpDir, e.Name())
			if st, err := os.Stat(p); err != nil || st.Mode().Perm() != 0o600 {
				t.Errorf("env file mode = %v err=%v", st, err)
			}
		}
	}
	if !found {
		t.Fatal("agentdeck wrapper env file missing")
	}

	// Browser off + agentdeck disabled → no extension is created.
	off := false
	cm2 := config.NewManager("", &config.Config{
		DataDir: t.TempDir(), Listen: "127.0.0.1:8321", GatewayToken: "tok",
		AgentdeckMCP: &off,
	})
	m2 := NewManager(cm2, nil)
	ext2, err := m2.preparePiMCPExtension("sess-2")
	if err != nil || ext2 != "" {
		t.Fatalf("expected no extension when MCP disabled, got %q err=%v", ext2, err)
	}
}
