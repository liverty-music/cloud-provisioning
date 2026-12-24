import * as gcp from '@pulumi/gcp'
import * as pulumi from '@pulumi/pulumi'

/** Client credentials of the Zitadel machine user the sign-in probe uses. */
export interface SigninProbeCredentials {
	clientId: pulumi.Input<string>
	clientSecret: pulumi.Input<string>
}

export interface PublicEndpointMonitoringArgs {
	projectId: pulumi.Input<string>
	notificationChannels: pulumi.Input<string>[]
	/** Hostname of the fan web app, e.g. `liverty-music.app`. */
	webHost: string
	/** Hostname of the fan API, e.g. `api.liverty-music.app`. */
	apiHost: string
	/** Hostname of the sign-in service, e.g. `auth.liverty-music.app`. */
	authHost: string
	signinProbe: SigninProbeCredentials
}

/**
 * Selects the backend service the Gateway generates for `fan-api-svc`. The
 * trailing `-80-` keeps out `fan-api-candidate-svc` and the webhook service.
 */
const FAN_API_BACKEND = 'gkegw1-[a-z0-9]+-backend-fan-api-svc-80-.+'

/**
 * PublicEndpointMonitoring watches production the way a fan reaches it: from
 * outside, through the load balancer (OpenSpec
 * `prepare-production-for-public-launch`, design decision 5).
 *
 * - An uptime check each for the fan web app, the fan API and the hosted login
 *   page, and one policy on the certificates those checks see.
 * - A sign-in probe: a client-credentials token request. Zitadel can stop
 *   issuing tokens while `/debug/healthz` stays 200 (zitadel/zitadel#10103),
 *   which no page load shows.
 * - The fan API's 5xx share at the load balancer, and the p95 latency of the
 *   calls fans make.
 */
