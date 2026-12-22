package server

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"runtime"
	"slices"
	"strings"
	"sync"

	"cc-webui/internal/store"
)

// Keep a compact index for the most recently viewed main agent. A long-lived
// agent has hundreds of MB of tool results; neither caching all bodies nor
// decoding the whole SQLite log per page is affordable. Search/handoff still
// use replayEvents, which returns complete bodies.
type replayIndex struct {
	mu      sync.Mutex
	id      string
	epoch   uint64
	seq     int64
	rows    []*replayRow
	control []*store.Event
	merged  []*store.Event
	hints   []replayHint
}

// A hint preserves the two consumers of offscreen history: unread jumps
// and Task*/TodoWrite folding. Keep exact absolute offsets in the merged
// timeline; tool output and trajectory details page in only on demand.
type replayHint struct {
	Index  int          `json:"index"`
	Ts     int64        `json:"ts,omitempty"`
	Unread int          `json:"unread,omitempty"`
	Task   *store.Event `json:"task,omitempty"`
}

type replayRow struct {
	ev               *store.Event
	fp               string
	unread           int
	task             bool
	taskIDs, results []string
}

type replayView struct {
	hints  []replayHint
	events []*store.Event
	epoch  uint64
}

func (s *Server) replayForDisplay(ctx context.Context, sess *store.Session) (replayView, error) {
	if !sess.MainAgent || (sess.ClaudeSessionID == "" && len(sess.Segments) == 0) {
		evs, err := s.replayEvents(sess)
		return replayView{events: evs}, err
	}
	s.ensureCanonicalMaterialized(sess.ID)
	v, err := s.mainReplay.snapshot(ctx, s.st, sess.ID)
	if err != nil {
		return replayView{}, err
	}
	if v.events == nil {
		// No canonical rows (e.g. an unavailable legacy import).
		evs, err := s.replayEvents(sess)
		return replayView{events: evs}, err
	}
	if s.mgr == nil || !s.mgr.Busy(sess.ID) {
		// The interrupted marker is connection-local, not part of the cache.
		v.events = closeStaleTurnStart(v.events[:len(v.events):len(v.events)])
	}
	return v, nil
}

func (idx *replayIndex) snapshot(ctx context.Context, st *store.Store, id string) (replayView, error) {
	idx.mu.Lock()
	defer idx.mu.Unlock()
	epoch := st.CanonicalEpoch(id)
	if idx.id != id || idx.epoch != epoch {
		idx.id, idx.epoch, idx.seq = id, epoch, 0
		idx.rows, idx.control, idx.merged, idx.hints = nil, nil, nil, nil
	}
	added, err := scanReplayRows(ctx, st, id, idx.seq)
	if err != nil {
		return replayView{}, err
	}
	if len(added) > 0 {
		idx.seq = added[len(added)-1].ev.Seq
		idx.rows = append(idx.rows, added...)

		// An import may insert an older timestamp after newer rows. Duplicate
		// suppression is order-sensitive, so sort BEFORE merging in that case.
		if !slices.IsSortedFunc(idx.rows, compareReplayRows) {
			slices.SortFunc(idx.rows, compareReplayRows)
		}
		idx.merged = nil
	}
	if len(idx.rows) == 0 {
		return replayView{}, nil
	}
	control, err := st.Events(id)
	if err != nil {
		return replayView{}, err
	}
	// Store publishes new control pointers on checkpoint updates and rewind.
	if idx.merged == nil || !slices.Equal(control, idx.control) {
		idx.rebuild(control)
	}
	return replayView{events: idx.merged, epoch: epoch, hints: idx.hints}, nil
}

func (idx *replayIndex) rebuild(control []*store.Event) {
	idx.control = control
	events, fps := make([]*store.Event, len(idx.rows)), make([]string, len(idx.rows))
	bySeq := make(map[int64]*replayRow, len(idx.rows))
	taskIDs := make(map[string]bool)
	for i, row := range idx.rows {
		events[i], fps[i] = row.ev, row.fp
		bySeq[row.ev.Seq] = row
		for _, id := range row.taskIDs {
			taskIDs[id] = true
		}
	}
	idx.merged = mergeStoredAndClaude(control, events, fps)
	idx.hints = nil
	for i, ev := range idx.merged {
		h := replayHint{Index: i}
		if ev.Kind == "user" {
			// Mirrors paUnreadEventInfo in web/agent.js.
			var d struct {
				Source string   `json:"source"`
				Text   string   `json:"text"`
				Images []string `json:"images"`
			}
			if json.Unmarshal(ev.Data, &d) == nil && (d.Source == "a2a" || (d.Source != "infoflow" && (d.Text != "" || len(d.Images) > 0))) {
				h.Unread = 1
			}
		} else if row := bySeq[ev.CanonicalSeq]; row != nil {
			h.Unread = row.unread
			if row.task {
				h.Task = ev
			}
			for _, id := range row.results {
				if taskIDs[id] {
					h.Task = ev
					break
				}
			}
		} else if ev.Kind == "stream" {
			// Nonstandard bodies stay on the original frontend path.
			h.Task = ev
		}
		if h.Unread > 0 {
			h.Ts = ev.Ts.UnixMilli()
		}
		if h.Task != nil || h.Unread > 0 {
			idx.hints = append(idx.hints, h)
		}
	}
}

func compareReplayRows(a, b *replayRow) int {
	if c := a.ev.Ts.Compare(b.ev.Ts); c != 0 {
		return c
	}
	return cmp.Compare(a.ev.Seq, b.ev.Seq)
}

