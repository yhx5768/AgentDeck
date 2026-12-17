package server

import (
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"strings"
	"time"

	"cc-webui/internal/store"
)

// Cross-engine switch (segment switching) and its one-shot rollback.
//
// Switching closes the current engine segment and opens a fresh segment for
// the target engine. The next turn of the new segment gets a bounded handoff
// built from the canonical history. Until the user sends a query in the new
// segment (and only once per session), the persisted switch divider offers a
// rollback: no turn happened yet, so the rollback drops the empty segment and
// restores the previous engine configuration + native session id directly.

type switchProfile struct {
	CLI             string `json:"cli"`
	Provider        string `json:"provider"`
	Model           string `json:"model,omitempty"`
	Effort          string `json:"effort,omitempty"`
	PermissionMode  string `json:"permission_mode,omitempty"`
	Engine          string `json:"engine,omitempty"`
	NativeSessionID string `json:"native_session_id,omitempty"`
}

type switchHandoffMeta struct {
	Turns int `json:"turns"`
	Chars int `json:"chars"`
}

type switchEventData struct {
	ID           string            `json:"id"`
	Action       string            `json:"action"` // switch | rollback
	From         switchProfile     `json:"from"`
	To           switchProfile     `json:"to"`
	Rollbackable bool              `json:"rollbackable"`
	SwitchID     string            `json:"switch_id,omitempty"`
	Handoff      switchHandoffMeta `json:"handoff"`
}

func (s *Server) profileFromSession(sess *store.Session) switchProfile {
	return switchProfile{
		CLI:             sess.CLI,
		Provider:        sess.Provider,
		Model:           sess.ModelOverride,
		Effort:          sess.EffortOverride,
		PermissionMode:  sess.PermissionMode,
		Engine:          s.engineOf(sess),
		NativeSessionID: sess.ClaudeSessionID,
	}
}

func (s *Server) profileFromSegment(sess *store.Session, seg store.SessionSegment) switchProfile {
	engine := s.segmentEngine(sess, seg)
	return switchProfile{
		CLI:             seg.CLI,
		Provider:        seg.Provider,
		Model:           seg.Model,
		Effort:          seg.Effort,
		PermissionMode:  seg.PermissionMode,
		Engine:          engine,
		NativeSessionID: seg.NativeSessionID,
	}
}

func (s *Server) syncCurrentSegment(segs []store.SessionSegment, sess *store.Session) {
	if len(segs) == 0 {
		return
	}
	last := &segs[len(segs)-1]
	last.CLI = sess.CLI
	last.Provider = sess.Provider
	last.Model = sess.ModelOverride
	last.Effort = sess.EffortOverride
	last.PermissionMode = sess.PermissionMode
	last.Engine = s.engineOf(sess)
	if last.Cwd == "" {
		last.Cwd = sess.Cwd
	}
	if sess.ClaudeSessionID != "" {
		last.NativeSessionID = sess.ClaudeSessionID
	}
	last.Resident = sess.Resident
}

