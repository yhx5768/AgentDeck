package codexhist

import (
	"bufio"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

// Codex conversation rewind support: locate the user message of a turn in the
// rollout, truncate the rollout before that turn, and drop the CLI's derived
// history projections so it rebuilds them from the truncated file on next load.
//
// Codex has no file checkpoint surface (no `--rewind-files` equivalent), so
// unlike claude/opencode a rewind here is conversation-only: the CLI's own
// rollout is the execution history and must be truncated for `exec resume` to
// continue from the rolled-back state.

const (
	// checkpointClockGrace accounts for small differences between the runner's
	// turn-start clock and the rollout line timestamp.
	checkpointClockGrace = 2 * time.Second

	threadHistoryDBName = "thread_history_1.sqlite"
	turnMetadataDBName  = "turn_metadata_1.sqlite"
)

// RolloutUser is one real user prompt found in a rollout file.
type RolloutUser struct {
	Line      int // 0-based line index in the rollout
	TS        time.Time
	MessageID string // response_item message id (msg_…)
	TurnID    string // internal_chat_message_metadata_passthrough.turn_id
	Text      string
}

// RolloutCheckpoint is the rewind address for a user turn captured from a
// rollout. Checkpoint is MessageID when present, falling back to TurnID.
type RolloutCheckpoint struct {
	Checkpoint string
	MessageID  string
	TurnID     string
	Text       string
	Line       int
	TS         time.Time
}

type rolloutEvent struct {
	line   int
	typ    string // task_started | task_complete
	turnID string
}

type rolloutScan struct {
	lineOffsets []int64 // start byte offset of every line
	size        int64
	users       []RolloutUser
	events      []rolloutEvent
}

func scanRolloutFile(path string) (*rolloutScan, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	scan := &rolloutScan{}
	r := bufio.NewReaderSize(f, 1<<20)
	var offset int64
	for {
		raw, readErr := r.ReadBytes('\n')
		if len(raw) > 0 {
			lineIdx := len(scan.lineOffsets)
			scan.lineOffsets = append(scan.lineOffsets, offset)
			offset += int64(len(raw))

			trimmed := strings.TrimRight(string(raw), "\r\n")
			if trimmed != "" {
				var env struct {
					Timestamp string          `json:"timestamp"`
					Ordinal   int             `json:"ordinal"`
					Type      string          `json:"type"`
					Payload   json.RawMessage `json:"payload"`
				}
				if json.Unmarshal([]byte(trimmed), &env) == nil {
					ts := parseTimestamp(env.Timestamp)
					switch env.Type {
					case "response_item":
						var it responsePayload
						if json.Unmarshal(env.Payload, &it) == nil &&
							it.Type == "message" && it.Role == "user" && isRealUser(it) {
							scan.users = append(scan.users, RolloutUser{
								Line:      lineIdx,
								TS:        ts,
								MessageID: it.ID,
								TurnID:    it.Meta.TurnID,
								Text:      userText(it.Content),
							})
						}
					case "event_msg":
						var ev struct {
							Type            string `json:"type"`
							TurnID          string `json:"turn_id"`
							TurnAttribution *struct {
								TurnID string `json:"turn_id"`
							} `json:"turn_attribution"`
						}
						if json.Unmarshal(env.Payload, &ev) == nil &&
							(ev.Type == "task_started" || ev.Type == "task_complete") {
							turnID := ev.TurnID
							if turnID == "" && ev.TurnAttribution != nil {
								turnID = ev.TurnAttribution.TurnID
							}
							scan.events = append(scan.events, rolloutEvent{
								line: lineIdx, typ: ev.Type, turnID: turnID,
							})
						}
					}
				}
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return nil, readErr
		}
	}
	scan.size = offset
	return scan, nil
}

func normalizePrompt(s string) string {
	return strings.TrimSpace(strings.ReplaceAll(s, "\r\n", "\n"))
}

func userTimeAllows(u RolloutUser, since time.Time) bool {
	if since.IsZero() || u.TS.IsZero() {
		return true
	}
	return !u.TS.Before(since.Add(-checkpointClockGrace))
}

// LastUserCheckpoint finds the most recent real user message of the thread's
// rollout matching the prompt the runner just sent, and returns its rewind
// checkpoint (message id, falling back to turn id). since guards against
// restamping an older matching prompt when the turn failed before writing a
// rollout line; pass the zero time to disable the time window (tests).
//
// Exact normalized-text matching is tried first. If the CLI wrapped/normalized
// the prompt so no exact match exists, the last real user prompt at/after since
// is used instead.
func LastUserCheckpoint(home, threadID, matchText string, since time.Time) (RolloutCheckpoint, bool) {
	path, ok := FindSessionPath(home, threadID)
	if !ok {
		return RolloutCheckpoint{}, false
	}
	scan, err := scanRolloutFile(path)
	if err != nil || len(scan.users) == 0 {
		return RolloutCheckpoint{}, false
	}
	want := normalizePrompt(matchText)
	best := -1
	for i, u := range scan.users {
		if !userTimeAllows(u, since) {
			continue
		}
		if want != "" && normalizePrompt(u.Text) == want {
			best = i
		}
	}
	if best < 0 && (want == "" || !since.IsZero()) {
		for i, u := range scan.users {
			if userTimeAllows(u, since) {
				best = i
			}
		}
	}
	if best < 0 {
		return RolloutCheckpoint{}, false
	}
	u := scan.users[best]
	cp := u.MessageID
	if cp == "" {
		cp = u.TurnID
	}
	if cp == "" {
		return RolloutCheckpoint{}, false
	}
	return RolloutCheckpoint{
		Checkpoint: cp,
		MessageID:  u.MessageID,
		TurnID:     u.TurnID,
		Text:       u.Text,
		Line:       u.Line,
		TS:         u.TS,
	}, true
}

// RolloutRewindPlan describes the exact prefix of a rollout to keep when
// rewinding to a user message. KeepLines lines ([0, KeepLines)) are kept and
// everything from there on is dropped.
type RolloutRewindPlan struct {
	Path          string
	TotalLines    int
	KeepLines     int
	RemovedLines  int
	KeepBytes     int64
	TargetLine    int
	TargetUser    RolloutUser
	TurnStartLine int // -1 when no task_started was found
	TurnID        string
	// HasUserPrompt reports whether any real user prompt remains in the kept
	// prefix (same role as claudehist.HasUserPrompt).
	HasUserPrompt bool
}

// PlanRolloutRewind computes where a rollout must be cut to remove the turn
// containing the user message addressed by checkpoint (message id, falling
// back to turn id). It does not modify the file.
//
// The cut lands before the target turn:
//   - normally right before the target turn's task_started line, folded back
//     to just after the previous turn's task_complete line so per-turn metadata
//     emitted between turns (e.g. thread_settings_applied) is dropped too —
//     matching the manual truncation procedure;
//   - if the immediately preceding turn was interrupted (has a task_started but
//     no task_complete), the cut stays before the target task_started so that
//     earlier incomplete turn is preserved.
func PlanRolloutRewind(path, checkpoint string) (*RolloutRewindPlan, error) {
	checkpoint = strings.TrimSpace(checkpoint)
	if checkpoint == "" {
		return nil, errors.New("checkpoint is required")
	}
	scan, err := scanRolloutFile(path)
	if err != nil {
		return nil, err
	}
	targetIdx := -1
	for i, u := range scan.users {
		if u.MessageID != "" && u.MessageID == checkpoint {
			targetIdx = i
		}
	}
	if targetIdx < 0 {
		for i, u := range scan.users {
			if u.TurnID != "" && u.TurnID == checkpoint {
				targetIdx = i
			}
		}
	}
	if targetIdx < 0 {
		return nil, fmt.Errorf("checkpoint %s not found in codex rollout", checkpoint)
	}
	target := scan.users[targetIdx]
	turnID := target.TurnID

	// Locate the target turn's task_started line (prefer the matching turn id,
	// falling back to the nearest preceding task_started for old rollouts).
	turnStart := -1
	if turnID != "" {
		for _, e := range scan.events {
			if e.line > target.Line {
				break
			}
			if e.typ != "task_started" {
				continue
			}
			if e.turnID == turnID || e.turnID == "" {
				turnStart = e.line
			}
		}
	}
	if turnStart < 0 {
		for _, e := range scan.events {
			if e.line > target.Line {
				break
			}
			if e.typ == "task_started" {
				turnStart = e.line
				if turnID == "" && e.turnID != "" {
					turnID = e.turnID
				}
			}
		}
	}

	refLine := target.Line
	if turnStart >= 0 {
		refLine = turnStart
	}
	prevComplete := -1
	for _, e := range scan.events {
		if e.line >= refLine {
			break
		}
		if e.typ == "task_complete" {
			prevComplete = e.line
		}
	}

	cut := target.Line
	if turnStart >= 0 {
		cut = turnStart
		if prevComplete >= 0 {
			interrupted := false
			for _, e := range scan.events {
				if e.line > prevComplete && e.line < turnStart && e.typ == "task_started" {
					interrupted = true
					break
				}
			}
			if !interrupted {
				cut = prevComplete + 1
			}
		}
	} else if prevComplete >= 0 {
		cut = prevComplete + 1
	}
	if cut > target.Line {
		cut = target.Line
	}
	if cut < 0 {
		cut = 0
	}

	total := len(scan.lineOffsets)
	if cut > total {
		cut = total
	}
	var keepBytes int64 = scan.size
	if cut < total {
		keepBytes = scan.lineOffsets[cut]
	}
	hasUser := false
	for _, u := range scan.users {
		if u.Line < cut {
			hasUser = true
			break
		}
	}
	return &RolloutRewindPlan{
		Path:          path,
		TotalLines:    total,
		KeepLines:     cut,
		RemovedLines:  total - cut,
		KeepBytes:     keepBytes,
		TargetLine:    target.Line,
		TargetUser:    target,
		TurnStartLine: turnStart,
		TurnID:        turnID,
		HasUserPrompt: hasUser,
	}, nil
}

// ApplyRolloutRewind atomically rewrites path to the prefix described by plan.
// It writes a temp file in the same directory and renames it over the rollout,
// preserving the original file mode, so a failed write never leaves a partial
// rollout behind.
func ApplyRolloutRewind(path string, plan *RolloutRewindPlan) error {
	if plan == nil {
		return errors.New("nil rewind plan")
	}
	fi, err := os.Stat(path)
	if err != nil {
		return err
	}
	if plan.KeepBytes < 0 || plan.KeepBytes > fi.Size() {
		return fmt.Errorf("codex rollout changed since plan (size %d, keep %d)", fi.Size(), plan.KeepBytes)
	}
	in, err := os.Open(path)
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".codex-rollout-rewind-*")
	if err != nil {
		_ = in.Close()
		return err
	}
	tmpName := tmp.Name()
	cleanup := func() {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
	}
	if _, err := io.CopyN(tmp, in, plan.KeepBytes); err != nil {
		_ = in.Close()
		cleanup()
		return err
	}
	_ = in.Close()
	if err := tmp.Sync(); err != nil {
		cleanup()
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Chmod(tmpName, fi.Mode().Perm()); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return nil
}

// TruncateRolloutAtCheckpoint pairs PlanRolloutRewind + ApplyRolloutRewind.
// Callers that need to back up the file first should use the two steps
// separately.
func TruncateRolloutAtCheckpoint(path, checkpoint string) (*RolloutRewindPlan, error) {
	plan, err := PlanRolloutRewind(path, checkpoint)
	if err != nil {
		return nil, err
	}
	if err := ApplyRolloutRewind(path, plan); err != nil {
		return nil, err
	}
	return plan, nil
}

// ProjectionCleanup counts the rows removed from codex's derived history
// databases for one thread.
type ProjectionCleanup struct {
	ThreadItems         int64
	ThreadTurns         int64
	ThreadRealtimeItems int64
	ProjectionStates    int64
	MetadataTurns       int64
	MetadataFacts       int64
}

// Total is the total number of removed projection rows.
func (c ProjectionCleanup) Total() int64 {
	return c.ThreadItems + c.ThreadTurns + c.ThreadRealtimeItems + c.ProjectionStates +
		c.MetadataTurns + c.MetadataFacts
}

// CleanThreadProjections removes the thread's rows from the codex CLI's
// derived databases (<home>/thread_history_1.sqlite and
// <home>/turn_metadata_1.sqlite). The CLIs rebuild them from the rollout on
// next load, so this is what makes a truncated rollout take effect. Missing
// databases/tables are skipped silently.
func CleanThreadProjections(home, threadID string) (ProjectionCleanup, error) {
	var out ProjectionCleanup
	threadID = strings.TrimSpace(threadID)
	if threadID == "" {
		return out, errors.New("empty thread id")
	}
	if err := cleanThreadHistoryDB(filepath.Join(home, threadHistoryDBName), threadID, &out); err != nil {
		return out, err
	}
	if err := cleanTurnMetadataDB(filepath.Join(home, turnMetadataDBName), threadID, &out); err != nil {
		return out, err
	}
	return out, nil
}

func openExistingSQLite(path string) (*sql.DB, bool, error) {
	if _, err := os.Stat(path); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, false, nil
		}
		return nil, false, err
	}
	db, err := sql.Open("sqlite", path+"?_pragma=busy_timeout(5000)")
	if err != nil {
		return nil, false, err
	}
	if err := db.Ping(); err != nil {
		_ = db.Close()
		return nil, false, err
	}
	return db, true, nil
}

