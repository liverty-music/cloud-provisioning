import * as gcp from '@pulumi/gcp'
import * as pulumi from '@pulumi/pulumi'
import type { Environment } from '../../config.js'
import { toKebabCase } from '../../lib/lib.js'
import { Regions } from '../region.js'

export interface BillingBudgetArgs {
	environment: Environment
	project: gcp.organizations.Project
	projectId: pulumi.Input<string>
	billingAccount: string
	alertEmail: string
	/** Monthly budget in yen. */
	amountJpy: string
	/**
	 * Channels of the alert chat. When set, a threshold notice of the budget
	 * also reaches them.
	 */
	chatNotificationChannels?: pulumi.Input<string>[]
}

/** The log message the workflow writes and the alert policy matches. */
const THRESHOLD_MESSAGE = 'billing budget threshold exceeded'

/**
 * Receives every budget notification and logs the ones that report a crossed
 * threshold. Cloud Billing publishes several times a day whether or not one was
 * crossed.
 */
const RELAY_WORKFLOW = `main:
  params: [event]
  steps:
    - decode:
        assign:
          - notice: \${json.decode(text.decode(base64.decode(event.data.message.data)))}
    - check:
        switch:
          - condition: \${"alertThresholdExceeded" in notice or "forecastThresholdExceeded" in notice}
            next: report
        next: end
    - report:
        call: sys.log
        args:
          severity: WARNING
          json:
            message: ${THRESHOLD_MESSAGE}
            budget: \${notice.budgetDisplayName}
            cost: \${string(notice.costAmount)}
            amount: \${string(notice.budgetAmount)}
            actual: \${string(default(map.get(notice, "alertThresholdExceeded"), "-"))}
            forecast: \${string(default(map.get(notice, "forecastThresholdExceeded"), "-"))}
`

/**
 * The monthly cost budget. It only alerts; the hard caps on paid APIs are
 * elsewhere (docs/runbooks/paid-api-limits.md).
 *
 * A budget can notify email channels only, so the alert chat is reached through
 * Pub/Sub: the budget publishes to a topic, a workflow logs each crossed
 * threshold, and a log alert posts it.
 *
 * Resources are parented to the project, as the budget was before this
 * function existed, so their URNs are unchanged.
 */
export function declareBillingBudget(args: BillingBudgetArgs): void {
	const { environment, project, projectId, chatNotificationChannels } = args
	const parent = project
	// Mirrors `ApiService`: dev keeps APIs on across shutdown cycles.
	const disableOnDestroy = environment !== 'dev'
	const enable = (resourceName: string, service: string) =>
		new gcp.projects.Service(
			resourceName,
			{ project: projectId, service, disableOnDestroy },
			{ parent },
		)

	const billingBudgetsApi = enable(
		'billingbudgets',
		'billingbudgets.googleapis.com',
	)

	const emailChannel = new gcp.monitoring.NotificationChannel(
		'billing-alert-email',
		{
			project: projectId,
			displayName: 'Billing alert email',
			type: 'email',
			labels: { email_address: args.alertEmail },
		},
		{ parent },
	)

	const topic = chatNotificationChannels
		? declareChatRelay(args, chatNotificationChannels, enable)
		: undefined

	new gcp.billing.Budget(
		'cost-budget',
		{
			billingAccount: args.billingAccount,
			displayName: `liverty-music-${environment} monthly budget`,
			budgetFilter: {
				projects: [pulumi.interpolate`projects/${project.number}`],
			},
			amount: {
				specifiedAmount: {
					currencyCode: 'JPY',
					units: args.amountJpy,
				},
			},
			thresholdRules: [
				{ thresholdPercent: 0.5 },
				{ thresholdPercent: 0.9 },
				{ thresholdPercent: 1.0 },
				// Warns while the month can still be changed.
				{ thresholdPercent: 1.0, spendBasis: 'FORECASTED_SPEND' },
			],
			allUpdatesRule: {
				disableDefaultIamRecipients: false,
				monitoringNotificationChannels: [emailChannel.name],
				pubsubTopic: topic?.id,
			},
		},
		{ parent, dependsOn: [billingBudgetsApi] },
	)
}

