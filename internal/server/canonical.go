package server

import (
	"encoding/json"
	"fmt"
	"log"
	"strings"
	"time"
	"unicode/utf8"

	"cc-webui/internal/claudehist"
	"cc-webui/internal/codexhist"
	"cc-webui/internal/config"
	"cc-webui/internal/dshhist"
	"cc-webui/internal/mcodehist"
	"cc-webui/internal/pihist"
	"cc-webui/internal/store"
)

// Canonical durable event storage + legacy transcript materialization.
//
// Stream events are no longer re-read from engine transcripts on every replay:
// live turns write canonical assistant/user events into the SQLite event store,
// and old sessions are imported once from their native transcript when first
// opened or switched. Engine transcripts remain the engine's execution state
// (resume / TUI / file checkpoints); cc-webui's canonical log is the display,
// search and handoff source.

const (
	handoffMaxTurns = 12
	handoffMaxChars = 24000

	// A failed legacy import is retried after this backoff instead of on every
	// replay/open of the session.
	materializeRetryInterval = time.Minute
)

func (s *Server) segmentEngine(sess *store.Session, seg store.SessionSegment) string {
	if seg.Engine != "" {
		return seg.Engine
	}
	if s.cm != nil {
		if cli := s.cfg().CLIByName(seg.CLI); cli != nil {
			return cli.Kind
		}
		return s.engineOf(sess)
	}
	return config.KindClaude
}

// sessionSegments returns a deep copy of sess.Segments with engine/cwd/CLI
// filled in for legacy synthesized segments.
func (s *Server) sessionSegments(sess *store.Session) []store.SessionSegment {
	segs := store.SegmentsOf(sess)
	for i := range segs {
		segs[i].Engine = s.segmentEngine(sess, segs[i])
		if segs[i].Cwd == "" {
			segs[i].Cwd = sess.Cwd
		}
		if segs[i].CLI == "" {
			segs[i].CLI = sess.CLI
		}
		if segs[i].Provider == "" {
			segs[i].Provider = sess.Provider
		}
	}
	return segs
}

// parseSegmentEvents reads one engine segment's native transcript through its
// existing reader. It never touches live streams and is only used for legacy
// materialization / fallback replay.
func (s *Server) parseSegmentEvents(sess *store.Session, seg store.SessionSegment) ([]*store.Event, error) {
	kind := s.segmentEngine(sess, seg)
	cliName := seg.CLI
	if cliName == "" {
		cliName = sess.CLI
	}
	var cli *config.CLI
	if s.cm != nil {
		cli = s.cfg().CLIByName(cliName)
	}
	cwd := seg.Cwd
	if cwd == "" {
		cwd = sess.Cwd
	}
	sid := seg.NativeSessionID
	if sid == "" {
		sid = sess.ClaudeSessionID
	}
	if sid == "" {
		return nil, nil
	}
	switch kind {
	case config.KindOpenCode:
		if cli == nil {
			return nil, fmt.Errorf("cli %q not found", cliName)
		}
		evs, err := ocReplayEvents(cli, sid)
		if err != nil {
			return nil, fmt.Errorf("opencode export %s: %w", sid, err)
		}
		return evs, nil
	case config.KindMcode:
		mc, err := mcodehist.FetchSession(sid)
		if err != nil {
			return nil, fmt.Errorf("mcode fetch %s: %w", sid, err)
		}
		return mc.ToEvents(), nil
	case config.KindCodex:
		if cli == nil {
			return nil, fmt.Errorf("cli %q not found", cliName)
		}
		cx, err := codexhist.FetchSession(codexHome(cli), sid)
		if err != nil {
			return nil, fmt.Errorf("codex fetch %s: %w", sid, err)
		}
		return cx.ToEvents(), nil
	case config.KindDsh:
		if cli == nil {
			return nil, fmt.Errorf("cli %q not found", cliName)
		}
		ds, err := dshhist.FetchSessionIn(dshHome(cli), sid)
		if err != nil {
			return nil, fmt.Errorf("dsh fetch %s: %w", sid, err)
		}
		return ds.ToEvents(), nil
	case config.KindPi:
		if cli == nil {
			return nil, fmt.Errorf("cli %q not found", cliName)
		}
		ps, err := pihist.FetchSessionIn(piHome(cli), sid)
		if err != nil {
			return nil, fmt.Errorf("pi fetch %s: %w", sid, err)
		}
		return ps.ToEvents(), nil
	default:
		prof := claudehist.ClaudeProfile
		if kind == config.KindQoder {
			prof = claudehist.QoderProfile
		}
		evs, err := claudehist.ConvertIn(prof, cwd, sid)
		if err != nil {
			return nil, fmt.Errorf("claude transcript %s: %w", sid, err)
		}
		if subEvents, err := claudehist.ConvertSubagentsIn(prof, cwd, sid); err == nil {
			evs = append(evs, subEvents...)
		}
		return evs, nil
	}
}

