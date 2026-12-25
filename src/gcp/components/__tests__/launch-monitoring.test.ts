import { readFileSync } from 'node:fs'

import * as pulumi from '@pulumi/pulumi'
import { beforeAll, describe, expect, it } from 'vitest'

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- resource inputs of many shapes
type Inputs = Record<string, any>

// Inputs of every resource the components declare, by resource name.
const resources = new Map<string, Inputs>()

const CHAT = 'projects/liverty-music-prod/notificationChannels/chat'

beforeAll(async () => {
	await pulumi.runtime.setMocks(
		{
			newResource: (args) => {
				resources.set(args.name, args.inputs)
				return {
					id: `${args.name}-id`,
					state: {
						...args.inputs,
						name: args.inputs.name ?? args.name,
						uptimeCheckId: `${args.name}-check`,
						member: `serviceAccount:${args.name}`,
					},
				}
			},
			call: (args) => args.inputs,
		},
		'liverty-music',
		'prod',
		false,
	)

	const shared = {
		projectId: 'liverty-music-prod',
		notificationChannels: [CHAT],
	}
	const { PublicEndpointMonitoring } =
		await import('../public-endpoint-monitoring.js')
	const { WorkloadMonitoring } = await import('../workload-monitoring.js')
	const { PlatformMonitoring } = await import('../platform-monitoring.js')
	const { declareBillingBudget } = await import('../billing-budget.js')
	const gcp = await import('@pulumi/gcp')

	new PublicEndpointMonitoring('public', {
		...shared,
		webHost: 'liverty-music.app',
		apiHost: 'api.liverty-music.app',
		authHost: 'auth.liverty-music.app',
		signinProbe: { clientId: 'signin-probe', clientSecret: 'secret' },
	})
	new WorkloadMonitoring('workload', {
		...shared,
		clusterName: 'autopilot-cluster-osaka',
	})
	new PlatformMonitoring('platform', {
		...shared,
		clusterName: 'autopilot-cluster-osaka',
	})
	declareBillingBudget({
		environment: 'prod',
		project: new gcp.organizations.Project('project', {
			projectId: 'liverty-music-prod',
		}),
		projectId: 'liverty-music-prod',
		billingAccount: 'billing',
		alertEmail: 'billing@example.com',
		amountJpy: '10000',
	})
	// The mocks register resources asynchronously.
	await new Promise((resolve) => setTimeout(resolve, 500))
}, 60_000)

function inputs(name: string): Inputs {
	const found = resources.get(name)
	if (!found) {
		throw new Error(`resource ${name} was not declared`)
	}
	return found
}

// The first condition of an alert policy, after checking that it posts to the
// alert chat.
function condition(name: string): Inputs {
	const policy = inputs(name)
	expect(policy.notificationChannels).toEqual([CHAT])
	return policy.conditions[0]
}

function expectUptimeAlert(key: string, host: string, path: string) {
	const check = inputs(`uptime-${key}`)
	expect(check.monitoredResource.labels.host).toBe(host)
	expect(check.httpCheck).toMatchObject({
		path,
		useSsl: true,
		validateSsl: true,
	})
	expect(check.period).toBe('60s')
	// Every checker region runs it.
	expect(check.selectedRegions).toBeUndefined()

	const threshold = condition(`alert-uptime-${key}`).conditionThreshold
	expect(threshold.filter).toContain(`check_id="uptime-${key}-check"`)
	expect(threshold.aggregations[0].crossSeriesReducer).toBe(
		'REDUCE_COUNT_FALSE',
	)
	// More than 1 failing region, for 5 minutes.
	expect(threshold.comparison).toBe('COMPARISON_GT')
	expect(threshold.thresholdValue).toBe(1)
	expect(threshold.duration).toBe('300s')
}

