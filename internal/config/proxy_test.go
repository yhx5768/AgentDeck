package config

import (
	"encoding/json"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

func TestProxyYAMLScalarExpandsAllProtocolsBothCases(t *testing.T) {
	var cfg Config
	raw := `
clis:
  - name: codex
    kind: codex
    proxy: "http://127.0.0.1:7890"
    env:
      EXTRA: "1"
`
	if err := yaml.Unmarshal([]byte(raw), &cfg); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if len(cfg.CLIs) != 1 || cfg.CLIs[0].Proxy == nil {
		t.Fatalf("proxy not parsed: %+v", cfg.CLIs)
	}
	env := cfg.CLIs[0].EffectiveEnv(nil, "")
	want := map[string]string{
		"http_proxy":  "http://127.0.0.1:7890",
		"HTTP_PROXY":  "http://127.0.0.1:7890",
		"https_proxy": "http://127.0.0.1:7890",
		"HTTPS_PROXY": "http://127.0.0.1:7890",
		"all_proxy":   "http://127.0.0.1:7890",
		"ALL_PROXY":   "http://127.0.0.1:7890",
		"EXTRA":       "1",
	}
	if len(env) != len(want) {
		t.Fatalf("env = %v, want %v", env, want)
	}
	for k, v := range want {
		if env[k] != v {
			t.Errorf("env[%s] = %q, want %q", k, env[k], v)
		}
	}
}

func TestProxyYAMLMappingAndLayerPrecedence(t *testing.T) {
	var cfg Config
	raw := `
clis:
  - name: codex
    kind: codex
    proxy:
      http: "http://127.0.0.1:7890"
      https: "http://127.0.0.1:7891"
      all: "socks5://127.0.0.1:7892"
      no_proxy: "localhost,127.0.0.1"
    env:
      HTTPS_PROXY: "http://env-override:9999"
providers:
  - name: p
    proxy:
      all: "socks5://provider:1080"
    env:
      FOO: "provider"
    models:
      - name: m
        env:
          FOO: "model"
`
	if err := yaml.Unmarshal([]byte(raw), &cfg); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	cli := &cfg.CLIs[0]
	prov := &cfg.Providers[0]
	env := cli.EffectiveEnv(prov, "m")
	want := map[string]string{
		"http_proxy":  "http://127.0.0.1:7890",
		"HTTP_PROXY":  "http://127.0.0.1:7890",
		"https_proxy": "http://127.0.0.1:7891",
		"HTTPS_PROXY": "http://env-override:9999", // same-layer env beats proxy
		"all_proxy":   "socks5://provider:1080",   // provider layer beats cli layer
		"ALL_PROXY":   "socks5://provider:1080",
		"no_proxy":    "localhost,127.0.0.1",
		"NO_PROXY":    "localhost,127.0.0.1",
		"FOO":         "model", // model env beats provider env
	}
	if len(env) != len(want) {
		t.Fatalf("env = %v, want %v", env, want)
	}
	for k, v := range want {
		if env[k] != v {
			t.Errorf("env[%s] = %q, want %q", k, env[k], v)
		}
	}
}

func TestProxyYAMLRejectsListForm(t *testing.T) {
	var cfg Config
	err := yaml.Unmarshal([]byte("clis:\n  - name: x\n    proxy: [a, b]\n"), &cfg)
	if err == nil || !strings.Contains(err.Error(), "proxy") {
		t.Fatalf("expected proxy type error, got %v", err)
	}
}

func TestProxyIsHiddenFromJSON(t *testing.T) {
	// Proxy URLs can carry credentials; like Env, they must not be serialized
	// to API clients when a config struct is marshaled.
	cfg := &CLI{Name: "codex", Proxy: &ProxyConfig{HTTP: "http://user:pass@127.0.0.1:7890"}}
	raw, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "user:pass") || strings.Contains(string(raw), "proxy") {
		t.Fatalf("proxy leaked into JSON: %s", raw)
	}
}

func TestExecEnvOverlaysAndEnvSignatureIsDeterministic(t *testing.T) {
	t.Setenv("CC_WEBUI_PROXY_TEST_EXISTING", "old")
	out := ExecEnv(map[string]string{
		"CC_WEBUI_PROXY_TEST_EXISTING": "new",
		"CC_WEBUI_PROXY_TEST_NEW":      "x",
	})
	seen := map[string]string{}
	for _, kv := range out {
		if i := strings.IndexByte(kv, '='); i > 0 {
			seen[kv[:i]] = kv[i+1:]
		}
	}
	if seen["CC_WEBUI_PROXY_TEST_EXISTING"] != "new" || seen["CC_WEBUI_PROXY_TEST_NEW"] != "x" {
		t.Fatalf("overlay not applied: %q %q", seen["CC_WEBUI_PROXY_TEST_EXISTING"], seen["CC_WEBUI_PROXY_TEST_NEW"])
	}
	a := EnvSignature(map[string]string{"http_proxy": "a", "https_proxy": "b"})
	b := EnvSignature(map[string]string{"https_proxy": "b", "http_proxy": "a"})
	if a == "" || a != b {
		t.Fatalf("EnvSignature not deterministic: %q vs %q", a, b)
	}
	if EnvSignature(nil) != "" {
		t.Fatal("empty env signature should be empty")
	}
}
