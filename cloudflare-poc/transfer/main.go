package main

import (
	"bytes"
	"context"
	"crypto/subtle"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"
)

var idPattern = regexp.MustCompile("^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$")

type gateway struct {
	control      string
	token        string
	client       *http.Client
	local        bool
	boundStaging bool
	uploadSlots  chan struct{}
	proxy        http.Handler
}

type upload struct {
	TransferID  string
	Key         string
	UploadURL   string
	Local       bool
	MaxBytes    int64
	ExpectedMD5 string
	Lineage     string
	Serial      int64
}

func main() {
	control := strings.TrimRight(os.Getenv("TP_CONTROL_URL"), "/")
	token := os.Getenv("TP_TRANSFER_TOKEN")
	local := os.Getenv("TP_ALLOW_LOCAL_HTTP") == "true"
	if token == "" || !validOrigin(control, local) {
		log.Fatal("TP_CONTROL_URL and TP_TRANSFER_TOKEN must be configured")
	}
	g := &gateway{
		control: control, token: token, local: local, uploadSlots: make(chan struct{}, 4),
		boundStaging: os.Getenv("TP_FIXTURE_BOUND_STAGING") == "true",
		client: &http.Client{
			Timeout: 8 * time.Minute,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}
	if os.Getenv("TP_CONTROL_PROXY_ENABLED") == "true" {
		proxy, err := newControlProxy(control, local)
		if err != nil {
			log.Fatal("invalid control proxy configuration")
		}
		g.proxy = proxy
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) })
	mux.HandleFunc("GET /readyz", g.ready)
	mux.HandleFunc("PUT /api/tfe/v2/state-versions/{version}/{kind}", g.put)
	mux.HandleFunc("PUT /api/tfe/v2/configuration-versions/{version}/upload", g.configuration)
	if os.Getenv("TP_OPERATOR_STATE_ENABLED") == "true" {
		mux.HandleFunc("POST /api/v1/workspaces/{workspace}/state-versions/actions/upload", g.operatorUpload)
		mux.HandleFunc("POST /api/terrapod/v1/workspaces/{workspace}/state-versions/actions/upload", g.operatorUpload)
		mux.HandleFunc("POST /api/v1/state-versions/{version}/actions/rollback", g.operatorRollback)
		mux.HandleFunc("POST /api/terrapod/v1/state-versions/{version}/actions/rollback", g.operatorRollback)
		mux.HandleFunc("PUT /api/v1/runs/{run}/artifacts/state", g.runnerStateUpload)
		mux.HandleFunc("PUT /api/terrapod/v1/runs/{run}/artifacts/state", g.runnerStateUpload)
		if internal := os.Getenv("TP_INTERNAL_LISTEN"); internal != "" {
			private := &http.Server{Addr: internal, Handler: g.internalOperatorHandler(), ReadHeaderTimeout: 5 * time.Second,
				ReadTimeout: 8 * time.Minute, WriteTimeout: 9 * time.Minute, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 16 * 1024}
			go func() { log.Fatal(private.ListenAndServe()) }()
		}
	}
	if os.Getenv("TP_UPSTREAM_ARTIFACTS_ENABLED") == "true" {
		mux.HandleFunc("PUT /api/v1/runs/{run}/artifacts/{kind}", g.upstreamArtifact)
		mux.HandleFunc("PUT /api/terrapod/v1/runs/{run}/artifacts/{kind}", g.upstreamArtifact)
	}
	if g.proxy != nil {
		mux.Handle("/", g.proxy)
	}
	listen := os.Getenv("TP_LISTEN")
	if listen == "" && os.Getenv("PORT") != "" {
		listen = "0.0.0.0:" + os.Getenv("PORT")
	}
	if listen == "" {
		listen = "127.0.0.1:8788"
	}
	protocols := new(http.Protocols)
	protocols.SetHTTP1(true)
	protocols.SetHTTP2(true)
	protocols.SetUnencryptedHTTP2(true)
	server := &http.Server{
		Addr: listen, Handler: mux, ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout: 8 * time.Minute, WriteTimeout: 9 * time.Minute, IdleTimeout: 30 * time.Second,
		MaxHeaderBytes: 16 * 1024,
		Protocols:      protocols,
	}
	if certPEM, ok := os.LookupEnv("TP_TLS_CERT_PEM"); ok {
		pair, err := tls.X509KeyPair([]byte(certPEM), []byte(os.Getenv("TP_TLS_KEY_PEM")))
		if err != nil {
			log.Fatal("invalid gateway TLS key pair")
		}
		server.TLSConfig = &tls.Config{Certificates: []tls.Certificate{pair}, MinVersion: tls.VersionTLS12}
		log.Fatal(server.ListenAndServeTLS("", ""))
	}
	cert, key := os.Getenv("TP_TLS_CERT"), os.Getenv("TP_TLS_KEY")
	if cert != "" && key != "" {
		log.Fatal(server.ListenAndServeTLS(cert, key))
	}
	log.Fatal(server.ListenAndServe())
}

