/**
 * The events the Stripe webhook endpoint subscribes to. The backend's webhook
 * handler acts on them, so removing one silently disables that behaviour.
 */
export const stripeWebhookEvents: string[] = [
	// A completed charge (checkout capture or lottery win) fulfils and announces
	// the paid Order (first-come-ticket-sales D6).
	'payment_intent.succeeded',
	// A lottery card authorization the fan authenticated becomes their entry, or
	// is released, even when the browser never calls Confirm
	// (enter-lottery-at-confirm).
	'payment_intent.amount_capturable_updated',
	'charge.refunded',
	// A dispute opened is answered.
	'charge.dispute.created',
	// An inquiry that escalated to a chargeback is answered again
	// (contest-disputes-and-serialize-payouts).
	'charge.dispute.funds_withdrawn',
	// A closed dispute is settled.
	'charge.dispute.closed',
	'transfer.created',
	'transfer.reversed',
	'payout.paid',
	'payout.failed',
	// A follow plan subscription that started, changed tier, failed a renewal
	// or ended is synced to the fan's FollowPlan (cap-follows-with-fan-plans).
	'customer.subscription.created',
	'customer.subscription.updated',
	'customer.subscription.deleted',
]
