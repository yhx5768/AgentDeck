package pihist

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"cc-webui/internal/config"
	"cc-webui/internal/store"
)

// PreviewMessage mirrors the other engines' preview shape.
type PreviewMessage struct {
	Role string    `json:"role"`
	Text string    `json:"text"`
	TS   time.Time `json:"ts"`
}

// SessionInfo is one persisted pi session, as listed by ListHome.
type SessionInfo struct {
	ID      string    `json:"session_id"`
	Cwd     string    `json:"cwd"`
	Title   string    `json:"title"`
	Created time.Time `json:"created_at"`
	Updated time.Time `json:"updated_at"`
	Path    string    `json:"-"`
}

// Session is one parsed pi session log.
type Session struct {
	ID       string
	Title    string
	Cwd      string
	Created  time.Time
	Updated  time.Time
	Messages []SessionMessage
	Steps    []Step
}

// SessionMessage is one displayable transcript block.
type SessionMessage struct {
	Kind         string // user | assistant | thinking | toolUse | toolResult | compaction | branch_summary
	TS           time.Time
	MessageID    string
	BlockID      string
	Text         string
	ToolID       string
	ToolName     string
	Input        map[string]any
	Output       string
	IsError      bool
	Model        string
	Provider     string
	TokensBefore int // compaction summary: context size before compacting
}

// Step is one assistant message entry: usage (normalized), model/provider and
// the tool calls it started. Pi stores usage on the assistant message itself,
// so one entry is one step.
type Step struct {
	TS        time.Time
	MessageID string
	Usage     map[string]any
	Model     string
	Provider  string
	Tools     []ToolRef
}

// ToolRef is one tool call inside a step, for call-id dedup and tool stats.
type ToolRef struct {
	ID   string
	Name string
}

// ResolveHome returns the pi agent directory for a cli: an explicit cli.home
// wins, then $PI_CODING_AGENT_DIR, then ~/.pi/agent. The runner exports it as
// PI_CODING_AGENT_DIR so the spawned CLI writes and reads the same tree this
// package scans.
func ResolveHome(cli *config.CLI) string {
	if cli != nil {
		if h := strings.TrimSpace(cli.Home); h != "" {
			return expandHome(h)
		}
	}
	if h := strings.TrimSpace(os.Getenv("PI_CODING_AGENT_DIR")); h != "" {
		return expandHome(h)
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return filepath.Join(home, ".pi", "agent")
}

// HomeOrDefault is ResolveHome with ~/.pi/agent as the fallback for callers
// without a cli (stats fan-out, tests).
func HomeOrDefault() string {
	return ResolveHome(nil)
}

func expandHome(p string) string {
	if p == "~" || strings.HasPrefix(p, "~/") {
		if home, err := os.UserHomeDir(); err == nil {
			return filepath.Join(home, strings.TrimPrefix(strings.TrimPrefix(p, "~"), "/"))
		}
	}
	return p
}

func sessionsRoot(home string) string {
	return filepath.Join(home, "sessions")
}

func validSessionID(id string) bool {
	if id == "" || len(id) > 200 {
		return false
	}
	for _, r := range id {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '.' || r == '_' || r == '-') {
			return false
		}
	}
	return true
}