func tableExists(tx *sql.Tx, name string) (bool, error) {
	var n int
	if err := tx.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?`, name).Scan(&n); err != nil {
		return false, err
	}
	return n > 0, nil
}

func cleanThreadHistoryDB(path, threadID string, out *ProjectionCleanup) error {
	db, ok, err := openExistingSQLite(path)
	if err != nil || !ok {
		return err
	}
	defer db.Close()
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	ops := []struct {
		table string
		query string
		dst   *int64
	}{
		{"thread_items", `DELETE FROM thread_items WHERE thread_id=?`, &out.ThreadItems},
		{"thread_turns", `DELETE FROM thread_turns WHERE thread_id=?`, &out.ThreadTurns},
		{"thread_realtime_items", `DELETE FROM thread_realtime_items WHERE thread_id=?`, &out.ThreadRealtimeItems},
		{"thread_history_projection_state", `DELETE FROM thread_history_projection_state WHERE thread_id=?`, &out.ProjectionStates},
	}
	for _, op := range ops {
		exists, err := tableExists(tx, op.table)
		if err != nil {
			return err
		}
		if !exists {
			continue
		}
		res, err := tx.Exec(op.query, threadID)
		if err != nil {
			return err
		}
		n, _ := res.RowsAffected()
		*op.dst += n
	}
	return tx.Commit()
}

func escapeLike(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return r.Replace(s)
}

func cleanTurnMetadataDB(path, threadID string, out *ProjectionCleanup) error {
	db, ok, err := openExistingSQLite(path)
	if err != nil || !ok {
		return err
	}
	defer db.Close()
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	turnsExists, err := tableExists(tx, "turns")
	if err != nil {
		return err
	}
	if !turnsExists {
		return tx.Commit()
	}
	factsExists, err := tableExists(tx, "facts")
	if err != nil {
		return err
	}
	// rollout is the thread id in current CLIs; accept a full rollout path too
	// for variants that store it there.
	like := "%" + escapeLike(threadID)
	where := `rollout = ? OR rollout LIKE ? ESCAPE '\'`
	if factsExists {
		res, err := tx.Exec(
			`DELETE FROM facts WHERE turn IN (SELECT id FROM turns WHERE `+where+`)`,
			threadID, like,
		)
		if err != nil {
			return err
		}
		n, _ := res.RowsAffected()
		out.MetadataFacts += n
	}
	res, err := tx.Exec(`DELETE FROM turns WHERE `+where, threadID, like)
	if err != nil {
		return err
	}
	n, _ := res.RowsAffected()
	out.MetadataTurns += n
	return tx.Commit()
}
