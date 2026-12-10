package runner

import (
	"io"
	"testing"
	"time"

	"cc-webui/internal/config"
	"cc-webui/internal/store"
)

// newTestResidentProc builds a residentProc that never spawns a real CLI: the
// read loop is simulated by calling procEvent/procOnResult directly.
func newTestResidentProc() *residentProc {
	return &residentProc{
		dead:        make(chan struct{}),
		initSeen:    make(chan struct{}),
		idleCh:      make(chan struct{}),
		turnDone:    make(chan string, 1),
		pendingCtrl: map[string]chan map[string]any{},
	}
}

func waitUntil(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(2 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

// TestPeerTurnEndDoesNotFlushQueuedBoardCapture pins the root cause of "board
// reply lands on the wrong card": the board capture of a queued drawer message
// used to be installed when the worker popped it, while an unrelated peer turn
// was still streaming on the resident process. Ending that peer turn called
// setIdle, which flushed the capture and wrote the peer's assistant text to the
// card. Peer turn endings must leave the capture alone; only the queued turn's
// own clean end may flush it.
func TestPeerTurnEndDoesNotFlushQueuedBoardCapture(t *testing.T) {
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	const sid = "s-peer"
	if err := st.Upsert(&store.Session{ID: sid, Name: "main", Resident: true}, nil); err != nil {
		t.Fatalf("seed session: %v", err)
	}
	finals := make(chan TurnFinal, 4)
	m := NewManager(config.NewManager("", &config.Config{}), st)
	m.SetTurnObserver(func(f TurnFinal) { finals <- f })

	proc := newTestResidentProc()
	proc.busy = true
	proc.turnKind = "peer"

	// Model the window the old code created: the queued board message's capture
	// is already installed while the peer turn is still producing output.
	msg := Message{BoardTaskID: "T-B", userSeq: 7}
	m.beginBoardTurn(sid, msg)
	m.noteBoardOutput(sid, boardAssistantEvent("peer-1", textBlock("", "node03 IO Wait 结果")))

	// The peer turn ends. Nothing may land on T-B.
	m.procOnResult(sid, proc)
	select {
	case f := <-finals:
		t.Fatalf("peer turn flushed the queued board capture: %+v", f)
	case <-time.After(100 * time.Millisecond):
	}

	// The queued turn actually starts later (runResidentTurn reinstalls the
	// capture after the peer turn drained) and only its own output is written.
	m.beginBoardTurn(sid, msg)
	m.noteBoardOutput(sid, boardAssistantEvent("own-1", textBlock("", "B 卡处理完成")))
	m.finishBoardTurn(sid, "")

	final := waitFinal(t, finals)
	if final.BoardTaskID != "T-B" || final.Text != "B 卡处理完成" {
		t.Fatalf("final = %+v, want T-B / B 卡处理完成", final)
	}
}

// TestBoardMessageQueuedDuringPeerTurnRepliesWithOwnText drives the whole
// resident/queued path: the board drawer message is enqueued while an inbound
// peer turn is streaming, the peer turn ends, and the queued turn then runs to
// completion. The card must receive only the queued turn's final text.
func TestBoardMessageQueuedDuringPeerTurnRepliesWithOwnText(t *testing.T) {
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	const sid = "s-board-queued"
	if err := st.Upsert(&store.Session{
		ID: sid, Name: "main", CLI: "claude", Provider: "p", Cwd: "/tmp", Resident: true,
	}, nil); err != nil {
		t.Fatalf("seed session: %v", err)
	}
	finals := make(chan TurnFinal, 4)
	m := NewManager(config.NewManager("", &config.Config{}), st)
	m.SetTurnObserver(func(f TurnFinal) { finals <- f })

	pr, pw := io.Pipe()
	defer pr.Close()
	go func() { _, _ = io.Copy(io.Discard, pr) }()

	proc := newTestResidentProc()
	proc.stdin = pw
	proc.busy = true
	proc.turnKind = "peer"
	r := m.rt(sid)
	r.mu.Lock()
	r.resident = proc
	r.mu.Unlock()

	// The drawer message arrives while the peer turn is in flight: it is queued,
	// not written mid-turn.
	if err := m.Enqueue(sid, Message{Text: "请处理 B 卡", BoardTaskID: "T-B", Source: "user"}); err != nil {
		t.Fatalf("enqueue: %v", err)
	}
	// Let the worker pop the message while the peer turn is still in flight.
	// This is the window the old code used to install the board capture early.
	waitUntil(t, "worker to pop the queued message", func() bool {
		r.mu.Lock()
		defer r.mu.Unlock()
		return len(r.queue) == 0
	})
	time.Sleep(25 * time.Millisecond)

	// Peer turn output and its result frame.
	m.procEvent(sid, proc, boardAssistantEvent("peer-1", textBlock("", "node03 IO Wait 结果")))
	m.procEvent(sid, proc, map[string]any{"type": "result", "subtype": "success"})

	// The queued turn must claim the process only after the peer turn drained.
	waitUntil(t, "queued turn to claim the resident process", func() bool {
		proc.mu.Lock()
		defer proc.mu.Unlock()
		return proc.busy && proc.turnKind == "ours"
	})
	select {
	case f := <-finals:
		t.Fatalf("peer turn text leaked into board card %s: %+v", f.BoardTaskID, f)
	case <-time.After(100 * time.Millisecond):
	}

	// The queued board turn produces its own answer.
	m.procEvent(sid, proc, boardAssistantEvent("own-1", textBlock("", "B 卡处理完成")))
	m.procEvent(sid, proc, map[string]any{"type": "result", "subtype": "success"})

	final := waitFinal(t, finals)
	if final.BoardTaskID != "T-B" || final.SessionID != sid {
		t.Fatalf("final binding = %+v", final)
	}
	if final.Text != "B 卡处理完成" {
		t.Fatalf("final text = %q, want the queued turn's own reply", final.Text)
	}
	select {
	case extra := <-finals:
		t.Fatalf("extra board writeback: %+v", extra)
	case <-time.After(100 * time.Millisecond):
	}
}
