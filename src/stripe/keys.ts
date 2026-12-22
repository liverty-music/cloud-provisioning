import type * as pulumi from '@pulumi/pulumi'

/**
 * Returns the Stripe key, or throws when it holds anything but letters, digits
 * and underscores. A key stored from a file easily keeps a line break, which no
 * HTTP header can carry: every request with it then fails far from here. The
 * message never holds the key.
 */
export function validStripeKey(name: string, value: string): string {
	if (!/^\w+$/.test(value)) {
		throw new Error(
			`Stack config ${name} (ESC pulumiConfig.${name}) is empty or holds a line break or another character no Stripe key has. Store it again as docs/runbooks/stripe-livemode-cutover.md says ("Store them").`,
		)
	}
	return value
}

/** Fails the preview and the update when a set key is not a {@link validStripeKey}. */
export function checkStripeKey(
	name: string,
	key: pulumi.Output<string> | undefined,
): pulumi.Output<string> | undefined {
	return key?.apply((value) => validStripeKey(name, value))
}
