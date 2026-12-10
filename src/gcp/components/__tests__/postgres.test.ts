import * as pulumi from '@pulumi/pulumi'
import { beforeAll, describe, expect, it } from 'vitest'
import type { Environment } from '../../../config.js'

interface Settings {
	tier: string
	databaseFlags: { name: string; value: string }[]
}

// Settings of every Cloud SQL instance declared, by component name.
const instances = new Map<string, Settings>()

beforeAll(async () => {
	await pulumi.runtime.setMocks(
		{
			newResource: (args) => {
				if (args.type === 'gcp:sql/databaseInstance:DatabaseInstance') {
					instances.set(args.inputs.project, args.inputs.settings)
				}
				return {
					id: `${args.name}-id`,
					state: {
						...args.inputs,
						name: args.inputs.name ?? args.name,
					},
				}
			},
			call: (args) => args.inputs,
		},
		'liverty-music',
		'prod',
	)

	const gcp = await import('@pulumi/gcp')
	const { PostgresComponent } = await import('../postgres.js')
	for (const environment of ['prod', 'dev'] as Environment[]) {
		new PostgresComponent(`postgres-${environment}`, {
			project: {
				projectId: pulumi.output(environment),
			} as unknown as InstanceType<typeof gcp.organizations.Project>,
			region: 'asia-northeast2',
			regionName: 'osaka',
			environment,
			availabilityType: 'ZONAL',
			workloadEnabled: environment === 'prod',
			appServiceAccountEmail:
				'backend-app@example.iam.gserviceaccount.com',
			subnetId: 'subnet',
			networkId: 'network',
			pscEndpointIp: '10.10.10.10',
			dnsZoneName: 'psc-zone',
		})
	}
	await new Promise((resolve) => setTimeout(resolve, 50))
})

const flagNames = (environment: Environment) =>
	instances.get(environment)?.databaseFlags.map((flag) => flag.name)

describe('Cloud SQL instance', () => {
	it('runs prod on db-g1-small with its default connection limit', () => {
		expect(instances.get('prod')?.tier).toBe('db-g1-small')
		// The connection budget and its alerts count on the default of 50.
		expect(flagNames('prod')).not.toContain('max_connections')
		expect(flagNames('prod')).toContain('cloudsql.iam_authentication')
	})

	it('leaves the stopped dev instance on db-f1-micro', () => {
		expect(instances.get('dev')?.tier).toBe('db-f1-micro')
	})
})
