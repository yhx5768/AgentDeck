// Package claudehist scans and converts Claude Code's own on-disk session
// history (~/.claude/projects/<slug>/<session-id>.jsonl).
//
// Qoder CLI CN is a Claude Code fork: byte-compatible transcripts (same line
// shapes, same <slug>/<sid>.jsonl plus <sid>/subagents/ layout, same meta.json
// keys) that differ only in the home directory they live under. A Profile
// selects which one to read, so one converter serves both engines; the
// package-level functions below are the Claude Code spelling of the *In
// variants.
package claudehist

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"os"
	"os/user"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"cc-webui/internal/config"
	"cc-webui/internal/store"
)

// Profile selects which CLI's on-disk layout this package reads: the
// home-relative directory holding projects/, plus the engine kind recorded in
// stats aggregates.
type Profile struct {
	Home   string // ".claude" | ".qoder-cn"
	Engine string // config.KindClaude | config.KindQoder
}

var (
	// ClaudeProfile reads Claude Code's own history.
	ClaudeProfile = Profile{Home: ".claude", Engine: config.KindClaude}
	// QoderProfile reads Qoder CLI CN's history — a Claude Code fork with the
	// same layout under a different home directory.
	QoderProfile = Profile{Home: ".qoder-cn", Engine: config.KindQoder}
)

// SessionInfo summarizes one on-disk claude session.
type SessionInfo struct {
	SessionID string    `json:"session_id"`
	Title     string    `json:"title"`
	Cwd       string    `json:"cwd"`
	UpdatedAt time.Time `json:"updated_at"`
	Lines     int       `json:"lines"`
}

// slugify mirrors claude's project directory naming: non-alphanumerics -> '-'.
func slugify(path string) string {
	return strings.Map(func(r rune) rune {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') {
			return r
		}
		return '-'
	}, path)
}

func projectsDirIn(p Profile) string {
	home, _ := os.UserHomeDir()
	return filepath.Join(home, p.Home, "projects")
}

// projectsDir is Claude Code's projects root.
func projectsDir() string { return projectsDirIn(ClaudeProfile) }

// historySlug resolves symlinks in cwd before slugifying. The CLI derives its
// project directory from the *resolved* working directory (Node's
// process.cwd()), so a symlinked cwd — /tmp -> /private/tmp on macOS, or a
// project reached through a symlinked parent — would otherwise look up a
// nonexistent slug and every transcript read (replay, stats, rewind, rename)
// would come up empty. A cwd that no longer exists (imported session) falls
// back to the literal path.
func historySlug(cwd string) string {
	if r, err := filepath.EvalSymlinks(cwd); err == nil {
		return slugify(r)
	}
	return slugify(cwd)
}

// HistoryDirIn returns the history directory for a cwd ("" -> the projects
// root) under profile p.
func HistoryDirIn(p Profile, cwd string) string {
	if cwd == "" {
		return projectsDirIn(p)
	}
	return filepath.Join(projectsDirIn(p), historySlug(cwd))
}

// HistoryDir returns the history directory for a cwd ("" -> the projects root).
func HistoryDir(cwd string) string { return HistoryDirIn(ClaudeProfile, cwd) }

// HistoryPathIn returns the full path to a specific session's jsonl.
func HistoryPathIn(p Profile, cwd, sessionID string) string {
	return filepath.Join(HistoryDirIn(p, cwd), sessionID+".jsonl")
}

// HistoryPath returns the full path to a specific claude session's jsonl.
func HistoryPath(cwd, sessionID string) string {
	return HistoryPathIn(ClaudeProfile, cwd, sessionID)
}

