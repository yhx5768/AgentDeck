package pihist

import (
	"bufio"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// NewSessionID returns a UUID-v4-shaped session id Pi accepts for
// `--session-id` / file naming.
func NewSessionID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Sprintf("pi-%d", time.Now().UnixNano())
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

func generatedEntryID(used map[string]bool) string {
	for {
		var b [4]byte
		if _, err := rand.Read(b[:]); err != nil {
			id := fmt.Sprintf("e%d", time.Now().UnixNano())
			if !used[id] {
				return id
			}
			continue
		}
		id := hex.EncodeToString(b[:])
		if !used[id] {
			return id
		}
	}
}

func sanitizeSessionName(name string) string {
	var b strings.Builder
	for _, r := range name {
		if r == '\r' || r == '\n' {
			b.WriteByte(' ')
		} else {
			b.WriteRune(r)
		}
	}
	return strings.TrimSpace(b.String())
}

// RenameSessionIn appends a Pi session_info entry so the session display name
// seen by Pi's own TUI / resume picker matches AgentDeck's rename. Mirrors
// SessionManager.appendSessionInfo: {"type":"session_info","id":…,"parentId":
// <leaf>,"timestamp":…,"name":…}. Renaming never rewrites earlier entries.
func RenameSessionIn(home, id, name string) error {
	path, ok := FindSessionPath(home, id)
	if !ok {
		return fmt.Errorf("pi session %s not found under %s", id, home)
	}
	used := map[string]bool{}
	lastID := ""
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 1024*1024), 64*1024*1024)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		var e struct {
			Type string `json:"type"`
			ID   string `json:"id"`
		}
		if json.Unmarshal([]byte(line), &e) != nil {
			continue
		}
		if e.ID != "" {
			used[e.ID] = true
		}
		if e.Type != "session" && e.ID != "" {
			lastID = e.ID
		}
	}
	scanErr := sc.Err()
	f.Close()
	if scanErr != nil {
		return scanErr
	}
	var parent any
	if lastID != "" {
		parent = lastID
	}
	entry := map[string]any{
		"type":      "session_info",
		"id":        generatedEntryID(used),
		"parentId":  parent,
		"timestamp": time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
		"name":      sanitizeSessionName(name),
	}
	raw, err := json.Marshal(entry)
	if err != nil {
		return err
	}
	// Make sure we append on a fresh line even if the existing file lacks a
	// trailing newline.
	needNL := false
	if st, err := os.Stat(path); err == nil && st.Size() > 0 {
		if rf, err := os.Open(path); err == nil {
			var last [1]byte
			if _, err := rf.ReadAt(last[:], st.Size()-1); err == nil {
				needNL = last[0] != '\n'
			}
			rf.Close()
		}
	}
	out, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer out.Close()
	if needNL {
		if _, err := out.Write([]byte("\n")); err != nil {
			return err
		}
	}
	if _, err := out.Write(append(raw, '\n')); err != nil {
		return err
	}
	return nil
}

// sessionDirForCwd mirrors Pi's getDefaultSessionDirPath: resolved cwd with
// the leading separator stripped, /,\,: replaced by '-', wrapped in --…--.
func sessionDirForCwd(home, cwd string) string {
	resolved := filepath.Clean(cwd)
	if real, err := filepath.EvalSymlinks(resolved); err == nil {
		resolved = real
	}
	safe := strings.TrimLeft(resolved, `/\`)
	safe = strings.NewReplacer("/", "-", `\`, "-", ":", "-").Replace(safe)
	return filepath.Join(sessionsRoot(home), "--"+safe+"--")
}

// ForkSessionIn mirrors Pi's SessionManager.forkFrom: creates a new session
// file in the target cwd's project directory whose header points at the source
// file (`parentSession`) with a fresh session id and timestamp, followed by all
// non-header entries copied verbatim. The source file is untouched.
func ForkSessionIn(home, sourceID, targetCwd string) (newID, newPath string, err error) {
	srcPath, ok := FindSessionPath(home, sourceID)
	if !ok {
		return "", "", fmt.Errorf("pi session %s not found under %s", sourceID, home)
	}
	if abs, err := filepath.Abs(srcPath); err == nil {
		srcPath = abs
	}
	target := filepath.Clean(targetCwd)
	if real, err := filepath.EvalSymlinks(target); err == nil {
		target = real
	}
	targetDir := sessionDirForCwd(home, target)
	if err := os.MkdirAll(targetDir, 0o700); err != nil {
		return "", "", err
	}

	src, err := os.Open(srcPath)
	if err != nil {
		return "", "", err
	}
	defer src.Close()
	var entries []string
	sawHeader := false
	sc := bufio.NewScanner(src)
	sc.Buffer(make([]byte, 1024*1024), 64*1024*1024)
	for sc.Scan() {
		line := strings.TrimRight(sc.Text(), "\r")
		if strings.TrimSpace(line) == "" {
			continue
		}
		if !sawHeader {
			var h struct {
				Type string `json:"type"`
			}
			if json.Unmarshal([]byte(line), &h) != nil || h.Type != "session" {
				return "", "", fmt.Errorf("pi session %s has no session header", sourceID)
			}
			sawHeader = true
			continue
		}
		entries = append(entries, line)
	}
	if err := sc.Err(); err != nil {
		return "", "", err
	}
	if !sawHeader {
		return "", "", fmt.Errorf("pi session %s is empty or invalid", sourceID)
	}

	newID = NewSessionID()
	now := time.Now().UTC()
	ts := now.Format("2006-01-02T15:04:05.000Z")
	fileTs := strings.NewReplacer(":", "-", ".", "-").Replace(ts)
	newPath = filepath.Join(targetDir, fileTs+"_"+newID+".jsonl")
	header := map[string]any{
		"type":          "session",
		"version":       3,
		"id":            newID,
		"timestamp":     ts,
		"cwd":           target,
		"parentSession": srcPath,
	}
	rawHeader, err := json.Marshal(header)
	if err != nil {
		return "", "", err
	}
	f, err := os.OpenFile(newPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return "", "", err
	}
	w := bufio.NewWriter(f)
	writeLine := func(line []byte) error {
		if _, err := w.Write(line); err != nil {
			return err
		}
		return w.WriteByte('\n')
	}
	if err := writeLine(rawHeader); err != nil {
		f.Close()
		_ = os.Remove(newPath)
		return "", "", err
	}
	for _, line := range entries {
		if err := writeLine([]byte(line)); err != nil {
			f.Close()
			_ = os.Remove(newPath)
			return "", "", err
		}
	}
	if err := w.Flush(); err != nil {
		f.Close()
		_ = os.Remove(newPath)
		return "", "", err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(newPath)
		return "", "", err
	}
	return newID, newPath, nil
}
