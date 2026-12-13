package config

import (
	"strings"
	"testing"
)

func setBase(t *testing.T) {
	t.Setenv("DATABASE_URL", "postgres://flowforge:secret-x@db:5432/flowforge")
	t.Setenv("REDIS_URL", "redis://redis:6379/0")
	t.Setenv("FLOWFORGE_ENCRYPTION_KEYS", "k1:"+strings.Repeat("A", 43)+"=")
	t.Setenv("FLOWFORGE_ACTIVE_ENCRYPTION_KEY_ID", "k1")
}

func TestLoadDefaults(t *testing.T) {
	setBase(t)
	c, err := Load("worker")
	if err != nil {
		t.Fatal(err)
	}
	if c.HTTPAddr != ":9091" || c.WorkerConcurrency != 16 || c.LeaseDuration.Seconds() != 30 {
		t.Fatalf("unexpected defaults: %+v", c)
	}
}

func TestLoadRejectsInvalidValues(t *testing.T) {
	setBase(t)
	t.Setenv("WORKER_CONCURRENCY", "0")
	t.Setenv("ENGINE_LEASE_DURATION", "banana")
	if _, err := Load("worker"); err == nil || !strings.Contains(err.Error(), "WORKER_CONCURRENCY") || !strings.Contains(err.Error(), "ENGINE_LEASE_DURATION") {
		t.Fatalf("expected errors, got %v", err)
	}
}

func TestHeartbeatMustBeLessThanHalfLease(t *testing.T) {
	setBase(t)
	t.Setenv("ENGINE_LEASE_DURATION", "10s")
	t.Setenv("ENGINE_HEARTBEAT_INTERVAL", "6s")
	if _, err := Load("worker"); err == nil {
		t.Fatal("expected heartbeat error")
	}
}

func TestProductionRejectsDevelopmentDefaults(t *testing.T) {
	setBase(t)
	t.Setenv("FLOWFORGE_ENV", "production")
	t.Setenv("FLOWFORGE_ENCRYPTION_KEYS", "dev:"+DevelopmentEncryptionKey)
	t.Setenv("FLOWFORGE_ACTIVE_ENCRYPTION_KEY_ID", "dev")
	t.Setenv("DATABASE_URL", "postgres://flowforge:flowforge_dev_password@db/flowforge")
	t.Setenv("ENGINE_HTTP_ALLOWED_HOSTS", "fixtures")
	_, err := Load("worker")
	if err == nil {
		t.Fatal("production accepted development defaults")
	}
	for _, want := range []string{"development key", "development password", "development host"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("missing %q in %v", want, err)
		}
	}
}

func TestRequiredSettings(t *testing.T) {
	t.Setenv("DATABASE_URL", "")
	t.Setenv("REDIS_URL", "")
	if _, err := Load("orchestrator"); err == nil {
		t.Fatal("expected missing DATABASE_URL/REDIS_URL error")
	}
}

func TestDemoForcesRestrictions(t *testing.T) {
	setBase(t)
	t.Setenv("FLOWFORGE_ENV", "demo")
	t.Setenv("ENGINE_HTTP_ALLOWED_HOSTS", "fixtures")
	t.Setenv("ENGINE_EMAIL_DISABLED", "false")
	t.Setenv("ENGINE_RETENTION_HOURS", "24")
	c, err := Load("worker")
	if err != nil {
		t.Fatal(err)
	}
	if !c.HTTPAllowlistOnly || !c.EmailDisabled || c.Retention.Hours() != 24 || c.DemoMaxDelay.Minutes() != 5 {
		t.Fatalf("demo restrictions not applied: %+v", c)
	}
}

func TestFaultInjection(t *testing.T) {
	setBase(t)
	t.Setenv("ENGINE_FAULT_INJECTION", "worker.crash_after_commit_before_ack, worker.stall_before_complete=45s,relay.crash_after_publish_before_mark")
	c, err := Load("worker")
	if err != nil {
		t.Fatal(err)
	}
	if !c.Faults.WorkerCrashAfterCommitBeforeAck || !c.Faults.RelayCrashAfterPublishBeforeMark || c.Faults.WorkerStallBeforeComplete.Seconds() != 45 {
		t.Fatalf("faults not parsed: %+v", c.Faults)
	}
	t.Setenv("ENGINE_FAULT_INJECTION", "worker.explode")
	if _, err := Load("worker"); err == nil {
		t.Fatal("unknown fault accepted")
	}
	t.Setenv("ENGINE_FAULT_INJECTION", "worker.crash_after_commit_before_ack")
	t.Setenv("FLOWFORGE_ENV", "production")
	if _, err := Load("worker"); err == nil || !strings.Contains(err.Error(), "ENGINE_FAULT_INJECTION") {
		t.Fatalf("production accepted fault injection: %v", err)
	}
}

// Values that do not fit the target integer width must be rejected, never truncated.
func TestIntegerSettingsRejectOverflowInsteadOfTruncating(t *testing.T) {
	cases := map[string]string{
		"DATABASE_MAX_CONNS": "4294967298", // would wrap to 2 if truncated to int32
		"WORKER_CONCURRENCY": "9223372036854775808",
		"ENGINE_SMTP_PORT":   "65536",
	}
	for key, value := range cases {
		t.Run(key, func(t *testing.T) {
			setBase(t)
			t.Setenv(key, value)
			if _, err := Load("worker"); err == nil || !strings.Contains(err.Error(), key) {
				t.Fatalf("expected %s=%s to be rejected, got %v", key, value, err)
			}
		})
	}
}
