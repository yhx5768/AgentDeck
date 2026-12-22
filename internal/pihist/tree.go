package pihist

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"sort"
	"strings"
	"time"
)

// BranchInfo describes one branch tip of a Pi session tree, used by the
// AgentDeck Pi-tree viewer/switcher.
type BranchInfo struct {
	LeafID    string    `json:"leaf_id"`
	TipID     string    `json:"tip_id"`
	Active    bool      `json:"active"`
	Title     string    `json:"title"`
	Preview   string    `json:"preview"`
	Messages  int       `json:"messages"`
	UpdatedAt time.Time `json:"updated_at"`
}

type treeNode struct {
	Type      string          `json:"type"`
	ID        string          `json:"id"`
	ParentID  string          `json:"parentId"`
	Timestamp string          `json:"timestamp"`
	Summary   string          `json:"summary"`
	Message   json.RawMessage `json:"message"`
	ts        time.Time
	index     int
}

func readTreeNodes(path string) ([]treeNode, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var nodes []treeNode
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 1024*1024), 64*1024*1024)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		var n treeNode
		if json.Unmarshal([]byte(line), &n) != nil {
			continue
		}
		if n.Type == "session" {
			continue
		}
		if n.ID == "" {
			continue
		}
		n.ts = parseTimeISO(n.Timestamp)
		n.index = len(nodes)
		nodes = append(nodes, n)
	}
	if err := sc.Err(); err != nil {
		return nil, err
	}
	return nodes, nil
}

func cleanBranchText(s string) string {
	s = strings.Join(strings.Fields(s), " ")
	return strings.TrimSpace(s)
}

func truncateRunesPlain(s string, max int) string {
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	return string(r[:max]) + "…"
}

// treeMessagePreview returns the display text of one message node. User text
// gets the handoff prefix stripped; assistant messages expose their text
// blocks only (thinking/tool calls are not branch previews).
func treeMessagePreview(raw json.RawMessage) (role, text string) {
	if len(raw) == 0 {
		return "", ""
	}
	var msg WireMessage
	if json.Unmarshal(raw, &msg) != nil {
		return "", ""
	}
	switch msg.Role {
	case "user":
		return "user", strings.TrimSpace(stripHandoffWrapper(msg.Text()))
	case "assistant":
		if msg.StopReason == "error" || msg.StopReason == "aborted" {
			return "assistant", ""
		}
		var parts []string
		for _, b := range msg.Blocks() {
			if b.Type == "text" && strings.TrimSpace(b.Text) != "" {
				parts = append(parts, b.Text)
			}
		}
		return "assistant", strings.TrimSpace(strings.Join(parts, "\n"))
	}
	return msg.Role, ""
}

type branchCandidate struct {
	info      BranchInfo
	leafIndex int
}

