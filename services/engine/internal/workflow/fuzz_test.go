package workflow

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

// FuzzValidate feeds arbitrary JSON documents (seeded with every golden fixture) to the validator.
// Invariants: it never panics, it is deterministic, and "valid" means "no errors".
func FuzzValidate(f *testing.F) {
	for _, name := range []string{"valid.json", "invalid.json"} {
		raw, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "tests", "fixtures", "workflows", name))
		if err != nil {
			f.Skipf("fixtures not available: %v", err)
		}
		var cases []struct {
			Definition json.RawMessage `json:"definition"`
		}
		if err := json.Unmarshal(raw, &cases); err != nil {
			f.Fatal(err)
		}
		for _, c := range cases {
			f.Add([]byte(c.Definition))
		}
	}
	f.Fuzz(func(t *testing.T, data []byte) {
		var doc any
		if json.Unmarshal(data, &doc) != nil {
			return
		}
		first := Validate(doc, DefaultLimits)
		second := Validate(doc, DefaultLimits)
		if !reflect.DeepEqual(first, second) {
			t.Fatalf("validation is not deterministic")
		}
		if first.Valid != (len(first.Errors) == 0) {
			t.Fatalf("valid=%v but %d errors", first.Valid, len(first.Errors))
		}
	})
}