type histLine struct {
	Type      string `json:"type"`
	UUID      string `json:"uuid"`
	SessionID string `json:"sessionId"`
	Cwd       string `json:"cwd"`
	Timestamp string `json:"timestamp"`
	Message   struct {
		Role    string          `json:"role"`
		Content json.RawMessage `json:"content"`
		ID      string          `json:"id"`
		Model   string          `json:"model"`
		Usage   json.RawMessage `json:"usage"`
	} `json:"message"`
	Summary     string `json:"summary"`
	IsSidechain bool   `json:"isSidechain"`
	IsMeta      bool   `json:"isMeta"`
	// AttributionAgent records the subagent type on subagent-transcript
	// assistant lines (e.g. "Explore") — fallback label for the chat card.
	AttributionAgent string `json:"attributionAgent"`
	// Origin carries the CLI's attribution for injected turns. Peer messages
	// arrive as isMeta user lines with origin.kind=="peer" (name= sender's
	// display name, body= decoded message text) when the session was idle, and
	// as attachment lines of type queued_command with the same origin when the
	// message was folded into a turn that was already running.
	Origin *histOrigin `json:"origin"`
	// Attachment is the CLI's wrapper for non-message transcript entries. Only
	// queued_command carries user-visible content (a command folded into the
	// running turn).
	Attachment *histAttachment `json:"attachment"`
}

// histOrigin mirrors the CLI's origin attribution on user and attachment
// lines. Only the fields the web UI renders are decoded.
type histOrigin struct {
	Kind string `json:"kind"`
	Name string `json:"name"`
	From string `json:"from"`
	Body string `json:"body"`
}

type histAttachment struct {
	Type   string          `json:"type"`
	Prompt json.RawMessage `json:"prompt"`
	Origin *histOrigin     `json:"origin"`
}

// isPeerAttachment reports whether the line is a peer message the CLI folded
// into a running turn: mid-turn inbox messages are written as
// type=attachment / attachment.type=queued_command instead of user lines.
// origin.kind gates it the same way as the idle-turn peer path, so background
// task notifications (queued_command without a peer origin) stay hidden.
func isPeerAttachment(l histLine) bool {
	a := l.Attachment
	return l.Type == "attachment" && a != nil && a.Type == "queued_command" &&
		a.Origin != nil && a.Origin.Kind == "peer"
}

// PeerAttachmentEvent parses one raw transcript line and returns the stream
// event for a mid-turn peer message, or ok=false for every other line. The
// resident host tails the transcript with it because the CLI's stream-json
// output carries no frame for folded queued commands (the transcript is their
// only live source).
func PeerAttachmentEvent(line []byte) (*store.Event, bool) {
	var l histLine
	if json.Unmarshal(line, &l) != nil || !isPeerAttachment(l) {
		return nil, false
	}
	ts, err := time.Parse(time.RFC3339Nano, l.Timestamp)
	if err != nil {
		ts = time.Now()
	}
	return &store.Event{
		Ts:   ts,
		Kind: "stream",
		Data: peerStreamEvent(l.UUID, l.Attachment.Origin, l.Attachment.Prompt),
	}, true
}

// isIdlePeerMessage reports whether the line is an inbound peer message that
// started its own turn: the CLI writes it as an isMeta user line with
// origin.kind=="peer", as opposed to the queued_command attachment shape a
// message folded into an already-running turn takes.
func isIdlePeerMessage(l histLine) bool {
	return l.Type == "user" && l.Origin != nil && l.Origin.Kind == "peer"
}

// PeerMessageEvent parses one raw transcript line and returns the stream event
// for an inbound peer message that started an idle turn, or ok=false for every
// other line. The resident host tails the transcript with it because the CLI's
// stream-json output carries no user frame for an idle peer turn (verified on
// 2.1.258: only command_lifecycle/system/assistant/stream_event/result reach
// stdout), so the transcript is their only live source.
func PeerMessageEvent(line []byte) (*store.Event, bool) {
	var l histLine
	if json.Unmarshal(line, &l) != nil || !isIdlePeerMessage(l) {
		return nil, false
	}
	ts, err := time.Parse(time.RFC3339Nano, l.Timestamp)
	if err != nil {
		ts = time.Now()
	}
	return &store.Event{
		Ts:   ts,
		Kind: "stream",
		Data: peerStreamEvent(l.UUID, l.Origin, l.Message.Content),
	}, true
}

