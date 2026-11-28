import { describe, expect, it } from 'vitest'
import { unpinnedImages } from '../check-image-pins.ts'

const DIGEST = `sha256:${'a'.repeat(64)}`

describe('unpinnedImages', () => {
	it('accepts a pinned image and a kustomize placeholder', () => {
		const manifest = [
			`    - image: postgres:17-alpine@${DIGEST}`,
			'      image: server',
			'      image: fan-web-candidate # replaced by kustomize',
		].join('\n')

		expect(unpinnedImages(manifest)).toEqual([])
	})

	it('reports a tag without a digest and a registry path without one', () => {
		const manifest = [
			'    image: gcr.io/cloud-sql-connectors/cloud-sql-proxy:2',
			'    - image: "postgres:latest"',
			'    image: docker.io/library/nginx',
		].join('\n')

		expect(unpinnedImages(manifest)).toEqual([
			'1: gcr.io/cloud-sql-connectors/cloud-sql-proxy:2',
			'2: postgres:latest',
			'3: docker.io/library/nginx',
		])
	})
})
