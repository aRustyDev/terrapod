package main

import (
	"bytes"
	"crypto/md5"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestFixedStateGatewayAuthorizesAndEncrypts(t *testing.T) {
	for _, manual := range []bool{true, false} {
		t.Run(map[bool]string{true: "manual", false: "runner"}[manual], func(t *testing.T) {
			workspace := "ws-00000000-0000-0000-0000-000000000001"
			run := "run-00000000-0000-0000-0000-000000000002"
			version := "sv-00000000-0000-0000-0000-000000000003"
			transferID := "upl-00000000-0000-0000-0000-000000000004"
			input := `{"serial":3,"lineage":"fixture","resources":[]}`
			expected := input
			target := "runs/" + run
			if manual {
				expected = strings.Replace(input, `"serial":3`, `"serial":7`, 1)
				target = "workspaces/" + workspace
			}
			sum := md5.Sum([]byte(expected))
			originalSum := sha256.Sum256([]byte(input))
			key := bytes.Repeat([]byte{7}, 32)
			var endpoint string
			var ciphertext []byte
			committed := false
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Authorization") != "Bearer transfer-token" {
					t.Error("missing gateway bearer")
					w.WriteHeader(401)
					return
				}
				switch r.URL.Path {
				case "/internal/state-gateway/" + target + "/authorize":
					var input map[string]any
					_ = json.NewDecoder(r.Body).Decode(&input)
					if input["authorization"] != "Bearer fixture-user" {
						t.Error("original bearer not forwarded")
					}
					_ = json.NewEncoder(w).Encode(operatorPreview{NextSerial: 7})
				case "/internal/state-gateway/" + target + "/reserve":
					var input map[string]any
					_ = json.NewDecoder(r.Body).Decode(&input)
					if input["md5"] != hex.EncodeToString(sum[:]) || input["inputSHA256"] != hex.EncodeToString(originalSum[:]) || input["lineage"] != "fixture" || input["authorization"] != "Bearer fixture-user" {
						t.Error("invalid reservation")
					}
					_ = json.NewEncoder(w).Encode(operatorReservation{Version: version, Token: strings.Repeat("x", 54)})
				case "/internal/transfers/" + version + "/start":
					serial := int64(3)
					if manual {
						serial = 7
					}
					_ = json.NewEncoder(w).Encode(upload{TransferID: transferID, Key: base64.RawURLEncoding.EncodeToString(key), UploadURL: endpoint + "/stage", Local: true, MaxBytes: stateLimit, ExpectedMD5: hex.EncodeToString(sum[:]), Lineage: "fixture", Serial: serial})
				case "/stage":
					ciphertext, _ = io.ReadAll(r.Body)
					w.Header().Set("ETag", `"etag"`)
				case "/internal/transfers/" + version + "/commit/" + transferID:
					committed = true
				case "/internal/state-gateway/" + target + "/result":
					_, _ = io.WriteString(w, `{"data":{"id":"fixture"}}`)
				default:
					w.WriteHeader(404)
				}
			}))
			defer server.Close()
			endpoint = server.URL
			g := &gateway{control: endpoint, token: "transfer-token", local: true, client: &http.Client{Timeout: 5 * time.Second}, uploadSlots: make(chan struct{}, 4)}
			req := httptest.NewRequest("POST", "http://gateway/upload", strings.NewReader(input))
			req.Header.Set("Authorization", "Bearer fixture-user")
			response := httptest.NewRecorder()
			g.receiveOperatorState(response, req, target, manual)
			want := 204
			if manual {
				want = 201
			}
			if response.Code != want || !committed {
				t.Fatalf("status %d, committed %v", response.Code, committed)
			}
			if !bytes.HasPrefix(ciphertext, []byte("TPSTATE1")) || bytes.Contains(ciphertext, []byte(expected)) {
				t.Fatal("staging did not contain encrypted state")
			}
		})
	}
}

func TestFixedStateGatewayReturnsManualReceiptWithoutStaging(t *testing.T) {
	version := "sv-00000000-0000-0000-0000-000000000003"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/authorize"):
			_ = json.NewEncoder(w).Encode(operatorPreview{NextSerial: 2})
		case strings.HasSuffix(r.URL.Path, "/reserve"):
			_ = json.NewEncoder(w).Encode(operatorReservation{Version: version, Noop: true})
		case strings.HasSuffix(r.URL.Path, "/result"):
			_, _ = io.WriteString(w, `{"data":{"id":"`+version+`"}}`)
		default:
			t.Errorf("unexpected staging request %s", r.URL.Path)
			w.WriteHeader(500)
		}
	}))
	defer server.Close()
	g := &gateway{control: server.URL, token: "transfer-token", client: server.Client(), uploadSlots: make(chan struct{}, 1)}
	req := httptest.NewRequest("POST", "/", strings.NewReader(`{"serial":1,"lineage":"fixture","resources":[]}`))
	req.Header.Set("Authorization", "Bearer fixture-user")
	response := httptest.NewRecorder()
	g.receiveOperatorState(response, req, "workspaces/ws-fixture", true)
	if response.Code != 201 || !strings.Contains(response.Body.String(), version) {
		t.Fatalf("receipt response %d: %s", response.Code, response.Body.String())
	}
}

