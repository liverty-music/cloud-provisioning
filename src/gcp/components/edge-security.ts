import * as gcp from '@pulumi/gcp'
import * as pulumi from '@pulumi/pulumi'

export interface EdgeSecurityArgs {
	projectId: pulumi.Input<string>
	notificationChannels: pulumi.Input<string>[]
}

/** fan-api's GCPBackendPolicy attaches the policy by this name. */
export const fanApiSecurityPolicyName = 'fan-api-edge'

interface EdgeRule {
	// Short name, used in resource and metric names.
	key: string
	title: string
	priority: number
	// While true the load balancer only logs what the rule would have refused.
	preview: boolean
	// Matches within 5 minutes above which an admin is alerted. Provisional:
	// set from the matches seen while the rules are in preview.
	alertThreshold: number
}

const wafRule = (
	key: string,
	title: string,
	priority: number,
): EdgeRule & { ruleSet: string } => ({
	key,
	title,
	priority,
	preview: true,
	alertThreshold: 20,
	ruleSet: `${key}-v33-stable`,
})

const wafRules = [
	wafRule('sqli', 'SQL injection', 1000),
	wafRule('xss', 'Cross-site scripting', 1001),
	wafRule('lfi', 'Local file inclusion', 1002),
	wafRule('rfi', 'Remote file inclusion', 1003),
	wafRule('rce', 'Remote code execution', 1004),
]

// Evaluated after the WAF rules. In preview the load balancer logs only the
// first preview rule a request matches, and this rule matches every request, so
// a lower number would hide every WAF match.
const rateLimit: EdgeRule & { requestsPerMinute: number } = {
	key: 'rate-limit',
	title: 'Requests per address',
	priority: 2000,
	preview: true,
	alertThreshold: 50,
	// Provisional, set from the traffic seen while the rule is in preview.
	requestsPerMinute: 600,
}

/**
 * EdgeSecurity is the Cloud Armor policy in front of the fan API: a limit per
 * client address and Google's preconfigured WAF rules, with one alert per rule
 * (OpenSpec `fan/api/server/rate-limiting`).
 *
 * Cloud Armor's metrics have no label for the rule, so each rule's matches are
 * counted from the load balancer access log, which fan-api's GCPBackendPolicy
 * turns on.
 */
export class EdgeSecurity extends pulumi.ComponentResource {
	constructor(
		name: string,
		args: EdgeSecurityArgs,
		opts?: pulumi.ComponentResourceOptions,
	) {
		super('gcp:liverty-music:EdgeSecurity', name, {}, opts)

		const { projectId, notificationChannels } = args
		const everyAddress = {
			versionedExpr: 'SRC_IPS_V1',
			config: { srcIpRanges: ['*'] },
		}

		new gcp.compute.SecurityPolicy(
			'security-policy-fan-api',
			{
				project: projectId,
				name: fanApiSecurityPolicyName,
				description: 'Edge limit and WAF rules in front of the fan API',
				rules: [
					...wafRules.map((rule) => ({
						priority: rule.priority,
						description: rule.title,
						preview: rule.preview,
						action: 'deny(403)',
						match: {
							expr: {
								expression: `evaluatePreconfiguredWaf('${rule.ruleSet}', {'sensitivity': 1})`,
							},
						},
					})),
					{
						priority: rateLimit.priority,
						description: rateLimit.title,
						preview: rateLimit.preview,
						action: 'throttle',
						match: everyAddress,
						rateLimitOptions: {
							enforceOnKey: 'IP',
							conformAction: 'allow',
							exceedAction: 'deny(429)',
							rateLimitThreshold: {
								count: rateLimit.requestsPerMinute,
								intervalSec: 60,
							},
						},
					},
					// Every policy needs a default rule.
					{
						priority: 2147483647,
						description: 'Allow everything else',
						action: 'allow',
						match: everyAddress,
					},
				],
			},
			{ parent: this },
		)

		for (const rule of [...wafRules, rateLimit]) {
			const field = rule.preview
				? 'previewSecurityPolicy'
				: 'enforcedSecurityPolicy'
			// The throttle rule matches every request; only those over the limit
			// count. An enforced WAF rule logs under the same field whether it
			// refused or not, so the refusal is asked for.
			const matched =
				rule.key === rateLimit.key
					? [
							`jsonPayload.${field}.rateLimitAction.outcome="RATE_LIMIT_THRESHOLD_EXCEED"`,
						]
					: rule.preview
						? []
						: [`jsonPayload.${field}.outcome="DENY"`]
			const metricName = `edge_rule_${rule.key.replace('-', '_')}_matches`

			const metric = new gcp.logging.Metric(
				`log-metric-edge-rule-${rule.key}`,
				{
					project: projectId,
					name: metricName,
					description: `fan API requests matched by the edge rule "${rule.title}"`,
					filter: [
						'resource.type="http_load_balancer"',
						`jsonPayload.${field}.name="${fanApiSecurityPolicyName}"`,
						`jsonPayload.${field}.priority=${rule.priority}`,
						...matched,
					].join('\n'),
					metricDescriptor: {
						metricKind: 'DELTA',
						valueType: 'INT64',
						unit: '1',
					},
				},
				{ parent: this },
			)

			const mode = rule.preview ? 'observing' : 'enforcing'
			const displayName = `Edge Rule Matches: ${rule.title} (${mode})`
			new gcp.monitoring.AlertPolicy(
				`alert-edge-rule-${rule.key}`,
				{
					project: projectId,
					displayName,
					combiner: 'OR',
					conditions: [
						{
							displayName: `More than ${rule.alertThreshold} matches in 5 minutes`,
							conditionPrometheusQueryLanguage: {
								query: `sum(increase(logging_googleapis_com:user_${metricName}[5m])) > ${rule.alertThreshold}`,
								duration: '0s',
								evaluationInterval: '60s',
								// The metric has no data until a request matches.
								disableMetricValidation: true,
							},
						},
					],
					alertStrategy: { autoClose: '3600s' },
					notificationChannels,
					documentation: {
						content: [
							`## ${displayName}`,
							'',
							rule.preview
								? `The edge rule "${rule.title}" matched more fan API requests than usual. It is only observing: every request was served.`
								: `The edge rule "${rule.title}" refused more fan API requests than usual.`,
							'',
							'Read the matched requests in Logs Explorer:',
							'',
							'```',
							`resource.type="http_load_balancer"`,
							`jsonPayload.${field}.name="${fanApiSecurityPolicyName}"`,
							`jsonPayload.${field}.priority=${rule.priority}`,
							...matched,
							'```',
						].join('\n'),
						mimeType: 'text/markdown',
					},
				},
				{ parent: this, dependsOn: [metric] },
			)
		}

		this.registerOutputs({})
	}
}
