package workflow

import (
	"bytes"
	"encoding/json"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"testing"
	"time"

	"flowforge/services/engine/internal/testfixtures"
)

func TestWorkflowFixturesValid(t *testing.T) {
	var cases []struct {
		Description string          `json:"description"`
		Definition  json.RawMessage `json:"definition"`
	}
	testfixtures.Load(t, "workflows/valid.json", &cases)
	for _, c := range cases {
		t.Run(c.Description, func(t *testing.T) {
			def, res, err := Parse(c.Definition, DefaultLimits)
			if err != nil || !res.Valid || def == nil {
				t.Fatalf("expected valid, got err=%v errors=%+v", err, res.Errors)
			}
		})
	}
}

func TestWorkflowFixturesInvalid(t *testing.T) {
	var cases []struct {
		Description    string          `json:"description"`
		Definition     json.RawMessage `json:"definition"`
		ExpectedErrors []string        `json:"expectedErrors"`
	}
	testfixtures.Load(t, "workflows/invalid.json", &cases)
	for _, c := range cases {
		t.Run(c.Description, func(t *testing.T) {
			doc, err := decodeJSON(c.Definition)
			if err != nil {
				t.Fatal(err)
			}
			res := Validate(doc, DefaultLimits)
			got := res.Codes()
			sort.Strings(got)
			want := append([]string(nil), c.ExpectedErrors...)
			sort.Strings(want)
			if res.Valid || !reflect.DeepEqual(got, want) {
				t.Fatalf("codes=%v want %v (%+v)", got, want, res.Errors)
			}
		})
	}
}

func TestLimits(t *testing.T) {
	doc, _ := decodeJSON([]byte(`{"schemaVersion":1,"nodes":[{"id":"t","type":"manual_trigger","typeVersion":1,"config":{}},{"id":"a","type":"log","typeVersion":1,"config":{"message":"x"}}],"edges":[{"id":"e","source":"t","target":"a","sourceHandle":"out","targetHandle":"in"}]}`))
	res := Validate(doc, Limits{MaxNodes: 1, MaxEdges: 0})
	got := res.Codes()
	sort.Strings(got)
	if !reflect.DeepEqual(got, []string{"TOO_MANY_EDGES", "TOO_MANY_NODES"}) {
		t.Fatalf("got %v", got)
	}
}

// TestSchemaCopiesMatchSource fails when internal/workflow/schemadata drifts from the canonical
// packages/workflow-schema/schema (run `go generate ./internal/workflow`).
func TestSchemaCopiesMatchSource(t *testing.T) {
	src := filepath.Join(testfixtures.Dir(t), "..", "..", "packages", "workflow-schema", "schema")
	if _, err := os.Stat(src); err != nil {
		t.Skip("canonical schema directory not present (engine built outside the monorepo)")
	}
	count := 0
	err := fs.WalkDir(os.DirFS(src), ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		count++
		want, _ := os.ReadFile(filepath.Join(src, p))
		got, err := schemaFS.ReadFile("schemadata/" + p)
		if err != nil {
			t.Errorf("missing embedded copy of %s", p)
			return nil
		}
		if !bytes.Equal(want, got) {
			t.Errorf("embedded %s differs from canonical schema; run go generate ./internal/workflow", p)
		}
		return nil
	})
	if err != nil || count == 0 {
		t.Fatalf("walk: %v (%d files)", err, count)
	}
}

func TestTopologicalSortDeterministic(t *testing.T) {
	order := TopologicalSort([]string{"t", "c", "a", "b", "m"}, []GraphEdge{{"t", "c"}, {"t", "a"}, {"t", "b"}, {"a", "m"}, {"c", "m"}})
	if !reflect.DeepEqual(order, []string{"t", "a", "b", "c", "m"}) {
		t.Fatalf("got %v", order)
	}
	if TopologicalSort([]string{"a", "b"}, []GraphEdge{{"a", "b"}, {"b", "a"}}) != nil {
		t.Fatal("cycle not detected")
	}
}

func TestCronGrammar(t *testing.T) {
	for _, c := range []string{"* * * * *", "*/5 * * * *", "0 9-17/2 * * 1-5", "0,30 0 1,15 1-12 0"} {
		if msg := ValidateCron(c); msg != "" {
			t.Errorf("%q rejected: %s", c, msg)
		}
	}
	for _, c := range []string{"* * * *", "0 0 * * * *", "60 * * * *", "* * * * 7", "5-1 * * * *", "*/0 * * * *", "MON * * * *", "@daily", "? * * * *"} {
		if ValidateCron(c) == "" {
			t.Errorf("%q accepted", c)
		}
	}
}