// This listener is reachable only through the Container port binding. Its
// separate capability prevents public HTTP clients from using this path.
func (g *gateway) internalOperatorHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) })
	mux.HandleFunc("POST /api/v1/state-versions/{version}/actions/rollback", g.operatorRollback)
	mux.HandleFunc("POST /api/terrapod/v1/state-versions/{version}/actions/rollback", g.operatorRollback)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if subtle.ConstantTimeCompare([]byte(r.Header.Get("X-Terrapod-Internal")), []byte(g.token)) != 1 {
			http.Error(w, "Unauthorized", 401)
			return
		}
		r.Header.Del("X-Terrapod-Internal")
		mux.ServeHTTP(w, r)
	})
}

func (g *gateway) ready(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, g.control+"/internal/transfers/ready", nil)
	if err == nil {
		request.Header.Set("Authorization", "Bearer "+g.token)
		response, connectionError := g.client.Do(request)
		if connectionError == nil {
			defer response.Body.Close()
			if response.StatusCode == 204 {
				w.WriteHeader(204)
				return
			}
		}
	}
	w.WriteHeader(503)
}

func validOrigin(value string, local bool) bool {
	u, err := url.Parse(value)
	return err == nil && u.Host != "" && u.User == nil && u.Path == "" && u.RawQuery == "" &&
		(u.Scheme == "https" || (local && u.Scheme == "http" && u.Hostname() == "127.0.0.1"))
}

