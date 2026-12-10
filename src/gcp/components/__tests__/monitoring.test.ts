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
	// Load the component (and the GCP SDK behind it) here, where the timeout is
	// long, so that no test pays for it. The first test timed out at 5 s while
	// the machine was busy (the file took 9 s); on a CI runner the whole file
	// takes 1.3 s.
	await import('../monitoring.js')
}, 60_000)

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

type ThresholdCondition = {
	conditionThreshold: {
		filter: string
		aggregations: Array<Record<string, unknown>>
		comparison: string
		thresholdValue: number
		duration: string
	}
}

// Builds the component once and returns the inputs of the policy `name`.
async function policyOf(name: string) {
	const { MonitoringComponent } = await import('../monitoring.js')
	const monitoring = new MonitoringComponent(`monitoring-${name}`, {
		project: {
			projectId: pulumi.output('liverty-music-prod'),
		} as never,
		slackNotificationChannelIds: ['123'],
		clusterLocation: 'asia-northeast2',
		clusterName: 'autopilot-cluster-osaka',
	})
	await new Promise<void>((resolve) => {
		pulumi
			.all(monitoring.alertPolicies.map((policy) => policy.id))
			.apply(() => resolve())
	})
	const policy = alertPolicies.get(name)
	if (!policy) {
		throw new Error(`alert policy ${name} was not declared`)
	}
	return policy
}

describe('Container Crash Loop alert', () => {
	// GKE restarts csi-driver-registrar once on every new node, and Autopilot
	// adds and removes nodes many times a day, so the group's sum passed the
	// threshold with no crash. The Monitoring API accepts only a negation of
	// one restriction, so the exclusion is by container name.
	// @spec components/infrastructure/backend/process/failure-alerts "Restart loop"
	it('fires above 3 restarts in 30 minutes, naming the workload', async () => {
		const policy = await policyOf('alert-container-crash-loop')
		const condition = (policy.conditions as ThresholdCondition[])[0]
			.conditionThreshold

		expect(condition.comparison).toBe('COMPARISON_GT')
		expect(condition.thresholdValue).toBe(3)
		expect(condition.aggregations[0]).toMatchObject({
			alignmentPeriod: '1800s',
			groupByFields: [
				'resource.label.namespace_name',
				'resource.label.container_name',
			],
		})
	})

	it('leaves out csi-driver-registrar and counts every other container', async () => {
		const policy = await policyOf('alert-container-crash-loop')
		const condition = (policy.conditions as ThresholdCondition[])[0]
			.conditionThreshold

		expect(condition.filter).toContain(
			'AND NOT resource.labels.container_name="csi-driver-registrar"',
		)
		expect(condition.filter).not.toContain('NOT (')
		expect(condition.thresholdValue).toBe(3)
		expect(condition.aggregations[0]).toMatchObject({
			alignmentPeriod: '1800s',
			groupByFields: [
				'resource.label.namespace_name',
				'resource.label.container_name',
			],
		})
	})
})

describe('Cloud SQL connection alerts', () => {
	it('alerts on the Postgres log line for a refused connection', async () => {
		const policy = await policyOf(
			'alert-cloudsql-connection-slots-exhausted',
		)
		const conditions = policy.conditions as Array<{
			conditionMatchedLog: {
				filter: string
				labelExtractors: Record<string, string>
			}
		}>
		const log = conditions[0].conditionMatchedLog

		// The instance id uses the stack's own project, as the zitadel panel does.
		expect(log.filter).toContain(
			'resource.labels.database_id="liverty-music-prod:postgres-osaka"',
		)
		expect(log.filter).toContain(
			'logName="projects/liverty-music-prod/logs/cloudsql.googleapis.com%2Fpostgres.log"',
		)
		expect(log.filter).toContain('textPayload:"remaining connection slots"')
		expect(Object.keys(log.labelExtractors)).toEqual(['db_user'])
		// The extractor takes the user name only, not the rest of the line. Both
		// lines are the shape of prod entries (the user is followed by `,host=`);
		// the second has a space instead, which must also end the name.
		const pattern = /REGEXP_EXTRACT\(textPayload, "(.+)"\)/.exec(
			log.labelExtractors.db_user,
		)?.[1]
		expect(pattern).toBeDefined()
		const regex = new RegExp(pattern ?? '')
		expect(
			regex.exec(
				'2026-11-25 12:00:10.236 UTC [2989137]: [4-1] db=liverty-music,user=backend-app@liverty-music-prod.iam,host=[local] FATAL:  remaining connection slots are reserved',
			)?.[1],
		).toBe('backend-app@liverty-music-prod.iam')
		expect(
			regex.exec(
				'db=zitadel,user=zitadel@liverty-music-prod.iam FATAL:  remaining connection slots',
			)?.[1],
		).toBe('zitadel@liverty-music-prod.iam')
		expect(policy).toMatchObject({
			notificationChannels: [
				'projects/liverty-music-prod/notificationChannels/123',
			],
		})
		// The recipient is told what to check, not only what happened.
		const doc = (policy.documentation as { content: string }).content
		expect(doc).toContain('docs/runbooks/cloud-sql-access.md')
		expect(doc).toContain('src/gcp/components/postgres.ts')
	})

	it('warns above 35 of 37 usable backends summed over the databases', async () => {
		const policy = await policyOf('alert-cloudsql-num-backends')
		const condition = (policy.conditions as ThresholdCondition[])[0]
			.conditionThreshold

		expect(condition.filter).toContain(
			'metric.type="cloudsql.googleapis.com/database/postgresql/num_backends"',
		)
		expect(condition.filter).toContain(
			'resource.labels.database_id="liverty-music-prod:postgres-osaka"',
		)
		// Summed over every database (no groupByFields): max_connections limits
		// the instance, not one database.
		expect(condition.aggregations).toEqual([
			{
				alignmentPeriod: '60s',
				perSeriesAligner: 'ALIGN_MAX',
				crossSeriesReducer: 'REDUCE_SUM',
			},
		])
		expect(condition).toMatchObject({
			comparison: 'COMPARISON_GT',
			thresholdValue: 35,
			duration: '60s',
		})
	})
})