// FindSessionPath locates one session's log by id under a pi agent dir.
// Pi stores each session as <home>/sessions/<cwd-slug>/<timestamp>_<id>.jsonl.
func FindSessionPath(home, id string) (string, bool) {
	if strings.TrimSpace(id) == "" || home == "" || !validSessionID(id) {
		return "", false
	}
	root := sessionsRoot(home)
	slugs, err := os.ReadDir(root)
	if err != nil {
		return "", false
	}
	suffix := "_" + id + ".jsonl"
	var fallback string
	for _, slug := range slugs {
		if !slug.IsDir() {
			continue
		}
		slugDir := filepath.Join(root, slug.Name())
		files, err := os.ReadDir(slugDir)
		if err != nil {
			continue
		}
		for _, f := range files {
			if f.IsDir() || !strings.HasSuffix(f.Name(), ".jsonl") {
				continue
			}
			path := filepath.Join(slugDir, f.Name())
			if strings.HasSuffix(f.Name(), suffix) {
				if sid, ok := readSessionHeaderID(path); ok && sid == id {
					return path, true
				}
				// Filename matched but header was unreadable/id disagreed; keep
				// it as a last resort only if a full header scan fails.
				if fallback == "" {
					fallback = path
				}
			}
		}
	}
	// Fallback: filename conventions can change; scan headers for the id.
	for _, slug := range slugs {
		if !slug.IsDir() {
			continue
		}
		slugDir := filepath.Join(root, slug.Name())
		files, err := os.ReadDir(slugDir)
		if err != nil {
			continue
		}
		for _, f := range files {
			if f.IsDir() || !strings.HasSuffix(f.Name(), ".jsonl") {
				continue
			}
			path := filepath.Join(slugDir, f.Name())
			if sid, ok := readSessionHeaderID(path); ok && sid == id {
				return path, true
			}
		}
	}
	if fallback != "" {
		return fallback, true
	}
	return "", false
}

func readSessionHeaderID(path string) (string, bool) {
	f, err := os.Open(path)
	if err != nil {
		return "", false
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 64*1024), 4*1024*1024)
	for i := 0; i < 3 && sc.Scan(); i++ {
		var h struct {
			Type string `json:"type"`
			ID   string `json:"id"`
		}
		if json.Unmarshal(sc.Bytes(), &h) == nil && h.Type == "session" && h.ID != "" {
			return h.ID, true
		}
	}
	return "", false
}

// ListHome enumerates every persisted session under one pi agent dir, newest
// first. Parsing stops early (header, session_info title, and the first user
// prompt live near the top), so a huge session does not pay for a full parse
// just to appear in the import list.
func ListHome(home string) ([]SessionInfo, error) {
	root := sessionsRoot(home)
	slugs, err := os.ReadDir(root)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	var out []SessionInfo
	for _, slug := range slugs {
		if !slug.IsDir() {
			continue
		}
		slugDir := filepath.Join(root, slug.Name())
		files, err := os.ReadDir(slugDir)
		if err != nil {
			continue
		}
		for _, f := range files {
			if f.IsDir() || !strings.HasSuffix(f.Name(), ".jsonl") {
				continue
			}
			path := filepath.Join(slugDir, f.Name())
			sess, err := parseSessionFile(path, 400)
			if err != nil || sess.ID == "" {
				continue
			}
			info := SessionInfo{
				ID: sess.ID, Cwd: sess.Cwd, Title: sess.Title,
				Created: sess.Created, Updated: sess.Updated, Path: path,
			}
			if name, ok := latestSessionInfoName(path); ok {
				info.Title = name
			}
			if st, err := os.Stat(path); err == nil {
				mt := st.ModTime()
				if info.Updated.IsZero() || mt.After(info.Updated) {
					info.Updated = mt
				}
			}
			if info.Title == "" {
				info.Title = fallbackTitle(info.ID)
			}
			out = append(out, info)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Updated.Equal(out[j].Updated) {
			return out[i].ID < out[j].ID
		}
		return out[i].Updated.After(out[j].Updated)
	})
	return out, nil
}

