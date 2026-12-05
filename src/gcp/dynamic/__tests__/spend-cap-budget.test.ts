import { beforeEach, describe, expect, it, vi } from 'vitest'
import { spendCapBudgetProvider } from '../spend-cap-budget.js'

const provider = spendCapBudgetProvider as Required<
	typeof spendCapBudgetProvider
>

const fetchMock = vi.fn()
vi.stubGlobal('fetch', fetchMock)

function respond(status: number, body: unknown) {
	fetchMock.mockResolvedValueOnce({
		ok: status >= 200 && status < 300,
		status,
		text: async () => JSON.stringify(body),
	})
}

function requests() {
	return (fetchMock.mock.calls as [string, RequestInit][]).map(
		([url, init]) => ({
			url,
			method: init.method,
			body: init.body ? JSON.parse(init.body as string) : undefined,
		}),
	)
}

const inputs = {
	accessToken: 'ya29.test',
	billingAccount: 'AAAAAA-BBBBBB-CCCCCC',
	projectNumber: '123',
	serviceId: 'AEFD-7695-64FA',
	displayName: 'test spend cap',
	amountJpy: '5500',
	thresholdPercents: [0.5, 0.8, 1],
}

const base = 'https://billingbudgets.googleapis.com/v1'
const list = `${base}/billingAccounts/AAAAAA-BBBBBB-CCCCCC/budgets`
const name = 'billingAccounts/AAAAAA-BBBBBB-CCCCCC/budgets/b1'

// The shape the Budget API returns for the live prod cap.
const live = {
	name,
	displayName: 'test spend cap',
	budgetFilter: {
		projects: ['projects/123'],
		services: ['services/AEFD-7695-64FA'],
		creditTypesTreatment: 'EXCLUDE_ALL_CREDITS',
		calendarPeriod: 'MONTH',
	},
	amount: { specifiedAmount: { currencyCode: 'JPY', units: '5500' } },
	thresholdRules: [
		{ thresholdPercent: 0.5, spendBasis: 'CURRENT_SPEND' },
		{ thresholdPercent: 0.8, spendBasis: 'CURRENT_SPEND' },
		{ thresholdPercent: 1, spendBasis: 'CURRENT_SPEND' },
	],
	notificationsRule: { enableProjectLevelRecipients: true },
	spendCap: { outputState: 'CONFIGURED' },
}

beforeEach(() => {
	fetchMock.mockReset()
})

describe('create', () => {
	it('lists the project budgets and adopts a matching one without writing it', async () => {
		respond(200, {
			budgets: [{ displayName: 'other' }],
			nextPageToken: 't',
		})
		respond(200, { budgets: [live] })

		await expect(provider.create(inputs)).resolves.toMatchObject({
			id: name,
		})

		expect(requests().map((r) => [r.method, r.url])).toEqual([
			['GET', `${list}?scope=projects%2F123`],
			['GET', `${list}?scope=projects%2F123&pageToken=t`],
		])
	})

	it('adopts a budget with another amount and patches its limits', async () => {
		respond(200, {
			budgets: [
				{
					...live,
					amount: {
						specifiedAmount: { currencyCode: 'JPY', units: '4000' },
					},
				},
			],
		})
		respond(200, live)

		await provider.create(inputs)

		const patch = requests()[1]
		expect(patch.method).toBe('PATCH')
		expect(patch.url).toBe(
			`${base}/${name}?updateMask=amount,thresholdRules,notificationsRule`,
		)
		expect(patch.body.amount.specifiedAmount.units).toBe('5500')
		expect(patch.body.spendCap).toBeUndefined()
	})

	it('creates a configured spend cap when no budget has the name', async () => {
		respond(200, {})
		respond(200, live)

		await expect(provider.create(inputs)).resolves.toMatchObject({
			id: name,
		})

		const post = requests()[1]
		expect([post.method, post.url]).toEqual(['POST', list])
		expect(post.body.spendCap).toEqual({ inputState: 'CONFIGURED' })
		expect(post.body.budgetFilter).toEqual(live.budgetFilter)
	})

	it.each([
		['several budgets have the name', [live, live], '2 budgets are named'],
		[
			'the budget has no spend cap',
			[{ ...live, spendCap: undefined }],
			'has no spend cap',
		],
		[
			'the budget counts something else',
			[{ ...live, budgetFilter: { projects: ['projects/999'] } }],
			'counts',
		],
	])('fails when %s', async (_case, budgets, message) => {
		respond(200, { budgets })

		await expect(provider.create(inputs)).rejects.toThrow(message)
		expect(requests()).toHaveLength(1)
	})
})

describe('update', () => {
	it('fails the apply when Cloud Billing refuses the edit', async () => {
		respond(400, { error: { message: 'enforced' } })

		await expect(
			provider.update(name, inputs, { ...inputs, amountJpy: '6000' }),
		).rejects.toThrow('(400)')
	})
})

describe('delete', () => {
	it('leaves the cap in place', async () => {
		await provider.delete(name, inputs)

		expect(fetchMock).not.toHaveBeenCalled()
	})
})

describe('diff', () => {
	it('ignores a new access token', async () => {
		await expect(
			provider.diff(name, inputs, {
				...inputs,
				accessToken: 'ya29.next',
			}),
		).resolves.toEqual({ changes: false, replaces: [] })
	})

	it('updates on a new amount', async () => {
		await expect(
			provider.diff(name, inputs, { ...inputs, amountJpy: '6000' }),
		).resolves.toEqual({ changes: true, replaces: [] })
	})

	it('replaces on another service', async () => {
		await expect(
			provider.diff(name, inputs, { ...inputs, serviceId: 'X' }),
		).resolves.toEqual({ changes: true, replaces: ['serviceId'] })
	})
})
