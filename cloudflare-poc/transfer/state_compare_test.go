package main

import (
	"strings"
	"testing"
)

func TestCompactStateHashIgnoresOnlyWhitespaceOutsideStrings(t *testing.T) {
	base, err := compactStateHash(strings.NewReader(`{"serial":1,"lineage":"fixture","text":"a b\\\"c"}`))
	if err != nil {
		t.Fatal(err)
	}
	equivalent, err := compactStateHash(strings.NewReader(" { \n \"serial\" : 1, \"lineage\": \"fixture\", \"text\": \"a b\\\\\\\"c\" } \n"))
	if err != nil || equivalent != base {
		t.Fatalf("formatting difference: %s %s %v", base, equivalent, err)
	}
	changed, err := compactStateHash(strings.NewReader(`{"serial":1,"lineage":"fixture","text":"ab\\\"c"}`))
	if err != nil || changed == base {
		t.Fatal("changed string was accepted")
	}
}