// latestSessionInfoName reads the tail of a session file for the newest
// session_info entry. ListHome parses only the first 400 lines for speed, so a
// rename appended at the end (which is exactly what RenameSessionIn does)
// would otherwise be invisible to the import picker.
func latestSessionInfoName(path string) (string, bool) {
	f, err := os.Open(path)
	if err != nil {
		return "", false
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || st.Size() == 0 {
		return "", false
	}
	const tailBytes = 256 << 10
	off := st.Size() - tailBytes
	if off < 0 {
		off = 0
	}
	buf := make([]byte, st.Size()-off)
	if _, err := f.ReadAt(buf, off); err != nil && len(buf) == 0 {
		return "", false
	}
	lines := strings.Split(string(buf), "\n")
	start := 0
	if off > 0 && len(lines) > 1 {
		start = 1 // first line may start mid-UTF-8/mid-JSON
	}
	for i := len(lines) - 1; i >= start; i-- {
		line := strings.TrimSpace(lines[i])
		if line == "" || !strings.Contains(line, `"session_info"`) {
			continue
		}
		var e sessionEntry
		if json.Unmarshal([]byte(line), &e) == nil && e.Type == "session_info" {
			return strings.TrimSpace(e.Name), true
		}
	}
	return "", false
}

// FetchSessionIn parses one session by id from a pi agent dir.
func FetchSessionIn(home, id string) (*Session, error) {
	path, ok := FindSessionPath(home, id)
	if !ok {
		return nil, fmt.Errorf("pi session %s not found under %s", id, home)
	}
	return parseSessionFile(path, 0)
}

// FetchSessionAtLeafIn parses one session resolving its active branch from a
// specific leaf entry id instead of the file's last entry.
func FetchSessionAtLeafIn(home, id, leafID string) (*Session, error) {
	path, ok := FindSessionPath(home, id)
	if !ok {
		return nil, fmt.Errorf("pi session %s not found under %s", id, home)
	}
	return parseSessionFileAt(path, leafID, 0)
}

type sessionEntry struct {
	Type         string          `json:"type"`
	ID           string          `json:"id"`
	ParentID     string          `json:"parentId"`
	Timestamp    string          `json:"timestamp"`
	Name         string          `json:"name"`
	Summary      string          `json:"summary"`
	TokensBefore int             `json:"tokensBefore"`
	Message      json.RawMessage `json:"message"`
}

type parsedEntry struct {
	entry sessionEntry
	ts    time.Time
	index int
}

func parseSessionFile(path string, maxLines int) (*Session, error) {
	return parseSessionFileAt(path, "", maxLines)
}

// parseSessionFileAt parses one session file, optionally resolving the active
// branch from a specific leaf entry id (used by tree branch preview/switch).
func parseSessionFileAt(path, leafID string, maxLines int) (*Session, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	sess, err := parseSessionAt(f, leafID, maxLines)
	if err != nil {
		return nil, err
	}
	if sess.ID == "" {
		base := strings.TrimSuffix(filepath.Base(path), ".jsonl")
		if i := strings.IndexByte(base, '_'); i >= 0 && i+1 < len(base) {
			sess.ID = base[i+1:]
		} else {
			sess.ID = base
		}
	}
	return sess, nil
}

func parseSession(r *os.File, maxLines int) (*Session, error) {
	return parseSessionAt(r, "", maxLines)
}

func parseSessionAt(r *os.File, leafID string, maxLines int) (*Session, error) {
	sess := &Session{}
	var entries []parsedEntry
	byID := map[string]int{}
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 1024*1024), 64*1024*1024)
	lines := 0
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		lines++
		if maxLines > 0 && lines > maxLines {
			break
		}
		var head struct {
			Type      string `json:"type"`
			ID        string `json:"id"`
			Timestamp string `json:"timestamp"`
			Cwd       string `json:"cwd"`
		}
		if json.Unmarshal([]byte(line), &head) != nil {
			continue
		}
		switch head.Type {
		case "session":
			if head.ID != "" {
				sess.ID = head.ID
			}
			sess.Cwd = head.Cwd
			if t := parseTimeISO(head.Timestamp); !t.IsZero() {
				sess.Created = t
				if sess.Updated.IsZero() || t.After(sess.Updated) {
					sess.Updated = t
				}
			}
		default:
			var e sessionEntry
			if json.Unmarshal([]byte(line), &e) != nil {
				continue
			}
			if e.ID == "" {
				// Some entries (notably legacy/custom lines) may lack ids;
				// keep them out of the parent chain but still parse messages
				// in order when no tree exists.
				e.ID = fmt.Sprintf("anon-%d", len(entries))
			}
			byID[e.ID] = len(entries)
			entries = append(entries, parsedEntry{entry: e, ts: parseTimeISO(e.Timestamp), index: len(entries)})
		}
	}
	if err := sc.Err(); err != nil && lines == 0 {
		return nil, err
	}

	// Walk from the last entry (the active leaf) back through parentId. This
	// ignores abandoned /tree or /fork branches; fall back to file order when
	// the file has no linked tree.
	active := activeBranchFrom(entries, byID, leafID)
	seenResults := map[string]bool{}
	for _, pe := range active {
		e := pe.entry
		if pe.ts.After(sess.Updated) {
			sess.Updated = pe.ts
		}
		switch e.Type {
		case "session_info":
			if e.Name != "" {
				sess.Title = e.Name
			}
		case "message":
			parseMessageEntry(sess, pe, seenResults)
		case "compaction":
			if strings.TrimSpace(e.Summary) != "" {
				sess.Messages = append(sess.Messages, SessionMessage{
					Kind: "compaction", TS: pe.ts, MessageID: e.ID,
					Text: e.Summary, TokensBefore: e.TokensBefore,
				})
			}
		case "branch_summary":
			if strings.TrimSpace(e.Summary) != "" {
				sess.Messages = append(sess.Messages, SessionMessage{
					Kind: "branch_summary", TS: pe.ts, MessageID: e.ID, Text: e.Summary,
				})
			}
		}
	}
	if sess.Updated.IsZero() {
		sess.Updated = sess.Created
	}
	if sess.Title == "" {
		for _, m := range sess.Messages {
			if m.Kind == "user" && strings.TrimSpace(m.Text) != "" {
				sess.Title = truncateRunes(m.Text, 60)
				break
			}
		}
	}
	return sess, nil
}

