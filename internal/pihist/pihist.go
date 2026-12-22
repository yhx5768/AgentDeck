// Package pihist adapts Pi (`@earendil-works/pi-coding-agent`) to AgentDeck.
//
// Pi has two surfaces AgentDeck drives:
//
//   - Live: `pi --mode json --provider <p> --model <m> --thinking <t>
//     --session-id <id>` reads the user prompt from stdin and writes a JSONL
//     event stream to stdout (session header, agent/turn/message events,
//     assistant `message_update` deltas, `tool_execution_*` events, and
//     `agent_settled`). The prompt is piped on stdin so long messages and
//     uploaded-file mentions never hit argv limits.
//   - Replay: Pi stores each session as plain JSONL under
//     `<agent-dir>/sessions/<cwd-slug>/<timestamp>_<session-id>.jsonl`
//     (`<agent-dir>` is `$PI_CODING_AGENT_DIR` or `~/.pi/agent`). Entries form
//     a tree via `id`/`parentId`; the last entry is the active leaf.
//
// Both paths map onto the canonical cc-webui stream shapes (assistant text /
// thinking / tool_use blocks, user tool_result blocks), so live and reloaded
// views look alike. Pi reports `reasoning` as a subset of `output`; usage is
// normalized into the snake_case fields statsagg reads, splitting reasoning
// out of output so totals stay exact.
package pihist

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"
)

// Engine is the engine kind recorded in stats and reported to the UI.
const Engine = "pi"

// ThinkingLevels are the reasoning levels Pi's `--thinking` flag accepts
// (in order). Pi clamps unsupported levels for a model; the model catalog
// exposes them as selectable efforts for reasoning-capable models.
var ThinkingLevels = []string{"off", "minimal", "low", "medium", "high", "xhigh", "max"}

// ValidEffort reports whether s is one of Pi's thinking levels.
func ValidEffort(s string) bool {
	for _, e := range ThinkingLevels {
		if s == e {
			return true
		}
	}
	return false
}

// ToolTx tracks one live run's tool calls so the frontend sees exactly one
// tool_use and one tool_result per call id. Single-goroutine use only, like
// the other engine ToolTx implementations.
type ToolTx struct {
	assistantSent map[string]bool
	resultSent    map[string]bool
	runID         string
	msgSeq        int
	streamSeq     int
	streamID      string
}

// NewToolTx returns an empty tracker.
func NewToolTx() *ToolTx {
	return &ToolTx{
		assistantSent: map[string]bool{},
		resultSent:    map[string]bool{},
		runID:         fmt.Sprintf("%x", time.Now().UnixNano()),
	}
}

// beginStream starts a new live assistant-message stream id. It is shared by
// message_start and the complete blocks emitted at message_end, so the
// frontend can replace the exact live block in place instead of guessing by
// kind/order (contentIndex alone repeats across messages).
func (tx *ToolTx) beginStream() string {
	tx.streamSeq++
	tx.streamID = fmt.Sprintf("%s-s%d", tx.runID, tx.streamSeq)
	return tx.streamID
}

func (tx *ToolTx) messageID() string {
	tx.msgSeq++
	return fmt.Sprintf("pi-%s-%d", tx.runID, tx.msgSeq)
}

// rawBlock is a content block in a Pi message (both live JSON and transcript
// JSONL use the same shape).
type rawBlock struct {
	Type      string          `json:"type"`
	ID        string          `json:"id"`
	Name      string          `json:"name"`
	Arguments json.RawMessage `json:"arguments"`
	Text      string          `json:"text"`
	Thinking  string          `json:"thinking"`
}

// WireMessage is one Pi message object inside `message_start`/`message_end`
// live events or a transcript entry.
type WireMessage struct {
	Role         string          `json:"role"`
	Content      json.RawMessage `json:"content"`
	API          string          `json:"api"`
	Provider     string          `json:"provider"`
	Model        string          `json:"model"`
	Usage        map[string]any  `json:"usage"`
	StopReason   string          `json:"stopReason"`
	ErrorMessage string          `json:"errorMessage"`
	ResponseID   string          `json:"responseId"`
	Timestamp    int64           `json:"timestamp"`
	ToolCallID   string          `json:"toolCallId"`
	ToolName     string          `json:"toolName"`
	IsError      bool            `json:"isError"`
}