// ensureCanonicalMaterialized imports legacy engine transcripts into the
// canonical store once per segment. Safe to call on every replay / turn.
func (s *Server) ensureCanonicalMaterialized(sessionID string) {
	if s == nil || s.st == nil || sessionID == "" {
		return
	}
	s.canonMu.Lock()
	defer s.canonMu.Unlock()
	s.materializeSessionLocked(sessionID)
}

func (s *Server) materializeSessionLocked(sessionID string) {
	sess := s.st.Get(sessionID)
	if sess == nil {
		return
	}
	segs := s.sessionSegments(sess)
	changed := len(sess.Segments) == 0
	now := time.Now()
	needsAttempt := false
	for _, seg := range segs {
		if seg.Materialized || seg.NativeSessionID == "" {
			continue
		}
		if seg.MaterializeError != "" && seg.MaterializeFailedAt != nil &&
			now.Sub(*seg.MaterializeFailedAt) < materializeRetryInterval {
			continue
		}
		needsAttempt = true
		break
	}
	if needsAttempt {
		s.broadcastHistoryStatus(sessionID, "converting", "")
	}
	lastErr := ""
	for i := range segs {
		if segs[i].Materialized {
			continue
		}
		if segs[i].NativeSessionID == "" {
			// Nothing native exists yet; mark this segment canonical so a later
			// first turn won't mistake it for an unimported legacy transcript.
			segs[i].Materialized = true
			segs[i].MaterializeError = ""
			segs[i].MaterializeFailedAt = nil
			changed = true
			continue
		}
		if segs[i].MaterializeError != "" && segs[i].MaterializeFailedAt != nil &&
			now.Sub(*segs[i].MaterializeFailedAt) < materializeRetryInterval {
			continue
		}
		started := time.Now()
		evs, err := s.parseSegmentEvents(sess, segs[i])
		if err != nil {
			msg := err.Error()
			segs[i].MaterializeError = msg
			t := now
			segs[i].MaterializeFailedAt = &t
			changed = true
			lastErr = msg
			log.Printf("materialize session %s segment %d: %v", sess.ID, i, err)
			continue
		}
		if len(evs) > 0 {
			if err := s.st.AppendCanonicalEvents(sess.ID, evs); err != nil {
				msg := "append canonical: " + err.Error()
				segs[i].MaterializeError = msg
				t := now
				segs[i].MaterializeFailedAt = &t
				changed = true
				lastErr = msg
				log.Printf("materialize session %s segment %d: append canonical: %v", sess.ID, i, err)
				continue
			}
		}
		segs[i].Materialized = true
		segs[i].MaterializeError = ""
		segs[i].MaterializeFailedAt = nil
		changed = true
		log.Printf("materialize session %s segment %d: %d events in %s",
			sess.ID, i, len(evs), time.Since(started).Round(time.Millisecond))
	}
	if !changed {
		return
	}
	if err := s.st.Upsert(sess, func(cur *store.Session) {
		// Only write back when the segment shape has not been changed by a
		// concurrent switch (canonMu serializes switch/materialize; PATCH does
		// not touch segment count).
		if len(cur.Segments) == 0 || len(cur.Segments) == len(segs) {
			cur.Segments = segs
		}
	}); err != nil {
		log.Printf("materialize session %s: persist segments: %v", sessionID, err)
		if needsAttempt {
			s.broadcastHistoryStatus(sessionID, "error", "persist segments: "+err.Error())
		}
		return
	}
	if needsAttempt {
		if lastErr != "" {
			s.broadcastHistoryStatus(sessionID, "error", lastErr)
		} else {
			s.broadcastHistoryStatus(sessionID, "done", "")
		}
	}
}