func TestScheduleTimezones(t *testing.T) {
	if _, err := ParseSchedule("0 9 * * *", "Mars/Olympus_Mons"); err == nil {
		t.Fatal("invalid timezone accepted")
	}
	if _, err := ParseSchedule("0 9 * * *", "america/new_york"); err == nil {
		t.Fatal("case-mismatched timezone accepted")
	}
	s, err := ParseSchedule("0 9 * * *", "Europe/Berlin")
	if err != nil {
		t.Fatal(err)
	}
	// 09:00 Berlin in winter is 08:00 UTC; in summer 07:00 UTC.
	if got := s.Next(time.Date(2026, 1, 10, 0, 0, 0, 0, time.UTC)); !got.Equal(time.Date(2026, 1, 10, 8, 0, 0, 0, time.UTC)) {
		t.Fatalf("winter next=%v", got)
	}
	if got := s.Next(time.Date(2026, 7, 10, 0, 0, 0, 0, time.UTC)); !got.Equal(time.Date(2026, 7, 10, 7, 0, 0, 0, time.UTC)) {
		t.Fatalf("summer next=%v", got)
	}
}

// TestScheduleDST documents the behaviour across daylight-saving transitions (America/New_York,
// 2026-03-08 spring forward at 02:00 → 03:00; 2026-11-01 fall back at 02:00 → 01:00).
func TestScheduleDST(t *testing.T) {
	ny, _ := time.LoadLocation("America/New_York")
	// A 02:30 local schedule: the wall time does not exist on spring-forward day.
	s, err := ParseSchedule("30 2 * * *", "America/New_York")
	if err != nil {
		t.Fatal(err)
	}
	var fires []string
	cur := time.Date(2026, 3, 6, 12, 0, 0, 0, ny)
	for i := 0; i < 4; i++ {
		cur = s.Next(cur)
		fires = append(fires, cur.In(ny).Format("2006-01-02 15:04 MST"))
	}
	t.Logf("spring-forward 02:30 fires: %v", fires)
	// Documented behaviour: the non-existent 02:30 on 2026-03-08 is skipped.
	want := []string{"2026-03-07 02:30 EST", "2026-03-09 02:30 EDT", "2026-03-10 02:30 EDT", "2026-03-11 02:30 EDT"}
	if !reflect.DeepEqual(fires, want) {
		t.Fatalf("spring-forward fires %v, want %v", fires, want)
	}
	// Each fire is unique and strictly increasing.
	seen := map[string]bool{}
	for _, f := range fires {
		if seen[f] {
			t.Fatalf("duplicate fire %s", f)
		}
		seen[f] = true
	}

	// A 01:30 schedule on fall-back day: the wall time occurs twice; we fire exactly once.
	s2, _ := ParseSchedule("30 1 * * *", "America/New_York")
	cur = time.Date(2026, 10, 31, 12, 0, 0, 0, ny)
	var fb []time.Time
	for i := 0; i < 3; i++ {
		cur = s2.Next(cur)
		fb = append(fb, cur)
	}
	count := 0
	for _, f := range fb {
		if f.In(ny).Format("2006-01-02") == "2026-11-01" {
			count++
		}
	}
	t.Logf("fall-back 01:30 fires: %v", fb)
	if count != 1 {
		t.Fatalf("fall-back day fired %d times, want 1: %v", count, fb)
	}
}

func TestQueueMessageSchema(t *testing.T) {
	var ok any
	_ = json.Unmarshal([]byte(`{"v":1,"type":"node.dispatch","executionId":"0193e5d4-8b1a-7c2e-9f00-0123456789ab","nodeExecutionId":"0193e5d4-8b1a-7c2e-9f00-0123456789ac","attempt":1,"outboxId":"12"}`), &ok)
	if err := ValidateQueueMessage(ok); err != nil {
		t.Fatal(err)
	}
	var bad any
	_ = json.Unmarshal([]byte(`{"v":1,"type":"node.dispatch","executionId":"0193e5d4-8b1a-7c2e-9f00-0123456789ab"}`), &bad)
	if err := ValidateQueueMessage(bad); err == nil {
		t.Fatal("dispatch without nodeExecutionId accepted")
	}
}