// The Monitoring API answers 400 to a policy that has a PromQL condition and
// another one, and a preview does not show it.
it('has no other condition in a policy with a PromQL condition', () => {
	const promql = [...resources.entries()].filter(([, found]) =>
		found.conditions?.some?.(
			(condition: Inputs) => condition.conditionPrometheusQueryLanguage,
		),
	)

	expect(promql.length).toBeGreaterThan(0)
	expect(
		promql
			.filter(([, found]) => found.conditions.length > 1)
			.map(([name]) => name),
	).toEqual([])
})

describe('external checks', () => {
	// @spec components/infrastructure/fan/web/global/page-delivery "Top page unreachable"
	it('alerts when the top page fails from 2 or more regions', () => {
		expectUptimeAlert('fan-web', 'liverty-music.app', '/')
	})

	// @spec components/infrastructure/fan/api/server/availability "Unreachable from outside"
	it('alerts when the fan API health call fails from 2 or more regions', () => {
		expectUptimeAlert(
			'fan-api',
			'api.liverty-music.app',
			'/grpc.health.v1.Health/Check',
		)
		expect(inputs('uptime-fan-api').contentMatchers).toEqual([
			{ content: 'SERVING', matcher: 'CONTAINS_STRING' },
		])
	})

	// @spec components/infrastructure/fan/web/global/hosted-login "Login page unreachable"
	it('alerts when the login page fails from 2 or more regions', () => {
		expectUptimeAlert(
			'hosted-login',
			'auth.liverty-music.app',
			'/ui/v2/login/loginname',
		)
	})

	// @spec components/infrastructure/fan/web/global/page-delivery "Certificate close to expiry"
	it('alerts when a certificate expires in fewer than 14 days', () => {
		const threshold = condition(
			'alert-uptime-ssl-expiry',
		).conditionThreshold
		expect(threshold.filter).toContain('time_until_ssl_cert_expires')
		expect(threshold.comparison).toBe('COMPARISON_LT')
		expect(threshold.thresholdValue).toBe(14)
	})

	// @spec components/infrastructure/fan/web/global/hosted-login "Sign-in hangs while healthy"
	it('alerts when no token comes back within 10 s on 3 runs in a row', () => {
		const check = inputs('uptime-signin-probe')
		// The mocks wrap the block that holds the client secret.
		const httpCheck = check.httpCheck.value ?? check.httpCheck
		// It asks for a token, not for a health endpoint.
		expect(httpCheck.path).toBe('/oauth/v2/token')
		expect(httpCheck.requestMethod).toBe('POST')
		expect(Buffer.from(httpCheck.body, 'base64').toString()).toContain(
			'grant_type=client_credentials',
		)
		expect(check.contentMatchers[0].content).toBe('"access_token"')
		expect(check.timeout).toBe('10s')
		expect(check.period).toBe('300s')

		const threshold = condition('alert-signin-probe').conditionThreshold
		expect(threshold.filter).toContain(
			'check_id="uptime-signin-probe-check"',
		)
		expect(threshold.aggregations[0].alignmentPeriod).toBe('300s')
		expect(threshold.duration).toBe('600s')
	})
})