// historyPending reports whether opening this session will still need a
// legacy transcript import (and therefore may take a while).
func (s *Server) historyPending(sess *store.Session) bool {
	if sess == nil {
		return false
	}
	now := time.Now()
	for _, seg := range s.sessionSegments(sess) {
		if seg.Materialized || seg.NativeSessionID == "" {
			continue
		}
		if seg.MaterializeError != "" && seg.MaterializeFailedAt != nil &&
			now.Sub(*seg.MaterializeFailedAt) < materializeRetryInterval {
			continue
		}
		return true
	}
	return false
}

func (s *Server) broadcastHistoryStatus(sessionID, state, errMsg string) {
	if s == nil || s.mgr == nil {
		return
	}
	payload := map[string]any{"state": state}
	if errMsg != "" {
		payload["error"] = errMsg
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return
	}
	s.mgr.BroadcastEvent(sessionID, &store.Event{
		Kind: "history_status",
		Ts:   time.Now(),
		Data: raw,
	})
}

// buildReplayEvents merges control events with canonical durable events (or
// legacy external transcripts for sessions that have not been materialized
// yet). The caller must have materialized legacy segments first when it needs
// a complete canonical timeline.
func (s *Server) buildReplayEvents(sess *store.Session) ([]*store.Event, error) {
	stored, err := s.st.Events(sess.ID)
	if err != nil {
		return nil, err
	}
	canonical, canonErr := s.st.CanonicalEvents(sess.ID)
	if canonErr != nil {
		log.Printf("canonical events %s: %v", sess.ID, canonErr)
	}
	if len(canonical) > 0 {
		merged := mergeStoredAndClaude(stored, canonical, nil)
		if s.mgr == nil || !s.mgr.Busy(sess.ID) {
			merged = closeStaleTurnStart(merged)
		}
		return merged, nil
	}
	// Legacy fallback: sessions whose transcript materialization is unavailable
	// or yielded nothing still replay from the engine transcript.
	if sess.ClaudeSessionID == "" {
		return stored, nil
	}
	ext, extFPs := s.externalReplayEvents(sess)
	merged := mergeStoredAndClaude(stored, ext, extFPs)
	if s.mgr == nil || !s.mgr.Busy(sess.ID) {
		merged = closeStaleTurnStart(merged)
	}
	return merged, nil
}

// ---- handoff context builder ----

type handoffEntry struct {
	role   string
	text   string
	isUser bool
}

func appendHandoffText(entries *[]handoffEntry, role, text string, isUser bool) {
	text = strings.TrimSpace(text)
	if text == "" {
		return
	}
	*entries = append(*entries, handoffEntry{role: role, text: text, isUser: isUser})
}

func handoffToolDetail(input map[string]any) string {
	for _, key := range []string{"file_path", "path", "command", "pattern", "query", "url"} {
		if v, ok := input[key].(string); ok {
			v = strings.TrimSpace(strings.ReplaceAll(v, "\n", " "))
			if v != "" {
				if len([]rune(v)) > 140 {
					v = string([]rune(v)[:140]) + "…"
				}
				return v
			}
		}
	}
	return ""
}

