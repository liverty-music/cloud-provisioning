import * as pulumi from '@pulumi/pulumi'

/**
 * A Cloud Billing budget with a spend cap as a dynamic resource:
 * `gcp.billing.Budget` (`@pulumi/gcp` 10.6.0) has no spend cap field, while
 * the Budget API v1 does (`spendCap.inputState`). Replace it with
 * `gcp.billing.Budget` once the provider supports spend caps.
 *
 * - `create()` adopts the budget that already has the display name, because a
 *   dynamic resource cannot be imported. It writes only what differs.
 * - It lists the budgets of the one project (`scope`). The deployment's
 *   service account has no role on the billing account; project roles cover a
 *   single-project budget only when the list is scoped to that project.
 * - `update()` patches the amount, thresholds and recipients. Cloud Billing
 *   refuses to edit an enforced cap, which fails the apply; see
 *   docs/runbooks/paid-api-limits.md.
 * - `delete()` does nothing: dropping the resource from the program must not
 *   lift a limit on a paid service.
 * - There is no `read()`: a refresh would call the API with the short-lived
 *   token kept in state.
 *
 * The callbacks use the global `fetch` only: a module import here could
 * break the serialization Pulumi uses to ship the provider to its worker.
 */

const BUDGET_API = 'https://billingbudgets.googleapis.com/v1'

export interface SpendCapBudgetArgs {
	/** OAuth access token with the `cloud-platform` scope. */
	accessToken: pulumi.Input<string>
	billingAccount: pulumi.Input<string>
	/** Number of the project whose spend is capped. */
	projectNumber: pulumi.Input<string>
	/** Cloud Billing catalog id of the capped service. */
	serviceId: pulumi.Input<string>
	displayName: pulumi.Input<string>
	/** Monthly cap on the gross cost, before credits, in whole yen. */
	amountJpy: pulumi.Input<string>
	/** Shares of the amount at which Cloud Billing sends an email. */
	thresholdPercents: pulumi.Input<number[]>
}

interface SpendCapBudgetInputs {
	accessToken: string
	billingAccount: string
	projectNumber: string
	serviceId: string
	displayName: string
	amountJpy: string
	thresholdPercents: number[]
}

interface Budget {
	name?: string
	displayName?: string
	budgetFilter?: {
		projects?: string[]
		services?: string[]
		creditTypesTreatment?: string
		calendarPeriod?: string
	}
	amount?: { specifiedAmount?: { currencyCode?: string; units?: string } }
	thresholdRules?: { thresholdPercent?: number; spendBasis?: string }[]
	notificationsRule?: { enableProjectLevelRecipients?: boolean }
	spendCap?: { inputState?: string; outputState?: string }
}

async function budgetApi<T>(
	accessToken: string,
	method: 'GET' | 'POST' | 'PATCH',
	path: string,
	body?: unknown,
): Promise<T> {
	const res = await fetch(`${BUDGET_API}/${path}`, {
		method,
		headers: {
			Authorization: `Bearer ${accessToken}`,
			'Content-Type': 'application/json',
		},
		body: body === undefined ? undefined : JSON.stringify(body),
	})
	const text = await res.text()
	if (!res.ok) {
		throw new Error(
			`Budget API ${method} ${path} failed (${res.status}): ${text}`,
		)
	}
	return JSON.parse(text) as T
}

function desiredBudget(inputs: SpendCapBudgetInputs): Budget {
	return {
		displayName: inputs.displayName,
		budgetFilter: {
			projects: [`projects/${inputs.projectNumber}`],
			services: [`services/${inputs.serviceId}`],
			creditTypesTreatment: 'EXCLUDE_ALL_CREDITS',
			calendarPeriod: 'MONTH',
		},
		amount: {
			specifiedAmount: { currencyCode: 'JPY', units: inputs.amountJpy },
		},
		thresholdRules: inputs.thresholdPercents.map((thresholdPercent) => ({
			thresholdPercent,
			spendBasis: 'CURRENT_SPEND',
		})),
		notificationsRule: { enableProjectLevelRecipients: true },
	}
}

