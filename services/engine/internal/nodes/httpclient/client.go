// Package httpclient is the only path for outbound HTTP from workflow nodes. It enforces the
// outbound request policy (docs/security/ssrf.md): http/https only, no embedded credentials, no
// redirects, bounded timeouts and response sizes, and — crucially — destination validation at
// dial time against every resolved IP address, connecting only to the validated address so DNS
// rebinding between check and connect is impossible.
package httpclient

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"time"
)

// ErrBlockedDestination is returned when a URL or resolved address violates the policy.
var ErrBlockedDestination = errors.New("destination blocked by outbound request policy")

// BlockedError carries the reason without exposing resolver internals to callers' users.
// Code is "destination-blocked" or, in allowlist-only mode, "destination-not-allowed".
type BlockedError struct {
	Reason string
	Code   string
}

func (e *BlockedError) Error() string {
	return "destination blocked by outbound request policy: " + e.Reason
}
func (e *BlockedError) Is(target error) bool { return target == ErrBlockedDestination }

// Resolver resolves host names (injectable for tests).
type Resolver interface {
	LookupNetIP(ctx context.Context, network, host string) ([]netip.Addr, error)
}

// Policy configures the client.
type Policy struct {
	// AllowedHosts are exact host names (lower-case) that may resolve to private or loopback
	// addresses. They are administrator-controlled (ENGINE_HTTP_ALLOWED_HOSTS).
	AllowedHosts          []string
	DNSTimeout            time.Duration
	ConnectTimeout        time.Duration
	TLSTimeout            time.Duration
	ResponseHeaderTimeout time.Duration
	MaxResponseBytes      int64
	Resolver              Resolver
	// AllowlistOnly restricts requests to AllowedHosts entirely (forced on in the public demo).
	AllowlistOnly bool
}

// Client performs policy-checked requests.
type Client struct {
	policy  Policy
	allowed map[string]bool
	http    *http.Client
}