// buildHandoffText projects the canonical timeline into a bounded, plain-text
// handoff for the first turn of the next engine segment.
func buildHandoffText(events []*store.Event) (string, int) {
	var entries []handoffEntry
	for _, ev := range events {
		if ev == nil {
			continue
		}
		switch ev.Kind {
		case "user":
			var d struct {
				Text   string `json:"text"`
				Source string `json:"source"`
				From   string `json:"from"`
				Body   string `json:"body"`
			}
			if json.Unmarshal(ev.Data, &d) != nil {
				continue
			}
			text := d.Text
			if d.Source == "a2a" || d.From != "" {
				if strings.TrimSpace(d.Body) != "" {
					text = d.Body
				}
				if d.From != "" {
					text = "[来自 " + d.From + "] " + text
				}
			}
			appendHandoffText(&entries, "用户", text, true)
		case "stream":
			var d struct {
				Type            string `json:"type"`
				ParentToolUseID string `json:"parent_tool_use_id"`
				Origin          *struct {
					Kind string `json:"kind"`
					Name string `json:"name"`
					Body string `json:"body"`
				} `json:"origin"`
				Message *struct {
					Role    string `json:"role"`
					Content []struct {
						Type     string         `json:"type"`
						Text     string         `json:"text"`
						Thinking string         `json:"thinking"`
						Name     string         `json:"name"`
						Input    map[string]any `json:"input"`
					} `json:"content"`
				} `json:"message"`
			}
			if json.Unmarshal(ev.Data, &d) != nil {
				continue
			}
			if d.Type == "user" {
				if d.Origin != nil && d.Origin.Kind == "peer" {
					text := d.Origin.Body
					if text == "" && d.Message != nil && len(d.Message.Content) > 0 {
						text = d.Message.Content[0].Text
					}
					if d.Origin.Name != "" {
						text = "[来自 " + d.Origin.Name + "] " + text
					}
					appendHandoffText(&entries, "用户", text, true)
				}
				continue
			}
			if d.Type != "assistant" || d.ParentToolUseID != "" || d.Message == nil {
				continue
			}
			var parts []string
			for _, b := range d.Message.Content {
				switch b.Type {
				case "text":
					if t := strings.TrimSpace(b.Text); t != "" {
						parts = append(parts, t)
					}
				case "tool_use":
					if b.Name == "" {
						continue
					}
					if detail := handoffToolDetail(b.Input); detail != "" {
						parts = append(parts, fmt.Sprintf("[工具 %s: %s]", b.Name, detail))
					} else {
						parts = append(parts, fmt.Sprintf("[工具 %s]", b.Name))
					}
				}
			}
			appendHandoffText(&entries, "助手", strings.Join(parts, "\n"), false)
		}
	}
	if len(entries) == 0 {
		return "", 0
	}
	// Keep the last handoffMaxTurns user turns (plus everything after them).
	userSeen := 0
	start := 0
	for i := len(entries) - 1; i >= 0; i-- {
		if entries[i].isUser {
			userSeen++
			if userSeen > handoffMaxTurns {
				start = i + 1
				break
			}
		}
	}
	truncated := start > 0
	entries = entries[start:]
	for {
		var lines []string
		turns := 0
		for _, e := range entries {
			if e.isUser {
				turns++
			}
			lines = append(lines, e.role+"："+e.text)
		}
		body := strings.Join(lines, "\n\n")
		header := "以下是本会话此前的对话记录，请把它作为上下文延续当前任务；工作区文件仍在原路径，可继续使用工具读写：\n\n"
		if truncated {
			header = "以下是本会话此前最近一部分对话记录（更早的对话已省略），请把它作为上下文延续当前任务；工作区文件仍在原路径，可继续使用工具读写：\n\n"
		}
		full := header + body
		if utf8.RuneCountInString(full) <= handoffMaxChars || len(entries) <= 1 {
			return full, turns
		}
		// Drop the oldest entry and retry (usually an old assistant message).
		entries = entries[1:]
		truncated = true
	}
}
