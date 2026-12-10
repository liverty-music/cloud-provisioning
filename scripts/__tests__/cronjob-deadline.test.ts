import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseAllDocuments } from 'yaml'

const root = join(import.meta.dirname, '..', '..')

/** Every CronJob this repository writes itself; vendored charts are left out. */
function cronJobs() {
	const files = execFileSync(
		'git',
		['ls-files', '-z', 'k8s/*.yaml', 'k8s/*.yml', ':!k8s/**/charts/**'],
		{ cwd: root, encoding: 'utf8' },
	)
		.split('\0')
		.filter(Boolean)

	return files.flatMap((file) =>
		parseAllDocuments(readFileSync(join(root, file), 'utf8'))
			.map((document) => document.toJS())
			.filter(
				// A patch names no image; only a whole CronJob does.
				(manifest) =>
					manifest?.kind === 'CronJob' &&
					manifest.spec?.jobTemplate?.spec?.template?.spec?.containers?.some(
						(container: { image?: string }) => container.image,
					),
			)
			.map((manifest) => ({
				file,
				deadline:
					manifest.spec.jobTemplate?.spec?.activeDeadlineSeconds,
			})),
	)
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