func (s *Server) handleSwitchEngine(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	sess := s.st.Get(id)
	if sess == nil {
		writeErr(w, http.StatusNotFound, "session not found")
		return
	}
	var body struct {
		CLI            string `json:"cli"`
		Provider       string `json:"provider"`
		Model          string `json:"model"`
		Effort         string `json:"effort"`
		PermissionMode string `json:"permission_mode"`
	}
	if err := decode(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "bad request")
		return
	}
	body.CLI = strings.TrimSpace(body.CLI)
	body.Provider = strings.TrimSpace(body.Provider)
	if body.CLI == "" {
		writeErr(w, http.StatusBadRequest, "cli is required")
		return
	}
	if body.Provider == "" {
		writeErr(w, http.StatusBadRequest, "provider is required: select the target provider explicitly")
		return
	}
	cli := s.cfg().CLIByName(body.CLI)
	if cli == nil {
		writeErr(w, http.StatusBadRequest, "unknown cli: "+body.CLI)
		return
	}
	prov := s.cfg().ProviderByName(body.Provider)
	if prov == nil {
		writeErr(w, http.StatusBadRequest, "unknown provider: "+body.Provider)
		return
	}
	if prov.Kind != cli.Kind {
		writeErr(w, http.StatusBadRequest, fmt.Sprintf("engine mismatch: cli %q (%s) with provider %q (%s)", cli.Name, cli.Kind, prov.Name, prov.Kind))
		return
	}
	if cli.Kind == s.engineOf(sess) {
		writeErr(w, http.StatusBadRequest, "same engine: use PATCH /api/sessions/{id}")
		return
	}
	if body.Model != "" && !s.modelKnown(cli, prov, body.Model) {
		writeErr(w, http.StatusBadRequest, "unknown model for provider "+prov.Name+": "+body.Model)
		return
	}
	if err := s.validateEffort(cli, prov, body.Model, body.Effort); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if sess.Cwd == "" {
		writeErr(w, http.StatusBadRequest, "select a workspace before switching engine")
		return
	}
	if s.mgr != nil && s.mgr.Busy(id) {
		writeErr(w, http.StatusConflict, "会话正在运行，请先停止或等本轮结束再切换引擎")
		return
	}
	if s.mgr != nil && len(s.mgr.PermissionPending(id)) > 0 {
		writeErr(w, http.StatusConflict, "还有未处理的审批/提问，请先处理后再切换引擎")
		return
	}

	s.canonMu.Lock()
	defer s.canonMu.Unlock()
	s.materializeSessionLocked(id)
	sess = s.st.Get(id)
	if sess == nil {
		writeErr(w, http.StatusNotFound, "session not found")
		return
	}
	if s.mgr != nil && s.mgr.Busy(id) {
		writeErr(w, http.StatusConflict, "会话正在运行，请先停止或等本轮结束再切换引擎")
		return
	}

	segs := s.sessionSegments(sess)
	s.syncCurrentSegment(segs, sess)
	if sess.Resident && s.mgr != nil {
		s.mgr.TeardownResident(id)
	}
	// Build the handoff from the canonical timeline *before* the switch event
	// is appended; it is consumed by the first turn of the new segment.
	events, err := s.buildReplayEvents(sess)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "构建交接上下文失败："+err.Error())
		return
	}
	handoffText, turns := buildHandoffText(events)

	now := time.Now()
	if len(segs) > 0 {
		segs[len(segs)-1].EndedAt = &now
		segs[len(segs)-1].Materialized = true
	}
	switchID := newID()
	switchID = switchID[:16]
	newSeg := store.SessionSegment{
		Engine:         cli.Kind,
		CLI:            cli.Name,
		Provider:       prov.Name,
		Model:          body.Model,
		Effort:         body.Effort,
		PermissionMode: body.PermissionMode,
		Cwd:            sess.Cwd,
		StartedAt:      now,
		Materialized:   true,
		SwitchID:       switchID,
	}
	segs = append(segs, newSeg)
	from := s.profileFromSession(sess)
	to := switchProfile{
		CLI:            cli.Name,
		Provider:       prov.Name,
		Model:          body.Model,
		Effort:         body.Effort,
		PermissionMode: body.PermissionMode,
		Engine:         cli.Kind,
	}
	rollbackable := !sess.SwitchBackUsed
	if err := s.st.Upsert(sess, func(cur *store.Session) {
		cur.CLI = cli.Name
		cur.Provider = prov.Name
		cur.ModelOverride = body.Model
		cur.EffortOverride = body.Effort
		cur.PermissionMode = body.PermissionMode
		cur.Segments = segs
		cur.Resident = false
		cur.SlashCommands = nil
		store.WithClaudeSID("")(cur)
		cur.UpdatedAt = now
	}); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	if handoffText != "" {
		if err := s.st.SetHandoff(id, switchID, handoffText); err != nil {
			log.Printf("set handoff %s: %v", id, err)
		}
	} else {
		_ = s.st.ClearHandoff(id)
	}
	evData := switchEventData{
		ID:           switchID,
		Action:       "switch",
		From:         from,
		To:           to,
		Rollbackable: rollbackable,
		Handoff:      switchHandoffMeta{Turns: turns, Chars: len([]rune(handoffText))},
	}
	ev, err := s.st.AppendEvent(id, "switch", evData)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "记录切换事件失败："+err.Error())
		return
	}
	if s.mgr != nil {
		s.mgr.BroadcastEvent(id, ev)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"session": s.view(s.st.Get(id)),
		"event":   ev,
	})
}