func activeBranch(entries []parsedEntry, byID map[string]int) []parsedEntry {
	return activeBranchFrom(entries, byID, "")
}

func activeBranchFrom(entries []parsedEntry, byID map[string]int, leafID string) []parsedEntry {
	if len(entries) == 0 {
		return nil
	}
	leaf := len(entries) - 1
	if leafID != "" {
		idx, ok := byID[leafID]
		if !ok {
			return nil
		}
		leaf = idx
	}
	seen := map[string]bool{}
	var chain []parsedEntry
	for leaf >= 0 {
		id := entries[leaf].entry.ID
		if seen[id] {
			break
		}
		seen[id] = true
		chain = append(chain, entries[leaf])
		pid := entries[leaf].entry.ParentID
		if pid == "" {
			break
		}
		next, ok := byID[pid]
		if !ok {
			break
		}
		leaf = next
	}
	for i, j := 0, len(chain)-1; i < j; i, j = i+1, j-1 {
		chain[i], chain[j] = chain[j], chain[i]
	}
	if len(chain) == 0 {
		return entries
	}
	return chain
}

func parseMessageEntry(sess *Session, pe parsedEntry, seenResults map[string]bool) {
	e := pe.entry
	var msg WireMessage
	if len(e.Message) == 0 || json.Unmarshal(e.Message, &msg) != nil {
		return
	}
	ts := pe.ts
	if msg.Timestamp > 0 {
		ts = time.UnixMilli(msg.Timestamp)
	}
	if ts.IsZero() {
		ts = sess.Created
	}
	switch msg.Role {
	case "user":
		text := msg.Text()
		text = stripHandoffWrapper(text)
		if strings.TrimSpace(text) == "" {
			return
		}
		sess.Messages = append(sess.Messages, SessionMessage{
			Kind: "user", TS: ts, MessageID: e.ID, Text: text,
		})
	case "assistant":
		if msg.StopReason == "error" || msg.StopReason == "aborted" {
			return
		}
		msgID := e.ID
		if msgID == "" {
			msgID = fmt.Sprintf("pi-%d", len(sess.Steps)+1)
		}
		var blocks []rawBlock
		if len(msg.Content) > 0 {
			_ = json.Unmarshal(msg.Content, &blocks)
		}
		step := Step{TS: ts, MessageID: msgID, Usage: NormalizeUsage(msg.Usage), Model: msg.Model, Provider: msg.Provider}
		hasContent := false
		for i, b := range blocks {
			switch b.Type {
			case "text":
				if strings.TrimSpace(b.Text) == "" {
					continue
				}
				hasContent = true
				sess.Messages = append(sess.Messages, SessionMessage{
					Kind: "assistant", TS: ts, MessageID: msgID,
					BlockID: fmt.Sprintf("%s-text-%d", msgID, i),
					Text:    b.Text, Model: msg.Model, Provider: msg.Provider,
				})
			case "thinking":
				text := b.Thinking
				if text == "" {
					text = b.Text
				}
				if strings.TrimSpace(text) == "" {
					continue
				}
				hasContent = true
				sess.Messages = append(sess.Messages, SessionMessage{
					Kind: "thinking", TS: ts, MessageID: msgID,
					BlockID: fmt.Sprintf("%s-thinking-%d", msgID, i),
					Text:    text, Model: msg.Model, Provider: msg.Provider,
				})
			case "toolCall":
				callID := strings.TrimSpace(b.ID)
				if callID == "" {
					callID = fmt.Sprintf("%s-tool-%d", msgID, i)
				}
				hasContent = true
				input := ParseArguments(b.Arguments)
				sess.Messages = append(sess.Messages, SessionMessage{
					Kind: "toolUse", TS: ts, MessageID: msgID, BlockID: callID,
					ToolID: callID, ToolName: b.Name, Input: input,
					Model: msg.Model, Provider: msg.Provider,
				})
				step.Tools = append(step.Tools, ToolRef{ID: callID, Name: b.Name})
			}
		}
		if !hasContent {
			return
		}
		sess.Steps = append(sess.Steps, step)
	case "toolResult":
		callID := strings.TrimSpace(msg.ToolCallID)
		if callID == "" || seenResults[callID] {
			return
		}
		seenResults[callID] = true
		output := msg.Text()
		if output == "" && msg.IsError {
			output = "tool failed"
		}
		sess.Messages = append(sess.Messages, SessionMessage{
			Kind: "toolResult", TS: ts, ToolID: callID, ToolName: msg.ToolName,
			Output: output, IsError: msg.IsError,
		})
	}
}

