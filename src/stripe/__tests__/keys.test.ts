import { describe, expect, it } from 'vitest'

import { checkStripeKey, validStripeKey } from '../keys.js'

describe('validStripeKey', () => {
	it('returns a key', () => {
		expect(validStripeKey('stripeSecretKey', 'rk_test_51Ab')).toBe(
			'rk_test_51Ab',
		)
	})

	it.each(['rk_test_51Ab\n', 'rk_test_51Ab\r\n', ' rk_test_51Ab', ''])(
		'refuses %j without showing it',
		(value) => {
			let message = ''
			try {
				validStripeKey('stripeResourcesKey', value)
			} catch (e) {
				message = (e as Error).message
			}
			expect(message).toContain('stripeResourcesKey')
			expect(message).not.toContain('51Ab')
		},
	)
})

describe('checkStripeKey', () => {
	it('leaves an unset key unset', () => {
		expect(checkStripeKey('stripeSecretKey', undefined)).toBeUndefined()
	})
})
