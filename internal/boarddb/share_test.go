package boarddb

import (
	"database/sql"
	"path/filepath"
	"testing"
)

func shareTestStore(t *testing.T) *Store {
	t.Helper()
	st, err := Open(filepath.Join(t.TempDir(), "board.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	if _, err := st.CreateTask(map[string]any{"id": "T-1", "title": "统计"}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateArtifact(map[string]any{
		"id": "A-1", "task_id": "T-1", "title": "报告", "kind": "html",
		"filename": "r.html", "storage_path": "T-1/A-1/r.html",
	}); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"s1", "s2"} {
		if _, err := st.CreateShare(map[string]any{
			"id": id, "artifact_id": "A-1", "token_hash": "token-" + id, "created_by": "test",
		}); err != nil {
			t.Fatal(err)
		}
	}
	return st
}

func shareRowPVUV(t *testing.T, st *Store, id string) (int64, int64) {
	t.Helper()
	shares, err := st.ListShares()
	if err != nil {
		t.Fatal(err)
	}
	for _, share := range shares {
		if share["id"] != id {
			continue
		}
		pv, _ := share["pv"].(int64)
		uv, _ := share["uv"].(int64)
		return pv, uv
	}
	t.Fatalf("share %s not listed: %+v", id, shares)
	return 0, 0
}

// TestShareVisitTotalsCrossShareDedup covers the storage arithmetic: row-level
// UV stays per-share (visitor_hash), while totals.uv deduplicates the same
// anonymous visitor across shares via visitor_global_hash. Rows without a
// global hash (legacy) are counted by their (share, visitor) pair.
func TestShareVisitTotalsCrossShareDedup(t *testing.T) {
	st := shareTestStore(t)

	want := func(pv, uv int64) {
		t.Helper()
		gotPV, gotUV, err := st.ShareVisitTotals()
		if err != nil {
			t.Fatal(err)
		}
		if gotPV != pv || gotUV != uv {
			t.Fatalf("totals pv/uv = %d/%d, want %d/%d", gotPV, gotUV, pv, uv)
		}
	}

	// One visitor opens both shares: two opens, one global visitor.
	if err := st.RecordShareVisit("s1", "row-s1-a", "global-a"); err != nil {
		t.Fatal(err)
	}
	if err := st.RecordShareVisit("s2", "row-s2-a", "global-a"); err != nil {
		t.Fatal(err)
	}
	want(2, 1)
	if pv, uv := shareRowPVUV(t, st, "s1"); pv != 1 || uv != 1 {
		t.Fatalf("s1 row pv/uv = %d/%d, want 1/1", pv, uv)
	}
	if pv, uv := shareRowPVUV(t, st, "s2"); pv != 1 || uv != 1 {
		t.Fatalf("s2 row pv/uv = %d/%d, want 1/1", pv, uv)
	}

	// Repeated open on one share: PV only.
	if err := st.RecordShareVisit("s1", "row-s1-a", "global-a"); err != nil {
		t.Fatal(err)
	}
	want(3, 1)
	if pv, uv := shareRowPVUV(t, st, "s1"); pv != 2 || uv != 1 {
		t.Fatalf("s1 row after repeat = %d/%d, want 2/1", pv, uv)
	}

	// Second visitor: new global UV.
	if err := st.RecordShareVisit("s2", "row-s2-b", "global-b"); err != nil {
		t.Fatal(err)
	}
	want(4, 2)

	// Legacy rows predate visitor_global_hash: they count per share (same as
	// the old row-sum fallback) and cannot be deduplicated retroactively.
	if _, err := st.db.Exec(`INSERT INTO artifact_share_visitors(share_id,visitor_hash,
		visitor_global_hash,hits,first_seen,last_seen) VALUES('s1','legacy-a','',2,'t','t')`); err != nil {
		t.Fatal(err)
	}
	want(6, 3)
	if pv, uv := shareRowPVUV(t, st, "s1"); pv != 4 || uv != 2 {
		t.Fatalf("s1 row with legacy visitor = %d/%d, want 4/2", pv, uv)
	}
	if _, err := st.db.Exec(`INSERT INTO artifact_share_visitors(share_id,visitor_hash,
		visitor_global_hash,hits,first_seen,last_seen) VALUES('s2','legacy-b','',1,'t','t')`); err != nil {
		t.Fatal(err)
	}
	want(7, 4)
}

// TestShareVisitorGlobalColumnMigration opens a board created before
// cross-share dedup existed: Open must add visitor_global_hash, keep legacy
// rows (empty key) and leave RecordShareVisit/ShareVisitTotals working.
func TestShareVisitorGlobalColumnMigration(t *testing.T) {
	path := filepath.Join(t.TempDir(), "board.db")
	raw, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := raw.Exec(`CREATE TABLE artifact_share_visitors (
		share_id TEXT NOT NULL,
		visitor_hash TEXT NOT NULL,
		hits INTEGER NOT NULL DEFAULT 0,
		first_seen TEXT NOT NULL DEFAULT '',
		last_seen TEXT NOT NULL DEFAULT '',
		PRIMARY KEY (share_id, visitor_hash))`); err != nil {
		raw.Close()
		t.Fatal(err)
	}
	if _, err := raw.Exec(`INSERT INTO artifact_share_visitors(share_id,visitor_hash,hits,first_seen,last_seen)
		VALUES('old-share','legacy-hash',3,'2026-01-01 00:00:00','2026-01-01 00:00:00')`); err != nil {
		raw.Close()
		t.Fatal(err)
	}
	raw.Close()

	st, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	var global string
	var hits int64
	if err := st.db.QueryRow(`SELECT visitor_global_hash,hits FROM artifact_share_visitors
		WHERE share_id='old-share' AND visitor_hash='legacy-hash'`).Scan(&global, &hits); err != nil {
		t.Fatalf("legacy row lost after migration: %v", err)
	}
	if global != "" || hits != 3 {
		t.Fatalf("legacy row after migration = %q/%d, want \"\"/3", global, hits)
	}
	pv, uv, err := st.ShareVisitTotals()
	if err != nil {
		t.Fatal(err)
	}
	if pv != 3 || uv != 1 {
		t.Fatalf("legacy totals = %d/%d, want 3/1", pv, uv)
	}

	// The migrated table accepts new-format writes and aggregates them.
	if err := st.RecordShareVisit("old-share", "new-hash", "global-hash"); err != nil {
		t.Fatalf("RecordShareVisit after migration: %v", err)
	}
	pv, uv, err = st.ShareVisitTotals()
	if err != nil {
		t.Fatal(err)
	}
	if pv != 4 || uv != 2 {
		t.Fatalf("totals after new visit = %d/%d, want 4/2", pv, uv)
	}

	// Opening again is idempotent (ALTER skipped, legacy rows intact).
	st.Close()
	reopened, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	pv, uv, err = reopened.ShareVisitTotals()
	if err != nil {
		t.Fatal(err)
	}
	if pv != 4 || uv != 2 {
		t.Fatalf("totals after reopen = %d/%d, want 4/2", pv, uv)
	}
}
