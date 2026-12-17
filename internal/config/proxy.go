package config

import (
	"fmt"
	"os"
	"sort"
	"strings"

	"gopkg.in/yaml.v3"
)

// ProxyConfig is a convenience proxy setting on a cli, provider or model. It
// expands into the standard proxy environment variables during EffectiveEnv:
// both lower- and uppercase spellings are emitted, because the CLIs and the
// tools they spawn disagree on which case they read (curl/curl-like tools,
// Go, Node, Rust and Python do not all agree on http_proxy vs HTTP_PROXY).
//
// Two YAML forms are accepted:
//
//	proxy: "http://127.0.0.1:7890"          # http/https/all all use this URL
//
//	proxy:
//	  http: "http://127.0.0.1:7890"
//	  https: "http://127.0.0.1:7890"
//	  all: "socks5://127.0.0.1:7890"
//	  no_proxy: "localhost,127.0.0.1,::1"
//
// The expansion happens at the layer the proxy is declared on. Later layers
// (cli → provider → model) override earlier ones, and an explicit env entry in
// the same layer overrides the corresponding proxy-derived variable.
type ProxyConfig struct {
	HTTP    string `yaml:"http"`
	HTTPS   string `yaml:"https"`
	ALL     string `yaml:"all"`
	NoProxy string `yaml:"no_proxy"`
}

// UnmarshalYAML accepts either a scalar proxy URL (applied to http, https and
// all) or the mapping form with per-protocol keys.
func (p *ProxyConfig) UnmarshalYAML(value *yaml.Node) error {
	if value == nil || value.Tag == "!!null" {
		*p = ProxyConfig{}
		return nil
	}
	if value.Kind == yaml.ScalarNode {
		var raw string
		if err := value.Decode(&raw); err != nil {
			return err
		}
		raw = strings.TrimSpace(raw)
		if raw == "" {
			*p = ProxyConfig{}
			return nil
		}
		*p = ProxyConfig{HTTP: raw, HTTPS: raw, ALL: raw}
		return nil
	}
	if value.Kind != yaml.MappingNode {
		return fmt.Errorf("proxy: expected a URL string or a mapping (http / https / all / no_proxy), got %v", value.Kind)
	}
	type raw ProxyConfig
	var r raw
	if err := value.Decode(&r); err != nil {
		return err
	}
	*p = ProxyConfig(r)
	return nil
}

// ExpandEnv returns the proxy environment variables this config represents,
// with both lowercase and uppercase spellings for every configured protocol.
// Nil or empty configs expand to an empty map.
func (p *ProxyConfig) ExpandEnv() map[string]string {
	if p == nil {
		return nil
	}
	out := map[string]string{}
	set := func(lower, upper, value string) {
		value = strings.TrimSpace(value)
		if value == "" {
			return
		}
		out[lower] = value
		out[upper] = value
	}
	set("http_proxy", "HTTP_PROXY", p.HTTP)
	set("https_proxy", "HTTPS_PROXY", p.HTTPS)
	set("all_proxy", "ALL_PROXY", p.ALL)
	set("no_proxy", "NO_PROXY", p.NoProxy)
	return out
}

// mergeEnvLayer applies one config layer to dst: proxy expansion first, then
// explicit env entries (so raw env wins inside the same layer).
func mergeEnvLayer(dst map[string]string, proxy *ProxyConfig, env map[string]string) {
	for k, v := range proxy.ExpandEnv() {
		dst[k] = v
	}
	for k, v := range env {
		dst[k] = v
	}
}

// ExecEnv returns the current process environment with overlay applied on top,
// in the form exec.Cmd.Env expects. It is used by server-side helpers (model
// catalog commands, transcript readers, discovery) so a CLI's configured env
// — proxy settings in particular — reaches every invocation of that CLI, not
// just the turn processes the runner spawns.
func ExecEnv(overlay map[string]string) []string {
	merged := map[string]string{}
	for _, kv := range os.Environ() {
		if i := strings.IndexByte(kv, '='); i > 0 {
			merged[kv[:i]] = kv[i+1:]
		}
	}
	for k, v := range overlay {
		merged[k] = v
	}
	keys := make([]string, 0, len(merged))
	for k := range merged {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	out := make([]string, 0, len(keys))
	for _, k := range keys {
		out = append(out, k+"="+merged[k])
	}
	return out
}

// EnvSignature returns a deterministic representation of an env map suitable
// for in-memory cache keys. Values may contain credentials, so never log it.
func EnvSignature(env map[string]string) string {
	if len(env) == 0 {
		return ""
	}
	keys := make([]string, 0, len(env))
	for k := range env {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		parts = append(parts, k+"="+env[k])
	}
	return strings.Join(parts, "\x00")
}