// New builds a client.
func New(p Policy) *Client {
	if p.Resolver == nil {
		p.Resolver = net.DefaultResolver
	}
	if p.DNSTimeout == 0 {
		p.DNSTimeout = 2 * time.Second
	}
	if p.ConnectTimeout == 0 {
		p.ConnectTimeout = 5 * time.Second
	}
	if p.TLSTimeout == 0 {
		p.TLSTimeout = 5 * time.Second
	}
	if p.ResponseHeaderTimeout == 0 {
		p.ResponseHeaderTimeout = 30 * time.Second
	}
	if p.MaxResponseBytes == 0 {
		p.MaxResponseBytes = 1 << 20
	}
	c := &Client{policy: p, allowed: map[string]bool{}}
	for _, h := range p.AllowedHosts {
		c.allowed[strings.ToLower(strings.TrimSuffix(h, "."))] = true
	}
	transport := &http.Transport{
		Proxy:                 nil, // never route through environment proxies
		DialContext:           c.dial,
		TLSHandshakeTimeout:   p.TLSTimeout,
		ResponseHeaderTimeout: p.ResponseHeaderTimeout,
		MaxIdleConns:          100,
		MaxIdleConnsPerHost:   10,
		IdleConnTimeout:       30 * time.Second,
		ForceAttemptHTTP2:     true,
	}
	c.http = &http.Client{
		Transport: transport,
		// Redirects are disabled: a 3xx is returned to the caller as-is.
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	return c
}

// ValidateURL performs the static URL checks (scheme, credentials, host present).
func ValidateURL(u *url.URL) error {
	if u.Scheme != "http" && u.Scheme != "https" {
		return &BlockedError{Reason: "only http and https URLs are allowed"}
	}
	if u.User != nil {
		return &BlockedError{Reason: "URLs must not contain credentials"}
	}
	if u.Hostname() == "" {
		return &BlockedError{Reason: "URL has no host"}
	}
	return nil
}

// Response is a fully read, size-bounded HTTP response.
type Response struct {
	StatusCode int
	Header     http.Header
	Body       []byte
}

// Do sends the request. The response body is fully read (bounded) and closed, so callers never
// hold a connection.
func (c *Client) Do(req *http.Request) (*Response, error) {
	if err := ValidateURL(req.URL); err != nil {
		return nil, err
	}
	if c.policy.AllowlistOnly && !c.allowed[strings.ToLower(strings.TrimSuffix(req.URL.Hostname(), "."))] {
		return nil, &BlockedError{Reason: "host is not in the administrator allowlist", Code: "destination-not-allowed"}
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	body, err := io.ReadAll(io.LimitReader(resp.Body, c.policy.MaxResponseBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(body)) > c.policy.MaxResponseBytes {
		return nil, ErrResponseTooLarge
	}
	return &Response{StatusCode: resp.StatusCode, Header: resp.Header, Body: body}, nil
}

// ErrResponseTooLarge is returned when the response exceeds MaxResponseBytes.
var ErrResponseTooLarge = errors.New("response exceeds the configured size limit")

// dial resolves the host, validates every address and connects only to a validated address.
func (c *Client) dial(ctx context.Context, network, addr string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	hostKey := strings.ToLower(strings.TrimSuffix(host, "."))
	allowPrivate := c.allowed[hostKey]
	if c.policy.AllowlistOnly && !allowPrivate {
		return nil, &BlockedError{Reason: "host is not in the administrator allowlist", Code: "destination-not-allowed"}
	}

	var addrs []netip.Addr
	if ip, err := netip.ParseAddr(strings.Trim(host, "[]")); err == nil {
		addrs = []netip.Addr{ip}
	} else {
		rctx, cancel := context.WithTimeout(ctx, c.policy.DNSTimeout)
		addrs, err = c.policy.Resolver.LookupNetIP(rctx, "ip", host)
		cancel()
		if err != nil {
			return nil, fmt.Errorf("resolve %s: %w", host, err)
		}
		if len(addrs) == 0 {
			return nil, fmt.Errorf("resolve %s: no addresses", host)
		}
	}
	// Every resolved address must pass: a mixed answer (public + private) is rejected so an
	// attacker-controlled resolver cannot steer the connection.
	for _, a := range addrs {
		if reason := Blocked(a, allowPrivate); reason != "" {
			return nil, &BlockedError{Reason: reason}
		}
	}
	d := &net.Dialer{Timeout: c.policy.ConnectTimeout}
	var lastErr error
	for _, a := range addrs {
		conn, err := d.DialContext(ctx, network, net.JoinHostPort(a.Unmap().String(), port))
		if err == nil {
			return conn, nil
		}
		lastErr = err
	}
	return nil, lastErr
}

var (
	// Always blocked, even for allowlisted hosts.
	alwaysBlocked = mustPrefixes(
		"0.0.0.0/8", "169.254.0.0/16", "224.0.0.0/4", "240.0.0.0/4", "255.255.255.255/32",
		"::/128", "fe80::/10", "ff00::/8", "fec0::/10",
	)
	// Blocked unless the host is explicitly allowlisted.
	privateRanges = mustPrefixes(
		"10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24",
		"192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24",
		"::1/128", "64:ff9b::/96", "64:ff9b:1::/48", "100::/64", "2001::/23", "2001:db8::/32", "2002::/16", "fc00::/7",
	)
)

func mustPrefixes(ss ...string) []netip.Prefix {
	out := make([]netip.Prefix, len(ss))
	for i, s := range ss {
		out[i] = netip.MustParsePrefix(s)
	}
	return out
}

// Blocked returns a non-empty reason when the address may not be contacted. IPv4-mapped IPv6
// addresses are unmapped first so ::ffff:127.0.0.1 is treated as 127.0.0.1.
func Blocked(a netip.Addr, allowPrivate bool) string {
	a = a.Unmap()
	if !a.IsValid() {
		return "invalid address"
	}
	for _, p := range alwaysBlocked {
		if p.Contains(a) {
			return "link-local, metadata, multicast, unspecified or reserved address"
		}
	}
	if allowPrivate {
		return ""
	}
	for _, p := range privateRanges {
		if p.Contains(a) {
			return "private, loopback or special-purpose address"
		}
	}
	return ""
}