func parseTimeISO(s string) time.Time {
	if s == "" {
		return time.Time{}
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339} {
		if t, err := time.Parse(layout, s); err == nil {
			return t
		}
	}
	return time.Time{}
}

// stripHandoffWrapper removes the one-shot cross-engine handoff prefix the
// runner prepends to a switched segment's first prompt, so replay's user
// bubble matches the stored user event text.
func stripHandoffWrapper(text string) string {
	const open = "<cc-webui-handoff>"
	const closeTag = "</cc-webui-handoff>"
	if !strings.HasPrefix(text, open) {
		return text
	}
	end := strings.Index(text, closeTag)
	if end < 0 {
		return text
	}
	return strings.TrimLeft(text[end+len(closeTag):], "\r\n")
}

// LastModel returns the model id recorded by the most recent assistant step.
func (s *Session) LastModel() string {
	for i := len(s.Steps) - 1; i >= 0; i-- {
		if s.Steps[i].Model != "" {
			return s.Steps[i].Model
		}
	}
	return ""
}

// LastProvider returns the provider id recorded by the most recent assistant
// step.
func (s *Session) LastProvider() string {
	for i := len(s.Steps) - 1; i >= 0; i-- {
		if s.Steps[i].Provider != "" {
			return s.Steps[i].Provider
		}
	}
	return ""
}

