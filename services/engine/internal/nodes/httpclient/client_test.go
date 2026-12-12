package httpclient

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strings"
	"testing"
	"time"
)

// fakeResolver maps host names to fixed addresses (simulates attacker-controlled DNS).
type fakeResolver map[string][]string

func (f fakeResolver) LookupNetIP(_ context.Context, _, host string) ([]netip.Addr, error) {
	ips, ok := f[host]
	if !ok {
		return nil, fmt.Errorf("no such host %s", host)
	}
	out := make([]netip.Addr, len(ips))
	for i, s := range ips {
		out[i] = netip.MustParseAddr(s)
	}
	return out, nil
}

func newServer(t *testing.T) (*httptest.Server, string) {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/redirect" {
			http.Redirect(w, r, "http://169.254.169.254/latest/meta-data", http.StatusFound)
			return
		}
		if r.URL.Path == "/big" {
			_, _ = w.Write([]byte(strings.Repeat("x", 5000)))
			return
		}
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	t.Cleanup(srv.Close)
	u, _ := url.Parse(srv.URL)
	return srv, u.Port()
}

func get(t *testing.T, c *Client, raw string) (*Response, []byte, error) {
	t.Helper()
	req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, raw, nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := c.Do(req)
	if err != nil {
		return nil, nil, err
	}
	return resp, resp.Body, nil
}

// These tests perform real dials against a loopback server; blocking happens in DialContext,
// not in string matching.
func TestRealDialPolicy(t *testing.T) {
	_, port := newServer(t)
	resolver := fakeResolver{
		"public.example":    {"93.184.215.14"},
		"rebind.example":    {"127.0.0.1"},
		"mixed.example":     {"93.184.215.14", "10.0.0.5"},
		"metadata.internal": {"169.254.169.254"},
		"fixtures":          {"127.0.0.1"},
		"v6local.example":   {"::1"},
		"mapped.example":    {"::ffff:127.0.0.1"},
	}
	c := New(Policy{Resolver: resolver, AllowedHosts: []string{"fixtures"}, ConnectTimeout: time.Second, MaxResponseBytes: 1000})

	blocked := []string{
		"http://127.0.0.1:" + port + "/",
		"http://[::1]:" + port + "/",
		"http://[::ffff:127.0.0.1]:" + port + "/",
		"http://rebind.example:" + port + "/",
		"http://mixed.example:" + port + "/",
		"http://metadata.internal/latest/meta-data",
		"http://169.254.169.254/latest/meta-data",
		"http://v6local.example:" + port + "/",
		"http://mapped.example:" + port + "/",
		"http://0.0.0.0:" + port + "/",
		"http://10.1.2.3/",
		"http://[fd00::1]/",
	}
	for _, u := range blocked {
		_, _, err := get(t, c, u)
		if !errors.Is(err, ErrBlockedDestination) {
			t.Errorf("%s: expected blocked, got %v", u, err)
		}
	}

	// Allowlisted host may reach loopback; the real request succeeds.
	resp, body, err := get(t, c, "http://fixtures:"+port+"/")
	if err != nil || resp.StatusCode != 200 || string(body) != `{"ok":true}` {
		t.Fatalf("allowlisted request failed: %v %s", err, body)
	}

	// Redirects are not followed (the 302 to the metadata service is returned as-is).
	resp, _, err = get(t, c, "http://fixtures:"+port+"/redirect")
	if err != nil || resp.StatusCode != http.StatusFound {
		t.Fatalf("redirect should be returned, got %v %v", resp, err)
	}

	// Bounded response size.
	if _, _, err := get(t, c, "http://fixtures:"+port+"/big"); !errors.Is(err, ErrResponseTooLarge) {
		t.Fatalf("expected size error, got %v", err)
	}
}

func TestAllowedHostStillBlocksMetadata(t *testing.T) {
	c := New(Policy{Resolver: fakeResolver{"fixtures": {"169.254.169.254"}}, AllowedHosts: []string{"fixtures"}})
	if _, _, err := get(t, c, "http://fixtures/"); !errors.Is(err, ErrBlockedDestination) {
		t.Fatalf("metadata must stay blocked for allowlisted hosts: %v", err)
	}
}

func TestAllowlistOnly(t *testing.T) {
	_, port := newServer(t)
	c := New(Policy{Resolver: fakeResolver{"fixtures": {"127.0.0.1"}, "public.example": {"93.184.215.14"}}, AllowedHosts: []string{"fixtures"}, AllowlistOnly: true})
	_, _, err := get(t, c, "http://public.example/")
	var be *BlockedError
	if !errors.As(err, &be) || be.Code != "destination-not-allowed" {
		t.Fatalf("public host must be rejected in allowlist-only mode: %v", err)
	}
	if _, _, err := get(t, c, "http://fixtures:"+port+"/"); err != nil {
		t.Fatalf("allowlisted host failed: %v", err)
	}
}

func TestStaticURLChecks(t *testing.T) {
	c := New(Policy{Resolver: fakeResolver{}})
	for _, u := range []string{"ftp://example.com/x", "http://user:pass@example.com/", "file:///etc/passwd"} {
		req, err := http.NewRequest(http.MethodGet, u, nil)
		if err != nil {
			continue
		}
		if _, err := c.Do(req); !errors.Is(err, ErrBlockedDestination) {
			t.Errorf("%s: expected blocked, got %v", u, err)
		}
	}
}

func TestBlockedTable(t *testing.T) {
	cases := map[string]bool{
		"8.8.8.8": false, "93.184.215.14": false, "2606:4700::1111": false,
		"127.0.0.1": true, "10.0.0.1": true, "172.16.5.4": true, "192.168.1.1": true, "100.64.0.1": true,
		"169.254.169.254": true, "0.0.0.0": true, "224.0.0.1": true, "255.255.255.255": true, "198.18.0.1": true,
		"::1": true, "::": true, "fe80::1": true, "fc00::1": true, "ff02::1": true, "::ffff:10.0.0.1": true,
		"64:ff9b::a00:1": true, "2002:a00:1::": true, "2001:db8::1": true,
	}
	for ip, want := range cases {
		if got := Blocked(netip.MustParseAddr(ip), false) != ""; got != want {
			t.Errorf("%s: blocked=%v want %v", ip, got, want)
		}
	}
	if Blocked(netip.MustParseAddr("10.0.0.1"), true) != "" {
		t.Error("allowlisted private address should pass")
	}
}

// TestSystemResolverNumericHost exercises the real resolver with an alternate IPv4 notation.
func TestSystemResolverNumericHost(t *testing.T) {
	c := New(Policy{ConnectTimeout: time.Second})
	_, _, err := get(t, c, "http://2130706433/")
	if err == nil {
		t.Fatal("decimal-encoded loopback must not be reachable")
	}
	if !errors.Is(err, ErrBlockedDestination) {
		t.Logf("resolver rejected decimal host before policy check: %v", err)
	}
}
