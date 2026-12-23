import { describe, expect, it } from 'vitest'

import { manifestsOfKind } from './manifests.js'

/** Every container of the Deployments this repository writes itself. */
function containers() {
	return manifestsOfKind('Deployment').flatMap(({ file, manifest }) =>
		(manifest.spec?.template?.spec?.containers ?? []).map(
			(container: {
				name: string
				lifecycle?: {
					preStop?: {
						exec?: { command?: string[] }
						sleep?: { seconds: number }
					}
				}
			}) => ({
				id: `${file} ${container.name}`,
				preStop: container.lifecycle?.preStop,
			}),
		),
	)
}

describe('preStop hooks', () => {
	// An `exec` hook runs a program of the image. The distroless images have no
	// `sleep`, so the hook failed on every stop of identity and event-consumer
	// and the process got SIGTERM without the wait. The kubelet itself runs the
	// `sleep` action, whatever the image holds.
	it('no hook runs a program to wait', () => {
		const hooks = containers().filter(({ preStop }) => preStop)
		expect(hooks.length).toBeGreaterThan(0)
		expect(
			hooks
				.filter(({ preStop }) =>
					preStop?.exec?.command?.some((arg: string) =>
						/(^|[\s/])sleep(\s|$)/.test(arg),
					),
				)
				.map(({ id }) => id),
		).toEqual([])
	})
})
