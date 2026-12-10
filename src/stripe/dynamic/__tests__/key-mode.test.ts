import { describe, expect, it } from 'vitest'
import { stripeKeyMode } from '../api-client.js'
import {
	billingPortalConfigurationProvider,
	portalFeatures,
} from '../billing-portal-configuration.js'
import { paymentMethodDomainProvider } from '../payment-method-domain.js'
import { paymentMethodPreferencesProvider } from '../payment-method-preferences.js'
import { recurringPriceProvider } from '../price.js'
import { productProvider } from '../product.js'
import { webhookEndpointProvider } from '../webhook-endpoint.js'

// Each resource with the rest of its state, which stays the same: only the API
// key changes in these cases.
const resources = [
	{ name: 'Product', provider: productProvider, props: { name: 'Plan' } },
	{
		name: 'recurring Price',
		provider: recurringPriceProvider,
		props: {
			productId: 'prod_1',
			unitAmount: 300,
			currency: 'jpy',
			interval: 'month',
			taxBehavior: 'inclusive',
			nickname: 'HALL',
			followPlanTier: 'hall',
		},
	},
	{
		name: 'Billing Portal configuration',
		provider: billingPortalConfigurationProvider,
		props: {
			name: 'Portal',
			defaultReturnUrl: 'https://liverty-music.app/settings',
			featuresEnabled: portalFeatures,
		},
	},
	{
		name: 'payment method domain',
		provider: paymentMethodDomainProvider,
		props: { domainName: 'liverty-music.app' },
	},
	{
		name: 'payment method preferences',
		provider: paymentMethodPreferencesProvider,
		props: { preferences: { google_pay: 'on' } },
	},
	{
		name: 'webhook endpoint',
		provider: webhookEndpointProvider,
		props: {
			url: 'https://api.liverty-music.app/webhooks/stripe',
			description: 'backend',
			enabledEvents: ['payment_intent.succeeded'],
		},
	},
]

describe.each(resources)('Stripe $name', ({ provider, props }) => {
	const diff = (oldKey: string, newKey: string) =>
		// biome-ignore lint/style/noNonNullAssertion: every provider has a diff
		provider.diff!(
			'id_1',
			{ ...props, apiKey: oldKey },
			{ ...props, apiKey: newKey },
		)

	it.each([
		['rk_test_old', 'rk_live_new'],
		['sk_test_old', 'sk_live_new'],
		['rk_live_old', 'rk_test_new'],
	])('is made anew when the key changes mode (%s to %s)', async (a, b) => {
		const result = await diff(a, b)
		expect(result.changes).toBe(true)
		expect(result.replaces).toEqual(['apiKey'])
		// The new object exists before the old one is deleted.
		expect(result.deleteBeforeReplace).toBe(false)
	})

	it.each([
		['rk_live_old', 'rk_live_new'],
		['rk_test_old', 'rk_test_new'],
		['sk_test_old', 'rk_test_new'],
	])('keeps its object when the key is rotated (%s to %s)', async (a, b) => {
		const result = await diff(a, b)
		expect(result.changes).toBe(true)
		expect(result.replaces).toEqual([])
	})

	it('shows no change with the same key', async () => {
		const result = await diff('rk_test_same', 'rk_test_same')
		expect(result.changes).toBe(false)
		expect(result.replaces).toEqual([])
	})
})

describe('stripeKeyMode', () => {
	it('refuses a key of no known mode without repeating it', () => {
		expect(() => stripeKeyMode('whsec_abc123')).toThrow(/sk_test_/)
		expect(() => stripeKeyMode('whsec_abc123')).not.toThrow(/abc123/)
	})
})
