package main

import "strings"

// The upstream listener supplies bare UUIDs to runner Jobs; APIs store run-
// prefixed identities. Accept either spelling and use one canonical identity.
func canonicalRunID(value string) (string, bool) {
	id := strings.TrimPrefix(value, "run-")
	if !idPattern.MatchString(id) {
		return "", false
	}
	return "run-" + id, true
}
