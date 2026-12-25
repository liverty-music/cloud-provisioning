# Runbook: Backend goroutine leak

> **Source of truth:** this runbook covers the capability documented in
> `specification/openspec/specs/components/infrastructure/backend/process/goroutine-leak-detection/spec.md`.
> Update this file whenever the sampler, gauge, or alert changes.

## What this detects

Go 1.27 promoted the runtime `goroutineleak` profile to GA. It reports
goroutines **permanently blocked on a concurrency primitive** — a channel
operation, `sync.Mutex`, or `sync.Cond` — with no possibility of ever becoming
runnable. Each long-running backend process samples the profile on a coarse
interval (`GOROUTINE_LEAK_SAMPLE_INTERVAL`, default 2m) and publishes the count as
the OTel gauge `backend_goroutine_leak_count`, tagged with a `workload` label.

It catches a process that is stuck while its Pod stays `Running`, its health
check answers and it logs no error.

These processes sample the profile, and no setting turns it off:

| Deployment | `workload` label (`TELEMETRY_SERVICE_NAME`) |
|---|---|
| `fan-api`, `admin-console-api`, `organizer-console-api`, `reception-api` | `liverty-music-backend` |
| `workflow-worker` | `liverty-music-workflow-worker` |
| `series-image-processor` | `liverty-music-series-image-processor` |
| `identity` | `liverty-music-identity` |

The CronJobs do not: they end by themselves.

## Alert

`Backend Goroutine Leak` (`alert-goroutine-leak`, `src/gcp/components/monitoring.ts`)
fires when `backend_goroutine_leak_count` stays **above zero for a full
10-minute window** (`ALIGN_MIN` over 600s) on any workload, and auto-closes when
it returns to zero. The metric flows OTLP → in-cluster otel-collector →
`googlecloud` exporter, so it lands in Cloud Monitoring as
`workload.googleapis.com/backend_goroutine_leak_count` (a standard custom
metric, not GMP/Prometheus) — hence a `conditionThreshold`, not a PromQL query.

## Triage

1. Find the Pod. The `workload` label names the process, except that the four API
   servers share `liverty-music-backend`. To tell the Pods apart, open
   `workload.googleapis.com/backend_goroutine_leak_count` in Metrics Explorer, grouped
   by the resource label `task_id`, which is the name of the Pod.
2. Pull a full profile with stacks from the **internal-only** pprof listener.
   It binds to `DEBUG_PORT` (default 6060) and is **not** attached to any
   Service, Gateway, or HTTPRoute, so it is unreachable from the public ingress
   — reach it only via port-forward:
   ```bash
   kubectl -n backend port-forward <pod> 6060:6060
   # then, in a browser or curl:
   #   http://localhost:6060/debug/pprof/goroutineleak?debug=2
   ```
   `debug=2` prints each leaked goroutine with its blocking stack, so you can
   pinpoint the exact channel/mutex/cond it is stuck on.
3. Correlate the blocking site with recent deploys or a stalled dependency.
4. Recover service by restarting the wedged pod while the root cause is fixed:
   ```bash
   kubectl -n backend delete pod <pod>
   ```

## Known blind spots (do NOT treat this alert as complete coverage)

The `goroutineleak` profile cannot see every hang. It is **additive to**, not a
replacement for, the health checks:

- **Leaks reachable only via global variables** are not reported. A goroutine
  still referenced from a package-level variable is considered reachable, so the
  detector does not flag it.
- **Still-runnable goroutines** (spinning, busy-looping, or blocked on something
  that *could* unblock) are not reported — the profile only reports goroutines
  that can never make progress.
- **The CronJobs** do not sample the profile.
- **A `workflow-worker` that delivers nothing** without a leaked goroutine.
  **`Announcement Not Delivered`** fires when a delivery is held up for more than 10
  minutes, and **`Workflow Worker Not Reporting`** when no worker has reported for 10
  minutes.

If a process seems stuck but this alert is silent, do not assume that it is
healthy: read its logs and take the goroutine profile yourself
(`/debug/pprof/goroutine?debug=2`, as in step 2).
