package workflow

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	_ "time/tzdata" // embed IANA tzdata so schedules do not depend on the container's zoneinfo

	"github.com/robfig/cron/v3"
)

type cronField struct {
	name     string
	min, max int
}

var cronFields = []cronField{
	{"minute", 0, 59}, {"hour", 0, 23}, {"day-of-month", 1, 31}, {"month", 1, 12}, {"day-of-week", 0, 6},
}

var cronItem = regexp.MustCompile(`^(?:\*(?:/(\d{1,2}))?|(\d{1,2})(?:-(\d{1,2})(?:/(\d{1,2}))?)?)$`)

// ValidateCron applies the strict five-field grammar shared with the TypeScript validator.
// It returns an empty string when the expression is valid.
func ValidateCron(expression string) string {
	fields := strings.Fields(expression)
	if len(fields) != len(cronFields) {
		return fmt.Sprintf("cron must have exactly 5 fields (minute hour day-of-month month day-of-week), got %d", len(fields))
	}
	for i, field := range fields {
		spec := cronFields[i]
		items := strings.Split(field, ",")
		if len(items) > 60 {
			return spec.name + ": too many list items"
		}
		for _, item := range items {
			m := cronItem.FindStringSubmatch(item)
			if m == nil {
				return fmt.Sprintf("%s: invalid item %q", spec.name, item)
			}
			step := m[1]
			if step == "" {
				step = m[4]
			}
			if step != "" {
				if n, _ := strconv.Atoi(step); n < 1 || n > spec.max {
					return fmt.Sprintf("%s: step %s out of range", spec.name, step)
				}
			}
			for _, v := range []string{m[2], m[3]} {
				if v == "" {
					continue
				}
				if n, _ := strconv.Atoi(v); n < spec.min || n > spec.max {
					return fmt.Sprintf("%s: value %s outside %d-%d", spec.name, v, spec.min, spec.max)
				}
			}
			if m[2] != "" && m[3] != "" {
				a, _ := strconv.Atoi(m[2])
				b, _ := strconv.Atoi(m[3])
				if a > b {
					return fmt.Sprintf("%s: range %s-%s is descending", spec.name, m[2], m[3])
				}
			}
		}
	}
	return ""
}

var (
	zonesOnce sync.Once
	zones     map[string]bool
)

// IsValidTimezone reports whether tz is in the shared IANA zone list (schemadata/timezones.json)
// and loadable from the embedded tzdata.
func IsValidTimezone(tz string) bool {
	zonesOnce.Do(func() {
		zones = map[string]bool{}
		b, err := schemaFS.ReadFile("schemadata/timezones.json")
		if err != nil {
			return
		}
		var list []string
		if json.Unmarshal(b, &list) == nil {
			for _, z := range list {
				zones[z] = true
			}
		}
	})
	if !zones[tz] {
		return false
	}
	_, err := time.LoadLocation(tz)
	return err == nil
}

// Schedule is a validated cron schedule in a timezone.
type Schedule struct {
	spec cron.Schedule
	loc  *time.Location
}

// ParseSchedule validates (strict grammar + timezone) and compiles a schedule.
func ParseSchedule(expression, timezone string) (*Schedule, error) {
	if msg := ValidateCron(expression); msg != "" {
		return nil, fmt.Errorf("invalid cron: %s", msg)
	}
	if !IsValidTimezone(timezone) {
		return nil, fmt.Errorf("invalid timezone %q", timezone)
	}
	loc, err := time.LoadLocation(timezone)
	if err != nil {
		return nil, fmt.Errorf("load timezone: %w", err)
	}
	spec, err := cron.ParseStandard(expression)
	if err != nil {
		return nil, fmt.Errorf("invalid cron: %w", err)
	}
	return &Schedule{spec: spec, loc: loc}, nil
}

// Next returns the first fire time strictly after t, in UTC. Zero time means no next time.
//
// Daylight-saving behaviour (documented in services/engine/README.md, "Scheduling"):
//   - spring forward: wall-clock times that do not exist that day are skipped (no fire);
//   - fall back: each wall-clock time fires at most once; the repeated hour does not fire again.
func (s *Schedule) Next(t time.Time) time.Time {
	next := s.spec.Next(t.In(s.loc))
	for i := 0; i < 8 && !next.IsZero() && s.repeatsEarlierWallTime(next); i++ {
		next = s.spec.Next(next)
	}
	if next.IsZero() {
		return next
	}
	return next.UTC()
}

// repeatsEarlierWallTime reports whether the same local wall-clock time already occurred shortly
// before (the second pass through a fall-back hour). Offsets of 30 and 60 minutes cover all
// current IANA zones.
func (s *Schedule) repeatsEarlierWallTime(at time.Time) bool {
	local := at.In(s.loc)
	for _, d := range []time.Duration{30 * time.Minute, time.Hour} {
		earlier := at.Add(-d).In(s.loc)
		if earlier.Year() == local.Year() && earlier.YearDay() == local.YearDay() &&
			earlier.Hour() == local.Hour() && earlier.Minute() == local.Minute() {
			return true
		}
	}
	return false
}
