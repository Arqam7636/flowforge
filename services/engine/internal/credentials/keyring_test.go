package credentials

import (
	"encoding/base64"
	"errors"
	"strings"
	"testing"

	"flowforge/services/engine/internal/testfixtures"
)

func TestDecryptsNodeProducedFixtures(t *testing.T) {
	var f struct {
		Key struct {
			ID     string `json:"id"`
			Base64 string `json:"base64"`
		} `json:"key"`
		Cases []struct {
			AAD              string `json:"aad"`
			Nonce            string `json:"nonce"`
			PlaintextUTF8    string `json:"plaintextUtf8"`
			CiphertextBase64 string `json:"ciphertextBase64"`
		} `json:"cases"`
	}
	testfixtures.Load(t, "crypto/aes-gcm.json", &f)
	k, err := ParseKeyring(f.Key.ID+":"+f.Key.Base64, f.Key.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range f.Cases {
		nonce := mustHex(t, c.Nonce)
		ct, _ := base64.StdEncoding.DecodeString(c.CiphertextBase64)
		pt, err := k.Decrypt(f.Key.ID, nonce, ct, c.AAD)
		if err != nil || string(pt) != c.PlaintextUTF8 {
			t.Fatalf("decrypt %s: %q %v", c.AAD, pt, err)
		}
		// Moving the ciphertext to another workspace/credential must fail.
		if _, err := k.Decrypt(f.Key.ID, nonce, ct, strings.Replace(c.AAD, "0001", "0002", 1)); !errors.Is(err, ErrDecrypt) {
			t.Fatalf("substituted AAD decrypted: %v", err)
		}
		tampered := append([]byte(nil), ct...)
		tampered[0] ^= 1
		if _, err := k.Decrypt(f.Key.ID, nonce, tampered, c.AAD); !errors.Is(err, ErrDecrypt) {
			t.Fatal("tampered ciphertext decrypted")
		}
	}
}

func TestParseKeyringErrors(t *testing.T) {
	good := base64.StdEncoding.EncodeToString(make([]byte, 32))
	for _, tc := range []struct{ spec, active string }{
		{"", "a"},
		{"a:" + base64.StdEncoding.EncodeToString(make([]byte, 16)), "a"},
		{"a:" + good, "b"},
		{"bad id:" + good, "bad id"},
		{"a:" + good + ",a:" + good, "a"},
		{"a:not-base64!", "a"},
	} {
		if _, err := ParseKeyring(tc.spec, tc.active); err == nil {
			t.Errorf("accepted %q active=%q", tc.spec, tc.active)
		}
	}
	k, err := ParseKeyring("old:"+good+", new:"+good, "new")
	if err != nil || len(k.aeads) != 2 {
		t.Fatalf("rotation keyring: %v", err)
	}
	if _, err := k.Decrypt("missing", make([]byte, 12), []byte("x"), ""); !errors.Is(err, ErrDecrypt) {
		t.Fatal("unknown key id should fail")
	}
}

func TestAAD(t *testing.T) {
	if CredentialAAD("w", "c", "api_key", 2) != "flowforge.credential.v1|w|c|api_key|2" {
		t.Fatal("credential aad format")
	}
	if WebhookSecretAAD("w", "e", 1) != "flowforge.webhook-secret.v1|w|e|1" {
		t.Fatal("webhook aad format")
	}
}

func mustHex(t *testing.T, s string) []byte {
	t.Helper()
	b := make([]byte, len(s)/2)
	for i := range b {
		var v byte
		for _, c := range s[2*i : 2*i+2] {
			v <<= 4
			switch {
			case c >= '0' && c <= '9':
				v |= byte(c - '0')
			case c >= 'a' && c <= 'f':
				v |= byte(c-'a') + 10
			}
		}
		b[i] = v
	}
	return b
}
