package main

import (
	"errors"
	"io"
	"os"
	"strconv"
)

// rewriteStateSerial validates the whole state before writing, then copies the
// original JSON while changing only its top-level serial. The caller owns and
// removes the ephemeral source file; this helper never writes plaintext to R2.
func rewriteStateSerial(src *os.File, dst io.Writer, next int64, maxBytes int64) (int64, string, error) {
	if next < 0 || maxBytes <= 0 {
		return 0, "", errors.New("invalid state serial or limit")
	}
	info, err := src.Stat()
	if err != nil {
		return 0, "", err
	}
	if info.Size() > maxBytes {
		return 0, "", errStateTooLarge
	}
	state, err := parseState(io.NewSectionReader(src, 0, info.Size()))
	if err != nil {
		return 0, "", err
	}
	previous, lineage, valueStart, valueEnd := state.serial, state.lineage, state.start, state.end
	replacement := strconv.FormatInt(next, 10)
	if info.Size()-(valueEnd-valueStart)+int64(len(replacement)) > maxBytes {
		return 0, "", errStateTooLarge
	}
	if _, err := io.Copy(dst, io.NewSectionReader(src, 0, valueStart)); err != nil {
		return 0, "", err
	}
	if _, err := io.WriteString(dst, replacement); err != nil {
		return 0, "", err
	}
	if _, err := io.Copy(dst, io.NewSectionReader(src, valueEnd, info.Size()-valueEnd)); err != nil {
		return 0, "", err
	}
	return previous, lineage, nil
}
