import * as pulumi from '@pulumi/pulumi'
import { beforeAll, describe, expect, it } from 'vitest'
import { stripeKeyMode } from '../key-mode.js'
import { StripeResources } from '../resources.js'
import { stripeWebhookEvents } from '../webhook-events.js'

const inputs = new Map<string, Record<string, unknown>>()
const options = new Map<string, pulumi.ResourceOptions>()

const defaultConfigurationId = 'pmc_default'

/** What Stripe returns beyond the inputs, for the outputs the program reads. */
const stripeOutputs: Record<string, Record<string, unknown>> = {
	'stripe:index/paymentMethodDomain:PaymentMethodDomain': {
		applePay: { status: 'active' },
		googlePay: { status: 'active' },
	},
	'stripe:index/paymentMethodConfiguration:PaymentMethodConfiguration': {
		applePay: { available: true },
		googlePay: { available: true },
	},
}

/** The Stripe resources of one declaration, by logical name. */
async function declare(
	prefix: string,
	args: ConstructorParameters<typeof StripeResources>[1],
): Promise<Map<string, pulumi.CustomResourceOptions>> {
	const declared = new Map<string, pulumi.CustomResourceOptions>()
	const component = new StripeResources(prefix, args, {
		transformations: [
			({ type, name, opts }) => {
				if (type.startsWith('stripe:')) {
					declared.set(name, opts as pulumi.CustomResourceOptions)
				}
				return undefined
			},
		],
	})
	await new Promise<void>((resolve) => component.urn.apply(() => resolve()))
	// Child registrations settle after the component's own URN.
	await new Promise((resolve) => setTimeout(resolve, 100))
	for (const [name, opts] of declared) options.set(name, opts)
	return declared
}

function value<T>(input: T | pulumi.Input<T>): Promise<T> {
	return new Promise((resolve) => {
		pulumi.output(input).apply((v) => resolve(v as T))
	})
}

const everyName = [
	'stripe-webhook-endpoint',
	'stripe-payment-method-domain-fan-web',
	'stripe-wallet-payment-methods',
	'stripe-follow-plan-product',
	'stripe-follow-plan-hall-price',
	'stripe-follow-plan-arena-price',
	'stripe-follow-plan-billing-portal',
]

