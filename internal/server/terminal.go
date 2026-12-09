package server

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"syscall"
	"time"

	"github.com/creack/pty"
)

// 工作区面板的终端：每个标签页一条 PTY，跑在会话自己的工作目录里。
//
// 传输走 SSE（输出）+ POST（输入/尺寸），和浏览器画面那条路同一个思路：
// 不给项目引入 WebSocket 依赖。键盘输入按队列串行发送，避免并发 POST 打乱按键顺序。
//
// 生命周期：创建后由本进程持有，页面刷新后前端用 GET /terminals 找回还活着的
// 终端并重连（输出有 ring buffer 兜底）。关标签页走 DELETE，退出进程也行。
// 没有订阅者且长时间没有读写的终端会被顺手回收，避免页面崩溃后留下僵尸 shell。

const (
	// termScrollback 每个终端保留的输出字节数：重连时先把这段补上，看不到
	// 的历史就真没了（和终端自己的 scrollback 一样）。512 KiB 够放一屏编译日志。
	termScrollback = 512 << 10
	// termIdleTimeout 无订阅者 + 无输入多久后回收。页面崩溃/断网留下的 shell
	// 不应该永远占着进程；2 小时足够覆盖「关掉页面去吃饭」这种场景。
	termIdleTimeout = 2 * time.Hour
	// termMaxInput 单次输入请求的上限（粘贴大段文本也够）。
	termMaxInput = 1 << 20
)

var errTermClosed = errors.New("terminal closed")

type termSession struct {
	id  string
	sid string

	cmd  *exec.Cmd
	ptmx *os.File

	mu       sync.Mutex
	subs     map[chan []byte]struct{}
	buf      []byte
	closed   bool
	exitCode int
	lastUsed time.Time

	done       chan struct{}
	finishOnce sync.Once
	killOnce   sync.Once
}

// newTermSession wires a PTY-backed terminal. Kept separate from the handler so
// tests can build one over a harmless command (sh -c ...).
func newTermSession(id, sid string, cmd *exec.Cmd, ptmx *os.File) *termSession {
	return &termSession{
		id:       id,
		sid:      sid,
		cmd:      cmd,
		ptmx:     ptmx,
		subs:     map[chan []byte]struct{}{},
		lastUsed: time.Now(),
		done:     make(chan struct{}),
	}
}

type terminalManager struct {
	mu   sync.Mutex
	byID map[string]*termSession
}

func (m *terminalManager) add(t *termSession) {
	m.mu.Lock()
	m.byID[t.id] = t
	m.mu.Unlock()
}

func (m *terminalManager) get(id string) *termSession {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.byID[id]
}

func (m *terminalManager) remove(id string) {
	m.mu.Lock()
	delete(m.byID, id)
	m.mu.Unlock()
}

// listBySession returns the live terminals of one session. The UI restores
// tabs from its own saved list, so the order here carries no meaning.
func (m *terminalManager) listBySession(sid string) []map[string]any {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []map[string]any{}
	for _, t := range m.byID {
		if t.sid != sid {
			continue
		}
		t.mu.Lock()
		out = append(out, map[string]any{
			"id":      t.id,
			"title":   termTitle(t.cmd),
			"closed":  t.closed,
			"exit":    t.exitCode,
			"running": !t.closed,
		})
		t.mu.Unlock()
	}
	return out
}

func (m *terminalManager) killSession(sid string) {
	m.mu.Lock()
	var victims []*termSession
	for id, t := range m.byID {
		if t.sid == sid {
			victims = append(victims, t)
			delete(m.byID, id)
		}
	}
	m.mu.Unlock()
	for _, t := range victims {
		t.shutdown()
	}
}

func (m *terminalManager) killAll() {
	m.mu.Lock()
	victims := make([]*termSession, 0, len(m.byID))
	for id, t := range m.byID {
		victims = append(victims, t)
		delete(m.byID, id)
	}
	m.mu.Unlock()
	for _, t := range victims {
		t.shutdown()
	}
}

