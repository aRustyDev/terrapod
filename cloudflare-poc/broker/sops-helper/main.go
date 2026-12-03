package main

import (
	"bytes"
	"context"
	"encoding/json"
	"log"
	"net/http"
	"os"
	"os/exec"
	"regexp"
	"time"
)

type decryptRequest struct {
	Identity string
	Document string
}

var identityPattern = regexp.MustCompile("^AGE-SECRET-KEY-1[A-Z0-9]{58}$")

func main() {
	mux := http.NewServeMux()
	binary := os.Getenv("SOPS_BIN")
	if binary == "" {
		binary = "/usr/local/bin/sops"
	}
	if stat, err := os.Stat(binary); err != nil || stat.Mode()&0111 == 0 {
		log.Fatal("SOPS is not installed")
	}
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) })
	mux.HandleFunc("POST /decrypt", func(w http.ResponseWriter, r *http.Request) {
		var input decryptRequest
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256*1024)).Decode(&input); err != nil ||
			!identityPattern.MatchString(input.Identity) || len(input.Document) > 48*1024 {
			w.WriteHeader(400)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, binary, "--decrypt", "--input-type", "json", "--output-type", "json", "/dev/stdin")
		cmd.Env = []string{"SOPS_AGE_KEY=" + input.Identity}
		cmd.Stdin = bytes.NewBufferString(input.Document)
		cleartext, err := cmd.Output()
		if err != nil || len(cleartext) > 48*1024 || !json.Valid(cleartext) {
			w.WriteHeader(422)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write(cleartext)
	})
	address := os.Getenv("SOPS_LISTEN")
	if address == "" {
		address = "0.0.0.0:8080"
	}
	server := &http.Server{
		Addr: address, Handler: mux, ReadHeaderTimeout: 3 * time.Second,
		ReadTimeout: 6 * time.Second, WriteTimeout: 8 * time.Second, IdleTimeout: 15 * time.Second,
	}
	log.Fatal(server.ListenAndServe())
}
