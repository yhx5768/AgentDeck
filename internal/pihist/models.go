package pihist

import (
	"context"
	"encoding/json"
	"fmt"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"cc-webui/internal/config"
)

// Model is one Pi model as reported by `pi --offline --list-models`.
type Model struct {
	ID            string   `json:"id"`
	Name          string   `json:"name"`
	Efforts       []string `json:"efforts"`
	Input         []string `json:"input"`
	ContextWindow int      `json:"context_window,omitempty"`
	MaxTokens     int      `json:"max_tokens,omitempty"`
}

// Catalog is the model list reported by one Pi CLI for one provider.
type Catalog struct {
	Models       []Model `json:"models"`
	DefaultModel string  `json:"default_model,omitempty"`
}

// ModelIDs returns the model ids in catalog order.
func (c *Catalog) ModelIDs() []string {
	if c == nil {
		return nil
	}
	out := make([]string, 0, len(c.Models))
	for _, m := range c.Models {
		out = append(out, m.ID)
	}
	return out
}

// Find returns the model with the given id, or nil.
func (c *Catalog) Find(id string) *Model {
	if c == nil {
		return nil
	}
	for i := range c.Models {
		if c.Models[i].ID == id {
			return &c.Models[i]
		}
	}
	return nil
}

// EffectiveEfforts returns the effort levels selectable for a model. A model
// with no reasoning support has no selectable thinking levels (empty).
func (c *Catalog) EffectiveEfforts(id string) []string {
	m := c.Find(id)
	if m == nil {
		return nil
	}
	return m.Efforts
}

// EffortOK reports whether effort is valid for the given model. A model that
// is not in the catalog skips validation (the CLI reports its own error).
func (c *Catalog) EffortOK(id, effort string) bool {
	if effort == "" {
		return true
	}
	if !ValidEffort(effort) {
		return false
	}
	m := c.Find(id)
	if m == nil {
		return true
	}
	if len(m.Efforts) == 0 {
		return effort == "off"
	}
	for _, e := range m.Efforts {
		if e == effort {
			return true
		}
	}
	return false
}

// ---- CLI invocation + memo ----

const catalogTTL = 10 * time.Minute
const catalogTimeout = 30 * time.Second

var (
	catalogMu    sync.Mutex
	catalogCache = map[string]*catalogEntry{}
)

type catalogEntry struct {
	mu         sync.Mutex
	cat        *Catalog
	when       time.Time
	refreshing bool
}

func catalogEntryFor(key string) *catalogEntry {
	catalogMu.Lock()
	defer catalogMu.Unlock()
	e := catalogCache[key]
	if e == nil {
		if len(catalogCache) > 32 {
			catalogCache = map[string]*catalogEntry{}
		}
		e = &catalogEntry{}
		catalogCache[key] = e
	}
	return e
}

// LoadCatalogForEnv runs `pi --offline --list-models` (optionally filtered by
// provider id) with the cli's effective env overlaid and pins
// PI_CODING_AGENT_DIR to home. The catalog is cached per cli/home/provider/env:
//
//   - a cold key fetches synchronously once (per-key lock, never blocking other
//     providers on a slow CLI call);
//   - a fresh cached key within TTL returns immediately;
//   - an expired key — or any call with fresh=true — returns the previous
//     catalog immediately and refreshes it in the background
//     (stale-while-revalidate). A failed refresh keeps the old catalog.
//
// This keeps model pickers snappy even though spawning `pi --offline
// --list-models` can take several seconds.
func LoadCatalogForEnv(cliPath, home, providerID string, env map[string]string, fresh bool) (*Catalog, error) {
	if strings.TrimSpace(cliPath) == "" {
		cliPath = "pi"
	}
	key := cliPath + "|" + home + "|" + providerID + "|" + config.EnvSignature(env)
	ent := catalogEntryFor(key)

	ent.mu.Lock()
	if ent.cat != nil && !fresh && time.Since(ent.when) < catalogTTL {
		cat := ent.cat
		ent.mu.Unlock()
		return cat, nil
	}
	if ent.cat != nil {
		cat := ent.cat
		if !ent.refreshing {
			ent.refreshing = true
			go func() {
				newCat, err := fetchCatalog(cliPath, home, providerID, env)
				ent.mu.Lock()
				if err == nil && newCat != nil {
					ent.cat = newCat
				}
				// Back off on failure too: non-fresh reads keep serving the old
				// catalog for another TTL instead of hammering the CLI.
				ent.when = time.Now()
				ent.refreshing = false
				ent.mu.Unlock()
			}()
		}
		ent.mu.Unlock()
		return cat, nil
	}
	// Cold cache: fetch synchronously under this key's lock. Other providers
	// are unaffected; concurrent readers of this key wait for the same result.
	cat, err := fetchCatalog(cliPath, home, providerID, env)
	if err != nil {
		ent.mu.Unlock()
		return nil, err
	}
	ent.cat = cat
	ent.when = time.Now()
	ent.mu.Unlock()
	return cat, nil
}

