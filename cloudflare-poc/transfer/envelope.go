package main

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/binary"
	"io"
)

const frameSize = 64 * 1024

type envelopeWriter struct {
	dst    io.Writer
	aead   cipher.AEAD
	header [16]byte
	frame  uint32
	buffer []byte
}

func newEnvelopeWriter(dst io.Writer, key []byte) (*envelopeWriter, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	writer := &envelopeWriter{dst: dst, aead: aead, buffer: make([]byte, 0, frameSize)}
	copy(writer.header[:], "TPSTATE1")
	if _, err := rand.Read(writer.header[8:]); err != nil {
		return nil, err
	}
	if _, err := dst.Write(writer.header[:]); err != nil {
		return nil, err
	}
	return writer, nil
}

func (e *envelopeWriter) Write(data []byte) (int, error) {
	written := 0
	for len(data) > 0 {
		amount := min(len(data), frameSize-len(e.buffer))
		e.buffer = append(e.buffer, data[:amount]...)
		data = data[amount:]
		written += amount
		if len(e.buffer) == frameSize {
			if err := e.writeFrame(e.buffer); err != nil {
				return written, err
			}
			e.buffer = e.buffer[:0]
		}
	}
	return written, nil
}

func (e *envelopeWriter) finish() error {
	if len(e.buffer) != 0 {
		if err := e.writeFrame(e.buffer); err != nil {
			return err
		}
	}
	return e.writeFrame(nil)
}

func (e *envelopeWriter) writeFrame(cleartext []byte) error {
	var nonce [12]byte
	var associated [24]byte
	copy(nonce[:], e.header[8:])
	binary.BigEndian.PutUint32(nonce[8:], e.frame)
	copy(associated[:], e.header[:])
	copy(associated[16:], nonce[8:])
	binary.BigEndian.PutUint32(associated[20:], uint32(len(cleartext)))
	if _, err := e.dst.Write(associated[20:]); err != nil {
		return err
	}
	if _, err := e.dst.Write(e.aead.Seal(nil, nonce[:], cleartext, associated[:])); err != nil {
		return err
	}
	e.frame++
	return nil
}
