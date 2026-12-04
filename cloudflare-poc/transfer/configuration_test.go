package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestConfigurationUploadEncryptsBeforeStaging(t *testing.T) {
	version := "cv-00000000-0000-0000-0000-000000000001"
	transferID := "upl-00000000-0000-0000-0000-000000000002"
	key := bytes.Repeat([]byte{7}, 32)
	payload := []byte(strings.Repeat("fixture sensitive configuration ", 3000))
	var endpoint string
	var staged []byte
	committed := false
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer fixture-transfer-token" {
			t.Error("internal request lacked gateway authentication")
			w.WriteHeader(401)
			return
		}
		switch r.URL.Path {
		case "/internal/configurations/" + version + "/start":
			_ = json.NewEncoder(w).Encode(configurationUpload{TransferID: transferID, Key: base64.RawURLEncoding.EncodeToString(key),
				UploadURL: endpoint + "/stage", Local: true, MaxBytes: stateLimit})
		case "/stage":
			staged, _ = io.ReadAll(r.Body)
			w.Header().Set("ETag", `"fixture-etag"`)
		case "/internal/configurations/" + version + "/commit/" + transferID:
			var receipt struct {
				Size   int64  `json:"size"`
				SHA256 string `json:"sha256"`
				ETag   string `json:"etag"`
			}
			if err := json.NewDecoder(r.Body).Decode(&receipt); err != nil {
				t.Error(err)
			}
			digest := sha256.Sum256(payload)
			if receipt.Size != int64(len(payload)) || receipt.SHA256 != hex.EncodeToString(digest[:]) || receipt.ETag != `"fixture-etag"` {
				t.Error("incorrect commit receipt")
			}
			committed = true
		default:
			w.WriteHeader(404)
		}
	}))
	defer server.Close()
	endpoint = server.URL
	g := &gateway{control: endpoint, token: "fixture-transfer-token", local: true,
		client: &http.Client{Timeout: 5 * time.Second}, uploadSlots: make(chan struct{}, 4)}
	req := httptest.NewRequest("PUT", fmt.Sprintf("http://gateway/upload?token=%s", strings.Repeat("x", 54)), bytes.NewReader(payload))
	req.SetPathValue("version", version)
	response := httptest.NewRecorder()
	g.configuration(response, req)
	if response.Code != 200 || !committed {
		t.Fatalf("upload returned %d", response.Code)
	}
	if !bytes.HasPrefix(staged, []byte("TPSTATE1")) || bytes.Contains(staged, payload[:64]) {
		t.Fatal("staging did not contain ciphertext")
	}
}
