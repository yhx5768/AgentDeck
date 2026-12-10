package dshhist

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/klauspost/compress/zstd"

	"cc-webui/internal/config"
	"cc-webui/internal/store"
)

// PreviewMessage mirrors the other engines' preview shape.
type PreviewMessage struct {
	Role string    `json:"role"`
	Text string    `json:"text"`
	TS   time.Time `json:"ts"`
}

// SessionInfo is one persisted dsh session, as listed by ListHome.
type SessionInfo struct {
	ID      string    `json:"session_id"`
	Cwd     string    `json:"cwd"`
	Title   string    `json:"title"`
	Created time.Time `json:"created_at"`
	Updated time.Time `json:"updated_at"`
	Path    string    `json:"-"`
}

// Session is one parsed dsh session log.
type Session struct {
	ID       string
	Title    string
	Cwd      string
	Created  time.Time
	Updated  time.Time
	Messages []SessionMessage
	// Steps carries one entry per committed assistant message, which is what
	// the stats counters need (one assistant step = one message), while
	// Messages stays block-level for rendering.
	Steps []Step
}

// SessionMessage is one displayable transcript block.
type SessionMessage struct {
	Kind      string // user | assistant | thinking | toolUse | toolResult
	TS        time.Time
	MessageID string
	Text      string
	ToolID    string
	ToolName  string
	Input     map[string]any
	Output    string
	IsError   bool
	Usage     map[string]any
	Model     string
}

// Step is one assistant/message event: usage plus the tool calls it started.
type Step struct {
	TS    time.Time
	Usage map[string]any
	Model string
	Tools []ToolRef
}

// ToolRef is one tool call inside a step, for call-id dedup and tool stats.
type ToolRef struct {
	ID   string
	Name string
}

// ResolveHome returns the dsh home for a cli: an explicit cli.home wins, then
// $DSH_HOME, then ~/.dsh. The runner also exports it as DSH_HOME so the spawned
// CLI writes and reads the same tree this package scans.
func ResolveHome(cli *config.CLI) string {
	if cli != nil {
		if h := strings.TrimSpace(cli.Home); h != "" {
			return expandHome(h)
		}
	}
	if h := strings.TrimSpace(os.Getenv("DSH_HOME")); h != "" {
		return expandHome(h)
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return filepath.Join(home, ".dsh")
}

// HomeOrDefault is ResolveHome with ~/.dsh as the fallback for callers without
// a cli (stats fan-out, tests).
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

// sessionsRoot is <home>/sessions, the per-cwd slug tree dsh persists into.
func sessionsRoot(home string) string {
	return filepath.Join(home, "sessions")
}

// sessionFile finds the session log inside one session directory. The filename
// carries the format version (session.jsonl.zstd for v0, session.v4.jsonl.zstd
// since 0.2.x), so it must be globbed, never hardcoded. A directory may hold
// both after a migration; the highest version wins.
func sessionFile(dir string) (string, bool) {
	matches, err := filepath.Glob(filepath.Join(dir, "session*.jsonl.zstd"))
	if err != nil || len(matches) == 0 {
		return "", false
	}
	best := matches[0]
	for _, m := range matches[1:] {
		if m > best {
			best = m
		}
	}
	return best, true
}

// FindSessionPath locates one session's log by id.
func FindSessionPath(home, id string) (string, bool) {
	if strings.TrimSpace(id) == "" || home == "" {
		return "", false
	}
	// Fast path: dsh names the directory after the session id, so the walk only
	// needs to try each cwd slug.
	slugs, err := os.ReadDir(sessionsRoot(home))
	if err != nil {
		return "", false
	}
	for _, slug := range slugs {
		if !slug.IsDir() {
			continue
		}
		dir := filepath.Join(sessionsRoot(home), slug.Name(), id)
		if st, err := os.Stat(dir); err != nil || !st.IsDir() {
			continue
		}
		if f, ok := sessionFile(dir); ok {
			return f, true
		}
	}
	return "", false
}

// ListHome enumerates every persisted session under one dsh home, newest
// first. Parsing stops a few hundred lines in (header, title and the first
// user prompt all live near the top), so a huge session does not pay for a
// full decompress just to appear in the import list.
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
		dirs, err := os.ReadDir(slugDir)
		if err != nil {
			continue
		}
		for _, d := range dirs {
			if !d.IsDir() {
				continue
			}
			path, ok := sessionFile(filepath.Join(slugDir, d.Name()))
			if !ok {
				continue
			}
			info := SessionInfo{ID: d.Name(), Path: path}
			if sess, err := parseSessionFile(path, 400); err == nil {
				info.ID = firstNonEmpty(info.ID, sess.ID)
				info.Cwd = sess.Cwd
				info.Title = sess.Title
				info.Created = sess.Created
				info.Updated = sess.Updated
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
			if info.ID == "" {
				continue
			}
			out = append(out, info)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Updated.After(out[j].Updated) })
	return out, nil
}

