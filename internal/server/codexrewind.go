package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"time"

	"cc-webui/internal/codexhist"
	"cc-webui/internal/store"
)

// handleCodexRewind rolls a codex session back to one of its user messages.
//
// Codex has no file-checkpoint surface, so this is a conversation-only rewind:
// the CLI's rollout file is the execution history for `codex exec resume`, so
// it is backed up and truncated before the target message's turn, the CLI's
// derived history projections for the thread are deleted (the CLI rebuilds
// them from the truncated rollout), and the same cc-webui event/canonical
// truncation + rewind marker the claude/opencode paths use is applied.
//
// The target is addressed by the checkpoint stamped onto the user event by the
// runner — the codex user message id (msg_…) from the rollout, falling back to
// the turn id in older data. Historical user events without a checkpoint have
// no rewind address and are refused.
func (s *Server) handleCodexRewind(w http.ResponseWriter, r *http.Request, id string, sess *store.Session) {
	var body struct {
		Checkpoint string `json:"checkpoint"`
		MessageID  string `json:"message_id"`
	}
	if err := decode(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "bad request")
		return
	}
	checkpoint := body.Checkpoint
	if checkpoint == "" {
		checkpoint = body.MessageID
	}
	if checkpoint == "" {
		writeErr(w, http.StatusBadRequest, "checkpoint is required")
		return
	}
	if !s.mgr.LockForRewind(id) {
		writeErr(w, http.StatusConflict, "session is running")
		return
	}
	defer s.mgr.UnlockFromRewind(id)

	if sess.ClaudeSessionID == "" {
		writeErr(w, http.StatusBadRequest, "会话还没有 codex session id")
		return
	}

	// The SSE handler renumbers seqs per connection, so locate the target by
	// the checkpoint stored on the user event.
	events, err := s.st.Events(id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	var (
		target    *store.Event
		draftText string
	)
	for _, ev := range events {
		if ev.Kind != "user" {
			continue
		}
		var d struct {
			Text       string `json:"text"`
			Checkpoint string `json:"checkpoint"`
		}
		_ = json.Unmarshal(ev.Data, &d)
		if d.Checkpoint == checkpoint {
			target, draftText = ev, d.Text
			break
		}
	}
	if target == nil {
		writeErr(w, http.StatusBadRequest, "no rewindable message with that checkpoint")
		return
	}

	cli := s.cfg().CLIByName(sess.CLI)
	if cli == nil {
		writeErr(w, http.StatusBadRequest, "codex cli not found: "+sess.CLI)
		return
	}
	home := codexHome(cli)
	rolloutPath, ok := codexhist.FindSessionPath(home, sess.ClaudeSessionID)
	if !ok {
		writeErr(w, http.StatusBadRequest, "codex rollout not found for "+sess.ClaudeSessionID)
		return
	}

	// Plan first so an unaddressable checkpoint fails before anything changes.
	plan, err := codexhist.PlanRolloutRewind(rolloutPath, checkpoint)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "codex rollout 中无法定位该 checkpoint："+err.Error())
		return
	}

	// 1. Back up the rollout (truncation is irreversible).
	backupPath, err := s.backupCodexRollout(sess, rolloutPath)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "备份 codex rollout 失败，对话未回滚："+err.Error())
		return
	}

	// 2. Truncate the rollout before the target user message's turn.
	if err := codexhist.ApplyRolloutRewind(rolloutPath, plan); err != nil {
		writeErr(w, http.StatusInternalServerError, "截断 codex rollout 失败（备份在 "+backupPath+"）："+err.Error())
		return
	}

	// 3. Drop the CLI's derived projections for this thread so it rebuilds them
	//    from the truncated rollout instead of serving stale built-up history.
	cleanup, err := codexhist.CleanThreadProjections(home, sess.ClaudeSessionID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "codex rollout 已截断，但历史投影清理失败（备份在 "+backupPath+"）："+err.Error())
		return
	}

	// 4. If the truncation removed the first user prompt, the rollout holds no
	//    conversation to resume. Clear the thread id so the next turn starts a
	//    fresh codex thread (same semantics as the claude path).
	if !plan.HasUserPrompt {
		s.st.Upsert(sess, store.WithClaudeSID(""))
	}

	// 5. Truncate the canonical durable events and cc-webui's event log before
	//    the target user event, then append the rewind marker.
	if err := s.st.TruncateCanonicalFrom(id, target.Ts); err != nil {
		writeErr(w, http.StatusInternalServerError, "codex rollout 已截断，但规范化事件截断失败（备份在 "+backupPath+"）："+err.Error())
		return
	}
	kept := make([]*store.Event, 0, len(events))
	for _, ev := range events {
		if ev.Seq < target.Seq {
			kept = append(kept, ev)
		}
	}
	if err := s.st.ReplaceEvents(id, kept); err != nil {
		writeErr(w, http.StatusInternalServerError, "事件截断失败："+err.Error())
		return
	}

	detail := fmt.Sprintf("codex 无文件 checkpoint，仅回退对话；rollout 截断 %d 行，清理投影 %d 行",
		plan.RemovedLines, cleanup.Total())
	if !plan.HasUserPrompt {
		detail += "；下一轮将开启新线程"
	}
	rewindEv, err := s.st.AppendEvent(id, "rewind", map[string]any{
		"checkpoint": checkpoint,
		"draft_text": draftText,
		"ok":         true,
		"detail":     detail,
	})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.mgr.BroadcastEvent(id, rewindEv)

	writeJSON(w, http.StatusOK, map[string]any{
		"ok":         true,
		"draft_text": draftText,
		"files":      detail,
	})
}

// backupCodexRollout copies the rollout jsonl to
// <data_dir>/backups/codex-<threadID>.<unix_ms>.jsonl and returns the backup path.
func (s *Server) backupCodexRollout(sess *store.Session, rolloutPath string) (string, error) {
	raw, err := os.ReadFile(rolloutPath)
	if err != nil {
		return "", fmt.Errorf("read codex rollout: %w", err)
	}
	dir := filepath.Join(s.cfg().DataDir, "backups")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	dst := filepath.Join(dir, fmt.Sprintf("codex-%s.%d.jsonl", sess.ClaudeSessionID, time.Now().UnixMilli()))
	if err := os.WriteFile(dst, raw, 0o600); err != nil {
		return "", err
	}
	return dst, nil
}