// sweepIdle reclaims terminals with no subscribers and no recent activity.
// Called opportunistically from create so no extra goroutine is needed.
func (m *terminalManager) sweepIdle(now time.Time) {
	m.mu.Lock()
	var victims []*termSession
	for id, t := range m.byID {
		t.mu.Lock()
		idle := len(t.subs) == 0 && now.Sub(t.lastUsed) > termIdleTimeout
		closed := t.closed
		t.mu.Unlock()
		if idle || (closed && now.Sub(t.lastUsed) > time.Minute) {
			victims = append(victims, t)
			delete(m.byID, id)
		}
	}
	m.mu.Unlock()
	for _, t := range victims {
		t.shutdown()
	}
}

func termTitle(cmd *exec.Cmd) string {
	if cmd == nil {
		return "终端"
	}
	name := filepath.Base(cmd.Path)
	if name == "" {
		return "终端"
	}
	return name
}

// ---------------------------------------------------------------- session

func (t *termSession) broadcast(chunk []byte) {
	if len(chunk) == 0 {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed {
		return
	}
	t.buf = append(t.buf, chunk...)
	if len(t.buf) > termScrollback {
		// Keep the newest bytes. Copy so the freed prefix can be collected.
		t.buf = append([]byte(nil), t.buf[len(t.buf)-termScrollback:]...)
	}
	for sub := range t.subs {
		cp := append([]byte(nil), chunk...)
		select {
		case sub <- cp:
		default:
			// 慢客户端丢帧好过阻塞 PTY 读取（和 SSE 事件流同一条取舍）。
		}
	}
}

func (t *termSession) finish(code int) {
	t.finishOnce.Do(func() {
		t.mu.Lock()
		t.closed = true
		t.exitCode = code
		t.lastUsed = time.Now()
		t.mu.Unlock()
		close(t.doneCh())
		if t.ptmx != nil {
			_ = t.ptmx.Close()
		}
	})
}

// done is closed exactly once when the shell exits or is shut down.
func (t *termSession) doneCh() chan struct{} {
	return t.done
}

func (t *termSession) shutdown() {
	t.killOnce.Do(func() {
		if t.cmd != nil && t.cmd.Process != nil {
			// pty.Start 把子进程放进自己的进程组（Setsid），负 pid 杀掉整棵进程树。
			_ = syscall.Kill(-t.cmd.Process.Pid, syscall.SIGKILL)
			_ = t.cmd.Process.Kill()
		}
	})
	t.finish(-1)
}

func (t *termSession) write(data []byte) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed || t.ptmx == nil {
		return errTermClosed
	}
	t.lastUsed = time.Now()
	_, err := t.ptmx.Write(data)
	return err
}

func (t *termSession) resize(cols, rows uint16) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed || t.ptmx == nil {
		return errTermClosed
	}
	t.lastUsed = time.Now()
	return pty.Setsize(t.ptmx, &pty.Winsize{Cols: cols, Rows: rows})
}

// readLoop drains the PTY until it is closed by the child exiting or shutdown.
func (t *termSession) readLoop() {
	buf := make([]byte, 32<<10)
	for {
		n, err := t.ptmx.Read(buf)
		if n > 0 {
			t.broadcast(buf[:n])
		}
		if err != nil {
			// EIO on Linux/macOS is the normal "child exited" signal; on EOF
			// the pty was closed. Either way wait for the process once.
			go func() {
				code := -1
				if t.cmd != nil {
					if werr := t.cmd.Wait(); werr != nil {
						var ee *exec.ExitError
						if errors.As(werr, &ee) {
							code = ee.ExitCode()
						}
					} else {
						code = 0
					}
				}
				t.finish(code)
			}()
			return
		}
	}
}

// ---------------------------------------------------------------- handlers

func (s *Server) terminals() *terminalManager {
	s.termMu.Lock()
	defer s.termMu.Unlock()
	if s.termMgr == nil {
		s.termMgr = &terminalManager{byID: map[string]*termSession{}}
	}
	return s.termMgr
}

