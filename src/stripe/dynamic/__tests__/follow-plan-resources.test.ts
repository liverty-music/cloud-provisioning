import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../api-client.js', async () => {
	const actual =
		await vi.importActual<typeof import('../api-client.js')>(
			'../api-client.js',
		)
	return { ...actual, stripeApiCall: vi.fn() }
})

const apiClient = await import('../api-client.js')
const { productProvider } = await import('../product.js')
const { recurringPriceProvider } = await import('../price.js')
const { billingPortalConfigurationProvider } = await import(
	'../billing-portal-configuration.js'
)

const mockedCall = vi.mocked(apiClient.stripeApiCall)
const product = productProvider as Required<typeof productProvider>
const price = recurringPriceProvider as Required<typeof recurringPriceProvider>
const portal = billingPortalConfigurationProvider as Required<
	typeof billingPortalConfigurationProvider
>

const ok = (body: unknown) => ({ statusCode: 200, body: JSON.stringify(body) })

beforeEach(() => {
	mockedCall.mockReset()
})

describe('productProvider', () => {
	it('creates the Product with its name', async () => {
		mockedCall.mockResolvedValueOnce(ok({ id: 'prod_1' }))
		const result = await product.create({ apiKey: 'sk', name: 'Plan' })
		expect(result.id).toBe('prod_1')
		expect(mockedCall.mock.calls[0]?.[0]).toMatchObject({
			method: 'POST',
			path: '/v1/products',
			body: { name: 'Plan' },
		})
	})

	it('archives instead of deleting', async () => {
		mockedCall.mockResolvedValueOnce(ok({ id: 'prod_1' }))
		await product.delete('prod_1', {
			apiKey: 'sk',
			name: 'Plan',
			productId: 'prod_1',
		})
		expect(mockedCall.mock.calls[0]?.[0]).toMatchObject({
			method: 'POST',
			path: '/v1/products/prod_1',
			body: { active: false },
		})
	})

	it('reports an archived Product as gone', async () => {
		mockedCall.mockResolvedValueOnce(ok({ id: 'prod_1', active: false }))
		const result = await product.read('prod_1', {
			apiKey: 'sk',
			name: 'Plan',
			productId: 'prod_1',
		})
		expect(result.id).toBeUndefined()
	})
})

describe('recurringPriceProvider', () => {
	const hall = {
		apiKey: 'sk',
		productId: 'prod_1',
		unitAmount: 300,
		currency: 'jpy',
		interval: 'month' as const,
		taxBehavior: 'inclusive' as const,
		nickname: 'HALL',
		followPlanTier: 'hall',
	}

	it('creates a monthly, tax-inclusive JPY Price', async () => {
		mockedCall.mockResolvedValueOnce(ok({ id: 'price_1' }))
		const result = await price.create(hall)
		expect(result.id).toBe('price_1')
		expect(mockedCall.mock.calls[0]?.[0]).toMatchObject({
			method: 'POST',
			path: '/v1/prices',
			body: {
				product: 'prod_1',
				unit_amount: 300,
				currency: 'jpy',
				recurring: { interval: 'month' },
				tax_behavior: 'inclusive',
				nickname: 'HALL',
				metadata: { follow_plan_tier: 'hall' },
			},
		})
	})

	it('replaces the Price when its amount changes', async () => {
		const result = await price.diff(
			'price_1',
			{ ...hall, priceId: 'price_1' },
			{ ...hall, unitAmount: 400 },
		)
		expect(result.changes).toBe(true)
		expect(result.replaces).toEqual(['unitAmount'])
		expect(result.deleteBeforeReplace).toBe(false)
	})

	it('updates in place when only the nickname changes', async () => {
		const result = await price.diff(
			'price_1',
			{ ...hall, priceId: 'price_1' },
			{ ...hall, nickname: 'Hall' },
		)
		expect(result.changes).toBe(true)
		expect(result.replaces).toEqual([])
	})

	it('updates the tier metadata in place', async () => {
		const result = await price.diff(
			'price_1',
			{ ...hall, priceId: 'price_1', followPlanTier: '' },
			hall,
		)
		expect(result.changes).toBe(true)
		expect(result.replaces).toEqual([])

		mockedCall.mockResolvedValueOnce(ok({ id: 'price_1' }))
		await price.update('price_1', { ...hall, priceId: 'price_1' }, hall)
		expect(mockedCall.mock.calls[0]?.[0]).toMatchObject({
			path: '/v1/prices/price_1',
			body: { metadata: { follow_plan_tier: 'hall' } },
		})
	})

	it('leaves a replaced Price active, so the backend can still use it', async () => {
		await price.delete('price_1', { ...hall, priceId: 'price_1' })
		expect(mockedCall).not.toHaveBeenCalled()
	})

	it('reports what Stripe has, so a Dashboard edit shows as a diff', async () => {
		mockedCall.mockResolvedValueOnce(
			ok({
				id: 'price_1',
				active: true,
				product: 'prod_1',
				unit_amount: 500,
				currency: 'jpy',
				recurring: { interval: 'month' },
				tax_behavior: 'inclusive',
				nickname: 'HALL',
			}),
		)
		const result = await price.read('price_1', {
			...hall,
			priceId: 'price_1',
		})
		expect(result.props?.unitAmount).toBe(500)
		// No metadata at Stripe: the next up puts the tier back.
		expect(result.props?.followPlanTier).toBe('')
	})
})

