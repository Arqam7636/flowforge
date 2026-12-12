// Package credentials decrypts workspace credentials (docs/security/credential-encryption.md).
// Plaintext exists only in worker memory for the duration of a node attempt and is never
// logged, persisted, emitted as events or returned in node output.
package credentials

import (
	"crypto/aes"
	"crypto/cipher"
	"encoding/base64"
	"errors"
	"fmt"
	"regexp"
	"strings"
)

var keyIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,32}$`)

// ErrDecrypt is returned for any authentication or key failure; it never reveals which.
var ErrDecrypt = errors.New("credential could not be decrypted")

// Keyring holds versioned AES-256-GCM keys.
type Keyring struct {
	aeads    map[string]cipher.AEAD
	activeID string
}

// ParseKeyring parses FLOWFORGE_ENCRYPTION_KEYS ("id:base64,id2:base64") and validates the
// active key id.
func ParseKeyring(spec, activeID string) (*Keyring, error) {
	k := &Keyring{aeads: map[string]cipher.AEAD{}, activeID: activeID}
	for _, entry := range strings.Split(spec, ",") {
		entry = strings.TrimSpace(entry)
		if entry == "" {
			continue
		}
		id, b64, ok := strings.Cut(entry, ":")
		if !ok || !keyIDPattern.MatchString(id) {
			return nil, fmt.Errorf("invalid key entry (expected keyId:base64)")
		}
		raw, err := base64.StdEncoding.DecodeString(b64)
		if err != nil || len(raw) != 32 {
			return nil, fmt.Errorf("key %q must be 32 bytes of standard base64", id)
		}
		if _, dup := k.aeads[id]; dup {
			return nil, fmt.Errorf("duplicate key id %q", id)
		}
		block, err := aes.NewCipher(raw)
		if err != nil {
			return nil, err
		}
		aead, err := cipher.NewGCM(block)
		if err != nil {
			return nil, err
		}
		k.aeads[id] = aead
	}
	if len(k.aeads) == 0 {
		return nil, errors.New("no encryption keys configured")
	}
	if _, ok := k.aeads[activeID]; !ok {
		return nil, fmt.Errorf("active key id %q is not in the keyring", activeID)
	}
	return k, nil
}

// Decrypt opens ciphertext‖tag sealed with the given key and associated data.
func (k *Keyring) Decrypt(keyID string, nonce, ciphertext []byte, aad string) ([]byte, error) {
	aead, ok := k.aeads[keyID]
	if !ok || len(nonce) != aead.NonceSize() {
		return nil, ErrDecrypt
	}
	pt, err := aead.Open(nil, nonce, ciphertext, []byte(aad))
	if err != nil {
		return nil, ErrDecrypt
	}
	return pt, nil
}

// CredentialAAD binds a credential ciphertext to its row.
func CredentialAAD(workspaceID, credentialID, typ string, version int32) string {
	return fmt.Sprintf("flowforge.credential.v1|%s|%s|%s|%d", workspaceID, credentialID, typ, version)
}

// WebhookSecretAAD binds a webhook secret ciphertext to its endpoint.
func WebhookSecretAAD(workspaceID, endpointID string, version int32) string {
	return fmt.Sprintf("flowforge.webhook-secret.v1|%s|%s|%d", workspaceID, endpointID, version)
}
