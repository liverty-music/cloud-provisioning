import { describe, expect, it } from 'vitest'

import { manifestsOfKind } from './manifests.js'

const ADMIN_PASSWORD = 'postgres-admin-password'

describe('database administrator password', () => {
	// @spec components/infrastructure/backend/process/database-credentials "Process deployed"
	it('is handed only to the migrations and the Zitadel database setup', () => {
		const holders = manifestsOfKind('ExternalSecret')
			.filter(({ manifest }) =>
				JSON.stringify(manifest.spec).includes(ADMIN_PASSWORD),
			)
			.map(({ file }) => file)
		expect(holders).toEqual([
			'k8s/namespaces/atlas-operator/base/external-secret.yaml',
			'k8s/namespaces/zitadel/base/external-secret-postgres-admin.yaml',
		])
	})
})
