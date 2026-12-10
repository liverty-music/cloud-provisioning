import * as pulumi from '@pulumi/pulumi'
import * as zitadel from '@pulumiverse/zitadel'

export interface SigninProbeUserComponentArgs {
	orgId: pulumi.Input<string>
	provider: zitadel.Provider
}

/**
 * The machine user the sign-in uptime check signs in as with client
 * credentials (see `gcp/components/public-endpoint-monitoring.ts`).
 *
 * It is granted no role and no membership: its secret is stored in the uptime
 * check, and the token it obtains can do nothing.
 */
export class SigninProbeUserComponent extends pulumi.ComponentResource {
	public readonly clientId: pulumi.Output<string>
	public readonly clientSecret: pulumi.Output<string>

	constructor(
		name: string,
		args: SigninProbeUserComponentArgs,
		opts?: pulumi.ComponentResourceOptions,
	) {
		super('zitadel:liverty-music:SigninProbeUser', name, {}, opts)

		const user = new zitadel.MachineUser(
			'signin-probe',
			{
				orgId: args.orgId,
				userName: 'signin-probe',
				name: 'Sign-in Probe',
				description:
					'Obtains a token every few minutes so that an admin hears when sign-in stops working. No roles.',
				accessTokenType: 'ACCESS_TOKEN_TYPE_BEARER',
				withSecret: true,
			},
			{ provider: args.provider, parent: this },
		)

		this.clientId = user.clientId
		this.clientSecret = pulumi.secret(user.clientSecret)

		this.registerOutputs({})
	}
}
