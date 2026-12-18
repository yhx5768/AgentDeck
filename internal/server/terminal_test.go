package server

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"cc-webui/internal/config"
	"cc-webui/internal/store"
)

func terminalTestServer(t *testing.T) (*Server, string) {
	t.Helper()
	dir := t.TempDir()
	cfg := &config.Config{DataDir: dir}
	cm := config.NewManager(filepath.Join(dir, "config.yaml"), cfg)
	st, err := store.Open(filepath.Join(dir, "data"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	ws := filepath.Join(dir, "workspace")
	if err := os.MkdirAll(ws, 0o755); err != nil {
		t.Fatalf("mkdir workspace: %v", err)
	}
	if err := st.Upsert(&store.Session{ID: "s1", Cwd: ws}, nil); err != nil {
		t.Fatalf("upsert session: %v", err)
	}
	return &Server{cm: cm, st: st}, ws
}

func createTerminal(t *testing.T, s *Server, sid string) (id string, code int) {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/api/sessions/"+sid+"/terminal", nil)
	req.SetPathValue("id", sid)
	w := httptest.NewRecorder()
	s.handleTerminalCreate(w, req)
	if w.Code != http.StatusOK {
		return "", w.Code
	}
	var body struct {
		ID    string `json:"id"`
		Title string `json:"title"`
		Shell string `json:"shell"`
		Cwd   string `json:"cwd"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode create response: %v (%s)", err, w.Body.String())
	}
	if body.ID == "" || body.Shell == "" || body.Cwd == "" {
		t.Fatalf("incomplete create response: %s", w.Body.String())
	}
	return body.ID, w.Code
}

func waitForBuffer(t *testing.T, s *Server, id, want string, d time.Duration) bool {
	t.Helper()
	tm := s.terminals().get(id)
	if tm == nil {
		t.Fatalf("terminal %s disappeared", id)
	}
	deadline := time.Now().Add(d)
	for time.Now().Before(deadline) {
		tm.mu.Lock()
		hay := string(tm.buf)
		tm.mu.Unlock()
		if strings.Contains(hay, want) {
			return true
		}
		time.Sleep(20 * time.Millisecond)
	}
	tm.mu.Lock()
	hay := string(tm.buf)
	tm.mu.Unlock()
	t.Logf("terminal buffer (%d bytes): %q", len(hay), hay)
	return false
}

func TestTerminalCreateInputOutputAndClose(t *testing.T) {
	s, ws := terminalTestServer(t)
	defer s.closeAllTerminals()

	id, code := createTerminal(t, s, "s1")
	if code != http.StatusOK {
		t.Fatalf("create status = %d", code)
	}
	// The shell starts in the session cwd.
	tm := s.terminals().get(id)
	if tm == nil {
		t.Fatal("terminal not registered")
	}
	if tm.cmd.Dir != ws {
		t.Fatalf("shell cwd = %q, want %q", tm.cmd.Dir, ws)
	}

	// Input goes through the same handler the browser uses.
	in := strings.NewReader(`{"data":"printf 'term-marker-%s\\n' 42\n"}`)
	req := httptest.NewRequest(http.MethodPost, "/api/sessions/s1/terminal/"+id+"/input", in)
	req.SetPathValue("id", "s1")
	req.SetPathValue("tid", id)
	w := httptest.NewRecorder()
	s.handleTerminalInput(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("input status = %d (%s)", w.Code, w.Body.String())
	}
	if !waitForBuffer(t, s, id, "term-marker-42", 3*time.Second) {
		t.Fatal("shell output did not reach the terminal buffer")
	}

	// Resize and list endpoints.
	req = httptest.NewRequest(http.MethodPost, "/api/sessions/s1/terminal/"+id+"/resize",
		strings.NewReader(`{"cols":120,"rows":40}`))
	req.SetPathValue("id", "s1")
	req.SetPathValue("tid", id)
	w = httptest.NewRecorder()
	s.handleTerminalResize(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("resize status = %d (%s)", w.Code, w.Body.String())
	}

	req = httptest.NewRequest(http.MethodGet, "/api/sessions/s1/terminals", nil)
	req.SetPathValue("id", "s1")
	w = httptest.NewRecorder()
	s.handleTerminalList(w, req)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), id) {
		t.Fatalf("list = %d %s", w.Code, w.Body.String())
	}

	// A terminal id from another session must not be reachable.
	req = httptest.NewRequest(http.MethodPost, "/api/sessions/other/terminal/"+id+"/input",
		strings.NewReader(`{"data":"x"}`))
	req.SetPathValue("id", "other")
	req.SetPathValue("tid", id)
	w = httptest.NewRecorder()
	s.handleTerminalInput(w, req)
	if w.Code != http.StatusNotFound {
		t.Fatalf("cross-session input = %d, want 404", w.Code)
	}

	// Close kills the process and unregisters it.
	req = httptest.NewRequest(http.MethodDelete, "/api/sessions/s1/terminal/"+id, nil)
	req.SetPathValue("id", "s1")
	req.SetPathValue("tid", id)
	w = httptest.NewRecorder()
	s.handleTerminalClose(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("close status = %d (%s)", w.Code, w.Body.String())
	}
	if s.terminals().get(id) != nil {
		t.Fatal("closed terminal still registered")
	}
}

func TestTerminalStreamReplaysAndExits(t *testing.T) {
	s, _ := terminalTestServer(t)
	defer s.closeAllTerminals()
	id, code := createTerminal(t, s, "s1")
	if code != http.StatusOK {
		t.Fatalf("create status = %d", code)
	}
	// Produce output, then exit the shell so the stream ends on its own.
	tm := s.terminals().get(id)
	if err := tm.write([]byte("echo stream-marker\n")); err != nil {
		t.Fatalf("write: %v", err)
	}
	if !waitForBuffer(t, s, id, "stream-marker", 3*time.Second) {
		t.Fatal("output missing before streaming")
	}
	if err := tm.write([]byte("exit\n")); err != nil {
		t.Fatalf("write exit: %v", err)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/sessions/{id}/terminal/{tid}/stream", s.handleTerminalStream)
	ts := httptest.NewServer(mux)
	defer ts.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx,
		http.MethodGet, ts.URL+"/api/sessions/s1/terminal/"+id+"/stream", nil)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("stream: %v", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("stream status = %d", res.StatusCode)
	}

	var sawMarker, sawExit bool
	sc := bufio.NewScanner(res.Body)
	sc.Buffer(make([]byte, 64<<10), 1<<20)
	for sc.Scan() {
		line := sc.Text()
		if strings.HasPrefix(line, "event: exit") {
			sawExit = true
			break
		}
		if !strings.HasPrefix(line, "data: ") {
			continue
		}
		var chunk struct {
			D string `json:"d"`
		}
		if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &chunk); err != nil {
			continue
		}
		raw, err := base64.StdEncoding.DecodeString(chunk.D)
		if err != nil {
			continue
		}
		if strings.Contains(string(raw), "stream-marker") {
			sawMarker = true
		}
	}
	if !sawMarker {
		t.Fatal("stream did not replay buffered output")
	}
	if !sawExit {
		t.Fatal("stream did not report the shell exit")
	}
}

func TestFindZRINIT(t *testing.T) {
	frame := "**\x18B0100000023be50"
	cases := []struct {
		name string
		in   string
		want int
	}{
		{"exact", frame, 0},
		{"prefixed", "rz waiting to receive." + frame + "\r\x8a\x11", len("rz waiting to receive.")},
		{"partial", "**\x18B0100000023", -1},
		{"bad-crc-hex", "**\x18B01zzzzzzzzzzzz", -1},
		{"second", frame + "\r\n" + frame, len(frame) + 2},
		{"none", "plain shell output", -1},
	}
	for _, c := range cases {
		if got := findZRINIT([]byte(c.in)); got != c.want {
			t.Errorf("%s: findZRINIT = %d, want %d", c.name, got, c.want)
		}
	}
}

func buildRzUpload(t *testing.T, files map[string][]byte) (*bytes.Buffer, string) {
	t.Helper()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	for name, data := range files {
		fw, err := mw.CreateFormFile("file", name)
		if err != nil {
			t.Fatalf("create form file: %v", err)
		}
		if _, err := fw.Write(data); err != nil {
			t.Fatalf("write form file: %v", err)
		}
	}
	if err := mw.Close(); err != nil {
		t.Fatalf("close multipart: %v", err)
	}
	return &buf, mw.FormDataContentType()
}

func postTerminalUpload(t *testing.T, s *Server, sid, tid string, body *bytes.Buffer, contentType string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/api/sessions/"+sid+"/terminal/"+tid+"/upload", body)
	req.Header.Set("Content-Type", contentType)
	req.SetPathValue("id", sid)
	req.SetPathValue("tid", tid)
	w := httptest.NewRecorder()
	s.handleTerminalUpload(w, req)
	return w
}

func waitTermEvent(t *testing.T, sub chan termEvent, match func(termEvent) bool, d time.Duration) termEvent {
	t.Helper()
	deadline := time.After(d)
	for {
		select {
		case ev := <-sub:
			if match(ev) {
				return ev
			}
		case <-deadline:
			t.Fatal("timed out waiting for control event")
		}
	}
}

func TestTerminalUploadRejectedWithoutRz(t *testing.T) {
	if _, err := exec.LookPath("sz"); err != nil {
		t.Skip("sz not installed")
	}
	s, _ := terminalTestServer(t)
	defer s.closeAllTerminals()
	id, code := createTerminal(t, s, "s1")
	if code != http.StatusOK {
		t.Fatalf("create status = %d", code)
	}
	body, ct := buildRzUpload(t, map[string][]byte{"a.txt": []byte("x")})
	w := postTerminalUpload(t, s, "s1", id, body, ct)
	if w.Code != http.StatusConflict {
		t.Fatalf("upload without rz = %d (%s), want 409", w.Code, w.Body.String())
	}
}

func TestTerminalRzUpload(t *testing.T) {
	if _, err := exec.LookPath("rz"); err != nil {
		t.Skip("rz not installed")
	}
	if _, err := exec.LookPath("sz"); err != nil {
		t.Skip("sz not installed")
	}
	s, ws := terminalTestServer(t)
	defer s.closeAllTerminals()
	id, code := createTerminal(t, s, "s1")
	if code != http.StatusOK {
		t.Fatalf("create status = %d", code)
	}
	tm := s.terminals().get(id)
	sub := make(chan termEvent, 512)
	tm.mu.Lock()
	tm.subs[sub] = struct{}{}
	tm.mu.Unlock()
	defer func() {
		tm.mu.Lock()
		delete(tm.subs, sub)
		tm.mu.Unlock()
	}()

	if err := tm.writeInput([]byte("rz\n")); err != nil {
		t.Fatalf("write rz: %v", err)
	}
	deadline := time.Now().Add(8 * time.Second)
	for {
		tm.mu.Lock()
		waiting := tm.rzWaiting
		tm.mu.Unlock()
		if waiting {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("rz waiting state was not detected from ZRINIT output")
		}
		time.Sleep(20 * time.Millisecond)
	}
	waitTermEvent(t, sub, func(ev termEvent) bool {
		return ev.name == "rz" && ev.meta["waiting"] == true
	}, 2*time.Second)

	// A binary payload with control bytes (ZDLE etc.) must survive intact.
	bin := make([]byte, 64<<10)
	for i := range bin {
		bin[i] = byte(i * 7)
	}
	text := []byte("hello from AgentDeck rz upload\n")
	body, ct := buildRzUpload(t, map[string][]byte{
		"hello world.txt": text,
		"blob.bin":        bin,
	})
	w := postTerminalUpload(t, s, "s1", id, body, ct)
	if w.Code != http.StatusOK {
		t.Fatalf("upload = %d (%s)", w.Code, w.Body.String())
	}
	done := waitTermEvent(t, sub, func(ev termEvent) bool {
		return ev.name == "zmodem" && (ev.meta["state"] == "done" || ev.meta["state"] == "error")
	}, 15*time.Second)
	if done.meta["state"] != "done" || done.meta["ok"] != true {
		t.Fatalf("zmodem event = %#v", done.meta)
	}

	want := map[string][]byte{"hello world.txt": text, "blob.bin": bin}
	waitDeadline := time.Now().Add(5 * time.Second)
	for {
		all := true
		for name, data := range want {
			got, err := os.ReadFile(filepath.Join(ws, name))
			if err != nil || !bytes.Equal(got, data) {
				all = false
				break
			}
		}
		if all {
			break
		}
		if time.Now().After(waitDeadline) {
			entries, _ := os.ReadDir(ws)
			var got []string
			for _, e := range entries {
				got = append(got, e.Name())
			}
			t.Fatalf("received files missing or wrong, workspace has %v", got)
		}
		time.Sleep(20 * time.Millisecond)
	}
	tm.mu.Lock()
	xfer := tm.xfer
	waiting := tm.rzWaiting
	tm.mu.Unlock()
	if xfer != nil || waiting {
		t.Fatalf("after transfer: xfer=%v rzWaiting=%v", xfer, waiting)
	}
}


func TestTerminalInputCancelsRzPrompt(t *testing.T) {
	if _, err := exec.LookPath("rz"); err != nil {
		t.Skip("rz not installed")
	}
	s, _ := terminalTestServer(t)
	defer s.closeAllTerminals()
	id, code := createTerminal(t, s, "s1")
	if code != http.StatusOK {
		t.Fatalf("create status = %d", code)
	}
	tm := s.terminals().get(id)
	sub := make(chan termEvent, 512)
	tm.mu.Lock()
	tm.subs[sub] = struct{}{}
	tm.mu.Unlock()
	defer func() {
		tm.mu.Lock()
		delete(tm.subs, sub)
		tm.mu.Unlock()
	}()

	if err := tm.writeInput([]byte("rz\n")); err != nil {
		t.Fatalf("write rz: %v", err)
	}
	deadline := time.Now().Add(8 * time.Second)
	for {
		tm.mu.Lock()
		waiting := tm.rzWaiting
		tm.mu.Unlock()
		if waiting {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("rz waiting state was not detected")
		}
		time.Sleep(20 * time.Millisecond)
	}
	waitTermEvent(t, sub, func(ev termEvent) bool {
		return ev.name == "rz" && ev.meta["waiting"] == true
	}, 2*time.Second)

	// Typing (Ctrl-C) in the terminal clears the prompt state and broadcasts it.
	in := strings.NewReader(`{"data":"` + "\\" + `u0003"}`)
	req := httptest.NewRequest(http.MethodPost, "/api/sessions/s1/terminal/"+id+"/input", in)
	req.SetPathValue("id", "s1")
	req.SetPathValue("tid", id)
	w := httptest.NewRecorder()
	s.handleTerminalInput(w, req)
	if w.Code != http.StatusOK {
		t.Fatalf("input status = %d (%s)", w.Code, w.Body.String())
	}
	waitTermEvent(t, sub, func(ev termEvent) bool {
		return ev.name == "rz" && ev.meta["waiting"] == false
	}, 2*time.Second)
	tm.mu.Lock()
	waiting := tm.rzWaiting
	tm.mu.Unlock()
	if waiting {
		t.Fatal("rzWaiting should be cleared after user input")
	}
}
