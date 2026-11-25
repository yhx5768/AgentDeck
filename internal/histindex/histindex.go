// Package histindex is the local full-text index for session history
// (SQLite FTS5). It stores one row per searchable message fragment and answers
// BM25-ranked queries with role / time / session filters.
//
// The index deliberately keeps only the text a human would search for:
// user / assistant / peer text plus tool names and a short command summary.
// Tool results, diffs, logs, thinking blocks and images are not indexed.
//
// Chinese needs special handling: FTS5's unicode61 tokenizer treats a run of
// CJK characters as ONE token, so searching "历史" inside "这是历史压缩" finds
// nothing. We therefore store a segmented copy of the text (one CJK character
// per token) in the indexed column and build phrase queries from the raw
// query ("历史" → "历 史"). BM25 then ranks by character terms while phrases
// preserve substring semantics. The original text is kept in an UNINDEXED
// column so snippets are produced from readable text, not the spaced copy.
package histindex

import (
	"database/sql"
	"errors"
	"html"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"

	_ "modernc.org/sqlite"
)

// Doc is one searchable fragment extracted from a canonical replay event.
type Doc struct {
	SessionID  string
	EventIndex int
	Round      int
	Ts         int64 // unix milliseconds
	Role       string
	Kind       string // text | tool
	Tool       string
	Text       string
}

// Hit is one query result.
type Hit struct {
	SessionID  string  `json:"session_id"`
	EventIndex int     `json:"event_index"`
	Round      int     `json:"round"`
	Ts         int64   `json:"ts"`
	Role       string  `json:"role"`
	Kind       string  `json:"kind"`
	Tool       string  `json:"tool,omitempty"`
	Snippet    string  `json:"snippet"`
	Score      float64 `json:"score"`
}

// Query is a search request. Zero values mean "no filter".
type Query struct {
	Text      string
	SessionID string
	Roles     []string
	Since     int64
	Until     int64
	Limit     int
}

// SessionInfo is the per-session index state.
type SessionInfo struct {
	SessionID   string `json:"session_id"`
	Fingerprint string `json:"fingerprint"`
	Docs        int    `json:"docs"`
	IndexedAt   int64  `json:"indexed_at"` // unix milliseconds
}

// Stats is the index-wide summary.
type Stats struct {
	Sessions    int   `json:"sessions"`
	Docs        int   `json:"docs"`
	SizeBytes   int64 `json:"size_bytes"`
	Path        string
	LastQueryMs int64 `json:"last_query_ms"`
	Queries     int64 `json:"queries"`
}

// ErrNoTerms is returned when a query contains nothing FTS can index (e.g.
// only punctuation). Callers map it to a 400 rather than a 500.
var ErrNoTerms = errors.New("query has no searchable terms")

// Store is the SQLite-backed index.
type Store struct {
	db   *sql.DB
	path string

	// writeMu serializes schema setup and session replacement. Builds run in a
	// background goroutine while searches may still hit the DB; WAL mode lets
	// those proceed concurrently.
	writeMu sync.Mutex

	lastQueryMs atomic.Int64
	queries     atomic.Int64
}

const schema = `
CREATE TABLE IF NOT EXISTS index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '');
INSERT INTO index_meta(key, value) VALUES ('version', '1')
  ON CONFLICT(key) DO UPDATE SET value = excluded.value;

-- index_sessions records the fingerprint (transcript size+mtime plus stored
-- event-log size+mtime) that was indexed, so an unchanged session is never
-- re-read. Rebuilding one session replaces only its own rows.
CREATE TABLE IF NOT EXISTS index_sessions (
  session_id TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL DEFAULT '',
  docs INTEGER NOT NULL DEFAULT 0,
  indexed_at INTEGER NOT NULL DEFAULT 0
);

-- body is the original, readable text (UNINDEXED, used for snippets); search
-- is the CJK-segmented copy that FTS actually tokenizes. Extra columns are
-- UNINDEXED metadata used for filters and projection.
CREATE VIRTUAL TABLE IF NOT EXISTS docs USING fts5(
  body UNINDEXED,
  search,
  session_id UNINDEXED,
  role UNINDEXED,
  kind UNINDEXED,
  round UNINDEXED,
  ts UNINDEXED,
  event_index UNINDEXED,
  tool UNINDEXED,
  tokenize = 'unicode61'
);
`

