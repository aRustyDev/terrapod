package main

import (
	"bytes"
	"crypto/md5"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"strings"
)

type operatorPreview struct {
	CurrentVersion  *string `json:"currentVersion"`
	NextSerial      int64   `json:"nextSerial"`
	Fence           int64   `json:"fence"`
	CompareBaseline bool    `json:"compareBaseline"`
}
type operatorReservation struct {
	Version string `json:"version"`
	Token   string `json:"token"`
	Noop    bool   `json:"noop"`
}

func (g *gateway) operatorUpload(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("workspace")
	if !strings.HasPrefix(id, "ws-") || !idPattern.MatchString(strings.TrimPrefix(id, "ws-")) {
		http.NotFound(w, r)
		return
	}
	g.receiveOperatorState(w, r, "workspaces/"+id, true)
}

func (g *gateway) operatorRollback(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("version")
	if !strings.HasPrefix(id, "sv-") || !idPattern.MatchString(strings.TrimPrefix(id, "sv-")) {
		http.NotFound(w, r)
		return
	}
	g.receiveOperatorStateFromVersion(w, r, "versions/"+id, id)
}

func (g *gateway) runnerStateUpload(w http.ResponseWriter, r *http.Request) {
	id, ok := canonicalRunID(r.PathValue("run"))
	if !ok {
		http.NotFound(w, r)
		return
	}
	g.receiveOperatorState(w, r, "runs/"+id, false)
}

// Control authenticates the forwarded bearer and binds it to the exact
// workspace or attempt. These routes are disabled unless explicitly enabled.
func (g *gateway) receiveOperatorState(w http.ResponseWriter, r *http.Request, target string, manual bool) {
	g.receiveOperatorStateFromVersionOrBody(w, r, target, manual, "")
}

func (g *gateway) receiveOperatorStateFromVersion(w http.ResponseWriter, r *http.Request, target, version string) {
	g.receiveOperatorStateFromVersionOrBody(w, r, target, true, version)
}

