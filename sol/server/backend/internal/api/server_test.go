package api

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestAcceptsCoding(t *testing.T) {
	cases := []struct {
		header string
		token  string
		want   bool
	}{
		{"gzip, deflate, br", "br", true},
		{"gzip;q=1.0, br;q=0.8", "gzip", true},
		{"*", "br", true},
		{"gzip", "br", false},
		{"br;q=0", "br", false},
		{"br;q=0.0", "br", false},
		{"br;q=0.8", "br", true},
		// An explicit refusal wins over a wildcard; an explicit acceptance
		// wins over a wildcard refusal.
		{"br;q=0, *", "br", false},
		{"gzip;q=0, *;q=1", "gzip", false},
		{"*;q=0, br", "br", true},
		{"*;q=0", "br", false},
		{"BR ; Q = 0 , gzip", "br", false},
		{"", "gzip", false},
		{"xbr-web", "br", false},
	}
	for _, tc := range cases {
		req := httptest.NewRequest(http.MethodGet, "/", nil)
		if tc.header != "" {
			req.Header.Set("Accept-Encoding", tc.header)
		}
		if got := acceptsCoding(req, tc.token); got != tc.want {
			t.Errorf("Accept-Encoding %q token %q: got %v, want %v", tc.header, tc.token, got, tc.want)
		}
	}
}

func TestNewServerRouterSmoke(t *testing.T) {
	router, _ := testServer(t)

	paths := []string{
		"/health",
		"/health/live",
		"/health/ready",
		"/api/version",
		"/api/v1/setup/status",
		"/api/v1/catalog/apps",
		"/api/v1/network/probe/public-ip",
		"/api/v1/auth/login",
	}
	for _, path := range paths {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, path, nil)
		router.ServeHTTP(rec, req)
		if rec.Code >= 500 {
			t.Fatalf("%s => %d %s", path, rec.Code, rec.Body.String())
		}
	}

	// Unauthenticated POSTs should not 500.
	for _, path := range []string{"/api/v1/auth/login", "/api/v1/auth/refresh"} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{}`))
		req.Header.Set("Content-Type", "application/json")
		router.ServeHTTP(rec, req)
		if rec.Code >= 500 {
			t.Fatalf("POST %s => %d %s", path, rec.Code, rec.Body.String())
		}
	}
}