// shellPath picks the login shell, falling back to the usual suspects. A shell
// the user configured but that no longer exists must not leave a dead tab.
func shellPath() string {
	candidates := []string{}
	if sh := os.Getenv("SHELL"); sh != "" {
		candidates = append(candidates, sh)
	}
	candidates = append(candidates, "/bin/zsh", "/bin/bash", "/bin/sh")
	for _, c := range candidates {
		if st, err := os.Stat(c); err == nil && !st.IsDir() {
			return c
		}
	}
	return "/bin/sh"
}

func terminalEnv() []string {
	env := make([]string, 0, len(os.Environ())+2)
	for _, kv := range os.Environ() {
		if len(kv) >= 5 && (kv[:5] == "TERM=" || (len(kv) >= 11 && kv[:11] == "COLORTERM=")) {
			continue
		}
		env = append(env, kv)
	}
	return append(env, "TERM=xterm-256color", "COLORTERM=truecolor")
}

// handleTerminalCreate spawns one shell in the session's cwd.
func (s *Server) handleTerminalCreate(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	sess := s.st.Get(id)
	if sess == nil {
		writeErr(w, http.StatusNotFound, "会话不存在")
		return
	}
	cwd := sess.Cwd
	if cwd == "" {
		cwd, _ = os.UserHomeDir()
	} else {
		abs, err := filepath.Abs(cwd)
		if err != nil {
			writeErr(w, http.StatusBadRequest, "工作区目录无效")
			return
		}
		cwd = abs
		if st, err := os.Stat(cwd); err != nil || !st.IsDir() {
			writeErr(w, http.StatusBadRequest, "工作区目录不存在，先在会话里设置工作区")
			return
		}
	}
	if st, err := os.Stat(cwd); err != nil || !st.IsDir() {
		cwd, _ = os.UserHomeDir()
	}

	shell := shellPath()
	cmd := exec.Command(shell)
	cmd.Dir = cwd
	cmd.Env = terminalEnv()

	ptmx, err := pty.StartWithSize(cmd, &pty.Winsize{Cols: 100, Rows: 28})
	if err != nil {
		writeErr(w, http.StatusInternalServerError, fmt.Sprintf("启动终端失败：%v", err))
		return
	}

	t := newTermSession(newID(), id, cmd, ptmx)

	mgr := s.terminals()
	mgr.sweepIdle(time.Now())
	mgr.add(t)
	go t.readLoop()

	writeJSON(w, http.StatusOK, map[string]any{
		"id":    t.id,
		"title": termTitle(cmd),
		"shell": shell,
		"cwd":   cwd,
	})
}

// handleTerminalList lists live terminals of a session so a reloaded page can
// reattach its saved tabs.
func (s *Server) handleTerminalList(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if s.st.Get(id) == nil {
		writeErr(w, http.StatusNotFound, "会话不存在")
		return
	}
	mgr := s.terminals()
	mgr.sweepIdle(time.Now())
	writeJSON(w, http.StatusOK, map[string]any{"terminals": mgr.listBySession(id)})
}

func (s *Server) terminalFor(w http.ResponseWriter, r *http.Request) *termSession {
	sid := r.PathValue("id")
	tid := r.PathValue("tid")
	t := s.terminals().get(tid)
	// A terminal id from another session must look like it does not exist:
	// the panel is session-scoped, don't let one tab reach another's shell.
	if t == nil || t.sid != sid {
		writeErr(w, http.StatusNotFound, "终端不存在或已关闭")
		return nil
	}
	return t
}

