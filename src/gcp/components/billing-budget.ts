import * as gcp from '@pulumi/gcp'
import * as pulumi from '@pulumi/pulumi'
import type { Environment } from '../../config.js'

export interface BillingBudgetArgs {
	environment: Environment
	project: gcp.organizations.Project
	projectId: pulumi.Input<string>
	billingAccount: string
	alertEmail: string
	/** Monthly budget in yen. */
	amountJpy: string
}

/**
 * The monthly cost budget. It only alerts; the hard caps on paid APIs are
 * elsewhere (docs/runbooks/paid-api-limits.md).
 *
 * Its notices go by email only (owner, 2026-12-10). A budget reaches a chat
 * only through a Pub/Sub topic that Google's budget account publishes to, which
 * the organization's domain restricted sharing refuses; the project would have
 * to be exempted from that policy.
 *
 * Resources are parented to the project, as the budget was before this
 * function existed, so their URNs are unchanged.
 */
export function declareBillingBudget(args: BillingBudgetArgs): void {
	const { environment, project, projectId } = args
	const parent = project
	// Mirrors `ApiService`: dev keeps APIs on across shutdown cycles.
	const disableOnDestroy = environment !== 'dev'
	const billingBudgetsApi = new gcp.projects.Service(
		'billingbudgets',
		{
			project: projectId,
			service: 'billingbudgets.googleapis.com',
			disableOnDestroy,
		},
		{ parent },
	)

	// The APIs of the removed chat relay. They stay declared for one prod
	// update so that Pulumi records `retainOnDelete`; removing them afterwards
	// leaves the APIs on, where disabling one that others depend on would fail
	// the update.
	for (const api of [
		'pubsub',
		'eventarc',
		'workflows',
		'workflowexecutions',
	]) {
		new gcp.projects.Service(
			api,
			{
				project: projectId,
				service: `${api}.googleapis.com`,
				disableOnDestroy,
			},
			{ parent, retainOnDelete: true },
		)
	}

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
			},
		},
		{ parent, dependsOn: [billingBudgetsApi] },
	)
}