/** The part of a budget that says what it counts. */
function scopeOf(budget: Budget): string {
	const filter = budget.budgetFilter
	return JSON.stringify([
		filter?.projects,
		filter?.services,
		filter?.creditTypesTreatment,
		filter?.calendarPeriod,
	])
}

/** The part of a budget that `update` may change. */
function limitsOf(budget: Budget): string {
	return JSON.stringify([
		budget.amount?.specifiedAmount?.currencyCode,
		budget.amount?.specifiedAmount?.units,
		budget.thresholdRules?.map((rule) => [
			rule.thresholdPercent,
			rule.spendBasis,
		]),
		budget.notificationsRule?.enableProjectLevelRecipients,
	])
}

async function findBudgets(inputs: SpendCapBudgetInputs): Promise<Budget[]> {
	const found: Budget[] = []
	let pageToken = ''
	do {
		const query = new URLSearchParams({
			scope: `projects/${inputs.projectNumber}`,
			...(pageToken ? { pageToken } : {}),
		})
		const page = await budgetApi<{
			budgets?: Budget[]
			nextPageToken?: string
		}>(
			inputs.accessToken,
			'GET',
			`billingAccounts/${inputs.billingAccount}/budgets?${query}`,
		)
		found.push(
			...(page.budgets ?? []).filter(
				(budget) => budget.displayName === inputs.displayName,
			),
		)
		pageToken = page.nextPageToken ?? ''
	} while (pageToken)
	return found
}

async function patchLimits(
	name: string,
	inputs: SpendCapBudgetInputs,
): Promise<void> {
	const { amount, thresholdRules, notificationsRule } = desiredBudget(inputs)
	await budgetApi<Budget>(
		inputs.accessToken,
		'PATCH',
		`${name}?updateMask=amount,thresholdRules,notificationsRule`,
		{ amount, thresholdRules, notificationsRule },
	)
}

export const spendCapBudgetProvider: pulumi.dynamic.ResourceProvider = {
	async create(inputs: SpendCapBudgetInputs) {
		const desired = desiredBudget(inputs)
		const found = await findBudgets(inputs)
		if (found.length > 1) {
			throw new Error(
				`${found.length} budgets are named "${inputs.displayName}"; delete all but one`,
			)
		}
		const [existing] = found
		if (!existing?.name) {
			const created = await budgetApi<Budget>(
				inputs.accessToken,
				'POST',
				`billingAccounts/${inputs.billingAccount}/budgets`,
				{ ...desired, spendCap: { inputState: 'CONFIGURED' } },
			)
			return { id: created.name as string, outs: inputs }
		}
		if (!existing.spendCap) {
			throw new Error(
				`budget "${inputs.displayName}" has no spend cap; rename or delete it`,
			)
		}
		if (scopeOf(existing) !== scopeOf(desired)) {
			throw new Error(
				`budget "${inputs.displayName}" counts ${scopeOf(existing)}, not ${scopeOf(desired)}; delete it or change the display name`,
			)
		}
		if (limitsOf(existing) !== limitsOf(desired)) {
			await patchLimits(existing.name, inputs)
		}
		return { id: existing.name, outs: inputs }
	},

	async diff(
		_id: string,
		olds: SpendCapBudgetInputs,
		news: SpendCapBudgetInputs,
	) {
		// The access token differs on every run and is not compared.
		const replaces = (
			[
				'billingAccount',
				'projectNumber',
				'serviceId',
				'displayName',
			] as const
		).filter((key) => olds[key] !== news[key])
		const changes =
			replaces.length > 0 ||
			olds.amountJpy !== news.amountJpy ||
			JSON.stringify(olds.thresholdPercents) !==
				JSON.stringify(news.thresholdPercents)
		return { changes, replaces: [...replaces] }
	},

	async update(
		id: string,
		_olds: SpendCapBudgetInputs,
		news: SpendCapBudgetInputs,
	) {
		await patchLimits(id, news)
		return { outs: news }
	},

	async delete() {},
}

export class SpendCapBudget extends pulumi.dynamic.Resource {
	constructor(
		name: string,
		args: SpendCapBudgetArgs,
		opts?: pulumi.CustomResourceOptions,
	) {
		super(spendCapBudgetProvider, name, args, {
			...opts,
			additionalSecretOutputs: ['accessToken'],
		})
	}
}