// peerStreamEvent builds the stream-event payload the frontend renders as a
// 「⇢ 来自 xxx」 bubble: the idle path and the mid-turn attachment path share
// one shape so the UI needs a single branch.
func peerStreamEvent(uuid string, origin *histOrigin, content any) json.RawMessage {
	data, _ := json.Marshal(map[string]any{
		"type":   "user",
		"uuid":   uuid,
		"origin": origin,
		"message": map[string]any{
			"role":    "user",
			"content": content,
		},
	})
	return data
}

// isRealUserPrompt reports whether a jsonl line is a genuine user-typed prompt
// (not a tool_result echo, sidechain, meta, or system-injected control text).
func isRealUserPrompt(l histLine) (string, bool) {
	if l.Type != "user" || l.IsSidechain || l.IsMeta {
		return "", false
	}
	t := strings.TrimSpace(textOf(l.Message.Content))
	if t == "" || strings.HasPrefix(t, "<") || strings.HasPrefix(t, "[Request interrupted") {
		return "", false
	}
	return t, true
}

// HasUserPrompt reports whether the session jsonl still contains at least one
// real user-prompt line. After truncating before the first user message, the
// transcript has no user prompt left and can't be --resume'd ("No conversation
// found"); the caller should clear the claude session id so the next turn
// starts fresh instead.
func HasUserPrompt(cwd, sessionID string) bool {
	return HasUserPromptIn(ClaudeProfile, cwd, sessionID)
}

// HasUserPromptIn is HasUserPrompt for an arbitrary profile.
func HasUserPromptIn(p Profile, cwd, sessionID string) bool {
	for _, l := range scanFile(HistoryPathIn(p, cwd, sessionID)) {
		if _, ok := isRealUserPrompt(l); ok {
			return true
		}
	}
	return false
}

// LastUserUUID returns the uuid of the most recent real user-prompt line in the
// session jsonl whose text matches matchText (trimmed). After a turn ends, the
// last matching line is that turn's prompt, so its uuid is the file-checkpoint
// id. Returns "" if no match (e.g. multimodal/image-only messages, or the
// prompt wasn't logged).
func LastUserUUID(cwd, sessionID, matchText string) string {
	return LastUserUUIDIn(ClaudeProfile, cwd, sessionID, matchText)
}

// LastUserUUIDIn is LastUserUUID for an arbitrary profile.
func LastUserUUIDIn(p Profile, cwd, sessionID, matchText string) string {
	matchText = strings.TrimSpace(matchText)
	if matchText == "" {
		return ""
	}
	var lastUUID string
	for _, l := range scanFile(HistoryPathIn(p, cwd, sessionID)) {
		if t, ok := isRealUserPrompt(l); ok && t == matchText {
			lastUUID = l.UUID
		}
	}
	return lastUUID
}

// TruncateBeforeUUID rewrites the session jsonl to keep only the lines BEFORE
// the line whose uuid == uuid (that line and everything after it is removed).
// It returns the number of lines removed. If the uuid is not found, the file is
// left untouched and an error is returned. The caller must back up the file
// first (truncation is irreversible).
//
// Lines are matched by raw byte index (not via scanFile, which skips
// unparseable lines) so the kept prefix is an exact byte-for-byte prefix.
func TruncateBeforeUUID(cwd, sessionID, uuid string) (int, error) {
	return TruncateBeforeUUIDIn(ClaudeProfile, cwd, sessionID, uuid)
}

