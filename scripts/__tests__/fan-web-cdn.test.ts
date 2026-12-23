import { execFileSync } from 'node:child_process'

import { describe, expect, it } from 'vitest'
import { parseAllDocuments } from 'yaml'

// Renders the overlay with the real kustomize (CI installs it; locally mise).

interface Manifest {
	kind: string
	metadata: { name: string }
	spec?: {
		cachePolicy?: { cacheMode: string }
		rules?: {
			backendRefs: { name: string }[]
			filters?: {
				type: string
				extensionRef?: { kind: string; name: string }
			}[]
		}[]
	}
}

const manifests = parseAllDocuments(
	execFileSync(
		'kustomize',
		['build', 'k8s/namespaces/frontend/overlays/prod'],
		{ encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
	),
).map((doc) => doc.toJS() as Manifest)

function find(kind: string, name: string): Manifest {
	const found = manifests.find(
		(m) => m.kind === kind && m.metadata.name === name,
	)
	if (!found) {
		throw new Error(`${kind}/${name} is not rendered`)
	}
	return found
}

describe('Cloud CDN on the fan web route', () => {
	// @spec components/infrastructure/fan/web/global/page-delivery "A built file asked for twice"
	it('serves the route through a cache that follows the origin headers', () => {
		const rules = find('HTTPRoute', 'fan-web-route').spec?.rules ?? []
		expect(rules.length).toBeGreaterThan(0)

		for (const rule of rules) {
			const ref = rule.filters?.find(
				(f) => f.extensionRef?.kind === 'GCPHTTPFilter',
			)?.extensionRef
			expect(ref).toBeDefined()
			// The reference follows the name kustomize gives the filter.
			expect(
				find('GCPHTTPFilter', ref?.name ?? '').spec?.cachePolicy
					?.cacheMode,
			).toBe('USE_ORIGIN_HEADERS')
		}
	})
})