// Open opens (or creates) the index at path.
func Open(path string) (*Store, error) {
	if strings.TrimSpace(path) == "" {
		return nil, errors.New("histindex: empty path")
	}
	dsn := path + "?_pragma=busy_timeout(5000)"
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	// WAL lets searches run while a background session rebuild is in flight;
	// write transactions are still serialized by writeMu.
	db.SetMaxOpenConns(4)
	if _, err := db.Exec(`PRAGMA journal_mode = WAL`); err != nil {
		db.Close()
		return nil, err
	}
	if _, err := db.Exec(schema); err != nil {
		db.Close()
		return nil, err
	}
	return &Store{db: db, path: path}, nil
}

func (s *Store) Close() error {
	if s == nil || s.db == nil {
		return nil
	}
	return s.db.Close()
}

// Path returns the on-disk database path.
func (s *Store) Path() string { return s.path }

// Session returns the recorded index state for one session.
func (s *Store) Session(sessionID string) (SessionInfo, bool, error) {
	var info SessionInfo
	err := s.db.QueryRow(`SELECT session_id, fingerprint, docs, indexed_at FROM index_sessions WHERE session_id = ?`, sessionID).
		Scan(&info.SessionID, &info.Fingerprint, &info.Docs, &info.IndexedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return SessionInfo{}, false, nil
	}
	if err != nil {
		return SessionInfo{}, false, err
	}
	return info, true, nil
}

// Sessions lists every session with an index entry.
func (s *Store) Sessions() ([]SessionInfo, error) {
	rows, err := s.db.Query(`SELECT session_id, fingerprint, docs, indexed_at FROM index_sessions ORDER BY indexed_at DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []SessionInfo
	for rows.Next() {
		var info SessionInfo
		if err := rows.Scan(&info.SessionID, &info.Fingerprint, &info.Docs, &info.IndexedAt); err != nil {
			return nil, err
		}
		out = append(out, info)
	}
	return out, rows.Err()
}

// ReplaceSession atomically swaps all rows of one session for docs.
func (s *Store) ReplaceSession(sessionID, fingerprint string, docs []Doc) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()

	// FTS5 supports DELETE by scanning the (contentful) virtual table.
	if _, err := tx.Exec(`DELETE FROM docs WHERE session_id = ?`, sessionID); err != nil {
		return err
	}
	stmt, err := tx.Prepare(`INSERT INTO docs(body, search, session_id, role, kind, round, ts, event_index, tool)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
	if err != nil {
		return err
	}
	defer stmt.Close()
	n := 0
	for _, d := range docs {
		if strings.TrimSpace(d.Text) == "" {
			continue
		}
		if _, err := stmt.Exec(d.Text, segmentCJK(d.Text), d.SessionID, d.Role, d.Kind, d.Round, d.Ts, d.EventIndex, d.Tool); err != nil {
			return err
		}
		n++
	}
	if _, err := tx.Exec(`INSERT INTO index_sessions(session_id, fingerprint, docs, indexed_at)
		VALUES (?, ?, ?, ?)
		ON CONFLICT(session_id) DO UPDATE SET
		  fingerprint = excluded.fingerprint, docs = excluded.docs, indexed_at = excluded.indexed_at`,
		sessionID, fingerprint, n, time.Now().UnixMilli()); err != nil {
		return err
	}
	return tx.Commit()
}

// DeleteSession drops one session's rows (used when a session is deleted or
// its transcript is rewind-truncated; the next build repopulates it).
func (s *Store) DeleteSession(sessionID string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	tx, err := s.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`DELETE FROM docs WHERE session_id = ?`, sessionID); err != nil {
		return err
	}
	if _, err := tx.Exec(`DELETE FROM index_sessions WHERE session_id = ?`, sessionID); err != nil {
		return err
	}
	return tx.Commit()
}

