package server

import (
	"database/sql"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"cc-webui/internal/runner"
	"cc-webui/internal/store"
)

// handleAgentBoardTaskMessage delivers a message composed in the board task
// drawer straight to the card's bound worker session.
//
// The ordinary drawer path (POST /api/sessions/{main}/messages with
// board_task_id) keeps the main agent as the router; this endpoint is the
// explicit "直接问 worker" mode. It reuses the runner's normal turn queue —
// the same enqueue path the A2A bus uses — and binds the turn to the card via
// BoardTaskID so the worker's final assistant text is written back to the
// timeline automatically (kind "worker 回复", see onBoardTurnFinal).
//
// The handler is intentionally strict about its inputs:
//   - only a main-agent session may drive the drawer (mirrors
//     boardTaskForMessage);
//   - the card must exist and its bound worker must resolve to a live,
//     non-archived, non-main-agent session — otherwise the client gets 409 and
//     falls back to the main-agent path;
//   - attachments must already live under the sending session's uploads dir;
//     they are copied into the worker's uploads dir so the worker can read
//     them without crossing the workspace/upload boundary.
func (s *Server) handleAgentBoardTaskMessage(w http.ResponseWriter, r *http.Request) {
	st, ok := s.boardDBStore(w)
	if !ok {
		return
	}
	taskID := strings.TrimSpace(r.PathValue("id"))
	var body struct {
		// SourceSession is the main-agent session the drawer belongs to. Its
		// uploads dir is the only allowed source for file attachments.
		SourceSession string                `json:"source_session"`
		Text          string                `json:"text"`
		Body          string                `json:"body"`
		Images        []runner.Image        `json:"images,omitempty"`
		Files         []runner.UploadedFile `json:"files,omitempty"`
	}
	if err := decode(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "bad request")
		return
	}
	src := s.st.Get(strings.TrimSpace(body.SourceSession))
	if src == nil || !src.MainAgent {
		writeErr(w, http.StatusBadRequest, "该入口仅主 Agent 会话的看板抽屉可用")
		return
	}
	text := strings.TrimSpace(body.Text)
	if text == "" && len(body.Images) == 0 && len(body.Files) == 0 {
		writeErr(w, http.StatusBadRequest, "empty message")
		return
	}
	task, err := st.GetTask(taskID)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			writeErr(w, http.StatusNotFound, "任务不存在: "+taskID)
			return
		}
		writeErr(w, http.StatusInternalServerError, "读取任务失败: "+err.Error())
		return
	}
	target, workerName := s.boardWorkerTarget(task)
	if target == nil {
		writeErr(w, http.StatusConflict, "该卡没有可用的 worker 会话（未派工、已归档或不存在）")
		return
	}
	imageNames, err := s.persistMessageImages(target.ID, body.Images)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "保存图片失败："+err.Error())
		return
	}
	files, err := s.copyBoardMessageFiles(src.ID, target.ID, body.Files)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "保存附件失败："+err.Error())
		return
	}
	userBody := strings.TrimSpace(body.Body)
	if userBody == "" {
		userBody = text
	}
	err = s.mgr.Enqueue(target.ID, runner.Message{
		Text:        text,
		Source:      "board",
		From:        "看板任务抽屉",
		Body:        userBody,
		FromSession: src.ID,
		BoardTaskID: taskID,
		Images:      body.Images,
		ImageNames:  imageNames,
		Files:       files,
	})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	// The timeline is written server-side so a dropped response cannot lose
	// the user's message: the turn is already queued at this point.
	s.callHandler(s.handleAgentBoardAppendEventDB, http.MethodPost,
		"/api/agent-board/tasks/"+url.PathEscape(taskID)+"/events",
		map[string]any{
			"kind":   "用户消息",
			"text":   boardDrawerEventText(userBody, target.ID, imageNames, files),
			"source": "drawer",
		},
		map[string]string{"id": taskID})
	s.appendA2AComment(taskID, "抽屉", workerName, userBody)
	// Keep the coordinator in the loop: the direct channel bypasses the main
	// agent's turn, so inject the same kind of runtime receipt that worker
	// incidents / needs-you answers use (from=runtime, rendered as a peer
	// bubble, explicitly "no reply needed").
	s.notifyBoardDirectReceipt(r, task, workerName, userBody, "user")
	writeJSON(w, http.StatusOK, map[string]any{
		"ok": true,
		"delivered_to": map[string]string{
			"id":   target.ID,
			"name": workerName,
		},
	})
}

// boardWorkerTarget resolves the card's bound worker to a session that can
// take a turn. Session id wins over the display address (addresses can be
// renamed); group shadow members and the main agent itself are not valid
// direct targets.
func (s *Server) boardWorkerTarget(task map[string]any) (*store.Session, string) {
	for _, key := range []string{"session", "worker"} {
		target := s.resolveAddress(boardField(task, key))
		if target == nil {
			continue
		}
		if target.GroupID != "" || target.MainAgent || target.Archived {
			continue
		}
		if strings.TrimSpace(target.Cwd) == "" {
			continue // a worker without a workspace cannot take a turn
		}
		name := strings.TrimSpace(target.Name)
		if name == "" {
			name = boardField(task, "worker")
		}
		return target, name
	}
	return nil, ""
}

