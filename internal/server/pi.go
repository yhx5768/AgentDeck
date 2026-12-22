// pi (Pi coding agent) HTTP surface: runtime model catalog, session import
// source and preview.
//
// Pi stores sessions as JSONL under <agent-dir>/sessions/<cwd-slug>/ (see
// pihist). Its model catalog comes from `pi --offline --list-models` (the
// account's authenticated providers, plus per-model thinking/image support),
// so providers declare `models: []` and the pickers read this endpoint.
package server

import (
	"encoding/json"
	"log"
	"net/http"
	"path/filepath"
	"strings"
	"time"

	"cc-webui/internal/config"
	"cc-webui/internal/pihist"
	"cc-webui/internal/store"
)

// piHome resolves the agent directory of a pi-kind cli: cli.home, then
// $PI_CODING_AGENT_DIR, then ~/.pi/agent.
func piHome(cli *config.CLI) string {
	return pihist.ResolveHome(cli)
}

// piProviderID is the provider id Pi itself expects. Config provider names
// are global across engines, so a Pi provider can map to a differently named
// Pi integration via provider_id (e.g. name "pi-opencode-go" ->
// provider_id "opencode-go").
func piProviderID(prov *config.Provider) string {
	if prov == nil {
		return ""
	}
	return prov.EffectiveProviderID()
}

// piCatalogFor loads a cli/provider's Pi model catalog through the CLI's own
// listing, with the cli's effective env and agent directory.
func (s *Server) piCatalogFor(cli *config.CLI, prov *config.Provider, fresh bool) (*pihist.Catalog, error) {
	return pihist.LoadCatalogForEnv(cli.Path, piHome(cli), piProviderID(prov), cli.EffectiveEnv(prov, ""), fresh)
}

// handlePiModels serves a provider's Pi model catalog: model ids, input
// modalities and selectable thinking levels. `?fresh=1` bypasses the memo.
func (s *Server) handlePiModels(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	cli := s.cfg().CLIByName(strings.TrimSpace(q.Get("cli")))
	if cli == nil || !cli.IsPi() {
		writeErr(w, http.StatusBadRequest, "a pi kind cli is required")
		return
	}
	prov := s.cfg().ProviderByName(strings.TrimSpace(q.Get("provider")))
	if prov == nil || !prov.IsPi() {
		writeErr(w, http.StatusBadRequest, "a pi kind provider is required")
		return
	}
	cat, err := s.piCatalogFor(cli, prov, q.Get("fresh") == "1")
	if err != nil {
		pid := piProviderID(prov)
		writeErr(w, http.StatusInternalServerError,
			err.Error()+"（可运行 `pi auth check --provider "+pid+" --json` 检查登录状态；未登录时运行 `pi auth login "+pid+"`）")
		return
	}
	writeJSON(w, http.StatusOK, cat)
}

// handlePiAuth checks one Pi provider's login/credential readiness through
// `pi auth check --provider <id> --json`. Settings uses it to show whether
// each Pi provider is ready; the CLI's status object is reduced to non-secret
// fields (status/auth_type/reason/message).
func (s *Server) handlePiAuth(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	cli := s.cfg().CLIByName(strings.TrimSpace(q.Get("cli")))
	if cli == nil || !cli.IsPi() {
		writeErr(w, http.StatusBadRequest, "a pi kind cli is required")
		return
	}
	prov := s.cfg().ProviderByName(strings.TrimSpace(q.Get("provider")))
	if prov == nil || !prov.IsPi() {
		writeErr(w, http.StatusBadRequest, "a pi kind provider is required")
		return
	}
	raw, err := pihist.AuthCheckForEnv(cli.Path, piHome(cli), piProviderID(prov), cli.EffectiveEnv(prov, ""))
	if err != nil {
		writeErr(w, http.StatusBadGateway, err.Error())
		return
	}
	out := map[string]any{
		"cli": cli.Name, "provider": prov.Name, "provider_id": piProviderID(prov),
	}
	for _, k := range []string{"status", "reason", "authType", "message"} {
		if v, ok := raw[k]; ok && v != nil {
			key := k
			if k == "authType" {
				key = "auth_type"
			}
			out[key] = v
		}
	}
	writeJSON(w, http.StatusOK, out)
}

