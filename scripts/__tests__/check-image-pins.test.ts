import { describe, expect, it } from 'vitest'

import { declaredImageNames, unpinnedImages } from '../check-image-pins.ts'

const DIGEST = `sha256:${'a'.repeat(64)}`
const PLACEHOLDERS = new Set(['server', 'fan-web-candidate'])

describe('unpinnedImages', () => {
	it('accepts a pinned image and a kustomize placeholder', () => {
		const manifest = [
			`    - image: postgres:17-alpine@${DIGEST}`,
			'      image: server',
			'      image: fan-web-candidate # replaced by kustomize',
		].join('\n')

		expect(unpinnedImages(manifest, PLACEHOLDERS)).toEqual([])
	})

	it('reports every other image without a digest', () => {
		const manifest = [
			'    image: gcr.io/cloud-sql-connectors/cloud-sql-proxy:2',
			'    - image: "postgres:latest"',
			'    image: docker.io/library/nginx',
			'    image: busybox',
		].join('\n')

		expect(unpinnedImages(manifest, PLACEHOLDERS)).toEqual([
			'1: gcr.io/cloud-sql-connectors/cloud-sql-proxy:2',
			'2: postgres:latest',
			'3: docker.io/library/nginx',
			'4: busybox',
		])
	})
})

describe('declaredImageNames', () => {
	it('lists the images of a kustomization', () => {
		expect(
			declaredImageNames('images:\n- name: server\n  newTag: v1\n'),
		).toEqual(['server'])
		expect(declaredImageNames('resources:\n- pod.yaml\n')).toEqual([])
	})
})
