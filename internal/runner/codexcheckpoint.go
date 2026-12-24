package runner

import (
	"time"

	"cc-webui/internal/codexhist"
	"cc-webui/internal/config"
	"cc-webui/internal/store"
)

// captureCodexCheckpoint stamps the rollout's user-message id for the turn
// that just ran onto the most recent user event and broadcasts the transient
// `checkpoint` event, so the frontend attaches its rewind button.
//
// This is the codex counterpart of captureCheckpoint (claude uuid) and
// captureOpenCodeCheckpoint (opencode msg_… id). `codex exec --json` does not
// echo the user prompt on stdout, so the id is recovered from the rollout file
// by matching the prompt text (with a turn-start time window as fallback).
func (m *Manager) captureCodexCheckpoint(sessionID string, msg Message, sess *store.Session, cli *config.CLI, since time.Time) {
	if cli == nil || sess == nil || sess.ClaudeSessionID == "" {
		return
	}
	home := codexhist.ResolveHome(cli.Home, cli.Path)
	cp, ok := codexhist.LastUserCheckpoint(home, sess.ClaudeSessionID, enginePromptText(msg), since)
	if !ok || cp.Checkpoint == "" {
		return
	}
	m.writeCheckpoint(sessionID, cp.Checkpoint)
}
