package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"errors"
	"log"
	"math/big"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"time"
)

var validName = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$`)
var errInvalidAuthority = errors.New("invalid listener CA")

type authority struct {
	certificate *x509.Certificate
	key         ed25519.PrivateKey
	pem         string
	ttl         time.Duration
}

func certificateTTL(value string) (time.Duration, error) {
	if value == "" || value == "3600" {
		return time.Hour, nil
	}
	seconds, err := strconv.Atoi(value)
	if err != nil || seconds < 60 || seconds > 300 {
		return 0, errors.New("invalid listener certificate TTL")
	}
	return time.Duration(seconds) * time.Second, nil
}

func loadAuthority() (*authority, error) {
	certPEM := os.Getenv("LISTENER_CA_CERT")
	certBlock, _ := pem.Decode([]byte(certPEM))
	keyBlock, _ := pem.Decode([]byte(os.Getenv("LISTENER_CA_KEY")))
	if certBlock == nil || keyBlock == nil {
		return nil, errInvalidAuthority
	}
	cert, err := x509.ParseCertificate(certBlock.Bytes)
	if err != nil || !cert.IsCA || cert.KeyUsage&x509.KeyUsageCertSign == 0 {
		return nil, errInvalidAuthority
	}
	parsed, err := x509.ParsePKCS8PrivateKey(keyBlock.Bytes)
	if err != nil {
		return nil, errInvalidAuthority
	}
	key, ok := parsed.(ed25519.PrivateKey)
	if !ok || !key.Public().(ed25519.PublicKey).Equal(cert.PublicKey) || time.Now().Before(cert.NotBefore) || time.Now().After(cert.NotAfter) {
		return nil, errInvalidAuthority
	}
	ttl, err := certificateTTL(os.Getenv("LISTENER_CA_TTL_SECONDS"))
	if err != nil {
		return nil, err
	}
	return &authority{certificate: cert, key: key, pem: certPEM, ttl: ttl}, nil
}

func (ca *authority) issue(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Name string `json:"name"`
		Pool string `json:"pool"`
	}
	r.Body = http.MaxBytesReader(w, r.Body, 2048)
	if err := json.NewDecoder(r.Body).Decode(&input); err != nil || !validName.MatchString(input.Name) || !validName.MatchString(input.Pool) {
		http.Error(w, "Invalid identity", http.StatusBadRequest)
		return
	}
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		http.Error(w, "Signing unavailable", 503)
		return
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		http.Error(w, "Signing unavailable", 503)
		return
	}
	issuedAt := time.Now().UTC()
	ttl := ca.ttl
	if ttl == 0 {
		ttl = time.Hour
	}
	notAfter := issuedAt.Add(ttl)
	if notAfter.After(ca.certificate.NotAfter) {
		http.Error(w, "Signing unavailable", 503)
		return
	}
	template := &x509.Certificate{SerialNumber: serial, Subject: pkix.Name{CommonName: input.Name, Organization: []string{input.Pool}},
		NotBefore: issuedAt.Add(-time.Minute), NotAfter: notAfter, KeyUsage: x509.KeyUsageDigitalSignature,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}, BasicConstraintsValid: true}
	der, err := x509.CreateCertificate(rand.Reader, template, ca.certificate, public, ca.key)
	if err != nil {
		http.Error(w, "Signing unavailable", 503)
		return
	}
	key, err := x509.MarshalPKCS8PrivateKey(private)
	if err != nil {
		http.Error(w, "Signing unavailable", 503)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]string{
		"certificate":    string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})),
		"private_key":    string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: key})),
		"ca_certificate": ca.pem,
	})
}

func main() {
	ca, err := loadAuthority()
	if err != nil {
		log.Fatal("invalid listener CA")
	}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /issue", ca.issue)
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		if time.Now().Add(ca.ttl).After(ca.certificate.NotAfter) {
			w.WriteHeader(503)
			return
		}
		w.WriteHeader(204)
	})
	address := os.Getenv("LISTENER_CA_LISTEN")
	if address == "" {
		address = ":8080"
	}
	server := &http.Server{Addr: address, Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	log.Fatal(server.ListenAndServe())
}
