// Package config loads engine configuration from environment variables and refuses unsafe
// production settings. Every variable is documented in services/engine/README.md.
package config

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

// DevelopmentEncryptionKey is the published development-only key used by compose.yaml and
// .env.example (base64 of "flowforge-dev-key-do-not-use!!!!"). Production startup refuses it.
const DevelopmentEncryptionKey = "Zmxvd2ZvcmdlLWRldi1rZXktZG8tbm90LXVzZSEhISE="

// developmentKeys are every key value ever published for development or tests.
var developmentKeys = []string{
	DevelopmentEncryptionKey,
	"Zmxvd2ZvcmdlLWRldmVsb3BtZW50LW9ubHkta2V5ISE=", // "flowforge-development-only-key!!"
	"BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=", // tests/fixtures/crypto test key (32 x 0x07)
}

// knownDevelopmentPasswords are credentials used by compose.yaml / .env.example.
var knownDevelopmentPasswords = []string{"flowforge_dev_password", "postgres", "password", "changeme"}

// Config holds settings for all engine binaries; each binary uses the subset it needs.
type Config struct {
	Env        string
	InstanceID string
	HTTPAddr   string
	LogLevel   string
	LogFormat  string

	DatabaseURL      string
	DatabaseMaxConns int32
	RedisURL         string

	EncryptionKeys        string
	ActiveEncryptionKeyID string

	OTLPEndpoint string
	ServiceName  string

	// Orchestrator
	TimerInterval      time.Duration
	ReconcileInterval  time.Duration
	RedispatchAfter    time.Duration
	StallAfter         time.Duration
	OutboxPollInterval time.Duration
	OutboxBatchSize    int32
	OutboxClaimTimeout time.Duration
	SchedulerInterval  time.Duration
	ScheduleGrace      time.Duration
	GlobalMaxRunning   int64
	MaxParallelNodes   int
	MaxQueueWait       time.Duration
	RetentionDays      int32
	// Retention is the execution-history retention window (ENGINE_RETENTION_HOURS when set,
	// otherwise ENGINE_RETENTION_DAYS); the demo profile keeps about 24 hours.
	Retention                 time.Duration
	AuditRetentionDays        int32
	RetentionInterval         time.Duration
	OrchestratorConcurrency   int
	WorkflowMaxNodes          int
	WorkflowMaxEdges          int
	StreamRetention           time.Duration
	MaxDeliveries             int64
	ClaimIdle                 time.Duration
	StatsInterval             time.Duration
	OutboxPublishedRetention  time.Duration
	WebhookDeliveryRetention  time.Duration
	DeadLetterRetentionInDays int32

	// Worker
	WorkerConcurrency        int
	LeaseDuration            time.Duration
	HeartbeatInterval        time.Duration
	WorkspaceMaxRunningNodes int64
	MaxOutputBytes           int
	ShutdownGrace            time.Duration

	HTTPAllowedHosts         []string
	HTTPAllowlistOnly        bool
	HTTPMaxResponseBytes     int64
	HTTPDNSTimeout           time.Duration
	HTTPConnectTimeout       time.Duration
	HTTPTLSTimeout           time.Duration
	HTTPResponseHeaderTimout time.Duration

	SMTPHost         string
	SMTPPort         int
	SMTPUsername     string
	SMTPPassword     string
	SMTPFrom         string
	SMTPTLS          string
	EmailDisabled    bool
	EmailRatePerHour int64

	// Demo profile
	DemoMaxDelay time.Duration

	// Faults are test-only fault-injection points (ENGINE_FAULT_INJECTION); refused in production.
	Faults Faults
}

// Faults enables deterministic crash/stall points for the black-box resilience suite.
type Faults struct {
	// WorkerCrashAfterCommitBeforeAck exits the worker right after a completion transaction
	// commits and before the stream entry is acknowledged.
	WorkerCrashAfterCommitBeforeAck bool
	// RelayCrashAfterPublishBeforeMark exits the orchestrator after XADD and before the outbox
	// rows are marked published.
	RelayCrashAfterPublishBeforeMark bool
	// WorkerStallBeforeComplete pauses (with heartbeats stopped) between the handler returning
	// and the fenced completion, so the lease expires and the worker becomes stale.
	WorkerStallBeforeComplete time.Duration
}

