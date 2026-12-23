import { execFileSync } from 'node:child_process'

import { describe, expect, it } from 'vitest'
import { parseAllDocuments } from 'yaml'

// Renders the overlays with the real kustomize (CI installs it; locally mise).

interface Manifest {
	kind: string
	metadata: { name: string }
	data?: Record<string, string>
	spec?: {
		template?: PodTemplate
		jobTemplate?: { spec: { template: PodTemplate } }
	}
}

interface PodTemplate {
	spec: { containers: { env?: { name: string; value?: string }[] }[] }
}

function render(overlay: string): Manifest[] {
	const out = execFileSync('kustomize', ['build', overlay], {
		encoding: 'utf8',
		maxBuffer: 32 * 1024 * 1024,
	})
	return parseAllDocuments(out).map((doc) => doc.toJS() as Manifest)
}

/** STRIPE_MODE of every backend workload, by `Kind/name`. */
function declaredModes(environment: string): [string, string | undefined][] {
	return render(`k8s/namespaces/backend/overlays/${environment}`).flatMap(
		(m) => {
			const template =
				m.kind === 'Deployment'
					? m.spec?.template
					: m.kind === 'CronJob'
						? m.spec?.jobTemplate?.spec.template
						: undefined
			if (!template) return []
			const mode = template.spec.containers[0].env?.find(
				(e) => e.name === 'STRIPE_MODE',
			)?.value
			return [[`${m.kind}/${m.metadata.name}`, mode]]
		},
	)
}

/** The publishable keys of the fan web app, the preview lane's included. */
function publishableKeys(environment: string): string[] {
	return render(`k8s/namespaces/frontend/overlays/${environment}`).flatMap(
		(m) => {
			if (
				m.kind !== 'ConfigMap' ||
				!m.metadata.name.startsWith('fan-web-runtime-config')
			) {
				return []
			}
			const key = JSON.parse(m.data?.['config.json'] ?? '{}')
				.stripePublishableKey as string | undefined
			return key ? [key] : []
		},
	)
}

describe.each(['prod', 'dev'])('Stripe mode of %s', (environment) => {
	it('is declared alike by every backend workload', () => {
		const modes = declaredModes(environment)
		expect(modes.length).toBeGreaterThan(5)
		const [, declared] = modes[0]
		expect(['test', 'live']).toContain(declared)
		expect(modes.filter(([, mode]) => mode !== declared)).toEqual([])
	})

	it("matches the fan web app's publishable key", () => {
		const [, declared] = declaredModes(environment)[0]
		const keys = publishableKeys(environment)
		// Dev's web app has no key and takes no payment; prod's has one.
		if (environment === 'prod') expect(keys.length).toBeGreaterThan(0)
		for (const key of keys) {
			expect(key.startsWith(`pk_${declared}_`)).toBe(true)
		}
	})
})
