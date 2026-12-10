import * as pulumi from '@pulumi/pulumi'
import { apiKeyReplaces, stripeApiCall } from './api-client.js'
import { ensureOk } from './product.js'

export interface StripeBillingPortalConfigurationArgs {
	/** Stripe API key allowed to write Billing Portal configurations. */
	apiKey: pulumi.Input<string>
	/** Where the billing page's return link leads. */
	defaultReturnUrl: pulumi.Input<string>
	/** A name for the configuration shown in the Dashboard. */
	name: pulumi.Input<string>
}

interface ConfigurationInputs {
	apiKey: string
	defaultReturnUrl: string
	name: string
}

interface ConfigurationOutputs extends ConfigurationInputs {
	configurationId: string
	/** Whether each managed feature is on, as Stripe reports it. */
	featuresEnabled: Record<string, boolean>
}

/** The features of the billing page and whether each is on. */
export const portalFeatures: Record<string, boolean> = {
	payment_method_update: true,
	invoice_history: true,
	customer_update: false,
	subscription_update: false,
	subscription_cancel: false,
}

function sameFeatures(a: Record<string, boolean> | undefined): boolean {
	return Object.entries(portalFeatures).every(
		([feature, enabled]) => a?.[feature] === enabled,
	)
}

/**
 * The billing page lets the fan update the card and read invoices (receipts)
 * only. Plan changes and cancellation stay in the app, so the fan always goes
 * through the keep picker when the follow limit drops.
 */
export function portalBody(
	inputs: ConfigurationInputs,
): Record<string, unknown> {
	return {
		name: inputs.name,
		default_return_url: inputs.defaultReturnUrl,
		features: Object.fromEntries(
			Object.entries(portalFeatures).map(([feature, enabled]) => [
				feature,
				{ enabled },
			]),
		),
	}
}

export const billingPortalConfigurationProvider: pulumi.dynamic.ResourceProvider =
	{
		async create(
			inputs: ConfigurationInputs,
		): Promise<pulumi.dynamic.CreateResult<ConfigurationOutputs>> {
			const res = await stripeApiCall({
				apiKey: inputs.apiKey,
				method: 'POST',
				path: '/v1/billing_portal/configurations',
				body: portalBody(inputs),
			})
			ensureOk(res, 'CreateBillingPortalConfiguration')
			const created = JSON.parse(res.body) as { id: string }
			return {
				id: created.id,
				outs: {
					...inputs,
					configurationId: created.id,
					featuresEnabled: { ...portalFeatures },
				},
			}
		},

		async read(
			id: string,
			state: ConfigurationOutputs,
		): Promise<pulumi.dynamic.ReadResult<ConfigurationOutputs>> {
			const res = await stripeApiCall({
				apiKey: state.apiKey,
				method: 'GET',
				path: `/v1/billing_portal/configurations/${id}`,
			})
			if (res.statusCode === 404) {
				return { id: undefined, props: undefined }
			}
			ensureOk(res, 'RetrieveBillingPortalConfiguration')
			const live = JSON.parse(res.body) as {
				active?: boolean
				name?: string | null
				default_return_url?: string | null
				features?: Record<string, { enabled?: boolean }>
			}
			if (live.active === false) {
				return { id: undefined, props: undefined }
			}
			return {
				id,
				props: {
					...state,
					name: live.name ?? state.name,
					defaultReturnUrl:
						live.default_return_url ?? state.defaultReturnUrl,
					// Report what Stripe has, so after a refresh a feature
					// turned on in the Dashboard shows as a diff and the
					// following up turns it off. A plain up does not read it.
					featuresEnabled: Object.fromEntries(
						Object.keys(portalFeatures).map((feature) => [
							feature,
							live.features?.[feature]?.enabled === true,
						]),
					),
				},
			}
		},

		async diff(
			_id: string,
			olds: ConfigurationOutputs,
			news: ConfigurationInputs,
		): Promise<pulumi.dynamic.DiffResult> {
			return {
				changes:
					olds.apiKey !== news.apiKey ||
					olds.name !== news.name ||
					olds.defaultReturnUrl !== news.defaultReturnUrl ||
					!sameFeatures(olds.featuresEnabled),
				replaces: apiKeyReplaces(olds.apiKey, news.apiKey),
				deleteBeforeReplace: false,
			}
		},

		async update(
			id: string,
			_olds: ConfigurationOutputs,
			news: ConfigurationInputs,
		): Promise<pulumi.dynamic.UpdateResult<ConfigurationOutputs>> {
			// Sends the features too, so a feature changed in the Dashboard or
			// in portalFeatures is set again.
			const res = await stripeApiCall({
				apiKey: news.apiKey,
				method: 'POST',
				path: `/v1/billing_portal/configurations/${id}`,
				body: portalBody(news),
			})
			ensureOk(res, 'UpdateBillingPortalConfiguration')
			return {
				outs: {
					...news,
					configurationId: id,
					featuresEnabled: { ...portalFeatures },
				},
			}
		},

		async delete(id: string, state: ConfigurationOutputs): Promise<void> {
			// Configurations cannot be deleted at Stripe; deactivate it.
			const res = await stripeApiCall({
				apiKey: state.apiKey,
				method: 'POST',
				path: `/v1/billing_portal/configurations/${id}`,
				body: { active: false },
			})
			if (res.statusCode !== 404)
				ensureOk(res, 'DeactivateBillingPortalConfiguration')
		},
	}

/**
 * StripeBillingPortalConfiguration is a Stripe Billing Portal configuration
 * that allows only updating the payment method and reading invoices. It is not
 * the account's default: the backend names its id when it opens a billing page.
 */
export class StripeBillingPortalConfiguration extends pulumi.dynamic.Resource {
	public readonly configurationId!: pulumi.Output<string>

	constructor(
		name: string,
		args: StripeBillingPortalConfigurationArgs,
		opts?: pulumi.CustomResourceOptions,
	) {
		super(
			billingPortalConfigurationProvider,
			name,
			{ ...args, configurationId: undefined, featuresEnabled: undefined },
			opts,
		)
	}
}
