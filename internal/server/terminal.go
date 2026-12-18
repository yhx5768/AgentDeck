package server

import (
	"bytes"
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
	// termMaxZmodemBytes 一次 rz 上传请求的总大小上限（文件流式落临时盘，
	// 不读进内存，所以可以给得比附件上传宽裕）。
	termMaxZmodemBytes = 1 << 30
	// termMaxZmodemFiles 一次上传允许的文件个数上限。
	termMaxZmodemFiles = 32
	// termZmodemTimeout 一次 ZMODEM 发送的兜底超时，避免对端失联时 sz 挂死。
	termZmodemTimeout = 10 * time.Minute
)

var (
	errTermClosed = errors.New("terminal closed")
	errTermBusy   = errors.New("terminal busy with zmodem transfer")
)

// termEvent 是推给 SSE 订阅者的一帧：要么是 PTY 原始输出（name="data"），
// 要么是 rz/ZMODEM 的控制事件（"rz" / "zmodem"，meta 走 JSON 序列化）。
type termEvent struct {
	name string
	data []byte
	meta map[string]any
}

type termSession struct {
	id  string
	sid string

	cmd  *exec.Cmd
	ptmx *os.File

	mu       sync.Mutex
	subs     map[chan termEvent]struct{}
	buf      []byte
	closed   bool
	exitCode int
	lastUsed time.Time

	// ZMODEM（rz 接收文件）状态：rzWaiting 表示最近输出里见过接收端的
	// ZRINIT 头且尚未被输入/上传/退出打断；rzInit 留着那一帧给 sz 当开场；
	// scanTail 是跨分片识别头部的滚动尾巴（最多 64 字节）。
	rzWaiting    bool
	rzInit       []byte
	scanTail     []byte
	xfer         *zmodemXfer
	xferStarting bool

	done       chan struct{}
	finishOnce sync.Once
	killOnce   sync.Once
}

// zmodemXfer 是一次正在进行的 rz 上传：本地 sz（跑在独立 pty 上）与终端
// PTY 之间的字节桥。终端输出（rz 的协议应答）经 in 通道喂给 sz，sz 的输出
// 直接写回终端 PTY。
type zmodemXfer struct {
	term   *termSession
	cmd    *exec.Cmd
	ptmx   *os.File
	tmpDir string
	files  []string // 传给 sz 时的原始文件名（展示用）
	init   []byte   // 启动时喂给 sz 的 ZRINIT（rz 已在等，省掉 10s 重试）
	in     chan []byte
	done   chan struct{}

	closeOnce sync.Once
	killOnce  sync.Once
}

