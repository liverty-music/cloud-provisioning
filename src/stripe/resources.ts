import * as pulumi from '@pulumi/pulumi'
import * as stripe from '@pulumi/stripe'
import type { Environment } from '../config.js'
import {
	followPlanPaidTiers,
	followPlanProductName,
	planScreenUrl,
} from './follow-plan.js'
import { stripeKeyMode } from './key-mode.js'
import { stripeWebhookEvents } from './webhook-events.js'

export interface StripeResourcesArgs {
	env: Environment
	/**
	 * `stripeSecretKey`. Used in prod only: the dev stack's is a restricted key
	 * that cannot write Products, Prices, domains or payment method settings.
	 */
	secretKey?: pulumi.Input<string>
	/** `stripeWebhookAdminKey`: may write webhook endpoints and nothing else. */
	webhookAdminKey?: pulumi.Input<string>
	/**
	 * The `pmc_…` id of the account's default payment method configuration.
	 * Required where the secret key is used: Stripe creates that configuration
	 * with the account, so it can only be adopted.
	 */
	defaultPaymentMethodConfigurationId?: string
}

/**
 * The objects created before this program used the official provider, adopted
 * by id. Remove the `import` options once the stack holds them.
 */
const existingObjects = {
	domain: 'pmd_1UOxYGLhlskSSXfLT1p0YXM8',
	product: 'prod_VlaqpykboRPG0q',
	billingPortal: 'bpc_1Uk3f0LhlskSSXfLNhdgzqL2',
	prices: {
		HALL: 'price_1Uk3f0LhlskSSXfLOAaDo7dn',
		ARENA: 'price_1Uk3f0LhlskSSXfLtqgRiLjp',
	},
} as const

/**
 * Everything this program keeps in the Stripe account, through the official
 * provider (`stripe/stripe`, bridged). Account settings the API cannot write
 * (retries, customer emails) are set in the Dashboard:
 * docs/runbooks/stripe-follow-plans.md.
 *
 * Two rules cover every resource:
 * - `retainOnDelete`: removing or replacing a resource never takes an object
 *   away from Stripe, where the running backend may still name it. An object
 *   that should go is removed by hand in the Dashboard.
 * - `replacementTrigger` is the key's mode, so switching between test and live
 *   creates the objects in the new mode. The default payment method
 *   configuration is the exception: it is adopted through `import`, and a new
 *   id there is what moves it to another account.
 */
export class StripeResources extends pulumi.ComponentResource {
	/** The webhook endpoint's `whsec_…`, shown by Stripe only at creation. */
	public readonly webhookSigningSecret?: pulumi.Output<string>
	public readonly applePayStatus?: pulumi.Output<string>
	public readonly googlePayStatus?: pulumi.Output<string>
	public readonly walletAvailability?: pulumi.Output<{
		apple_pay: boolean
		google_pay: boolean
	}>
	public readonly followPlanPriceIds?: Record<string, pulumi.Output<string>>
	public readonly followPlanBillingPortalConfigurationId?: pulumi.Output<string>