describe('fan API at the load balancer', () => {
	// @spec components/infrastructure/fan/api/server/availability "Server errors rise"
	it('alerts above a 5% 5xx share over 5 minutes with at least 20 requests', () => {
		const { query } = condition(
			'alert-fan-api-5xx-ratio',
		).conditionPrometheusQueryLanguage
		expect(query).toContain('response_code_class="500"')
		expect(query).toContain('> 0.05)')
		expect(query).toContain('>= 20)')
		expect(query).toContain('[5m]')
	})

	// @spec components/infrastructure/fan/api/server/availability "Responses slow down"
	it('alerts when p95 latency is above 3 s over 10 minutes', () => {
		const promql = condition(
			'alert-fan-api-latency',
		).conditionPrometheusQueryLanguage
		const calls = (metric: string) =>
			`sum(increase(logging_googleapis_com:user_${metric}{monitored_resource="l7_lb_rule"}[10m]))`
		expect(promql.query).toBe(
			`(${calls('fan_api_slow_calls')} / ${calls('fan_api_calls')} > 0.05) and (${calls('fan_api_calls')} >= 20)`,
		)
		expect(promql.duration).toBe('0s')
		const all = inputs('log-metric-fan-api-calls').filter
		expect(inputs('log-metric-fan-api-slow-calls').filter).toBe(
			`${all}\nhttpRequest.latency>"3s"`,
		)
	})

	it('measures the calls fans make, not health checks or external lookups', () => {
		const { filter } = inputs('log-metric-fan-api-calls')
		const path = /requestUrl:"([^"]+)"/.exec(filter)?.[1] ?? 'missing'
		const excluded = new RegExp(
			/NOT httpRequest\.requestUrl=~"([^"]+)"/.exec(filter)?.[1] ??
				'missing',
		)
		const measured = (url: string) =>
			url.includes(path) && !excluded.test(url)
		const api = 'https://api.liverty-music.app'
		expect(
			measured(
				`${api}/liverty_music.rpc.concert.v1.ConcertService/ListFollowed`,
			),
		).toBe(true)
		expect(
			measured(
				`${api}/liverty_music.rpc.artist.v1.ArtistService/ListTop`,
			),
		).toBe(true)
		expect(measured(`${api}/grpc.health.v1.Health/Check`)).toBe(false)
		expect(
			measured(`${api}/liverty_music.rpc.artist.v1.ArtistService/Search`),
		).toBe(false)
		expect(
			measured(
				`${api}/liverty_music.rpc.artist.v1.ArtistService/ListSimilar`,
			),
		).toBe(false)
		expect(filter).toContain('httpRequest.requestMethod!="OPTIONS"')
	})

	it('selects the live fan API backend, not the candidate or webhook one', () => {
		const { query } = condition(
			'alert-fan-api-5xx-ratio',
		).conditionPrometheusQueryLanguage
		const pattern = new RegExp(
			`^${/backend_target_name=~"([^"]+)"/.exec(query)?.[1]}$`,
		)
		expect('gkegw1-rgzb-backend-fan-api-svc-80-a33q0lflmx33').toMatch(
			pattern,
		)
		expect(
			'gkegw1-rgzb-backend-fan-api-candidate-svc-80-tvxrt2r6q36z',
		).not.toMatch(pattern)
		expect(
			'gkegw1-rgzb-backend-fan-api-webhook-svc-9090-545r8vum1b2g',
		).not.toMatch(pattern)
	})
})

describe('backend workloads', () => {
	// @spec components/infrastructure/backend/process/failure-alerts "Killed for memory"
	it('alerts at once on an OOM kill, restarted or not', () => {
		const promql = condition(
			'alert-backend-oom-killed',
		).conditionPrometheusQueryLanguage
		expect(promql.query).toContain(
			'kube_pod_container_status_last_terminated_reason{cluster="autopilot-cluster-osaka",reason="OOMKilled"}',
		)
		expect(promql.query).toContain(
			'kube_pod_container_status_terminated_reason{cluster="autopilot-cluster-osaka",reason="OOMKilled"}',
		)
		// The `pod` label names the workload.
		expect(promql.query).toContain('max by (pod, container)')
		expect(promql.duration).toBe('0s')
	})

	it('scrapes kube-state-metrics so `pod` still names the workload', () => {
		const manifest = readFileSync(
			'k8s/namespaces/kube-state-metrics/base/podmonitoring.yaml',
			'utf8',
		)
		// The default target labels would replace the series' own `pod` and
		// `container` with those of kube-state-metrics.
		expect(manifest).toMatch(/targetLabels:\s+metadata: \[\]/)
	})

	// @spec components/infrastructure/backend/process/failure-alerts "Short of instances"
	// @spec components/infrastructure/fan/api/server/availability "Below its instance count"
	it('alerts when ready replicas stay below the desired count for 10 minutes', () => {
		const promql = condition(
			'alert-backend-replicas-short',
		).conditionPrometheusQueryLanguage
		expect(promql.query).toBe(
			'kube_deployment_status_replicas_available{cluster="autopilot-cluster-osaka"} < kube_deployment_spec_replicas{cluster="autopilot-cluster-osaka"}',
		)
		expect(promql.duration).toBe('600s')
	})

	it('alerts when the metrics behind those two alerts stop', () => {
		const promql = condition(
			'alert-backend-workload-metrics-absent',
		).conditionPrometheusQueryLanguage
		expect(promql.query).toContain('absent(kube_deployment_spec_replicas')
	})
})

