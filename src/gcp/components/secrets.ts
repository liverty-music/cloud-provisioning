import * as gcp from '@pulumi/gcp'
import * as pulumi from '@pulumi/pulumi'

import { Roles } from '../services/iam.js'

export interface SecretConfig {
	/** GCP Secret Manager secret name, e.g. 'fanarttv-api-key'. */
	name: string
	/** The secret value to store. Pass as pulumi.secret() to ensure it is encrypted. */
	value: pulumi.Input<string>
}

/**
 * Provisions each secret in GCP Secret Manager, readable by the External
 * Secrets operator only.
 *
 * No workload Service Account may read a secret here: a process receives the
 * secrets it needs from the operator, as Kubernetes Secrets mounted on it. A
 * direct grant would let whoever takes over one process read every secret in
 * the list, the database administrator's password included (OpenSpec change
 * `close-urgent-db-gaps`).
 */
export function provisionSecrets(
	secrets: SecretConfig[],
	args: {
		projectId: pulumi.Input<string>
		externalSecretsEmail: pulumi.Input<string>
		dependsOn: pulumi.Resource[]
	},
	parent: pulumi.Resource,
): void {
	for (const secret of secrets) {
		const secretResource = new gcp.secretmanager.Secret(
			secret.name,
			{
				secretId: secret.name,
				project: args.projectId,
				replication: { auto: {} },
			},
			{ parent, dependsOn: args.dependsOn },
		)
		new gcp.secretmanager.SecretVersion(
			`${secret.name}-version`,
			{
				secret: secretResource.id,
				secretData: secret.value,
			},
			{ parent },
		)
		new gcp.secretmanager.SecretIamMember(
			`${secret.name}-eso-accessor`,
			{
				secretId: secretResource.secretId,
				project: args.projectId,
				role: Roles.SecretManager.SecretAccessor,
				member: pulumi.interpolate`serviceAccount:${args.externalSecretsEmail}`,
			},
			{ parent },
		)
	}
}
