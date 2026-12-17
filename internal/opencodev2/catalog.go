package opencodev2

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"time"

	"cc-webui/internal/config"
)

// errNoModels guards against a layout change that parses to zero models:
// serving that would silently empty the picker and make every session of the
// provider unselectable.
var errNoModels = errors.New("opencode 未返回任何模型（CLI 是否已登录 / providerID 是否正确？）")

// Model is one model of a provider's v2 catalog.
type Model struct {
	ID    string   `json:"id"`
	Input []string `json:"input"`
}

// Catalog is one provider's v2 catalog: its models plus the reasoning-variant
// keys per model.
type Catalog struct {
	Models   []Model
	Variants map[string][]string
}

// ProviderCatalog reads one provider's catalog from the v2 HTTP surface
// (`GET /api/model` on a private server).
//
// v2 dropped the `opencode models <provider> --verbose` output cc-webui used
// to parse; the model metadata now lives on the API and is richer (variants,
// input modalities, status). refresh is accepted for signature parity with
// opencodehist.ProviderCatalog and ignored — v2's model list is always live.
func ProviderCatalog(cliPath, providerID string, refresh bool) (*Catalog, error) {
	return ProviderCatalogWithEnv(cliPath, providerID, refresh, nil)
}

// ProviderCatalogWithEnv is ProviderCatalog with the cli's effective env
// overlaid on the private serve process it starts.
func ProviderCatalogWithEnv(cliPath, providerID string, refresh bool, env map[string]string) (*Catalog, error) {
	raw, err := fetchModelList(cliPath, env)
	if err != nil {
		return nil, err
	}
	cat, err := parseCatalog(raw, providerID)
	if err != nil {
		return nil, err
	}
	if len(cat.Models) == 0 {
		return nil, errNoModels
	}
	return cat, nil
}

const (
	modelListPollInterval = 150 * time.Millisecond
	modelListWait         = 45 * time.Second
)

// fetchModelList reads the full /api/model document from a private v2 server.
//
// `opencode api model.list --standalone` is unusable for this on opencode
// 2.5.1: it spawns a private server, queries /api/model the instant "location
// services booted", and exits. The provider/model registries are still loading
// at that point, so /api/model answers 200 with `data: []` and the CLI prints
// that empty document every time (reproduced 5/5). A long-lived serve has the
// same empty window right after boot (empty at +0.1s, populated at +0.7s in
// one run; several seconds when the models.dev fetch stalls). So we spawn the
// private server ourselves and poll until the list is populated.
func fetchModelList(cliPath string, env map[string]string) ([]byte, error) {
	srv, err := Start(cliPath, config.ExecEnv(env), "")
	if err != nil {
		return nil, err
	}
	defer srv.Close()
	return pollModelList(func() ([]byte, error) {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		var raw json.RawMessage
		if err := srv.do(ctx, http.MethodGet, "/api/model", nil, &raw); err != nil {
			return nil, err
		}
		return raw, nil
	}, modelListWait)
}

// pollModelList retries fetch until the document carries at least one model or
// the timeout expires. A server that legally reports zero models (e.g. nobody
// logged in) times out into errNoModels instead of looking like a success.
func pollModelList(fetch func() ([]byte, error), timeout time.Duration) ([]byte, error) {
	deadline := time.Now().Add(timeout)
	var lastErr error
	for {
		raw, err := fetch()
		if err == nil {
			if modelListPopulated(raw) {
				return raw, nil
			}
		} else {
			lastErr = err
		}
		if time.Now().After(deadline) {
			break
		}
		time.Sleep(modelListPollInterval)
	}
	if lastErr != nil {
		return nil, fmt.Errorf("opencode 模型目录未就绪：%w", lastErr)
	}
	return nil, errNoModels
}

func modelListPopulated(raw []byte) bool {
	var doc struct {
		Data []json.RawMessage `json:"data"`
	}
	return json.Unmarshal(raw, &doc) == nil && len(doc.Data) > 0
}

func parseCatalog(raw []byte, providerID string) (*Catalog, error) {
	var doc struct {
		Data []struct {
			ID           string `json:"id"`
			ModelID      string `json:"modelID"`
			ProviderID   string `json:"providerID"`
			Status       string `json:"status"`
			Enabled      *bool  `json:"enabled"`
			Capabilities struct {
				Input []string `json:"input"`
			} `json:"capabilities"`
			Variants []struct {
				ID string `json:"id"`
			} `json:"variants"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, fmt.Errorf("parse opencode model list: %w", err)
	}
	out := &Catalog{Variants: map[string][]string{}}
	for _, m := range doc.Data {
		if providerID != "" && m.ProviderID != providerID {
			continue
		}
		if m.Status == "deprecated" || (m.Enabled != nil && !*m.Enabled) {
			continue
		}
		id := m.ID
		if id == "" {
			id = m.ModelID
		}
		if id == "" {
			continue
		}
		input := m.Capabilities.Input
		if len(input) == 0 {
			input = []string{"text"}
		}
		out.Models = append(out.Models, Model{ID: id, Input: input})
		keys := make([]string, 0, len(m.Variants))
		for _, v := range m.Variants {
			if v.ID != "" {
				keys = append(keys, v.ID)
			}
		}
		sort.Slice(keys, func(i, j int) bool { return variantRank(keys[i]) < variantRank(keys[j]) })
		if len(keys) > 0 {
			out.Variants[id] = keys
		}
	}
	return out, nil
}

// Find reports whether the catalog declares a model under that id.
func (c *Catalog) Find(id string) bool {
	if c == nil {
		return false
	}
	for i := range c.Models {
		if c.Models[i].ID == id {
			return true
		}
	}
	return false
}

// variantRank orders variant keys by reasoning depth (none → max → thinking),
// with unknown keys last.
func variantRank(k string) int {
	switch k {
	case "none", "off", "disabled", "default":
		return 0
	case "minimal":
		return 1
	case "low":
		return 2
	case "medium":
		return 3
	case "high":
		return 4
	case "xhigh":
		return 5
	case "max":
		return 6
	case "thinking":
		return 7
	default:
		return 100
	}
}

// String makes a catalog loggable without dumping every model's metadata.
func (c *Catalog) String() string {
	if c == nil {
		return "<nil catalog>"
	}
	return fmt.Sprintf("opencode v2 catalog: %d models, %d with variants", len(c.Models), len(c.Variants))
}
