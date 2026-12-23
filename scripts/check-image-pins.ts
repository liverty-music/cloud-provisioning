// Fails when a manifest under k8s/ names a third-party image without a digest.
// A tag such as `cloud-sql-proxy:2` runs whatever the registry or a node's
// cache holds under it: a node with an old cached `2` ran a proxy that did not
// know a flag, and the Pod failed. Renovate keeps the digests current (the
// kubernetes manager in renovate.json).
//
// A name that a kustomization declares under `images:` is a placeholder that
// kustomize replaces with our own image, so it needs no digest. Any other name
// does, `busybox` included.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

import { parse } from 'yaml'

const imageLine = /^\s*(?:-\s+)?image:\s*["']?([^\s"'#]+)/
const digest = /@sha256:[0-9a-f]{64}$/

/** Returns the names a kustomization declares under `images:`. */
export function declaredImageNames(kustomization: string): string[] {
	const parsed = parse(kustomization) as {
		images?: { name: string }[]
	} | null
	return (parsed?.images ?? []).map((image) => image.name)
}

/** Returns `line number: image` for each unpinned image of a manifest. */
export function unpinnedImages(
	manifest: string,
	placeholders: ReadonlySet<string>,
): string[] {
	return manifest.split('\n').flatMap((line, i) => {
		const image = imageLine.exec(line)?.[1]
		if (!image || placeholders.has(image) || digest.test(image)) {
			return []
		}
		return [`${i + 1}: ${image}`]
	})
}

function main(): void {
	const files = execFileSync(
		'git',
		['ls-files', '-z', 'k8s/*.yaml', 'k8s/*.yml', ':!k8s/**/charts/**'],
		{ encoding: 'utf8' },
	)
		.split('\0')
		.filter(Boolean)
	const placeholders = new Set(
		files
			.filter((file) => file.endsWith('/kustomization.yaml'))
			.flatMap((file) => declaredImageNames(readFileSync(file, 'utf8'))),
	)
	const found = files.flatMap((file) =>
		unpinnedImages(readFileSync(file, 'utf8'), placeholders).map(
			(hit) => `${file}:${hit}`,
		),
	)
	if (found.length > 0) {
		console.error(
			'FAIL: image without a digest (write it as name:tag@sha256:...):',
		)
		console.error(found.join('\n'))
		process.exit(1)
	}
	console.log('OK: every third-party image under k8s/ is pinned by digest.')
}

if (import.meta.main) {
	main()
}