func (g *gateway) receiveOperatorStateFromVersionOrBody(w http.ResponseWriter, r *http.Request, target string, manual bool, version string) {
	authorization := r.Header.Get("Authorization")
	if !strings.HasPrefix(authorization, "Bearer ") || len(authorization) > 256 || len(authorization) <= 7 {
		http.Error(w, "Authentication required", 401)
		return
	}
	if r.ContentLength > stateLimit {
		http.Error(w, "State exceeds limit", 413)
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
	internal := "/internal/state-gateway/" + target
	var preview operatorPreview
	if status := g.call(r.Context(), internal+"/authorize", map[string]string{"authorization": authorization}, &preview); status != 200 {
		http.Error(w, http.StatusText(status), status)
		return
	}
	source, err := os.CreateTemp("", "terrapod-state-input-*")
	if err != nil {
		http.Error(w, "Transfer unavailable", 503)
		return
	}
	defer os.Remove(source.Name())
	defer source.Close()
	input := io.Reader(r.Body)
	if version != "" {
		payload, _ := json.Marshal(map[string]string{"authorization": authorization})
		request, err := http.NewRequestWithContext(r.Context(), http.MethodPost, g.control+internal+"/source", bytes.NewReader(payload))
		if err != nil {
			http.Error(w, "Transfer unavailable", 503)
			return
		}
		request.Header.Set("Authorization", "Bearer "+g.token)
		request.Header.Set("Content-Type", "application/json")
		response, err := g.client.Do(request)
		if err != nil {
			http.Error(w, "Transfer unavailable", 503)
			return
		}
		defer response.Body.Close()
		if response.StatusCode != 200 {
			http.Error(w, http.StatusText(response.StatusCode), response.StatusCode)
			return
		}
		input = response.Body
	}
	limited := &io.LimitedReader{R: input, N: stateLimit + 1}
	originalDigest := sha256.New()
	size, err := io.Copy(io.MultiWriter(source, originalDigest), limited)
	if err != nil || size == 0 || limited.N == 0 {
		status := 400
		if limited.N == 0 {
			status = 413
		}
		http.Error(w, http.StatusText(status), status)
		return
	}
	prepared := source
	if manual {
		if preview.NextSerial < 1 {
			http.Error(w, "Invalid state preview", 502)
			return
		}
		prepared, err = os.CreateTemp("", "terrapod-state-rewritten-*")
		if err != nil {
			http.Error(w, "Transfer unavailable", 503)
			return
		}
		defer os.Remove(prepared.Name())
		defer prepared.Close()
		if _, _, err := rewriteStateSerial(source, prepared, preview.NextSerial, stateLimit); err != nil {
			status := 400
			if version != "" {
				status = 422
			}
			if err == errStateTooLarge {
				status = 413
			}
			http.Error(w, http.StatusText(status), status)
			return
		}
	}
	info, err := prepared.Stat()
	if err != nil || info.Size() > stateLimit {
		http.Error(w, "Transfer unavailable", 503)
		return
	}
	serial, lineage, err := readStateHeader(io.NewSectionReader(prepared, 0, info.Size()))
	if err != nil {
		http.Error(w, "Invalid state document", 400)
		return
	}
	if !manual && preview.CompareBaseline && preview.CurrentVersion != nil {
		compact, err := compactStateHash(io.NewSectionReader(prepared, 0, info.Size()))
		if err != nil {
			http.Error(w, "Invalid state", 400)
			return
		}
		same, status := g.sameBaseline(r, internal, authorization, compact)
		if status != 200 {
			http.Error(w, http.StatusText(status), status)
			return
		}
		if same {
			if status := g.call(r.Context(), internal+"/unchanged", map[string]any{"authorization": authorization,
				"expectedVersion": preview.CurrentVersion, "fence": preview.Fence, "compactSHA256": compact}, nil); status != 200 {
				http.Error(w, http.StatusText(status), status)
				return
			}
			w.WriteHeader(200)
			return
		}
	}
	digest := md5.New() // The state reservation contract uses MD5.
	if _, err := io.Copy(digest, io.NewSectionReader(prepared, 0, info.Size())); err != nil {
		http.Error(w, "Transfer unavailable", 503)
		return
	}
	var reservation operatorReservation
	inputDigest := hex.EncodeToString(originalDigest.Sum(nil))
	if version != "" {
		digest := sha256.Sum256([]byte("rollback:" + version))
		inputDigest = hex.EncodeToString(digest[:])
	}
	reservationInput := map[string]any{"authorization": authorization, "expectedVersion": preview.CurrentVersion,
		"serial": serial, "lineage": lineage, "md5": hex.EncodeToString(digest.Sum(nil)),
		"inputSHA256": inputDigest}
	if version != "" {
		reservationInput["fence"] = preview.Fence
	}
	if status := g.call(r.Context(), internal+"/reserve", reservationInput, &reservation); status != 200 {
		http.Error(w, http.StatusText(status), status)
		return
	}
	if reservation.Noop {
		if !manual {
			w.WriteHeader(200)
			return
		}
		if !strings.HasPrefix(reservation.Version, "sv-") || !idPattern.MatchString(strings.TrimPrefix(reservation.Version, "sv-")) {
			http.Error(w, "Invalid state receipt", 502)
			return
		}
		g.operatorResult(w, r, internal, authorization, reservation.Version)
		return
	}
	if !strings.HasPrefix(reservation.Version, "sv-") || !idPattern.MatchString(strings.TrimPrefix(reservation.Version, "sv-")) || len(reservation.Token) != 54 {
		http.Error(w, "Invalid state reservation", 502)
		return
	}
	path := "/internal/transfers/" + reservation.Version
	var staged upload
	if status := g.call(r.Context(), path+"/start", map[string]string{"token": reservation.Token}, &staged); status != 200 {
		http.Error(w, http.StatusText(status), status)
		return
	}
	forward := r.Clone(r.Context())
	forward.Body = io.NopCloser(io.NewSectionReader(prepared, 0, info.Size()))
	forward.ContentLength = info.Size()
	if status := g.stage(forward, path, staged); status != 200 {
		http.Error(w, http.StatusText(status), status)
		return
	}
	if !manual {
		w.WriteHeader(204)
		return
	}
	g.operatorResult(w, r, internal, authorization, reservation.Version)
}

func (g *gateway) operatorResult(w http.ResponseWriter, r *http.Request, internal, authorization, version string) {
	var result json.RawMessage
	if status := g.call(r.Context(), internal+"/result", map[string]string{"authorization": authorization, "version": version}, &result); status != 200 {
		http.Error(w, http.StatusText(status), status)
		return
	}
	w.Header().Set("Content-Type", "application/vnd.api+json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(201)
	_, _ = w.Write(result)
}
