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

	"cc-webui/internal/config"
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

func a2aUserEvents(t *testing.T, st *store.Store, sid string) []map[string]any {
	t.Helper()
	events, err := st.Events(sid)
	if err != nil {
		t.Fatal(err)
	}
	var out []map[string]any
	for _, ev := range events {
		if ev.Kind != "user" {
			continue
		}
		var data map[string]any
		if err := json.Unmarshal(ev.Data, &data); err != nil {
			t.Fatal(err)
		}
		if data["source"] == "a2a" {
			out = append(out, data)
		}
	}
	return out
}

func receiptBody(data map[string]any) string {
	body, _ := data["body"].(string)
	return body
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
	// The coordinator gets a runtime receipt (not a board-bound turn): the main
	// agent's stream shows what crossed the direct channel.
	receipts := a2aUserEvents(t, st, "main")
	if len(receipts) != 1 {
		t.Fatalf("main agent receipts = %d, want 1", len(receipts))
	}
	first := receiptBody(receipts[0])
	for _, want := range []string{
		// First line is what the collapsed system-notice row shows, so it must
		// name the card and quote the user's input.
		"用户直投「直投测试」→ worker：把测试补上（系统回执，无需回复）",
		"- 任务：直投测试（T-1）", "- worker：worker", "- 用户原话：把测试补上",
		"打开任务卡", "无需回复",
		// Absolute deep link: a site-relative href would be rewritten into a
		// local file link by md() and open the file viewer (the reported bug).
		"](http://example.com/?view=board&task=T-1)",
	} {
		if !strings.Contains(first, want) {
			t.Fatalf("user receipt missing %q:\n%s", want, first)
		}
	}
	if strings.Contains(first, "](/") {
		t.Fatalf("user receipt has a site-relative card link:\n%s", first)
	}
	if receipts[0]["board_task_id"] != nil {
		t.Fatalf("receipt must not bind the main agent turn to the card: %+v", receipts[0])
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

	// The worker's clean turn end writes back as kind "worker 回复" and mirrors
	// a worker→user receipt into the main agent's stream.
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
	receipts = a2aUserEvents(t, st, "main")
	if len(receipts) != 2 {
		t.Fatalf("main agent receipts after reply = %d, want 2", len(receipts))
	}
	replyReceipt := receiptBody(receipts[1])
	for _, want := range []string{
		"worker 回复「直投测试」：测试已补，全绿。（用户：把测试补上）（系统回执，无需回复）",
		"- 回复摘要：测试已补，全绿", "- 用户原话：把测试补上", "/?view=board&task=T-1)",
	} {
		if !strings.Contains(replyReceipt, want) {
			t.Fatalf("reply receipt missing %q:\n%s", want, replyReceipt)
		}
	}
	if !strings.Contains(replyReceipt, "](http") || strings.Contains(replyReceipt, "](/") {
		t.Fatalf("reply receipt card link is not absolute:\n%s", replyReceipt)
	}
	// Duplicate TurnFinal callbacks (restarts, replayed observers) must not
	// inject a second receipt — the writeback's created flag gates it.
	s.onBoardTurnFinal(runner.TurnFinal{
		SessionID: "worker", BoardTaskID: "T-1", Source: "board",
		TurnID: "worker#1", UserSeq: 1, Text: "测试已补，全绿。",
	})
	if n := len(a2aUserEvents(t, st, "main")); n != 2 {
		t.Fatalf("duplicate final injected a receipt: %d", n)
	}
}

func TestBoardDirectReceiptsTruncateLongText(t *testing.T) {
	s, st := boardMCPServer(t)
	boardDirectTask(t, s, "T-1", "worker", "worker")

	longUser := strings.Repeat("用", 250) + "USER-TAIL"
	payload, _ := json.Marshal(map[string]any{
		"source_session": "main",
		"text":           "【来自看板任务抽屉】\ntask_id: T-1\n---\n" + longUser,
		"body":           longUser,
	})
	if w := boardDirectPost(s, "T-1", string(payload)); w.Code != http.StatusOK {
		t.Fatalf("direct post: code=%d body=%s", w.Code, w.Body.String())
	}
	receipts := a2aUserEvents(t, st, "main")
	if len(receipts) != 1 {
		t.Fatalf("receipts = %d", len(receipts))
	}
	userReceipt := receiptBody(receipts[0])
	if !strings.Contains(userReceipt, strings.Repeat("用", 200)+"…") {
		t.Fatalf("user receipt not truncated at 200 runes:\n%s", userReceipt)
	}
	if strings.Contains(userReceipt, "USER-TAIL") {
		t.Fatalf("user receipt contains the tail:\n%s", userReceipt)
	}

	longReply := strings.Repeat("复", 250) + "REPLY-TAIL"
	s.onBoardTurnFinal(runner.TurnFinal{
		SessionID: "worker", BoardTaskID: "T-1", Source: "board",
		TurnID: "worker#9", UserSeq: 9, Text: longReply,
	})
	receipts = a2aUserEvents(t, st, "main")
	if len(receipts) != 2 {
		t.Fatalf("receipts after reply = %d", len(receipts))
	}
	replyReceipt := receiptBody(receipts[1])
	if !strings.Contains(replyReceipt, strings.Repeat("复", 200)+"…") {
		t.Fatalf("reply receipt not truncated at 200 runes:\n%s", replyReceipt)
	}
	if strings.Contains(replyReceipt, "REPLY-TAIL") {
		t.Fatalf("reply receipt contains the tail:\n%s", replyReceipt)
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
	// Failed/offline delivery must not inject receipts either: the fallback
	// path is the main agent's own turn, which it already sees.
	if n := len(a2aUserEvents(t, st, "main")); n != 0 {
		t.Fatalf("failed delivery injected %d receipts", n)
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

func TestBoardCardDeepLinkUsesConfiguredBase(t *testing.T) {
	dir := t.TempDir()
	mk := func(cfg *config.Config) *Server {
		return &Server{cm: config.NewManager(filepath.Join(dir, "config.yaml"), cfg)}
	}
	cases := []struct {
		name string
		s    *Server
		req  *http.Request
		want string
	}{
		{
			name: "public_base_url",
			s:    mk(&config.Config{DataDir: dir, PublicBaseURL: "https://deck.example/"}),
			want: "https://deck.example/?view=board&task=T-1",
		},
		{
			name: "trusted_origins",
			s: mk(&config.Config{DataDir: dir, Browser: config.BrowserConfig{
				TrustedOrigins: []string{"https://ccview.example"},
			}}),
			want: "https://ccview.example/?view=board&task=T-1",
		},
		{
			name: "request host",
			s:    mk(&config.Config{DataDir: dir}),
			req:  httptest.NewRequest(http.MethodPost, "http://myhost:8321/api/agent-board/tasks/T-1/messages", nil),
			want: "http://myhost:8321/?view=board&task=T-1",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := tc.s.boardCardDeepLink(tc.req, "T-1"); got != tc.want {
				t.Fatalf("deep link = %q, want %q", got, tc.want)
			}
		})
	}
}
