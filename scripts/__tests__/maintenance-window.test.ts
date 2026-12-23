import { describe, expect, it } from 'vitest'

import { MAINTENANCE_WINDOW } from '../../src/gcp/maintenance-window.js'
import { manifestsOfKind } from './manifests.js'

/** The values a cron field selects between min and max. */
function values(field: string, min: number, max: number): number[] {
	const selected = field.split(',').flatMap((part) => {
		const [range, step = '1'] = part.split('/')
		const [from, to] =
			range === '*'
				? [min, max]
				: range.includes('-')
					? range.split('-').map(Number)
					: [Number(range), part.includes('/') ? max : Number(range)]
		const found: number[] = []
		for (let value = from; value <= to; value += Number(step)) {
			found.push(value)
		}
		return found
	})
	if (selected.length === 0 || selected.some(Number.isNaN)) {
		throw new Error(`cannot read the cron field "${field}"`)
	}
	return selected
}

/**
 * Whether a job on this schedule (UTC) starts during the maintenance hour,
 * unless it runs at least every 15 minutes. A day-of-month or month field is
 * not looked at: such a job starts in the hour on some week.
 */
function startsDuringMaintenance(schedule: string): boolean {
	const [minute, hour, , , weekday] = schedule.trim().split(/\s+/)
	const minutes = values(minute, 0, 59).sort((a, b) => a - b)
	const longestWait = Math.max(
		...minutes.map((m, i) => (minutes[i + 1] ?? minutes[0] + 60) - m),
	)
	const hours = values(hour, 0, 23)
	if (hours.length === 24 && longestWait <= 15) return false
	// Cron numbers Sunday 0 or 7, Cloud SQL 7; the other days agree.
	const weekdays = values(weekday, 0, 7).map((day) => day || 7)
	return (
		hours.includes(MAINTENANCE_WINDOW.hour) &&
		weekdays.includes(MAINTENANCE_WINDOW.day)
	)
}

describe('database maintenance window', () => {
	// @spec components/infrastructure/backend/process/database-maintenance "Maintenance due"
	it('starts on Sunday at 06:00 Japan time', () => {
		// 2024-01-01 was a Monday, day 1 of Cloud SQL's week.
		const start = new Date(
			Date.UTC(2024, 0, MAINTENANCE_WINDOW.day, MAINTENANCE_WINDOW.hour),
		)
		expect(
			new Intl.DateTimeFormat('en-GB', {
				timeZone: 'Asia/Tokyo',
				weekday: 'long',
				hour: '2-digit',
				minute: '2-digit',
			}).format(start),
		).toBe('Sunday 06:00')
	})

	// @spec components/infrastructure/backend/process/database-maintenance "Job scheduled in the maintenance hour"
	it('is free of every job that runs less often than every 15 minutes', () => {
		const jobs = manifestsOfKind('CronJob').filter(
			({ manifest }) => manifest.spec?.schedule,
		)
		expect(jobs.length).toBeGreaterThan(0)
		// The controller reads a schedule as UTC unless the job names a zone.
		expect(
			jobs
				.filter(
					({ manifest }) =>
						(manifest.spec.timeZone ?? 'Etc/UTC') !== 'Etc/UTC',
				)
				.map(({ file }) => file),
			'this check reads UTC schedules only',
		).toEqual([])
		expect(
			jobs
				.filter(({ manifest }) =>
					startsDuringMaintenance(manifest.spec.schedule),
				)
				.map(({ file }) => file),
		).toEqual([])
	})

	it.each([
		['daily in the hour', '30 21 * * *', true],
		['hourly', '0 * * * *', true],
		['every 20 minutes', '*/20 * * * *', true],
		['weekly on Saturday in the hour', '0 21 * * 6', true],
		['several hours, one of them in the window', '0 9,21 * * *', true],
		['every 15 minutes', '*/15 * * * *', false],
		['daily an hour before', '0 20 * * *', false],
		['weekly on another day', '0 21 * * 5', false],
		['weekly on Sunday', '0 21 * * 0', false],
	])('reads a schedule that is %s', (_, schedule, starts) => {
		expect(startsDuringMaintenance(schedule)).toBe(starts)
	})
})