// TruncateBeforeUUIDIn is TruncateBeforeUUID for an arbitrary profile.
func TruncateBeforeUUIDIn(p Profile, cwd, sessionID, uuid string) (int, error) {
	path := HistoryPathIn(p, cwd, sessionID)
	raw, err := os.ReadFile(path)
	if err != nil {
		return 0, err
	}
	// Preserve exact bytes: split on '\n'. A trailing newline yields no extra
	// empty entry after TrimRight.
	body := strings.TrimRight(string(raw), "\n")
	if body == "" {
		return 0, fmt.Errorf("checkpoint uuid %s not found in history", uuid)
	}
	rawLines := strings.Split(body, "\n")
	idx := -1
	for i, rl := range rawLines {
		var l histLine
		if json.Unmarshal([]byte(rl), &l) == nil && l.UUID == uuid {
			idx = i
			break
		}
	}
	if idx < 0 {
		return 0, fmt.Errorf("checkpoint uuid %s not found in history", uuid)
	}
	kept := rawLines[:idx]
	out := strings.Join(kept, "\n")
	if len(kept) > 0 {
		out += "\n"
	}
	if err := os.WriteFile(path, []byte(out), 0o600); err != nil {
		return 0, err
	}
	return len(rawLines) - idx, nil
}

func scanFile(path string) []histLine {
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()
	var lines []histLine
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 1024*1024), 64*1024*1024)
	for sc.Scan() {
		var l histLine
		if err := json.Unmarshal(sc.Bytes(), &l); err == nil {
			lines = append(lines, l)
		}
	}
	return lines
}

// textOf extracts plain user text from a message.content payload.
// content may be a string or a list of typed blocks.
func textOf(raw json.RawMessage) string {
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		return s
	}
	var blocks []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if err := json.Unmarshal(raw, &blocks); err != nil {
		return ""
	}
	var parts []string
	for _, b := range blocks {
		if b.Type == "text" && b.Text != "" {
			parts = append(parts, b.Text)
		}
	}
	return strings.Join(parts, "\n")
}

// List returns on-disk claude sessions for cwd ("" lists every project),
// most recently modified first.
func List(cwd string) ([]*SessionInfo, error) {
	return ListIn(ClaudeProfile, cwd)
}

// ListIn is List for an arbitrary profile.
func ListIn(p Profile, cwd string) ([]*SessionInfo, error) {
	root := projectsDirIn(p)
	dirs := []string{}
	if cwd != "" {
		dirs = append(dirs, HistoryDirIn(p, cwd))
	} else {
		entries, err := os.ReadDir(root)
		if err != nil {
			return nil, err
		}
		for _, e := range entries {
			if e.IsDir() {
				dirs = append(dirs, filepath.Join(root, e.Name()))
			}
		}
	}

	var out []*SessionInfo
	for _, dir := range dirs {
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, e := range entries {
			if e.IsDir() || !strings.HasSuffix(e.Name(), ".jsonl") {
				continue
			}
			full := filepath.Join(dir, e.Name())
			fi, err := e.Info()
			if err != nil {
				continue
			}
			info := &SessionInfo{
				SessionID: strings.TrimSuffix(e.Name(), ".jsonl"),
				UpdatedAt: fi.ModTime(),
			}
			for _, l := range scanFile(full) {
				info.Lines++
				if l.Cwd != "" {
					info.Cwd = l.Cwd
				}
				if info.Title == "" && l.Type == "user" && !l.IsSidechain && !l.IsMeta {
					if t := strings.TrimSpace(textOf(l.Message.Content)); t != "" &&
						!strings.HasPrefix(t, "<") { // skip system-injected xml-ish messages
						info.Title = t
						if len(info.Title) > 80 {
							info.Title = info.Title[:80] + "…"
						}
					}
				}
			}
			if info.Title == "" {
				info.Title = "(empty)"
			}
			out = append(out, info)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].UpdatedAt.After(out[j].UpdatedAt) })
	return out, nil
}

// Convert transforms an on-disk claude history file into cc-webui events.
func Convert(cwd, sessionID string) ([]*store.Event, error) {
	return ConvertIn(ClaudeProfile, cwd, sessionID)
}

