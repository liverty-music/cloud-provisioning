/**
 * The paid follow plan tiers and their monthly prices in JPY, tax included
 * (OpenSpec `components/entity/follow-plan`, "Each tier has a follow limit and
 * a monthly price"). The backend refuses to start when a configured Price
 * differs from its own copy of this table, so a change here must ship with the
 * same change in the backend entity.
 */
export const followPlanPaidTiers = [
	{
		tier: 'HALL',
		backendTier: 'hall',
		resourceName: 'stripe-follow-plan-hall-price',
		unitAmount: 300,
	},
	{
		tier: 'ARENA',
		backendTier: 'arena',
		resourceName: 'stripe-follow-plan-arena-price',
		unitAmount: 700,
	},
] as const

/** The name of the follow plan Product, shown on invoices and receipts. */
export const followPlanProductName = 'Liverty Music フォロープラン'

/** The Plan screen of the fan web app, where the billing page leads back. */
export function planScreenUrl(env: string): string {
	const host =
		env === 'prod' ? 'liverty-music.app' : `${env}.liverty-music.app`
	return `https://${host}/settings/plan`
}
