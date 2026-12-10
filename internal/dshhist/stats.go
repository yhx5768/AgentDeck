// Usage statistics for dsh sessions, aggregated from the same session log the
// replay path reads.
//
// dsh keeps its log as a local zstd JSONL file (like mcode's messages.jsonl),
// so a full rescan is cheap and the incremental size+mtime fingerprint applies:
// a steady-state refresh only re-reads the sessions that moved.
//
// Counting rules stay identical to the other engines so statsagg.Recompute sees
// one set of semantics: a user prompt and an assistant step each count one
// message, tool calls are deduped by call id, and each step's usage is counted
// once.
package dshhist

import (
	"os"
	"sync"
	"time"

	"cc-webui/internal/statsagg"
)

// StatsCache incrementally aggregates dsh session stats for one dsh home.
// Safe for concurrent use; the server also serialises refreshes with statsMu.
type StatsCache struct {
	mu   sync.Mutex
	home string

	aggs map[string]statsagg.FileAgg // session id -> aggregate
	sig  map[string]string           // session id -> path:size:mtime
}

// NewStatsCache returns an empty cache bound to one dsh home.
func NewStatsCache(home string) *StatsCache {
	return &StatsCache{
		home: home,
		aggs: map[string]statsagg.FileAgg{},
		sig:  map[string]string{},
	}
}

// Refresh returns one aggregate per session. fresh=true re-reads everything;
// otherwise only sessions whose log fingerprint moved are re-parsed, and
// sessions that vanished are dropped.
//
// A refresh that enumerated nothing at all (the store is missing or unreadable)
// keeps the previous cache rather than reporting zero usage — a transient
// environment problem should not look like "you used nothing".
func (c *StatsCache) Refresh(fresh bool) []statsagg.FileAgg {
	c.mu.Lock()
	defer c.mu.Unlock()

	list, err := ListHome(c.home)
	if err != nil || len(list) == 0 {
		if len(c.aggs) > 0 {
			return c.all()
		}
		return nil
	}
	seen := map[string]bool{}
	for _, it := range list {
		if it.ID == "" {
			continue
		}
		seen[it.ID] = true
		fp := fingerprint(it.Path)
		if !fresh {
			if old, ok := c.sig[it.ID]; ok && old == fp {
				continue
			}
		}
		if sess, err := FetchSessionIn(c.home, it.ID); err == nil {
			c.aggs[it.ID] = ScanSession(sess)
			c.sig[it.ID] = fp
		}
	}
	for id := range c.aggs {
		if !seen[id] {
			delete(c.aggs, id)
			delete(c.sig, id)
		}
	}
	return c.all()
}

func (c *StatsCache) all() []statsagg.FileAgg {
	fas := make([]statsagg.FileAgg, 0, len(c.aggs))
	for _, fa := range c.aggs {
		fas = append(fas, fa)
	}
	return statsagg.Sorted(fas)
}

func fingerprint(path string) string {
	st, err := os.Stat(path)
	if err != nil {
		return "missing"
	}
	return path + ":" + itoa(st.Size()) + ":" + itoa(st.ModTime().UnixNano())
}

func itoa(v int64) string {
	const digits = "0123456789"
	if v == 0 {
		return "0"
	}
	neg := v < 0
	if neg {
		v = -v
	}
	var buf [20]byte
	i := len(buf)
	for v > 0 {
		i--
		buf[i] = digits[v%10]
		v /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}

// ScanSession aggregates one parsed session into a self-contained FileAgg.
func ScanSession(s *Session) statsagg.FileAgg {
	fa := statsagg.NewFileAgg(s.ID, "dsh:"+s.ID, Engine)
	seenTool := map[string]bool{}
	hourRecorded := false
	var prevMs int64 = -1

	count := func(ts time.Time) {
		if !hourRecorded {
			// Peak hour uses the session's first counted message, same as the
			// claude side.
			fa.Hour = ts.Hour()
			hourRecorded = true
		}
		if prevMs >= 0 {
			if gap := ts.UnixMilli() - prevMs; gap > 0 && gap <= statsagg.ActiveSessionGapMs {
				fa.DurationMs += gap
			}
		}
		prevMs = ts.UnixMilli()
	}

	for _, m := range s.Messages {
		if m.Kind != "user" || m.TS.IsZero() {
			continue
		}
		fa.Counted++
		fa.DayMsg[m.TS.Format("2006-01-02")]++
		count(m.TS)
	}

	for _, st := range s.Steps {
		if st.TS.IsZero() {
			continue
		}
		date := st.TS.Format("2006-01-02")
		fa.Counted++
		fa.DayMsg[date]++
		count(st.TS)
		for _, t := range st.Tools {
			if t.ID == "" || seenTool[t.ID] {
				continue
			}
			seenTool[t.ID] = true
			fa.DayTool[date]++
			if t.Name != "" {
				fa.ToolUsage[t.Name]++
			}
		}
		if len(st.Usage) == 0 {
			continue
		}
		model := st.Model
		if model == "" {
			model = "unknown"
		}
		mu := fa.ModelUsage[model]
		mu.InputTokens += int64Of(st.Usage["input_tokens"])
		mu.OutputTokens += int64Of(st.Usage["output_tokens"])
		mu.ReasoningTokens += int64Of(st.Usage["reasoning_tokens"])
		mu.CacheReadTokens += int64Of(st.Usage["cache_read_input_tokens"])
		mu.CacheCreationTokens += int64Of(st.Usage["cache_creation_input_tokens"])
		mu.Messages++
		fa.ModelUsage[model] = mu
		tm := fa.DayTokens[date]
		if tm == nil {
			tm = map[string]int64{}
			fa.DayTokens[date] = tm
		}
		tm[model] += int64Of(st.Usage["input_tokens"]) + int64Of(st.Usage["output_tokens"]) +
			int64Of(st.Usage["reasoning_tokens"]) + int64Of(st.Usage["cache_read_input_tokens"])
	}
	fa.Active = fa.Counted > 0
	return fa
}

// timeHour is the peak-hour bucket: the first counted message's hour, same as
// the claude side (which reads the first message's timestamp).
func int64Of(v any) int64 {
	switch n := v.(type) {
	case int:
		return int64(n)
	case int64:
		return n
	case float64:
		return int64(n)
	case float32:
		return int64(n)
	}
	return 0
}
