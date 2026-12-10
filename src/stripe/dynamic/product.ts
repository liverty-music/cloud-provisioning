import * as pulumi from '@pulumi/pulumi'
import {
	apiKeyReplaces,
	stripeApiCall,
	stripeErrorMessage,
} from './api-client.js'

export interface StripeProductArgs {
	/**
	 * Stripe API key allowed to write Products (`sk_test_…` for the sandbox the
	 * prod stack uses).
	 */
	apiKey: pulumi.Input<string>
	/** The name shown on invoices, receipts and the billing page. */
	name: pulumi.Input<string>
}

interface ProductInputs {
	apiKey: string
	name: string
}

interface ProductOutputs extends ProductInputs {
	productId: string
}

export function ensureOk(
	res: { statusCode: number; body: string },
	operation: string,
): void {
	if (res.statusCode < 200 || res.statusCode >= 300) {
		throw new Error(
			`Stripe ${operation} failed (${res.statusCode}): ${stripeErrorMessage(res.body)}`,
		)
	}
}

export const productProvider: pulumi.dynamic.ResourceProvider = {
	async create(
		inputs: ProductInputs,
	): Promise<pulumi.dynamic.CreateResult<ProductOutputs>> {
		const res = await stripeApiCall({
			apiKey: inputs.apiKey,
			method: 'POST',
			path: '/v1/products',
			body: { name: inputs.name },
		})
		ensureOk(res, 'CreateProduct')
		const created = JSON.parse(res.body) as { id: string }
		return { id: created.id, outs: { ...inputs, productId: created.id } }
	},

	async read(
		id: string,
		state: ProductOutputs,
	): Promise<pulumi.dynamic.ReadResult<ProductOutputs>> {
		const res = await stripeApiCall({
			apiKey: state.apiKey,
			method: 'GET',
			path: `/v1/products/${id}`,
		})
		if (res.statusCode === 404) {
			return { id: undefined, props: undefined }
		}
		ensureOk(res, 'RetrieveProduct')
		const live = JSON.parse(res.body) as { name?: string; active?: boolean }
		if (live.active === false) {
			// Archived outside Pulumi: report it gone so the next up makes a new one.
			return { id: undefined, props: undefined }
		}
		return { id, props: { ...state, name: live.name ?? state.name } }
	},

	async diff(
		_id: string,
		olds: ProductOutputs,
		news: ProductInputs,
	): Promise<pulumi.dynamic.DiffResult> {
		return {
			changes: olds.apiKey !== news.apiKey || olds.name !== news.name,
			replaces: apiKeyReplaces(olds.apiKey, news.apiKey),
			deleteBeforeReplace: false,
		}
	},

	async update(
		id: string,
		_olds: ProductOutputs,
		news: ProductInputs,
	): Promise<pulumi.dynamic.UpdateResult<ProductOutputs>> {
		const res = await stripeApiCall({
			apiKey: news.apiKey,
			method: 'POST',
			path: `/v1/products/${id}`,
			body: { name: news.name },
		})
		ensureOk(res, 'UpdateProduct')
		return { outs: { ...news, productId: id } }
	},

	async delete(id: string, state: ProductOutputs): Promise<void> {
		// A Product with Prices cannot be deleted at Stripe, and past invoices
		// refer to it; archive it instead.
		const res = await stripeApiCall({
			apiKey: state.apiKey,
			method: 'POST',
			path: `/v1/products/${id}`,
			body: { active: false },
		})
		if (res.statusCode !== 404) ensureOk(res, 'ArchiveProduct')
	},
}

/**
 * StripeProduct is a Stripe Product, the thing a Price charges for. Removing
 * the resource archives the Product at Stripe; it is never deleted, because
 * past invoices refer to it.
 */
export class StripeProduct extends pulumi.dynamic.Resource {
	public readonly productId!: pulumi.Output<string>

	constructor(
		name: string,
		args: StripeProductArgs,
		opts?: pulumi.CustomResourceOptions,
	) {
		super(productProvider, name, { ...args, productId: undefined }, opts)
	}
}