describe('StripeResources in prod', () => {
	let prod: Map<string, pulumi.CustomResourceOptions>

	beforeAll(async () => {
		await pulumi.runtime.setMocks(
			{
				newResource: (args) => {
					inputs.set(args.name, args.inputs)
					return {
						id: `${args.name}-id`,
						state: { ...args.inputs, ...stripeOutputs[args.type] },
					}
				},
				call: (args) => args.inputs,
			},
			'liverty-music',
			'prod',
			false,
		)
		prod = await declare('stripe', {
			env: 'prod',
			secretKey: pulumi.secret('sk_test_secret'),
			webhookAdminKey: pulumi.secret('rk_test_webhook'),
			defaultPaymentMethodConfigurationId: defaultConfigurationId,
		})
	})

	it('declares the seven resources', () => {
		expect([...prod.keys()].sort()).toEqual([...everyName].sort())
	})

	it('leaves every object at Stripe when its resource is removed or replaced', () => {
		for (const name of everyName) {
			expect(prod.get(name)?.retainOnDelete, name).toBe(true)
		}
	})

	it('protects the webhook endpoint', () => {
		expect(prod.get('stripe-webhook-endpoint')?.protect).toBe(true)
	})

	it('replaces every object it can create when the key changes mode', async () => {
		for (const name of everyName) {
			if (name === 'stripe-wallet-payment-methods') continue
			const trigger = prod.get(name)?.replacementTrigger
			expect(await value(trigger), name).toBe('test')
		}
	})

	it('never replaces the default payment method configuration by creating one', () => {
		const opts = prod.get('stripe-wallet-payment-methods')
		expect(opts?.replacementTrigger).toBeUndefined()
		expect(opts?.import).toBe(defaultConfigurationId)
	})

	it('adopts the objects that already exist instead of creating them', () => {
		expect(prod.get('stripe-follow-plan-product')?.import).toBe(
			'prod_VlaqpykboRPG0q',
		)
		expect(prod.get('stripe-follow-plan-hall-price')?.import).toBe(
			'price_1Uk3f0LhlskSSXfLOAaDo7dn',
		)
		expect(prod.get('stripe-follow-plan-arena-price')?.import).toBe(
			'price_1Uk3f0LhlskSSXfLtqgRiLjp',
		)
		expect(prod.get('stripe-follow-plan-billing-portal')?.import).toBe(
			'bpc_1Uk3f0LhlskSSXfLNhdgzqL2',
		)
		expect(prod.get('stripe-payment-method-domain-fan-web')?.import).toBe(
			'pmd_1UOxYGLhlskSSXfLT1p0YXM8',
		)
		// Its signing secret is shown only at creation, so it is made anew.
		expect(prod.get('stripe-webhook-endpoint')?.import).toBeUndefined()
	})

	it('subscribes the endpoint to the events the backend acts on', () => {
		const endpoint = inputs.get('stripe-webhook-endpoint')
		expect(endpoint?.url).toBe(
			'https://api.liverty-music.app/stripe-webhook',
		)
		expect(endpoint?.enabledEvents).toEqual(stripeWebhookEvents)
	})

	it('sells the paid tiers monthly in yen, tax included, labelled by tier', () => {
		expect(inputs.get('stripe-follow-plan-hall-price')).toMatchObject({
			unitAmount: 300,
			currency: 'jpy',
			recurrings: [{ interval: 'month' }],
			taxBehavior: 'inclusive',
			nickname: 'HALL',
			metadata: { follow_plan_tier: 'hall' },
		})
		expect(inputs.get('stripe-follow-plan-arena-price')).toMatchObject({
			unitAmount: 700,
			nickname: 'ARENA',
			metadata: { follow_plan_tier: 'arena' },
		})
	})

	it('lets the billing page change the card and show receipts, nothing else', () => {
		expect(inputs.get('stripe-follow-plan-billing-portal')).toMatchObject({
			defaultReturnUrl: 'https://liverty-music.app/settings/plan',
			features: {
				paymentMethodUpdate: { enabled: true },
				invoiceHistory: { enabled: true },
				customerUpdate: { enabled: false },
				subscriptionUpdate: { enabled: false },
				subscriptionCancel: { enabled: false },
			},
		})
	})

	it('turns on the wallets and registers the fan web domain', () => {
		expect(inputs.get('stripe-wallet-payment-methods')).toMatchObject({
			applePay: { displayPreference: { preference: 'on' } },
			googlePay: { displayPreference: { preference: 'on' } },
		})
		expect(
			inputs.get('stripe-payment-method-domain-fan-web'),
		).toMatchObject({ domainName: 'liverty-music.app', enabled: true })
	})

	it('declares only the endpoint in dev, which has no secret key to sell with', async () => {
		const dev = await declare('stripe-dev', {
			env: 'dev',
			secretKey: pulumi.secret('rk_test_restricted'),
			webhookAdminKey: pulumi.secret('rk_test_webhook'),
		})
		expect([...dev.keys()]).toEqual(['stripe-webhook-endpoint'])
		expect(inputs.get('stripe-webhook-endpoint')?.url).toBe(
			'https://api.dev.liverty-music.app/stripe-webhook',
		)
	})

	it('stops when prod does not say which payment method configuration is the default', () => {
		expect(
			() =>
				new StripeResources('stripe-no-config', {
					env: 'prod',
					secretKey: pulumi.secret('sk_test_secret'),
				}),
		).toThrow(/stripeDefaultPaymentMethodConfigurationId/)
	})
})

describe('stripeKeyMode', () => {
	it.each([
		['sk_test_a', 'test'],
		['rk_test_a', 'test'],
		['sk_live_a', 'live'],
		['rk_live_a', 'live'],
	])(
		'reads %s as %s, so rotating within a mode replaces nothing',
		(key, mode) => {
			expect(stripeKeyMode(key)).toBe(mode)
		},
	)

	it('rejects a key of no known mode without printing it', () => {
		expect(() => stripeKeyMode('whsec_verysecret')).toThrow(
			/does not start with/,
		)
		expect(() => stripeKeyMode('whsec_verysecret')).not.toThrow(
			/verysecret/,
		)
	})
})