function declareChatRelay(
	args: BillingBudgetArgs,
	notificationChannels: pulumi.Input<string>[],
	enable: (resourceName: string, service: string) => gcp.projects.Service,
): gcp.pubsub.Topic {
	const { project, projectId } = args
	const parent = project

	const apis = [
		enable('pubsub', 'pubsub.googleapis.com'),
		enable('eventarc', 'eventarc.googleapis.com'),
		enable('workflows', 'workflows.googleapis.com'),
		enable('workflowexecutions', 'workflowexecutions.googleapis.com'),
	]

	const topic = new gcp.pubsub.Topic(
		'billing-budget-notices',
		{ project: projectId, name: 'billing-budget-notices' },
		{ parent, dependsOn: apis },
	)

	const serviceAccount = new gcp.serviceaccount.Account(
		'billing-notice-relay',
		{
			project: projectId,
			accountId: 'billing-notice-relay',
			displayName: 'Relays budget notices to the alert chat',
		},
		{ parent },
	)
	const grants = [
		'roles/eventarc.eventReceiver',
		'roles/workflows.invoker',
		'roles/logging.logWriter',
	].map(
		(role) =>
			new gcp.projects.IAMMember(
				`billing-notice-relay-${toKebabCase(role.split('/')[1].replace('.', '-'))}`,
				{
					project: projectId,
					role,
					member: serviceAccount.member,
				},
				{ parent },
			),
	)

	const workflow = new gcp.workflows.Workflow(
		'billing-notice-workflow',
		{
			project: projectId,
			region: Regions.Osaka,
			name: 'billing-notice-relay',
			serviceAccount: serviceAccount.email,
			sourceContents: RELAY_WORKFLOW,
			deletionProtection: false,
		},
		{ parent, dependsOn: apis },
	)

	new gcp.eventarc.Trigger(
		'billing-notice-trigger',
		{
			project: projectId,
			location: Regions.Osaka,
			name: 'billing-notice-relay',
			matchingCriterias: [
				{
					attribute: 'type',
					value: 'google.cloud.pubsub.topic.v1.messagePublished',
				},
			],
			transport: { pubsub: { topic: topic.id } },
			destination: { workflow: workflow.id },
			serviceAccount: serviceAccount.email,
		},
		{ parent, dependsOn: [...apis, ...grants] },
	)

	new gcp.monitoring.AlertPolicy(
		'alert-billing-budget-threshold',
		{
			project: projectId,
			displayName: 'Billing Budget Threshold',
			combiner: 'OR',
			conditions: [
				{
					displayName: 'The budget reported a crossed threshold',
					conditionMatchedLog: {
						filter: `resource.type="workflows.googleapis.com/Workflow"
jsonPayload.message="${THRESHOLD_MESSAGE}"`,
						labelExtractors: {
							actual: 'EXTRACT(jsonPayload.actual)',
							forecast: 'EXTRACT(jsonPayload.forecast)',
							cost_jpy: 'EXTRACT(jsonPayload.cost)',
						},
					},
				},
			],
			alertStrategy: {
				// The budget repeats a crossed threshold with every notice.
				notificationRateLimit: { period: '86400s' },
				autoClose: '86400s',
			},
			notificationChannels,
			documentation: {
				content: [
					'## Billing Budget Threshold',
					'',
					"This month's cost passed a threshold of the budget (`actual`: 0.5, 0.9 or 1 of the budget), or is forecast to pass the whole budget (`forecast`: 1).",
					'',
					'Open Billing > Reports for the project and group by SKU to see what grew.',
				].join('\n'),
				mimeType: 'text/markdown',
			},
		},
		{ parent },
	)

	return topic
}