	constructor(
		name: string,
		args: StripeResourcesArgs,
		opts?: pulumi.ComponentResourceOptions,
	) {
		super('liverty-music:stripe:Resources', name, {}, opts)
		const { env, secretKey, webhookAdminKey } = args

		const retained = (key: pulumi.Input<string>) => ({
			parent: this,
			retainOnDelete: true,
			replacementTrigger: pulumi.unsecret(
				pulumi.output(key).apply(stripeKeyMode),
			),
		})

		// Each deployed environment needs its own endpoint: the backend refuses
		// to start without a signing secret. Deleting it would silently stop
		// the dispute and refund events the settlement flow depends on.
		if (webhookAdminKey) {
			const webhookAdmin = new stripe.Provider(
				`${name}-webhook-admin`,
				{ apiKey: webhookAdminKey },
				{ parent: this },
			)
			const host =
				env === 'prod'
					? 'liverty-music.app'
					: `${env}.liverty-music.app`
			this.webhookSigningSecret = new stripe.WebhookEndpoint(
				'stripe-webhook-endpoint',
				{
					url: `https://api.${host}/stripe-webhook`,
					description:
						'Liverty Music — completed card authentications and charges, transfer, payout, refund, dispute and follow plan subscription events',
					enabledEvents: stripeWebhookEvents,
				},
				{
					...retained(webhookAdminKey),
					provider: webhookAdmin,
					protect: true,
				},
			).secret
		}

		if (env !== 'prod' || !secretKey) {
			this.registerOutputs({})
			return
		}

		const configurationId = args.defaultPaymentMethodConfigurationId
		if (!configurationId) {
			throw new Error(
				'Set the stack config stripeDefaultPaymentMethodConfigurationId to the account’s default payment method configuration (pmc_…).',
			)
		}
		const account = new stripe.Provider(
			`${name}-account`,
			{ apiKey: secretKey },
			{ parent: this },
		)
		const adopted = (id: string) => ({
			...retained(secretKey),
			provider: account,
			import: id,
		})

		// Without it the Payment Element hides Apple Pay and Google Pay, with
		// no error. Each Stripe account needs its own registration.
		const domain = new stripe.PaymentMethodDomain(
			'stripe-payment-method-domain-fan-web',
			{ domainName: 'liverty-music.app', enabled: true },
			adopted(existingObjects.domain),
		)
		this.applePayStatus = domain.applePay.apply((wallet) => wallet.status)
		this.googlePayStatus = domain.googlePay.apply((wallet) => wallet.status)

		// The PaymentIntents use `automatic_payment_methods`, which offer only
		// what the default configuration turns on; Google Pay is off on a new
		// account. No `replacementTrigger`: a replacement made that way would
		// create a second, non-default configuration.
		const wallets = new stripe.PaymentMethodConfiguration(
			'stripe-wallet-payment-methods',
			{
				applePay: { displayPreference: { preference: 'on' } },
				googlePay: { displayPreference: { preference: 'on' } },
			},
			{
				parent: this,
				provider: account,
				retainOnDelete: true,
				import: configurationId,
			},
		)
		this.walletAvailability = pulumi
			.all([wallets.applePay, wallets.googlePay])
			.apply(([apple, google]) => ({
				apple_pay: apple.available === true,
				google_pay: google.available === true,
			}))

		// Follow plans. The ids go to the backend's ConfigMap
		// (STRIPE_FOLLOW_PLAN_*), which refuses to start without them or when a
		// Price differs from its tier table.
		const product = new stripe.Product(
			'stripe-follow-plan-product',
			{ name: followPlanProductName },
			adopted(existingObjects.product),
		)
		this.followPlanPriceIds = Object.fromEntries(
			followPlanPaidTiers.map(
				({ tier, backendTier, resourceName, unitAmount }) => [
					tier,
					new stripe.Price(
						resourceName,
						{
							product: product.id,
							unitAmount,
							currency: 'jpy',
							recurrings: [{ interval: 'month' }],
							taxBehavior: 'inclusive',
							nickname: tier,
							metadata: { follow_plan_tier: backendTier },
						},
						adopted(existingObjects.prices[tier]),
					).id,
				],
			),
		)
		// The billing page may only change the card and show receipts: plan
		// changes go through the app.
		this.followPlanBillingPortalConfigurationId =
			new stripe.BillingPortalConfiguration(
				'stripe-follow-plan-billing-portal',
				{
					name: 'Follow plan: card and receipts only',
					defaultReturnUrl: planScreenUrl(env),
					features: {
						paymentMethodUpdate: { enabled: true },
						invoiceHistory: { enabled: true },
						customerUpdate: { enabled: false },
						subscriptionUpdate: { enabled: false },
						subscriptionCancel: { enabled: false },
					},
				},
				adopted(existingObjects.billingPortal),
			).id

		this.registerOutputs({})
	}
}