// ListProviderIDsForEnv asks `pi --offline --list-models` (without a provider
// filter) which providers currently expose models. Used by provider discovery.
func ListProviderIDsForEnv(cliPath, home string, env map[string]string) ([]string, error) {
	if strings.TrimSpace(cliPath) == "" {
		cliPath = "pi"
	}
	ctx, cancel := context.WithTimeout(context.Background(), catalogTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, cliPath, "--offline", "--list-models")
	cmd.Env = envForPi(home, env)
	out, err := cmd.CombinedOutput()
	text := string(out)
	if ctx.Err() != nil {
		return nil, fmt.Errorf("读取 pi provider 列表超时（%s）", cliPath)
	}
	if err != nil {
		msg := strings.TrimSpace(text)
		if msg == "" {
			msg = err.Error()
		}
		return nil, fmt.Errorf("读取 pi provider 列表失败（%s）: %s", cliPath, firstLine(msg))
	}
	return ParseProviderIDs(text)
}

// ParseProviderIDs extracts the first table column (provider id) in report
// order from `pi --offline --list-models` output.
func ParseProviderIDs(out string) ([]string, error) {
	var ids []string
	seen := map[string]bool{}
	sawHeader := false
	for _, raw := range strings.Split(out, "\n") {
		line := strings.TrimRight(raw, "\r")
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		if strings.HasPrefix(trimmed, "provider ") {
			sawHeader = true
			continue
		}
		if !sawHeader {
			continue
		}
		cols := splitTableCols(line)
		if len(cols) < 6 {
			continue
		}
		id := strings.TrimSpace(cols[0])
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		ids = append(ids, id)
	}
	if !sawHeader && len(ids) == 0 {
		if strings.Contains(out, "No models") {
			return []string{}, nil
		}
		return nil, fmt.Errorf("pi 未返回模型表")
	}
	return ids, nil
}

// AuthCheckForEnv runs `pi auth check --provider <providerID> --json` and
// returns the parsed status object. A non-ready provider exits nonzero but
// still prints a JSON status (e.g. {"status":"not_ready","reason":"…"}), so
// parse the output before treating the exit code as an error.
func AuthCheckForEnv(cliPath, home, providerID string, env map[string]string) (map[string]any, error) {
	if strings.TrimSpace(cliPath) == "" {
		cliPath = "pi"
	}
	if strings.TrimSpace(providerID) == "" {
		return nil, fmt.Errorf("missing pi provider id")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, cliPath, "auth", "check", "--provider", providerID, "--json")
	cmd.Env = envForPi(home, env)
	out, err := cmd.CombinedOutput()
	text := strings.TrimSpace(string(out))
	if ctx.Err() != nil {
		return nil, fmt.Errorf("pi auth check 超时（%s）", cliPath)
	}
	var res map[string]any
	if jsonStart := strings.IndexByte(text, '{'); jsonStart >= 0 {
		_ = json.Unmarshal([]byte(text[jsonStart:]), &res)
	}
	if res == nil {
		if err != nil {
			msg := firstLine(text)
			if msg == "" {
				msg = err.Error()
			}
			return nil, fmt.Errorf("pi auth check 失败: %s", msg)
		}
		return nil, fmt.Errorf("pi auth check 返回了无法解析的内容")
	}
	return res, nil
}

