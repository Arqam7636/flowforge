package nodes

import (
	"errors"

	"github.com/google/uuid"
)

// ErrStopRequested is the context cause used when the execution stops (cancel, fail-fast,
// deadline) while a handler is running.
var ErrStopRequested = errors.New("execution stop requested")

func parseUUID(s string) (uuid.UUID, error) { return uuid.Parse(s) }
