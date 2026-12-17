// Annotated fixture for manifests/opengrep-classes/no-op-control.yaml (Go rule).
// A `mutation:` line marks the fixed twin of a flagged case: the same code with the fix applied.
package auth

import (
	"errors"
	"path/filepath"
)

type User struct{ Admin bool }

type Authz struct{}

// ruleid: cw-no-op-control-go
func SanitizePath(p string) string {
	return p
}

// mutation: cw-no-op-control-go
// ok: cw-no-op-control-go
func SanitizePathFixed(p string) string {
	return filepath.Clean("/" + p)
}

// ruleid: cw-no-op-control-go
func ValidateToken(t string) error {
	return nil
}

// ok: cw-no-op-control-go
func ValidateTokenFixed(t string) error {
	if t == "" {
		return errors.New("empty token")
	}
	return nil
}

// ruleid: cw-no-op-control-go
func (a *Authz) Authorize(u User) bool {
	return true
}

// ok: cw-no-op-control-go
func (a *Authz) AuthorizeFixed(u User) bool {
	return u.Admin
}

// The name is not a control.
// ok: cw-no-op-control-go
func Identity(x string) string {
	return x
}