// boardDrawerEventText mirrors the drawer's client-side event text: the user's
// body plus Markdown links to the attachments now stored in the worker's
// uploads dir.
func boardDrawerEventText(text, sid string, images []string, files []runner.UploadedFile) string {
	links := make([]string, 0, len(images)+len(files))
	link := func(label, name string) string {
		safe := strings.NewReplacer("[", `\[`, "]", `\]`, `\`, `\\`).Replace(name)
		return fmt.Sprintf("[%s %s](/api/sessions/%s/uploads/%s)",
			label, safe, url.PathEscape(sid), url.PathEscape(name))
	}
	for _, name := range images {
		links = append(links, link("图片", name))
	}
	for _, f := range files {
		links = append(links, link("文件", f.Name))
	}
	return strings.TrimSpace(strings.Join(append([]string{text}, links...), "\n"))
}

// copyBoardMessageFiles copies attachments from the drawer's session uploads
// dir to the worker's. Source paths must resolve inside
// data/uploads/<sourceSession>/ — the same trust boundary the session message
// API enforces for its own uploads dir — so a crafted request cannot read
// arbitrary files.
func (s *Server) copyBoardMessageFiles(sourceSID, targetSID string, files []runner.UploadedFile) ([]runner.UploadedFile, error) {
	if len(files) == 0 {
		return nil, nil
	}
	srcDir := filepath.Join(s.cfg().DataDir, "uploads", sourceSID) + string(os.PathSeparator)
	dstDir := filepath.Join(s.cfg().DataDir, "uploads", targetSID)
	if err := os.MkdirAll(dstDir, 0o700); err != nil {
		return nil, err
	}
	out := make([]runner.UploadedFile, 0, len(files))
	for _, f := range files {
		p := filepath.Clean(f.Path)
		if !strings.HasPrefix(p, srcDir) {
			return nil, fmt.Errorf("invalid file path")
		}
		real, err := filepath.EvalSymlinks(p)
		if err != nil {
			return nil, err
		}
		if !strings.HasPrefix(real, srcDir) {
			return nil, fmt.Errorf("invalid file path")
		}
		info, err := os.Stat(real)
		if err != nil {
			return nil, err
		}
		if info.Size() > maxUploadBytes {
			return nil, fmt.Errorf("文件超过 %dMB 上限", maxUploadBytes>>20)
		}
		data, err := os.ReadFile(real)
		if err != nil {
			return nil, err
		}
		name, err := sanitizeUploadName(f.Name)
		if err != nil {
			name = filepath.Base(real)
		}
		stored, dst, err := writeUploadExclusive(dstDir, name, data)
		if err != nil {
			return nil, err
		}
		out = append(out, runner.UploadedFile{Name: stored, Path: dst})
	}
	return out, nil
}

// notifyBoardDirectReceipt injects a runtime receipt into every active main
// agent session so the coordinator can see what crossed the direct
// drawer→worker channel. It deliberately reuses the existing "system receipt"
// path (from=runtime → deliverA2A), the same one worker incidents and needs-you
// answers use: it renders as a peer bubble, says "no reply needed", and carries
// a card deep link. kind is "user" (drawer → worker) or "worker" (worker reply
// written back to the card).
//
// Delivery is one receipt per call; duplicate worker writebacks are prevented
// earlier by AppendEventOnce's created flag in onBoardTurnFinal. SSE redraws
// never hit the server, so they cannot re-inject.
func (s *Server) notifyBoardDirectReceipt(r *http.Request, task map[string]any, workerName, text, kind string) {
	if s == nil || task == nil {
		return
	}
	taskID := strings.TrimSpace(boardField(task, "id"))
	if taskID == "" {
		return
	}
	title := strings.TrimSpace(boardField(task, "full_title"))
	if title == "" {
		title = strings.TrimSpace(boardField(task, "title"))
	}
	if title == "" {
		title = taskID
	}
	summary := boardSummaryText(text, 200)
	if summary == "" {
		summary = "（空）"
	}
	workerName = strings.TrimSpace(workerName)
	if workerName == "" {
		workerName = "—"
	}
	lead, summaryLabel := "用户从看板抽屉直投了一条消息给 worker", "用户原话"
	if kind == "worker" {
		lead, summaryLabel = "worker 回复了用户从看板直投的消息", "回复摘要"
	}
	body := strings.Join([]string{
		lead + "（系统回执，无需回复）",
		"- 任务：" + title + "（" + taskID + "）",
		"- worker：" + workerName,
		"- " + summaryLabel + "：" + summary,
		"- 时间：" + time.Now().Format("2006-01-02 15:04:05"),
		// Absolute URL on purpose: md() treats site-relative hrefs like
		// "/?view=..." as local file paths (parseFileLink) and opens the file
		// viewer instead of navigating. Mint the externally reachable base the
		// same way artifact links do (public_base_url → trusted_origins →
		// request host → listen).
		"- 卡片：[打开任务卡](" + s.boardCardDeepLink(r, taskID) + ")",
	}, "\n")
	for _, target := range s.mainAgentTargets("") {
		if _, _, err := s.deliverA2A(incidentFrom, sessionAddress(target), body, ""); err != nil {
			log.Printf("board direct receipt %s -> %s: %v", taskID, target.ID, err)
		}
	}
}

// boardSummaryText flattens whitespace and caps the text at limit runes so a
// long user message / worker reply stays a one-line receipt summary.
func boardSummaryText(text string, limit int) string {
	flat := strings.Join(strings.Fields(text), " ")
	flat = strings.TrimSpace(flat)
	if flat == "" {
		return ""
	}
	return truncateRunes(flat, limit)
}

// boardCardDeepLink returns an absolute URL for the board deep link
// (?view=board&task=<id>). Absolute is required: md() rewrites site-relative
// hrefs into local file links, which opened the file viewer instead of the
// board.
func (s *Server) boardCardDeepLink(r *http.Request, taskID string) string {
	base, _ := s.artifactBaseURL(r)
	return strings.TrimRight(base, "/") + "/?view=board&task=" + url.QueryEscape(taskID)
}
