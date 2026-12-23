import { describe, expect, it } from 'vitest'

import { manifestsOfKind } from './manifests.js'

/** Every CronJob this repository writes itself. */
function cronJobs() {
	return manifestsOfKind('CronJob')
		.filter(({ manifest }) =>
			// A patch names no image; only a whole CronJob does.
			manifest.spec?.jobTemplate?.spec?.template?.spec?.containers?.some(
				(container: { image?: string }) => container.image,
			),
		)
		.map(({ file, manifest }) => ({
			file,
			deadline: manifest.spec.jobTemplate?.spec?.activeDeadlineSeconds,
		}))
}

describe('CronJob manifests', () => {
	// A Pod that can never start (its ConfigMap was pruned between the Job's
	// creation and the container's) keeps its Job active forever, and with
	// `concurrencyPolicy: Forbid` no later run starts. The deadline ends it.
	it('every CronJob ends a run that does not finish', () => {
		const found = cronJobs()
		expect(found.length).toBeGreaterThan(0)
		expect(
			found.filter((job) => !(job.deadline > 0)).map((job) => job.file),
		).toEqual([])
	})
})
