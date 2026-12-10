import * as pulumi from '@pulumi/pulumi'
import { apiKeyReplaces, stripeApiCall } from './api-client.js'
import { ensureOk } from './product.js'

export interface StripeRecurringPriceArgs {
	/** Stripe API key allowed to write Prices. */
	apiKey: pulumi.Input<string>
	/** The Product the Price charges for. */
	productId: pulumi.Input<string>
	/**
	 * The amount in the currency's smallest unit. JPY has no minor unit, so
	 * 300 is 300 JPY.
	 */
	unitAmount: pulumi.Input<number>
	/** ISO currency code in lower case, e.g. `jpy`. */
	currency: pulumi.Input<string>
	/** Billing interval of the subscription, e.g. `month`. */
	interval: pulumi.Input<'day' | 'week' | 'month' | 'year'>
	/**
	 * `inclusive` when the amount already includes consumption tax (the price
	 * shown to the fan is the price charged).
	 */
	taxBehavior: pulumi.Input<'inclusive' | 'exclusive'>
	/** A name for the Price shown in the Dashboard, e.g. `HALL`. */
	nickname: pulumi.Input<string>
	/**
	 * The follow plan tier the Price charges for, as the backend names it
	 * (`hall`, `arena`), stored as the Price's `follow_plan_tier` metadata.
	 * The backend reads it to know the tier of a subscription still on a
	 * Price that was replaced, whose id is no longer configured.
	 */
	followPlanTier: pulumi.Input<string>
}

interface PriceInputs {
	apiKey: string
	productId: string
	unitAmount: number
	currency: string
	interval: 'day' | 'week' | 'month' | 'year'
	taxBehavior: 'inclusive' | 'exclusive'
	nickname: string
	followPlanTier: string
}

interface PriceOutputs extends PriceInputs {
	priceId: string
}

/**
 * The fields Stripe never lets change on a Price. A change to any of them
 * creates a new Price; the old one stays active (see delete).
 */
export const immutablePriceFields: (keyof PriceInputs)[] = [
	'productId',
	'unitAmount',
	'currency',
	'interval',
	'taxBehavior',
]

export const recurringPriceProvider: pulumi.dynamic.ResourceProvider = {
	async create(
		inputs: PriceInputs,
	): Promise<pulumi.dynamic.CreateResult<PriceOutputs>> {
		const res = await stripeApiCall({
			apiKey: inputs.apiKey,
			method: 'POST',
			path: '/v1/prices',
			body: {
				product: inputs.productId,
				unit_amount: inputs.unitAmount,
				currency: inputs.currency,
				recurring: { interval: inputs.interval },
				tax_behavior: inputs.taxBehavior,
				nickname: inputs.nickname,
				metadata: { follow_plan_tier: inputs.followPlanTier },
			},
		})
		ensureOk(res, 'CreatePrice')
		const created = JSON.parse(res.body) as { id: string }
		return { id: created.id, outs: { ...inputs, priceId: created.id } }
	},

	async read(
		id: string,
		state: PriceOutputs,
	): Promise<pulumi.dynamic.ReadResult<PriceOutputs>> {
		const res = await stripeApiCall({
			apiKey: state.apiKey,
			method: 'GET',
			path: `/v1/prices/${id}`,
		})
		if (res.statusCode === 404) {
			return { id: undefined, props: undefined }
		}
		ensureOk(res, 'RetrievePrice')
		const live = JSON.parse(res.body) as {
			active?: boolean
			product?: string
			unit_amount?: number
			currency?: string
			recurring?: { interval?: PriceInputs['interval'] } | null
			tax_behavior?: PriceInputs['taxBehavior']
			nickname?: string | null
			metadata?: Record<string, string>
		}
		if (live.active === false) {
			return { id: undefined, props: undefined }
		}
		return {
			id,
			props: {
				...state,
				productId: live.product ?? state.productId,
				unitAmount: live.unit_amount ?? state.unitAmount,
				currency: live.currency ?? state.currency,
				interval: live.recurring?.interval ?? state.interval,
				taxBehavior: live.tax_behavior ?? state.taxBehavior,
				nickname: live.nickname ?? state.nickname,
				// Empty when the metadata was removed, so the next up puts it back.
				followPlanTier: live.metadata?.follow_plan_tier ?? '',
			},
		}
	},

	async diff(
		_id: string,
		olds: PriceOutputs,
		news: PriceInputs,
	): Promise<pulumi.dynamic.DiffResult> {
		const replaces: string[] = [
			...apiKeyReplaces(olds.apiKey, news.apiKey),
			...immutablePriceFields.filter(
				(field) => olds[field] !== news[field],
			),
		]
		const changed =
			replaces.length > 0 ||
			olds.apiKey !== news.apiKey ||
			olds.nickname !== news.nickname ||
			olds.followPlanTier !== news.followPlanTier
		// Create the new Price first; delete leaves the old one active, so the
		// backend's configured Price keeps working until it is switched.
		return { changes: changed, replaces, deleteBeforeReplace: false }
	},

	async update(
		id: string,
		_olds: PriceOutputs,
		news: PriceInputs,
	): Promise<pulumi.dynamic.UpdateResult<PriceOutputs>> {
		const res = await stripeApiCall({
			apiKey: news.apiKey,
			method: 'POST',
			path: `/v1/prices/${id}`,
			body: {
				nickname: news.nickname,
				metadata: { follow_plan_tier: news.followPlanTier },
			},
		})
		ensureOk(res, 'UpdatePrice')
		return { outs: { ...news, priceId: id } }
	},

	async delete(): Promise<void> {
		// Prices cannot be deleted at Stripe. The old Price is left active:
		// archiving it in the same run as the replacement would make Stripe
		// refuse it while the backend's ConfigMap still names it, and the new
		// id reaches the ConfigMap only after the run. Archive it in the
		// Dashboard once the backend uses the new one, if at all
		// (docs/runbooks/stripe-follow-plans.md).
	},
}

/**
 * StripeRecurringPrice is a recurring Stripe Price. Stripe Prices are
 * immutable, so changing the amount, currency, interval, tax behavior or
 * Product creates a new Price (a new id the backend must be given); the old
 * one stays active at Stripe.
 */
export class StripeRecurringPrice extends pulumi.dynamic.Resource {
	public readonly priceId!: pulumi.Output<string>

	constructor(
		name: string,
		args: StripeRecurringPriceArgs,
		opts?: pulumi.CustomResourceOptions,
	) {
		super(
			recurringPriceProvider,
			name,
			{ ...args, priceId: undefined },
			opts,
		)
	}
}
