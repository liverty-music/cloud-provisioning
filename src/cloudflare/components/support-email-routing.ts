import * as cloudflare from '@pulumi/cloudflare'
import * as pulumi from '@pulumi/pulumi'

import type { CloudflareConfig } from '../config.js'

export interface SupportEmailRoutingArgs {
	cloudflareConfig: CloudflareConfig
	/** The zone's domain, e.g. "liverty-music.app". */
	domain: string
	/** The mailbox that receives the support mail (from ESC, never code). */
	forwardTo: pulumi.Input<string>
}

/** The address fans see, without the domain. */
export const supportLocalPart = 'support'

/**
 * SupportEmailRouting receives mail for `support@<domain>` through Cloudflare
 * Email Routing and forwards it (OpenSpec change
 * `prepare-fan-web-for-public-launch`, design decision 9). It sends nothing:
 * the app's mail goes out through Postmark from `mail.<domain>`.
 *
 * The zone is shared by every environment, so one stack (prod) owns it.
 *
 * Cloudflare emails a verification link to a new destination address, and
 * forwarding starts only once its owner has clicked it. See
 * docs/runbooks/support-email.md.
 */
export class SupportEmailRouting extends pulumi.ComponentResource {
	constructor(
		name: string,
		args: SupportEmailRoutingArgs,
		opts?: pulumi.ComponentResourceOptions,
	) {
		super('cloudflare:liverty-music:SupportEmailRouting', name, {}, opts)

		const { cloudflareConfig, domain, forwardTo } = args
		const zoneId = cloudflareConfig.zoneId
		const provider = new cloudflare.Provider(
			`${name}-cloudflare`,
			{ apiToken: cloudflareConfig.apiToken },
			{ parent: this },
		)
		const childOpts = { parent: this, provider }

		// Destination addresses belong to the account, not to the zone.
		const accountId = cloudflare.getZoneOutput({ zoneId }, childOpts)
			.account.id

		// Turns Email Routing on for the zone. Cloudflare adds and locks the
		// MX, SPF and DKIM records it needs; their MX hosts are assigned per
		// zone, so they are not declared as DnsRecords here. `name` is left
		// out: the API accepts only a subdomain there and answers 422 to the
		// zone's own domain, and without it routing is enabled for that domain.
		const routingDns = new cloudflare.EmailRoutingDns(
			`${name}-dns`,
			{ zoneId },
			childOpts,
		)

		const destination = new cloudflare.EmailRoutingAddress(
			`${name}-destination`,
			{ accountId, email: forwardTo },
			{ ...childOpts, additionalSecretOutputs: ['email'] },
		)

		new cloudflare.EmailRoutingRule(
			`${name}-rule`,
			{
				zoneId,
				name: `Forward ${supportLocalPart}@${domain}`,
				enabled: true,
				matchers: [
					{
						type: 'literal',
						field: 'to',
						value: `${supportLocalPart}@${domain}`,
					},
				],
				actions: [{ type: 'forward', values: [destination.email] }],
			},
			{ ...childOpts, dependsOn: [routingDns, destination] },
		)

		// Monitoring only: receivers report nothing back and reject nothing.
		new cloudflare.DnsRecord(
			`${name}-dmarc`,
			{
				zoneId,
				name: `_dmarc.${domain}`,
				type: 'TXT',
				content: '"v=DMARC1; p=none"',
				ttl: 300,
				comment: `DMARC policy of ${domain} (SPF is added by Email Routing)`,
			},
			childOpts,
		)

		this.registerOutputs({})
	}
}