// handlePiTree lists the distinct conversation branches of a Pi session's
// on-disk tree. AgentDeck only renders the active branch, so the UI uses this
// endpoint to show the other branches and switch to one.
func (s *Server) handlePiTree(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	sess := s.st.Get(id)
	if sess == nil {
		writeErr(w, http.StatusNotFound, "session not found")
		return
	}
	if s.engineOf(sess) != config.KindPi {
		writeErr(w, http.StatusBadRequest, "pi 分支仅支持 pi 会话")
		return
	}
	cli := s.cfg().CLIByName(sess.CLI)
	if cli == nil || !cli.IsPi() {
		writeErr(w, http.StatusInternalServerError, "cli not found: "+sess.CLI)
		return
	}
	if sess.ClaudeSessionID == "" {
		writeJSON(w, http.StatusOK, map[string]any{"session_id": id, "active_leaf": "", "branches": []pihist.BranchInfo{}})
		return
	}
	branches, active, err := pihist.ListBranchesIn(piHome(cli), sess.ClaudeSessionID)
	if err != nil {
		writeErr(w, http.StatusNotFound, err.Error())
		return
	}
	if branches == nil {
		branches = []pihist.BranchInfo{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"session_id": id, "active_leaf": active, "branches": branches,
	})
}

// handlePiTreeSwitch makes a selected Pi tree branch active. It appends an
// invisible custom leaf marker to the Pi transcript (so future Pi turns resume
// from that branch), then rebuilds AgentDeck's canonical replay timeline and
// clears the stored control events for the old branch. Busy sessions are
// refused (same rule as rewind/migration).
func (s *Server) handlePiTreeSwitch(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	sess := s.st.Get(id)
	if sess == nil {
		writeErr(w, http.StatusNotFound, "session not found")
		return
	}
	if s.engineOf(sess) != config.KindPi {
		writeErr(w, http.StatusBadRequest, "pi 分支仅支持 pi 会话")
		return
	}
	if sess.ClaudeSessionID == "" {
		writeErr(w, http.StatusBadRequest, "pi 会话尚未建立记录，无法切换分支")
		return
	}
	var body struct {
		Leaf string `json:"leaf"`
	}
	if err := decode(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "bad request")
		return
	}
	leaf := strings.TrimSpace(body.Leaf)
	if leaf == "" {
		writeErr(w, http.StatusBadRequest, "leaf is required")
		return
	}
	unlocked := false
	unlock := func() {
		if s.mgr != nil && !unlocked {
			unlocked = true
			s.mgr.UnlockFromRewind(id)
		}
	}
	if s.mgr != nil {
		// Hold the rewind lock across the transcript edit + canonical rebuild
		// so no turn can start on the old branch while we rewrite it. Any
		// message sent during the switch queues and runs on the new branch.
		if !s.mgr.LockForRewind(id) {
			writeErr(w, http.StatusConflict, "会话正在运行，请先停止或等本轮结束再切换分支")
			return
		}
		defer unlock()
	}
	sess = s.st.Get(id)
	if sess == nil {
		writeErr(w, http.StatusNotFound, "session not found")
		return
	}
	if s.engineOf(sess) != config.KindPi || sess.ClaudeSessionID == "" {
		writeErr(w, http.StatusConflict, "会话状态已变化，无法切换分支")
		return
	}
	cli := s.cfg().CLIByName(sess.CLI)
	if cli == nil || !cli.IsPi() {
		writeErr(w, http.StatusInternalServerError, "cli not found: "+sess.CLI)
		return
	}
	home := piHome(cli)
	branches, activeLeaf, err := pihist.ListBranchesIn(home, sess.ClaudeSessionID)
	if err != nil {
		writeErr(w, http.StatusNotFound, err.Error())
		return
	}
	if leaf == activeLeaf {
		writeJSON(w, http.StatusOK, s.view(sess))
		return
	}
	valid := false
	for _, b := range branches {
		if b.LeafID == leaf {
			valid = true
			break
		}
	}
	if !valid {
		writeErr(w, http.StatusBadRequest, "unknown pi branch leaf: "+leaf)
		return
	}
	// Build the selected branch timeline before touching the transcript.
	ps, err := pihist.FetchSessionAtLeafIn(home, sess.ClaudeSessionID, leaf)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	evs := ps.ToEvents()
	if err := pihist.SwitchBranchIn(home, sess.ClaudeSessionID, leaf); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.canonMu.Lock()
	err = s.rebuildPiCanonical(sess, sess.ClaudeSessionID, evs)
	s.canonMu.Unlock()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "重建分支历史失败："+err.Error())
		return
	}
	if s.mgr != nil {
		s.mgr.ClearPermissions(id)
		s.mgr.InvalidateGoal(id)
	}
	// Release before responding so the returned session view (and an
	// immediate list refresh) no longer shows the rewind-lock sentinel.
	unlock()
	if cur := s.st.Get(id); cur != nil {
		writeJSON(w, http.StatusOK, s.view(cur))
		return
	}
	writeErr(w, http.StatusInternalServerError, "session disappeared after branch switch")
}

