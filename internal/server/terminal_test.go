package server

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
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
