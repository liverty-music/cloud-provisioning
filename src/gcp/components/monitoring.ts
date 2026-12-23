import * as gcp from '@pulumi/gcp'
import * as pulumi from '@pulumi/pulumi'

/** Backend workload definition for alert policy creation. */
interface Workload {
	/** Display name used in the alert policy title. */
	displayName: string
	/** Value of the k8s-pod/app label used in the log filter. */
	appLabel: string
	/**
	 * Extra Logging-language clause that is AND-ed into the filter, for lines
	 * this workload logs at ERROR that another alert already owns.
	 */
	excludeFilter?: string
}

export interface MonitoringComponentArgs {
	project: gcp.organizations.Project
	/**
	 * Notification channel IDs for backend error log alerts, created via GCP Console.
	 *
	 * Slack notification channels must be created manually through the GCP Console
	 * because the API requires an OAuth flow with Slack that cannot be performed
	 * via IaC tools (Pulumi/Terraform).
	 */
	slackNotificationChannelIds: string[]
	/**
	 * Google Chat space IDs for alert notifications.
	 * Each space ID is used to create a NotificationChannel resource (type: google_chat).
	 * The Google Cloud Monitoring app must be installed in each Chat space beforehand.
	 */
	googleChatSpaceIds?: string[]
	/** GKE cluster location (e.g., "asia-northeast2"). */
	clusterLocation: string
	/** GKE cluster name (e.g., "cluster-osaka"). */
	clusterName: string
}

/**
 * MonitoringComponent provisions Cloud Monitoring log-based alert policies
 * for backend workload ERROR log detection.
 *
 * Slack Notification Channels must be created beforehand via GCP Console
 * and their channel IDs passed in as `slackNotificationChannelIds`.
 *
 * Google Chat Notification Channels are created as Pulumi resources
 * using the space IDs passed in as `googleChatSpaceIds`.
 */
export class MonitoringComponent extends pulumi.ComponentResource {
	public readonly alertPolicies: gcp.monitoring.AlertPolicy[]
	public readonly atlasMigrationAlertPolicy: gcp.monitoring.AlertPolicy
	public readonly consumerBacklogAlertPolicy: gcp.monitoring.AlertPolicy
	public readonly goroutineLeakAlertPolicy: gcp.monitoring.AlertPolicy
	public readonly clusterSecretStoreNotReadyAlertPolicy: gcp.monitoring.AlertPolicy
	public readonly externalSecretNotReadyAlertPolicy: gcp.monitoring.AlertPolicy
	public readonly argocdControlPlaneDownAlertPolicy: gcp.monitoring.AlertPolicy
	public readonly containerCrashLoopAlertPolicy: gcp.monitoring.AlertPolicy
	public readonly connectionSlotsExhaustedAlertPolicy: gcp.monitoring.AlertPolicy
	public readonly numBackendsAlertPolicy: gcp.monitoring.AlertPolicy
	public readonly googleChatChannels: gcp.monitoring.NotificationChannel[]
	/** Every channel an alert posts to: Slack and Google Chat. */
	public readonly notificationChannels: pulumi.Input<string>[]
	public readonly salesReminderDeliveryMetric: gcp.logging.Metric
	public readonly webPushDeliveryFailureMetric: gcp.logging.Metric
	public readonly webPushDeliveryFailureAlertPolicy: gcp.monitoring.AlertPolicy
	public readonly webPushSubscriptionStarvationAlertPolicy: gcp.monitoring.AlertPolicy