// IncrementalRead is one parsed chunk of a transcript, starting at the
// requested byte offset. Offset is always advanced to the end of the last
// COMPLETE line (a trailing half-written line is left for the next call);
// Reset is true when the requested offset could not be trusted (file shrank,
// rotated, or the offset was not on a line boundary) and the events are a
// full re-read from byte 0.
type IncrementalRead struct {
	Events []*store.Event
	Offset int64
	Lines  int
	Reset  bool
}

// ReadEventsFromIn parses complete transcript lines starting at offset. It is
// the incremental counterpart of ConvertIn: callers keep the previous Offset
// and only pay for bytes appended since. See IncrementalRead for the
// half-line and rotation semantics.
func ReadEventsFromIn(p Profile, cwd, sessionID string, offset int64) (IncrementalRead, error) {
	return readEventsFromPath(HistoryPathIn(p, cwd, sessionID), offset)
}

func readEventsFromPath(path string, offset int64) (IncrementalRead, error) {
	f, err := os.Open(path)
	if err != nil {
		return IncrementalRead{}, err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return IncrementalRead{}, err
	}
	reset := false
	if offset < 0 || offset > fi.Size() {
		offset, reset = 0, offset > 0
	} else if offset > 0 {
		// Never resync mid-line: a previous read could have been interrupted
		// or the file rewritten with a different length. Fall back to a full
		// parse instead of decoding a fragment as a line.
		var prev [1]byte
		if _, err := f.ReadAt(prev[:], offset-1); err != nil || prev[0] != '\n' {
			offset, reset = 0, true
		}
	}
	if _, err := f.Seek(offset, io.SeekStart); err != nil {
		return IncrementalRead{}, err
	}
	r := bufio.NewReaderSize(f, 1<<20)
	var events []*store.Event
	var consumed int64
	lines := 0
	for {
		line, readErr := r.ReadBytes('\n')
		complete := len(line) > 0 && line[len(line)-1] == '\n'
		if complete {
			consumed += int64(len(line))
			if trimmed := bytes.TrimSpace(line); len(trimmed) > 0 {
				var l histLine
				if json.Unmarshal(trimmed, &l) == nil {
					lines++
					events = appendLineEvents(events, &l)
				}
			}
		}
		if readErr != nil {
			if readErr == io.EOF {
				break
			}
			return IncrementalRead{Events: events, Offset: offset + consumed, Lines: lines, Reset: reset}, readErr
		}
		if !complete {
			break
		}
	}
	return IncrementalRead{Events: events, Offset: offset + consumed, Lines: lines, Reset: reset}, nil
}

// countToolUses decodes just the block types of a message.content payload.
// The result feeds store.EventStat so replay stats never re-decode the whole
// event.
func countToolUses(raw json.RawMessage) int {
	var blocks []struct {
		Type string `json:"type"`
	}
	if json.Unmarshal(raw, &blocks) != nil {
		return 0
	}
	n := 0
	for _, b := range blocks {
		if b.Type == "tool_use" {
			n++
		}
	}
	return n
}

