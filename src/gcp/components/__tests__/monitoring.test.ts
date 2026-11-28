import * as pulumi from '@pulumi/pulumi'
import { beforeAll, describe, expect, it } from 'vitest'

// Collects the inputs of every alert policy the component declares.
const alertPolicies = new Map<string, Record<string, unknown>>()

beforeAll(async () => {
	await pulumi.runtime.setMocks(
		{
			newResource: (args) => {
				if (args.type === 'gcp:monitoring/alertPolicy:AlertPolicy') {
					alertPolicies.set(args.name, args.inputs)
				}
				return { id: `${args.name}-id`, state: args.inputs }
			},
			call: (args) => args.inputs,
		},
		'liverty-music',
		'prod',
		false,
	)
})

describe('Dispute Opened alert', () => {
	it('notifies the admin of each "dispute opened" log line', async () => {
		const { MonitoringComponent } = await import('../monitoring.js')
		const monitoring = new MonitoringComponent('monitoring', {
			project: {
				projectId: pulumi.output('liverty-music-prod'),
			} as never,
			slackNotificationChannelIds: ['123'],
			clusterLocation: 'asia-northeast2',
			clusterName: 'cluster-osaka',
		})
		// Resolves once every policy has been registered with its inputs.
		await new Promise<void>((resolve) => {
			pulumi
				.all(monitoring.alertPolicies.map((policy) => policy.id))
				.apply(() => resolve())
		})

		const policy = alertPolicies.get('alert-dispute-opened')
		expect(policy).toMatchObject({
			notificationChannels: [
				'projects/liverty-music-prod/notificationChannels/123',
			],
			alertStrategy: { notificationRateLimit: { period: '300s' } },
		})
		const conditions = policy?.conditions as
			| Array<{
					conditionMatchedLog: {
						filter: string
						labelExtractors: Record<string, string>
					}
			  }>
			| undefined
		const log = conditions?.[0]?.conditionMatchedLog
		expect(log?.filter).toContain(
			'resource.labels.namespace_name="backend"\njsonPayload.msg="dispute opened"',
		)
		// One alert per dispute and per stage, not one for all open disputes.
		expect(Object.keys(log?.labelExtractors ?? {})).toEqual(
			expect.arrayContaining(['provider_dispute_id', 'inquiry']),
		)
	})
})