// FetchSessionIn parses one session by id from a home.
func FetchSessionIn(home, id string) (*Session, error) {
	path, ok := FindSessionPath(home, id)
	if !ok {
		return nil, fmt.Errorf("dsh session %s not found under %s", id, home)
	}
	return parseSessionFile(path, 0)
}

func parseSessionFile(path string, maxLines int) (*Session, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	sess, err := parseSession(f, maxLines)
	if err != nil {
		return nil, err
	}
	if sess.ID == "" {
		sess.ID = filepath.Base(filepath.Dir(path))
	}
	return sess, nil
}

// parseSession decodes the zstd-compressed JSONL session log. maxLines > 0
// stops early (the import list only needs the head of the log).
//
// The file is an append-only sequence of zstd frames; a turn in flight can
// leave a truncated trailing frame. That is not an error for us: whatever
// decoded before the break is kept, and the next read picks up the rest.
func parseSession(r io.Reader, maxLines int) (*Session, error) {
	dec, err := zstd.NewReader(r)
	if err != nil {
		return nil, err
	}
	defer dec.Close()

	sess := &Session{}
	sc := bufio.NewScanner(dec)
	sc.Buffer(make([]byte, 64*1024), 16*1024*1024)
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
		parseSessionLine(sess, []byte(line))
	}
	// A truncated tail (or a scanner error on a partial frame) leaves the
	// already-parsed events intact; only a completely unreadable head is fatal.
	if err := sc.Err(); err != nil && lines == 0 {
		return nil, err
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

// envelope is the shared outer shape of every persisted event.
type envelope struct {
	Type      string          `json:"type"`
	Seq       int64           `json:"seq"`
	Time      int64           `json:"time"`
	Version   int             `json:"version"`
	ID        string          `json:"id"`
	Cwd       string          `json:"cwd"`
	CreatedAt int64           `json:"createdAt"`
	Data      json.RawMessage `json:"data"`
	SurfaceOp string          `json:"surfaceOp"`
}

func parseSessionLine(sess *Session, line []byte) {
	var ev envelope
	if json.Unmarshal(line, &ev) != nil {
		return
	}
	ts := timeFromMs(ev.Time)
	if ts.IsZero() && ev.Type != "session" {
		return
	}
	if ts.After(sess.Updated) {
		sess.Updated = ts
	}
	switch ev.Type {
	case "session":
		if ev.ID != "" {
			sess.ID = ev.ID
		}
		sess.Cwd = ev.Cwd
		sess.Created = timeFromMs(ev.CreatedAt)
		if sess.Created.IsZero() {
			sess.Created = ts
		}
	case "session/title":
		var d struct {
			Title string `json:"title"`
		}
		if json.Unmarshal(ev.Data, &d) == nil && d.Title != "" {
			sess.Title = d.Title
		}
	case "user/message":
		if ev.SurfaceOp != "" && ev.SurfaceOp != "append" {
			return
		}
		var d struct {
			Content []contentBlock `json:"content"`
			Source  struct {
				Kind string `json:"kind"`
			} `json:"source"`
			ID string `json:"id"`
		}
		if json.Unmarshal(ev.Data, &d) != nil {
			return
		}
		// Only real user prompts become bubbles. Approval answers, peer
		// messages and tool plumbing are logged with other source kinds.
		if d.Source.Kind != "" && d.Source.Kind != "user" {
			return
		}
		text := joinText(d.Content)
		if strings.TrimSpace(text) == "" {
			return
		}
		sess.Messages = append(sess.Messages, SessionMessage{
			Kind: "user", TS: ts, MessageID: d.ID, Text: text,
		})
	case "assistant/message":
		parseAssistantMessage(sess, ts, ev.Data)
	case "tool/result":
		if ev.SurfaceOp != "" && ev.SurfaceOp != "append" {
			return
		}
		parseToolResult(sess, ts, ev.Data)
	}
}

type contentBlock struct {
	Type      string          `json:"type"`
	Text      string          `json:"text"`
	ID        string          `json:"id"`
	Name      string          `json:"name"`
	Arguments string          `json:"arguments"`
	ToolUseID string          `json:"toolUseId"`
	IsError   bool            `json:"isError"`
	Content   json.RawMessage `json:"content"`
}

func parseAssistantMessage(sess *Session, ts time.Time, raw json.RawMessage) {
	var d struct {
		Turn    int `json:"turn"`
		Step    int `json:"step"`
		Message struct {
			ID      string         `json:"id"`
			Content []contentBlock `json:"content"`
			Source  struct {
				Model    string `json:"model"`
				Provider string `json:"provider"`
			} `json:"source"`
		} `json:"message"`
		Usage map[string]any `json:"usage"`
	}
	if json.Unmarshal(raw, &d) != nil {
		return
	}
	msgID := d.Message.ID
	if msgID == "" {
		msgID = fmt.Sprintf("dsh-%d-%d", d.Turn, d.Step)
	}
	model := d.Message.Source.Model
	step := Step{TS: ts, Model: model}
	if len(d.Usage) > 0 {
		step.Usage = NormalizeUsage(d.Usage)
	}
	for _, b := range d.Message.Content {
		switch b.Type {
		case "reasoning":
			if strings.TrimSpace(b.Text) == "" {
				continue
			}
			sess.Messages = append(sess.Messages, SessionMessage{
				Kind: "thinking", TS: ts, MessageID: msgID, Text: b.Text, Model: model,
			})
		case "text":
			if strings.TrimSpace(b.Text) == "" {
				continue
			}
			sess.Messages = append(sess.Messages, SessionMessage{
				Kind: "assistant", TS: ts, MessageID: msgID, Text: b.Text, Model: model,
			})
		case "tool-call":
			if b.ID == "" {
				continue
			}
			input := map[string]any{}
			if strings.TrimSpace(b.Arguments) != "" {
				if json.Unmarshal([]byte(b.Arguments), &input) != nil {
					input = map[string]any{"arguments": b.Arguments}
				}
			}
			sess.Messages = append(sess.Messages, SessionMessage{
				Kind: "toolUse", TS: ts, MessageID: msgID, ToolID: b.ID, ToolName: b.Name, Input: input,
			})
			step.Tools = append(step.Tools, ToolRef{ID: b.ID, Name: b.Name})
		}
	}
	sess.Steps = append(sess.Steps, step)
}

func parseToolResult(sess *Session, ts time.Time, raw json.RawMessage) {
	var d struct {
		Message struct {
			ToolCallID string         `json:"toolCallId"`
			Content    []contentBlock `json:"content"`
			IsError    bool           `json:"isError"`
		} `json:"message"`
	}
	if json.Unmarshal(raw, &d) != nil {
		return
	}
	callID := d.Message.ToolCallID
	if callID == "" {
		return
	}
	// Compaction rewrites old results; only the appended generation is the
	// transcript, and one result per call id keeps the tool card paired.
	for _, m := range sess.Messages {
		if m.Kind == "toolResult" && m.ToolID == callID {
			return
		}
	}
	sess.Messages = append(sess.Messages, SessionMessage{
		Kind: "toolResult", TS: ts, ToolID: callID, Output: joinText(d.Message.Content),
		IsError: d.Message.IsError,
	})
}

func joinText(blocks []contentBlock) string {
	var parts []string
	for _, b := range blocks {
		if b.Type == "text" && b.Text != "" {
			parts = append(parts, b.Text)
		}
	}
	return strings.Join(parts, "")
}

// LastModel returns the model id recorded by the most recent assistant step,
// or "" when the log has no model metadata. Import uses it to align the
// session onto the chosen provider.
func (s *Session) LastModel() string {
	for i := len(s.Steps) - 1; i >= 0; i-- {
		if s.Steps[i].Model != "" {
			return s.Steps[i].Model
		}
	}
	return ""
}

// ToEvents converts the parsed session into canonical replay events. The
// mapping matches the live path block for block.
func (s *Session) ToEvents() []*store.Event {
	tx := NewToolTx()
	var evs []*store.Event
	for _, m := range s.Messages {
		switch m.Kind {
		case "user":
			data, _ := json.Marshal(map[string]string{"text": m.Text})
			evs = append(evs, &store.Event{Ts: m.TS, Kind: "user", Data: data})
		case "assistant":
			evs = append(evs, streamEvent(m.TS, AssistantEvent(m.MessageID, m.TS, map[string]any{
				"type": "text", "id": m.MessageID + "-text", "text": m.Text,
			}, nil, m.Model)))
		case "thinking":
			evs = append(evs, streamEvent(m.TS, AssistantEvent(m.MessageID, m.TS, map[string]any{
				"type": "thinking", "id": m.MessageID + "-thinking", "thinking": m.Text,
			}, nil, m.Model)))
		case "toolUse":
			if m.ToolID == "" || tx.assistantSent[m.ToolID] {
				continue
			}
			tx.assistantSent[m.ToolID] = true
			block := map[string]any{"type": "tool_use", "id": m.ToolID}
			if m.ToolName != "" {
				block["name"] = m.ToolName
			}
			if len(m.Input) > 0 {
				block["input"] = m.Input
			}
			evs = append(evs, streamEvent(m.TS, AssistantEvent(m.ToolID, m.TS, block, nil, m.Model)))
		case "toolResult":
			if m.ToolID == "" || tx.resultSent[m.ToolID] {
				continue
			}
			tx.resultSent[m.ToolID] = true
			content := []any{}
			if m.Output != "" {
				content = append(content, map[string]any{"type": "text", "text": m.Output})
			}
			block := map[string]any{"type": "tool_result", "tool_use_id": m.ToolID, "content": content}
			if m.IsError {
				block["is_error"] = true
			}
			evs = append(evs, streamEvent(m.TS, map[string]any{
				"type": "user", "message": map[string]any{"role": "user", "content": []any{block}},
			}))
		}
	}
	for _, st := range s.Steps {
		if len(st.Usage) == 0 {
			continue
		}
		evs = append(evs, streamEvent(st.TS, usagePayloadNormalized(st.Usage, st.Model, st.TS)))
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

func timeFromMs(ms int64) time.Time {
	if ms <= 0 {
		return time.Time{}
	}
	return time.UnixMilli(ms)
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}

func fallbackTitle(id string) string {
	// dsh ids look like "session-<uuid>" and the directory name is the id, so
	// strip the fixed prefix before truncating — otherwise every unnamed
	// session reads "session-".
	s := strings.TrimPrefix(id, "session-")
	if len(s) > 8 {
		return s[:8]
	}
	if s == "" {
		return "dsh 会话"
	}
	return s
}

func truncateRunes(s string, max int) string {
	r := []rune(strings.TrimSpace(s))
	if len(r) <= max {
		return string(r)
	}
	return string(r[:max]) + "…"
}