// rebuildPiCanonical replaces a Pi session's current-segment replay timeline
// with the selected branch's transcript events. Earlier engine-switch segments
// (canonical events before the current segment's start) are preserved; stored
// user events whose text still appears on the chosen branch are kept so A2A /
// image / board metadata survives, while control events from the abandoned
// branch are dropped. The Pi transcript remains the source of truth for every
// branch and switching back restores it.
func (s *Server) rebuildPiCanonical(sess *store.Session, nativeID string, evs []*store.Event) error {
	segs := s.sessionSegments(sess)
	multi := len(segs) > 1 && !segs[len(segs)-1].StartedAt.IsZero()
	cutoff := time.Time{}
	switchID := ""
	if multi {
		cutoff = segs[len(segs)-1].StartedAt
		switchID = segs[len(segs)-1].SwitchID
	}
	want := map[string]int{}
	for _, ev := range evs {
		if ev == nil || ev.Kind != "user" {
			continue
		}
		var d struct {
			Text string `json:"text"`
		}
		if json.Unmarshal(ev.Data, &d) == nil {
			if t := strings.TrimSpace(d.Text); t != "" {
				want[t]++
			}
		}
	}
	old, err := s.st.Events(sess.ID)
	if err != nil {
		return err
	}
	kept := make([]*store.Event, 0, len(old))
	for _, ev := range old {
		if ev == nil {
			continue
		}
		if multi && ev.Ts.Before(cutoff) {
			kept = append(kept, ev)
			continue
		}
		if multi && ev.Kind == "switch" && switchID != "" && piSwitchEventID(ev) == switchID {
			kept = append(kept, ev)
			continue
		}
		if ev.Kind != "user" {
			continue
		}
		var d struct {
			Text string `json:"text"`
		}
		if json.Unmarshal(ev.Data, &d) != nil {
			continue
		}
		t := strings.TrimSpace(d.Text)
		if want[t] > 0 {
			want[t]--
			kept = append(kept, ev)
		}
	}
	if multi {
		if err := s.st.TruncateCanonicalFrom(sess.ID, cutoff); err != nil {
			return err
		}
	} else if err := s.st.DeleteCanonicalSession(sess.ID); err != nil {
		return err
	}
	if err := s.st.ReplaceEvents(sess.ID, kept); err != nil {
		return err
	}
	if len(evs) > 0 {
		if err := s.st.AppendCanonicalEvents(sess.ID, evs); err != nil {
			return err
		}
	}
	return s.st.Upsert(sess, func(cur *store.Session) {
		segs := s.sessionSegments(cur)
		if len(segs) == 0 {
			return
		}
		last := len(segs) - 1
		if segs[last].NativeSessionID == "" {
			segs[last].NativeSessionID = nativeID
		}
		segs[last].Materialized = true
		segs[last].MaterializeError = ""
		segs[last].MaterializeFailedAt = nil
		cur.Segments = segs
		cur.UpdatedAt = time.Now()
	})
}