// ToEvents converts the parsed session into canonical replay events matching
// the live adapter block for block.
func (s *Session) ToEvents() []*store.Event {
	tx := NewToolTx()
	var evs []*store.Event
	usageByMsg := map[string]map[string]any{}
	modelByMsg := map[string]string{}
	for _, st := range s.Steps {
		if st.MessageID != "" && len(st.Usage) > 0 {
			usageByMsg[st.MessageID] = st.Usage
		}
		if st.MessageID != "" && st.Model != "" {
			modelByMsg[st.MessageID] = st.Model
		}
	}
	usageUsed := map[string]bool{}
	for _, m := range s.Messages {
		switch m.Kind {
		case "user":
			data, _ := json.Marshal(map[string]string{"text": m.Text})
			evs = append(evs, &store.Event{Ts: m.TS, Kind: "user", Data: data})
		case "assistant":
			mid := m.MessageID
			model := m.Model
			if model == "" {
				model = modelByMsg[mid]
			}
			var usage map[string]any
			if !usageUsed[mid] && mid != "" {
				if u := usageByMsg[mid]; len(u) > 0 {
					usage = u
					usageUsed[mid] = true
				}
			}
			blockID := m.BlockID
			if blockID == "" {
				blockID = mid + "-text"
			}
			payload := AssistantEvent(mid, m.TS, map[string]any{
				"type": "text", "id": blockID, "text": m.Text,
			}, usage, model)
			evs = append(evs, streamEvent(m.TS, payload))
		case "thinking":
			mid := m.MessageID
			model := m.Model
			if model == "" {
				model = modelByMsg[mid]
			}
			var usage map[string]any
			if !usageUsed[mid] && mid != "" {
				if u := usageByMsg[mid]; len(u) > 0 {
					usage = u
					usageUsed[mid] = true
				}
			}
			blockID := m.BlockID
			if blockID == "" {
				blockID = mid + "-thinking"
			}
			payload := AssistantEvent(mid, m.TS, map[string]any{
				"type": "thinking", "id": blockID, "thinking": m.Text,
			}, usage, model)
			evs = append(evs, streamEvent(m.TS, payload))
		case "toolUse":
			if m.ToolID == "" || tx.assistantSent[m.ToolID] {
				continue
			}
			tx.assistantSent[m.ToolID] = true
			mid := m.MessageID
			model := m.Model
			if model == "" {
				model = modelByMsg[mid]
			}
			var usage map[string]any
			if !usageUsed[mid] && mid != "" {
				if u := usageByMsg[mid]; len(u) > 0 {
					usage = u
					usageUsed[mid] = true
				}
			}
			block := map[string]any{"type": "tool_use", "id": m.ToolID}
			if m.ToolName != "" {
				block["name"] = m.ToolName
			}
			if len(m.Input) > 0 {
				block["input"] = m.Input
			}
			evs = append(evs, streamEvent(m.TS, AssistantEvent(mid, m.TS, block, usage, model)))
		case "toolResult":
			if m.ToolID == "" || tx.resultSent[m.ToolID] {
				continue
			}
			tx.resultSent[m.ToolID] = true
			evs = append(evs, streamEvent(m.TS, ToolResultEvent(m.ToolID, m.Output, m.IsError, m.TS)))
		case "compaction", "branch_summary":
			payload := map[string]any{
				"type": "pi_summary", "subtype": m.Kind, "summary": m.Text,
			}
			if m.TokensBefore > 0 {
				payload["tokensBefore"] = m.TokensBefore
			}
			evs = append(evs, streamEvent(m.TS, payload))
		}
	}
	for _, st := range s.Steps {
		if len(st.Usage) == 0 || st.MessageID == "" || usageUsed[st.MessageID] {
			continue
		}
		usageUsed[st.MessageID] = true
		model := st.Model
		if model == "" {
			model = modelByMsg[st.MessageID]
		}
		evs = append(evs, streamEvent(st.TS, usageOnlyEvent(st.MessageID, st.Usage, model, st.TS)))
	}
	return evs
}

// Preview mirrors the other engines' preview: recent text messages only,
// returned chronologically.
func (s *Session) Preview(maxMessages int) []PreviewMessage {
	var out []PreviewMessage
	for i := len(s.Messages) - 1; i >= 0 && len(out) < maxMessages; i-- {
		m := s.Messages[i]
		role := ""
		switch m.Kind {
		case "user":
			role = "user"
		case "assistant":
			role = "assistant"
		}
		if role == "" || strings.TrimSpace(m.Text) == "" {
			continue
		}
		out = append(out, PreviewMessage{Role: role, Text: truncateRunes(m.Text, 400), TS: m.TS})
	}
	for i, j := 0, len(out)-1; i < j; i, j = i+1, j-1 {
		out[i], out[j] = out[j], out[i]
	}
	return out
}

func streamEvent(ts time.Time, payload any) *store.Event {
	data, _ := json.Marshal(payload)
	return &store.Event{Ts: ts, Kind: "stream", Data: data}
}

func truncateRunes(s string, max int) string {
	r := []rune(strings.TrimSpace(s))
	if len(r) <= max {
		return string(r)
	}
	return string(r[:max]) + "…"
}

func fallbackTitle(id string) string {
	s := id
	if len(s) > 8 {
		s = s[:8]
	}
	if s == "" {
		return "pi 会话"
	}
	return s
}