// Search runs one BM25 query. Lower Score = better (SQLite's bm25 returns
// negative values; ORDER BY ASC therefore puts the best matches first).
func (s *Store) Search(q Query) ([]Hit, error) {
	match, err := buildMatch(q.Text)
	if err != nil {
		return nil, err
	}
	if q.Limit <= 0 {
		q.Limit = 20
	}
	if q.Limit > 100 {
		q.Limit = 100
	}

	var where []string
	args := []any{match}
	if q.SessionID != "" {
		where = append(where, "session_id = ?")
		args = append(args, q.SessionID)
	}
	if len(q.Roles) > 0 {
		marks := make([]string, len(q.Roles))
		for i, r := range q.Roles {
			marks[i] = "?"
			args = append(args, r)
		}
		where = append(where, "role IN ("+strings.Join(marks, ",")+")")
	}
	if q.Since > 0 {
		where = append(where, "ts >= ?")
		args = append(args, q.Since)
	}
	if q.Until > 0 {
		where = append(where, "ts <= ?")
		args = append(args, q.Until)
	}

	sqlText := `SELECT session_id, role, kind, round, ts, event_index, tool, body, bm25(docs) AS score
		FROM docs WHERE docs MATCH ?`
	if len(where) > 0 {
		sqlText += " AND " + strings.Join(where, " AND ")
	}
	sqlText += ` ORDER BY score ASC, ts DESC LIMIT ?`
	args = append(args, q.Limit)

	started := time.Now()
	rows, err := s.db.Query(sqlText, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	hits := make([]Hit, 0, q.Limit)
	for rows.Next() {
		var h Hit
		var body string
		if err := rows.Scan(&h.SessionID, &h.Role, &h.Kind, &h.Round, &h.Ts, &h.EventIndex, &h.Tool, &body, &h.Score); err != nil {
			return nil, err
		}
		h.Snippet = snippet(body, q.Text)
		hits = append(hits, h)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	s.lastQueryMs.Store(time.Since(started).Milliseconds())
	s.queries.Add(1)
	return hits, nil
}

// Stats reports index size and query counters. SizeBytes includes the WAL
// sidecar: an active writer's WAL is part of the real disk footprint.
func (s *Store) Stats() (Stats, error) {
	st := Stats{Path: s.path, LastQueryMs: s.lastQueryMs.Load(), Queries: s.queries.Load()}
	// index_sessions is tiny and tracks the row count per session; summing it
	// avoids a full scan of the FTS table on every search response (the stats
	// endpoint calls this, and so does every query's metadata block).
	if err := s.db.QueryRow(`SELECT COALESCE(SUM(docs), 0) FROM index_sessions`).Scan(&st.Docs); err != nil {
		return st, err
	}
	if err := s.db.QueryRow(`SELECT count(*) FROM index_sessions`).Scan(&st.Sessions); err != nil {
		return st, err
	}
	for _, p := range []string{s.path, s.path + "-wal", s.path + "-shm"} {
		if fi, err := os.Stat(p); err == nil {
			st.SizeBytes += fi.Size()
		}
	}
	return st, nil
}

// isCJK reports whether r should be segmented into its own token so that
// substring queries work on unsegmented CJK text.
func isCJK(r rune) bool {
	return unicode.Is(unicode.Han, r) || unicode.Is(unicode.Hiragana, r) ||
		unicode.Is(unicode.Katakana, r) || unicode.Is(unicode.Hangul, r)
}

// segmentCJK inserts spaces around each CJK character. FTS5's unicode61
// tokenizer then sees one token per character, so a phrase query can match an
// exact substring regardless of word boundaries.
func segmentCJK(s string) string {
	var b strings.Builder
	b.Grow(len(s) * 2)
	for _, r := range s {
		if isCJK(r) {
			b.WriteByte(' ')
			b.WriteRune(r)
			b.WriteByte(' ')
		} else {
			b.WriteRune(r)
		}
	}
	return b.String()
}

// containsCJK reports whether the string has any CJK rune.
func containsCJK(s string) bool {
	for _, r := range s {
		if isCJK(r) {
			return true
		}
	}
	return false
}

// asciiWord reports whether a token is safe to use as a bare FTS prefix term.
// Hyphens/dots are excluded deliberately: FTS5 parses "foo-bar" as a boolean
// expression, not a literal token.
func asciiWord(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if r >= 128 || !(unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_') {
			return false
		}
	}
	return true
}

// quoteToken wraps arbitrary input in an FTS5 phrase, dropping embedded
// quotes (which would otherwise terminate the phrase early).
func quoteToken(s string) string {
	return `"` + strings.ReplaceAll(s, `"`, " ") + `"`
}

// hasWordChar reports whether a token contains at least one letter/digit that
// FTS will actually index (pure punctuation would build an empty phrase).
func hasWordChar(s string) bool {
	for _, r := range s {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			return true
		}
	}
	return false
}