// Blocks decodes content as an array of content blocks. String content (plain
// user messages) returns nil.
func (m *WireMessage) Blocks() []rawBlock {
	if m == nil || len(m.Content) == 0 {
		return nil
	}
	var blocks []rawBlock
	if json.Unmarshal(m.Content, &blocks) != nil {
		return nil
	}
	return blocks
}

// Text returns the text content of a user/toolResult message (string content
// or the text blocks of an array).
func (m *WireMessage) Text() string {
	if m == nil || len(m.Content) == 0 {
		return ""
	}
	var s string
	if json.Unmarshal(m.Content, &s) == nil {
		return s
	}
	var blocks []rawBlock
	if json.Unmarshal(m.Content, &blocks) != nil {
		return ""
	}
	var parts []string
	for _, b := range blocks {
		if (b.Type == "text" || b.Type == "") && b.Text != "" {
			parts = append(parts, b.Text)
		}
	}
	return strings.Join(parts, "")
}

// ParseArguments decodes a toolCall's arguments object. Invalid JSON falls
// back to a printable wrapper rather than dropping the data.
func ParseArguments(raw json.RawMessage) map[string]any {
	if len(raw) == 0 || string(raw) == "null" {
		return nil
	}
	var m map[string]any
	if json.Unmarshal(raw, &m) == nil && m != nil {
		return m
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return map[string]any{"arguments": s}
	}
	var v any
	if json.Unmarshal(raw, &v) == nil && v != nil {
		return map[string]any{"arguments": v}
	}
	return nil
}

// AssistantMessageEvent is the nested `assistantMessageEvent` payload of one
// Pi `message_update` JSON line. Only the delta fields AgentDeck streams are
// modelled; end events carry their complete content in the later message_end.
type AssistantMessageEvent struct {
	Type         string `json:"type"`
	ContentIndex int    `json:"contentIndex"`
	Delta        string `json:"delta"`
	ID           string `json:"id"`
	ToolName     string `json:"toolName"`
}

// LiveEvent is one decoded `pi --mode json` stdout line.
type LiveEvent struct {
	Type         string
	TS           time.Time
	SessionID    string
	Cwd          string
	Message      *WireMessage
	Update       *AssistantMessageEvent
	ToolCallID   string
	ToolName     string
	Args         map[string]any
	Result       json.RawMessage
	Partial      json.RawMessage
	IsError      bool
	Success      *bool
	Aborted      *bool
	WillRetry    *bool
	Attempt      int
	MaxAttempts  int
	DelayMs      int
	Reason       string
	FinalError   string
	AutoRetryErr string
}

// ParseLive decodes one JSONL stdout line. ok is false for blank or
// unparsable lines (wrappers may print a banner on stdout).
func ParseLive(line []byte) (LiveEvent, bool) {
	if len(strings.TrimSpace(string(line))) == 0 {
		return LiveEvent{}, false
	}
	var obj struct {
		Type         string                 `json:"type"`
		ID           string                 `json:"id"`
		Cwd          string                 `json:"cwd"`
		Message      json.RawMessage        `json:"message"`
		ToolCallID   string                 `json:"toolCallId"`
		ToolName     string                 `json:"toolName"`
		Args         map[string]any         `json:"args"`
		Result       json.RawMessage        `json:"result"`
		Partial      json.RawMessage        `json:"partialResult"`
		IsError      bool                   `json:"isError"`
		Success      *bool                  `json:"success"`
		Aborted      *bool                  `json:"aborted"`
		WillRetry    *bool                  `json:"willRetry"`
		Attempt      int                    `json:"attempt"`
		MaxAttempts  int                    `json:"maxAttempts"`
		DelayMs      int                    `json:"delayMs"`
		Reason       string                 `json:"reason"`
		FinalError   string                 `json:"finalError"`
		AutoRetryErr string                 `json:"errorMessage"`
		AssistantEv  *AssistantMessageEvent `json:"assistantMessageEvent"`
	}
	if err := json.Unmarshal(line, &obj); err != nil || obj.Type == "" {
		return LiveEvent{}, false
	}
	ev := LiveEvent{
		Type:         obj.Type,
		TS:           time.Now(),
		SessionID:    obj.ID,
		Cwd:          obj.Cwd,
		ToolCallID:   obj.ToolCallID,
		ToolName:     obj.ToolName,
		Args:         obj.Args,
		Result:       obj.Result,
		Partial:      obj.Partial,
		IsError:      obj.IsError,
		Success:      obj.Success,
		Aborted:      obj.Aborted,
		WillRetry:    obj.WillRetry,
		Attempt:      obj.Attempt,
		MaxAttempts:  obj.MaxAttempts,
		DelayMs:      obj.DelayMs,
		Reason:       obj.Reason,
		FinalError:   obj.FinalError,
		AutoRetryErr: obj.AutoRetryErr,
		Update:       obj.AssistantEv,
	}
	if len(obj.Message) > 0 && string(obj.Message) != "null" {
		var m WireMessage
		if json.Unmarshal(obj.Message, &m) == nil {
			ev.Message = &m
		}
	}
	return ev, true
}

