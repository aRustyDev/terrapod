package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
)

// compactStateHash ignores only JSON whitespace outside strings. It does not
// reorder keys or normalize numbers, so equal digests imply identical tokens.
func compactStateHash(r io.Reader) (string, error) {
	hash := sha256.New()
	buf := make([]byte, 64*1024)
	var inString, escaped bool
	var total int64
	for {
		n, err := r.Read(buf)
		total += int64(n)
		if total > stateLimit {
			return "", errStateTooLarge
		}
		out := buf[:0]
		for _, b := range buf[:n] {
			if inString {
				out = append(out, b)
				if escaped {
					escaped = false
				} else if b == '\\' {
					escaped = true
				} else if b == '"' {
					inString = false
				}
			} else if b == '"' {
				inString = true
				out = append(out, b)
			} else if b != ' ' && b != '\n' && b != '\r' && b != '\t' {
				out = append(out, b)
			}
		}
		_, _ = hash.Write(out)
		if err == io.EOF {
			return hex.EncodeToString(hash.Sum(nil)), nil
		}
		if err != nil {
			return "", err
		}
	}
}

// The returned baseline is private and comes from the control plane after it
// checks the exact apply lease. The final receipt is separately fenced in D1.
func (g *gateway) sameBaseline(r *http.Request, internal, authorization, inputHash string) (bool, int) {
	body, _ := json.Marshal(map[string]string{"authorization": authorization})
	req, err := http.NewRequestWithContext(r.Context(), http.MethodPost, g.control+internal+"/baseline", bytes.NewReader(body))
	if err != nil {
		return false, 502
	}
	req.Header.Set("Authorization", "Bearer "+g.token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := g.client.Do(req)
	if err != nil {
		return false, 503
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return false, resp.StatusCode
	}
	baselineHash, err := compactStateHash(resp.Body)
	if err != nil {
		return false, 503
	}
	return baselineHash == inputHash, 200
}