func (s *Server) handleSwitchEngineRollback(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	sess := s.st.Get(id)
	if sess == nil {
		writeErr(w, http.StatusNotFound, "session not found")
		return
	}
	var body struct {
		SwitchID string `json:"switch_id"`
	}
	if err := decode(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "bad request")
		return
	}
	body.SwitchID = strings.TrimSpace(body.SwitchID)
	if body.SwitchID == "" {
		writeErr(w, http.StatusBadRequest, "switch_id is required")
		return
	}
	if s.mgr != nil && s.mgr.Busy(id) {
		writeErr(w, http.StatusConflict, "会话正在运行，请先停止或等本轮结束")
		return
	}

	s.canonMu.Lock()
	defer s.canonMu.Unlock()
	sess = s.st.Get(id)
	if sess == nil {
		writeErr(w, http.StatusNotFound, "session not found")
		return
	}
	if s.mgr != nil && s.mgr.Busy(id) {
		writeErr(w, http.StatusConflict, "会话正在运行，请先停止或等本轮结束")
		return
	}
	if sess.SwitchBackUsed {
		writeErr(w, http.StatusConflict, "该会话已使用过切回，请从下方 CLI 选择切换")
		return
	}
	segs := s.sessionSegments(sess)
	if len(segs) < 2 || segs[len(segs)-1].SwitchID != body.SwitchID {
		writeErr(w, http.StatusConflict, "没有可回退的引擎切换")
		return
	}
	last := segs[len(segs)-1]
	if last.NativeSessionID != "" {
		writeErr(w, http.StatusConflict, "新引擎会话已产生内容，不能回退；请从下方 CLI 切换")
		return
	}
	events, err := s.st.Events(id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	targetIdx := -1
	var targetEv *store.Event
	var targetData switchEventData
	for i, ev := range events {
		if ev.Kind != "switch" {
			continue
		}
		var d switchEventData
		if json.Unmarshal(ev.Data, &d) != nil {
			continue
		}
		if d.ID == body.SwitchID && d.Action == "switch" {
			targetIdx = i
			targetEv = ev
			targetData = d
		}
	}
	if targetEv == nil || !targetData.Rollbackable {
		writeErr(w, http.StatusConflict, "该切换已不可回退")
		return
	}
	for _, ev := range events[targetIdx+1:] {
		if ev.Kind == "user" || ev.Kind == "switch" || ev.Kind == "rewind" {
			writeErr(w, http.StatusConflict, "切换后已经产生了新对话，请从下方 CLI 切换")
			return
		}
	}
	if canon, err := s.st.CanonicalEvents(id); err == nil {
		for _, ce := range canon {
			if ce.Ts.After(targetEv.Ts) {
				writeErr(w, http.StatusConflict, "切换后已经产生了新对话，请从下方 CLI 切换")
				return
			}
		}
	}
	prev := segs[len(segs)-2]
	cli := s.cfg().CLIByName(prev.CLI)
	prov := s.cfg().ProviderByName(prev.Provider)
	if cli == nil || prov == nil || cli.Kind != prov.Kind {
		writeErr(w, http.StatusConflict, "切换前的 CLI / Provider 配置已不可用，无法回退")
		return
	}
	now := time.Now()
	// Rolling back a chained switch (switched twice before any query) lands on
	// an empty previous segment too; that segment still needs its handoff.
	var restoreHandoff string
	if prev.NativeSessionID == "" && prev.SwitchID != "" {
		if hist, err := s.buildReplayEvents(sess); err == nil {
			restoreHandoff, _ = buildHandoffText(hist)
		}
	}
	prev.EndedAt = nil
	prev.Materialized = true
	prev.CLI = cli.Name
	prev.Provider = prov.Name
	segs[len(segs)-2] = prev
	segs = segs[:len(segs)-1]
	from := s.profileFromSession(sess)
	to := s.profileFromSegment(sess, prev)
	if err := s.st.Upsert(sess, func(cur *store.Session) {
		cur.CLI = prev.CLI
		cur.Provider = prev.Provider
		cur.ModelOverride = prev.Model
		cur.EffortOverride = prev.Effort
		cur.PermissionMode = prev.PermissionMode
		cur.Segments = segs
		cur.SwitchBackUsed = true
		cur.Resident = prev.Resident
		cur.SlashCommands = nil
		store.WithClaudeSID(prev.NativeSessionID)(cur)
		cur.UpdatedAt = now
	}); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	if restoreHandoff != "" {
		_ = s.st.SetHandoff(id, prev.SwitchID, restoreHandoff)
	} else {
		_ = s.st.ClearHandoff(id)
	}
	evData := switchEventData{
		ID:           newID()[:16],
		Action:       "rollback",
		From:         from,
		To:           to,
		Rollbackable: false,
		SwitchID:     body.SwitchID,
	}
	ev, err := s.st.AppendEvent(id, "switch", evData)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "记录回退事件失败："+err.Error())
		return
	}
	if s.mgr != nil {
		s.mgr.BroadcastEvent(id, ev)
	}
	if prev.Resident && s.mgr != nil {
		go func() {
			if err := s.mgr.EnsureResident(id); err != nil {
				log.Printf("restore resident after rollback %s: %v", id, err)
			}
		}()
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"session": s.view(s.st.Get(id)),
		"event":   ev,
	})
}