// SessionIDOf returns the session id carried by the opening `session` line.
func (e LiveEvent) SessionIDOf() string {
	if e.Type == "session" {
		return e.SessionID
	}
	return ""
}

// ErrorMessage returns the fatal error text carried by an event, or "". Pi
// exits 0 even after exhausting retries, so this is the only reliable error
// signal for a failed model turn.
func (e LiveEvent) ErrorMessage() string {
	switch e.Type {
	case "message_end":
		if e.Message != nil && e.Message.Role == "assistant" && e.Message.StopReason == "error" {
			if msg := strings.TrimSpace(e.Message.ErrorMessage); msg != "" {
				return msg
			}
			return "pi model request failed"
		}
	case "turn_end":
		if e.Message != nil && e.Message.Role == "assistant" && e.Message.StopReason == "error" {
			if msg := strings.TrimSpace(e.Message.ErrorMessage); msg != "" {
				return msg
			}
			return "pi model request failed"
		}
	case "auto_retry_end":
		if e.Success != nil && !*e.Success {
			if msg := strings.TrimSpace(e.FinalError); msg != "" {
				return msg
			}
			if msg := strings.TrimSpace(e.AutoRetryErr); msg != "" {
				return msg
			}
			return "pi request failed after retries"
		}
	case "agent_settled":
		if e.Aborted != nil && *e.Aborted {
			return "pi turn aborted"
		}
	}
	return ""
}

// AssistantFinished reports whether this event is a completed assistant
// message, and whether it succeeded (as opposed to ending in an error or
// abort). The runner uses this to clear a stale error once a retry succeeds.
func (e LiveEvent) AssistantFinished() (finished, ok bool) {
	if e.Type != "message_end" || e.Message == nil || e.Message.Role != "assistant" {
		return false, false
	}
	if e.Message.StopReason == "error" || e.Message.StopReason == "aborted" {
		return true, false
	}
	return true, true
}

