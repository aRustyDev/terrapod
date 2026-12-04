package main

import (
	"crypto/md5"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
)

const stateLimit = 256 * 1024 * 1024

var errStateTooLarge = errors.New("state exceeds the transfer limit")

type stateReceipt struct {
	Size    int64  `json:"size"`
	Serial  int64  `json:"serial"`
	Lineage string `json:"lineage"`
	MD5     string `json:"md5"`
	SHA256  string `json:"sha256"`
	ETag    string `json:"etag"`
}

func inspectAndEncrypt(src io.Reader, dst io.Writer, key []byte, maxBytes int64) (stateReceipt, error) {
	limited := &io.LimitedReader{R: src, N: maxBytes + 1}
	md5sum := md5.New() // The stock state protocol uses MD5 for content comparison.
	sha := sha256.New()
	envelope, err := newEnvelopeWriter(dst, key)
	if err != nil {
		return stateReceipt{}, err
	}
	input := io.TeeReader(limited, io.MultiWriter(md5sum, sha, envelope))
	serial, lineage, err := readStateHeader(input)
	if limited.N == 0 {
		return stateReceipt{}, errStateTooLarge
	}
	if err != nil {
		return stateReceipt{}, err
	}
	if err := envelope.finish(); err != nil {
		return stateReceipt{}, err
	}
	return stateReceipt{
		Size: maxBytes + 1 - limited.N, Serial: serial, Lineage: lineage,
		MD5: hex.EncodeToString(md5sum.Sum(nil)), SHA256: hex.EncodeToString(sha.Sum(nil)),
	}, nil
}

func readStateHeader(src io.Reader) (int64, string, error) {
	state, err := parseState(src)
	if err != nil {
		return 0, "", err
	}
	return state.serial, state.lineage, nil
}