describe('platform limits', () => {
	it.each([
		// The sustained share of the db-f1-micro tier.
		['alert-cloudsql-cpu', 'database/cpu/utilization', 0.2, '1800s'],
		['alert-cloudsql-memory', 'database/memory/components', 85, '900s'],
		['alert-cloudsql-disk', 'database/disk/utilization', 0.8, '0s'],
	])('%s', (name, metric, value, duration) => {
		const threshold = condition(name).conditionThreshold
		expect(threshold.filter).toContain(metric)
		expect(threshold.filter).toContain(
			'database_id="liverty-music-prod:postgres-osaka"',
		)
		expect(threshold.comparison).toBe('COMPARISON_GT')
		expect(threshold.thresholdValue).toBe(value)
		expect(threshold.duration).toBe(duration)
	})

	it('alerts when statements over 1 s keep coming for 30 minutes', () => {
		const { filter } = inputs('log-metric-cloudsql-slow-statements')
		expect(filter).toContain(
			'resource.labels.database_id="liverty-music-prod:postgres-osaka"',
		)
		expect(filter).toContain('textPayload:"LOG:  duration: "')
		const promql = condition(
			'alert-cloudsql-slow-statements',
		).conditionPrometheusQueryLanguage
		expect(promql.query).toBe(
			'sum(increase(logging_googleapis_com:user_cloudsql_slow_statements{monitored_resource="cloudsql_database"}[15m])) > 3',
		)
		expect(promql.duration).toBe('1800s')
	})

	it('alerts above 750 search queries in 24 hours', () => {
		expect(inputs('log-metric-gemini-search-queries').valueExtractor).toBe(
			'EXTRACT(jsonPayload.web_search_queries)',
		)
		const { query } = condition(
			'alert-gemini-search-queries',
		).conditionPrometheusQueryLanguage
		expect(query).toContain('user_gemini_search_queries_sum')
		expect(query).toContain('[24h])) > 750')
	})

	it('alerts on any Stripe rate-limit refusal, once per 10 minutes', () => {
		const log = condition('alert-stripe-rate-limit').conditionMatchedLog
		expect(log.filter).toContain('jsonPayload.stripe_http_status=429')
		expect(
			inputs('alert-stripe-rate-limit').alertStrategy
				.notificationRateLimit.period,
		).toBe('600s')
	})

	it('alerts on a single email that could not be sent', () => {
		const log = condition('alert-email-send-failures').conditionMatchedLog
		expect(log.filter).toContain(
			'jsonPayload.msg="email rejected by Postmark"',
		)
		expect(log.filter).toContain(
			'jsonPayload.msg="email could not reach Postmark"',
		)
		expect(
			inputs('alert-email-send-failures').alertStrategy
				.notificationRateLimit.period,
		).toBe('600s')
	})
})

describe('billing budget', () => {
	it('warns on the forecast as well as on spend', () => {
		expect(inputs('cost-budget').thresholdRules).toEqual([
			{ thresholdPercent: 0.5 },
			{ thresholdPercent: 0.9 },
			{ thresholdPercent: 1 },
			{ thresholdPercent: 1, spendBasis: 'FORECASTED_SPEND' },
		])
	})

	it('notifies by email, without a Pub/Sub topic', () => {
		// A topic needs Google's budget account as publisher, which the
		// organization's domain restricted sharing refuses.
		const rule = inputs('cost-budget').allUpdatesRule
		expect(rule.monitoringNotificationChannels).toEqual([
			'billing-alert-email',
		])
		expect(rule.pubsubTopic).toBeUndefined()
		expect(rule.disableDefaultIamRecipients).toBe(false)
	})
})
