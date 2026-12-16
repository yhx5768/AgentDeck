package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"cc-webui/internal/a2a"
	"cc-webui/internal/claudehist"
	"cc-webui/internal/config"
	"cc-webui/internal/histindex"
	"cc-webui/internal/store"
)

// ---- Local full-text history index (main agent transcript search) ----
//
// The agentdeck MCP already exposes search_messages, which scans the full
// replay of every session on demand. That is O(session) and gets slower as the
// main agent's transcript grows into tens of MB. histindex adds a local SQLite
// FTS5 index over the *searchable* projection of a session (user/assistant/peer
// text plus tool names and short command summaries), with BM25 ranking and
// role/time filters. Nothing here changes the transcript or the event log: the
// index is a disposable cache and can be rebuilt at any time.

const historyIndexFile = "history-index.db"

// historyIndexStore lazily opens <data_dir>/history-index.db. The store is
// process-lifetime; a failure is remembered so every caller gets one clear
// error instead of a half-initialized index.
func (s *Server) historyIndexStore() (*histindex.Store, error) {
	s.histIdx.once.Do(func() {
		dir := strings.TrimSpace(s.cfg().DataDir)
		if dir == "" {
			dir = "."
		}
		path := filepath.Join(dir, historyIndexFile)
		s.histIdx.store, s.histIdx.err = histindex.Open(path)
		if s.histIdx.err != nil {
			log.Printf("history-index: open %s: %v", path, s.histIdx.err)
			return
		}
		s.histIdx.building = map[string]chan struct{}{}
		log.Printf("history-index: sqlite %s ready", path)
	})
	if s.histIdx.err != nil {
		return nil, s.histIdx.err
	}
	return s.histIdx.store, nil
}

// historyIndexFingerprintFast is a cheap change detector that does not require
// replaying the transcript. It only works for file-backed engines
// (claude/qoder), where the transcript's size+mtime plus the stored event log's
// size+mtime cover every searchable input. When it returns ok=false the caller
// must replay (opencode/codex/mcode read through a CLI, so their merged length
// + last timestamp is the best cheap proxy).
func (s *Server) historyIndexFingerprintFast(sess *store.Session) (string, bool) {
	kind := s.engineOf(sess)
	if kind != config.KindClaude && kind != config.KindQoder {
		return "", false
	}
	prof := claudeProfileFor(kind)
	parts := []string{
		"v2", kind,
		"s=" + sess.ClaudeSessionID,
		"c=" + sess.Cwd,
		"t=" + transcriptFingerprint(prof, sess.Cwd, sess.ClaudeSessionID),
	}
	if fi, err := os.Stat(s.st.EventPath(sess.ID)); err == nil {
		parts = append(parts, fmt.Sprintf("e=%d:%d", fi.Size(), fi.ModTime().UnixNano()))
	}
	parts = append(parts, s.st.CanonicalFingerprint(sess.ID))
	return strings.Join(parts, "|"), true
}

// historyIndexFingerprintMerged covers every engine using the merged replay
// (needed for CLI-backed engines whose transcript has no local fingerprint).
func (s *Server) historyIndexFingerprintMerged(sess *store.Session, merged []*store.Event) string {
	parts := []string{"v2", s.engineOf(sess), "s=" + sess.ClaudeSessionID}
	parts = append(parts, fmt.Sprintf("n=%d", len(merged)))
	if len(merged) > 0 {
		parts = append(parts, "last="+merged[len(merged)-1].Ts.UTC().Format(time.RFC3339Nano))
	}
	if fi, err := os.Stat(s.st.EventPath(sess.ID)); err == nil {
		parts = append(parts, fmt.Sprintf("e=%d:%d", fi.Size(), fi.ModTime().UnixNano()))
	}
	parts = append(parts, s.st.CanonicalFingerprint(sess.ID))
	return strings.Join(parts, "|")
}

