import * as pulumi from '@pulumi/pulumi'
import { beforeAll, describe, expect, it } from 'vitest'

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- resource inputs of many shapes
type Inputs = Record<string, any>

// `@pulumi/pulumi` exports `runtime.waitForRPCs` but marks it `@internal`, so
// its declarations leave it out. It drains the queue of registrations, which
// makes this wait exact where a timeout would only be long enough.
const waitForRPCs = (
	pulumi.runtime as unknown as { waitForRPCs: () => Promise<void> }
).waitForRPCs

const declared: { name: string; type: string; inputs: Inputs }[] = []

beforeAll(async () => {
	await pulumi.runtime.setMocks(
		{
			newResource: (args) => {
				declared.push({
					name: args.name,
					type: args.type,
					inputs: args.inputs,
				})
				return { id: `${args.name}-id`, state: args.inputs }
			},
			call: (args) => args.inputs,
		},
		'liverty-music',
		'prod',
		false,
	)

	const { provisionSecrets } = await import('../secrets.js')
	const parent = new pulumi.ComponentResource('test:index:Parent', 'parent')
	provisionSecrets(
		['postgres-admin-password', 'stripe-secret-key'].map((name) => ({
			name,
			value: 'value',
		})),
		{
			projectId: 'liverty-music-prod',
			externalSecretsEmail: 'k8s-external-secrets@example.test',
			dependsOn: [],
		},
		parent,
	)
	await waitForRPCs()
})

describe('Secret Manager access', () => {
	// @spec components/infrastructure/backend/process/database-credentials "Process deployed"
	it('lets only the External Secrets operator read a secret', () => {
		const grants = declared.filter(({ type }) =>
			type.includes('secretmanager/secretIam'),
		)
		expect(
			grants.map(({ inputs }) => [inputs.secretId, inputs.member]),
		).toEqual([
			[
				'postgres-admin-password',
				'serviceAccount:k8s-external-secrets@example.test',
			],
			[
				'stripe-secret-key',
				'serviceAccount:k8s-external-secrets@example.test',
			],
		])
	})
})
