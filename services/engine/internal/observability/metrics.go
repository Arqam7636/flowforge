package observability

import (
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/collectors"
)

// Metrics groups every engine collector. Labels are bounded (status, node type, stream,
// outcome); execution, user and workflow identifiers are never used as labels.
type Metrics struct {
	Registry *prometheus.Registry

	ExecutionsFinished    *prometheus.CounterVec
	ExecutionDuration     *prometheus.HistogramVec
	ExecutionsByStatus    *prometheus.GaugeVec
	NodeResults           *prometheus.CounterVec
	NodeDuration          *prometheus.HistogramVec
	NodeRetries           *prometheus.CounterVec
	StaleResults          prometheus.Counter
	LeaseRecoveries       *prometheus.CounterVec
	ReconcilerActions     *prometheus.CounterVec
	QueueLength           *prometheus.GaugeVec
	QueuePending          *prometheus.GaugeVec
	OldestReadyTaskAge    prometheus.Gauge
	ReadyTasks            prometheus.Gauge
	MessagesHandled       *prometheus.CounterVec
	DeadLetters           *prometheus.CounterVec
	OutboxBacklog         prometheus.Gauge
	OutboxOldestAge       prometheus.Gauge
	OutboxPublished       prometheus.Counter
	OutboxPublishFailures prometheus.Counter
	SchedulerLag          prometheus.Gauge
	ScheduleFires         *prometheus.CounterVec
	WorkerSlots           prometheus.Gauge
	WorkerActiveTasks     prometheus.Gauge
	RetentionDeleted      *prometheus.CounterVec
}

// NewMetrics registers collectors on a fresh registry (plus Go/process collectors).
func NewMetrics() *Metrics {
	r := prometheus.NewRegistry()
	r.MustRegister(collectors.NewGoCollector(), collectors.NewProcessCollector(collectors.ProcessCollectorOpts{}))
	f := func(c prometheus.Collector) { r.MustRegister(c) }
	durBuckets := []float64{0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 300, 900, 3600}
	m := &Metrics{
		Registry:              r,
		ExecutionsFinished:    prometheus.NewCounterVec(prometheus.CounterOpts{Name: "flowforge_executions_finished_total", Help: "Executions that reached a terminal status."}, []string{"status"}),
		ExecutionDuration:     prometheus.NewHistogramVec(prometheus.HistogramOpts{Name: "flowforge_execution_duration_seconds", Help: "Execution duration from start to terminal status.", Buckets: durBuckets}, []string{"status"}),
		ExecutionsByStatus:    prometheus.NewGaugeVec(prometheus.GaugeOpts{Name: "flowforge_executions_active", Help: "Non-terminal executions by status."}, []string{"status"}),
		NodeResults:           prometheus.NewCounterVec(prometheus.CounterOpts{Name: "flowforge_node_attempts_total", Help: "Node attempts by node type and result."}, []string{"node_type", "result"}),
		NodeDuration:          prometheus.NewHistogramVec(prometheus.HistogramOpts{Name: "flowforge_node_duration_seconds", Help: "Node attempt duration.", Buckets: durBuckets}, []string{"node_type"}),
		NodeRetries:           prometheus.NewCounterVec(prometheus.CounterOpts{Name: "flowforge_node_retries_total", Help: "Retries scheduled."}, []string{"node_type"}),
		StaleResults:          prometheus.NewCounter(prometheus.CounterOpts{Name: "flowforge_stale_results_discarded_total", Help: "Worker results rejected by fencing."}),
		LeaseRecoveries:       prometheus.NewCounterVec(prometheus.CounterOpts{Name: "flowforge_lease_recoveries_total", Help: "Expired task leases recovered, by resulting state."}, []string{"outcome"}),
		ReconcilerActions:     prometheus.NewCounterVec(prometheus.CounterOpts{Name: "flowforge_reconciler_actions_total", Help: "Reconciler recovery actions."}, []string{"action"}),
		QueueLength:           prometheus.NewGaugeVec(prometheus.GaugeOpts{Name: "flowforge_queue_length", Help: "Redis stream length."}, []string{"stream"}),
		QueuePending:          prometheus.NewGaugeVec(prometheus.GaugeOpts{Name: "flowforge_queue_pending_messages", Help: "Delivered but unacknowledged stream entries."}, []string{"stream"}),
		OldestReadyTaskAge:    prometheus.NewGauge(prometheus.GaugeOpts{Name: "flowforge_oldest_ready_task_age_seconds", Help: "Age of the oldest READY node (queue wait)."}),
		ReadyTasks:            prometheus.NewGauge(prometheus.GaugeOpts{Name: "flowforge_ready_tasks", Help: "Nodes in READY state (durable backlog)."}),
		MessagesHandled:       prometheus.NewCounterVec(prometheus.CounterOpts{Name: "flowforge_messages_handled_total", Help: "Stream messages handled, by type and outcome."}, []string{"type", "outcome"}),
		DeadLetters:           prometheus.NewCounterVec(prometheus.CounterOpts{Name: "flowforge_dead_letters_total", Help: "Messages dead-lettered."}, []string{"stream", "reason"}),
		OutboxBacklog:         prometheus.NewGauge(prometheus.GaugeOpts{Name: "flowforge_outbox_backlog", Help: "Unpublished outbox rows."}),
		OutboxOldestAge:       prometheus.NewGauge(prometheus.GaugeOpts{Name: "flowforge_outbox_oldest_unpublished_age_seconds", Help: "Age of the oldest unpublished outbox row."}),
		OutboxPublished:       prometheus.NewCounter(prometheus.CounterOpts{Name: "flowforge_outbox_published_total", Help: "Outbox rows published to Redis."}),
		OutboxPublishFailures: prometheus.NewCounter(prometheus.CounterOpts{Name: "flowforge_outbox_publish_failures_total", Help: "Outbox publication failures."}),
		SchedulerLag:          prometheus.NewGauge(prometheus.GaugeOpts{Name: "flowforge_scheduler_lag_seconds", Help: "How far the oldest due schedule is behind."}),
		ScheduleFires:         prometheus.NewCounterVec(prometheus.CounterOpts{Name: "flowforge_schedule_fires_total", Help: "Schedule occurrences by outcome."}, []string{"outcome"}),
		WorkerSlots:           prometheus.NewGauge(prometheus.GaugeOpts{Name: "flowforge_worker_slots", Help: "Configured worker concurrency."}),
		WorkerActiveTasks:     prometheus.NewGauge(prometheus.GaugeOpts{Name: "flowforge_worker_active_tasks", Help: "Node attempts currently executing in this worker."}),
		RetentionDeleted:      prometheus.NewCounterVec(prometheus.CounterOpts{Name: "flowforge_retention_deleted_total", Help: "Rows removed by retention."}, []string{"table"}),
	}
	for _, c := range []prometheus.Collector{m.ExecutionsFinished, m.ExecutionDuration, m.ExecutionsByStatus, m.NodeResults, m.NodeDuration, m.NodeRetries, m.StaleResults, m.LeaseRecoveries, m.ReconcilerActions, m.QueueLength, m.QueuePending, m.OldestReadyTaskAge, m.ReadyTasks, m.MessagesHandled, m.DeadLetters, m.OutboxBacklog, m.OutboxOldestAge, m.OutboxPublished, m.OutboxPublishFailures, m.SchedulerLag, m.ScheduleFires, m.WorkerSlots, m.WorkerActiveTasks, m.RetentionDeleted} {
		f(c)
	}
	return m
}

