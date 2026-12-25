import { describe, expect, it } from 'vitest'

import { findCollectorSetup } from '../check-otel-collector-config.ts'
import { parseManifests } from '../rendered-manifests.ts'

const IMAGE = 'otel/opentelemetry-collector-contrib:0.167.0@sha256:abc'

const collector = `
kind: ConfigMap
metadata: {name: otel-collector-config}
data:
  config.yaml: |
    receivers: {otlp: {}}
---
kind: Deployment
metadata: {name: otel-collector}
spec:
  template:
    spec:
      containers:
      - {name: sidecar, image: other:1}
      - {name: otel-collector, image: ${IMAGE}}
`

describe('findCollectorSetup', () => {
	it('returns the collector container image and the mounted configuration', () => {
		const setup = findCollectorSetup(parseManifests(collector))
		expect(setup?.image).toBe(IMAGE)
		expect(setup?.config).toBe('receivers: {otlp: {}}\n')
	})

	it('returns undefined for an overlay without the collector', () => {
		const docs = parseManifests(`
kind: Deployment
metadata: {name: fan-api}
spec: {template: {spec: {containers: [{name: fan-api, image: fan-api:v1}]}}}
`)
		expect(findCollectorSetup(docs)).toBeUndefined()
	})

	it('throws when the Deployment has no otel-collector container', () => {
		const docs = parseManifests(
			collector.replace(
				'name: otel-collector, image',
				'name: renamed, image',
			),
		)
		expect(() => findCollectorSetup(docs)).toThrow(/no container named/)
	})
})