// Adapt converts one live event into canonical / streaming payloads.
// message_start/update produce transient stream payloads (pi_stream_start,
// pi_text_delta, pi_thinking_delta); message_end produces the durable
// canonical assistant blocks plus a pi_stream_complete carrier; failed or
// aborted assistant messages emit pi_stream_discard so an auto-retry never
// leaves stale partial text on screen.
func (e LiveEvent) Adapt(tx *ToolTx) []any {
	switch e.Type {
	case "message_start":
		if tx != nil && e.Message != nil && e.Message.Role == "assistant" {
			return []any{map[string]any{"type": "pi_stream_start", "streamID": tx.beginStream()}}
		}
		return nil
	case "message_update":
		if tx == nil {
			return nil
		}
		return e.adaptUpdate(tx)
	case "message_end":
		if e.Message == nil {
			return nil
		}
		switch e.Message.Role {
		case "assistant":
			if e.Message.StopReason == "error" || e.Message.StopReason == "aborted" {
				if tx != nil && tx.streamID != "" {
					id := tx.streamID
					tx.streamID = ""
					return []any{map[string]any{"type": "pi_stream_discard", "streamID": id}}
				}
				return nil
			}
			return e.adaptAssistant(tx)
		case "toolResult":
			return e.adaptFallbackToolResult(tx)
		}
	case "tool_execution_update":
		if strings.TrimSpace(e.ToolCallID) == "" {
			return nil
		}
		if text := ToolResultText(e.Partial); text != "" {
			return []any{map[string]any{
				"type": "pi_tool_progress", "toolCallId": e.ToolCallID, "toolName": e.ToolName, "output": text,
			}}
		}
	case "tool_execution_end":
		return e.adaptToolEnd(tx)
	case "auto_retry_start":
		return []any{map[string]any{
			"type": "pi_retry_start", "scope": "turn", "attempt": e.Attempt,
			"maxAttempts": e.MaxAttempts, "delayMs": e.DelayMs, "errorMessage": e.AutoRetryErr,
		}}
	case "auto_retry_end":
		return []any{map[string]any{
			"type": "pi_retry_end", "success": e.Success != nil && *e.Success,
			"attempt": e.Attempt, "finalError": e.FinalError,
		}}
	case "summarization_retry_scheduled":
		return []any{map[string]any{
			"type": "pi_retry_start", "scope": "summary", "attempt": e.Attempt,
			"maxAttempts": e.MaxAttempts, "delayMs": e.DelayMs, "errorMessage": e.AutoRetryErr,
		}}
	case "compaction_start":
		return []any{map[string]any{"type": "pi_compaction_start", "reason": e.Reason}}
	case "compaction_end":
		ok := false
		summary := ""
		tokensBefore := 0
		if len(e.Result) > 0 && string(e.Result) != "null" {
			var res struct {
				Summary      string `json:"summary"`
				TokensBefore int    `json:"tokensBefore"`
			}
			if json.Unmarshal(e.Result, &res) == nil && strings.TrimSpace(res.Summary) != "" {
				ok = true
				summary = res.Summary
				tokensBefore = res.TokensBefore
			}
		}
		out := []any{map[string]any{
			"type": "pi_compaction_end", "reason": e.Reason, "ok": ok,
			"aborted":      e.Aborted != nil && *e.Aborted,
			"willRetry":    e.WillRetry != nil && *e.WillRetry,
			"errorMessage": e.AutoRetryErr,
		}}
		if ok {
			out = append(out, map[string]any{
				"type": "pi_summary", "subtype": "compaction", "reason": e.Reason,
				"summary": summary, "tokensBefore": tokensBefore,
			})
		}
		return out
	}
	return nil
}

// adaptUpdate translates one Pi `message_update` delta into a transient stream
// payload. Text/thinking deltas stream their content; toolcall_start/delta
// forward a lightweight pending tool-call card (raw argument preview) that the
// later canonical tool_use block replaces in place. A missing message_start is
// tolerated by minting a stream id here so wrappers that omit the header still
// stream.
func (e LiveEvent) adaptUpdate(tx *ToolTx) []any {
	ae := e.Update
	if ae == nil {
		return nil
	}
	var payload map[string]any
	switch ae.Type {
	case "text_delta":
		if ae.Delta == "" {
			return nil
		}
		payload = map[string]any{"type": "pi_text_delta", "index": ae.ContentIndex, "delta": ae.Delta}
	case "thinking_delta":
		if ae.Delta == "" {
			return nil
		}
		payload = map[string]any{"type": "pi_thinking_delta", "index": ae.ContentIndex, "delta": ae.Delta}
	case "toolcall_start":
		if ae.ID == "" && ae.ToolName == "" {
			return nil
		}
		payload = map[string]any{"type": "pi_tool_prepare", "index": ae.ContentIndex, "id": ae.ID, "name": ae.ToolName}
	case "toolcall_delta":
		if ae.Delta == "" {
			return nil
		}
		payload = map[string]any{"type": "pi_tool_prepare_delta", "index": ae.ContentIndex, "delta": ae.Delta}
	default:
		return nil
	}
	var out []any
	if tx.streamID == "" {
		out = append(out, map[string]any{"type": "pi_stream_start", "streamID": tx.beginStream()})
	}
	payload["streamID"] = tx.streamID
	return append(out, payload)
}

