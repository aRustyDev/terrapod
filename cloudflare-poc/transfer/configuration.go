package main

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
)

type configurationUpload struct {
	TransferID string
	Key        string
	UploadURL  string
	Local      bool
	MaxBytes   int64
}

// configuration receives a capability URL without a bearer token. It stores
// only encrypted bytes in the temporary file and the intermediate R2 bucket.
func (g *gateway) configuration(w http.ResponseWriter, request *http.Request) {
	version := request.PathValue("version")
	token := request.URL.Query().Get("token")
	if !strings.HasPrefix(version, "cv-") || !idPattern.MatchString(strings.TrimPrefix(version, "cv-")) || len(token) != 54 {
		http.Error(w, "Invalid configuration upload grant", 403)
		return
	}
	select {
	case g.uploadSlots <- struct{}{}:
		defer func() { <-g.uploadSlots }()
	default:
		w.Header().Set("Retry-After", "2")
		http.Error(w, "Transfer gateway at capacity", 503)
		return
	}
	path := "/internal/configurations/" + version
	var upload configurationUpload
	status := g.call(request.Context(), path+"/start", map[string]string{"token": token}, &upload)
	if status != 200 {
		http.Error(w, http.StatusText(status), status)
		return
	}
	key, err := base64.RawURLEncoding.DecodeString(upload.Key)
	location, urlErr := url.Parse(upload.UploadURL)
	if err != nil || len(key) != 32 || !strings.HasPrefix(upload.TransferID, "upl-") ||
		!idPattern.MatchString(strings.TrimPrefix(upload.TransferID, "upl-")) || upload.MaxBytes < 1 ||
		upload.MaxBytes > stateLimit || urlErr != nil || !g.allowedObjectURL(location, upload.Local) {
		http.Error(w, "Invalid configuration transfer", 502)
		return
	}
	if request.ContentLength > upload.MaxBytes {
		http.Error(w, "Configuration exceeds limit", 413)
		return
	}
	file, err := os.CreateTemp("", "terrapod-encrypted-configuration-*")
	if err != nil {
		http.Error(w, "Transfer unavailable", 503)
		return
	}
	defer os.Remove(file.Name())
	defer file.Close()
	writer, err := newEnvelopeWriter(file, key)
	if err != nil {
		http.Error(w, "Transfer unavailable", 503)
		return
	}
	digest := sha256.New()
	limited := &io.LimitedReader{R: request.Body, N: upload.MaxBytes + 1}
	size, err := io.Copy(io.MultiWriter(writer, digest), limited)
	if err != nil || size == 0 || limited.N == 0 {
		status := 422
		if limited.N == 0 {
			status = 413
		}
		http.Error(w, http.StatusText(status), status)
		return
	}
	if err := writer.finish(); err != nil {
		http.Error(w, "Transfer unavailable", 503)
		return
	}
	encryptedSize, err := file.Seek(0, io.SeekCurrent)
	if err != nil {
		http.Error(w, "Transfer unavailable", 503)
		return
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		http.Error(w, "Transfer unavailable", 503)
		return
	}
	put, err := http.NewRequestWithContext(request.Context(), http.MethodPut, location.String(), file)
	if err != nil {
		http.Error(w, "Transfer unavailable", 503)
		return
	}
	put.ContentLength = encryptedSize
	put.Header.Set("Content-Type", "application/octet-stream")
	put.Header.Set("If-None-Match", "*")
	if upload.Local {
		put.Header.Set("Authorization", "Bearer "+g.token)
	}
	response, err := g.client.Do(put)
	if err != nil {
		http.Error(w, "Staging unavailable", 503)
		return
	}
	response.Body.Close()
	etag := response.Header.Get("ETag")
	if response.StatusCode != 200 || etag == "" {
		http.Error(w, "Staging unavailable", 503)
		return
	}
	status = g.call(request.Context(), path+"/commit/"+upload.TransferID,
		map[string]any{"size": size, "sha256": hex.EncodeToString(digest.Sum(nil)), "etag": etag}, nil)
	if status != 200 {
		http.Error(w, http.StatusText(status), status)
		return
	}
	w.WriteHeader(200)
}
