// Usage statistics for pi sessions, aggregated from the same JSONL session
// logs the replay path reads. Like mcode/dsh, the transcript is a local file,
// so a full rescan is cheap and an incremental size+mtime fingerprint only
// re-reads sessions that moved.
//
// Counting rules match the other engines so statsagg.Recompute sees one set of
// semantics: a user prompt and an assistant step each count one message, tool
// calls are deduped by call id, and each step's usage is counted once.
package pihist

import (
	"os"
	"strings"
	"sync"
	"time"

	"cc-webui/internal/statsagg"
)

// StatsCache incrementally aggregates pi session stats for one agent dir.
type StatsCache struct {
	mu   sync.Mutex
	home string

	aggs map[string]statsagg.FileAgg
	sig  map[string]string
}

// NewStatsCache returns an empty cache bound to one pi agent dir.
func NewStatsCache(home string) *StatsCache {
	return &StatsCache{
		home: home,
		aggs: map[string]statsagg.FileAgg{},
		sig:  map[string]string{},
	}
}

// Refresh returns one aggregate per session. fresh=true re-reads everything;
// otherwise only sessions whose log fingerprint moved are re-parsed, and
// sessions that vanished are dropped. A refresh that enumerated nothing at all
// keeps the previous cache rather than reporting zero usage.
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
		fp := fileFingerprint(it.Path)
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

func fileFingerprint(path string) string {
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

type statEvent struct {
	ts   time.Time
	user bool
	step *Step
}

// ScanSession aggregates one parsed session into a self-contained FileAgg.
func ScanSession(s *Session) statsagg.FileAgg {
	fa := statsagg.NewFileAgg(s.ID, Engine+":"+s.ID, Engine)
	seenTool := map[string]bool{}
	hourRecorded := false
	var prevMs int64 = -1

	events := make([]statEvent, 0, len(s.Messages)+len(s.Steps))
	for _, m := range s.Messages {
		if m.Kind != "user" || m.TS.IsZero() || m.Text == "" {
			continue
		}
		events = append(events, statEvent{ts: m.TS, user: true})
	}
	for i := range s.Steps {
		if s.Steps[i].TS.IsZero() {
			continue
		}
		events = append(events, statEvent{ts: s.Steps[i].TS, step: &s.Steps[i]})
	}
	// Stable sort keeps user-before-assistant ordering for equal timestamps.
	sortStatEvents(events)

	count := func(ts time.Time) {
		if !hourRecorded {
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

	for _, ev := range events {
		date := ev.ts.Format("2006-01-02")
		if ev.user {
			fa.Counted++
			fa.DayMsg[date]++
			count(ev.ts)
			continue
		}
		st := ev.step
		fa.Counted++
		fa.DayMsg[date]++
		count(ev.ts)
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
		in := int64Of(st.Usage["input_tokens"])
		out := int64Of(st.Usage["output_tokens"])
		reason := int64Of(st.Usage["reasoning_tokens"])
		cr := int64Of(st.Usage["cache_read_input_tokens"])
		cw := int64Of(st.Usage["cache_creation_input_tokens"])
		total := in + out + reason + cr + cw
		if total == 0 {
			continue
		}
		model := modelKey(st.Provider, st.Model)
		mu := fa.ModelUsage[model]
		mu.InputTokens += in
		mu.OutputTokens += out
		mu.ReasoningTokens += reason
		mu.CacheReadTokens += cr
		mu.CacheCreationTokens += cw
		mu.Messages++
		fa.ModelUsage[model] = mu
		tm := fa.DayTokens[date]
		if tm == nil {
			tm = map[string]int64{}
			fa.DayTokens[date] = tm
		}
		tm[model] += total
	}
	fa.Active = fa.Counted > 0
	return fa
}

// sortStatEvents is a tiny insertion sort: session event lists are usually
// modest and already mostly ordered, and it avoids pulling sort.Slice's
// reflection into this hot path.
func sortStatEvents(evs []statEvent) {
	for i := 1; i < len(evs); i++ {
		cur := evs[i]
		j := i - 1
		for j >= 0 && evs[j].ts.After(cur.ts) {
			evs[j+1] = evs[j]
			j--
		}
		evs[j+1] = cur
	}
}

func modelKey(provider, model string) string {
	provider = strings.TrimSpace(provider)
	model = strings.TrimSpace(model)
	switch {
	case provider != "" && model != "":
		return provider + "/" + model
	case model != "":
		return model
	case provider != "":
		return provider
	default:
		return "unknown"
	}
}