// RegisterPool exposes connection-pool utilization.
func (m *Metrics) RegisterPool(pool *pgxpool.Pool) {
	m.Registry.MustRegister(&poolCollector{pool: pool,
		acquired: prometheus.NewDesc("flowforge_db_pool_acquired_connections", "Connections in use.", nil, nil),
		idle:     prometheus.NewDesc("flowforge_db_pool_idle_connections", "Idle connections.", nil, nil),
		max:      prometheus.NewDesc("flowforge_db_pool_max_connections", "Maximum pool size.", nil, nil),
		waits:    prometheus.NewDesc("flowforge_db_pool_empty_acquire_total", "Acquires that waited for a connection.", nil, nil),
	})
}

type poolCollector struct {
	pool                       *pgxpool.Pool
	acquired, idle, max, waits *prometheus.Desc
}

func (p *poolCollector) Describe(ch chan<- *prometheus.Desc) {
	ch <- p.acquired
	ch <- p.idle
	ch <- p.max
	ch <- p.waits
}

func (p *poolCollector) Collect(ch chan<- prometheus.Metric) {
	s := p.pool.Stat()
	ch <- prometheus.MustNewConstMetric(p.acquired, prometheus.GaugeValue, float64(s.AcquiredConns()))
	ch <- prometheus.MustNewConstMetric(p.idle, prometheus.GaugeValue, float64(s.IdleConns()))
	ch <- prometheus.MustNewConstMetric(p.max, prometheus.GaugeValue, float64(s.MaxConns()))
	ch <- prometheus.MustNewConstMetric(p.waits, prometheus.CounterValue, float64(s.EmptyAcquireCount()))
}
