// Annotated fixture for manifests/semgrep-lifetime/resource-lifetime.yaml. Read by a scanner, never compiled or run.

package d

import (
	"errors"
	"io"
	"net/http"
	"os"
)

func Leaky() error {
	// ruleid: cw-acquire-never-released-go
	f, err := os.Open("a")
	if err != nil { return err }
	_ = f.Name()
	return nil
}
func Tidy() error {
	// ok: cw-acquire-never-released-go, cw-release-skipped-go
	f, err := os.Open("a")
	if err != nil { return err }
	defer f.Close()
	return nil
}
func Factory() (*os.File, error) {
	// ok: cw-acquire-never-released-go, cw-release-skipped-go
	f, err := os.Open("a")
	if err != nil { return nil, err }
	return f, nil
}
func Body() error {
	// ruleid: cw-acquire-never-released-go
	r, err := http.Get("http://x")
	if err != nil { return err }
	_ = r.StatusCode
	return nil
}
func Early(b bool) error {
	// ruleid: cw-release-skipped-go
	f, err := os.Open("a")
	if err != nil { return err }
	if b { return nil }
	f.Close()
	return nil
}
func Handoff(p Pool) error {
	// ok: cw-acquire-never-released-go, cw-release-skipped-go
	f, err := os.Open("a")
	if err != nil { return err }
	p.Own(f)
	return nil
}

func Plain() error {
	// ok: cw-acquire-never-released-go, cw-release-skipped-go
	r, err := http.Get("http://x")
	if err != nil { return err }
	_, err = io.ReadAll(r.Body)
	r.Body.Close()
	return err
}
func Given() error {
	// ok: cw-acquire-never-released-go, cw-release-skipped-go
	r, err := http.Get("http://x")
	if err != nil { return err }
	return parse(r)
}
func Helper() (int, error) {
	// ok: cw-acquire-never-released-go, cw-release-skipped-go
	f, err := os.Open("a")
	if err != nil { return 0, err }
	n, err := readAndClose(f)
	return n, err
}
func Struct() (*Seg, error) {
	// ok: cw-acquire-never-released-go, cw-release-skipped-go
	f, err := os.Open("a")
	if err != nil { return nil, err }
	return &Seg{File: f}, nil
}
func ReadOnly() ([]byte, error) {
	// ruleid: cw-acquire-never-released-go
	r, err := http.Get("http://x")
	if err != nil { return nil, err }
	return io.ReadAll(r.Body)
}

func FirstCheck() error {
	// ok: cw-acquire-never-released-go, cw-release-skipped-go
	f, err := os.Open("a")
	if err != nil { return err }
	f.Close()
	return nil
}
func ReadFails() error {
	// ruleid: cw-release-skipped-go
	f, err := os.Open("a")
	if err != nil { return err }
	_, err = f.Stat()
	if err != nil { return err }
	f.Close()
	return nil
}
func Closes() error {
	// ok: cw-acquire-never-released-go, cw-release-skipped-go
	f, err := os.Open("a")
	if err != nil { return err }
	_, err = f.Stat()
	if err != nil { f.Close(); return err }
	f.Close()
	return nil
}
func InReturn() error {
	// ok: cw-acquire-never-released-go, cw-release-skipped-go
	f, err := os.Create("a")
	if err != nil { return err }
	if _, err := f.Write(nil); err != nil {
		return errors.Join(err, f.Close())
	}
	if err := f.Close(); err != nil { return err }
	return nil
}
