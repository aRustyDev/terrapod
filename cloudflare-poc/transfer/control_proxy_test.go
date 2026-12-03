package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestControlProxyUsesFixedOriginAndPreservesWire(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "PUT" || r.URL.Path != "/api/terrapod/v1/runs/abc/artifacts/plan-file" || r.URL.RawQuery != "a=b%2Fc" {
			t.Error("method, path or query changed")
		}
		if r.Header.Get("Authorization") != "Bearer fixture" || r.Header.Get("Forwarded") != "" || r.Header.Get("X-Forwarded-Host") != "" {
			t.Error("authorization or forwarded-header handling differs")
		}
		body, _ := io.ReadAll(r.Body)
		if string(body) != "plan-body" {
			t.Error("request body changed")
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		w.WriteHeader(202)
		_, _ = w.Write([]byte("ok"))
	}))
	defer upstream.Close()
	proxy, err := newControlProxy(upstream.URL, true)
	if err != nil {
		t.Fatal(err)
	}
	gateway := &gateway{proxy: proxy}
	request := httptest.NewRequest("PUT", "http://untrusted.example/api/terrapod/v1/runs/abc/artifacts/plan-file?a=b%2Fc", strings.NewReader("plan-body"))
	request.SetPathValue("run", "invalid-but-forwarded")
	request.SetPathValue("kind", "plan-file")
	request.Header.Set("Authorization", "Bearer fixture")
	request.Header.Set("Forwarded", "host=untrusted.example")
	request.Header.Set("X-Forwarded-Host", "untrusted.example")
	response := httptest.NewRecorder()
	gateway.upstreamArtifact(response, request)
	if response.Code != 202 || response.Body.String() != "ok" {
		t.Fatalf("proxy failed: %d", response.Code)
	}
	internal := httptest.NewRecorder()
	proxy.ServeHTTP(internal, httptest.NewRequest("GET", "http://gateway/internal/transfers/ready", nil))
	if internal.Code != 404 {
		t.Fatalf("internal route exposed: %d", internal.Code)
	}
	for _, path := range []string{"/a/../internal/transfers/ready", "/%69nternal/transfers/ready", "//internal/transfers/ready"} {
		blocked := httptest.NewRecorder()
		proxy.ServeHTTP(blocked, httptest.NewRequest("GET", "http://gateway"+path, nil))
		if blocked.Code != 404 {
			t.Fatal("encoded or normalized internal path exposed")
		}
	}
	if _, err := newControlProxy("https://user:pass@example.com", false); err == nil {
		t.Fatal("accepted credentials in origin")
	}
	if _, err := newControlProxy("http://untrusted.example", true); err == nil {
		t.Fatal("accepted insecure non-loopback origin")
	}
}

func TestCanonicalRunnerIdentity(t *testing.T) {
	id := "01234567-89ab-cdef-0123-456789abcdef"
	for _, input := range []string{id, "run-" + id} {
		value, ok := canonicalRunID(input)
		if !ok || value != "run-"+id {
			t.Fatal("canonical run ID mismatch")
		}
	}
	for _, input := range []string{"", "run-run-" + id, "../" + id, strings.ToUpper(id)} {
		if _, ok := canonicalRunID(input); ok {
			t.Fatal("invalid run ID accepted")
		}
	}
}
