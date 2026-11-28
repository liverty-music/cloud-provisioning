// Fails when a manifest under k8s/ names a third-party image without a digest.
// A tag such as `cloud-sql-proxy:2` runs whatever the registry or a node's
// cache holds under it: a node with an old cached `2` ran a proxy that did not
// know a flag, and the Pod failed. Renovate keeps the digests current (the
// kubernetes manager in renovate.json).
//
// An `image:` without a tag or a registry path is a placeholder that kustomize
// `images:` replaces with our own image, so it needs no digest.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const imageLine = /^\s*(?:-\s+)?image:\s*["']?([^\s"'#]+)/
const digest = /@sha256:[0-9a-f]{64}$/
const placeholder = /^[a-z0-9-]+$/

/** Returns `line number: image` for each unpinned image of a manifest. */
export function unpinnedImages(manifest: string): string[] {
	return manifest.split('\n').flatMap((line, i) => {
		const image = imageLine.exec(line)?.[1]
		if (!image || placeholder.test(image) || digest.test(image)) {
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
	const found = files.flatMap((file) =>
		unpinnedImages(readFileSync(file, 'utf8')).map(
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
