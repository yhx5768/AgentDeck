package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"cc-webui/internal/store"
)

// TestListSessionsLiteOmitsHeavyFields pins ?lite=1 on the list endpoint: the
// 5s sidebar poll must not carry per-session slash command lists / role prompts
// / resume commands (slash_commands alone can be hundreds of KB). The full view
// (GET /api/sessions/{id}) keeps them for the open session.
func TestListSessionsLiteOmitsHeavyFields(t *testing.T) {
	s, st := createResidentServer(t)
	sess := createSession(t, s, st, map[string]any{"role_prompt": "first"})
	const rolePrompt = "role-prompt-body"
	if err := st.Upsert(sess, func(cur *store.Session) {
		cur.RolePrompt = rolePrompt
		cur.SlashCommands = []string{"/compact", "/clear"}
		cur.ClaudeSessionID = "claude-session-123"
	}); err != nil {
		t.Fatal(err)
	}

	list := func(url string) []map[string]any {
		t.Helper()
		w := httptest.NewRecorder()
		s.handleListSessions(w, httptest.NewRequest(http.MethodGet, url, nil))
		if w.Code != http.StatusOK {
			t.Fatalf("%s: code = %d body=%s", url, w.Code, w.Body.String())
		}
		var out []map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
			t.Fatalf("%s: %v", url, err)
		}
		if len(out) != 1 {
			t.Fatalf("%s: sessions = %d, want 1", url, len(out))
		}
		return out
	}

	full := list("/api/sessions")[0]
	if full["role_prompt"] != rolePrompt {
		t.Fatalf("full role_prompt = %v, want %q", full["role_prompt"], rolePrompt)
	}
	if sc, _ := full["slash_commands"].([]any); len(sc) != 2 {
		t.Fatalf("full slash_commands = %v", full["slash_commands"])
	}
	if full["resume_command"] == nil || full["resume_command"] == "" {
		t.Fatalf("full resume_command missing")
	}

	lite := list("/api/sessions?lite=1")[0]
	for _, key := range []string{"role_prompt", "slash_commands", "resume_command"} {
		if v, ok := lite[key]; ok && v != nil && v != "" {
			t.Fatalf("lite %s should be omitted, got %v", key, v)
		}
	}
	// Fields the sidebar still needs must stay.
	if lite["id"] != sess.ID || lite["name"] == nil {
		t.Fatalf("lite session lost identity fields: %v", lite)
	}
	if _, ok := lite["status"]; !ok {
		t.Fatalf("lite session missing status")
	}
	if _, ok := lite["pending_asks"]; !ok {
		t.Fatalf("lite session missing pending_asks")
	}
}

// TestAgentBoardSnapshotLiteOmitsTimeline pins ?lite=1 on the board snapshot:
// card metadata stays, per-task timeline is omitted (and flagged) so the client
// can fetch one card's full detail on demand.
func TestAgentBoardSnapshotLiteOmitsTimeline(t *testing.T) {
	s := boardDBServer(t)
	if _, err := s.boardDB.CreateTask(map[string]any{
		"id": "T-lite", "title": "轻量看板", "status": "进行中", "project": "p",
	}); err != nil {
		t.Fatal(err)
	}
	if ok, err := s.boardDB.AppendEvent("T-lite", "评论", "时间线内容", "", "test"); err != nil || !ok {
		t.Fatalf("append event = %v, %v", ok, err)
	}

	snapshot := func(url string) map[string]any {
		t.Helper()
		w := httptest.NewRecorder()
		s.handleAgentBoardDB(w, httptest.NewRequest(http.MethodGet, url, nil))
		if w.Code != http.StatusOK {
			t.Fatalf("%s: code = %d body=%s", url, w.Code, w.Body.String())
		}
		var snap map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &snap); err != nil {
			t.Fatalf("%s: %v", url, err)
		}
		tasks, _ := snap["tasks"].([]any)
		if len(tasks) != 1 {
			t.Fatalf("%s: tasks = %d, want 1", url, len(tasks))
		}
		return tasks[0].(map[string]any)
	}

	full := snapshot("/api/agent-board")
	tl, ok := full["timeline"].([]any)
	if !ok || len(tl) < 2 { // 建卡 + 评论
		t.Fatalf("full timeline = %v, want >= 2 events", full["timeline"])
	}
	if _, ok := full["timeline_omitted"]; ok {
		t.Fatalf("full snapshot should not set timeline_omitted")
	}

	lite := snapshot("/api/agent-board?lite=1")
	if _, ok := lite["timeline"]; ok {
		t.Fatalf("lite snapshot should omit timeline, got %v", lite["timeline"])
	}
	if lite["timeline_omitted"] != true {
		t.Fatalf("lite timeline_omitted = %v, want true", lite["timeline_omitted"])
	}
	if lite["artifacts_omitted"] != true {
		t.Fatalf("lite artifacts_omitted = %v, want true", lite["artifacts_omitted"])
	}
	if lite["id"] != "T-lite" || lite["title"] != "轻量看板" || lite["status"] != "进行中" {
		t.Fatalf("lite snapshot lost card metadata: %v", lite)
	}
	if artifacts, ok := lite["artifacts"].([]any); !ok || len(artifacts) != 0 {
		t.Fatalf("lite artifacts = %v", lite["artifacts"])
	}

	// Single-task detail still carries the full timeline (on-demand path).
	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/agent-board/tasks/T-lite", nil)
	req.SetPathValue("id", "T-lite")
	s.handleAgentBoardGetTask(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("get task: code = %d body=%s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), "时间线内容") {
		t.Fatalf("task detail missing timeline text: %s", w.Body.String())
	}
}