func TestFixedStateGatewayRefusesUnauthenticatedBeforeReading(t *testing.T) {
	g := &gateway{uploadSlots: make(chan struct{}, 4)}
	req := httptest.NewRequest("POST", "http://gateway/upload", strings.NewReader("state"))
	response := httptest.NewRecorder()
	g.receiveOperatorState(response, req, "workspaces/fixture", true)
	if response.Code != 401 {
		t.Fatalf("got %d", response.Code)
	}
}

func TestPrivateGatewayRequiresCapabilityAndExposesOnlyRollback(t *testing.T) {
	g := &gateway{token: "internal-secret", uploadSlots: make(chan struct{}, 1)}
	h := g.internalOperatorHandler()
	for _, tc := range []struct {
		path, capability string
		want             int
	}{
		{"/healthz", "", 401}, {"/healthz", "wrong", 401}, {"/healthz", "internal-secret", 204},
		{"/api/v1/workspaces/ws-fixture/state-versions/actions/upload", "internal-secret", 404},
	} {
		r := httptest.NewRequest("GET", tc.path, nil)
		r.Header.Set("X-Terrapod-Internal", tc.capability)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != tc.want {
			t.Fatalf("%s: got %d, want %d", tc.path, w.Code, tc.want)
		}
	}
}

func TestRollbackStreamsSourceRewritesSerialAndEncryptsBeforeStaging(t *testing.T) {
	version := "sv-00000000-0000-0000-0000-000000000003"
	created := "sv-00000000-0000-0000-0000-000000000004"
	transferID := "upl-00000000-0000-0000-0000-000000000005"
	old := `{"serial":2,"lineage":"fixture","resources":[],"secret":"fixture"}`
	want := strings.Replace(old, `"serial":2`, `"serial":7`, 1)
	md := md5.Sum([]byte(want))
	id := sha256.Sum256([]byte("rollback:" + version))
	var endpoint string
	var staged []byte
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/stage" && r.Header.Get("Authorization") != "Bearer gateway-secret" {
			t.Error("gateway bearer missing")
			w.WriteHeader(401)
			return
		}
		switch r.URL.Path {
		case "/internal/state-gateway/versions/" + version + "/authorize":
			_ = json.NewEncoder(w).Encode(operatorPreview{NextSerial: 7})
		case "/internal/state-gateway/versions/" + version + "/source":
			_, _ = io.WriteString(w, old)
		case "/internal/state-gateway/versions/" + version + "/reserve":
			var input map[string]any
			_ = json.NewDecoder(r.Body).Decode(&input)
			if input["inputSHA256"] != hex.EncodeToString(id[:]) || input["md5"] != hex.EncodeToString(md[:]) || input["serial"] != float64(7) {
				t.Error("incorrect rollback reservation")
			}
			_ = json.NewEncoder(w).Encode(operatorReservation{Version: created, Token: strings.Repeat("x", 54)})
		case "/internal/transfers/" + created + "/start":
			_ = json.NewEncoder(w).Encode(upload{TransferID: transferID, Key: base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{7}, 32)), UploadURL: endpoint + "/stage", Local: true, MaxBytes: stateLimit, ExpectedMD5: hex.EncodeToString(md[:]), Lineage: "fixture", Serial: 7})
		case "/stage":
			staged, _ = io.ReadAll(r.Body)
			w.Header().Set("ETag", `"etag"`)
		case "/internal/transfers/" + created + "/commit/" + transferID:
		case "/internal/state-gateway/versions/" + version + "/result":
			_, _ = io.WriteString(w, `{"data":{"id":"`+created+`"}}`)
		default:
			t.Errorf("unexpected route %s", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer server.Close()
	endpoint = server.URL
	g := &gateway{control: endpoint, token: "gateway-secret", local: true, client: server.Client(), uploadSlots: make(chan struct{}, 1)}
	req := httptest.NewRequest("POST", "/", nil)
	req.Header.Set("Authorization", "Bearer fixture-user")
	response := httptest.NewRecorder()
	g.receiveOperatorStateFromVersion(response, req, "versions/"+version, version)
	if response.Code != 201 || !bytes.HasPrefix(staged, []byte("TPSTATE1")) || bytes.Contains(staged, []byte("fixture")) {
		t.Fatalf("rollback status %d or plaintext in staging", response.Code)
	}
}

func TestRunnerStateUploadNormalizesBareRunID(t *testing.T) {
	raw := "00000000-0000-0000-0000-000000000002"
	called := false
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		called = true
		if r.URL.Path != "/internal/state-gateway/runs/run-"+raw+"/authorize" {
			t.Error("bare run ID was not normalized")
		}
		w.WriteHeader(http.StatusForbidden)
	}))
	defer server.Close()
	g := &gateway{control: server.URL, token: "transfer-token", client: server.Client(), uploadSlots: make(chan struct{}, 1)}
	req := httptest.NewRequest("PUT", "/", strings.NewReader("{}"))
	req.SetPathValue("run", raw)
	req.Header.Set("Authorization", "Bearer fixture")
	response := httptest.NewRecorder()
	g.runnerStateUpload(response, req)
	if !called || response.Code != http.StatusForbidden {
		t.Fatalf("authorization not preserved: called=%v status=%d", called, response.Code)
	}
}
