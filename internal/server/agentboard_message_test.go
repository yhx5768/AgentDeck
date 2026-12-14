package server

import (
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"cc-webui/internal/runner"
	"cc-webui/internal/store"
)

func boardDirectTask(t *testing.T, s *Server, id, worker, session string) {
	t.Helper()
	if _, err := s.boardDB.CreateTask(map[string]any{
		"id": id, "title": "直投测试", "worker": worker, "session": session,
	}); err != nil {
		t.Fatal(err)
	}
}

func boardDirectPost(s *Server, taskID, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPost, "/api/agent-board/tasks/"+taskID+"/messages",
		strings.NewReader(body))
	req.SetPathValue("id", taskID)
	w := httptest.NewRecorder()
	s.handleAgentBoardTaskMessage(w, req)
	return w
}

func lastUserEvent(t *testing.T, st *store.Store, sid string) map[string]any {
	t.Helper()
	events, err := st.Events(sid)
	if err != nil {
		t.Fatal(err)
	}
	for i := len(events) - 1; i >= 0; i-- {
		if events[i].Kind != "user" {
			continue
		}
		var data map[string]any
		if err := json.Unmarshal(events[i].Data, &data); err != nil {
			t.Fatal(err)
		}
		return data
	}
	return nil
}

func TestBoardTaskMessageDeliversToWorker(t *testing.T) {
	s, st := boardMCPServer(t)
	boardDirectTask(t, s, "T-1", "worker", "worker")

	w := boardDirectPost(s, "T-1", `{
		"source_session":"main",
		"text":"【来自看板任务抽屉】\ntask_id: T-1\n---\n把测试补上",
		"body":"把测试补上"
	}`)
	if w.Code != http.StatusOK {
		t.Fatalf("code=%d body=%s", w.Code, w.Body.String())
	}
	var resp map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	to, _ := resp["delivered_to"].(map[string]any)
	if to == nil || to["id"] != "worker" || to["name"] != "worker" {
		t.Fatalf("delivered_to = %+v", resp)
	}

	// The worker turn is persisted with the board binding + a dispatch source
	// the frontend can render as a board bubble.
	data := lastUserEvent(t, st, "worker")
	if data == nil {
		t.Fatal("worker got no user event")
	}
	if data["board_task_id"] != "T-1" || data["source"] != "board" || data["body"] != "把测试补上" {
		t.Fatalf("worker user event = %+v", data)
	}
	if !strings.Contains(data["text"].(string), "把测试补上") {
		t.Fatalf("worker prompt text = %q", data["text"])
	}
	// The main agent must not get a turn (the user explicitly bypassed it).
	if data := lastUserEvent(t, st, "main"); data != nil {
		t.Fatalf("main agent unexpectedly got a turn: %+v", data)
	}

	// Timeline: the user message is recorded server-side, plus a routing note.
	task, err := s.boardDB.GetTask("T-1")
	if err != nil {
		t.Fatal(err)
	}
	var userMsg, route int
	for _, ev := range boardReplyEvents(task) {
		switch ev["kind"] {
		case "用户消息":
			userMsg++
			if !strings.Contains(ev["text"].(string), "把测试补上") {
				t.Fatalf("timeline user text = %q", ev["text"])
			}
		case "路由事件":
			route++
			if !strings.Contains(ev["text"].(string), "抽屉") || !strings.Contains(ev["text"].(string), "worker") {
				t.Fatalf("routing note = %q", ev["text"])
			}
		}
	}
	if userMsg != 1 || route != 1 {
		t.Fatalf("timeline user=%d route=%d", userMsg, route)
	}

	// The worker's clean turn end writes back as kind "worker 回复".
	s.onBoardTurnFinal(runner.TurnFinal{
		SessionID: "worker", BoardTaskID: "T-1", Source: "board",
		TurnID: "worker#1", UserSeq: 1, Text: "测试已补，全绿。",
	})
	task, _ = s.boardDB.GetTask("T-1")
	if n := countEventsOfKind(task, "worker 回复"); n != 1 {
		t.Fatalf("worker reply events = %d timeline=%+v", n, task["timeline"])
	}
	if n := countEventsOfKind(task, "主 Agent 回复"); n != 0 {
		t.Fatalf("worker writeback was mislabeled as main agent reply")
	}
}