// ensureHistoryIndex rebuilds one session's rows when its fingerprint changed.
// It returns the recorded info plus a `stale` flag (a background rebuild is
// running and the returned info is the previous generation). With wait=true it
// builds inline and waits for an in-flight build instead of returning stale
// data — the HTTP endpoint and MCP tool use that path for a targeted session.
//
// The transcript is replayed lazily: an unchanged claude/qoder session is
// detected from file size+mtime alone, so a warm search never pays the 263 MB
// transcript parse again.
func (s *Server) ensureHistoryIndex(sess *store.Session, wait bool) (histindex.SessionInfo, bool, error) {
	idx, err := s.historyIndexStore()
	if err != nil {
		return histindex.SessionInfo{}, false, err
	}
	s.ensureCanonicalMaterialized(sess.ID)
	if s.st != nil {
		if cur := s.st.Get(sess.ID); cur != nil {
			sess = cur
		}
	}
	fp, fast := s.historyIndexFingerprintFast(sess)
	var merged []*store.Event
	if !fast {
		merged, err = s.replayEvents(sess)
		if err != nil {
			return histindex.SessionInfo{}, false, err
		}
		fp = s.historyIndexFingerprintMerged(sess, merged)
	}
	info, ok, err := idx.Session(sess.ID)
	if err != nil {
		return histindex.SessionInfo{}, false, err
	}
	if ok && info.Fingerprint == fp {
		return info, false, nil
	}

	s.histIdx.buildMu.Lock()
	if ch, running := s.histIdx.building[sess.ID]; running {
		s.histIdx.buildMu.Unlock()
		if !wait {
			return info, true, nil
		}
		<-ch
		info, ok, err = idx.Session(sess.ID)
		if err != nil {
			return histindex.SessionInfo{}, false, err
		}
		if !ok {
			return info, false, fmt.Errorf("history index build failed for %s", sess.ID)
		}
		return info, false, nil
	}
	ch := make(chan struct{})
	s.histIdx.building[sess.ID] = ch
	s.histIdx.buildMu.Unlock()

	build := func() error {
		defer func() {
			s.histIdx.buildMu.Lock()
			delete(s.histIdx.building, sess.ID)
			s.histIdx.buildMu.Unlock()
			close(ch)
		}()
		started := time.Now()
		events := merged
		if events == nil {
			var err error
			events, err = s.replayEvents(sess)
			if err != nil {
				log.Printf("history-index: replay %s: %v", sess.ID, err)
				return err
			}
		}
		docs := historyDocs(sess, events)
		if err := idx.ReplaceSession(sess.ID, fp, docs); err != nil {
			log.Printf("history-index: build %s: %v", sess.ID, err)
			return err
		}
		if st, err := idx.Stats(); err == nil {
			log.Printf("history-index: %s indexed %d docs in %dms (db %d bytes, %d docs total)",
				sess.ID, len(docs), time.Since(started).Milliseconds(), st.SizeBytes, st.Docs)
		}
		return nil
	}

	if wait {
		if err := build(); err != nil {
			return histindex.SessionInfo{}, false, err
		}
		info, _, err = idx.Session(sess.ID)
		return info, false, err
	}
	go func() { _ = build() }()
	return info, true, nil
}

// claudeProfileFor maps an engine kind to the transcript profile it reads.
func claudeProfileFor(kind string) claudehist.Profile {
	if kind == config.KindQoder {
		return claudehist.QoderProfile
	}
	return claudehist.ClaudeProfile
}

// historyDocs extracts the searchable projection from canonical merged events.
// Rounds are user prompts: each real user text event starts the next round.
// A2A/peer messages belong to the current round, tool results and thinking are
// dropped entirely.
func historyDocs(sess *store.Session, merged []*store.Event) []histindex.Doc {
	const maxTextRunes = 8000
	toolRunes := 240
	var docs []histindex.Doc
	round := 0
	for i, ev := range merged {
		if ev == nil {
			continue
		}
		ts := int64(0)
		if !ev.Ts.IsZero() {
			ts = ev.Ts.UnixMilli()
		}
		add := func(role, kind, tool, text string) {
			text = strings.TrimSpace(text)
			if text == "" {
				return
			}
			text = truncateRunes(text, maxTextRunes)
			docs = append(docs, histindex.Doc{
				SessionID: sess.ID, EventIndex: i, Round: round, Ts: ts,
				Role: role, Kind: kind, Tool: tool, Text: text,
			})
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
			if d.Source == a2a.Source || d.Body != "" || d.From != "" {
				body := d.Body
				if body == "" {
					body = d.Text
				}
				if d.From != "" {
					body = "[" + d.From + "] " + body
				}
				add("peer", "text", "", body)
				continue
			}
			if strings.TrimSpace(d.Text) == "" {
				continue
			}
			round++
			// User prompts can include long pasted logs; cap them like other
			// docs so one paste cannot dominate the index.
			add("user", "text", "", d.Text)
		case "stream":
			var d map[string]any
			if json.Unmarshal(ev.Data, &d) != nil {
				continue
			}
			// Peer messages folded into a turn carry an origin.
			if origin, _ := d["origin"].(map[string]any); origin != nil {
				name, _ := origin["name"].(string)
				body, _ := origin["body"].(string)
				if body == "" {
					body = textOfContent(d["message"])
				}
				if name != "" {
					body = "[" + name + "] " + body
				}
				add("peer", "text", "", body)
				continue
			}
			if d["type"] != "assistant" {
				continue // tool_result / engine echo of the prompt
			}
			if parent, _ := d["parent_tool_use_id"].(string); parent != "" {
				continue // subagent chatter stays out of the main index
			}
			msg, _ := d["message"].(map[string]any)
			if msg == nil {
				continue
			}
			content, _ := msg["content"].([]any)
			for _, c := range content {
				blk, _ := c.(map[string]any)
				if blk == nil {
					continue
				}
				switch blk["type"] {
				case "text":
					text, _ := blk["text"].(string)
					add("assistant", "text", "", text)
				case "tool_use":
					name, _ := blk["name"].(string)
					if name == "" {
						name = "tool"
					}
					summary := historyToolSummary(blk["input"])
					text := "[tool: " + name + "]"
					if summary != "" {
						text += " " + truncateRunes(summary, toolRunes)
					}
					add("tool", "tool", name, text)
				}
			}
		}
	}
	// Attach the session id defensively: docs are built per session.
	for i := range docs {
		docs[i].SessionID = sess.ID
	}
	return docs
}

