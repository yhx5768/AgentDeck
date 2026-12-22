package server

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"cc-webui/internal/config"
	"cc-webui/internal/store"
)

func TestPiEffortValidationAndResumeCommand(t *testing.T) {
	for _, e := range []string{"", "off", "minimal", "low", "medium", "high", "xhigh", "max"} {
		if !effortOKFor(config.KindPi, e) {
			t.Errorf("effortOKFor(pi, %q) = false", e)
		}
	}
	for _, e := range []string{"none", "ultracode", "bogus"} {
		if effortOKFor(config.KindPi, e) {
			t.Errorf("effortOKFor(pi, %q) = true", e)
		}
	}

	cfg := &config.Config{
		CLIs: []config.CLI{{
			Name: "pi", Kind: config.KindPi, Path: "/usr/local/bin/pi",
			PermissionMode: "bypassPermissions",
		}},
		Providers: []config.Provider{
			{Name: "opencode-go", Kind: config.KindOpenCode},
			{Name: "pi-opencode-go", Kind: config.KindPi, ProviderID: "opencode-go"},
		},
	}
	s := &Server{cm: config.NewManager("", cfg)}
	sess := &store.Session{
		CLI: "pi", Provider: "pi-opencode-go", Cwd: "/tmp/ws",
		ClaudeSessionID: "sid-123", ModelOverride: "deepseek-v4.1-flash",
		EffortOverride: "low",
	}
	got := s.resumeCommand(sess)
	for _, want := range []string{
		"cd '/tmp/ws' && '/usr/local/bin/pi'",
		"--session-id 'sid-123'",
		"--provider 'opencode-go'",
		"--model 'deepseek-v4.1-flash'",
		"--thinking 'low'",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("resume command missing %q: %s", want, got)
		}
	}
	// No provider mapping fallback: provider name is used when provider_id is empty.
	sess.Provider = "pi-opencode-go"
	cfg.Providers[1].ProviderID = ""
	if got := s.resumeCommand(sess); !strings.Contains(got, "--provider 'pi-opencode-go'") {
		t.Errorf("fallback provider id: %s", got)
	}
}

func TestPiModelCatalogWiring(t *testing.T) {
	dir := t.TempDir()
	home := filepath.Join(dir, "pi-home")
	if err := os.MkdirAll(home, 0o700); err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(dir, "pi")
	script := "#!/bin/sh\n" +
		"if [ \"$1\" != \"--offline\" ] || [ \"$2\" != \"--list-models\" ]; then echo bad-args >&2; exit 1; fi\n" +
		"echo 'provider     model        context  max-out  thinking  images'\n" +
		"echo 'opencode-go  vision-m    1M       128K     yes       yes'\n" +
		"echo 'opencode-go  plain-m     512K     64K      no        no'\n"
	if err := os.WriteFile(bin, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	cfg := &config.Config{
		DataDir: dir,
		CLIs: []config.CLI{{
			Name: "pi", Kind: config.KindPi, Path: bin, Home: home,
			PermissionMode: "bypassPermissions",
		}},
		Providers: []config.Provider{{
			Name: "pi-opencode-go", Kind: config.KindPi, ProviderID: "opencode-go",
		}},
	}
	cm := config.NewManager("", cfg)
	s := &Server{cm: cm}
	cli := &cfg.CLIs[0]
	prov := &cfg.Providers[0]
	cat, err := s.piCatalogFor(cli, prov, true)
	if err != nil {
		t.Fatal(err)
	}
	if len(cat.Models) != 2 || cat.Find("vision-m") == nil || cat.Find("plain-m") == nil {
		t.Fatalf("catalog = %+v", cat.Models)
	}
	if !s.modelKnown(cli, prov, "vision-m") {
		t.Error("modelKnown(vision-m) = false")
	}
	if s.modelKnown(cli, prov, "no-such-model") {
		t.Error("modelKnown(no-such-model) = true")
	}
	// validateEffort: thinking model accepts all levels; non-thinking model only
	// accepts off/empty.
	if err := s.validateEffort(cli, prov, "vision-m", "xhigh"); err != nil {
		t.Errorf("vision-m xhigh rejected: %v", err)
	}
	if err := s.validateEffort(cli, prov, "vision-m", "none"); err == nil {
		t.Error("invalid level none should be rejected")
	}
	if err := s.validateEffort(cli, prov, "plain-m", "high"); err == nil {
		t.Error("non-thinking model should reject high")
	}
	if err := s.validateEffort(cli, prov, "plain-m", "off"); err != nil {
		t.Errorf("non-thinking model should accept off: %v", err)
	}
}
