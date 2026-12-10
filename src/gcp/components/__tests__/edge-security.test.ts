import * as pulumi from '@pulumi/pulumi'
import { beforeAll, describe, expect, it } from 'vitest'

// biome-ignore lint/suspicious/noExplicitAny: resource inputs of many shapes
type Inputs = Record<string, any>

const resources = new Map<string, Inputs>()

const CHAT = 'projects/liverty-music-prod/notificationChannels/chat'

beforeAll(async () => {
	await pulumi.runtime.setMocks(
		{
			newResource: (args) => {
				resources.set(args.name, args.inputs)
				return { id: `${args.name}-id`, state: args.inputs }
			},
			call: (args) => args.inputs,
		},
		'liverty-music',
		'prod',
		false,
	)

	const { EdgeSecurity } = await import('../edge-security.js')
	new EdgeSecurity('edge', {
		projectId: 'liverty-music-prod',
		notificationChannels: [CHAT],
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

function rule(priority: number): Inputs {
	return inputs('security-policy-fan-api').rules.find(
		(r: Inputs) => r.priority === priority,
	)
}

const wafPriorities = [1000, 1001, 1002, 1003, 1004]

describe('Cloud Armor policy of the fan API', () => {
	// @spec components/infrastructure/fan/api/server/rate-limiting "Over the limit while observing"
	it('observes a per-address limit and counts only the requests over it', () => {
		expect(rule(2000)).toMatchObject({
			preview: true,
			action: 'throttle',
			rateLimitOptions: {
				enforceOnKey: 'IP',
				conformAction: 'allow',
				exceedAction: 'deny(429)',
				rateLimitThreshold: { intervalSec: 60 },
			},
		})
		expect(inputs('log-metric-edge-rule-rate-limit').filter).toContain(
			'jsonPayload.previewSecurityPolicy.rateLimitAction.outcome="RATE_LIMIT_THRESHOLD_EXCEED"',
		)
	})

	// @spec components/infrastructure/fan/api/server/rate-limiting "Normal use"
	it('allows a request below the limit that matches no attack pattern', () => {
		expect(rule(2000).rateLimitOptions.conformAction).toBe('allow')
		expect(rule(2147483647).action).toBe('allow')
	})

	// @spec components/infrastructure/fan/api/server/rate-limiting "Attack pattern while observing"
	it('observes the five preconfigured WAF rules', () => {
		expect(wafPriorities.map((p) => rule(p).match.expr.expression)).toEqual(
			['sqli', 'xss', 'lfi', 'rfi', 'rce'].map(
				(key) =>
					`evaluatePreconfiguredWaf('${key}-v33-stable', {'sensitivity': 1})`,
			),
		)
		for (const priority of wafPriorities) {
			expect(rule(priority)).toMatchObject({
				preview: true,
				action: 'deny(403)',
			})
		}
		expect(inputs('log-metric-edge-rule-sqli').filter).toContain(
			'jsonPayload.previewSecurityPolicy.priority=1000',
		)
	})

	// The load balancer logs only the first preview rule a request matches.
	it('evaluates the rate limit after the WAF rules', () => {
		expect(rule(2000).priority).toBeGreaterThan(Math.max(...wafPriorities))
	})

	// @spec components/infrastructure/fan/api/server/rate-limiting "Burst of matches"
	it.each(['sqli', 'xss', 'lfi', 'rfi', 'rce', 'rate-limit'])(
		'alerts the chat when the %s rule matches more than its threshold',
		(key) => {
			const metric = inputs(`log-metric-edge-rule-${key}`)
			const policy = inputs(`alert-edge-rule-${key}`)

			expect(policy.notificationChannels).toEqual([CHAT])
			expect(policy.displayName).toContain('(observing)')
			// The query in the alert finds the same requests the metric counts.
			expect(policy.documentation.content).toContain(
				metric.filter.slice(metric.filter.indexOf('jsonPayload')),
			)
			expect(
				policy.conditions[0].conditionPrometheusQueryLanguage.query,
			).toMatch(
				new RegExp(
					`^sum\\(increase\\(logging_googleapis_com:user_${metric.name}\\[5m\\]\\)\\) > \\d+$`,
				),
			)
		},
	)
})