export class PublicEndpointMonitoring extends pulumi.ComponentResource {
	constructor(
		name: string,
		args: PublicEndpointMonitoringArgs,
		opts?: pulumi.ComponentResourceOptions,
	) {
		super('gcp:liverty-music:PublicEndpointMonitoring', name, {}, opts)

		const { projectId, notificationChannels } = args
		const childOpts = { parent: this }

		const uptimeUrl = (host: string) => ({
			type: 'uptime_url',
			labels: { project_id: projectId, host },
		})

		const policy = (
			resourceName: string,
			displayName: string,
			condition: gcp.types.input.monitoring.AlertPolicyCondition,
			doc: string[],
		) =>
			new gcp.monitoring.AlertPolicy(
				resourceName,
				{
					project: projectId,
					displayName,
					combiner: 'OR',
					conditions: [condition],
					alertStrategy: { autoClose: '3600s' },
					notificationChannels,
					documentation: {
						content: [`## ${displayName}`, '', ...doc].join('\n'),
						mimeType: 'text/markdown',
					},
				},
				childOpts,
			)

		// Fails when 2 or more checker regions fail, so that one region's
		// network trouble does not page.
		const failingFromTwoRegions = (
			check: gcp.monitoring.UptimeCheckConfig,
			alignmentPeriod: string,
			duration: string,
		): gcp.types.input.monitoring.AlertPolicyCondition => ({
			displayName: 'Check failing from 2 or more regions',
			conditionThreshold: {
				filter: pulumi.interpolate`metric.type="monitoring.googleapis.com/uptime_check/check_passed" AND resource.type="uptime_url" AND metric.labels.check_id="${check.uptimeCheckId}"`,
				aggregations: [
					{
						alignmentPeriod,
						perSeriesAligner: 'ALIGN_NEXT_OLDER',
						crossSeriesReducer: 'REDUCE_COUNT_FALSE',
						groupByFields: ['resource.label.host'],
					},
				],
				comparison: 'COMPARISON_GT',
				thresholdValue: 1,
				duration,
				trigger: { count: 1 },
			},
		})

		const pages = [
			{
				key: 'fan-web',
				label: 'Fan Web',
				host: args.webHost,
				httpCheck: { path: '/' },
			},
			{
				key: 'fan-api',
				label: 'Fan API',
				host: args.apiHost,
				// The gRPC health service, called over Connect: it answers
				// `{"status":"SERVING"}` without authentication.
				httpCheck: {
					path: '/grpc.health.v1.Health/Check',
					requestMethod: 'POST',
					contentType: 'USER_PROVIDED',
					customContentType: 'application/json',
					body: Buffer.from('{}').toString('base64'),
				},
				contentMatchers: [
					{ content: 'SERVING', matcher: 'CONTAINS_STRING' },
				],
			},
			{
				key: 'hosted-login',
				label: 'Hosted Login',
				host: args.authHost,
				httpCheck: { path: '/ui/v2/login/loginname' },
			},
		]

		for (const page of pages) {
			// No `selectedRegions`: every checker region runs the check.
			const check = new gcp.monitoring.UptimeCheckConfig(
				`uptime-${page.key}`,
				{
					project: projectId,
					displayName: `${page.label} uptime`,
					period: '60s',
					timeout: '10s',
					httpCheck: {
						...page.httpCheck,
						port: 443,
						useSsl: true,
						validateSsl: true,
					},
					contentMatchers: page.contentMatchers,
					monitoredResource: uptimeUrl(page.host),
				},
				childOpts,
			)
			policy(
				`alert-uptime-${page.key}`,
				`${page.label} Unreachable`,
				failingFromTwoRegions(check, '60s', '300s'),
				[
					`\`https://${page.host}${page.httpCheck.path}\` has failed external checks from 2 or more regions for 5 minutes. Fans cannot use it.`,
					'',
					'1. Open the URL, then the check in Monitoring > Uptime checks for the failing regions and the error.',
					'2. Check the Pods and the Gateway (docs/runbooks/prod-cluster-credentials.md).',
				],
			)
		}

		policy(
			'alert-uptime-ssl-expiry',
			'Certificate Close to Expiry',
			{
				displayName: 'A certificate expires in fewer than 14 days',
				conditionThreshold: {
					filter: 'metric.type="monitoring.googleapis.com/uptime_check/time_until_ssl_cert_expires" AND resource.type="uptime_url"',
					aggregations: [
						{
							alignmentPeriod: '1200s',
							perSeriesAligner: 'ALIGN_NEXT_OLDER',
							crossSeriesReducer: 'REDUCE_MIN',
							groupByFields: ['resource.label.host'],
						},
					],
					comparison: 'COMPARISON_LT',
					thresholdValue: 14,
					duration: '0s',
					trigger: { count: 1 },
				},
			},
			[
				'The certificate served for the host in the alert expires in fewer than 14 days. Google-managed certificates renew about a month ahead, so renewal has failed.',
				'',
				'Check the certificate in Certificate Manager (`gcloud certificate-manager certificates list`) and its DNS authorization.',
			],
		)

		// An uptime check runs the probe: it can send the POST, authenticate,
		// look for a token in the answer and give up after 10 s, so no function
		// has to be built and deployed for it.
		const signinCheck = new gcp.monitoring.UptimeCheckConfig(
			'uptime-signin-probe',
			{
				project: projectId,
				displayName: 'Sign-in token probe',
				period: '300s',
				timeout: '10s',
				httpCheck: {
					path: '/oauth/v2/token',
					port: 443,
					useSsl: true,
					validateSsl: true,
					requestMethod: 'POST',
					contentType: 'URL_ENCODED',
					body: Buffer.from(
						'grant_type=client_credentials&scope=openid',
					).toString('base64'),
					authInfo: {
						username: args.signinProbe.clientId,
						password: pulumi.secret(args.signinProbe.clientSecret),
					},
				},
				contentMatchers: [
					{ content: '"access_token"', matcher: 'CONTAINS_STRING' },
				],
				monitoredResource: uptimeUrl(args.authHost),
			},
			childOpts,
		)
		policy(
			'alert-signin-probe',
			'Sign-in Probe Failing',
			// Runs every 5 minutes: failing for 10 minutes is 3 runs in a row.
			failingFromTwoRegions(signinCheck, '300s', '600s'),
			[
				'The sign-in service did not issue a token within 10 seconds on 3 runs in a row. Fans cannot sign in, even if the login page loads and the Pods report healthy.',
				'',
				'Follow docs/runbooks/zitadel-hang.md.',
			],
		)

		const requests = (extra: string) =>
			`sum(increase(loadbalancing_googleapis_com:https_request_count{monitored_resource="https_lb_rule",backend_target_name=~"${FAN_API_BACKEND}"${extra}}[5m]))`

		policy(
			'alert-fan-api-5xx-ratio',
			'Fan API Server Errors',
			{
				displayName: '5xx share above 5% over 5 minutes',
				conditionPrometheusQueryLanguage: {
					// The second clause keeps one failure among a handful of
					// requests from paging.
					query: `(${requests(',response_code_class="500"')} / ${requests('')} > 0.05) and (${requests('')} >= 20)`,
					duration: '0s',
					evaluationInterval: '60s',
				},
			},
			[
				'More than 5% of the fan API requests at the load balancer ended in a 5xx response over the last 5 minutes (with at least 20 requests).',
				'',
				'Read the load balancer log for `resource.type="http_load_balancer" AND httpRequest.status>=500`, then the fan-api ERROR logs.',
			],
		)

		// The load balancer's own latency metric has no label for the path (every
		// request has `matched_url_path_rule="/"`), and the uptime checks are
		// most of its requests. Its access log, which records every request
		// (`sampleRate` in the fan-api GCPBackendPolicy), has the path. Counted
		// are the calls to the app's own services, so neither health checks, nor
		// CORS preflights, nor scanners. `ArtistService/Search` and
		// `ListSimilar` are left out because on a cache miss they wait for
		// another company's API: they made 74 of the 77 calls over 3 s that were
		// not in the slow night of 2026-12-23 (30 days to 2026-12-24).
		const fanCalls = pulumi.interpolate`resource.type="http_load_balancer"
resource.labels.project_id="${projectId}"
log_id("requests")
resource.labels.backend_service_name=~"^${FAN_API_BACKEND}"
httpRequest.requestUrl:"/liverty_music.rpc."
httpRequest.requestMethod!="OPTIONS"
NOT httpRequest.requestUrl=~"[.]ArtistService/(Search|ListSimilar)$"`
		const callCount = (
			resourceName: string,
			metricName: string,
			description: string,
			filter: pulumi.Input<string>,
		) =>
			new gcp.logging.Metric(
				resourceName,
				{
					project: projectId,
					name: metricName,
					description,
					filter,
					metricDescriptor: {
						metricKind: 'DELTA',
						valueType: 'INT64',
						unit: '1',
					},
				},
				childOpts,
			)
		const allCalls = callCount(
			'log-metric-fan-api-calls',
			'fan_api_calls',
			'Fan API calls at the load balancer, without the methods that wait for an external API.',
			fanCalls,
		)
		const slowCalls = callCount(
			'log-metric-fan-api-slow-calls',
			'fan_api_slow_calls',
			'The calls of fan_api_calls that took longer than 3 s.',
			pulumi.interpolate`${fanCalls}
httpRequest.latency>"3s"`,
		)
		// Logging writes a metric on `http_load_balancer` entries to the resource
		// `l7_lb_rule` (`monitoredResourceTypes` of its metric descriptor).
		// Monitoring refuses a policy that names another resource.
		const callsIn10Minutes = (metric: gcp.logging.Metric) =>
			pulumi.interpolate`sum(increase(logging_googleapis_com:user_${metric.name}{monitored_resource="l7_lb_rule"}[10m]))`

		policy(
			'alert-fan-api-latency',
			'Fan API Slow Responses',
			{
				displayName: 'p95 latency above 3 s over 10 minutes',
				conditionPrometheusQueryLanguage: {
					// p95 is above 3 s exactly when more than 5% of the calls took
					// longer than 3 s. The second clause keeps one slow call among
					// a handful from paging.
					query: pulumi.interpolate`(${callsIn10Minutes(slowCalls)} / ${callsIn10Minutes(allCalls)} > 0.05) and (${callsIn10Minutes(allCalls)} >= 20)`,
					duration: '0s',
					evaluationInterval: '60s',
					disableMetricValidation: true,
				},
			},
			[
				'The 95th percentile of the fan API response time at the load balancer was above 3 seconds over the last 10 minutes (with at least 20 calls). Health checks, `ArtistService/Search` and `ArtistService/ListSimilar` are not counted.',
				'',
				'1. If `Cloud SQL Slow Statements` is open too, start there. It needs 30 minutes, so also look at the database log yourself.',
				'2. Find the slow calls: `resource.type="http_load_balancer" AND httpRequest.requestUrl:"/liverty_music.rpc." AND httpRequest.latency>"3s"` in Logs Explorer, then their traces.',
			],
		)

		this.registerOutputs({})
	}
}
