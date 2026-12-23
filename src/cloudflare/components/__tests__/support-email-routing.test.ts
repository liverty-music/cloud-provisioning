import * as pulumi from '@pulumi/pulumi'
import { beforeAll, describe, expect, it } from 'vitest'

import { SupportEmailRouting } from '../support-email-routing.js'

const resources: pulumi.runtime.MockResourceArgs[] = []

function inputsOf(type: string): Record<string, unknown> {
	const found = resources.filter((r) => r.type === type)
	expect(found, type).toHaveLength(1)
	return found[0].inputs
}

/** Unwraps the envelope the mock monitor puts around a secret value. */
function plain(value: unknown): unknown {
	return value !== null && typeof value === 'object' && 'value' in value
		? (value as { value: unknown }).value
		: value
}

describe('SupportEmailRouting', () => {
	beforeAll(async () => {
		await pulumi.runtime.setMocks(
			{
				newResource: (args) => {
					resources.push(args)
					return { id: `${args.name}-id`, state: args.inputs }
				},
				call: (args) =>
					args.token === 'cloudflare:index/getZone:getZone'
						? { ...args.inputs, account: { id: 'account-1' } }
						: args.inputs,
			},
			'liverty-music',
			'prod',
			false,
		)

		const component = new SupportEmailRouting('support-email', {
			cloudflareConfig: { apiToken: 'token', zoneId: 'zone-1' },
			domain: 'liverty-music.app',
			forwardTo: pulumi.secret('owner@example.com'),
		})
		await new Promise<void>((resolve) =>
			component.urn.apply(() => resolve()),
		)
		// Child registrations settle after the component's own URN.
		await new Promise((resolve) => setTimeout(resolve, 100))
	})

	it('turns Email Routing on for the zone, which adds the MX and SPF records', () => {
		const inputs = inputsOf(
			'cloudflare:index/emailRoutingDns:EmailRoutingDns',
		)
		expect(inputs.zoneId).toBe('zone-1')
		// Cloudflare takes only a subdomain here: the zone's own domain is
		// refused with 422.
		expect(inputs.name).toBeUndefined()
	})

	it('registers the destination on the account of the zone', () => {
		const inputs = inputsOf(
			'cloudflare:index/emailRoutingAddress:EmailRoutingAddress',
		)
		expect(inputs.accountId).toBe('account-1')
		expect(plain(inputs.email)).toBe('owner@example.com')
	})

	it('forwards the support address to the destination', () => {
		const inputs = inputsOf(
			'cloudflare:index/emailRoutingRule:EmailRoutingRule',
		)
		expect(inputs.enabled).toBe(true)
		expect(inputs.matchers).toEqual([
			{
				type: 'literal',
				field: 'to',
				value: 'support@liverty-music.app',
			},
		])
		expect(JSON.stringify(inputs.actions)).toContain('"forward"')
		expect(JSON.stringify(inputs.actions)).toContain('owner@example.com')
	})

	it('publishes a DMARC policy', () => {
		expect(inputsOf('cloudflare:index/dnsRecord:DnsRecord')).toMatchObject({
			name: '_dmarc.liverty-music.app',
			type: 'TXT',
			content: '"v=DMARC1; p=none"',
		})
	})
})