func fetchCatalog(cliPath, home, providerID string, env map[string]string) (*Catalog, error) {
	ctx, cancel := context.WithTimeout(context.Background(), catalogTimeout)
	defer cancel()
	args := []string{"--offline", "--list-models"}
	if strings.TrimSpace(providerID) != "" {
		args = append(args, providerID)
	}
	cmd := exec.CommandContext(ctx, cliPath, args...)
	cmd.Env = envForPi(home, env)
	out, err := cmd.CombinedOutput()
	text := string(out)
	if ctx.Err() != nil {
		return nil, fmt.Errorf("读取 pi 模型目录超时（%s）", cliPath)
	}
	if err != nil {
		msg := strings.TrimSpace(text)
		if msg == "" {
			msg = err.Error()
		}
		return nil, fmt.Errorf("读取 pi 模型目录失败（%s）: %s", cliPath, firstLine(msg))
	}
	cat, perr := ParseModelsList(text, providerID)
	if perr != nil {
		return nil, perr
	}
	return cat, nil
}

// envForPi returns the child env for pi CLI calls: parent env overlaid with
// the cli's effective env, with PI_CODING_AGENT_DIR pinned to home when known.
func envForPi(home string, overlay map[string]string) []string {
	merged := map[string]string{}
	if home != "" {
		merged["PI_CODING_AGENT_DIR"] = home
	}
	for k, v := range overlay {
		merged[k] = v
	}
	// Pin the agent dir after overlay too: it is the tree we read back from.
	if home != "" {
		merged["PI_CODING_AGENT_DIR"] = home
	}
	return config.ExecEnv(merged)
}

// ParseModelsList parses the fixed-width table printed by
// `pi --list-models`. providerFilter, when non-empty, keeps only rows for that
// exact provider id. If no rows remain because Pi reported no available
// models, an explanatory error is returned so the API can surface 500.
func ParseModelsList(out, providerFilter string) (*Catalog, error) {
	cat := &Catalog{Models: []Model{}}
	providerFilter = strings.TrimSpace(providerFilter)
	sawHeader := false
	sawNoModels := ""
	for _, raw := range strings.Split(out, "\n") {
		line := strings.TrimRight(raw, "\r")
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		if strings.HasPrefix(trimmed, "provider") && strings.HasPrefix(trimmed, "provider ") {
			sawHeader = true
			continue
		}
		if strings.HasPrefix(trimmed, "No models") {
			sawNoModels = trimmed
			continue
		}
		if !sawHeader {
			continue
		}
		cols := splitTableCols(line)
		if len(cols) < 6 {
			continue
		}
		provider := strings.TrimSpace(cols[0])
		id := strings.TrimSpace(cols[1])
		if provider == "" || id == "" {
			continue
		}
		if providerFilter != "" && provider != providerFilter {
			continue
		}
		thinking := strings.EqualFold(strings.TrimSpace(cols[4]), "yes")
		images := strings.EqualFold(strings.TrimSpace(cols[5]), "yes")
		model := Model{
			ID:            id,
			Name:          id,
			Input:         []string{"text"},
			ContextWindow: parseTokenCount(cols[2]),
			MaxTokens:     parseTokenCount(cols[3]),
		}
		if images {
			model.Input = append(model.Input, "image")
		}
		if thinking {
			model.Efforts = append([]string(nil), ThinkingLevels...)
		}
		cat.Models = append(cat.Models, model)
	}
	if len(cat.Models) == 0 {
		if sawNoModels != "" {
			return nil, fmt.Errorf("pi 未返回任何可用模型（%s）", sawNoModels)
		}
		if providerFilter != "" {
			return nil, fmt.Errorf("pi 未返回任何可用模型（provider %s）", providerFilter)
		}
		return nil, fmt.Errorf("pi 未返回任何可用模型")
	}
	return cat, nil
}

var tableSpaces = regexp.MustCompile(`\s{2,}`)

func splitTableCols(line string) []string {
	return tableSpaces.Split(strings.TrimSpace(line), -1)
}

// parseTokenCount converts Pi's human token counts ("1M", "131.1K", "512")
// back to integers for display only.
func parseTokenCount(s string) int {
	t := strings.TrimSpace(s)
	if t == "" {
		return 0
	}
	mult := 1.0
	switch t[len(t)-1] {
	case 'K', 'k':
		mult = 1000
		t = t[:len(t)-1]
	case 'M', 'm':
		mult = 1_000_000
		t = t[:len(t)-1]
	case 'B', 'b':
		mult = 1_000_000_000
		t = t[:len(t)-1]
	}
	v, err := strconv.ParseFloat(strings.TrimSpace(t), 64)
	if err != nil {
		return 0
	}
	return int(v * mult)
}

func firstLine(s string) string {
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		s = s[:i]
	}
	return strings.TrimSpace(s)
}
