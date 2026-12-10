// Package dshhist adapts DeepSeek Harness (`dsh`) to cc-webui.
//
// dsh has two surfaces cc-webui can drive. This package serves the one the
// runner uses: `dsh --profile headless --json`, which answers one task per
// process and prints newline-delimited run events on stdout:
//
//	{"type":"session","sessionId":"session-…","cwd":"…"}
//	{"type":"status","phase":"turn_start"|"step_start"|"step_end","turn":1,"step":1,"usage":{…}}
//	{"type":"thinking","text":"…"}
//	{"type":"text","text":"…"}
//	{"type":"tool_call","callId":"…","tool":"bash","input":{…}}
//	{"type":"tool_result","callId":"…","status":"completed"|"error","result":"…"}
//	{"type":"status","phase":"turn_end","turn":1,"reason":{"kind":"completed"}}
//	{"type":"final","sessionId":"…","reason":{…},"text":"…"}
//	{"type":"error","message":"…"}
//
// The replay path reads the CLI's own session log under
// `$DSH_HOME/sessions/<cwd-slug>/<session-id>/session[.vN].jsonl.zstd`, a
// zstd-compressed JSONL stream whose event vocabulary mirrors the live one
// (user/message, assistant/message, tool/call, tool/result, step/end,
// turn/end, session/title). Both paths are mapped onto the canonical
// cc-webui event shapes, so a reloaded page looks like the live run.
//
// dsh has no token-level streaming: assistant text arrives once per committed
// message (one model step), exactly like mcode and codex.
package dshhist

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"
)

// Engine is the engine kind recorded in stats and reported to the UI.
const Engine = "dsh"

// ToolTx tracks one run's tool calls so the frontend sees exactly one
// tool_use and one tool_result per call id. Single-goroutine use only, like
// codexhist.ToolTx and mcodehist.ToolTx.
type ToolTx struct {
	assistantSent map[string]bool
	resultSent    map[string]bool
	runID         string
	seq           int
}

// NewToolTx returns an empty tracker.
func NewToolTx() *ToolTx {
	return &ToolTx{
		assistantSent: map[string]bool{},
		resultSent:    map[string]bool{},
		runID:         fmt.Sprintf("%x", time.Now().UnixNano()),
	}
}

// LiveEvent is one decoded `dsh --profile headless --json` stdout line.
type LiveEvent struct {
	Type      string
	SessionID string
	Cwd       string
	Phase     string
	Turn      int
	Step      int
	Text      string
	CallID    string
	Tool      string
	Input     map[string]any
	Status    string
	Result    string
	ErrMsg    string
	Usage     map[string]any
	Reason    map[string]any
	TS        time.Time
}

// ParseLive decodes one `dsh … --json` line. ok is false for a blank or
// unparsable line; the headless app keeps stdout protocol-only, but wrappers
// or a future banner must not break the turn.
func ParseLive(line []byte) (LiveEvent, bool) {
	if strings.TrimSpace(string(line)) == "" {
		return LiveEvent{}, false
	}
	var obj map[string]any
	if err := json.Unmarshal(line, &obj); err != nil {
		return LiveEvent{}, false
	}
	ev := LiveEvent{TS: time.Now()}
	ev.Type, _ = obj["type"].(string)
	if ev.Type == "" {
		return LiveEvent{}, false
	}
	ev.SessionID, _ = obj["sessionId"].(string)
	ev.Cwd, _ = obj["cwd"].(string)
	ev.Phase, _ = obj["phase"].(string)
	ev.Text, _ = obj["text"].(string)
	ev.CallID, _ = obj["callId"].(string)
	ev.Tool, _ = obj["tool"].(string)
	ev.Status, _ = obj["status"].(string)
	ev.Result, _ = obj["result"].(string)
	ev.Input, _ = obj["input"].(map[string]any)
	ev.Usage, _ = obj["usage"].(map[string]any)
	ev.Reason, _ = obj["reason"].(map[string]any)
	ev.Turn = intOf(obj["turn"])
	ev.Step = intOf(obj["step"])
	if msg, _ := obj["message"].(string); msg != "" {
		ev.ErrMsg = msg
	}
	if e, ok := obj["error"].(map[string]any); ok {
		if msg, _ := e["message"].(string); msg != "" {
			ev.ErrMsg = msg
		}
	}
	if e, ok := ev.Reason["error"].(map[string]any); ok {
		if msg, _ := e["message"].(string); msg != "" {
			ev.ErrMsg = msg
		}
	}
	return ev, true
}

// SessionIDOf returns the session id carried by the line. Only the opening
// `session` event carries it; the runner captures it there.
func (e LiveEvent) SessionIDOf() string {
	if e.Type == "session" {
		return e.SessionID
	}
	return ""
}

