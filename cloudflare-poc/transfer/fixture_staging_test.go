package main

import (
	"net/url"
	"testing"
)

func TestFixtureBoundStagingRequiresConfiguredHTTPSOrigin(t *testing.T) {
	g := gateway{control: "https://fixture.example.test", boundStaging: true}
	for _, tc := range []struct {
		uri  string
		want bool
	}{
		{"https://fixture.example.test/internal/transfers/stage", true},
		{"https://elsewhere.example.test/internal/transfers/stage", false},
		{"http://fixture.example.test/internal/transfers/stage", false},
		{"https://user@fixture.example.test/internal/transfers/stage", false},
	} {
		location, err := url.Parse(tc.uri)
		if err != nil {
			t.Fatal(err)
		}
		if got := g.allowedObjectURL(location, true); got != tc.want {
			t.Fatalf("%s allowed=%v", tc.uri, got)
		}
	}
}