// appendLineEvents converts one transcript line into canonical events. It is
// shared by the full and incremental readers so both paths stay byte-for-byte
// compatible.
func appendLineEvents(events []*store.Event, l *histLine) []*store.Event {
	if l.IsSidechain {
		return events
	}
	if l.IsMeta && !isPeerAttachment(*l) &&
		!(l.Type == "user" && l.Origin != nil && l.Origin.Kind == "peer") {
		// 跳过元数据行，但放行入站 peer 消息——否则别的会话发来的消息
		// 在回放里完全消失（transcript 是其唯一持久层）。忙时并入的
		// 消息落成 attachment 行（类型 queued_command），同样放行。
		return events
	}
	ts, _ := time.Parse(time.RFC3339Nano, l.Timestamp)
	switch l.Type {
	case "user":
		if l.Origin != nil && l.Origin.Kind == "peer" {
			// 入站 peer 消息：作为 stream 事件透传 origin，前端用
			// origin.body 渲染专用气泡（不落盘成 cc-webui 的 user 事件）。
			events = append(events, &store.Event{
				Ts:   ts,
				Kind: "stream",
				Data: peerStreamEvent(l.UUID, l.Origin, l.Message.Content),
				Stat: &store.EventStat{Type: "user"},
			})
			return events
		}
		if t := strings.TrimSpace(textOf(l.Message.Content)); t != "" {
			// 跳过系统注入/控制类消息，它们不是真实用户输入：
			// xml-ish 注入（<task-notification> 等）和中断标记。
			if strings.HasPrefix(t, "<") || strings.HasPrefix(t, "[Request interrupted by user") {
				return events
			}
			data, _ := json.Marshal(map[string]string{"text": t})
			events = append(events, &store.Event{Ts: ts, Kind: "user", Data: data})
		} else if len(l.Message.Content) > 0 {
			// tool_result message: forward as a stream event for rendering.
			data, _ := json.Marshal(map[string]any{
				"type":    "user",
				"message": map[string]any{"role": "user", "content": l.Message.Content},
			})
			events = append(events, &store.Event{
				Ts: ts, Kind: "stream", Data: data,
				Stat: &store.EventStat{Type: "user"},
			})
		}
	case "attachment":
		// 忙时并入的 peer 消息：CLI 在正在跑的这一轮里把它折进来，写的是
		// attachment 行而不是 user 行。转成与空闲时同形的 stream 事件，
		// 回放里也画成「⇢ 来自 xxx」气泡。
		if isPeerAttachment(*l) {
			events = append(events, &store.Event{
				Ts:   ts,
				Kind: "stream",
				Data: peerStreamEvent(l.UUID, l.Attachment.Origin, l.Attachment.Prompt),
				Stat: &store.EventStat{Type: "user"},
			})
		}
	case "assistant":
		// Forward id/model/usage so history replay carries per-step token
		// counts and split lines (thinking/tool_use blocks of one API step
		// share a message id) can be merged by the trajectory projection.
		msg := map[string]any{"role": "assistant", "content": l.Message.Content}
		if l.Message.ID != "" {
			msg["id"] = l.Message.ID
		}
		if l.Message.Model != "" {
			msg["model"] = l.Message.Model
		}
		if len(l.Message.Usage) > 0 {
			var usage any
			if json.Unmarshal(l.Message.Usage, &usage) == nil {
				msg["usage"] = usage
			}
		}
		data, _ := json.Marshal(map[string]any{
			"type":    "assistant",
			"message": msg,
		})
		events = append(events, &store.Event{
			Ts: ts, Kind: "stream", Data: data,
			Stat: &store.EventStat{Type: "assistant", ToolUses: countToolUses(l.Message.Content)},
		})
	}
	return events
}

// ConvertIn is Convert for an arbitrary profile. Qoder's transcripts carry a
// few extra bookkeeping line types (runtime-config, active-leaf, last-prompt,
// workspace-directories) that carry no message content and fall through the
// type switch untouched, so the same conversion applies verbatim.
func ConvertIn(p Profile, cwd, sessionID string) ([]*store.Event, error) {
	res, err := ReadEventsFromIn(p, cwd, sessionID, 0)
	if err != nil {
		return nil, os.ErrNotExist
	}
	if res.Lines == 0 {
		return nil, os.ErrNotExist
	}
	return res.Events, nil
}

// RenameSession appends a custom-title entry to the session's transcript —
// the Go port of the Agent SDK's rename_session(). The CLI reads the LAST
// custom-title from the file tail, so repeated calls are safe and the most
// recent wins. The title doubles as the session's peer-messaging address:
// a live process registers it in ~/.claude/sessions/<pid>.json at startup.
//
// Note: a running process absorbs the appended title into its cached metadata
// (the CLI tail-scans before re-appending), but its registry name is written
// at process start — callers renaming a live session should restart it for
// the new address to take effect.
func RenameSession(cwd, sessionID, title string) error {
	return RenameSessionIn(ClaudeProfile, cwd, sessionID, title)
}

