package nodes

import (
	"context"
	"crypto/tls"
	"fmt"
	"mime"
	"net"
	"net/mail"
	"net/smtp"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"flowforge/services/engine/internal/expr"
)

// SMTPSettings is an SMTP transport configuration (engine default or an smtp credential).
type SMTPSettings struct {
	Host     string
	Port     int
	Username string
	Password string
	From     string
	TLS      string // none | starttls | tls
}

// Email executes email_notification@1.
//
// Email is a non-idempotent side effect. Failures before the DATA phase are safe to retry;
// a failure after the message body was transmitted is ambiguous (the server may have accepted
// it) and becomes OUTCOME_UNKNOWN rather than being re-sent.
type Email struct {
	Default  SMTPSettings
	Disabled bool
	// RateLimit returns how many emails the workspace sent in the last hour and the limit.
	RateLimit func(ctx context.Context, workspaceID uuid.UUID) (sent int64, limit int64, err error)
	// Dial is injectable for tests.
	Dial func(ctx context.Context, network, addr string) (net.Conn, error)
}

var emailAddress = regexp.MustCompile(`^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$`)

// Execute implements Handler.
func (h *Email) Execute(ctx context.Context, req *Request) (*Result, error) {
	if h.Disabled {
		return nil, fail(Permanent, "email-disabled", "email delivery is disabled in this deployment")
	}
	cfg := req.Node.Config
	var recipients []string
	list, _ := cfg["to"].([]any)
	for _, item := range list {
		addr, err := expr.EvaluateString(item, req.Scope)
		if err != nil {
			return nil, FromExprError(err)
		}
		addr = strings.TrimSpace(addr)
		if _, perr := mail.ParseAddress(addr); perr != nil || !emailAddress.MatchString(addr) {
			return nil, fail(Permanent, "invalid-recipient", "recipient %q is not a valid email address", truncate(addr, 80))
		}
		recipients = append(recipients, addr)
	}
	if len(recipients) == 0 || len(recipients) > 10 {
		return nil, fail(Permanent, "invalid-recipient", "between 1 and 10 recipients are required")
	}
	subject, err := expr.EvaluateString(cfg["subject"], req.Scope)
	if err != nil {
		return nil, FromExprError(err)
	}
	if strings.ContainsAny(subject, "\r\n") {
		return nil, fail(Permanent, "invalid-subject", "subject must be a single line")
	}
	text, err := expr.EvaluateString(cfg["text"], req.Scope)
	if err != nil {
		return nil, FromExprError(err)
	}
	if len(text) > 100_000 {
		return nil, fail(Permanent, "message-too-large", "message body is too large")
	}

	if h.RateLimit != nil {
		sent, limit, err := h.RateLimit(ctx, req.WorkspaceID)
		if err != nil {
			return nil, fail(Retryable, "rate-limit-unavailable", "could not check the email rate limit")
		}
		// The current attempt is already counted (its node_attempts row exists).
		if limit > 0 && sent > limit {
			f := fail(Retryable, "rate-limited", "the workspace exceeded %d emails per hour", limit)
			f.RetryAfter = time.Minute
			return nil, f
		}
	}

	settings := h.Default
	if id, ok := cfg["credentialId"].(string); ok {
		credID, err := uuid.Parse(id)
		if err != nil {
			return nil, fail(Permanent, "credential-unavailable", "credential reference is invalid")
		}
		cred, err := req.Credentials.Resolve(ctx, req.WorkspaceID, credID)
		if err != nil {
			return nil, fail(Permanent, "credential-unavailable", "the referenced credential is missing, revoked or cannot be decrypted")
		}
		if cred.Type != "smtp" {
			return nil, fail(Permanent, "credential-type-mismatch", "email nodes require an smtp credential")
		}
		settings = smtpFromCredential(cred.Data)
	}
	if settings.Host == "" {
		return nil, fail(Permanent, "email-not-configured", "no SMTP server is configured")
	}

	messageID := fmt.Sprintf("<%s.%d@flowforge>", req.NodeExecutionID, req.Attempt)
	msg := buildMessage(settings.From, recipients, subject, text, messageID)
	phase, err := h.send(ctx, settings, recipients, msg)
	if err != nil {
		if phase == phaseData {
			return nil, &Failure{Class: Ambiguous, Code: "delivery-unknown", Message: "the SMTP session failed after the message was transmitted; it may have been delivered"}
		}
		if ctx.Err() != nil {
			return nil, &Failure{Class: Retryable, Code: "timeout", Message: "the SMTP server did not respond before the node timeout", Timeout: true}
		}
		if isPermanentSMTP(err) {
			return nil, fail(Permanent, "smtp-rejected", "the SMTP server rejected the message")
		}
		return nil, fail(Retryable, "smtp-unavailable", "could not hand the message to the SMTP server")
	}
	return &Result{Output: map[string]any{"accepted": recipients, "messageId": messageID}}, nil
}