// historyToolSummary pulls the short, human-meaningful part of a tool input:
// command / file path / pattern / description. It never copies whole file
// contents, diffs or tool output.
func historyToolSummary(input any) string {
	m, _ := input.(map[string]any)
	if m == nil {
		return ""
	}
	keys := []string{
		"description", "command", "file_path", "path", "pattern", "query",
		"url", "prompt", "subagent_type", "title", "name",
	}
	var parts []string
	for _, k := range keys {
		s, _ := m[k].(string)
		s = strings.Join(strings.Fields(s), " ")
		s = strings.TrimSpace(s)
		if s == "" {
			continue
		}
		parts = append(parts, s)
		if len(parts) >= 3 {
			break
		}
	}
	return strings.Join(parts, " · ")
}

// refreshMainAgentHistoryIndexes brings every live main agent's index up to
// date. It runs in a background goroutine so transcript parsing and SQLite
// writes never block a turn or an HTTP request.
func (s *Server) refreshMainAgentHistoryIndexes() {
	for _, sess := range s.st.List() {
		if sess == nil || !sess.MainAgent || sess.GroupID != "" {
			continue
		}
		// Don't index a session mid-turn: the transcript is still growing, and
		// the turn's own completion will leave a new fingerprint for the next
		// tick. This keeps the 263 MB parse off the critical path.
		if s.mgr != nil && s.mgr.Busy(sess.ID) {
			continue
		}
		// ensureHistoryIndex only replays when the cheap file fingerprint says
		// something changed, so the 60s ticker does not re-parse a huge
		// transcript that has not moved.
		if _, _, err := s.ensureHistoryIndex(sess, true); err != nil {
			log.Printf("history-index: index %s: %v", sess.ID, err)
		}
	}
}

// StartHistoryIndex starts the background refresh loop. Called once at boot;
// the first pass runs immediately, later passes pick up appended transcript
// rows after each turn (the on-demand search path also refreshes the target).
func (s *Server) StartHistoryIndex() {
	s.histIdx.start.Do(func() {
		go func() {
			s.refreshMainAgentHistoryIndexes()
			t := time.NewTicker(60 * time.Second)
			defer t.Stop()
			for range t.C {
				s.refreshMainAgentHistoryIndexes()
			}
		}()
	})
}

// historyQueryFromArgs parses the shared query surface of the HTTP endpoint
// and the MCP tool.
func historyQueryFromArgs(q, session, role string, since, until, limit int64) (histindex.Query, error) {
	text := strings.TrimSpace(q)
	if text == "" {
		return histindex.Query{}, fmt.Errorf("query is required")
	}
	out := histindex.Query{Text: text, SessionID: session}
	if role != "" && !strings.EqualFold(role, "all") {
		for _, r := range strings.Split(role, ",") {
			r = strings.ToLower(strings.TrimSpace(r))
			switch r {
			case "user", "assistant", "peer", "tool", "error":
				out.Roles = append(out.Roles, r)
			case "":
			default:
				return out, fmt.Errorf("unknown role %q (want user / assistant / peer / tool)", r)
			}
		}
	}
	out.Since = since
	out.Until = until
	if limit > 0 {
		out.Limit = int(limit)
	} else {
		out.Limit = 20
	}
	if out.Limit > 100 {
		out.Limit = 100
	}
	return out, nil
}