// Any reports whether any fault is enabled.
func (f Faults) Any() bool {
	return f.WorkerCrashAfterCommitBeforeAck || f.RelayCrashAfterPublishBeforeMark || f.WorkerStallBeforeComplete > 0
}

func parseFaults(spec string) (Faults, error) {
	var f Faults
	for _, item := range strings.Split(spec, ",") {
		item = strings.TrimSpace(item)
		if item == "" {
			continue
		}
		name, value, _ := strings.Cut(item, "=")
		switch name {
		case "worker.crash_after_commit_before_ack":
			f.WorkerCrashAfterCommitBeforeAck = true
		case "relay.crash_after_publish_before_mark":
			f.RelayCrashAfterPublishBeforeMark = true
		case "worker.stall_before_complete":
			d, err := time.ParseDuration(value)
			if err != nil || d <= 0 {
				return f, fmt.Errorf("ENGINE_FAULT_INJECTION: %s needs a positive duration (e.g. =45s)", name)
			}
			f.WorkerStallBeforeComplete = d
		default:
			return f, fmt.Errorf("ENGINE_FAULT_INJECTION: unknown fault %q", name)
		}
	}
	return f, nil
}

// IsDemo reports the restricted public-demo profile.
func (c *Config) IsDemo() bool { return c.Env == "demo" }

type loader struct {
	errs []error
}

func (l *loader) str(key, def string) string {
	if v, ok := os.LookupEnv(key); ok && strings.TrimSpace(v) != "" {
		return strings.TrimSpace(v)
	}
	return def
}

func (l *loader) integer(key string, def int64, min, max int64) int64 {
	raw := l.str(key, "")
	if raw == "" {
		return def
	}
	n, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || n < min || n > max {
		l.errs = append(l.errs, fmt.Errorf("%s must be an integer between %d and %d", key, min, max))
		return def
	}
	return n
}

// int32Value parses at 32-bit width so the result is an int32 without a narrowing conversion.
func (l *loader) int32Value(key string, def, min, max int32) int32 {
	raw := l.str(key, "")
	if raw == "" {
		return def
	}
	n, err := strconv.ParseInt(raw, 10, 32)
	if err != nil || int32(n) < min || int32(n) > max {
		l.errs = append(l.errs, fmt.Errorf("%s must be an integer between %d and %d", key, min, max))
		return def
	}
	return int32(n)
}