type sendPhase int

const (
	phaseConnect sendPhase = iota
	phaseEnvelope
	phaseData
)

func (h *Email) send(ctx context.Context, s SMTPSettings, to []string, msg []byte) (sendPhase, error) {
	addr := net.JoinHostPort(s.Host, strconv.Itoa(s.Port))
	dial := h.Dial
	if dial == nil {
		d := &net.Dialer{Timeout: 10 * time.Second}
		dial = d.DialContext
	}
	conn, err := dial(ctx, "tcp", addr)
	if err != nil {
		return phaseConnect, err
	}
	if dl, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(dl)
	}
	stop := context.AfterFunc(ctx, func() { _ = conn.SetDeadline(time.Now()) })
	defer stop()
	if s.TLS == "tls" {
		conn = tls.Client(conn, &tls.Config{ServerName: s.Host, MinVersion: tls.VersionTLS12})
	}
	c, err := smtp.NewClient(conn, s.Host)
	if err != nil {
		_ = conn.Close()
		return phaseConnect, err
	}
	defer func() { _ = c.Close() }()
	if s.TLS == "starttls" {
		if err := c.StartTLS(&tls.Config{ServerName: s.Host, MinVersion: tls.VersionTLS12}); err != nil {
			return phaseConnect, err
		}
	}
	if s.Username != "" {
		if err := c.Auth(smtp.PlainAuth("", s.Username, s.Password, s.Host)); err != nil {
			return phaseEnvelope, err
		}
	}
	from, _ := mail.ParseAddress(s.From)
	sender := s.From
	if from != nil {
		sender = from.Address
	}
	if err := c.Mail(sender); err != nil {
		return phaseEnvelope, err
	}
	for _, r := range to {
		if err := c.Rcpt(r); err != nil {
			return phaseEnvelope, err
		}
	}
	w, err := c.Data()
	if err != nil {
		return phaseEnvelope, err
	}
	// From here on the server may accept the message even if we observe an error.
	if _, err := w.Write(msg); err != nil {
		return phaseData, err
	}
	if err := w.Close(); err != nil {
		return phaseData, err
	}
	_ = c.Quit()
	return phaseData, nil
}

func isPermanentSMTP(err error) bool {
	msg := err.Error()
	return len(msg) >= 3 && msg[0] == '5'
}

func buildMessage(from string, to []string, subject, text, messageID string) []byte {
	var b strings.Builder
	b.WriteString("From: " + from + "\r\n")
	b.WriteString("To: " + strings.Join(to, ", ") + "\r\n")
	b.WriteString("Subject: " + mime.QEncoding.Encode("utf-8", subject) + "\r\n")
	b.WriteString("Date: " + time.Now().UTC().Format(time.RFC1123Z) + "\r\n")
	b.WriteString("Message-ID: " + messageID + "\r\n")
	b.WriteString("MIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n")
	b.WriteString(strings.ReplaceAll(strings.ReplaceAll(text, "\r\n", "\n"), "\n", "\r\n"))
	b.WriteString("\r\n")
	return []byte(b.String())
}

func smtpFromCredential(d map[string]any) SMTPSettings {
	s := SMTPSettings{TLS: "none", Port: 587}
	s.Host, _ = d["host"].(string)
	if p, ok := d["port"].(float64); ok {
		s.Port = int(p)
	}
	if secure, _ := d["secure"].(bool); secure {
		s.TLS = "tls"
	} else if s.Port == 587 {
		s.TLS = "starttls"
	}
	s.Username, _ = d["username"].(string)
	s.Password, _ = d["password"].(string)
	s.From, _ = d["from"].(string)
	return s
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}