// handleTerminalStream is the SSE side: replay the scrollback, then stream live
// output until the client goes away or the shell exits.
func (s *Server) handleTerminalStream(w http.ResponseWriter, r *http.Request) {
	t := s.terminalFor(w, r)
	if t == nil {
		return
	}
	fl, ok := w.(http.Flusher)
	if !ok {
		writeErr(w, http.StatusInternalServerError, "streaming unsupported")
		return
	}
	h := w.Header()
	h.Set("Content-Type", "text/event-stream")
	h.Set("Cache-Control", "no-cache")
	h.Set("Connection", "keep-alive")
	h.Set("X-Accel-Buffering", "no")

	sub := make(chan []byte, 256)
	t.mu.Lock()
	snapshot := append([]byte(nil), t.buf...)
	closed := t.closed
	exitCode := t.exitCode
	if !closed {
		t.subs[sub] = struct{}{}
		t.lastUsed = time.Now()
	}
	t.mu.Unlock()
	if !closed {
		defer func() {
			t.mu.Lock()
			delete(t.subs, sub)
			t.lastUsed = time.Now()
			t.mu.Unlock()
		}()
	}

	fmt.Fprint(w, "retry: 1500\n\n")
	fl.Flush()
	if len(snapshot) > 0 {
		if err := writeSSEJSON(w, fl, "data", map[string]string{
			"d": base64.StdEncoding.EncodeToString(snapshot),
		}); err != nil {
			return
		}
	}
	if closed {
		_ = writeSSEJSON(w, fl, "exit", map[string]int{"code": exitCode})
		return
	}

	ping := time.NewTicker(20 * time.Second)
	defer ping.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-t.doneCh():
			_ = writeSSEJSON(w, fl, "exit", map[string]int{"code": exitCodeOf(t)})
			return
		case <-ping.C:
			if _, err := io.WriteString(w, ": ping\n\n"); err != nil {
				return
			}
			fl.Flush()
		case chunk := <-sub:
			if err := writeSSEJSON(w, fl, "data", map[string]string{
				"d": base64.StdEncoding.EncodeToString(chunk),
			}); err != nil {
				return
			}
		}
	}
}

func exitCodeOf(t *termSession) int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.exitCode
}

func writeSSEJSON(w http.ResponseWriter, fl http.Flusher, event string, payload any) error {
	b, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	if _, err := fmt.Fprintf(w, "event: %s\ndata: %s\n\n", event, b); err != nil {
		return err
	}
	fl.Flush()
	return nil
}

// handleTerminalInput writes keystrokes/paste to the PTY.
func (s *Server) handleTerminalInput(w http.ResponseWriter, r *http.Request) {
	t := s.terminalFor(w, r)
	if t == nil {
		return
	}
	var body struct {
		Data string `json:"data"`
	}
	r.Body = http.MaxBytesReader(w, r.Body, termMaxInput)
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.Data == "" {
		writeErr(w, http.StatusBadRequest, "缺少输入内容")
		return
	}
	if err := t.write([]byte(body.Data)); err != nil {
		writeErr(w, http.StatusConflict, "终端已退出")
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// handleTerminalResize tells the PTY the new window size (xterm fit).
func (s *Server) handleTerminalResize(w http.ResponseWriter, r *http.Request) {
	t := s.terminalFor(w, r)
	if t == nil {
		return
	}
	var body struct {
		Cols int `json:"cols"`
		Rows int `json:"rows"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, "参数无效")
		return
	}
	if body.Cols < 2 || body.Cols > 1000 || body.Rows < 1 || body.Rows > 500 {
		writeErr(w, http.StatusBadRequest, "终端尺寸超出范围")
		return
	}
	if err := t.resize(uint16(body.Cols), uint16(body.Rows)); err != nil {
		writeErr(w, http.StatusConflict, "终端已退出")
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// handleTerminalClose terminates the shell (and its children).
func (s *Server) handleTerminalClose(w http.ResponseWriter, r *http.Request) {
	t := s.terminalFor(w, r)
	if t == nil {
		return
	}
	s.terminals().remove(t.id)
	t.shutdown()
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// closeSessionTerminals is called when a session is deleted.
func (s *Server) closeSessionTerminals(sid string) {
	s.termMu.Lock()
	mgr := s.termMgr
	s.termMu.Unlock()
	if mgr != nil {
		mgr.killSession(sid)
	}
}

// closeAllTerminals is called on server shutdown.
func (s *Server) closeAllTerminals() {
	s.termMu.Lock()
	mgr := s.termMgr
	s.termMu.Unlock()
	if mgr != nil {
		mgr.killAll()
	}
}
