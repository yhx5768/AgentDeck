package server

import (
	"net/http/httptest"
	"testing"
)

// 未登录跳登录页要带上原始深链（如 ?view=board），登录后才能回到看板；
// token 不进 next，站内路径才允许，防开放重定向。
func TestLoginRedirectTarget(t *testing.T) {
	cases := []struct {
		name   string
		method string
		target string
		want   string
	}{
		{"root", "GET", "http://x/", "/login.html?next=%2F"},
		{"board deep link", "GET", "http://x/?view=board", "/login.html?next=%2F%3Fview%3Dboard"},
		{"task deep link", "GET", "http://x/?view=board&task=T-1", "/login.html?next=%2F%3Ftask%3DT-1%26view%3Dboard"},
		{"index path", "GET", "http://x/index.html?view=board", "/login.html?next=%2Findex.html%3Fview%3Dboard"},
		{"token stripped", "GET", "http://x/?view=board&token=bad", "/login.html?next=%2F%3Fview%3Dboard"},
		{"protocol relative", "GET", "http://x//evil.example/x", "/login.html?next=%2F"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(tc.method, tc.target, nil)
			if got := loginRedirectTarget(req); got != tc.want {
				t.Fatalf("loginRedirectTarget(%q) = %q, want %q", tc.target, got, tc.want)
			}
		})
	}
}