// RenameSessionIn is RenameSession for an arbitrary profile. Qoder's transcript
// honours the same trailing custom-title line, which is also how its TUI names
// a session.
func RenameSessionIn(p Profile, cwd, sessionID, title string) error {
	title = strings.TrimSpace(title)
	if title == "" {
		return fmt.Errorf("title must be non-empty")
	}
	line, err := json.Marshal(map[string]string{
		"type":        "custom-title",
		"customTitle": title,
		"sessionId":   sessionID,
	})
	if err != nil {
		return err
	}
	f, err := os.OpenFile(HistoryPathIn(p, cwd, sessionID), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	_, err = f.Write(append(line, '\n'))
	return err
}

// MoveSession relocates a session's on-disk claude transcript (main jsonl
// plus the per-session dir holding subagent transcripts) from one project
// slug to another — used when the workspace directory is migrated/renamed so
// the conversation can be --resume'd and replayed from the new path. Returns
// moved=true when anything was relocated. It is a no-op (false, nil) when the
// source has nothing on disk (e.g. a session whose transcript lives on
// another machine) or the slugs are identical, and fails without touching
// anything when the destination already holds the same session.
func MoveSession(cwdFrom, cwdTo, sessionID string) (bool, error) {
	return MoveSessionIn(ClaudeProfile, cwdFrom, cwdTo, sessionID)
}

// MoveSessionIn is MoveSession for an arbitrary profile. Qoder stores its
// transcripts in the same per-slug layout, so relocating a session's workspace
// moves them the same way and --resume keeps working from the new path.
func MoveSessionIn(p Profile, cwdFrom, cwdTo, sessionID string) (bool, error) {
	if sessionID == "" || cwdFrom == cwdTo {
		return false, nil
	}
	srcDir := HistoryDirIn(p, cwdFrom)
	dstDir := HistoryDirIn(p, cwdTo)
	if srcDir == dstDir {
		return false, nil
	}
	srcMain := filepath.Join(srcDir, sessionID+".jsonl")
	dstMain := filepath.Join(dstDir, sessionID+".jsonl")
	srcSession := filepath.Join(srcDir, sessionID)
	dstSession := filepath.Join(dstDir, sessionID)

	if fi, err := os.Stat(dstMain); err == nil && !fi.IsDir() {
		return false, fmt.Errorf("目标 transcript 已存在：%s", dstMain)
	} else if err != nil && !os.IsNotExist(err) {
		return false, err
	}
	haveMain := pathExists(srcMain)
	haveDir := pathIsDir(srcSession)
	if !haveMain && !haveDir {
		return false, nil // nothing on disk to move
	}
	if err := os.MkdirAll(dstDir, 0o755); err != nil {
		return false, err
	}
	// Move the per-session dir (subagents etc.) first, then the main jsonl —
	// the jsonl rename is the commit point; on failure the dir move rolls back.
	if haveDir {
		if err := os.Rename(srcSession, dstSession); err != nil {
			return false, fmt.Errorf("迁移子代理 transcript：%w", err)
		}
	}
	if haveMain {
		if err := os.Rename(srcMain, dstMain); err != nil {
			if haveDir {
				_ = os.Rename(dstSession, srcSession)
			}
			return false, fmt.Errorf("迁移主 transcript：%w", err)
		}
	}
	return true, nil
}

func pathExists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}

func pathIsDir(p string) bool {
	fi, err := os.Stat(p)
	return err == nil && fi.IsDir()
}