// intValue parses directly into int (strconv.Atoi), avoiding int64 → int narrowing on 32-bit platforms.
func (l *loader) intValue(key string, def, min, max int) int {
	raw := l.str(key, "")
	if raw == "" {
		return def
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n < min || n > max {
		l.errs = append(l.errs, fmt.Errorf("%s must be an integer between %d and %d", key, min, max))
		return def
	}
	return n
}

func (l *loader) duration(key string, def, min, max time.Duration) time.Duration {
	raw := l.str(key, "")
	if raw == "" {
		return def
	}
	d, err := time.ParseDuration(raw)
	if err != nil || d < min || d > max {
		l.errs = append(l.errs, fmt.Errorf("%s must be a duration between %s and %s (e.g. 30s)", key, min, max))
		return def
	}
	return d
}

func (l *loader) boolean(key string, def bool) bool {
	raw := l.str(key, "")
	if raw == "" {
		return def
	}
	b, err := strconv.ParseBool(raw)
	if err != nil {
		l.errs = append(l.errs, fmt.Errorf("%s must be true or false", key))
		return def
	}
	return b
}

// Load reads the environment for the named binary (orchestrator, worker, migrate).
func Load(binary string) (*Config, error) {
	l := &loader{}
	c := &Config{}
	c.Env = l.str("FLOWFORGE_ENV", "development")
	if c.Env != "development" && c.Env != "test" && c.Env != "production" && c.Env != "demo" {
		l.errs = append(l.errs, errors.New("FLOWFORGE_ENV must be development, test, production or demo"))
	}
	defaultAddr := map[string]string{"orchestrator": ":9090", "worker": ":9091"}[binary]
	c.HTTPAddr = l.str("HTTP_ADDR", defaultAddr)
	c.LogLevel = l.str("LOG_LEVEL", "info")
	defaultFormat := "text"
	if c.Env == "production" || c.Env == "demo" {
		defaultFormat = "json"
	}
	c.LogFormat = l.str("LOG_FORMAT", defaultFormat)
	c.InstanceID = l.str("ENGINE_INSTANCE_ID", defaultInstanceID(binary))
	c.ServiceName = l.str("OTEL_SERVICE_NAME", "flowforge-"+binary)
	c.OTLPEndpoint = l.str("OTEL_EXPORTER_OTLP_ENDPOINT", "")

	c.DatabaseURL = l.str("DATABASE_URL", "")
	c.DatabaseMaxConns = l.int32Value("DATABASE_MAX_CONNS", 10, 2, 500)
	c.RedisURL = l.str("REDIS_URL", "")
	c.EncryptionKeys = l.str("FLOWFORGE_ENCRYPTION_KEYS", "")
	c.ActiveEncryptionKeyID = l.str("FLOWFORGE_ACTIVE_ENCRYPTION_KEY_ID", "")

	c.TimerInterval = l.duration("ENGINE_TIMER_INTERVAL", 500*time.Millisecond, 50*time.Millisecond, time.Minute)
	c.ReconcileInterval = l.duration("ENGINE_RECONCILE_INTERVAL", 5*time.Second, 100*time.Millisecond, 10*time.Minute)
	c.RedispatchAfter = l.duration("ENGINE_REDISPATCH_AFTER", 10*time.Second, 100*time.Millisecond, time.Hour)
	c.StallAfter = l.duration("ENGINE_STALL_AFTER", 30*time.Second, 100*time.Millisecond, time.Hour)
	c.OutboxPollInterval = l.duration("ENGINE_OUTBOX_POLL_INTERVAL", time.Second, 10*time.Millisecond, time.Minute)
	c.OutboxBatchSize = l.int32Value("ENGINE_OUTBOX_BATCH_SIZE", 100, 1, 1000)
	c.OutboxClaimTimeout = l.duration("ENGINE_OUTBOX_CLAIM_TIMEOUT", 30*time.Second, time.Second, 10*time.Minute)
	c.SchedulerInterval = l.duration("ENGINE_SCHEDULER_INTERVAL", time.Second, 50*time.Millisecond, time.Minute)
	c.ScheduleGrace = l.duration("ENGINE_SCHEDULE_GRACE", time.Minute, time.Second, 24*time.Hour)
	c.GlobalMaxRunning = l.integer("ENGINE_GLOBAL_MAX_RUNNING_EXECUTIONS", 500, 1, 1_000_000)
	c.MaxParallelNodes = l.intValue("ENGINE_MAX_PARALLEL_NODES_PER_EXECUTION", 8, 1, 64)
	c.MaxQueueWait = l.duration("EXECUTION_MAX_QUEUE_WAIT", time.Hour, time.Second, 7*24*time.Hour)
	c.RetentionDays = l.int32Value("ENGINE_RETENTION_DAYS", 30, 1, 3650)
	c.Retention = time.Duration(c.RetentionDays) * 24 * time.Hour
	if hours := l.integer("ENGINE_RETENTION_HOURS", 0, 0, 87600); hours > 0 {
		c.Retention = time.Duration(hours) * time.Hour
	}
	c.AuditRetentionDays = l.int32Value("AUDIT_RETENTION_DAYS", l.int32Value("ENGINE_AUDIT_RETENTION_DAYS", 365, 1, 3650), 1, 3650)
	c.RetentionInterval = l.duration("ENGINE_RETENTION_INTERVAL", 10*time.Minute, time.Second, 24*time.Hour)
	c.OrchestratorConcurrency = l.intValue("ENGINE_ORCHESTRATOR_CONCURRENCY", 8, 1, 256)
	c.WorkflowMaxNodes = l.intValue("WORKFLOW_MAX_NODES", 100, 2, 500)
	c.WorkflowMaxEdges = l.intValue("WORKFLOW_MAX_EDGES", 200, 1, 1000)
	c.StreamRetention = l.duration("ENGINE_STREAM_RETENTION", 24*time.Hour, time.Minute, 30*24*time.Hour)
	c.MaxDeliveries = l.integer("ENGINE_MAX_DELIVERIES", 10, 1, 1000)
	c.ClaimIdle = l.duration("ENGINE_CLAIM_IDLE", time.Minute, 100*time.Millisecond, time.Hour)
	c.StatsInterval = l.duration("ENGINE_STATS_INTERVAL", 15*time.Second, 100*time.Millisecond, 10*time.Minute)
	c.OutboxPublishedRetention = l.duration("ENGINE_OUTBOX_RETENTION", 24*time.Hour, time.Minute, 30*24*time.Hour)
	c.WebhookDeliveryRetention = l.duration("ENGINE_WEBHOOK_DELIVERY_RETENTION", 24*time.Hour, 10*time.Minute, 30*24*time.Hour)
	c.DeadLetterRetentionInDays = l.int32Value("ENGINE_DEAD_LETTER_RETENTION_DAYS", 30, 1, 3650)

	c.WorkerConcurrency = l.intValue("WORKER_CONCURRENCY", 16, 1, 1024)
	c.LeaseDuration = l.duration("ENGINE_LEASE_DURATION", 30*time.Second, time.Second, time.Hour)
	c.HeartbeatInterval = l.duration("ENGINE_HEARTBEAT_INTERVAL", 10*time.Second, 100*time.Millisecond, 30*time.Minute)
	c.WorkspaceMaxRunningNodes = l.integer("ENGINE_WORKSPACE_MAX_RUNNING_NODES", 50, 1, 100000)
	c.MaxOutputBytes = l.intValue("ENGINE_MAX_OUTPUT_BYTES", 256*1024, 1024, 1024*1024)
	c.ShutdownGrace = l.duration("ENGINE_SHUTDOWN_GRACE", 25*time.Second, 0, 10*time.Minute)

	if hosts := l.str("ENGINE_HTTP_ALLOWED_HOSTS", ""); hosts != "" {
		for _, h := range strings.Split(hosts, ",") {
			if h = strings.ToLower(strings.TrimSpace(h)); h != "" {
				c.HTTPAllowedHosts = append(c.HTTPAllowedHosts, h)
			}
		}
	}
	c.HTTPAllowlistOnly = l.boolean("ENGINE_HTTP_ALLOWLIST_ONLY", false)
	c.HTTPMaxResponseBytes = l.integer("ENGINE_HTTP_MAX_RESPONSE_BYTES", 1024*1024, 1024, 5*1024*1024)
	c.HTTPDNSTimeout = l.duration("ENGINE_HTTP_DNS_TIMEOUT", 2*time.Second, 100*time.Millisecond, time.Minute)
	c.HTTPConnectTimeout = l.duration("ENGINE_HTTP_CONNECT_TIMEOUT", 5*time.Second, 100*time.Millisecond, time.Minute)
	c.HTTPTLSTimeout = l.duration("ENGINE_HTTP_TLS_TIMEOUT", 5*time.Second, 100*time.Millisecond, time.Minute)
	c.HTTPResponseHeaderTimout = l.duration("ENGINE_HTTP_RESPONSE_HEADER_TIMEOUT", 30*time.Second, 100*time.Millisecond, 5*time.Minute)

	c.SMTPHost = l.str("ENGINE_SMTP_HOST", "")
	c.SMTPPort = l.intValue("ENGINE_SMTP_PORT", 1025, 1, 65535)
	c.SMTPUsername = l.str("ENGINE_SMTP_USERNAME", "")
	c.SMTPPassword = l.str("ENGINE_SMTP_PASSWORD", "")
	c.SMTPFrom = l.str("ENGINE_SMTP_FROM", "FlowForge <no-reply@flowforge.localhost>")
	c.SMTPTLS = l.str("ENGINE_SMTP_TLS", "none")
	if c.SMTPTLS != "none" && c.SMTPTLS != "starttls" && c.SMTPTLS != "tls" {
		l.errs = append(l.errs, errors.New("ENGINE_SMTP_TLS must be none, starttls or tls"))
	}
	c.EmailDisabled = l.boolean("ENGINE_EMAIL_DISABLED", false)
	c.EmailRatePerHour = l.integer("ENGINE_EMAIL_RATE_LIMIT_PER_HOUR", 100, 0, 1_000_000)

	if spec := l.str("ENGINE_FAULT_INJECTION", ""); spec != "" {
		f, err := parseFaults(spec)
		if err != nil {
			l.errs = append(l.errs, err)
		}
		c.Faults = f
		if c.Env == "production" || c.Env == "demo" {
			l.errs = append(l.errs, errors.New("ENGINE_FAULT_INJECTION must not be set in production or demo"))
		}
	}
	c.DemoMaxDelay = l.duration("ENGINE_DEMO_MAX_DELAY", 5*time.Minute, time.Second, 24*time.Hour)
	if c.Env == "demo" {
		// The public demo may only call administrator-allowlisted hosts and never sends email.
		c.HTTPAllowlistOnly = true
		c.EmailDisabled = true
	}
	if c.HeartbeatInterval*2 > c.LeaseDuration {
		l.errs = append(l.errs, errors.New("ENGINE_HEARTBEAT_INTERVAL must be at most half of ENGINE_LEASE_DURATION"))
	}
	if binary != "fixtures" {
		if c.DatabaseURL == "" {
			l.errs = append(l.errs, errors.New("DATABASE_URL is required"))
		}
		if binary != "migrate" && c.RedisURL == "" {
			l.errs = append(l.errs, errors.New("REDIS_URL is required"))
		}
	}
	if binary == "worker" && (c.EncryptionKeys == "" || c.ActiveEncryptionKeyID == "") {
		l.errs = append(l.errs, errors.New("FLOWFORGE_ENCRYPTION_KEYS and FLOWFORGE_ACTIVE_ENCRYPTION_KEY_ID are required"))
	}
	if c.Env == "production" || c.Env == "demo" {
		l.errs = append(l.errs, c.productionProblems(binary)...)
	}
	if len(l.errs) > 0 {
		return nil, fmt.Errorf("invalid configuration: %w", errors.Join(l.errs...))
	}
	return c, nil
}

// productionProblems refuses known development defaults so a production deployment cannot
// silently run with published secrets.
func (c *Config) productionProblems(binary string) []error {
	var errs []error
	for _, dev := range developmentKeys {
		if strings.Contains(c.EncryptionKeys, dev) {
			errs = append(errs, errors.New("FLOWFORGE_ENCRYPTION_KEYS contains a published development key"))
			break
		}
	}
	for _, raw := range []string{c.DatabaseURL, c.RedisURL} {
		if raw == "" {
			continue
		}
		u, err := url.Parse(raw)
		if err != nil || u.User == nil {
			continue
		}
		if pw, ok := u.User.Password(); ok {
			for _, dev := range knownDevelopmentPasswords {
				if pw == dev {
					errs = append(errs, fmt.Errorf("%s uses a known development password", u.Scheme))
				}
			}
		}
	}
	if binary == "worker" && c.Env == "production" && len(c.HTTPAllowedHosts) > 0 {
		for _, h := range c.HTTPAllowedHosts {
			if h == "localhost" || h == "fixtures" {
				errs = append(errs, fmt.Errorf("ENGINE_HTTP_ALLOWED_HOSTS contains development host %q", h))
			}
		}
	}
	if c.SMTPPassword != "" {
		for _, dev := range knownDevelopmentPasswords {
			if c.SMTPPassword == dev {
				errs = append(errs, errors.New("ENGINE_SMTP_PASSWORD is a known development password"))
			}
		}
	}
	return errs
}

func defaultInstanceID(binary string) string {
	host, _ := os.Hostname()
	if host == "" {
		host = "engine"
	}
	b := make([]byte, 4)
	_, _ = rand.Read(b)
	return fmt.Sprintf("%s-%s-%s", binary, host, hex.EncodeToString(b))
}
