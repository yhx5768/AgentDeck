package server

import (
	"os"
	"path/filepath"
	"testing"

	"cc-webui/internal/config"
)

func TestParseModelList(t *testing.T) {
	raw := []byte("Available Models:\nauto, GLM-5.3-Flash, DeepSeek-V4-Pro\n")
	ids, err := parseModelList(raw)
	if err != nil {
		t.Fatal(err)
	}
	if len(ids) != 3 || ids[1] != "GLM-5.3-Flash" {
		t.Fatalf("ids = %v", ids)
	}
}

// A launcher's models_command may need the network; it must see the cli's
// configured proxy just like the turn spawn does.
func TestCLIModelsPassesProxyEnv(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "launcher")
	script := "#!/bin/sh\n" +
		"if [ \"$https_proxy\" != \"http://127.0.0.1:7890\" ] || [ \"$ALL_PROXY\" != \"socks5://127.0.0.1:7890\" ]; then\n" +
		"  echo missing-proxy >&2; exit 1\n" +
		"fi\n" +
		"echo 'Available Models:'\n" +
		"echo 'one, two'\n"
	if err := os.WriteFile(path, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	cli := &config.CLI{
		Name: "launcher", Path: path, ModelsCommand: []string{"models"},
		Proxy: &config.ProxyConfig{HTTP: "http://127.0.0.1:7890", HTTPS: "http://127.0.0.1:7890", ALL: "socks5://127.0.0.1:7890"},
	}
	prov := &config.Provider{Name: "p"}
	models, err := (&Server{}).cliModels(cli, prov, true)
	if err != nil {
		t.Fatalf("cliModels did not receive proxy env: %v", err)
	}
	if len(models) != 2 || models[0].Name != "one" || models[1].Name != "two" {
		t.Fatalf("models = %+v", models)
	}
}

func TestQoderModelsPassesProxyEnv(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "qoderclicn")
	script := "#!/bin/sh\n" +
		"if [ \"$http_proxy\" != \"http://127.0.0.1:7890\" ]; then\n" +
		"  echo missing-proxy >&2; exit 1\n" +
		"fi\n" +
		"printf 'MODEL\\nQwen3.8-Flash\\n'\n"
	if err := os.WriteFile(path, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	cli := &config.CLI{Name: "qoder", Kind: config.KindQoder, Path: path, Proxy: &config.ProxyConfig{HTTP: "http://127.0.0.1:7890", HTTPS: "http://127.0.0.1:7890", ALL: "http://127.0.0.1:7890"}}
	prov := &config.Provider{Name: "qoder-prov", Kind: config.KindQoder}
	models, err := qoderModels(cli, prov, true)
	if err != nil {
		t.Fatalf("qoderModels did not receive proxy env: %v", err)
	}
	if len(models) != 1 || models[0].Name != "Qwen3.8-Flash" {
		t.Fatalf("models = %+v", models)
	}
}