// Scan once on process cold start and only the new seq range thereafter.
// Bounded workers overlap SQLite reads and JSON projection. Publish nothing
// until the cursor finishes, including on client cancellation.
func scanReplayRows(ctx context.Context, st *store.Store, id string, after int64) ([]*replayRow, error) {
	if after > 0 {
		// Warm opens normally see zero rows or a handful of new events.
		var rows []*replayRow
		err := st.ScanCanonicalAfter(ctx, id, after, func(ev *store.Event) {
			r := &replayRow{ev: ev}
			r.fp = projectReplayEvent(r)
			rows = append(rows, r)
		})
		return rows, err
	}
	var rows []*replayRow
	jobs := make(chan *replayRow, 32)
	var wg sync.WaitGroup
	for i := 0; i < min(runtime.GOMAXPROCS(0), 4); i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for r := range jobs {
				r.fp = projectReplayEvent(r)
			}
		}()
	}
	err := st.ScanCanonicalAfter(ctx, id, after, func(ev *store.Event) {
		r := &replayRow{ev: ev}
		rows = append(rows, r)
		jobs <- r
	})
	close(jobs)
	wg.Wait()
	return rows, err
}

// projectReplayEvent decodes the union of fields needed for duplicate
// suppression and prefix stats in one pass. Keep unusual payloads (including
// string content) on the original decoding path for exact compatibility.
func projectReplayEvent(row *replayRow) string {
	ev := row.ev
	if ev.Kind != "stream" {
		return eventFingerprint(ev)
	}
	var d struct {
		Parent string `json:"parent_tool_use_id"`
		Origin struct {
			Kind string `json:"kind"`
		} `json:"origin"`
		Type          string `json:"type"`
		Subtype       string `json:"subtype"`
		Session       string `json:"session_id"`
		DurationMs    int64  `json:"duration_ms"`
		DurationAPIMs int64  `json:"duration_api_ms"`
		Message       *struct {
			ID      string `json:"id"`
			Content []struct {
				fingerprintBlock
				Name string `json:"name"`
				Text string `json:"text"`
			} `json:"content"`
		} `json:"message"`
	}
	if json.Unmarshal(ev.Data, &d) != nil {
		// A peer message can carry string content. Still count its bubble.
		if d.Parent == "" && d.Type == "user" && d.Origin.Kind == "peer" {
			row.unread = 1
		}
		ev.CanonicalSeq = ev.Seq
		row.task = d.Message != nil && len(d.Message.Content) > 0
		return eventFingerprint(ev)
	}
	ev.Stat = &store.EventStat{Subagent: d.Parent != "", Type: d.Type, DurationMs: d.DurationMs, DurationAPIMs: d.DurationAPIMs}
	var mid string
	var blocks []fingerprintBlock
	if d.Message != nil {
		mid = d.Message.ID
		for _, b := range d.Message.Content {
			blocks = append(blocks, b.fingerprintBlock)
			if b.Type == "tool_use" {
				ev.Stat.ToolUses++
				switch strings.ToLower(b.Name) {
				case "taskcreate", "tasklist":
					if b.ID != "" {
						row.taskIDs = append(row.taskIDs, b.ID)
					}
					row.task = true
				case "taskupdate", "todowrite":
					row.task = true
				}
			}
			if b.Type == "tool_result" && b.ToolUseID != "" {
				row.results = append(row.results, b.ToolUseID)
			}
			if d.Parent == "" && d.Type == "assistant" && b.Type == "text" && strings.TrimSpace(b.Text) != "" {
				row.unread++
			}
		}
	}
	if d.Parent == "" && d.Type == "user" && d.Origin.Kind == "peer" {
		row.unread = 1
	}
	ev.CanonicalSeq, ev.Data = ev.Seq, nil
	return streamFingerprint(ev.Ts, d.Type, d.Subtype, d.Session, d.Message != nil, mid, blocks)
}

// page materializes private copies; a concurrent rewind must not splice
// payloads from a new generation into an old timeline.
func (v replayView) page(ctx context.Context, st *store.Store, id string, start, end int) ([]*store.Event, error) {
	part := v.events[start:end]
	var seqs []int64
	for _, ev := range part {
		if ev.CanonicalSeq != 0 && ev.Data == nil {
			seqs = append(seqs, ev.CanonicalSeq)
		}
	}
	if len(seqs) == 0 {
		return part, nil
	}
	payloads, err := st.CanonicalPayloads(ctx, id, seqs)
	if err != nil {
		return nil, err
	}
	if len(payloads) != len(seqs) || st.CanonicalEpoch(id) != v.epoch {
		return nil, errors.New("history changed during replay")
	}
	out := slices.Clone(part)
	for i, e := range out {
		if e.CanonicalSeq != 0 && e.Data == nil {
			ev := *e
			ev.Data = payloads[e.CanonicalSeq]
			out[i] = &ev
		}
	}
	return out, nil
}

// hotHints materializes only sparse task rows in the unrendered prefix.
// All other bodies (including large tool results) stay in SQLite.
func (v replayView) hotHints(ctx context.Context, st *store.Store, id string, from, to int) ([]replayHint, error) {
	var hints []replayHint
	var tasks []*store.Event
	for _, h := range v.hints {
		if h.Index >= to {
			break
		}
		if h.Index < from {
			continue
		}
		hints = append(hints, h)
		if h.Task != nil {
			tasks = append(tasks, h.Task)
		}
	}
	tmp := replayView{events: tasks, epoch: v.epoch}
	for i := 0; i < len(tasks); i += maxHistoryPage {
		page, err := tmp.page(ctx, st, id, i, min(i+maxHistoryPage, len(tasks)))
		if err != nil {
			return nil, err
		}
		copy(tasks[i:], page)
	}
	for i := range hints {
		if hints[i].Task != nil {
			hints[i].Task = tasks[0]
			tasks = tasks[1:]
		}
	}
	return hints, nil
}