// ListBranchesIn lists the distinct conversation branch tips of a Pi session
// file. Auxiliary trailing entries (session_info/custom/label/...) do not
// create fake branches: each leaf is mapped to the last user/assistant message
// on its root path and deduplicated by that tip id. The file's active leaf
// (Pi's SessionManager treats the last entry as the current leaf) is marked
// Active.
func ListBranchesIn(home, id string) ([]BranchInfo, string, error) {
	path, ok := FindSessionPath(home, id)
	if !ok {
		return nil, "", fmt.Errorf("pi session %s not found under %s", id, home)
	}
	nodes, err := readTreeNodes(path)
	if err != nil {
		return nil, "", err
	}
	if len(nodes) == 0 {
		return []BranchInfo{}, "", nil
	}
	byID := make(map[string]int, len(nodes))
	childCount := map[string]int{}
	for i := range nodes {
		byID[nodes[i].ID] = i
		if p := nodes[i].ParentID; p != "" {
			childCount[p]++
		}
	}
	activeLeaf := nodes[len(nodes)-1].ID
	cands := map[string]branchCandidate{}
	for i := range nodes {
		n := nodes[i]
		if childCount[n.ID] > 0 {
			continue
		}
		// Walk root→leaf.
		var chain []treeNode
		seen := map[string]bool{}
		for cur := i; cur >= 0; {
			if seen[nodes[cur].ID] {
				break
			}
			seen[nodes[cur].ID] = true
			chain = append(chain, nodes[cur])
			pid := nodes[cur].ParentID
			if pid == "" {
				break
			}
			next, ok := byID[pid]
			if !ok {
				break
			}
			cur = next
		}
		title, preview, tipID := "", "", ""
		messages := 0
		var updated time.Time
		for j := len(chain) - 1; j >= 0; j-- {
			e := chain[j]
			switch e.Type {
			case "message":
				role, text := treeMessagePreview(e.Message)
				if role != "user" && role != "assistant" {
					continue
				}
				messages++
				tipID = e.ID
				if !e.ts.IsZero() {
					updated = e.ts
				}
				if text != "" {
					clean := cleanBranchText(text)
					if title == "" {
						title = truncateRunesPlain(clean, 60)
					}
					preview = truncateRunesPlain(clean, 180)
				}
			case "compaction", "branch_summary":
				if s := cleanBranchText(e.Summary); s != "" {
					if title == "" {
						title = truncateRunesPlain(s, 60)
					}
					preview = truncateRunesPlain(s, 180)
				}
			}
		}
		if tipID == "" || messages == 0 {
			continue
		}
		if title == "" {
			title = "Pi 分支"
		}
		info := BranchInfo{
			LeafID: n.ID, TipID: tipID, Active: n.ID == activeLeaf,
			Title: title, Preview: preview, Messages: messages, UpdatedAt: updated,
		}
		prev, ok := cands[tipID]
		if !ok || (info.Active && !prev.info.Active) || (!prev.info.Active && i > prev.leafIndex) {
			cands[tipID] = branchCandidate{info: info, leafIndex: i}
		}
	}
	branches := make([]BranchInfo, 0, len(cands))
	for _, c := range cands {
		branches = append(branches, c.info)
	}
	sort.Slice(branches, func(i, j int) bool {
		if branches[i].Active != branches[j].Active {
			return branches[i].Active
		}
		if !branches[i].UpdatedAt.Equal(branches[j].UpdatedAt) {
			return branches[i].UpdatedAt.After(branches[j].UpdatedAt)
		}
		return branches[i].LeafID < branches[j].LeafID
	})
	return branches, activeLeaf, nil
}

// SwitchBranchIn makes targetLeaf the session's active branch without
// rewriting existing history: it appends an invisible Pi `custom` entry
// (parentId = targetLeaf) at the end of the file. Pi's SessionManager treats
// the last entry as the leaf, ignores custom entries in LLM context, and its
// TUI has no renderer for our customType, so future turns continue from the
// chosen branch while abandoned branches remain intact in the same file.
func SwitchBranchIn(home, id, targetLeaf string) error {
	targetLeaf = strings.TrimSpace(targetLeaf)
	if targetLeaf == "" {
		return fmt.Errorf("missing target leaf")
	}
	path, ok := FindSessionPath(home, id)
	if !ok {
		return fmt.Errorf("pi session %s not found under %s", id, home)
	}
	nodes, err := readTreeNodes(path)
	if err != nil {
		return err
	}
	used := make(map[string]bool, len(nodes))
	found := false
	for i := range nodes {
		used[nodes[i].ID] = true
		if nodes[i].ID == targetLeaf {
			found = true
		}
	}
	if !found {
		return fmt.Errorf("unknown pi branch leaf: %s", targetLeaf)
	}
	now := time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	entry := map[string]any{
		"type":       "custom",
		"id":         generatedEntryID(used),
		"parentId":   targetLeaf,
		"timestamp":  now,
		"customType": "cc-webui.branch-switch",
		"data":       map[string]any{"switched_at": now},
	}
	raw, err := json.Marshal(entry)
	if err != nil {
		return err
	}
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
	_, err = out.Write(append(raw, '\n'))
	return err
}