// ErrorMessage returns the fatal error text, or "" for a normal line.
func (e LiveEvent) ErrorMessage() string {
	if e.Type == "error" || e.Type == "final" {
		return e.ErrMsg
	}
	if e.Type == "status" && e.Phase == "turn_end" {
		if kind, _ := e.Reason["kind"].(string); kind == "error" {
			return e.ErrMsg
		}
	}
	return ""
}

// messageID builds a stable id for one live step's assistant message. Live
// events carry no message id, so the block id is synthesized; replay uses the
// persisted ids. The two never mix in one rendered view (live events are not
// persisted, replay is re-read on every connect), so they only need to be
// unique within a run.
func (tx *ToolTx) messageID(turn, step int) string {
	tx.seq++
	return fmt.Sprintf("dsh-%s-%d-%d-%d", tx.runID, turn, step, tx.seq)
}

// Adapt converts one live event into canonical stream payloads.
func (e LiveEvent) Adapt(tx *ToolTx) []any {
	switch e.Type {
	case "thinking":
		if strings.TrimSpace(e.Text) == "" {
			return nil
		}
		id := tx.messageID(e.Turn, e.Step)
		return []any{AssistantEvent(id, e.TS, map[string]any{
			"type": "thinking", "id": id + "-thinking", "thinking": e.Text,
		}, nil, "")}
	case "text":
		if strings.TrimSpace(e.Text) == "" {
			return nil
		}
		id := tx.messageID(e.Turn, e.Step)
		return []any{AssistantEvent(id, e.TS, map[string]any{
			"type": "text", "id": id + "-text", "text": e.Text,
		}, nil, "")}
	case "tool_call":
		if e.CallID == "" || tx.assistantSent[e.CallID] {
			return nil
		}
		tx.assistantSent[e.CallID] = true
		block := map[string]any{"type": "tool_use", "id": e.CallID}
		if e.Tool != "" {
			block["name"] = e.Tool
		}
		if len(e.Input) > 0 {
			block["input"] = e.Input
		}
		return []any{AssistantEvent(e.CallID, e.TS, block, nil, "")}
	case "tool_result":
		if e.CallID == "" || tx.resultSent[e.CallID] {
			return nil
		}
		tx.resultSent[e.CallID] = true
		content := []any{}
		if e.Result != "" {
			content = append(content, map[string]any{"type": "text", "text": e.Result})
		}
		block := map[string]any{"type": "tool_result", "tool_use_id": e.CallID, "content": content}
		if e.Status != "" && e.Status != "completed" {
			block["is_error"] = true
		}
		return []any{map[string]any{
			"type":    "user",
			"message": map[string]any{"role": "user", "content": []any{block}},
			"_ts":     e.TS.UnixMilli(),
		}}
	case "status":
		if e.Phase == "step_end" && len(e.Usage) > 0 {
			return []any{UsagePayload(e.Usage, "", e.TS)}
		}
	}
	return nil
}

// AssistantEvent builds the canonical assistant stream frame. Shared by the
// live and replay paths so both produce the same block shape.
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

// UsagePayload builds the usage-only assistant frame from a RAW dsh usage map
// (camelCase counters, as the live stream carries them). The frontend skips
// empty-content assistant messages when rendering and the stats path never
// reads live events, so this adds token accounting without a blank bubble.
func UsagePayload(usage map[string]any, model string, ts time.Time) map[string]any {
	if len(usage) == 0 {
		return nil
	}
	return usagePayloadNormalized(NormalizeUsage(usage), model, ts)
}

// usagePayloadNormalized is the replay side: Session.Steps already stores
// normalized usage, so re-normalizing it would read camelCase keys that are no
// longer there and produce an all-zero frame.
func usagePayloadNormalized(usage map[string]any, model string, ts time.Time) map[string]any {
	msg := map[string]any{"role": "assistant", "content": []any{}}
	if len(usage) > 0 {
		msg["usage"] = usage
	}
	if model != "" {
		msg["model"] = model
	}
	return map[string]any{"type": "assistant", "message": msg, "_ts": ts.UnixMilli()}
}

// NormalizeUsage maps dsh's camelCase token counters onto the snake_case
// naming every engine's stream events use.
func NormalizeUsage(u map[string]any) map[string]any {
	if len(u) == 0 {
		return nil
	}
	return map[string]any{
		"input_tokens":                int64Of(u["inputTokens"]),
		"output_tokens":               int64Of(u["outputTokens"]),
		"reasoning_tokens":            int64Of(u["reasoningTokens"]),
		"cache_read_input_tokens":     int64Of(u["cacheReadTokens"]),
		"cache_creation_input_tokens": int64Of(u["cacheWriteTokens"]),
	}
}

// intOf coerces the numeric shapes JSON unmarshals into: float64 for plain
// numbers, json.Number for decoders that ask for it, and the integer types the
// tests construct.
func intOf(v any) int {
	switch n := v.(type) {
	case float64:
		return int(n)
	case float32:
		return int(n)
	case int:
		return n
	case int64:
		return int(n)
	case json.Number:
		i, _ := n.Int64()
		return int(i)
	}
	return 0
}
