package main

import (
	"bytes"
	"errors"
	"io"
	"os"
	"strings"
	"testing"
)

func stateFile(t *testing.T, value string) *os.File {
	t.Helper()
	file, err := os.CreateTemp(t.TempDir(), "state-*")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.WriteString(file, value); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { file.Close() })
	return file
}

func TestRewriteStateSerialPreservesOtherContent(t *testing.T) {
	input := ` {"lineage":"original","nested":{"serial":99},"serial" : 12,"resources":[{"value":"serial:12"}]} `
	var output bytes.Buffer
	previous, lineage, err := rewriteStateSerial(stateFile(t, input), &output, 15, stateLimit)
	if err != nil || previous != 12 || lineage != "original" {
		t.Fatalf("rewrite returned %d %q %v", previous, lineage, err)
	}
	want := strings.Replace(input, `"serial" : 12`, `"serial" : 15`, 1)
	if output.String() != want {
		t.Fatalf("unexpected rewritten state: %q", output.String())
	}
}

func TestRewriteStateSerialRejectsInvalidBeforeWriting(t *testing.T) {
	for _, input := range []string{
		`{"serial":1,"serial":2,"lineage":"x"}`,
		`{"serial":1.5,"lineage":"x"}`,
		`{"serial":1,"lineage":"x"} {}`,
		`{"serial":1,"lineage":"x","items":[1,2}`,
	} {
		var output bytes.Buffer
		if _, _, err := rewriteStateSerial(stateFile(t, input), &output, 2, stateLimit); err == nil || output.Len() != 0 {
			t.Fatalf("accepted invalid input or wrote output: %q", input)
		}
	}
}

func TestRewriteStateSerialEnforcesOutputLimit(t *testing.T) {
	input := `{"serial":9,"lineage":"x"}`
	var output bytes.Buffer
	_, _, err := rewriteStateSerial(stateFile(t, input), &output, 10, int64(len(input)))
	if !errors.Is(err, errStateTooLarge) || output.Len() != 0 {
		t.Fatalf("expected output size refusal, got %v", err)
	}
}
