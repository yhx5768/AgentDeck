package opencodev2

import (
	"errors"
	"testing"
	"time"
)

// opencode 2.5.1 的 `api model.list --standalone` 在私有 serve 刚 boot 完的
// 空窗里查询 /api/model，拿到 data:[] 就退出。fetchModelList 改为自己起 serve
// 并轮询到目录非空；这里钉住轮询语义。
func TestPollModelListWaitsForPopulatedPayload(t *testing.T) {
	calls := 0
	got, err := pollModelList(func() ([]byte, error) {
		calls++
		switch {
		case calls == 1:
			return nil, errors.New("connection refused")
		case calls < 3:
			return []byte(`{"location":{"directory":"/tmp"},"data":[]}`), nil
		default:
			return []byte(`{"data":[{"id":"m1","providerID":"p1"}]}`), nil
		}
	}, 2*time.Second)
	if err != nil {
		t.Fatalf("pollModelList: %v", err)
	}
	if !modelListPopulated(got) {
		t.Fatalf("payload not populated: %s", got)
	}
	if calls != 3 {
		t.Fatalf("calls = %d, want 3", calls)
	}
}

func TestPollModelListTimesOutWithNoModelsAsNoModels(t *testing.T) {
	_, err := pollModelList(func() ([]byte, error) {
		return []byte(`{"data":[]}`), nil
	}, 180*time.Millisecond)
	if !errors.Is(err, errNoModels) {
		t.Fatalf("err = %v, want errNoModels", err)
	}
}

func TestPollModelListSurfacesLastFetchError(t *testing.T) {
	boom := errors.New("boom")
	_, err := pollModelList(func() ([]byte, error) { return nil, boom }, 180*time.Millisecond)
	if !errors.Is(err, boom) {
		t.Fatalf("err = %v, want wrapped boom", err)
	}
}
