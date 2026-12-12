// Package testfixtures locates the repository-level cross-language fixtures (tests/fixtures).
package testfixtures

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

// Dir returns the absolute path of tests/fixtures in the repository checkout.
func Dir(t testing.TB) string {
	t.Helper()
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("cannot locate fixtures")
	}
	return filepath.Join(filepath.Dir(file), "..", "..", "..", "..", "tests", "fixtures")
}

// Load decodes a fixture file into v.
func Load(t testing.TB, rel string, v any) {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(Dir(t), filepath.Clean(rel))) //nolint:gosec // test-only read of repository fixtures
	if err != nil {
		t.Fatalf("read fixture %s: %v", rel, err)
	}
	if err := json.Unmarshal(b, v); err != nil {
		t.Fatalf("decode fixture %s: %v", rel, err)
	}
}