// RegistryEntry is one live-session record from ~/.claude/sessions/<pid>.json.
// The CLI writes it at process start (and refreshes status); Name is the
// peer-messaging address other sessions use in SendMessage.
type RegistryEntry struct {
	Pid        int    `json:"pid"`
	SessionID  string `json:"sessionId"`
	Name       string `json:"name"`
	NameSource string `json:"nameSource"` // "derived" = auto from cwd; absent = custom title
	Status     string `json:"status"`     // idle | busy | waiting
}

// ReadRegistryEntry returns the live-session registry entry for pid, or nil
// when the file is absent/unparseable (process not registered — e.g. old CLI
// without peerProtocol, or not fully started yet). Tries multiple home roots
// in case $HOME differs between cc-webui and the CLI process (e.g. systemd
// daemon, container with a clean env).
func ReadRegistryEntry(pid int) *RegistryEntry {
	home, herr := os.UserHomeDir()
	// 诊断：每个 PID 首次查询时把候选路径打到日志（高频路径会节流）。
	logOnceForPid(pid, home, herr)
	for _, root := range registryRoots(home) {
		raw, err := os.ReadFile(filepath.Join(root, ".claude", "sessions", fmt.Sprintf("%d.json", pid)))
		if err != nil {
			continue
		}
		var e RegistryEntry
		if json.Unmarshal(raw, &e) != nil || e.Pid == 0 {
			continue
		}
		return &e
	}
	return nil
}

// ReadRegistryForSession returns the live-session registry entry whose
// sessionId matches, or nil. Launcher-style CLIs (e.g. baidu ducc) fork the
// real claude as a child process, so the registry file is named after the
// child's pid, not the pid the host spawned — a sessionId scan finds it where
// ReadRegistryEntry(pid) can't.
func ReadRegistryForSession(sessionID string) *RegistryEntry {
	if sessionID == "" {
		return nil
	}
	home, _ := os.UserHomeDir()
	for _, root := range registryRoots(home) {
		dir := filepath.Join(root, ".claude", "sessions")
		names, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, de := range names {
			if de.IsDir() || !strings.HasSuffix(de.Name(), ".json") {
				continue
			}
			raw, err := os.ReadFile(filepath.Join(dir, de.Name()))
			if err != nil {
				continue
			}
			var e RegistryEntry
			if json.Unmarshal(raw, &e) != nil || e.Pid == 0 {
				continue
			}
			if e.SessionID == sessionID {
				return &e
			}
		}
	}
	return nil
}

// registryRoots returns candidate HOME directories in priority order:
//   - $HOME if set (CLI usually inherits this)
//   - os.UserHomeDir() (Go's fallback via /etc/passwd)
//   - common hardcoded paths for daemon/container setups
func registryRoots(primary string) []string {
	seen := map[string]bool{}
	out := []string{}
	add := func(p string) {
		if p == "" || seen[p] {
			return
		}
		seen[p] = true
		out = append(out, p)
	}
	if v := os.Getenv("HOME"); v != "" {
		add(v)
	}
	add(primary)
	if u, err := user.Current(); err == nil {
		add(u.HomeDir)
	}
	add("/home")
	// /home 下真正的 username 还得遍历；这里只在 /home/<user>/.claude 直接存在时尝试。
	if entries, err := os.ReadDir("/home"); err == nil {
		for _, e := range entries {
			if !e.IsDir() {
				continue
			}
			add(filepath.Join("/home", e.Name()))
		}
	}
	return out
}

var (
	regLogMu      sync.Mutex
	regLogSeenPid = map[int]bool{}
)

func logOnceForPid(pid int, home string, herr error) {
	regLogMu.Lock()
	defer regLogMu.Unlock()
	if regLogSeenPid[pid] {
		return
	}
	regLogSeenPid[pid] = true
	if herr != nil {
		log.Printf("registry: pid=%d os.UserHomeDir error: %v; HOME=%q", pid, herr, os.Getenv("HOME"))
		return
	}
	log.Printf("registry: pid=%d scanning roots: HOME=%q UserHomeDir=%q", pid, os.Getenv("HOME"), home)
}