// historySearchResult is the shared shape behind the HTTP endpoint and MCP.
type historySearchResult struct {
	Hits      []histindex.Hit
	Truncated bool
	Indexing  bool
	Stats     histindex.Stats
	ElapsedMs int64
	Session   *store.Session
}

// runHistorySearch executes one indexed search. With a target session it makes
// the index fresh first (wait=true) so the first query on a cold session still
// returns the session's full history. Without a target it searches sessions
// already in the index and asks the background loop to catch up.
func (s *Server) runHistorySearch(q histindex.Query, target *store.Session, wait bool) (*historySearchResult, error) {
	idx, err := s.historyIndexStore()
	if err != nil {
		return nil, err
	}
	started := time.Now()
	res := &historySearchResult{Session: target}
	if target != nil {
		info, stale, err := s.ensureHistoryIndex(target, wait)
		if err != nil {
			return nil, err
		}
		q.SessionID = target.ID
		res.Indexing = stale || info.Docs == 0
	} else {
		// Cross-session: use what is indexed now, refresh behind the scenes.
		s.histIdx.buildMu.Lock()
		res.Indexing = len(s.histIdx.building) > 0
		s.histIdx.buildMu.Unlock()
		go s.refreshMainAgentHistoryIndexes()
	}
	hits, err := idx.Search(q)
	if err != nil {
		return nil, err
	}
	res.Hits = hits
	if len(hits) >= q.Limit {
		res.Truncated = true
	}
	if st, err := idx.Stats(); err == nil {
		res.Stats = st
	}
	res.ElapsedMs = time.Since(started).Milliseconds()
	return res, nil
}

// dropHistoryIndex removes one session's rows after the session is deleted.
// Best-effort: a leftover row only pollutes cross-session search, never the
// transcript (which is the source of truth).
func (s *Server) dropHistoryIndex(sessionID string) {
	idx, err := s.historyIndexStore()
	if err != nil {
		return
	}
	if err := idx.DeleteSession(sessionID); err != nil {
		log.Printf("history-index: drop %s: %v", sessionID, err)
	}
}

// historyHitsJSON converts hits to the API/MCP JSON shape, adding the session
// display name so consumers do not need a second list call.
func (s *Server) historyHitsJSON(hits []histindex.Hit) []map[string]any {
	out := make([]map[string]any, 0, len(hits))
	for _, h := range hits {
		name := ""
		if sess := s.st.Get(h.SessionID); sess != nil {
			name = sess.Name
		}
		out = append(out, map[string]any{
			"session_id":   h.SessionID,
			"session_name": name,
			"event_index":  h.EventIndex,
			"round":        h.Round,
			"ts":           h.Ts,
			"time":         time.UnixMilli(h.Ts).Format("2006-01-02 15:04:05"),
			"role":         h.Role,
			"kind":         h.Kind,
			"tool":         h.Tool,
			"snippet":      h.Snippet,
			"score":        h.Score,
		})
	}
	return out
}

// handleHistorySearch serves GET /api/history-search.
func (s *Server) handleHistorySearch(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	var target *store.Session
	sessionParam := strings.TrimSpace(q.Get("session"))
	if sessionParam != "" {
		target = s.resolveAddress(sessionParam)
		if target == nil {
			writeErr(w, http.StatusNotFound, "session not found: "+sessionParam)
			return
		}
	}
	since := parseHistoryTime(q.Get("since"))
	until := parseHistoryTime(q.Get("until"))
	limit, _ := strconv.ParseInt(q.Get("limit"), 10, 64)
	query, err := historyQueryFromArgs(q.Get("q"), "", q.Get("role"), since, until, limit)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	wait := target != nil
	if v := q.Get("wait"); v != "" {
		wait = v != "0" && v != "false"
	}
	res, err := s.runHistorySearch(query, target, wait)
	if err != nil {
		if errors.Is(err, histindex.ErrNoTerms) {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	out := map[string]any{
		"query":      query.Text,
		"hits":       s.historyHitsJSON(res.Hits),
		"truncated":  res.Truncated,
		"indexing":   res.Indexing,
		"elapsed_ms": res.ElapsedMs,
		"index": map[string]any{
			"docs": res.Stats.Docs, "sessions": res.Stats.Sessions,
			"size_bytes": res.Stats.SizeBytes, "last_query_ms": res.Stats.LastQueryMs,
			"queries": res.Stats.Queries,
		},
	}
	if target != nil {
		out["session_id"] = target.ID
		out["session_name"] = target.Name
	}
	writeJSON(w, http.StatusOK, out)
}

// handleHistoryIndexStatus serves GET /api/history-index/status: size, query
// latency and per-session freshness. This is the observability surface for
// the MVP's "record index size and query latency" requirement.
func (s *Server) handleHistoryIndexStatus(w http.ResponseWriter, r *http.Request) {
	idx, err := s.historyIndexStore()
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	st, err := idx.Stats()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	sessions, err := idx.Sessions()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.histIdx.buildMu.Lock()
	building := make([]string, 0, len(s.histIdx.building))
	for id := range s.histIdx.building {
		building = append(building, id)
	}
	s.histIdx.buildMu.Unlock()
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":       true,
		"path":     st.Path,
		"sessions": sessions,
		"building": building,
		"stats": map[string]any{
			"docs": st.Docs, "sessions": st.Sessions, "size_bytes": st.SizeBytes,
			"last_query_ms": st.LastQueryMs, "queries": st.Queries,
		},
	})
}

