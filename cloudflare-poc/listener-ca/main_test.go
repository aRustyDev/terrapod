package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"math/big"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestIssueListenerCredentials(t *testing.T) {
	public, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	template := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "test-ca"},
		NotBefore: now.Add(-time.Minute), NotAfter: now.Add(24 * time.Hour), IsCA: true,
		BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign}
	der, err := x509.CreateCertificate(rand.Reader, template, template, public, key)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	ca := &authority{certificate: cert, key: key, pem: string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}))}
	response := httptest.NewRecorder()
	ca.issue(response, httptest.NewRequest("POST", "/issue", strings.NewReader(`{"name":"listener-1","pool":"private"}`)))
	if response.Code != 200 {
		t.Fatalf("unexpected response %d", response.Code)
	}
	var output map[string]string
	if err := json.NewDecoder(response.Body).Decode(&output); err != nil {
		t.Fatal(err)
	}
	block, _ := pem.Decode([]byte(output["certificate"]))
	if block == nil {
		t.Fatal("certificate missing")
	}
	issued, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	if err := issued.CheckSignatureFrom(cert); err != nil {
		t.Fatal(err)
	}
	if issued.Subject.CommonName != "listener-1" || issued.NotAfter.Sub(issued.NotBefore) > 61*time.Minute {
		t.Fatal("unexpected identity or certificate lifetime")
	}
	ca.ttl = 120 * time.Second
	short := httptest.NewRecorder()
	ca.issue(short, httptest.NewRequest("POST", "/issue", strings.NewReader(`{"name":"listener-2","pool":"private"}`)))
	var shortOutput map[string]string
	if short.Code != 200 || json.NewDecoder(short.Body).Decode(&shortOutput) != nil {
		t.Fatal("short-lived issuance failed")
	}
	shortBlock, _ := pem.Decode([]byte(shortOutput["certificate"]))
	if shortBlock == nil {
		t.Fatal("short certificate missing")
	}
	shortCert, err := x509.ParseCertificate(shortBlock.Bytes)
	if err != nil || shortCert.NotAfter.Sub(now) > 121*time.Second || shortCert.NotAfter.Sub(now) < 119*time.Second {
		t.Fatal("incorrect short certificate expiry")
	}
	block, _ = pem.Decode([]byte(output["private_key"]))
	if block == nil {
		t.Fatal("private key missing")
	}
	private, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	if !private.(ed25519.PrivateKey).Public().(ed25519.PublicKey).Equal(issued.PublicKey) {
		t.Fatal("key does not match")
	}
	invalid := httptest.NewRecorder()
	ca.issue(invalid, httptest.NewRequest("POST", "/issue", strings.NewReader(`{"name":"../bad","pool":"private"}`)))
	if invalid.Code != 400 {
		t.Fatalf("invalid name response %d", invalid.Code)
	}
}

func TestCertificateTTL(t *testing.T) {
	for input, expected := range map[string]time.Duration{"": time.Hour, "3600": time.Hour, "120": 120 * time.Second} {
		got, err := certificateTTL(input)
		if err != nil || got != expected {
			t.Fatalf("TTL %q: %v %v", input, got, err)
		}
	}
	for _, input := range []string{"0", "59", "301", "-1", "abc"} {
		if _, err := certificateTTL(input); err == nil {
			t.Fatalf("accepted invalid TTL %q", input)
		}
	}
}