// adaptAssistant emits one canonical assistant event per content block. The
// first emitted event carries the step usage; a message with no displayable
// blocks still emits a usage-only event so token accounting works.
func (e LiveEvent) adaptAssistant(tx *ToolTx) []any {
	msg := e.Message
	msgID := strings.TrimSpace(msg.ResponseID)
	if msgID == "" {
		msgID = tx.messageID()
	}
	streamID := ""
	if tx != nil {
		streamID = tx.streamID
		tx.streamID = ""
	}
	usage := NormalizeUsage(msg.Usage)
	blocks := msg.Blocks()
	var out []any
	usageUsed := len(usage) == 0
	for i, b := range blocks {
		var block map[string]any
		switch b.Type {
		case "text":
			if strings.TrimSpace(b.Text) == "" {
				continue
			}
			block = map[string]any{"type": "text", "id": fmt.Sprintf("%s-text-%d", msgID, i), "text": b.Text}
			if streamID != "" {
				block["pi_stream_id"] = streamID
				block["pi_index"] = i
			}
		case "thinking":
			text := b.Thinking
			if text == "" {
				text = b.Text
			}
			if strings.TrimSpace(text) == "" {
				continue
			}
			block = map[string]any{"type": "thinking", "id": fmt.Sprintf("%s-thinking-%d", msgID, i), "thinking": text}
			if streamID != "" {
				block["pi_stream_id"] = streamID
				block["pi_index"] = i
			}
		case "toolCall":
			callID := strings.TrimSpace(b.ID)
			if callID == "" {
				callID = fmt.Sprintf("%s-tool-%d", msgID, i)
			}
			if tx.assistantSent[callID] {
				continue
			}
			tx.assistantSent[callID] = true
			block = map[string]any{"type": "tool_use", "id": callID}
			if b.Name != "" {
				block["name"] = b.Name
			}
			if input := ParseArguments(b.Arguments); len(input) > 0 {
				block["input"] = input
			}
			if streamID != "" {
				block["pi_stream_id"] = streamID
				block["pi_index"] = i
			}
		default:
			continue
		}
		var u map[string]any
		if !usageUsed {
			u = usage
			usageUsed = true
		}
		out = append(out, AssistantEvent(msgID, e.TS, block, u, msg.Model))
	}
	if !usageUsed {
		out = append(out, usageOnlyEvent(msgID, usage, msg.Model, e.TS))
	}
	if streamID != "" {
		out = append(out, map[string]any{"type": "pi_stream_complete", "streamID": streamID})
	}
	return out
}

// adaptToolEnd emits the canonical tool_result user block for a completed
// tool execution. It also emits a tool_use block if the assistant message_end
// was somehow skipped, so the result never becomes an orphan card.
func (e LiveEvent) adaptToolEnd(tx *ToolTx) []any {
	callID := strings.TrimSpace(e.ToolCallID)
	if callID == "" || tx.resultSent[callID] {
		return nil
	}
	var out []any
	if !tx.assistantSent[callID] {
		tx.assistantSent[callID] = true
		block := map[string]any{"type": "tool_use", "id": callID}
		if e.ToolName != "" {
			block["name"] = e.ToolName
		}
		if len(e.Args) > 0 {
			block["input"] = e.Args
		}
		out = append(out, AssistantEvent(callID, e.TS, block, nil, ""))
	}
	tx.resultSent[callID] = true
	text := ToolResultText(e.Result)
	if text == "" && e.IsError {
		text = "tool failed"
	}
	out = append(out, ToolResultEvent(callID, text, e.IsError, e.TS))
	return out
}