func TestBoardTaskMessageRejectsWithoutWorker(t *testing.T) {
	s, st := boardMCPServer(t)
	boardDirectTask(t, s, "T-1", "", "")
	boardDirectTask(t, s, "T-2", "ghost", "missing-session")
	boardDirectTask(t, s, "T-3", "main", "main") // main agent is not a worker target

	for _, id := range []string{"T-1", "T-2", "T-3"} {
		w := boardDirectPost(s, id, `{"source_session":"main","text":"hi","body":"hi"}`)
		if w.Code != http.StatusConflict {
			t.Fatalf("%s: code=%d body=%s", id, w.Code, w.Body.String())
		}
	}
	if data := lastUserEvent(t, st, "worker"); data != nil {
		t.Fatalf("failed delivery enqueued a turn: %+v", data)
	}
}

func TestBoardTaskMessageRejectsArchivedWorker(t *testing.T) {
	s, st := boardMCPServer(t)
	boardDirectTask(t, s, "T-1", "old", "gone")
	if err := st.Upsert(&store.Session{ID: "gone"}, func(cur *store.Session) {
		cur.Archived = true
	}); err != nil {
		t.Fatal(err)
	}
	w := boardDirectPost(s, "T-1", `{"source_session":"main","text":"hi","body":"hi"}`)
	if w.Code != http.StatusConflict {
		t.Fatalf("archived worker: code=%d body=%s", w.Code, w.Body.String())
	}
}

func TestBoardTaskMessageRequiresMainAgentSender(t *testing.T) {
	s, _ := boardMCPServer(t)
	boardDirectTask(t, s, "T-1", "worker", "worker")
	w := boardDirectPost(s, "T-1", `{"source_session":"worker","text":"hi","body":"hi"}`)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("non-main sender: code=%d body=%s", w.Code, w.Body.String())
	}
	w = boardDirectPost(s, "T-NOPE", `{"source_session":"main","text":"hi","body":"hi"}`)
	if w.Code != http.StatusNotFound {
		t.Fatalf("unknown task: code=%d body=%s", w.Code, w.Body.String())
	}
}

func TestBoardTaskMessageCopiesAttachments(t *testing.T) {
	s, st := boardMCPServer(t)
	boardDirectTask(t, s, "T-1", "worker", "worker")
	dataDir := s.cfg().DataDir
	srcDir := filepath.Join(dataDir, "uploads", "main")
	if err := os.MkdirAll(srcDir, 0o700); err != nil {
		t.Fatal(err)
	}
	src := filepath.Join(srcDir, "notes.txt")
	if err := os.WriteFile(src, []byte("hello worker"), 0o600); err != nil {
		t.Fatal(err)
	}
	img := base64.StdEncoding.EncodeToString([]byte("fake-png-bytes"))
	payload, _ := json.Marshal(map[string]any{
		"source_session": "main",
		"text":           "看附件",
		"body":           "看附件",
		"images":         []map[string]string{{"media_type": "image/png", "data": img}},
		"files":          []map[string]string{{"name": "notes.txt", "path": src}},
	})
	w := boardDirectPost(s, "T-1", string(payload))
	if w.Code != http.StatusOK {
		t.Fatalf("code=%d body=%s", w.Code, w.Body.String())
	}
	// Files land under the worker's uploads dir; the prompt mentions them.
	entries, err := os.ReadDir(filepath.Join(dataDir, "uploads", "worker"))
	if err != nil || len(entries) != 2 {
		t.Fatalf("worker uploads = %v err=%v", entries, err)
	}
	data := lastUserEvent(t, st, "worker")
	text, _ := data["text"].(string)
	if !strings.Contains(text, "notes.txt") {
		t.Fatalf("worker prompt missing file mention: %q", text)
	}
	// Timeline links point at the worker session's uploads, not the main one.
	task, _ := s.boardDB.GetTask("T-1")
	for _, ev := range boardReplyEvents(task) {
		if ev["kind"] == "用户消息" && !strings.Contains(ev["text"].(string), "/api/sessions/worker/uploads/") {
			t.Fatalf("timeline attachment link = %q", ev["text"])
		}
	}

	// A path outside the sender's uploads dir is rejected.
	outside := filepath.Join(t.TempDir(), "secret.txt")
	_ = os.WriteFile(outside, []byte("x"), 0o600)
	bad, _ := json.Marshal(map[string]any{
		"source_session": "main", "text": "x", "body": "x",
		"files": []map[string]string{{"name": "secret.txt", "path": outside}},
	})
	if w := boardDirectPost(s, "T-1", string(bad)); w.Code != http.StatusBadRequest {
		t.Fatalf("outside path: code=%d body=%s", w.Code, w.Body.String())
	}
}
