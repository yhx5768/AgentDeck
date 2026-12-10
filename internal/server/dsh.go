// dsh (DeepSeek Harness) HTTP surface: session import source and preview.
//
// dsh keeps its sessions as zstd-compressed JSONL under
// $DSH_HOME/sessions/<cwd-slug>/<session-id>/session[.vN].jsonl.zstd (see
// dshhist). The model list is static config (vendored in config.yaml), so
// unlike opencode/mcode/qoder/codex there is no catalog endpoint; the model and
// reasoning-effort dropdowns read the provider's declared models and dsh's
// fixed effort set.
package server

import (
	"net/http"
	"path/filepath"
	"strings"

	"cc-webui/internal/config"
	"cc-webui/internal/dshhist"
)

// dshHome resolves the home directory of a dsh-kind cli: cli.home, then
// $DSH_HOME, then ~/.dsh.
func dshHome(cli *config.CLI) string {
	return dshhist.ResolveHome(cli)
}

// dshEfforts is dsh's reasoning-effort set for the deepseek-official provider
// (the adapter rejects anything else). Unlike opencode variants it does not
// vary per model, so the UI can ship it as a constant.
var dshEfforts = []string{"off", "low", "high", "max"}

func validDshEffort(s string) bool {
	for _, e := range dshEfforts {
		if s == e {
			return true
		}
	}
	return false
}

// handleDshSessions lists the sessions under the cli's dsh home, the import
// source for the dsh tab. The session log records its cwd, so cwd is a filter
// here (like codex and unlike mcode).
func (s *Server) handleDshSessions(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	cli := s.cfg().CLIByName(strings.TrimSpace(q.Get("cli")))
	if cli == nil || !cli.IsDsh() {
		writeErr(w, http.StatusBadRequest, "a dsh kind cli is required")
		return
	}
	prefix := strings.ToLower(strings.TrimSpace(q.Get("prefix")))
	cwd := strings.TrimSpace(q.Get("cwd"))
	want := ""
	if cwd != "" {
		want = filepath.Clean(cwd)
	}
	list, err := dshhist.ListHome(dshHome(cli))
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	filtered := list[:0]
	for _, item := range list {
		if prefix != "" && !strings.HasPrefix(strings.ToLower(item.ID), prefix) {
			continue
		}
		if want != "" && item.Cwd != "" && !inDir(item.Cwd, want) {
			continue
		}
		filtered = append(filtered, item)
	}
	list = filtered
	if list == nil {
		list = []dshhist.SessionInfo{}
	}
	if len(list) > 200 {
		list = list[:200]
	}
	writeJSON(w, http.StatusOK, list)
}

// handleDshSessionPreview returns one session's import preview: metadata plus
// its most recent messages.
func (s *Server) handleDshSessionPreview(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	cli := s.cfg().CLIByName(strings.TrimSpace(q.Get("cli")))
	if cli == nil || !cli.IsDsh() {
		writeErr(w, http.StatusBadRequest, "a dsh kind cli is required")
		return
	}
	id := strings.TrimSpace(q.Get("id"))
	if id == "" {
		writeErr(w, http.StatusBadRequest, "id is required")
		return
	}
	ds, err := dshhist.FetchSessionIn(dshHome(cli), id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "dsh session not found: "+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"session_id": ds.ID,
		"cwd":        ds.Cwd,
		"branch":     gitBranch(ds.Cwd),
		"updated_at": ds.Updated,
		"messages":   ds.Preview(8),
	})
}