// piSwitchEventID extracts the id of a persisted engine-switch divider event.
func piSwitchEventID(ev *store.Event) string {
	if ev == nil || ev.Kind != "switch" {
		return ""
	}
	var d struct {
		ID     string `json:"id"`
		Action string `json:"action"`
	}
	if json.Unmarshal(ev.Data, &d) != nil || d.Action != "switch" {
		return ""
	}
	return d.ID
}

// handlePiFork branches a Pi session using Pi's own on-disk fork format:
// a new JSONL in the target cwd's project dir with a fresh session id and a
// parentSession pointer to the source file, copying all non-header entries.
func (s *Server) handlePiFork(w http.ResponseWriter, r *http.Request, src *store.Session) {
	cli := s.cfg().CLIByName(src.CLI)
	if cli == nil || !cli.IsPi() {
		writeErr(w, http.StatusInternalServerError, "cli not found: "+src.CLI)
		return
	}
	if src.ClaudeSessionID == "" {
		writeErr(w, http.StatusBadRequest, "source session has no pi session id yet (send first message to initialize)")
		return
	}
	var body struct {
		Name string `json:"name"`
	}
	_ = decode(r, &body)
	name := body.Name
	if name == "" {
		name = src.Name + " (fork)"
	}
	forkedID, forkedPath, err := pihist.ForkSessionIn(piHome(cli), src.ClaudeSessionID, src.Cwd)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	log.Printf("pi fork %s -> %s (%s)", src.ClaudeSessionID, forkedID, forkedPath)
	now := time.Now()
	sess := &store.Session{
		ID:              newID(),
		Name:            name,
		CLI:             src.CLI,
		Provider:        src.Provider,
		ModelOverride:   src.ModelOverride,
		EffortOverride:  src.EffortOverride,
		PermissionMode:  src.PermissionMode,
		RolePrompt:      src.RolePrompt,
		MainAgent:       src.MainAgent,
		ParentID:        src.ParentID,
		Cwd:             src.Cwd,
		ClaudeSessionID: forkedID,
		CreatedAt:       now,
		UpdatedAt:       now,
	}
	// Goal is deliberately not copied: a fork is a new branch and must not
	// auto-continue the source session's goal contract.
	if err := s.st.Upsert(sess, nil); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, s.view(sess))
}

// handlePiSessions lists the sessions under the cli's pi agent dir, the
// import source for the pi tab. Pi records each session's cwd in its header,
// so cwd is a filter here (like codex/dsh).
func (s *Server) handlePiSessions(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	cli := s.cfg().CLIByName(strings.TrimSpace(q.Get("cli")))
	if cli == nil || !cli.IsPi() {
		writeErr(w, http.StatusBadRequest, "a pi kind cli is required")
		return
	}
	prefix := strings.ToLower(strings.TrimSpace(q.Get("prefix")))
	cwd := strings.TrimSpace(q.Get("cwd"))
	want := ""
	if cwd != "" {
		want = filepath.Clean(cwd)
	}
	list, err := pihist.ListHome(piHome(cli))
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
		list = []pihist.SessionInfo{}
	}
	if len(list) > 200 {
		list = list[:200]
	}
	writeJSON(w, http.StatusOK, list)
}

// handlePiSessionPreview returns one session's import preview: metadata plus
// its most recent messages.
func (s *Server) handlePiSessionPreview(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	cli := s.cfg().CLIByName(strings.TrimSpace(q.Get("cli")))
	if cli == nil || !cli.IsPi() {
		writeErr(w, http.StatusBadRequest, "a pi kind cli is required")
		return
	}
	id := strings.TrimSpace(q.Get("id"))
	if id == "" {
		writeErr(w, http.StatusBadRequest, "id is required")
		return
	}
	ps, err := pihist.FetchSessionIn(piHome(cli), id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "pi session not found: "+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"session_id": ps.ID,
		"cwd":        ps.Cwd,
		"branch":     gitBranch(ps.Cwd),
		"updated_at": ps.Updated,
		"messages":   ps.Preview(8),
	})
}
