/**
 * The mode a secret or restricted key works in. Test and live mode are separate
 * sets of objects: an id made in one does not exist in the other, so a change of
 * mode replaces the Stripe resources and a key rotated within one mode does not.
 */
export function stripeKeyMode(apiKey: string): 'test' | 'live' {
	const mode = /^(?:sk|rk)_(test|live)_/.exec(apiKey)?.[1]
	if (mode !== 'test' && mode !== 'live') {
		// The key itself stays out of the message: it is a secret.
		throw new Error(
			'Stripe API key does not start with sk_test_, rk_test_, sk_live_ or rk_live_',
		)
	}
	return mode
}