// newTermSession wires a PTY-backed terminal. Kept separate from the handler so
// tests can build one over a harmless command (sh -c ...).
func newTermSession(id, sid string, cmd *exec.Cmd, ptmx *os.File) *termSession {
	return &termSession{
		id:       id,
		sid:      sid,
		cmd:      cmd,
		ptmx:     ptmx,
		subs:     map[chan termEvent]struct{}{},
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
			"id":         t.id,
			"title":      termTitle(t.cmd),
			"closed":     t.closed,
			"exit":       t.exitCode,
			"running":    !t.closed,
			"rz_waiting": t.rzWaiting,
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

// zrinitMagic 是 ZMODEM 接收端（rz）发出的 ZRINIT 帧头：帧类型 01，后面跟
// 4 字节 payload + 4 字节 CRC 的十六进制（还要 12 个 hex 字符）。
var zrinitMagic = []byte("**\x18B01")

// findZRINIT 返回 b 里最后一个完整的 ZRINIT 头起始下标，找不到返回 -1。
func findZRINIT(b []byte) int {
	off := len(b)
	for off > 0 {
		i := bytes.LastIndex(b[:off], zrinitMagic)
		if i < 0 {
			return -1
		}
		rest := b[i+len(zrinitMagic):]
		if len(rest) >= 12 && isHexBytes(rest[:12]) {
			return i
		}
		off = i
	}
	return -1
}

func isHexBytes(b []byte) bool {
	for _, c := range b {
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
			return false
		}
	}
	return true
}

// handleOutput processes one chunk read from the PTY: during a ZMODEM transfer
// it goes to sz; otherwise it is scanned for an rz ZRINIT prompt, appended to
// the scrollback and fanned out to SSE subscribers.
func (t *termSession) handleOutput(chunk []byte) {
	t.mu.Lock()
	if t.closed {
		t.mu.Unlock()
		return
	}
	if x := t.xfer; x != nil {
		t.mu.Unlock()
		x.fromTerm(chunk)
		return
	}
	combined := make([]byte, 0, len(t.scanTail)+len(chunk))
	combined = append(combined, t.scanTail...)
	combined = append(combined, chunk...)
	noteRz := false
	if idx := findZRINIT(combined); idx >= 0 {
		end := len(combined)
		if end-idx > 128 {
			end = idx + 128
		}
		t.rzInit = append([]byte(nil), combined[idx:end]...)
		if !t.rzWaiting {
			t.rzWaiting = true
			noteRz = true
		}
	}
	if len(combined) > 64 {
		combined = combined[len(combined)-64:]
	}
	t.scanTail = append([]byte(nil), combined...)

	t.buf = append(t.buf, chunk...)
	if len(t.buf) > termScrollback {
		// Keep the newest bytes. Copy so the freed prefix can be collected.
		t.buf = append([]byte(nil), t.buf[len(t.buf)-termScrollback:]...)
	}
	for sub := range t.subs {
		cp := append([]byte(nil), chunk...)
		select {
		case sub <- termEvent{name: "data", data: cp}:
		default:
			// 慢客户端丢帧好过阻塞 PTY 读取（和 SSE 事件流同一条取舍）。
		}
	}
	if noteRz {
		t.emitLocked("rz", map[string]any{"waiting": true})
	}
	t.mu.Unlock()
}

// emitLocked fans a control event out to subscribers. Caller holds t.mu.
func (t *termSession) emitLocked(name string, meta map[string]any) {
	for sub := range t.subs {
		cp := make(map[string]any, len(meta))
		for k, v := range meta {
			cp[k] = v
		}
		select {
		case sub <- termEvent{name: name, meta: cp}:
		default:
		}
	}
}

func (t *termSession) finish(code int) {
	t.finishOnce.Do(func() {
		t.mu.Lock()
		t.closed = true
		t.exitCode = code
		t.lastUsed = time.Now()
		x := t.xfer
		t.xfer = nil
		t.rzWaiting = false
		t.mu.Unlock()
		if x != nil {
			x.stop()
		}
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

// writeInput writes user keystrokes to the PTY. Any input cancels a pending
// rz prompt (typing at rz means the user is taking over); input is refused
// while a ZMODEM transfer owns the PTY.
func (t *termSession) writeInput(data []byte) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed || t.ptmx == nil {
		return errTermClosed
	}
	if t.xfer != nil {
		return errTermBusy
	}
	if t.rzWaiting || len(t.scanTail) > 0 {
		wasWaiting := t.rzWaiting
		t.rzWaiting = false
		t.rzInit = nil
		t.scanTail = nil
		if wasWaiting {
			t.emitLocked("rz", map[string]any{"waiting": false})
		}
	}
	t.lastUsed = time.Now()
	_, err := t.ptmx.Write(data)
	return err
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
			t.handleOutput(buf[:n])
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

	sub := make(chan termEvent, 256)
	t.mu.Lock()
	snapshot := append([]byte(nil), t.buf...)
	closed := t.closed
	exitCode := t.exitCode
	rzWaiting := t.rzWaiting
	var xferFiles []string
	xferActive := false
	if x := t.xfer; x != nil {
		xferActive = true
		xferFiles = append([]string(nil), x.files...)
	}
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
	// 重连/刷新后的订阅者也要看到当前的 rz 等待或上传状态。
	if rzWaiting {
		if err := writeSSEJSON(w, fl, "rz", map[string]any{"waiting": true}); err != nil {
			return
		}
	}
	if xferActive {
		if err := writeSSEJSON(w, fl, "zmodem", map[string]any{"state": "started", "files": xferFiles}); err != nil {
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
		case ev := <-sub:
			if ev.name == "data" {
				if err := writeSSEJSON(w, fl, "data", map[string]string{
					"d": base64.StdEncoding.EncodeToString(ev.data),
				}); err != nil {
					return
				}
				continue
			}
			if err := writeSSEJSON(w, fl, ev.name, ev.meta); err != nil {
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
	if err := t.writeInput([]byte(body.Data)); err != nil {
		if errors.Is(err, errTermBusy) {
			writeErr(w, http.StatusConflict, "正在传输文件，请稍候")
			return
		}
		writeErr(w, http.StatusConflict, "终端已退出")
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (x *zmodemXfer) closeHandles() {
	x.closeOnce.Do(func() {
		close(x.done)
		if x.ptmx != nil {
			_ = x.ptmx.Close()
		}
	})
}

func (x *zmodemXfer) stop() {
	x.closeHandles()
	x.killOnce.Do(func() {
		if x.cmd != nil && x.cmd.Process != nil {
			// pty.Start 把 sz 放进自己的进程组（Setsid），负 pid 杀整组。
			_ = syscall.Kill(-x.cmd.Process.Pid, syscall.SIGKILL)
			_ = x.cmd.Process.Kill()
		}
	})
}

// fromTerm passes bytes read from the terminal PTY (rz's protocol replies) to
// the local sz process.
func (x *zmodemXfer) fromTerm(chunk []byte) {
	cp := append([]byte(nil), chunk...)
	select {
	case x.in <- cp:
	case <-x.done:
	case <-x.term.done:
	}
}

// runZmodem bridges the terminal PTY and the sz pty until sz exits.
func (t *termSession) runZmodem(x *zmodemXfer) {
	// Feed the ZRINIT rz already emitted so sz starts right away instead of
	// waiting up to ~10s for rz's retry.
	if len(x.init) > 0 {
		_, _ = x.ptmx.Write(x.init)
	}
	readDone := make(chan struct{})
	go func() {
		defer close(readDone)
		buf := make([]byte, 32<<10)
		for {
			n, err := x.ptmx.Read(buf)
			if n > 0 {
				if werr := t.write(buf[:n]); werr != nil {
					return
				}
			}
			if err != nil {
				// EIO when sz exits and the pty slave is gone.
				return
			}
		}
	}()
	go func() {
		for {
			select {
			case chunk := <-x.in:
				if _, err := x.ptmx.Write(chunk); err != nil {
					return
				}
			case <-x.done:
				return
			}
		}
	}()
	timer := time.AfterFunc(termZmodemTimeout, x.stop)
	waitErr := x.cmd.Wait()
	timer.Stop()
	// Let the reader drain whatever sz wrote before exiting.
	select {
	case <-readDone:
	case <-time.After(500 * time.Millisecond):
	}
	t.finishZmodem(x, waitErr)
}

func (t *termSession) finishZmodem(x *zmodemXfer, waitErr error) {
	x.closeHandles()
	_ = os.RemoveAll(x.tmpDir)
	t.mu.Lock()
	if t.xfer == x {
		t.xfer = nil
	}
	t.scanTail = nil
	closed := t.closed
	if !closed {
		if waitErr == nil {
			t.emitLocked("zmodem", map[string]any{"state": "done", "ok": true, "files": x.files})
		} else {
			t.emitLocked("zmodem", map[string]any{
				"state": "error",
				"ok":    false,
				"error": "ZMODEM 传输失败：" + zmodemWaitErr(waitErr),
				"files": x.files,
			})
		}
	}
	t.mu.Unlock()
}

func zmodemWaitErr(err error) string {
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		return fmt.Sprintf("sz 退出码 %d", ee.ExitCode())
	}
	return err.Error()
}

// startZmodem spawns a local sz on its own pty and bridges it with the
// terminal PTY. Caller has already reserved the terminal via xferStarting.
func (t *termSession) startZmodem(paths, names []string, tmpDir string, init []byte) error {
	szPath, err := exec.LookPath("sz")
	if err != nil {
		return errors.New("找不到 sz 命令（需要安装 lrzsz）")
	}
	args := append([]string{"-b", "-q", "-y"}, paths...)
	cmd := exec.Command(szPath, args...)
	ptmx, err := pty.StartWithSize(cmd, &pty.Winsize{Cols: 80, Rows: 24})
	if err != nil {
		return err
	}
	x := &zmodemXfer{
		term:   t,
		cmd:    cmd,
		ptmx:   ptmx,
		tmpDir: tmpDir,
		files:  names,
		init:   init,
		in:     make(chan []byte, 128),
		done:   make(chan struct{}),
	}
	t.mu.Lock()
	if t.closed || !t.rzWaiting || t.xfer != nil {
		t.mu.Unlock()
		x.stop()
		_ = cmd.Wait()
		return errors.New("终端状态已变化，请重试")
	}
	t.xferStarting = false
	t.xfer = x
	t.rzWaiting = false
	t.rzInit = nil
	t.scanTail = nil
	t.emitLocked("zmodem", map[string]any{"state": "started", "files": names})
	t.mu.Unlock()
	go t.runZmodem(x)
	return nil
}

// handleTerminalUpload receives files selected from the rz prompt and streams
// them to the terminal's waiting rz through a local sz (ZMODEM).
func (s *Server) handleTerminalUpload(w http.ResponseWriter, r *http.Request) {
	t := s.terminalFor(w, r)
	if t == nil {
		return
	}
	if _, err := exec.LookPath("sz"); err != nil {
		writeErr(w, http.StatusInternalServerError, "服务器上没有 sz 命令（需要 lrzsz），无法发送文件")
		return
	}
	t.mu.Lock()
	can := !t.closed && t.rzWaiting && t.xfer == nil && !t.xferStarting
	t.mu.Unlock()
	if !can {
		writeErr(w, http.StatusConflict, "当前没有 rz 在等待接收文件（请先在终端里运行 rz）")
		return
	}

	tmpDir, err := os.MkdirTemp("", "cc-webui-zmodem-")
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "创建临时目录失败："+err.Error())
		return
	}
	handedOff := false
	defer func() {
		if !handedOff {
			_ = os.RemoveAll(tmpDir)
		}
	}()

	r.Body = http.MaxBytesReader(w, r.Body, termMaxZmodemBytes)
	mr, err := r.MultipartReader()
	if err != nil {
		writeErr(w, http.StatusBadRequest, "需要 multipart/form-data 上传文件")
		return
	}
	var names, paths []string
	for {
		part, err := mr.NextPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			if isMaxBytesErr(err) {
				writeErr(w, http.StatusRequestEntityTooLarge, fmt.Sprintf("上传内容超过 %dMB 上限", termMaxZmodemBytes>>20))
			} else {
				writeErr(w, http.StatusBadRequest, "读取上传内容失败："+err.Error())
			}
			return
		}
		if part.FormName() != "file" {
			_ = part.Close()
			continue
		}
		name, err := sanitizeUploadName(part.FileName())
		if err != nil {
			_ = part.Close()
			writeErr(w, http.StatusBadRequest, "文件名无效")
			return
		}
		if len(paths) >= termMaxZmodemFiles {
			_ = part.Close()
			writeErr(w, http.StatusBadRequest, fmt.Sprintf("一次最多上传 %d 个文件", termMaxZmodemFiles))
			return
		}
		// 每个文件独占一个子目录：同名文件不互相覆盖，同时 sz 发出的仍是
		// 原始 basename（rz 落到终端当前目录时保留文件名）。
		dir := filepath.Join(tmpDir, fmt.Sprintf("f%d", len(paths)))
		if err := os.Mkdir(dir, 0o700); err != nil {
			_ = part.Close()
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
		dst := filepath.Join(dir, name)
		f, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
		if err != nil {
			_ = part.Close()
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
		_, cpErr := io.Copy(f, part)
		closeErr := f.Close()
		_ = part.Close()
		if cpErr != nil {
			if isMaxBytesErr(cpErr) {
				writeErr(w, http.StatusRequestEntityTooLarge, fmt.Sprintf("上传内容超过 %dMB 上限", termMaxZmodemBytes>>20))
			} else {
				writeErr(w, http.StatusBadRequest, "读取上传内容失败："+cpErr.Error())
			}
			return
		}
		if closeErr != nil {
			writeErr(w, http.StatusInternalServerError, closeErr.Error())
			return
		}
		names = append(names, name)
		paths = append(paths, dst)
	}
	if len(paths) == 0 {
		writeErr(w, http.StatusBadRequest, "没有选择文件")
		return
	}

	t.mu.Lock()
	if t.closed || !t.rzWaiting || t.xfer != nil || t.xferStarting {
		t.mu.Unlock()
		writeErr(w, http.StatusConflict, "当前没有 rz 在等待接收文件（请先在终端里运行 rz）")
		return
	}
	t.xferStarting = true
	initFrame := append([]byte(nil), t.rzInit...)
	t.mu.Unlock()

	if err := t.startZmodem(paths, names, tmpDir, initFrame); err != nil {
		t.mu.Lock()
		t.xferStarting = false
		t.mu.Unlock()
		writeErr(w, http.StatusInternalServerError, "启动 ZMODEM 发送失败："+err.Error())
		return
	}
	handedOff = true
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "files": names})
}

func isMaxBytesErr(err error) bool {
	var maxErr *http.MaxBytesError
	return errors.As(err, &maxErr)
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