// buildMatch turns a user query into an FTS5 MATCH expression. Every token is
// quoted, so FTS operators (AND/OR/NEAR/-) in user input are treated as text
// rather than syntax.
func buildMatch(text string) (string, error) {
	fields := strings.FieldsFunc(text, unicode.IsSpace)
	var clauses []string
	for _, f := range fields {
		f = strings.ReplaceAll(f, `"`, " ")
		f = strings.TrimSpace(f)
		if f == "" {
			continue
		}
		if !hasWordChar(f) {
			continue
		}
		if asciiWord(f) {
			// Prefix matching makes "comm" find "command" without hurting
			// precision much; CJK uses phrases below.
			clauses = append(clauses, f+"*")
			continue
		}
		if !containsCJK(f) {
			clauses = append(clauses, quoteToken(f))
			continue
		}
		toks := strings.Fields(segmentCJK(f))
		if len(toks) == 0 {
			continue
		}
		clauses = append(clauses, quoteToken(strings.Join(toks, " ")))
	}
	if len(clauses) == 0 {
		return "", ErrNoTerms
	}
	return strings.Join(clauses, " AND "), nil
}

// queryTerms returns the raw user terms for snippet highlighting.
func queryTerms(text string) []string {
	fields := strings.FieldsFunc(text, unicode.IsSpace)
	out := make([]string, 0, len(fields))
	for _, f := range fields {
		f = strings.TrimSpace(f)
		if f != "" {
			out = append(out, f)
		}
	}
	return out
}

// snippet builds an HTML-escaped, <mark>-highlighted window around the first
// query term found in body. The caller can render it directly.
func snippet(body, query string) string {
	const radius = 90
	if body == "" {
		return ""
	}
	terms := queryTerms(query)
	lower := strings.ToLower(body)
	best := -1
	bestLen := 0
	for _, t := range terms {
		lt := strings.ToLower(t)
		if lt == "" {
			continue
		}
		if i := strings.Index(lower, lt); i >= 0 && (best < 0 || i < best || (i == best && len(lt) > bestLen)) {
			best, bestLen = i, len(lt)
		}
	}
	if best < 0 {
		best = 0
	}
	// Expand the window on rune boundaries so a cut never splits a character.
	start := best
	for start > 0 && runeCount(body[start:best]) < radius {
		start--
	}
	end := best + bestLen
	for end < len(body) && runeCount(body[best:end]) < radius*2 {
		end++
	}
	// Align to rune boundaries.
	for start < len(body) && !utf8Start(body[start]) {
		start++
	}
	for end < len(body) && !utf8Start(body[end]) {
		end++
	}
	window := body[start:end]

	var b strings.Builder
	if start > 0 {
		b.WriteString("…")
	}
	// Highlight all query terms inside the window (case-insensitive).
	rest := window
	lowerRest := strings.ToLower(rest)
	for {
		idx, ln := -1, 0
		for _, t := range terms {
			lt := strings.ToLower(t)
			if lt == "" {
				continue
			}
			if i := strings.Index(lowerRest, lt); i >= 0 && (idx < 0 || i < idx || (i == idx && len(lt) > ln)) {
				idx, ln = i, len(lt)
			}
		}
		if idx < 0 {
			b.WriteString(html.EscapeString(rest))
			break
		}
		b.WriteString(html.EscapeString(rest[:idx]))
		b.WriteString("<mark>")
		b.WriteString(html.EscapeString(rest[idx : idx+ln]))
		b.WriteString("</mark>")
		rest = rest[idx+ln:]
		lowerRest = strings.ToLower(rest)
	}
	if end < len(body) {
		b.WriteString("…")
	}
	return b.String()
}

func runeCount(s string) int {
	n := 0
	for range s {
		n++
	}
	return n
}

// utf8Start reports whether b is a UTF-8 leading byte.
func utf8Start(b byte) bool { return b&0xC0 != 0x80 }