// adaptFallbackToolResult covers a toolResult message_end when no
// tool_execution_end line was seen for it.
func (e LiveEvent) adaptFallbackToolResult(tx *ToolTx) []any {
	msg := e.Message
	callID := strings.TrimSpace(msg.ToolCallID)
	if callID == "" || tx.resultSent[callID] {
		return nil
	}
	tx.resultSent[callID] = true
	var out []any
	if !tx.assistantSent[callID] {
		tx.assistantSent[callID] = true
		name := msg.ToolName
		if name == "" {
			name = "tool"
		}
		out = append(out, AssistantEvent(callID, e.TS, map[string]any{
			"type": "tool_use", "id": callID, "name": name,
		}, nil, ""))
	}
	text := msg.Text()
	if text == "" && msg.IsError {
		text = "tool failed"
	}
	out = append(out, ToolResultEvent(callID, text, msg.IsError, e.TS))
	return out
}

// ToolResultText extracts display text from a Pi tool result payload. The live
// shape is `{content:[{type:"text",text:"..."}], ...}`; wrappers may also hand
// us a bare string.
func ToolResultText(raw json.RawMessage) string {
	if len(raw) == 0 || string(raw) == "null" {
		return ""
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	var obj struct {
		Content []rawBlock `json:"content"`
		Text    string     `json:"text"`
		Output  string     `json:"output"`
	}
	if json.Unmarshal(raw, &obj) == nil {
		var parts []string
		for _, b := range obj.Content {
			if b.Text != "" {
				parts = append(parts, b.Text)
			}
		}
		if len(parts) > 0 {
			return strings.Join(parts, "")
		}
		if obj.Text != "" {
			return obj.Text
		}
		if obj.Output != "" {
			return obj.Output
		}
	}
	return ""
}

// AssistantEvent builds the canonical assistant stream frame shared by the
// live and replay paths.
func AssistantEvent(messageID string, ts time.Time, block map[string]any, usage map[string]any, model string) map[string]any {
	msg := map[string]any{"role": "assistant", "content": []any{block}}
	if messageID != "" {
		msg["id"] = messageID
	}
	if len(usage) > 0 {
		msg["usage"] = usage
	}
	if model != "" {
		msg["model"] = model
	}
	return map[string]any{"type": "assistant", "message": msg, "_ts": ts.UnixMilli()}
}

func usageOnlyEvent(messageID string, usage map[string]any, model string, ts time.Time) map[string]any {
	msg := map[string]any{"role": "assistant", "content": []any{}}
	if messageID != "" {
		msg["id"] = messageID
	}
	if len(usage) > 0 {
		msg["usage"] = usage
	}
	if model != "" {
		msg["model"] = model
	}
	return map[string]any{"type": "assistant", "message": msg, "_ts": ts.UnixMilli()}
}

// ToolResultEvent builds the canonical tool_result user stream frame.
func ToolResultEvent(callID, output string, isError bool, ts time.Time) map[string]any {
	content := []any{}
	if output != "" {
		content = append(content, map[string]any{"type": "text", "text": output})
	}
	block := map[string]any{"type": "tool_result", "tool_use_id": callID, "content": content}
	if isError {
		block["is_error"] = true
	}
	return map[string]any{
		"type": "user",
		"message": map[string]any{
			"role":    "user",
			"content": []any{block},
		},
		"_ts": ts.UnixMilli(),
	}
}

// NormalizeUsage maps Pi's camelCase token counters onto the snake_case shape
// every engine emits. Pi's `reasoning` is a subset of `output` (totalTokens =
// input + output + cacheRead + cacheWrite), so reasoning is split out of
// output to keep statsagg's sum equal to Pi's own total.
func NormalizeUsage(u map[string]any) map[string]any {
	if len(u) == 0 {
		return nil
	}
	input := int64Of(u["input"])
	output := int64Of(u["output"])
	reasoning := int64Of(u["reasoning"])
	if reasoning > output {
		reasoning = output
	}
	out := map[string]any{
		"input_tokens":                input,
		"output_tokens":               output - reasoning,
		"reasoning_tokens":            reasoning,
		"cache_read_input_tokens":     int64Of(u["cacheRead"]),
		"cache_creation_input_tokens": int64Of(u["cacheWrite"]),
	}
	return out
}

func int64Of(v any) int64 {
	switch n := v.(type) {
	case int:
		return int64(n)
	case int64:
		return n
	case int32:
		return int64(n)
	case float64:
		return int64(n)
	case float32:
		return int64(n)
	case json.Number:
		i, _ := n.Int64()
		return i
	}
	return 0
}
