import { describe, expect, it } from 'vitest'

import { stripeWebhookEvents } from '../webhook-events.js'

describe('stripe webhook events', () => {
	it('delivers every notice of a dispute: opened, escalated and closed', () => {
		expect(stripeWebhookEvents).toEqual(
			expect.arrayContaining([
				'charge.dispute.created',
				'charge.dispute.funds_withdrawn',
				'charge.dispute.closed',
			]),
		)
	})
})

describe('follow plan subscription events', () => {
	it('delivers every notice of a subscription: created, updated and deleted', () => {
		expect(stripeWebhookEvents).toEqual(
			expect.arrayContaining([
				'customer.subscription.created',
				'customer.subscription.updated',
				'customer.subscription.deleted',
			]),
		)
	})
})
