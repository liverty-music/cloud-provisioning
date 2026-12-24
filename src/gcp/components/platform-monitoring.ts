import * as gcp from '@pulumi/gcp'
import * as pulumi from '@pulumi/pulumi'

import { POSTGRES_SUSTAINED_CPU_SHARE } from './postgres.js'

export interface PlatformMonitoringArgs {
	projectId: pulumi.Input<string>
	notificationChannels: pulumi.Input<string>[]
	clusterName: string
}

/**
 * Half of the Gemini API's 1,500 Google Search queries per day per project
 * (https://ai.google.dev/gemini-api/docs/google-search, backend#864).
 */
const DAILY_SEARCH_QUERY_ALERT = 750

/**
 * PlatformMonitoring alerts on the limits of the platform the app runs on:
 * the database instance and third-party quotas. They concern no single
 * audience, so no spec lists them; see design decision 6 of OpenSpec change
 * `prepare-production-for-public-launch`.
 */
export class PlatformMonitoring extends pulumi.ComponentResource {
	constructor(
		name: string,
		args: PlatformMonitoringArgs,
		opts?: pulumi.ComponentResourceOptions,
	) {
		super('gcp:liverty-music:PlatformMonitoring', name, {}, opts)

		const { projectId, notificationChannels, clusterName } = args
		const childOpts = { parent: this }

		const backendLogs = pulumi.interpolate`resource.type="k8s_container"
resource.labels.project_id="${projectId}"
resource.labels.cluster_name="${clusterName}"
resource.labels.namespace_name="backend"`

		const policy = (
			resourceName: string,
			displayName: string,
			condition: gcp.types.input.monitoring.AlertPolicyCondition,
			doc: string[],
			notificationRateLimit?: { period: string },
		) =>
			new gcp.monitoring.AlertPolicy(
				resourceName,
				{
					project: projectId,
					displayName,
					combiner: 'OR',
					conditions: [condition],
					alertStrategy: {
						// The API accepts a rate limit on log-match policies only.
						notificationRateLimit,
						autoClose: '3600s',
					},
					notificationChannels,
					documentation: {
						content: [`## ${displayName}`, '', ...doc].join('\n'),
						mimeType: 'text/markdown',
					},
				},
				childOpts,
			)

		const database = (
			resourceName: string,
			displayName: string,
			metric: string,
			threshold: number,
			duration: string,
			doc: string[],
		) =>
			policy(
				resourceName,
				displayName,
				{
					displayName,
					conditionThreshold: {
						filter: pulumi.interpolate`${metric} AND resource.type="cloudsql_database" AND resource.labels.database_id="${projectId}:postgres-osaka"`,
						aggregations: [
							{
								alignmentPeriod: '300s',
								perSeriesAligner: 'ALIGN_MEAN',
							},
						],
						comparison: 'COMPARISON_GT',
						thresholdValue: threshold,
						duration,
						trigger: { count: 1 },
					},
				},
				doc,
			)

		// A shared-core instance is held at its sustained share, so its CPU use
		// hardly passes it and says little about how slow the database is: in
		// the 11 hours from 2026-12-23 18:23 UTC when requests timed out, the
		// 30-minute mean stayed between 0.16 and 0.20, a range normal days reach
		// too. This alert therefore tells only that the tier is used up (it
		// would have opened during the load of 2026-12-03 and at no other time
		// in the 30 days to 2026-12-24). `Cloud SQL Slow Statements` below is
		// the one that notices a slow database.
		database(
			'alert-cloudsql-cpu',
			'Cloud SQL CPU High',
			'metric.type="cloudsql.googleapis.com/database/cpu/utilization"',
			POSTGRES_SUSTAINED_CPU_SHARE,
			'1800s',
			[
				`\`postgres-osaka\` has used more than ${POSTGRES_SUSTAINED_CPU_SHARE * 100}% of its CPU for 30 minutes, the share its shared-core tier can sustain. It has nothing left: more load makes every request slower.`,
				'',
				'Look at Query Insights for the expensive queries; the next tier is the other lever (`src/gcp/components/postgres.ts`).',
			],
		)
		database(
			'alert-cloudsql-memory',
			'Cloud SQL Memory High',
			'metric.type="cloudsql.googleapis.com/database/memory/components" AND metric.labels.component="Usage"',
			85,
			'900s',
			[
				'`postgres-osaka` has used more than 85% of its memory for 15 minutes. At the limit the instance restarts.',
				'',
				'Check the connection count and long-running queries, then the tier (`src/gcp/components/postgres.ts`).',
			],
		)
		database(
			'alert-cloudsql-disk',
			'Cloud SQL Disk Nearly Full',
			'metric.type="cloudsql.googleapis.com/database/disk/utilization"',
			0.8,
			'0s',
			[
				'The disk of `postgres-osaka` is more than 80% full. A full disk stops all writes.',
				'',
				'Check what grew, and raise the disk size or turn on automatic storage increase.',
			],
		)

		// PostgreSQL logs every statement that took over 1 s
		// (`log_min_duration_statement` in postgres.ts). All users count,
		// Cloud SQL's own `cloudsqladmin` too: its small periodic statements are
		// fast on a healthy day, so they show a slow database even while nobody
		// uses the app.
		const slowStatements = new gcp.logging.Metric(
			'log-metric-cloudsql-slow-statements',
			{
				project: projectId,
				name: 'cloudsql_slow_statements',
				description:
					'Statements on postgres-osaka that took longer than log_min_duration_statement (1 s).',
				filter: pulumi.interpolate`resource.type="cloudsql_database"
resource.labels.database_id="${projectId}:postgres-osaka"
log_id("cloudsql.googleapis.com/postgres.log")
textPayload:"LOG:  duration: "`,
				metricDescriptor: {
					metricKind: 'DELTA',
					valueType: 'INT64',
					unit: '1',
				},
			},
			childOpts,
		)
		// The threshold comes from the log of 2026-11-24 to 2026-12-24. Most
		// days have fewer than 10 slow statements. The slow night of 2026-12-23
		// had 30 to 120 an hour, and this condition would have opened once, 73
		// minutes after it began. The 30 minutes leave out a stall that passes
		// by itself: 39 statements within one minute on 2026-12-13.
		policy(
			'alert-cloudsql-slow-statements',
			'Cloud SQL Slow Statements',
			{
				displayName:
					'More than 3 statements over 1 s in every 15 minutes, for 30 minutes',
				conditionPrometheusQueryLanguage: {
					query: pulumi.interpolate`sum(increase(logging_googleapis_com:user_${slowStatements.name}{monitored_resource="cloudsql_database"}[15m])) > 3`,
					duration: '1800s',
					evaluationInterval: '60s',
					disableMetricValidation: true,
				},
			},
			[
				'Statements on `postgres-osaka` have kept taking longer than 1 second for 30 minutes. The database is slow for everything that uses it: the backend, Zitadel (sign-in) and the workflows.',
				'',
				'1. Read the statements: `resource.type="cloudsql_database" AND textPayload:"LOG:  duration: "` in Logs Explorer. `user=` names the workload. When `cloudsqladmin` is among them, the instance itself is short of CPU, not one query.',
				'2. Compare the start with the last backend release and the CronJobs. A release that polls the database more often slows it without raising its CPU use.',
				'3. Look at Query Insights for the queries with the highest total time.',
			],
		)

		const searchQueries = new gcp.logging.Metric(
			'log-metric-gemini-search-queries',
			{
				project: projectId,
				name: 'gemini_search_queries',
				description:
					'Google Search queries Gemini ran, from the web_search_queries field of each response the backend logs.',
				filter: pulumi.interpolate`${backendLogs}
jsonPayload.msg="successfully received Gemini response"`,
				metricDescriptor: {
					metricKind: 'DELTA',
					valueType: 'DISTRIBUTION',
					unit: '1',
				},
				valueExtractor: 'EXTRACT(jsonPayload.web_search_queries)',
				bucketOptions: {
					exponentialBuckets: {
						numFiniteBuckets: 10,
						growthFactor: 2,
						scale: 1,
					},
				},
			},
			childOpts,
		)
		policy(
			'alert-gemini-search-queries',
			'Concert Search Count High',
			{
				displayName: `More than ${DAILY_SEARCH_QUERY_ALERT} search queries in 24 hours`,
				conditionPrometheusQueryLanguage: {
					query: pulumi.interpolate`sum(increase(logging_googleapis_com:user_${searchQueries.name}_sum{monitored_resource="k8s_container"}[24h])) > ${DAILY_SEARCH_QUERY_ALERT}`,
					duration: '0s',
					evaluationInterval: '300s',
					disableMetricValidation: true,
				},
			},
			[
				`Concert and sales-phase searches ran more than ${DAILY_SEARCH_QUERY_ALERT} Google Search queries in the last 24 hours, half of the Gemini API's daily cap of 1,500. At the cap the searches fail for the rest of the day.`,
				'',
				'See backend#864 (spread the searches over days) and docs/runbooks/paid-api-limits.md.',
			],
		)

		policy(
			'alert-stripe-rate-limit',
			'Stripe API Rate Limited',
			{
				displayName: 'Stripe refused a call for rate limiting',
				conditionMatchedLog: {
					filter: pulumi.interpolate`${backendLogs}
(jsonPayload.stripe_http_status=429 OR jsonPayload.stripe_error_type="rate_limit_error" OR jsonPayload.stripe_error_code="rate_limit")`,
				},
			},
			[
				'Stripe refused a backend call because the account sends too many requests. Payments and plan changes fail until the rate drops.',
				'',
				'Find the caller in the log entry; a loop or a retry storm is the usual cause.',
			],
			{ period: '600s' },
		)

		policy(
			'alert-email-send-failures',
			'Email Sending Failing',
			{
				displayName: 'An email could not be sent',
				conditionMatchedLog: {
					// The two messages the backend's Postmark client logs for
					// every failed send.
					filter: pulumi.interpolate`${backendLogs}
(jsonPayload.msg="email rejected by Postmark" OR jsonPayload.msg="email could not reach Postmark")`,
				},
			},
			[
				'An email could not be sent: Postmark refused it, or the backend could not reach Postmark. A purchase confirmation or notice may not reach the fan.',
				'',
				"Read the log entry (`postmark_error_code`, or `cause` when Postmark was unreachable) and Postmark's activity page.",
			],
			{ period: '600s' },
		)

		this.registerOutputs({})
	}
}