	constructor(
		name: string,
		args: MonitoringComponentArgs,
		opts?: pulumi.ComponentResourceOptions,
	) {
		super('gcp:liverty-music:MonitoringComponent', name, args, opts)

		const {
			project,
			slackNotificationChannelIds,
			googleChatSpaceIds,
			clusterLocation,
			clusterName,
		} = args

		const projectId = project.projectId

		// Slack channels (referenced by ID, created via GCP Console)
		const slackChannels = slackNotificationChannelIds.map(
			(id) =>
				pulumi.interpolate`projects/${projectId}/notificationChannels/${id}`,
		)

		// Google Chat channels (created as Pulumi resources)
		this.googleChatChannels = (googleChatSpaceIds ?? []).map(
			(spaceId) =>
				new gcp.monitoring.NotificationChannel(
					'notification-channel-google-chat-alert-backend',
					{
						project: projectId,
						type: 'google_chat',
						displayName: 'Google Chat Alert Backend',
						labels: {
							space: `spaces/${spaceId}`,
						},
					},
					{ parent: this },
				),
		)

		const notificationChannels = [
			...slackChannels,
			...this.googleChatChannels.map((ch) => ch.name),
		]
		this.notificationChannels = notificationChannels

		// Log-Based Alert Policies (one per workload)
		// appLabel MUST match each workload's live `app` pod label. Renamed by
		// unify-workload-naming: server->fan-api, consumer->event-consumer (the
		// cronjob labels are unchanged). A stale appLabel silently orphans the
		// per-workload ERROR-log alert (the log filter matches no pod).
		//
		// Coverage rule: every `app` label of a Deployment or CronJob under
		// k8s/namespaces/backend/base needs exactly one entry here. A new
		// workload MUST be added to this list in the same change that adds its
		// manifest. Not covered on purpose: fan-api-candidate (the preview lane
		// of fan-api, pre-release only) and one-off Jobs such as
		// venue-area-backfill.
		const workloads: Workload[] = [
			{ displayName: 'Fan API', appLabel: 'fan-api' },
			// The three console/reception APIs and identity run the same `api`
			// image as fan-api, so they log errors the same way.
			{ displayName: 'Admin Console API', appLabel: 'admin-console-api' },
			{
				displayName: 'Organizer Console API',
				appLabel: 'organizer-console-api',
			},
			{ displayName: 'Reception API', appLabel: 'reception-api' },
			{ displayName: 'Identity', appLabel: 'identity' },
			// workflow-worker also logs "workflow needs an admin" at ERROR every 5
			// minutes while a workflow is stuck; the dedicated Workflow Needs Admin
			// policy below owns that signal, so it is excluded here to avoid a
			// duplicate page.
			{
				displayName: 'Workflow Worker',
				appLabel: 'workflow-worker',
				excludeFilter: 'NOT jsonPayload.msg="workflow needs an admin"',
			},
			// CronJobs: they log ERROR only when a run fails, so a matching line
			// is an incident, not a normal run.
			{ displayName: 'Sales Reminders', appLabel: 'sales-reminders' },
			{ displayName: 'Artist Image Sync', appLabel: 'artist-image-sync' },
			{ displayName: 'Artist Refresh', appLabel: 'artist-refresh' },
			{
				displayName: 'Official Site Refresh',
				appLabel: 'official-site-refresh',
			},
			// musicbrainz-import logs ERROR when a run fails (the dump could not be
			// read, failed its checksum, changed format or would shrink the copy);
			// the next day's run retries.
			{
				displayName: 'MusicBrainz Import',
				appLabel: 'musicbrainz-import',
			},
			{ displayName: 'Event Consumer', appLabel: 'event-consumer' },
			{
				displayName: 'Concert Discovery',
				appLabel: 'concert-discovery',
			},
			{
				displayName: 'Sales Phase Discovery',
				appLabel: 'sales-phase-discovery',
			},
			// venue-coordinates-refresh logs ERROR when a run fails (a listing,
			// expiry or map catalog read failed); the next day's run retries.
			{
				displayName: 'Venue Coordinates Refresh',
				appLabel: 'venue-coordinates-refresh',
			},
			// series-image-consumer logs ERROR only for genuine system failures (GCS/DB
			// write, libvips-internal); invalid/unsafe uploads are user error and
			// log WARN, so this alert stays incident-only. Queue backlog for its
			// `process-series-image` durable is already covered by the unfiltered
			// Consumer JetStream Backlog Stall policy below.
			{
				displayName: 'Series Image Consumer',
				appLabel: 'series-image-consumer',
			},
			// series-image-processor answers an unusable image with InvalidArgument,
			// which is no error of the process, so an ERROR line is a failure of
			// the process itself.
			{
				displayName: 'Series Image Processor',
				appLabel: 'series-image-processor',
			},
			// artist-hero-mirror logs ERROR when a run fails (a storage or database
			// write, or three consecutive failures that stop the run); an artist's
			// unusable image is skipped with WARN. The next daily run retries.
			{
				displayName: 'Artist Hero Mirror',
				appLabel: 'artist-hero-mirror',
			},
		]

		// Lines that reach ERROR severity on a healthy run, shared by every
		// workload (measured in prod logs 2026-11-11..25):
		// - On every rollout the API and consumer Pods log "error during
		//   shutdown" because the final metrics flush reaches an otel-collector
		//   that is already gone.
		// - When a Pod running DBOS shuts down, DBOS cancels its queue runner's
		//   context and its own logger reports the poll in flight as "Error
		//   dequeuing workflows from queue" with a "context canceled" error
		//   (seen 2026-11-23..28 on workflow-worker; backend#978). go-apperr's
		//   interceptor does not see this line, so it is filtered here.
		// All of these would page on each normal run or release.
		const noiseFilter = `NOT (jsonPayload.msg="error during shutdown" AND jsonPayload.error:"failed to upload metrics")
NOT (jsonPayload.msg="Error dequeuing workflows from queue" AND jsonPayload.error:"context canceled")`

		this.alertPolicies = workloads.map(
			(workload) =>
				new gcp.monitoring.AlertPolicy(
					`alert-error-log-${workload.appLabel}`,
					{
						displayName: `${workload.displayName} ERROR Log`,
						project: projectId,
						combiner: 'OR',
						conditions: [
							{
								displayName: `${workload.displayName} error log detected`,
								conditionMatchedLog: {
									filter: pulumi.interpolate`resource.type="k8s_container"
resource.labels.project_id="${projectId}"
resource.labels.location="${clusterLocation}"
resource.labels.cluster_name="${clusterName}"
resource.labels.namespace_name="backend"
labels.k8s-pod/app="${workload.appLabel}"
severity="ERROR"
${noiseFilter}${workload.excludeFilter ? `\n${workload.excludeFilter}` : ''}`,
									labelExtractors: {
										error_code:
											'EXTRACT(jsonPayload.error.code)',
										rpc_method:
											'EXTRACT(jsonPayload.rpc_method)',
									},
								},
							},
						],
						alertStrategy: {
							notificationRateLimit: {
								period: '43200s', // 12 hours
							},
							autoClose: '3600s', // 1 hour
						},
						notificationChannels,
						documentation: {
							content: [
								`## ${workload.displayName} ERROR Log Alert`,
								'',
								'An ERROR-level log entry was detected in the backend application.',
								'',
								'### Triage Steps',
								'1. Check the linked Cloud Logging entry for the full error details',
								'2. Look at `error_code` and `rpc_method` labels in this alert for quick context',
								'3. Search for related logs using the `trace_id` from the log entry',
							].join('\n'),
							mimeType: 'text/markdown',
						},
					},
					{ parent: this },
				),
		)

		// Poison Queue Accumulation Alert
		// Fires when the PoisonConsumer logs an ERROR for a dead-lettered message.
		// This is a secondary safety net: the event-consumer workload alert above
		// also fires on any event-consumer ERROR, but this policy is scoped to
		// poison queue events specifically to aid triage.
		const poisonQueueAlertPolicy = new gcp.monitoring.AlertPolicy(
			'alert-poison-queue-message',
			{
				displayName: 'Event Consumer Poison Queue Message',
				project: projectId,
				combiner: 'OR',
				conditions: [
					{
						displayName: 'Message routed to poison queue',
						conditionMatchedLog: {
							filter: pulumi.interpolate`resource.type="k8s_container"
resource.labels.project_id="${projectId}"
resource.labels.location="${clusterLocation}"
resource.labels.cluster_name="${clusterName}"
resource.labels.namespace_name="backend"
labels.k8s-pod/app="event-consumer"
severity="ERROR"
jsonPayload.msg="message routed to poison queue"`,
							labelExtractors: {
								topic: 'EXTRACT(jsonPayload.topic)',
								uuid: 'EXTRACT(jsonPayload.uuid)',
							},
						},
					},
				],
				alertStrategy: {
					notificationRateLimit: {
						period: '43200s', // 12 hours
					},
					autoClose: '3600s', // 1 hour
				},
				notificationChannels,
				documentation: {
					content: [
						'## Consumer Poison Queue Message Alert',
						'',
						'A message was routed to the NATS Poison Queue after exhausting all Watermill retries.',
						'This means a consumer handler failed permanently for this message.',
						'',
						'### Alert Labels',
						'- `topic`: The original NATS subject the message was published to',
						'- `uuid`: The Watermill message UUID for correlation in Cloud Logging',
						'',
						'### Triage Steps',
						"1. Find the original handler failure: search Cloud Logging for the message `uuid` to find earlier ERROR/WARN logs from that message's processing",
						'2. Check the `topic` label to identify which handler failed (e.g., `USER.created` → email verification)',
						'3. Investigate the root cause (external API outage, misconfiguration, bad message payload)',
						'4. If the message needs to be re-processed, use `nats stream get POISON <seq>` to inspect and manually republish to the original topic',
					].join('\n'),
					mimeType: 'text/markdown',
				},
			},
			{ parent: this },
		)
		this.alertPolicies.push(poisonQueueAlertPolicy)

		// The Checkout Needs Operator alert is gone: it matched a log line the
		// fan-api sweepers wrote, and those were removed on 2026-11-03 (backend
		// efd505e0). A first-come purchase that took money without issuing tickets
		// is a workflow that ended ERROR or CANCELLED now, so Workflow Needs Admin
		// below reports it (docs/runbooks/checkout-needs-operator.md).

		// Atlas Operator Migration Failure Alert
		this.atlasMigrationAlertPolicy = new gcp.monitoring.AlertPolicy(
			'alert-atlas-migration-failure',
			{
				displayName: 'Atlas Operator Migration Failure',
				project: projectId,
				combiner: 'OR',
				conditions: [
					{
						displayName:
							'Atlas migration TransientErr or BackoffLimitExceeded detected',
						conditionMatchedLog: {
							filter: pulumi.interpolate`resource.type="k8s_container"
resource.labels.project_id="${projectId}"
resource.labels.location="${clusterLocation}"
resource.labels.cluster_name="${clusterName}"
resource.labels.namespace_name="atlas-operator"
resource.labels.container_name="manager"
jsonPayload.reason=~"TransientErr|BackoffLimitExceeded"`,
						},
					},
				],
				alertStrategy: {
					notificationRateLimit: {
						period: '43200s', // 12 hours
					},
					autoClose: '3600s', // 1 hour
				},
				notificationChannels,
				documentation: {
					content: [
						'## Atlas Operator Migration Failure Alert',
						'',
						'The Atlas Operator detected a migration failure in the `atlas-operator` namespace.',
						'This typically means a schema migration could not be applied to the database.',
						'',
						'### Common Failure Reasons',
						'- **TransientErr**: Migration failed due to a transient error (e.g., out-of-order migration files, SQL syntax error, connection timeout)',
						'- **BackoffLimitExceeded**: The operator exhausted all retry attempts after repeated TransientErr failures',
						'',
						'### Triage Steps',
						'1. Check the linked Cloud Logging entry for the full error message in `jsonPayload`',
						'2. Look at the `AtlasMigration` resource status: `kubectl -n atlas-operator describe atlasmigration backend-migration`',
						'3. Check the migration pod logs: `kubectl -n atlas-operator logs -l app.kubernetes.io/name=atlas-operator`',
						'4. If the error is "non-linear" (out-of-order files), see: https://atlasgo.io/versioned/apply#non-linear-error',
						'5. After fixing the root cause, the operator will automatically retry on the next reconciliation cycle',
					].join('\n'),
					mimeType: 'text/markdown',
				},
			},
			{ parent: this },
		)

		// JetStream Consumer Backlog Stall Alert.
		//
		// The 2026-07 incident wedged ALL event consumption for ~1 week
		// undetected: a mis-configured durable stopped consumption while the pod
		// stayed Running and emitted no ERROR/poison, so neither the Consumer
		// ERROR Log nor the Poison Queue alert could fire. Consumer backlog
		// (num_pending) is the one signal independent of logs, scraped from the
		// prometheus-nats-exporter sidecar via GMP (see the nats prod overlay
		// PodMonitoring `nats-jetstream-backlog`).
		//
		// The condition uses `min_over_time(...[15m]) > 0`: it fires only when a
		// consumer's backlog stayed above zero for a full 15-minute window —
		// i.e. it never drained to zero, so it is stalled. A healthy consumer
		// (even a bursty low-traffic one) drains to zero between events, so its
		// 15-minute minimum is zero and it does not alert. This detects a silent
		// stall regardless of message volume without per-consumer thresholds.
		//
		// Metric name confirmed against the live exporter on prod nats-0: the
		// prometheus-nats-exporter jsz collector emits `consumer_num_pending`,
		// which the `-prefix=nats` arg prefixes to `nats_consumer_num_pending`
		// (no `jetstream_` segment). Per-series labels include `stream_name`,
		// `consumer_name`, and `account`. Threshold/window are tunable after
		// baseline observation.
		this.consumerBacklogAlertPolicy = new gcp.monitoring.AlertPolicy(
			'alert-consumer-backlog-stall',
			{
				displayName: 'Consumer JetStream Backlog Stall',
				project: projectId,
				combiner: 'OR',
				conditions: [
					{
						displayName:
							'JetStream consumer backlog not draining for 15m',
						conditionPrometheusQueryLanguage: {
							query: 'min_over_time(nats_consumer_num_pending[15m]) > 0',
							duration: '300s', // sustain 5m beyond the 15m window
							evaluationInterval: '60s',
							// Allow the policy to deploy before the metric has been
							// ingested. GMP only registers nats_consumer_num_pending
							// after the exporter is scraped at least once, so without
							// this a `pulumi up` on a fresh cluster (or before first
							// scrape) fails metric-existence validation and aborts.
							disableMetricValidation: true,
						},
					},
				],
				alertStrategy: {
					// No notificationRateLimit: the GCP API rejects it on
					// non-log-based (metric/PromQL) policies ("only log-based
					// alert policies may specify a notification rate limit").
					// The sustained 15m+5m condition already prevents flapping.
					autoClose: '3600s', // 1 hour
				},
				notificationChannels,
				documentation: {
					content: [
						'## Consumer JetStream Backlog Stall Alert',
						'',
						'A backend JetStream consumer stopped draining its backlog: `num_pending` stayed above zero for a full 15-minute window. Events are being published but not consumed.',
						'',
						'This is the safety net for the 2026-07 silent-outage class: it fires on backlog metrics alone, independent of ERROR logs or poison messages.',
						'',
						'### Alert Labels',
						'- `stream_name` / `consumer_name`: the affected JetStream stream and durable',
						'- `account`: the NATS account (usually `$G`)',
						'',
						'### Triage Steps',
						'1. Check the event-consumer pod: `kubectl -n backend get pods -l app=event-consumer` — is it Running, CrashLooping, or restarting?',
						'2. Check `/healthz` liveness: a wedged router / unbound durable now reports unhealthy and should have restarted the pod',
						'3. Inspect the durable: port-forward `nats:4222` and run `nats consumer info <STREAM> <CONSUMER>` — check `push_bound=true` and the delivery/deliver-group config for drift',
						'4. If a durable is mis-configured (stale deliver group / policy), the startup reconciliation should recreate it on the next restart; force a restart with `kubectl -n backend delete pod -l app=event-consumer`',
						'5. Recover lost events by re-publishing from the source (streams retain 7d); `DeliverNew` durables do not replay already-published messages',
					].join('\n'),
					mimeType: 'text/markdown',
				},
			},
			{ parent: this },
		)

		// Goroutine Leak Alert.
		//
		// Go 1.27 promoted the runtime `goroutineleak` profile to GA: it reports
		// goroutines permanently blocked on a concurrency primitive (channel op,
		// sync.Mutex, sync.Cond) with no possibility of becoming runnable. The
		// backend samples it on a coarse interval and publishes the leaked count
		// as the OTel gauge `backend_goroutine_leak_count`, tagged with a
		// `workload` label. This is the additive safety net for the silent-wedge
		// class (e.g. the 2026-07 consumer outage) that backlog-stall and
		// liveness signals can miss — it fires on the Go-side-blocked subset that
		// those signals don't cover, and does NOT replace them.
		//
		// Pipeline note: the backend pushes OTLP metrics to the in-cluster
		// otel-collector, which exports via the `googlecloud` exporter — so this
		// gauge lands in Cloud Monitoring as
		// `workload.googleapis.com/backend_goroutine_leak_count` (a standard
		// custom metric), NOT in Google Managed Prometheus. It therefore uses a
		// `conditionThreshold` (like the Zitadel db.pool and web-push metric
		// alerts) rather than the PromQL condition the consumer-backlog alert
		// uses for its GMP-scraped `nats_consumer_num_pending`. The collector's
		// drop-filter only excludes `rpc.server.*` / `http.client.*`, so this
		// metric passes through with no collector change.
		//
		// Transient vs sustained: `ALIGN_MIN` over a 10-minute window means the
		// leaked count must have stayed above zero for the ENTIRE window (it
		// never cleared) before firing — a momentary blip that clears drops a
		// sample to zero and resets. `REDUCE_MAX` grouped by `workload` keeps
		// each workload its own series (so any leaking pod trips it and the
		// alert names the affected workload), and `autoClose` resolves the
		// incident once the count returns to zero for the recovery window.
		this.goroutineLeakAlertPolicy = new gcp.monitoring.AlertPolicy(
			'alert-goroutine-leak',
			{
				displayName: 'Backend Goroutine Leak',
				project: projectId,
				combiner: 'OR',
				conditions: [
					{
						displayName:
							'Leaked goroutines sustained above zero for 10m',
						conditionThreshold: {
							// GCP requires a `resource.type` restriction on threshold
							// filters. The otel-collector `googlecloud` exporter lands
							// this OTLP gauge on the `generic_task` monitored resource,
							// because the backend names its service and instance, so pin it —
							// omitting it fails at apply time with HTTP 400 even though
							// `pulumi preview` passes.
							filter: 'metric.type="workload.googleapis.com/backend_goroutine_leak_count" AND resource.type="generic_task"',
							aggregations: [
								{
									alignmentPeriod: '600s', // 10-minute sustain window
									perSeriesAligner: 'ALIGN_MIN',
									crossSeriesReducer: 'REDUCE_MAX',
									groupByFields: ['metric.label.workload'],
								},
							],
							comparison: 'COMPARISON_GT',
							thresholdValue: 0,
							// The 10m ALIGN_MIN window already encodes the
							// sustain, so no extra duration is needed.
							duration: '0s',
							trigger: { count: 1 },
						},
					},
				],
				alertStrategy: {
					// notificationRateLimit is rejected by the GCP API on
					// threshold (non-log-based) policies; the 10m ALIGN_MIN
					// window is the debounce.
					autoClose: '3600s', // 1 hour
				},
				notificationChannels,
				documentation: {
					content: [
						'## Backend Goroutine Leak Alert',
						'',
						'A backend workload has one or more goroutines permanently blocked on a concurrency primitive (channel operation, `sync.Mutex`, or `sync.Cond`) with no possibility of becoming runnable — the Go 1.27 `goroutineleak` profile has reported a non-zero count sustained for a full 10-minute window.',
						'',
						'This is the additive safety net for the silent-wedge class (e.g. the 2026-07 consumer outage): it catches the Go-side-blocked subset that the `Consumer JetStream Backlog Stall` and liveness signals can miss. It does NOT replace them.',
						'',
						'### Alert Labels',
						'- `workload`: the affected workload, from the OTel gauge attribute (= the pod’s `TELEMETRY_SERVICE_NAME`): `liverty-music-backend` (the fan-api / admin binary) or `liverty-music-consumer` (the event-consumer). Note this is NOT the pod `app` label — see the mapping in triage step 1.',
						'',
						'### Known Blind Spots',
						'- Leaks reachable only via **global variables** are not reported.',
						'- Goroutines that remain **runnable** (spinning, not blocked on a primitive) are not reported.',
						'- NATS-internal wedges that do not block a Go goroutine on a primitive are not reported — the `Consumer JetStream Backlog Stall` alert remains the complementary signal for those.',
						'',
						'### Triage Steps',
						'1. Map the `workload` label to the pod `app` label — `liverty-music-backend` → `app=fan-api`, `liverty-music-consumer` → `app=event-consumer` — then find the pod: `kubectl -n backend get pods -l app=<app-label>`.',
						'2. Pull a full profile with stacks from the internal pprof listener (never exposed publicly): `kubectl -n backend port-forward <pod> 6060:6060` then open `http://localhost:6060/debug/pprof/goroutineleak?debug=2` to see each leaked goroutine and its blocking stack.',
						'3. Identify the blocking site from the stack (channel receive/send, mutex, cond) and correlate with recent deploys or a stalled dependency.',
						'4. Restart the wedged pod to recover service while the root cause is fixed: `kubectl -n backend delete pod <pod>`.',
					].join('\n'),
					mimeType: 'text/markdown',
				},
			},
			{ parent: this },
		)
		this.alertPolicies.push(this.goroutineLeakAlertPolicy)

		// Workflow Needs Admin Alert (introduce-durable-workflows, design
		// "Failure classification").
		//
		// The workflow worker's `report-workflows-needing-admin` schedule counts,
		// every 5 minutes, the workflows that ended with an error nobody planned
		// for, were interrupted too often, or passed their deadline (statuses
		// ERROR, MAX_RECOVERY_ATTEMPTS_EXCEEDED, CANCELLED), into the OTel gauge
		// `workflow.needs_admin`. Like the goroutine-leak gauge it reaches Cloud
		// Monitoring through the otel-collector's `googlecloud` exporter, as
		// `workload.googleapis.com/workflow.needs_admin` on `generic_task`.
		//
		// The gauge stays above 0 until an admin resumes, forks or deletes the
		// workflow, so the incident is open exactly while one needs an admin and
		// closes when the gauge returns to 0. The worker logs each such workflow
		// once with its id ("workflow needs an admin"); the alert names only the
		// workflow name and status, so the runbook starts from that log.
		this.alertPolicies.push(
			new gcp.monitoring.AlertPolicy(
				'alert-workflow-needs-admin',
				{
					displayName: 'Workflow Needs Admin',
					project: projectId,
					combiner: 'OR',
					conditions: [
						{
							displayName:
								'A workflow ended in a state an admin must resolve',
							conditionThreshold: {
								// resource.type is required on threshold filters; the
								// googlecloud exporter lands the backend's gauges on generic_task
								// (see the goroutine-leak alert above).
								filter: 'metric.type="workload.googleapis.com/workflow.needs_admin" AND resource.type="generic_task"',
								aggregations: [
									{
										// The schedule updates the gauge every 5 minutes.
										alignmentPeriod: '300s',
										perSeriesAligner: 'ALIGN_MAX',
										crossSeriesReducer: 'REDUCE_MAX',
										groupByFields: [
											'metric.label.workflow_name',
											'metric.label.status',
										],
									},
								],
								comparison: 'COMPARISON_GT',
								thresholdValue: 0,
								duration: '0s',
								trigger: { count: 1 },
							},
						},
					],
					alertStrategy: {
						// notificationRateLimit is rejected on threshold policies.
						// autoClose only applies when the gauge stops reporting
						// (the worker is down); a gauge back at 0 closes it at once.
						autoClose: '3600s', // 1 hour
						// The incident stays open until an admin acts, so one
						// notification at opening is easy to miss: on 2026-11-20 a
						// stuck workflow stayed open 7 days unnoticed. Remind every
						// 24 hours, the longest interval the API accepts.
						notificationChannelStrategies: [
							{
								notificationChannelNames: notificationChannels,
								renotifyInterval: '86400s', // 24 hours
							},
						],
					},
					notificationChannels,
					documentation: {
						content: [
							'## Workflow Needs Admin Alert',
							'',
							'A durable workflow ended in a state that no retry will leave: it failed with an error nobody planned for (`ERROR`), its worker stopped during it more than 100 times (`MAX_RECOVERY_ATTEMPTS_EXCEEDED`), or it passed its deadline (`CANCELLED`). It stays reported until an admin resumes, forks or deletes it.',
							'',
							'### Alert Labels',
							'- `workflow_name`: the registered workflow',
							'- `status`: ERROR, MAX_RECOVERY_ATTEMPTS_EXCEEDED or CANCELLED',
							'',
							'### Triage',
							'Follow docs/runbooks/workflow-needs-admin.md: find the workflow ids in the "workflow needs an admin" log lines, read its steps with `/worker workflow steps <id>`, then `fork -step N` (`ERROR`) or `resume` (the other statuses), or handle it by hand and `delete`.',
						].join('\n'),
						mimeType: 'text/markdown',
					},
				},
				{ parent: this },
			),
		)

		// Dispute Opened Alert (contest-disputes-and-serialize-payouts, design
		// Decision 10).
		//
		// The workflow worker logs every opened or escalated dispute once, at
		// WARNING, with the answer it chose. Each one notifies an admin, so that
		// a concentration of disputes on one Organizer or sale is seen early.
		// The extracted labels keep the alerts of different disputes (and of an
		// inquiry and its escalation) apart. Cloud Monitoring opens at most 2 new
		// alerts a minute and 20 a day for one log-based policy, far above the
		// current dispute volume.
		this.alertPolicies.push(
			new gcp.monitoring.AlertPolicy(
				'alert-dispute-opened',
				{
					displayName: 'Dispute Opened',
					project: projectId,
					combiner: 'OR',
					conditions: [
						{
							displayName:
								'A cardholder opened or escalated a dispute',
							conditionMatchedLog: {
								filter: pulumi.interpolate`resource.type="k8s_container"
resource.labels.project_id="${projectId}"
resource.labels.location="${clusterLocation}"
resource.labels.cluster_name="${clusterName}"
resource.labels.namespace_name="backend"
jsonPayload.msg="dispute opened"`,
								labelExtractors: {
									provider_dispute_id:
										'EXTRACT(jsonPayload.provider_dispute_id)',
									inquiry: 'EXTRACT(jsonPayload.inquiry)',
									order_id: 'EXTRACT(jsonPayload.order_id)',
									organizer_id:
										'EXTRACT(jsonPayload.organizer_id)',
									reason: 'EXTRACT(jsonPayload.reason)',
									answer: 'EXTRACT(jsonPayload.answer)',
								},
							},
						},
					],
					alertStrategy: {
						// Required on log-based policies; 5 minutes is the shortest
						// interval between notifications of one open alert.
						notificationRateLimit: {
							period: '300s',
						},
						autoClose: '3600s', // 1 hour
					},
					notificationChannels,
					documentation: {
						content: [
							'## Dispute Opened Alert',
							'',
							'A cardholder opened a dispute, or an inquiry escalated to a chargeback. The platform answers it on its own: `contest` submits the evidence later, `accept` concedes it.',
							'',
							'### Alert Labels',
							'- `answer`: contest, accept or review. A `review` also raises Workflow Needs Admin and must be answered in the Stripe Dashboard before the evidence is due.',
							'- `reason`, `inquiry`: what the cardholder claims, and whether money was withdrawn yet',
							'- `provider_dispute_id`, `order_id`, `organizer_id`: look up the dispute in the Stripe Dashboard; watch for several disputes on one Organizer or one sale',
						].join('\n'),
						mimeType: 'text/markdown',
					},
				},
				{ parent: this },
			),
		)

		// Undelivered announcement alert (OpenSpec change
		// publish-events-through-outbox, requirement "An announcement that
		// cannot be delivered is reported").
		//
		// Entity behaviors record their announcements in the backend's outbox
		// table in the transaction of the change; the forwarder in
		// workflow-worker delivers each row to NATS JetStream and deletes it.
		// The same `report-workflows-needing-admin` schedule sets, every 5
		// minutes, the OTel gauge `event_delivery.oldest_undelivered_age_seconds`
		// (0 when the outbox is empty), which lands in Cloud Monitoring as
		// `workload.googleapis.com/event_delivery.oldest_undelivered_age_seconds`
		// on `generic_task`, like the gauge above. An announcement still in the
		// outbox 10 minutes after it was recorded (a broker that cannot be
		// reached, a row no stream captures) fires it; the worker logs that
		// announcement once with its subject and record time
		// ("announcement not delivered").
		this.alertPolicies.push(
			new gcp.monitoring.AlertPolicy(
				'alert-announcement-undelivered',
				{
					displayName: 'Announcement Not Delivered',
					project: projectId,
					combiner: 'OR',
					conditions: [
						{
							displayName:
								'An announcement is still undelivered 10 minutes after it was recorded',
							conditionThreshold: {
								filter: 'metric.type="workload.googleapis.com/event_delivery.oldest_undelivered_age_seconds" AND resource.type="generic_task"',
								aggregations: [
									{
										// The schedule updates the gauge every 5 minutes.
										alignmentPeriod: '300s',
										perSeriesAligner: 'ALIGN_MAX',
										crossSeriesReducer: 'REDUCE_MAX',
									},
								],
								comparison: 'COMPARISON_GT',
								thresholdValue: 600,
								duration: '0s',
								trigger: { count: 1 },
							},
						},
					],
					alertStrategy: {
						// A gauge back under the threshold closes it at once; autoClose
						// applies when the worker stops reporting.
						autoClose: '3600s', // 1 hour
					},
					notificationChannels,
					documentation: {
						content: [
							'## Announcement Not Delivered Alert',
							'',
							'An announcement recorded in the backend outbox (`watermill_events_outbox`) is still undelivered 10 minutes after it was recorded. Every later announcement waits behind it, because the forwarder reads the outbox in insertion order. Nothing is lost: it is delivered once delivery works again.',
							'',
							'### Triage',
							'1. Read the workflow-worker log line "announcement not delivered" for the subject and record time of the oldest row.',
							'2. Check that NATS is up and that a stream captures that subject (`USER.*`, `ORDER.*`, ...).',
							'3. A row that can never be published (a subject no stream captures, a message over the size limit) is fixed forward: declare the stream, or record the row and delete it.',
						].join('\n'),
						mimeType: 'text/markdown',
					},
				},
				{ parent: this },
			),
		)

		// ClusterSecretStore not-ready alert (CP#457 detection hardening).
		//
		// The 2026-08-24 incident left `ClusterSecretStore google-secret-manager`
		// Ready=False for ~38h, silently stopping ALL secret sync cluster-wide
		// (8/9 ExternalSecrets stale). The ESO controller was rescheduled onto a
		// fresh node, could not acquire its Workload Identity credential at
		// startup, and does not self-heal from that state — yet nothing paged.
		//
		// The External Secrets Operator publishes per-store status-condition
		// gauges. Confirmed against ESO v0.12.1 source (cssmetrics.go): the metric
		// is `clustersecretstore_status_condition` with labels `condition` and
		// `status`, and the CURRENT `{condition,status}` series is set to 1. So a
		// not-ready store is exactly
		// `clustersecretstore_status_condition{condition="Ready",status="False"} == 1`.
		// The ESO controller pod is scraped into GMP by the `external-secrets-status`
		// PodMonitoring (external-secrets prod overlay), the same GMP → PromQL
		// path as the nats consumer-backlog alert above.
		//
		// A 10-minute sustain (`duration`) debounces the brief not-ready blips a
		// normal controller restart / reconcile produces, while still firing
		// ~228x sooner than the 38h silent window. This is the top-priority
		// signal: a not-ready ClusterSecretStore halts secret sync cluster-wide.
		this.clusterSecretStoreNotReadyAlertPolicy =
			new gcp.monitoring.AlertPolicy(
				'alert-clustersecretstore-not-ready',
				{
					displayName: 'ClusterSecretStore Not Ready',
					project: projectId,
					combiner: 'OR',
					conditions: [
						{
							displayName:
								'ClusterSecretStore Ready=False sustained for 10m',
							conditionPrometheusQueryLanguage: {
								query: 'clustersecretstore_status_condition{condition="Ready",status="False"} == 1',
								duration: '600s', // sustain 10m to debounce restart/reconcile blips
								evaluationInterval: '60s',
								// GMP only registers the metric after the ESO
								// controller is scraped at least once; without this
								// a fresh-cluster `pulumi up` (or pre-first-scrape)
								// fails metric-existence validation and aborts.
								disableMetricValidation: true,
							},
						},
					],
					alertStrategy: {
						// notificationRateLimit is rejected by the GCP API on
						// PromQL (non-log-based) policies; the 10m sustain debounces.
						autoClose: '3600s', // 1 hour
					},
					notificationChannels,
					documentation: {
						content: [
							'## ClusterSecretStore Not Ready Alert',
							'',
							'An ESO `ClusterSecretStore` has been `Ready=False` for a sustained 10-minute window. While a store is not ready, every `ExternalSecret` bound to it stops syncing — secret rotation and newly-added keys never propagate cluster-wide.',
							'',
							'This is the safety net for the 2026-08-24 silent-outage class (CP#457): the store was `Ready=False` for ~38h, undetected, because nothing scraped or alerted on ESO health. Running pods kept working on last-synced (stale) values, so there were no crashes — but no rotation landed.',
							'',
							'### Likely Cause',
							'- The ESO controller pod lost its Workload Identity credential (e.g. rescheduled onto a fresh node with a metadata-server startup race). IAM is usually correct — this is a pod/node-scoped auth failure ESO does not self-heal from.',
							'',
							'### Triage Steps',
							'1. Confirm: `kubectl get clustersecretstore google-secret-manager -o jsonpath=\'{.status.conditions[?(@.type=="Ready")].status}\'` → expect `False`, message `could not find default credentials`.',
							'2. Recover: `kubectl rollout restart deployment external-secrets -n external-secrets` — a new pod on a healthy node re-acquires WI and the store returns to `Ready=True`.',
							'3. Verify: `kubectl get externalsecrets -A` (all `Ready=True`).',
							'4. Restart any workload whose secret changed while the store was down — `envFrom` does NOT hot-reload, so the pod keeps the stale value until restarted: `kubectl rollout restart deploy/<name> -n <ns>`.',
						].join('\n'),
						mimeType: 'text/markdown',
					},
				},
				{ parent: this },
			)
		this.alertPolicies.push(this.clusterSecretStoreNotReadyAlertPolicy)

		// ExternalSecret not-ready alert (CP#457 detection hardening).
		//
		// Complementary, finer-grained net to the store alert above: it fires on
		// an individual `ExternalSecret` stuck `Ready=False` even when the store
		// itself is healthy (e.g. a single missing/renamed secret key, a
		// per-secret provider error). Metric confirmed against ESO v0.12.1 source
		// (esmetrics.go): `externalsecret_status_condition` with labels
		// `condition` / `status` (plus `name` / `namespace`), current series = 1.
		//
		// A slightly longer 15-minute sustain absorbs the transient not-ready an
		// ExternalSecret shows mid-resync, so only a genuinely stuck secret pages.
		this.externalSecretNotReadyAlertPolicy = new gcp.monitoring.AlertPolicy(
			'alert-externalsecret-not-ready',
			{
				displayName: 'ExternalSecret Not Ready',
				project: projectId,
				combiner: 'OR',
				conditions: [
					{
						displayName:
							'ExternalSecret Ready=False sustained for 15m',
						conditionPrometheusQueryLanguage: {
							query: 'externalsecret_status_condition{condition="Ready",status="False"} == 1',
							duration: '900s', // sustain 15m — absorb mid-resync blips
							evaluationInterval: '60s',
							disableMetricValidation: true,
						},
					},
				],
				alertStrategy: {
					autoClose: '3600s', // 1 hour
				},
				notificationChannels,
				documentation: {
					content: [
						'## ExternalSecret Not Ready Alert',
						'',
						'An individual `ExternalSecret` has been `Ready=False` for a sustained 15-minute window — its Kubernetes Secret is no longer being synced from the provider. This fires even when the `ClusterSecretStore` is healthy, catching per-secret failures (a missing/renamed Secret Manager key, a provider-side permission error) that the store-level alert would miss.',
						'',
						'### Triage Steps',
						'1. Find the affected secret: `kubectl get externalsecrets -A` and look for `STATUS` != `SecretSynced`.',
						'2. Inspect it: `kubectl describe externalsecret <name> -n <ns>` — the condition message names the failure (e.g. `could not get secret data from provider`).',
						'3. If MANY ExternalSecrets are not ready at once, this is a store-wide outage — see the `ClusterSecretStore Not Ready` alert and its runbook (`rollout restart deployment external-secrets`).',
						'4. If only ONE is failing, the cause is usually that specific secret: confirm the referenced Secret Manager key exists and the ESO GSA has `roles/secretmanager.secretAccessor` on it.',
					].join('\n'),
					mimeType: 'text/markdown',
				},
			},
			{ parent: this },
		)
		this.alertPolicies.push(this.externalSecretNotReadyAlertPolicy)

		// ArgoCD control-plane-down alert (OpenSpec change
		// `autonomous-incident-response` D12).
		//
		// ArgoCD Notifications is the only trigger for automated incident triage,
		// so it cannot report its own outage: if the application-controller stops,
		// Application health is no longer evaluated; if the notifications-controller
		// stops, nothing is sent. This alert watches both from outside ArgoCD and
		// routes to the human channels only — it must not depend on the component
		// it watches.
		//
		// GKE metrics are reduced to SYSTEM_COMPONENTS (no kube-state-metrics), but
		// the `kubernetes.io/container/*` system metrics are still exported:
		//   - `uptime` absent for 10m: no running container of that name (pod
		//     gone, unschedulable, or stuck in image pull / init). Grouped by
		//     `container_name` so a replacement pod keeps the series alive.
		//   - `restart_count` delta > 3 in 15m: a crash loop that keeps some
		//     uptime samples flowing and so never trips the absence condition.
		const argocdControllerFilter = pulumi.interpolate`resource.type="k8s_container" AND resource.labels.project_id="${projectId}" AND resource.labels.location="${clusterLocation}" AND resource.labels.cluster_name="${clusterName}" AND resource.labels.namespace_name="argocd" AND resource.labels.container_name=one_of("application-controller","notifications-controller")`
		this.argocdControlPlaneDownAlertPolicy = new gcp.monitoring.AlertPolicy(
			'alert-argocd-control-plane-down',
			{
				displayName: 'ArgoCD Control Plane Down',
				project: projectId,
				combiner: 'OR',
				conditions: [
					{
						displayName:
							'ArgoCD controller container absent for 10m',
						conditionAbsent: {
							filter: pulumi.interpolate`metric.type="kubernetes.io/container/uptime" AND ${argocdControllerFilter}`,
							aggregations: [
								{
									alignmentPeriod: '300s',
									perSeriesAligner: 'ALIGN_MEAN',
									crossSeriesReducer: 'REDUCE_COUNT',
									groupByFields: [
										'resource.label.container_name',
									],
								},
							],
							duration: '600s',
							trigger: { count: 1 },
						},
					},
					{
						displayName:
							'ArgoCD controller restarted more than 3 times in 15m',
						conditionThreshold: {
							filter: pulumi.interpolate`metric.type="kubernetes.io/container/restart_count" AND ${argocdControllerFilter}`,
							aggregations: [
								{
									alignmentPeriod: '900s', // 15-minute window
									perSeriesAligner: 'ALIGN_DELTA',
									crossSeriesReducer: 'REDUCE_SUM',
									groupByFields: [
										'resource.label.container_name',
									],
								},
							],
							comparison: 'COMPARISON_GT',
							thresholdValue: 3,
							duration: '0s',
							trigger: { count: 1 },
						},
					},
				],
				alertStrategy: {
					// notificationRateLimit is rejected by the GCP API on
					// metric (non-log-based) policies.
					autoClose: '3600s', // 1 hour
				},
				notificationChannels,
				documentation: {
					content: [
						'## ArgoCD Control Plane Down Alert',
						'',
						'The ArgoCD `application-controller` or `notifications-controller` in the `argocd` namespace has had no running container for 10 minutes, or has restarted more than 3 times in 15 minutes.',
						'',
						'While this alert is open, **automated incident triage is blind**: ArgoCD Notifications is the only trigger for the `incident-triage` workflow, and Application health / sync failures are neither evaluated (application-controller) nor reported to Google Chat or GitHub (notifications-controller). Check prod Applications manually until it resolves.',
						'',
						'### Alert Labels',
						'- `container_name`: `application-controller` or `notifications-controller`.',
						'',
						'### Triage Steps',
						'1. Get cluster credentials (docs/runbooks/prod-cluster-credentials.md), then check the pods: `kubectl -n argocd get pods` and `kubectl -n argocd describe pod <pod>` (look at `Last State`, `Reason`, events).',
						'2. Read the crashed container\'s output: `gcloud logging read \'resource.type="k8s_container" AND resource.labels.namespace_name="argocd" AND resource.labels.container_name="<container_name>"\' --limit=100 --freshness=1h`.',
						'3. Common causes: OOMKilled (raise the memory request in `k8s/namespaces/argocd/base/values.yaml`), Spot preemption with no capacity to reschedule (pod `Pending`), or a bad chart / values change (check recent commits under `k8s/namespaces/argocd/`).',
						'4. After recovery, review Application state for anything that broke during the outage: `kubectl -n argocd get applications` — notifications for conditions that became true while the controllers were down may not have been sent.',
						'',
						'See docs/runbooks/incident-triage.md.',
					].join('\n'),
					mimeType: 'text/markdown',
				},
			},
			{ parent: this },
		)
		this.alertPolicies.push(this.argocdControlPlaneDownAlertPolicy)

		// Container crash-loop alert, cluster-wide.
		//
		// Covers the crash loop that ArgoCD health cannot see: a container that
		// passes readiness, runs for a while, then exits (OOM under load, a panic
		// after some minutes, a dropped dependency). Argo CD reports a Deployment
		// as Healthy whenever its replicas are available at evaluation time, so
		// every restart flips the Application back to Healthy and resets the
		// `on-health-progressing-stuck` timer; neither Google Chat nor the
		// incident-triage workflow is notified (confirmed by the 2026-10-05
		// end-to-end test, OpenSpec change `autonomous-incident-response`).
		//
		// Counting restarts does not depend on ArgoCD. Baseline is zero restarts
		// across every namespace, so more than 3 in 30 minutes is a real crash
		// loop, not noise. Grouped by namespace and container so a replaced pod
		// keeps the same series.
		//
		// One container is left out: `csi-driver-registrar`. GKE runs it in the
		// managed `pdcsi-node`, `gcsfusecsi-node` and `filestore-node`
		// DaemonSets of `kube-system`, and each of their Pods restarts it once
		// at start. Autopilot (general profile `no-performance`) adds and
		// removes nodes many times a day, so the group's sum of one restart per
		// new node passed 3 with no crash (6 in 30 minutes seen in the week to
		// 2026-11-30). The Monitoring API accepts negation only on a single
		// restriction (`NOT (a AND b)` is rejected, and `!=` cannot be mixed
		// with OR), so the exclusion is by container name alone; in the cluster
		// that name belongs to those DaemonSets only (checked on 2026-11-30).
		// Every other container, `kube-system` ones included, still counts.
		this.containerCrashLoopAlertPolicy = new gcp.monitoring.AlertPolicy(
			'alert-container-crash-loop',
			{
				displayName: 'Container Crash Loop',
				project: projectId,
				combiner: 'OR',
				conditions: [
					{
						displayName:
							'Container restarted more than 3 times in 30m',
						conditionThreshold: {
							filter: pulumi.interpolate`metric.type="kubernetes.io/container/restart_count" AND resource.type="k8s_container" AND resource.labels.project_id="${projectId}" AND resource.labels.location="${clusterLocation}" AND resource.labels.cluster_name="${clusterName}" AND NOT resource.labels.container_name="csi-driver-registrar"`,
							aggregations: [
								{
									alignmentPeriod: '1800s', // 30-minute window
									perSeriesAligner: 'ALIGN_DELTA',
									crossSeriesReducer: 'REDUCE_SUM',
									groupByFields: [
										'resource.label.namespace_name',
										'resource.label.container_name',
									],
								},
							],
							comparison: 'COMPARISON_GT',
							thresholdValue: 3,
							duration: '0s',
							trigger: { count: 1 },
						},
					},
				],
				alertStrategy: {
					// notificationRateLimit is rejected by the GCP API on
					// metric (non-log-based) policies.
					autoClose: '3600s', // 1 hour
				},
				notificationChannels,
				documentation: {
					content: [
						'## Container Crash Loop Alert',
						'',
						'A container restarted more than 3 times in 30 minutes. This catches crash loops ArgoCD does not report: a container that passes readiness and runs for a while before exiting makes the Application flip back to Healthy on every restart, so no ArgoCD notification or automated incident triage fires for it.',
						'',
						'### Alert Labels',
						'- `namespace_name`, `container_name`: the crashing container.',
						'',
						'### Triage Steps',
						'1. Get cluster credentials (docs/runbooks/prod-cluster-credentials.md), then find the pod: `kubectl get pods -n <namespace_name>` and `kubectl describe pod <pod> -n <namespace_name>` (`Last State`, `Reason`, exit code; `OOMKilled` means the memory limit is too low).',
						'2. Read the output of the crashed instances: `gcloud logging read \'resource.type="k8s_container" AND resource.labels.namespace_name="<namespace_name>" AND resource.labels.container_name="<container_name>"\' --limit=100 --freshness=1h`.',
						'3. Check recent changes to the workload: `git log -- k8s/namespaces/<namespace_name>/`.',
						'4. To have Claude investigate, dispatch the incident-triage workflow by hand for the ArgoCD Application (docs/runbooks/incident-triage.md).',
					].join('\n'),
					mimeType: 'text/markdown',
				},
			},
			{ parent: this },
		)
		this.alertPolicies.push(this.containerCrashLoopAlertPolicy)

		// Cloud SQL connection exhaustion, from two sides.
		//
		// `postgres-osaka` is a db-f1-micro with `max_connections` 40 and 3
		// reserved for superusers (`postgres.ts`), so 37 connections are usable.
		// During a rollout an old Pod keeps its pool while the new Pod opens its
		// own, and the sum can pass 37: Postgres then refuses the next client
		// with `FATAL: remaining connection slots are reserved for roles with
		// privileges of the "pg_use_reserved_connections" role` (seen on
		// 2026-11-25 08:36 and 12:00 UTC, before the flag was raised from 25 to
		// 40). Nothing alerted on it; the only trace was other alerts later.
		//
		// 1. The log line is the ground truth: a client was refused, whatever the
		//    cause. It fires after the failure.
		// 2. `num_backends` summed over the databases warns before it: above 35
		//    leaves 2 of the 37. It is sampled once a minute, so a spike between
		//    samples can refuse a client without crossing it; the log alert
		//    catches that case.
		const cloudSqlInstance = pulumi.interpolate`${projectId}:postgres-osaka`
		this.connectionSlotsExhaustedAlertPolicy =
			new gcp.monitoring.AlertPolicy(
				'alert-cloudsql-connection-slots-exhausted',
				{
					displayName: 'Cloud SQL Connection Slots Exhausted',
					project: projectId,
					combiner: 'OR',
					conditions: [
						{
							displayName:
								'Postgres refused a connection: no slots left',
							conditionMatchedLog: {
								filter: pulumi.interpolate`resource.type="cloudsql_database"
resource.labels.database_id="${cloudSqlInstance}"
logName="projects/${projectId}/logs/cloudsql.googleapis.com%2Fpostgres.log"
textPayload:"remaining connection slots"`,
								labelExtractors: {
									db_user:
										'REGEXP_EXTRACT(textPayload, "user=([^, ]+)")',
								},
							},
						},
					],
					alertStrategy: {
						notificationRateLimit: {
							period: '3600s', // 1 hour
						},
						autoClose: '3600s', // 1 hour
					},
					notificationChannels,
					documentation: {
						content: [
							'## Cloud SQL Connection Slots Exhausted',
							'',
							'Postgres on `postgres-osaka` refused a connection because every usable slot was taken (`remaining connection slots are reserved ...`). The caller failed to connect: an API request, a Job or a workflow step failed or was retried. The instance allows 37 usable connections (`max_connections` 40, 3 reserved for superusers).',
							'',
							'### Alert Labels',
							'- `db_user`: the Cloud SQL IAM user of the refused connection, one per workload (`backend-app@<project>.iam`, `fan-api@...`, `zitadel@...`). It names the victim, not necessarily the holder of the slots.',
							'',
							'### What to check',
							'1. Is a rollout running? An old Pod keeps its pool while the new Pod opens its own, so a rollout of several workloads at once can pass 37. If it has finished, the pools shrink back and nothing more is needed: `kubectl get pods -A --sort-by=.metadata.creationTimestamp | tail`.',
							'2. If it persists, find who holds the slots. Open a read-only session with the ephemeral `db-proxy` Pod (docs/runbooks/cloud-sql-access.md) and run `SELECT usename, datname, state, count(*) FROM pg_stat_activity GROUP BY 1,2,3 ORDER BY 4 DESC;`.',
							"3. Compare with the pool budget in `src/gcp/components/postgres.ts` (each workload's pool ceiling times its replicas). A workload above its ceiling is the bug; all within it means the budget no longer fits the instance.",
							'',
							'### What to change',
							'- A pool above its ceiling: fix that workload (pool settings, a leaked connection).',
							'- Budget too small for the number of replicas: lower a pool ceiling, or raise `max_connections` by flag in `postgres.ts` (the db-f1-micro tier has little memory; check the instance first).',
							'',
							'Related: the `Cloud SQL Connections Near Limit` alert fires earlier, when the instance passes 35 of 37.',
						].join('\n'),
						mimeType: 'text/markdown',
					},
				},
				{ parent: this },
			)
		this.alertPolicies.push(this.connectionSlotsExhaustedAlertPolicy)

		this.numBackendsAlertPolicy = new gcp.monitoring.AlertPolicy(
			'alert-cloudsql-num-backends',
			{
				displayName: 'Cloud SQL Connections Near Limit',
				project: projectId,
				combiner: 'OR',
				conditions: [
					{
						displayName:
							'More than 35 backends on postgres-osaka for 1 minute',
						conditionThreshold: {
							filter: pulumi.interpolate`metric.type="cloudsql.googleapis.com/database/postgresql/num_backends" AND resource.type="cloudsql_database" AND resource.labels.database_id="${cloudSqlInstance}"`,
							aggregations: [
								{
									alignmentPeriod: '60s',
									perSeriesAligner: 'ALIGN_MAX',
									// No groupByFields: the sum over every
									// database is the instance's connection
									// count, which is what `max_connections`
									// limits.
									crossSeriesReducer: 'REDUCE_SUM',
								},
							],
							comparison: 'COMPARISON_GT',
							// Provisional. 37 usable; observed peak 31 and p99 25
							// over the 7 days to 2026-11-30. Re-measure after two
							// weeks and set it to the new p99 plus headroom.
							thresholdValue: 35,
							duration: '60s',
							trigger: { count: 1 },
						},
					},
				],
				alertStrategy: {
					// notificationRateLimit is rejected by the GCP API on
					// metric (non-log-based) policies.
					autoClose: '3600s', // 1 hour
				},
				notificationChannels,
				documentation: {
					content: [
						'## Cloud SQL Connections Near Limit',
						'',
						'`postgres-osaka` has had more than 35 connections open for a minute, summed over all databases. It allows 37 usable (`max_connections` 40, 3 reserved for superusers). Past 37, Postgres refuses the next client and the `Cloud SQL Connection Slots Exhausted` alert fires. This one is the early warning. Normal load peaks near 31 (p99 near 25).',
						'',
						'### What to check',
						"1. Is a rollout running? Several workloads rolling at once keep two Pods' pools open for a while. If it has finished and the count falls under 35 by itself, nothing more is needed (the alert closes within an hour): `kubectl get pods -A --sort-by=.metadata.creationTimestamp | tail`.",
						'2. If it stays high, find who holds the connections with the ephemeral `db-proxy` Pod (docs/runbooks/cloud-sql-access.md): `SELECT usename, datname, state, count(*) FROM pg_stat_activity GROUP BY 1,2,3 ORDER BY 4 DESC;`. Many `idle` rows of one user mean a pool larger than its ceiling in `src/gcp/components/postgres.ts`.',
						'',
						'### What to change',
						'- A workload above its pool ceiling: fix it there.',
						'- Normal load now fits poorly in 37: lower a ceiling or raise `max_connections` by flag in `src/gcp/components/postgres.ts`.',
						'- The threshold itself is provisional (set from 7 days of data). If this fires on ordinary load, raise it toward 36 rather than ignoring it.',
					].join('\n'),
					mimeType: 'text/markdown',
				},
			},
			{ parent: this },
		)
		this.alertPolicies.push(this.numBackendsAlertPolicy)

		// Sales-reminder delivery outcome metric.
		//
		// Preserves the delivery-reliability visibility (no_subscription / failed
		// per phase stage) that was previously carried by the removed
		// `sales_reminder.delivered` product-analytics event. Delivery reach now
		// lives in PostHog on `notification.delivered` (type = "sales_reminder"),
		// while the operational failure breakdown belongs here, not in product
		// analytics.
		//
		// salesReminderDeliveryUseCase.DeliverReminder emits one structured
		// `sales_reminder delivery outcome` log line per terminal outcome (Info
		// for "delivered", Warn for "no_subscription" / "failed") carrying
		// `outcome` and `phase_stage` fields. This metric counts those lines,
		// keyed by both labels so reach and failure rates stay queryable per
		// stage in Cloud Monitoring. The delivery runs in the backend messaging
		// consumer, so the filter is scoped to the `backend` namespace.
		this.salesReminderDeliveryMetric = new gcp.logging.Metric(
			'log-metric-sales-reminder-delivery-outcomes',
			{
				project: projectId,
				name: 'sales_reminder_delivery_outcomes',
				description:
					'Sales-phase push-reminder delivery outcomes (delivered / no_subscription / failed) per reminder stage. Replaces the operational visibility of the removed sales_reminder.delivered analytics event.',
				filter: pulumi.interpolate`resource.type="k8s_container"
resource.labels.project_id="${projectId}"
resource.labels.location="${clusterLocation}"
resource.labels.cluster_name="${clusterName}"
resource.labels.namespace_name="backend"
jsonPayload.msg="sales_reminder delivery outcome"`,
				metricDescriptor: {
					metricKind: 'DELTA',
					valueType: 'INT64',
					unit: '1',
					labels: [
						{
							key: 'outcome',
							valueType: 'STRING',
							description: 'delivered | no_subscription | failed',
						},
						{
							key: 'phase_stage',
							valueType: 'STRING',
							description: 'reminder stage, e.g. APPLY_OPEN',
						},
					],
				},
				labelExtractors: {
					outcome: 'EXTRACT(jsonPayload.outcome)',
					phase_stage: 'EXTRACT(jsonPayload.phase_stage)',
				},
			},
			{ parent: this },
		)

		// Web Push delivery-failure metric.
		//
		// New-concert push notifications silently stopped reaching every follower
		// for ~2 weeks (2026-07-29 → 2026-08-13) because delivery failures were
		// recorded only in the database — never as a log, metric, or alert. The
		// backend now emits one WARNING `notification delivery failed` log line per
		// failed delivery, carrying a bounded `failure_reason` label (no_subscription
		// / gone / send_error / list_failed / marshal_failed / cancelled). This
		// log-based metric counts those lines, keyed by failure_reason.
		//
		// Deliberately log-based, not a raw OTEL counter: the OTLP collector drops
		// some server metrics for cost, and a not-yet-ingested metric 400s the whole
		// prod `pulumi up`. A log-based metric's descriptor is created with this
		// resource, so it exists immediately (zero data is fine) and the threshold
		// alerts below never hit the missing-metric failure mode. The delivery runs
		// in the backend messaging consumer, so the filter is scoped to `backend`.
		this.webPushDeliveryFailureMetric = new gcp.logging.Metric(
			'log-metric-web-push-delivery-failures',
			{
				project: projectId,
				name: 'web_push_delivery_failures',
				description:
					'Web Push per-notification delivery failures, keyed by bounded failure_reason. Counts the backend WARNING "notification delivery failed" log so a systemic push outage is detectable without querying the notifications table.',
				filter: pulumi.interpolate`resource.type="k8s_container"
resource.labels.project_id="${projectId}"
resource.labels.location="${clusterLocation}"
resource.labels.cluster_name="${clusterName}"
resource.labels.namespace_name="backend"
severity="WARNING"
jsonPayload.msg="notification delivery failed"`,
				metricDescriptor: {
					metricKind: 'DELTA',
					valueType: 'INT64',
					unit: '1',
					labels: [
						{
							key: 'failure_reason',
							valueType: 'STRING',
							description:
								'no_subscription | gone | send_error | list_failed | marshal_failed | cancelled',
						},
					],
				},
				labelExtractors: {
					failure_reason: 'EXTRACT(jsonPayload.failure_reason)',
				},
			},
			{ parent: this },
		)

		// Sustained delivery-failure alert.
		//
		// Fires when delivery failures accumulate over a 10-minute window across all
		// failure reasons. Because the success path is intentionally quiet (it logs
		// nothing), a predominantly-`delivered` window produces no matching logs and
		// the metric stays at zero — so healthy delivery never alerts, while a
		// systemic inability to deliver climbs the counter fast. The threshold
		// doubles as the minimum-volume guard: it takes a sustained batch of
		// failures (not one stray `gone`) to trip, avoiding noise at low pre-launch
		// volume. Threshold/window are tunable operationally; start conservative.
		this.webPushDeliveryFailureAlertPolicy = new gcp.monitoring.AlertPolicy(
			'alert-web-push-delivery-failure',
			{
				displayName: 'Web Push Delivery Failure Rate',
				project: projectId,
				combiner: 'OR',
				conditions: [
					{
						displayName:
							'Push delivery failures >= 10 per 10m window',
						conditionThreshold: {
							filter: pulumi.interpolate`metric.type="logging.googleapis.com/user/${this.webPushDeliveryFailureMetric.name}" AND resource.type="k8s_container"`,
							aggregations: [
								{
									alignmentPeriod: '600s', // 10 min
									perSeriesAligner: 'ALIGN_DELTA',
									crossSeriesReducer: 'REDUCE_SUM',
								},
							],
							comparison: 'COMPARISON_GT',
							thresholdValue: 10,
							duration: '0s',
							trigger: { count: 1 },
						},
					},
				],
				alertStrategy: {
					// The GCP API rejects `notificationRateLimit` on
					// `conditionThreshold` policies even when the metric is
					// log-derived; the 10m alignment window is the debounce.
					autoClose: '3600s', // 1 hour
				},
				notificationChannels,
				documentation: {
					content: [
						'## Web Push Delivery Failure Rate Alert',
						'',
						'Web Push notification deliveries are failing at a sustained rate (>= 10 failures in a 10-minute window). Notifications are being generated but not reaching users.',
						'',
						'This is the safety net for the 2026-07/08 silent push-outage class: delivery failures used to live only in the DB and went unnoticed for ~2 weeks.',
						'',
						'### Alert Labels',
						'- `failure_reason`: dominant failure category (no_subscription / gone / send_error / list_failed / marshal_failed / cancelled)',
						'',
						'### Triage Steps',
						'1. Break down by reason: `gcloud logging read \'resource.type="k8s_container" AND resource.labels.namespace_name="backend" AND severity="WARNING" AND jsonPayload.msg="notification delivery failed"\' --limit=50` and inspect `failure_reason` / `failure_detail`.',
						'2. If dominated by `no_subscription`, the `Web Push Subscription Starvation` alert should also fire — clients have lost their subscriptions (see that alert).',
						'3. If `send_error`, the web-push send path or VAPID config may be broken — check the backend `server`/`consumer` ERROR logs for the underlying send error.',
						'4. If `gone`, endpoints are being reaped normally; a spike may indicate a mass client churn event.',
					].join('\n'),
					mimeType: 'text/markdown',
				},
			},
			{ parent: this },
		)
		this.alertPolicies.push(this.webPushDeliveryFailureAlertPolicy)

		// Active-subscription starvation alert.
		//
		// A complementary signal to the ratio alert: it fires specifically when
		// failures are dominated by `no_subscription` — i.e. notifications are being
		// generated but essentially no active push subscriptions exist to receive
		// them. This is the exact shape of the original outage (every send
		// "completed" as a recorded failure with no endpoint), which a pure
		// send-error alert would miss. Scoped to the `no_subscription` reason label
		// with a lower threshold so a mass subscription loss is caught even at low
		// absolute counts.
		this.webPushSubscriptionStarvationAlertPolicy =
			new gcp.monitoring.AlertPolicy(
				'alert-web-push-subscription-starvation',
				{
					displayName: 'Web Push Subscription Starvation',
					project: projectId,
					combiner: 'OR',
					conditions: [
						{
							displayName:
								'no_subscription failures >= 5 per 10m window',
							conditionThreshold: {
								filter: pulumi.interpolate`metric.type="logging.googleapis.com/user/${this.webPushDeliveryFailureMetric.name}" AND resource.type="k8s_container" AND metric.labels.failure_reason="no_subscription"`,
								aggregations: [
									{
										alignmentPeriod: '600s', // 10 min
										perSeriesAligner: 'ALIGN_DELTA',
										crossSeriesReducer: 'REDUCE_SUM',
									},
								],
								comparison: 'COMPARISON_GT',
								thresholdValue: 5,
								duration: '0s',
								trigger: { count: 1 },
							},
						},
					],
					alertStrategy: {
						autoClose: '3600s', // 1 hour
					},
					notificationChannels,
					documentation: {
						content: [
							'## Web Push Subscription Starvation Alert',
							'',
							'Notifications are being generated but deliveries are failing because the targeted recipients have no active push subscription (`failure_reason="no_subscription"`). This indicates a mass subscription loss — the exact shape of the 2026-08 outage where every send "completed" as a recorded failure with no endpoint to deliver to.',
							'',
							'### Triage Steps',
							'1. Confirm the client recovery paths shipped: the Service Worker `pushsubscriptionchange` handler and the main-thread auto re-subscribe should re-register lapsed clients on next app open.',
							'2. Check whether `push_subscriptions` row count has collapsed (Cloud SQL) — a sudden drop points to a client-side regression (a bad frontend release, VAPID key mismatch, or SW update failure).',
							'3. Verify the VAPID public key served at `/config.json` matches the backend `VAPID_PRIVATE_KEY` keypair; a mismatch prevents every re-subscribe.',
							'4. As clients re-subscribe, the count should recover and this alert auto-closes.',
						].join('\n'),
						mimeType: 'text/markdown',
					},
				},
				{ parent: this },
			)
		this.alertPolicies.push(this.webPushSubscriptionStarvationAlertPolicy)

		// Stripe webhook rejection alert.
		//
		// The fan-api `/stripe-webhook` handler rejects a delivery at WARNING when
		// the signing secret is not configured (503) or the Stripe-Signature check
		// fails (401). Stripe then retries, but nothing in the product records the
		// failure, so a rotated or missing signing secret would silently stop
		// refund, dispute and payment events from being applied. A dispatch
		// error after a valid signature logs ERROR, but the Fan API ERROR Log
		// policy rate-limits notifications to one per 12 hours, so it gets its
		// own condition here.
		//
		// Log-based metric on the existing backend lines (WARNING for the two
		// rejections, ERROR for the dispatch error): no backend change is needed.
		// The endpoint is publicly routed and unauthenticated, so a scanner can
		// produce a few `signature verification failed` lines; three in an hour
		// are needed to page (a rotated secret rejects every retry of every
		// event, and the three real failures seen in prod on 2026-11-23 arrived
		// within 11 minutes). `signing secret not configured` only happens on a
		// real fault, so one occurrence pages. A dispatch error means a valid
		// event failed to apply, so one in 5 minutes pages.
		const stripeWebhookRejectionMetric = new gcp.logging.Metric(
			'log-metric-stripe-webhook-rejections',
			{
				project: projectId,
				name: 'stripe_webhook_rejections',
				description:
					'Stripe webhook deliveries that fan-api failed: signing secret not configured, signature verification failed, or dispatch error (backend logs), keyed by log message.',
				filter: pulumi.interpolate`resource.type="k8s_container"
resource.labels.project_id="${projectId}"
resource.labels.location="${clusterLocation}"
resource.labels.cluster_name="${clusterName}"
resource.labels.namespace_name="backend"
(jsonPayload.msg="stripe webhook: signature verification failed" OR jsonPayload.msg="stripe webhook: signing secret not configured; rejecting request" OR jsonPayload.msg="stripe webhook: dispatch error")`,
				metricDescriptor: {
					metricKind: 'DELTA',
					valueType: 'INT64',
					unit: '1',
					labels: [
						{
							key: 'msg',
							valueType: 'STRING',
							description:
								'Log message: one of three fixed strings from the Stripe webhook handler',
						},
					],
				},
				labelExtractors: {
					msg: 'EXTRACT(jsonPayload.msg)',
				},
			},
			{ parent: this },
		)

		const stripeWebhookRejectionAlertPolicy =
			new gcp.monitoring.AlertPolicy(
				'alert-stripe-webhook-rejections',
				{
					displayName: 'Stripe Webhook Failures',
					project: projectId,
					combiner: 'OR',
					conditions: [
						{
							displayName:
								'Stripe webhook signature failures >= 3 per hour',
							conditionThreshold: {
								filter: pulumi.interpolate`metric.type="logging.googleapis.com/user/${stripeWebhookRejectionMetric.name}" AND resource.type="k8s_container" AND metric.labels.msg="stripe webhook: signature verification failed"`,
								aggregations: [
									{
										alignmentPeriod: '3600s', // 1 hour
										perSeriesAligner: 'ALIGN_DELTA',
										crossSeriesReducer: 'REDUCE_SUM',
									},
								],
								comparison: 'COMPARISON_GT',
								thresholdValue: 2,
								duration: '0s',
								trigger: { count: 1 },
							},
						},
						{
							displayName:
								'Stripe webhook signing secret not configured',
							conditionThreshold: {
								filter: pulumi.interpolate`metric.type="logging.googleapis.com/user/${stripeWebhookRejectionMetric.name}" AND resource.type="k8s_container" AND metric.labels.msg="stripe webhook: signing secret not configured; rejecting request"`,
								aggregations: [
									{
										alignmentPeriod: '600s', // 10 min
										perSeriesAligner: 'ALIGN_DELTA',
										crossSeriesReducer: 'REDUCE_SUM',
									},
								],
								comparison: 'COMPARISON_GT',
								thresholdValue: 0,
								duration: '0s',
								trigger: { count: 1 },
							},
						},
						{
							displayName:
								'Stripe webhook dispatch error in 5 minutes',
							conditionThreshold: {
								filter: pulumi.interpolate`metric.type="logging.googleapis.com/user/${stripeWebhookRejectionMetric.name}" AND resource.type="k8s_container" AND metric.labels.msg="stripe webhook: dispatch error"`,
								aggregations: [
									{
										alignmentPeriod: '300s', // 5 min
										perSeriesAligner: 'ALIGN_DELTA',
										crossSeriesReducer: 'REDUCE_SUM',
									},
								],
								comparison: 'COMPARISON_GT',
								thresholdValue: 0,
								duration: '0s',
								trigger: { count: 1 },
							},
						},
					],
					alertStrategy: {
						// notificationRateLimit is rejected on conditionThreshold
						// policies; the 1h alignment window is the debounce.
						autoClose: '3600s', // 1 hour
					},
					notificationChannels,
					documentation: {
						content: [
							'## Stripe Webhook Failures Alert',
							'',
							'fan-api failed Stripe webhook deliveries: three or more signature failures within an hour, a missing signing secret, or one dispatch error (a valid event that could not be applied) within 5 minutes. A completed charge is fulfilled and a lottery authorization is entered or released only through these events. Stripe retries a failed delivery for up to 3 days (live mode) and then gives up, so act before that.',
							'',
							'### Triage Steps',
							'1. Read the lines: `gcloud logging read \'resource.type="k8s_container" AND resource.labels.namespace_name="backend" AND severity>=WARNING AND jsonPayload.msg:"stripe webhook"\' --limit=20`, and open the endpoint\'s event deliveries in the Stripe Dashboard to see which events failed.',
							'2. `signing secret not configured`: the `api-stripe` ExternalSecret did not deliver the webhook signing secret to fan-api. Check `kubectl -n backend get externalsecret` and the Pod environment wiring.',
							'3. `signature verification failed`: the signing secret in Secret Manager differs from the one on the Stripe dashboard endpoint (rotated or wrong endpoint). Compare them without printing either value, fix the stored secret, and let External Secrets and Reloader roll fan-api.',
							'4. `dispatch error`: the signature was valid but the use case failed; read the ERROR line (`event_id`, `event_type`, `error`) and fix the cause (often the database).',
							'5. After the fix, resend the failed events and confirm an INFO line `stripe webhook: ... received` appears. The Dashboard can resend events up to 15 days old, the Stripe CLI up to 30 days.',
						].join('\n'),
						mimeType: 'text/markdown',
					},
				},
				{ parent: this },
			)
		this.alertPolicies.push(stripeWebhookRejectionAlertPolicy)

		this.registerOutputs({
			alertPolicyCount: this.alertPolicies.length,
		})
	}
}
