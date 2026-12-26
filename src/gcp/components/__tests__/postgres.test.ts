import * as pulumi from '@pulumi/pulumi'
import { beforeAll, describe, expect, it } from 'vitest'

import { BACKEND_JOBS, type BackendJob } from '../../backend-jobs.js'

// `@pulumi/pulumi` exports `runtime.waitForRPCs` but marks it `@internal`, so
// its declarations leave it out. It drains the queue of registrations, which
// makes this wait exact where a timeout would only be long enough.
const waitForRPCs = (
	pulumi.runtime as unknown as { waitForRPCs: () => Promise<void> }
).waitForRPCs

/** Database user name -> the database roles Pulumi assigns to it. */
const rolesByUser = new Map<string, string[] | undefined>()

const email = (name: string) =>
	`${name}@liverty-music-prod.iam.gserviceaccount.com`

beforeAll(async () => {
	await pulumi.runtime.setMocks(
		{
			newResource: (args) => {
				if (args.type === 'gcp:sql/user:User') {
					rolesByUser.set(args.inputs.name, args.inputs.databaseRoles)
				}
				return { id: `${args.name}-id`, state: args.inputs }
			},
			call: (args) => args.inputs,
		},
		'liverty-music',
		'prod',
		false,
	)
	const { PostgresComponent } = await import('../postgres.js')
	new PostgresComponent('postgres', {
		project: {
			projectId: pulumi.output('liverty-music-prod'),
		} as never,
		region: 'asia-northeast2',
		regionName: 'osaka',
		environment: 'prod',
		availabilityType: 'ZONAL',
		workloadEnabled: true,
		subnetId: 'subnet',
		networkId: 'network',
		pscEndpointIp: '10.10.10.10',
		dnsZoneName: 'zone',
		appServiceAccountEmail: email('backend-app'),
		adminServiceAccountEmail: email('admin-console-api'),
		organizerServiceAccountEmail: email('organizer-console-api'),
		receptionServiceAccountEmail: email('reception-api'),
		fanApiServiceAccountEmail: email('fan-api'),
		workflowWorkerServiceAccountEmail: email('workflow-worker'),
		artistHeroMirrorServiceAccountEmail: email('artist-hero-mirror'),
		jobServiceAccountEmails: Object.fromEntries(
			BACKEND_JOBS.map((job) => [job, email(job)]),
		) as Record<BackendJob, string>,
	})
	await waitForRPCs()
}, 60_000)

// The role names are written out: they have to match the roles the backend
// migration creates, so deriving them here would test the code against itself.
describe('database roles of the backend users', () => {
	// @spec components/infrastructure/backend/process/database-privileges "Two scheduled jobs run"
	it.each([
		['fan-api', 'fan_api'],
		['admin-console-api', 'admin_console_api'],
		['organizer-console-api', 'organizer_console_api'],
		['reception-api', 'reception_api'],
		['workflow-worker', 'workflow_worker'],
		['artist-hero-mirror', 'artist_hero_mirror'],
		['artist-image-sync', 'artist_image_sync'],
		['artist-refresh', 'artist_refresh'],
		['concert-discovery', 'concert_discovery'],
		['musicbrainz-import', 'musicbrainz_import'],
		['official-site-refresh', 'official_site_refresh'],
		['sales-phase-discovery', 'sales_phase_discovery'],
		['sales-reminders', 'sales_reminders'],
		['venue-coordinates-refresh', 'venue_coordinates_refresh'],
	])('%s has exactly the role %s', (process, role) => {
		expect(rolesByUser.get(`${process}@liverty-music-prod.iam`)).toEqual([
			role,
		])
	})

	// Until its two jobs that start workflows run under their own users.
	it('backend-app has exactly the roles of those two jobs', () => {
		expect(rolesByUser.get('backend-app@liverty-music-prod.iam')).toEqual([
			'concert_discovery',
			'sales_reminders',
		])
	})
})