func (g *gateway) put(w http.ResponseWriter, request *http.Request) {
	version := request.PathValue("version")
	kind := request.PathValue("kind")
	token := request.URL.Query().Get("token")
	if !strings.HasPrefix(version, "sv-") || !idPattern.MatchString(strings.TrimPrefix(version, "sv-")) ||
		(kind != "content" && kind != "json-content") {
		http.NotFound(w, request)
		return
	}
	if len(token) != 54 {
		http.Error(w, "Invalid transfer grant", 403)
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

	path := "/internal/transfers/" + version
	if kind == "json-content" {
		status := g.call(request.Context(), path+"/json-content", map[string]string{"token": token}, nil)
		if status == 200 {
			if written, err := io.Copy(io.Discard, io.LimitReader(request.Body, stateLimit+1)); err != nil || written > stateLimit {
				status = 413
			}
		}
		w.WriteHeader(status)
		return
	}
	var transfer upload
	status := g.call(request.Context(), path+"/start", map[string]string{"token": token}, &transfer)
	if status != 200 {
		http.Error(w, http.StatusText(status), status)
		return
	}
	status = g.stage(request, path, transfer)
	if status == 200 {
		w.WriteHeader(200)
	} else {
		http.Error(w, http.StatusText(status), status)
	}
}

func (g *gateway) stage(request *http.Request, path string, transfer upload) int {
	receipt, status := g.encryptToStaging(request.Context(), request.Body, request.ContentLength, transfer)
	if status != 200 {
		return status
	}
	return g.call(request.Context(), path+"/commit/"+transfer.TransferID, receipt, nil)
}

func (g *gateway) encryptToStaging(ctx context.Context, source io.Reader, contentLength int64, transfer upload) (stateReceipt, int) {
	key, err := base64.RawURLEncoding.DecodeString(transfer.Key)
	if err != nil || len(key) != 32 || !strings.HasPrefix(transfer.TransferID, "upl-") ||
		!idPattern.MatchString(strings.TrimPrefix(transfer.TransferID, "upl-")) ||
		transfer.MaxBytes < 1 || transfer.MaxBytes > stateLimit {
		log.Print("control returned an invalid transfer reservation")
		return stateReceipt{}, 502
	}
	if contentLength > transfer.MaxBytes {
		return stateReceipt{}, 413
	}
	file, err := os.CreateTemp("", "terrapod-encrypted-state-*")
	if err != nil {
		return stateReceipt{}, 503
	}
	defer os.Remove(file.Name())
	defer file.Close()
	receipt, err := inspectAndEncrypt(source, file, key, transfer.MaxBytes)
	if errors.Is(err, errStateTooLarge) {
		return stateReceipt{}, 413
	}
	if err != nil || receipt.MD5 != transfer.ExpectedMD5 || receipt.Lineage != transfer.Lineage || receipt.Serial != transfer.Serial {
		return stateReceipt{}, 422
	}
	size, err := file.Seek(0, io.SeekCurrent)
	if err != nil {
		return stateReceipt{}, 503
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return stateReceipt{}, 503
	}

	uploadURL, err := url.Parse(transfer.UploadURL)
	if err != nil || !g.allowedObjectURL(uploadURL, transfer.Local) {
		return stateReceipt{}, 502
	}

	put, err := http.NewRequestWithContext(ctx, http.MethodPut, uploadURL.String(), file)
	if err != nil {
		return stateReceipt{}, 502
	}
	put.ContentLength = size
	put.Header.Set("Content-Type", "application/octet-stream")
	put.Header.Set("If-None-Match", "*")
	if transfer.Local {
		put.Header.Set("Authorization", "Bearer "+g.token)
	}
	response, err := g.client.Do(put)
	if err != nil {
		return stateReceipt{}, 503
	}
	defer response.Body.Close()
	if response.StatusCode != 200 || response.Header.Get("ETag") == "" {
		return stateReceipt{}, 503
	}
	receipt.ETag = response.Header.Get("ETag")
	return receipt, 200
}

func (g *gateway) allowedObjectURL(location *url.URL, local bool) bool {
	if location.User != nil {
		return false
	}
	if local {
		controlURL, _ := url.Parse(g.control)
		return (g.local || (g.boundStaging && location.Scheme == "https")) && location.Host == controlURL.Host && location.Scheme == controlURL.Scheme
	}
	return location.Scheme == "https" && strings.HasSuffix(location.Hostname(), ".r2.cloudflarestorage.com")
}

func (g *gateway) call(ctx context.Context, path string, input any, result any) int {
	body, err := json.Marshal(input)
	if err != nil {
		return 500
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, g.control+path, bytes.NewReader(body))
	if err != nil {
		return 502
	}
	request.Header.Set("Authorization", "Bearer "+g.token)
	request.Header.Set("Content-Type", "application/json")
	response, err := g.client.Do(request)
	if err != nil {
		return 503
	}
	defer response.Body.Close()
	if response.StatusCode == 200 && result != nil {
		if err := json.NewDecoder(io.LimitReader(response.Body, 32*1024)).Decode(result); err != nil {
			log.Print("could not decode the control plane transfer response")
			return 502
		}
	}
	return response.StatusCode
}