// parseHistoryTime accepts unix milliseconds or RFC3339; 0 means unset.
func parseHistoryTime(v string) int64 {
	v = strings.TrimSpace(v)
	if v == "" {
		return 0
	}
	if n, err := strconv.ParseInt(v, 10, 64); err == nil {
		return n
	}
	if t, err := time.Parse(time.RFC3339, v); err == nil {
		return t.UnixMilli()
	}
	return 0
}

// resolveHistoryTaskSession maps a board task id to the worker session bound to
// it (card.session first, then card.worker as an address).
func (s *Server) resolveHistoryTaskSession(taskID string) (*store.Session, error) {
	taskID = strings.TrimSpace(taskID)
	if taskID == "" {
		return nil, nil
	}
	if s.boardDB == nil {
		return nil, fmt.Errorf("看板数据库不可用")
	}
	task, err := s.boardDB.GetTask(taskID)
	if err != nil {
		return nil, fmt.Errorf("board task %s: %w", taskID, err)
	}
	for _, key := range []string{"session", "worker"} {
		v, _ := task[key].(string)
		if strings.TrimSpace(v) == "" {
			continue
		}
		if sess := s.resolveAddress(v); sess != nil {
			return sess, nil
		}
	}
	return nil, fmt.Errorf("board task %s has no bound session", taskID)
}

// handleSearchSessionHistory is the MCP `search_session_history` tool. It is
// read-only and bounded: the index contains projected text only, never tool
// output, thinking, images or raw diffs.
func (s *Server) handleSearchSessionHistory(args map[string]any) (string, error) {
	query, _ := args["query"].(string)
	sessionID := strings.TrimSpace(stringArg(args, "session_id"))
	if sessionID == "" {
		sessionID = strings.TrimSpace(stringArg(args, "session"))
	}
	taskID := strings.TrimSpace(stringArg(args, "task_id"))
	role := stringArg(args, "role")
	since := int64(intArg(args, "since"))
	until := int64(intArg(args, "until"))
	limit := int64(intArg(args, "limit"))

	var target *store.Session
	if sessionID != "" {
		target = s.resolveAddress(sessionID)
		if target == nil {
			return "", fmt.Errorf("no session with address or id: %s", sessionID)
		}
	} else if taskID != "" {
		var err error
		target, err = s.resolveHistoryTaskSession(taskID)
		if err != nil {
			return "", err
		}
	}

	// A targeted search waits for the index (a cold session is one transcript
	// parse); a cross-session scan uses the current index and refreshes behind
	// the scenes so it stays cheap.
	q, err := historyQueryFromArgs(query, "", role, since, until, limit)
	if err != nil {
		return "", err
	}
	wait := target != nil
	res, err := s.runHistorySearch(q, target, wait)
	if err != nil {
		return "", err
	}
	out := map[string]any{
		"query":      q.Text,
		"hits":       s.historyHitsJSON(res.Hits),
		"truncated":  res.Truncated,
		"indexing":   res.Indexing,
		"elapsed_ms": res.ElapsedMs,
		"index": map[string]any{
			"docs": res.Stats.Docs, "sessions": res.Stats.Sessions,
			"size_bytes": res.Stats.SizeBytes, "last_query_ms": res.Stats.LastQueryMs,
		},
	}
	if target != nil {
		out["session_id"] = target.ID
		out["session"] = sessionAddress(target)
	}
	if taskID != "" {
		out["task_id"] = taskID
	}
	raw, err := json.MarshalIndent(out, "", "  ")
	if err != nil {
		return "", err
	}
	return string(raw), nil
}
