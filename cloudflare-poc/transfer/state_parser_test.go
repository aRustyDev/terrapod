package main

import (
	"io"
	"runtime"
	"strings"
	"testing"
)

type repeatingX struct{}

func (repeatingX) Read(b []byte) (int, error) {
	for i := range b {
		b[i] = 'x'
	}
	return len(b), nil
}

func TestStateParserHandlesHugeScalarWithBoundedHeap(t *testing.T) {
	const size = 256 * 1024 * 1024
	start := `{"serial":1,"lineage":"fixture","output":"`
	end := `"}`
	input := io.MultiReader(strings.NewReader(start), io.LimitReader(repeatingX{}, int64(size-len(start)-len(end))), strings.NewReader(end))
	runtime.GC()
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	serial, lineage, err := readStateHeader(input)
	runtime.ReadMemStats(&after)
	if err != nil || serial != 1 || lineage != "fixture" {
		t.Fatalf("invalid parse: %d %q %v", serial, lineage, err)
	}
	if after.TotalAlloc-before.TotalAlloc > 8*1024*1024 {
		t.Fatalf("parser allocated %d bytes", after.TotalAlloc-before.TotalAlloc)
	}
}

func TestStateParserRejectsDuplicateEscapedRootKeys(t *testing.T) {
	for _, input := range []string{
		`{"serial":1,"\u0073erial":2,"lineage":"fixture"}`,
		`{"serial":1,"lineage":"fixture","\u006cineage":"fixture"}`,
	} {
		if _, _, err := readStateHeader(strings.NewReader(input)); err == nil {
			t.Fatal("duplicate root key was accepted")
		}
	}
}
