import * as gcp from '@pulumi/gcp'
import * as pulumi from '@pulumi/pulumi'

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

		database(
			'alert-cloudsql-cpu',
			'Cloud SQL CPU High',
			'metric.type="cloudsql.googleapis.com/database/cpu/utilization"',
			0.8,
			'900s',
			[
				'`postgres-osaka` has used more than 80% of its CPU for 15 minutes. It is a shared-core instance: sustained load slows every request.',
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

		const emailFailures = new gcp.logging.Metric(
			'log-metric-email-send-failures',
			{
				project: projectId,
				name: 'email_send_failures',
				description:
					'Emails the backend could not send: refused by Postmark, or Postmark unreachable.',
				filter: pulumi.interpolate`${backendLogs}
(jsonPayload.msg="email rejected by Postmark" OR (severity>=ERROR AND SEARCH("email cannot be sent")))`,
				metricDescriptor: {
					metricKind: 'DELTA',
					valueType: 'INT64',
					unit: '1',
				},
			},
			childOpts,
		)
		policy(
			'alert-email-send-failures',
			'Email Sending Failing',
			{
				displayName: 'More than 5 send failures in 10 minutes',
				conditionThreshold: {
					filter: pulumi.interpolate`metric.type="logging.googleapis.com/user/${emailFailures.name}" AND resource.type="k8s_container"`,
					aggregations: [
						{
							alignmentPeriod: '600s',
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
			[
				'More than 5 emails could not be sent in 10 minutes. Purchase confirmations and notices do not reach fans.',
				'',
				"Read the `email rejected by Postmark` lines (`postmark_error_code`) and Postmark's activity page.",
			],
		)

		this.registerOutputs({})
	}
}
