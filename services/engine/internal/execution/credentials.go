package execution

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/google/uuid"

	"flowforge/services/engine/internal/credentials"
	"flowforge/services/engine/internal/nodes"
	"flowforge/services/engine/internal/persistence"
	"flowforge/services/engine/internal/persistence/dbq"
)

// CredentialStore resolves workspace-scoped credentials. The lookup filters by the execution's
// workspace id, so a credential id from another workspace is indistinguishable from a missing
// one, and the ciphertext's associated data binds it to (workspace, id, type, version).
type CredentialStore struct {
	DB      *persistence.DB
	Keyring *credentials.Keyring
}

// Resolve implements nodes.CredentialSource.
func (s *CredentialStore) Resolve(ctx context.Context, workspaceID, credentialID uuid.UUID) (*nodes.Credential, error) {
	q := s.DB.Queries()
	row, err := q.GetActiveCredential(ctx, dbq.GetActiveCredentialParams{ID: credentialID, WorkspaceID: workspaceID})
	if err != nil {
		return nil, fmt.Errorf("credential unavailable")
	}
	aad := credentials.CredentialAAD(workspaceID.String(), row.ID.String(), row.Type, row.Version)
	pt, err := s.Keyring.Decrypt(row.KeyID, row.Nonce, row.Ciphertext, aad)
	if err != nil {
		return nil, err
	}
	var data map[string]any
	if err := json.Unmarshal(pt, &data); err != nil {
		return nil, fmt.Errorf("credential payload invalid")
	}
	_ = q.TouchCredential(ctx, row.ID)
	return &nodes.Credential{ID: row.ID, Type: row.Type, Data: data}, nil
}