describe('billingPortalConfigurationProvider', () => {
	const featuresEnabled = {
		payment_method_update: true,
		invoice_history: true,
		customer_update: false,
		subscription_update: false,
		subscription_cancel: false,
	}
	const inputs = {
		apiKey: 'sk',
		name: 'Follow plan',
		defaultReturnUrl: 'https://liverty-music.app/settings/plan',
	}

	it('allows only updating the payment method and reading invoices', async () => {
		mockedCall.mockResolvedValueOnce(ok({ id: 'bpc_1' }))
		const result = await portal.create(inputs)
		expect(result.id).toBe('bpc_1')
		expect(mockedCall.mock.calls[0]?.[0]).toMatchObject({
			method: 'POST',
			path: '/v1/billing_portal/configurations',
			body: {
				default_return_url: 'https://liverty-music.app/settings/plan',
				features: {
					payment_method_update: { enabled: true },
					invoice_history: { enabled: true },
					customer_update: { enabled: false },
					subscription_update: { enabled: false },
					subscription_cancel: { enabled: false },
				},
			},
		})
	})

	it('sends the disabled features again on update', async () => {
		mockedCall.mockResolvedValueOnce(ok({ id: 'bpc_1' }))
		await portal.update(
			'bpc_1',
			{ ...inputs, configurationId: 'bpc_1', featuresEnabled },
			{ ...inputs, name: 'Renamed' },
		)
		expect(mockedCall.mock.calls[0]?.[0]).toMatchObject({
			body: {
				name: 'Renamed',
				features: {
					subscription_update: { enabled: false },
					subscription_cancel: { enabled: false },
				},
			},
		})
	})

	it('shows a feature turned on in the Dashboard as a change', async () => {
		mockedCall.mockResolvedValueOnce(
			ok({
				id: 'bpc_1',
				active: true,
				name: inputs.name,
				default_return_url: inputs.defaultReturnUrl,
				features: {
					payment_method_update: { enabled: true },
					invoice_history: { enabled: true },
					customer_update: { enabled: false },
					subscription_update: { enabled: false },
					subscription_cancel: { enabled: true },
				},
			}),
		)
		const read = await portal.read('bpc_1', {
			...inputs,
			configurationId: 'bpc_1',
			featuresEnabled,
		})
		expect(read.props?.featuresEnabled.subscription_cancel).toBe(true)
		const diff = await portal.diff('bpc_1', read.props as never, inputs)
		expect(diff.changes).toBe(true)
	})

	it('shows no change when Stripe matches', async () => {
		const diff = await portal.diff(
			'bpc_1',
			{ ...inputs, configurationId: 'bpc_1', featuresEnabled },
			inputs,
		)
		expect(diff.changes).toBe(false)
	})

	it('deactivates instead of deleting', async () => {
		mockedCall.mockResolvedValueOnce(ok({ id: 'bpc_1' }))
		await portal.delete('bpc_1', {
			...inputs,
			configurationId: 'bpc_1',
			featuresEnabled,
		})
		expect(mockedCall.mock.calls[0]?.[0]).toMatchObject({
			path: '/v1/billing_portal/configurations/bpc_1',
			body: { active: false },
		})
	})
})
